// Advance bookings. A booking reserves marble at an agreed rate; the goods then move in parts:
//   • customer booking ('sale')     → each delivery is an ordinary sale invoice (stock out, ledger)
//   • supplier booking ('purchase') → each receipt is an ordinary purchase (stock in, ledger)
// Advance money is an ordinary cash-book voucher on the party account. A delivery "adjusts" part of that advance
// (doc.advanceApplied), so only the rest of the invoice is due. Delivered quantities and advance balances are
// never stored on the booking: they are always derived from the non-void documents that carry its bookingId.
import * as idb from '../db/idb.js';
import { uuid, round2, round3, num, nowISO, today, AppError, clean, fmtQty, fmtNum } from '../core/utils.js';
import { getSettings } from '../core/settings.js';
import * as Auth from './auth.js';
import * as Posting from './posting.js';

const EPS = 0.0005;

export const KINDS = {
  sale: {
    docStore: 'sales', itemStore: 'saleItems', fk: 'saleId', numberFk: 'saleNo', returnStore: 'saleReturns',
    partyStore: 'customers', partyId: 'customerId', partyName: 'customerName', docKind: 'sale', docRoute: 'sales',
    advanceType: 'receipt', refundType: 'payment', perm: 'booking.manage', cancelPerm: 'sale.void', deliverPerm: 'sale.create',
    one: 'Customer', title: 'Customer booking', verb: 'Deliver', done: 'Delivered', doneLc: 'delivered', event: 'Delivery',
  },
  purchase: {
    docStore: 'purchases', itemStore: 'purchaseItems', fk: 'purchaseId', numberFk: 'purchaseNo', returnStore: 'purchaseReturns',
    partyStore: 'suppliers', partyId: 'supplierId', partyName: 'supplierName', docKind: 'purchase', docRoute: 'purchases',
    advanceType: 'payment', refundType: 'receipt', perm: 'purchase.manage', cancelPerm: 'purchase.manage', deliverPerm: 'purchase.manage',
    one: 'Supplier', title: 'Supplier booking', verb: 'Receive', done: 'Received', doneLc: 'received', event: 'Receipt of goods',
  },
};

const WRITE_STORES = ['bookings', 'sales', 'saleItems', 'purchases', 'purchaseItems', 'products', 'stockMoves', 'entries', 'meta',
  'customers', 'suppliers', 'accounts', 'vouchers', 'auditLog'];
const READ_STORES = ['bookings', 'sales', 'saleItems', 'purchases', 'purchaseItems', 'vouchers'];

// ---------- derived state ----------
export function summarize(booking, docs, items, vouchers) {
  const k = KINDS[booking.kind];
  const live = docs.filter((d) => d.status !== 'void');
  const liveIds = new Set(live.map((d) => d.id));
  const done = {};
  for (const i of items) if (liveIds.has(i[k.fk]) && i.bookingLineId) done[i.bookingLineId] = round3((done[i.bookingLineId] || 0) + i.qty);
  const lines = booking.lines.map((l) => {
    const delivered = done[l.lineId] || 0;
    return { ...l, delivered, pending: round3(Math.max(0, l.qty - delivered)) };
  });
  const qty = round3(lines.reduce((s, l) => s + l.qty, 0));
  const delivered = round3(lines.reduce((s, l) => s + l.delivered, 0));
  const pending = round3(lines.reduce((s, l) => s + l.pending, 0));
  const deliveredValue = round2(live.reduce((s, d) => s + d.total, 0));
  const pendingValue = pending > EPS ? round2(Math.max(0, booking.total - deliveredValue)) : 0;
  const advance = Posting.advanceTotals(vouchers, docs);
  const status = booking.status === 'cancelled' ? 'cancelled' : pending <= EPS ? 'completed' : delivered > EPS ? 'partial' : 'open';
  const active = status === 'open' || status === 'partial';
  return {
    booking, lines, qty, delivered, pending, deliveredValue, pendingValue, advance, status, active,
    overdue: active && !!booking.dueDate && booking.dueDate < today(),
    progress: qty > 0 ? Math.min(1, delivered / qty) : 0,
    docs: [...docs].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    vouchers: [...vouchers].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
  };
}

// Reads a booking's linked records inside an open transaction.
async function collect(t, booking) {
  const k = KINDS[booking.kind];
  const docs = await t.getAllByIndex(k.docStore, 'bookingId', booking.id);
  const items = (await Promise.all(docs.map((d) => t.getAllByIndex(k.itemStore, k.fk, d.id)))).flat();
  const vouchers = await t.getAllByIndex('vouchers', 'bookingId', booking.id);
  return summarize(booking, docs, items, vouchers);
}

export const load = (id) => idb.read(READ_STORES, async (t) => {
  const b = await t.get('bookings', id);
  return b ? collect(t, b) : null;
});

// All bookings with their derived state, newest first. Optional filter on the raw booking record.
export const loadAll = (filter = null) => idb.read(READ_STORES, async (t) => {
  let list = await t.getAll('bookings');
  if (filter) list = list.filter(filter);
  const out = await Promise.all(list.map((b) => collect(t, b)));
  return out.sort((a, b) => b.booking.createdAt.localeCompare(a.booking.createdAt));
});

export const forParty = (partyId) => loadAll((b) => b.partyId === partyId);

// productId → { booked: pending to deliver to customers, incoming: pending from suppliers }
export async function reservedByProduct() {
  const map = new Map();
  for (const s of await loadAll()) {
    if (!s.active) continue;
    const key = s.booking.kind === 'sale' ? 'booked' : 'incoming';
    for (const l of s.lines) {
      if (l.pending <= EPS) continue;
      const r = map.get(l.productId) || { booked: 0, incoming: 0 };
      r[key] = round3(r[key] + l.pending);
      map.set(l.productId, r);
    }
  }
  return map;
}

// ---------- calculation (shared with the UI for live totals) ----------
// Value of delivering `qtyMap` ({lineId: qty}) now. The booking discount is spread over deliveries by value;
// the final delivery takes whatever is left so rounding never drifts from the booked total.
export function planDelivery(summary, qtyMap) {
  const b = summary.booking;
  const items = [];
  let completes = true;
  for (const l of summary.lines) {
    const qty = round3(num(qtyMap[l.lineId]));
    if (qty < 0) throw new AppError(`Quantity cannot be negative (${l.name}).`);
    if (qty > l.pending + EPS) throw new AppError(`Only ${fmtQty(l.pending)} ${l.unit || ''} of "${l.name}" is pending on this booking.`);
    if (l.pending - qty > EPS) completes = false;
    if (qty > 0) items.push({ lineId: l.lineId, productId: l.productId, name: l.name, unit: l.unit, qty, rate: l.rate, discount: 0 });
  }
  if (!items.length) return { items: [], subtotal: 0, discount: 0, taxRate: b.taxRate || 0, tax: 0, total: 0, qtyTotal: 0, lines: [], completes: false };
  const subtotal = round2(items.reduce((s, i) => s + round2(i.qty * i.rate), 0));
  const used = round2(summary.docs.filter((d) => d.status !== 'void').reduce((s, d) => s + (d.discount || 0), 0));
  const share = completes ? round2((b.discount || 0) - used) : round2(b.subtotal > 0 ? (b.discount || 0) * subtotal / b.subtotal : 0);
  const discount = Math.min(subtotal, Math.max(0, share));
  const calc = Posting.calcDoc(items, discount, b.taxRate || 0);
  return { ...calc, items: calc.lines, completes };
}

// ---------- internal posting helpers ----------
async function postAdvance(t, booking, { amount, accountId, date, method, note, refund = false, voucherId = null }) {
  const k = KINDS[booking.kind];
  const type = refund ? k.refundType : k.advanceType;
  const acc = await Posting.paymentAccount(t, accountId);
  const number = await Posting.nextNumber(t, type);
  const counterId = Posting.partyAccount(k.partyStore, booking.partyId);
  const label = `${refund ? 'Advance refund' : 'Booking advance'} ${booking.number}`;
  const doc = {
    id: voucherId || uuid(), number, type, date: date || today(), createdAt: nowISO(), amount,
    accountId: acc.id, accountName: acc.name, counterAccountId: counterId, counterName: booking.partyName, counterType: booking.kind === 'sale' ? 'customer' : 'supplier',
    method: clean(method, 40), note: clean(note, 500) || label, status: 'completed',
    bookingId: booking.id, bookingNo: booking.number, ...(refund ? { bookingRefund: true } : {}), ...Posting.stamp(),
  };
  await t.add('vouchers', doc);
  await Posting.addEntries(t, doc, type, type === 'receipt'
    ? [[acc.id, amount, 0, label], [counterId, 0, amount, label]]
    : [[counterId, amount, 0, label], [acc.id, 0, amount, label]]);
  return doc;
}

// ---------- create / edit ----------
export async function saveBooking(input) {
  const kind = input.kind === 'purchase' ? 'purchase' : 'sale';
  const k = KINDS[kind];
  Auth.require(k.perm);
  const editing = !!input.editId;
  const id = input.editId || input.id;
  if (!id) throw new AppError('Missing booking id.');
  if (!input.partyId) throw new AppError(`Select the ${k.one.toLowerCase()} for this booking.`);
  const calc = Posting.calcDoc(input.lines.map((l) => ({ ...l, discount: 0 })), input.discount, input.taxRate || 0);
  if (!calc.lines.length) throw new AppError('Add at least one marble item to the booking.');
  const advance = round2(num(input.advance));
  if (advance < 0) throw new AppError('Advance cannot be negative.');
  if (advance > calc.total + 0.001) throw new AppError('Advance cannot be more than the booking total.');
  const date = input.date || today();
  if (input.dueDate && input.dueDate < date) throw new AppError('The expected date cannot be before the booking date.');
  const ctx = Posting.newCtx();

  const rec = await idb.write(WRITE_STORES, async (t) => {
    const existing = await t.get('bookings', id);
    if (existing && !editing) { ctx.duplicate = true; return existing; }
    let prev = null;
    if (editing) {
      if (!existing) throw new AppError('Booking not found.');
      if (existing.status === 'cancelled') throw new AppError('A cancelled booking cannot be edited.');
      prev = await collect(t, existing);
      const used = prev.docs.some((d) => d.status !== 'void') || prev.vouchers.some((v) => v.status !== 'void');
      if (used && existing.partyId !== input.partyId) throw new AppError(`The ${k.one.toLowerCase()} cannot be changed after a ${k.event.toLowerCase()} or advance.`);
      for (const old of prev.lines) {
        if (old.delivered <= EPS) continue;
        const now = calc.lines.find((l) => l.lineId === old.lineId);
        if (!now) throw new AppError(`"${old.name}" has already been ${k.doneLc} and cannot be removed.`);
        if (now.qty < old.delivered - EPS) throw new AppError(`"${old.name}": quantity cannot go below the ${fmtQty(old.delivered)} already ${k.doneLc}.`);
      }
    }
    const party = await t.get(k.partyStore, input.partyId);
    if (!party) throw new AppError(`${k.one} not found.`);
    const lines = [];
    for (const l of calc.lines) {
      const p = await t.get('products', l.productId);
      if (!p) throw new AppError('A product in this booking no longer exists.');
      lines.push({ lineId: l.lineId || uuid(), productId: p.id, name: p.name, sku: p.sku || '', unit: p.unit || '', qty: l.qty, rate: l.rate, amount: l.amount });
    }
    const number = existing?.number || await Posting.nextNumber(t, 'booking');
    const now = nowISO();
    const doc = {
      id, number, kind, date, dueDate: input.dueDate || '', createdAt: existing?.createdAt || now, updatedAt: now,
      partyId: party.id, partyName: party.name, site: clean(input.site, 200), note: clean(input.note, 500),
      lines, qtyTotal: calc.qtyTotal, subtotal: calc.subtotal, discount: calc.discount, taxRate: calc.taxRate, tax: calc.tax, total: calc.total,
      status: 'open', ...Posting.stamp(),
    };
    if (prev && prev.advance.received - prev.advance.refunded > doc.total + 0.001) {
      throw new AppError(`The booking total cannot be less than the advance already held (${fmtNum(prev.advance.received - prev.advance.refunded)}).`);
    }
    await t.put('bookings', doc);
    if (!editing && advance > 0) {
      await postAdvance(t, doc, { amount: advance, accountId: input.accountId, date: doc.date, method: input.method });
    }
    ctx.parties.push([k.partyStore, party.id]);
    await Posting.audit(t, editing ? 'booking_edited' : 'booking_created', { number, total: doc.total, advance: editing ? undefined : advance });
    return doc;
  });
  await Posting.finish(ctx);
  return { doc: rec, duplicate: ctx.duplicate };
}

// ---------- advance / refund ----------
export async function addPayment(input) {
  const refund = !!input.refund;
  const amount = round2(num(input.amount));
  if (!(amount > 0)) throw new AppError('Amount must be greater than zero.');
  const ctx = Posting.newCtx();
  const doc = await idb.write(WRITE_STORES, async (t) => {
    const existing = await t.get('vouchers', input.id);
    if (existing) { ctx.duplicate = true; return existing; }
    const b = await t.get('bookings', input.bookingId);
    if (!b) throw new AppError('Booking not found.');
    const k = KINDS[b.kind];
    Auth.require(refund ? k.cancelPerm : k.perm);
    const s = await collect(t, b);
    if (refund) {
      if (amount > s.advance.available + 0.001) throw new AppError(`Only ${fmtNum(s.advance.available)} of the advance is unused.`);
    } else {
      if (b.status === 'cancelled') throw new AppError('This booking is cancelled.');
      const room = round2(s.pendingValue - s.advance.available);
      if (amount > room + 0.001) throw new AppError(`The advance cannot exceed the value still pending. Maximum now: ${fmtNum(Math.max(0, room))}.`);
    }
    const v = await postAdvance(t, b, { amount, accountId: input.accountId, date: input.date, method: input.method, note: input.note, refund, voucherId: input.id });
    ctx.parties.push([k.partyStore, b.partyId]);
    await Posting.audit(t, refund ? 'booking_refund' : 'booking_advance', { number: b.number, voucher: v.number, amount });
    return v;
  });
  await Posting.finish(ctx);
  return { doc, duplicate: ctx.duplicate };
}

// ---------- deliver (customer) / receive (supplier) ----------
export async function fulfil(input) {
  const ctx = Posting.newCtx();
  const settings = getSettings();
  const doc = await idb.write(WRITE_STORES, async (t) => {
    const b = await t.get('bookings', input.bookingId);
    if (!b) throw new AppError('Booking not found.');
    const k = KINDS[b.kind];
    const isSale = b.kind === 'sale';
    Auth.require(k.deliverPerm);
    const existing = await t.get(k.docStore, input.id);
    if (existing) { ctx.duplicate = true; return existing; }
    if (b.status === 'cancelled') throw new AppError('This booking is cancelled.');
    const s = await collect(t, b);
    const plan = planDelivery(s, input.qty || {});
    if (!plan.items.length) throw new AppError(`Enter the quantity to ${k.verb.toLowerCase()}.`);
    const date = input.date || today();
    if (date < b.date) throw new AppError('The date cannot be before the booking date.');

    const advanceApplied = round2(num(input.useAdvance));
    if (advanceApplied < 0) throw new AppError('Advance to adjust cannot be negative.');
    if (advanceApplied > s.advance.available + 0.001) throw new AppError(`Only ${fmtNum(Math.max(0, s.advance.available))} advance is available.`);
    if (advanceApplied > plan.total + 0.001) throw new AppError('Advance to adjust cannot exceed this invoice.');
    const paid = round2(num(input.paid));
    const due = round2(plan.total - advanceApplied);
    if (paid < 0 || paid > due + 0.001) throw new AppError(`Paid now must be between 0 and ${fmtNum(due)}.`);

    const party = await t.get(k.partyStore, b.partyId);
    if (!party) throw new AppError(`${k.one} not found.`);
    const acc = await Posting.paymentAccount(t, input.accountId);
    const number = await Posting.nextNumber(t, k.docKind);
    const now = nowISO();
    const balance = round2(due - paid);
    const d = {
      id: input.id, number, date, createdAt: now, updatedAt: now, [k.partyId]: party.id, [k.partyName]: party.name,
      itemCount: plan.lines.length, qtyTotal: plan.qtyTotal, subtotal: plan.subtotal, discount: plan.discount,
      taxRate: plan.taxRate, tax: plan.tax, total: plan.total, paid, advanceApplied, balance,
      paymentAccountId: acc.id, paymentAccountName: acc.name,
      bookingId: b.id, bookingNo: b.number, vehicleNo: clean(input.vehicleNo, 40), driver: clean(input.driver, 60),
      bookingPendingAfter: round3(s.pending - plan.qtyTotal),
      status: 'completed', note: clean(input.note, 500), ...Posting.stamp(),
      ...(isSale ? { tendered: paid, change: 0, paymentType: balance <= 0.001 ? 'paid' : paid + advanceApplied > 0 ? 'partial' : 'credit' } : { refNo: clean(input.refNo, 60) }),
    };
    await t.add(k.docStore, d);

    const factor = plan.subtotal > 0 ? (plan.total - plan.tax) / plan.subtotal : 1;
    let i = 0;
    for (const l of plan.lines) {
      const p = await t.get('products', l.productId);
      if (!p) throw new AppError(`"${l.name}" no longer exists.`);
      const base = { id: uuid(), [k.fk]: d.id, [k.numberFk]: number, date, line: i++, productId: p.id, name: l.name, sku: p.sku || '', unit: l.unit || p.unit || '',
        qty: l.qty, rate: l.rate, discount: 0, amount: l.amount, bookingLineId: l.lineId };
      if (isSale) {
        const cost = round2(p.purchasePrice || 0);
        await t.add(k.itemStore, { ...base, cost });
        await Posting.moveStock(t, ctx, { productId: p.id, qty: -l.qty, type: 'sale', doc: d, cost, note: b.number });
      } else {
        const unitCost = round2((l.amount / l.qty) * factor);
        await t.add(k.itemStore, { ...base, unitCost });
        await Posting.moveStock(t, ctx, { productId: p.id, qty: l.qty, type: 'purchase', doc: d, cost: unitCost, note: b.number });
        if (settings.updatePurchasePrice) {
          const p2 = await t.get('products', p.id);
          p2.purchasePrice = unitCost; p2.updatedAt = nowISO();
          await t.put('products', p2); ctx.touched.add(p.id);
        }
      }
    }
    const P = Posting.partyAccount(k.partyStore, party.id);
    await Posting.addEntries(t, d, k.docKind, isSale ? [
      [P, d.total, 0, `Delivery ${b.number}`], ['sales', 0, round2(d.total - d.tax), `Delivery ${b.number}`], ['tax', 0, d.tax, 'Sales tax'],
      [acc.id, paid, 0, 'Payment received'], [P, 0, paid, 'Payment received'],
    ] : [
      ['purchases', d.total, 0, `Received ${b.number}`], [P, 0, d.total, `Received ${b.number}`],
      [P, paid, 0, 'Payment made'], [acc.id, 0, paid, 'Payment made'],
    ]);
    ctx.parties.push([k.partyStore, party.id]);
    b.updatedAt = now; await t.put('bookings', b); // so a merged backup knows this booking changed
    await Posting.audit(t, isSale ? 'booking_delivery' : 'booking_receipt', { number: b.number, document: number, qty: plan.qtyTotal });
    return d;
  });
  await Posting.finish(ctx);
  return { doc, duplicate: ctx.duplicate };
}

// ---------- cancel / reopen ----------
// Cancelling releases the pending quantity. Deliveries stay. Unused advance is refunded now if `refund` > 0,
// otherwise it remains as credit on the party account.
export async function cancelBooking({ id, reason, refund = 0, accountId = null, refundId = null }) {
  const ctx = Posting.newCtx();
  const amount = round2(num(refund));
  const doc = await idb.write(WRITE_STORES, async (t) => {
    const b = await t.get('bookings', id);
    if (!b) throw new AppError('Booking not found.');
    const k = KINDS[b.kind];
    Auth.require(k.cancelPerm);
    if (b.status === 'cancelled') throw new AppError('Already cancelled.');
    const s = await collect(t, b);
    if (amount < 0 || amount > s.advance.available + 0.001) throw new AppError(`Refund must be between 0 and ${fmtNum(Math.max(0, s.advance.available))}.`);
    if (amount > 0) {
      await postAdvance(t, b, { amount, accountId, date: today(), refund: true, voucherId: refundId });
      ctx.parties.push([k.partyStore, b.partyId]);
    }
    Object.assign(b, { status: 'cancelled', cancelledAt: nowISO(), cancelledBy: Auth.user()?.name || '', cancelReason: clean(reason, 200), updatedAt: nowISO() });
    await t.put('bookings', b);
    await Posting.audit(t, 'booking_cancelled', { number: b.number, refund: amount });
    return b;
  });
  await Posting.finish(ctx);
  return doc;
}

export async function reopenBooking(id) {
  const ctx = Posting.newCtx();
  const doc = await idb.write(['bookings', 'auditLog'], async (t) => {
    const b = await t.get('bookings', id);
    if (!b) throw new AppError('Booking not found.');
    Auth.require(KINDS[b.kind].cancelPerm);
    if (b.status !== 'cancelled') return b;
    b.status = 'open'; b.updatedAt = nowISO();
    delete b.cancelledAt; delete b.cancelledBy; delete b.cancelReason;
    await t.put('bookings', b);
    await Posting.audit(t, 'booking_reopened', { number: b.number });
    return b;
  });
  await Posting.finish(ctx);
  return doc;
}
