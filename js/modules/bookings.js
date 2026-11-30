// Advance bookings: list, booking form, booking detail, partial delivery / receipt, advances, cancellation.
import * as idb from '../db/idb.js';
import * as UI from '../core/ui.js';
import { esc, fmtNum, fmtQty, fmtDate, today, uuid, num, round2, round3, debounce, AppError } from '../core/utils.js';
import { money, cur } from '../core/views.js';
import { getSettings, pref } from '../core/settings.js';
import { storageKey } from '../config.js';
import * as Auth from '../services/auth.js';
import * as Catalog from '../services/catalog.js';
import * as Posting from '../services/posting.js';
import * as Bookings from '../services/bookings.js';
import * as Printer from '../printer/printer.js';
import { partyPicker } from './parties.js';

const $ = window.jQuery;
const { KINDS } = Bookings;
const EPS = 0.0005;

const STATUS = {
  open: ['Booked', 'st-open', 'bookmark-star'],
  partial: ['In progress', 'st-partial', 'hourglass-split'],
  completed: ['Completed', 'st-done', 'check2-circle'],
  cancelled: ['Cancelled', 'st-cancelled', 'x-circle'],
};
export function statusPill(s) {
  const [label, cls, icon] = s.overdue ? ['Overdue', 'st-overdue', 'alarm'] : STATUS[s.status];
  return `<span class="st-pill ${cls}"><i class="bi bi-${icon}"></i>${label}</span>`;
}
export const progressBar = (s) => `<div class="bk-progress" role="progressbar" aria-valuenow="${Math.round(s.progress * 100)}" aria-valuemin="0" aria-valuemax="100"><span style="width:${s.progress * 100}%"></span></div>`;

// Compact card used by the list, the dashboard and customer pages.
export function bookingCard(s) {
  const b = s.booking; const k = KINDS[b.kind];
  const first = Catalog.product(b.lines[0]?.productId) || { name: b.lines[0]?.name };
  const names = b.lines.map((l) => l.name).join(', ');
  return `<a class="bk-card" href="#/bookings/${encodeURIComponent(b.id)}">
    <div class="bk-card-top">${UI.swatch(first, 'bk-swatch')}
      <div class="min-w-0 flex-grow-1"><div class="bk-party">${esc(b.partyName)}</div><div class="bk-sub">${esc(b.number)} · ${esc(names)}</div></div>
      ${statusPill(s)}</div>
    <div class="bk-count"><span><b>${fmtQty(s.delivered)}</b> of ${fmtQty(s.qty)} ${k.doneLc}</span><span class="${s.pending > EPS ? 'bk-pending' : ''}">${fmtQty(s.pending)} pending</span></div>
    ${progressBar(s)}
    <div class="bk-card-foot">
      <div><span>Booking value</span><b class="money">${fmtNum(b.total)}</b></div>
      <div><span>Advance unused</span><b class="money">${fmtNum(s.advance.available)}</b></div>
      <div class="text-end"><span>${b.dueDate ? 'Expected' : 'Booked on'}</span><b class="${s.overdue ? 'text-danger' : ''}">${fmtDate(b.dueDate || b.date)}</b></div>
    </div></a>`;
}

const payAccountList = async () => (await idb.getAll('accounts')).filter((a) => ['cash', 'bank'].includes(a.type) && a.active)
  .sort((a, b) => (a.id === 'cash' ? -1 : b.id === 'cash' ? 1 : a.name.localeCompare(b.name)));

// ---------- list ----------
async function renderList(el, kind) {
  const $el = $(el);
  const k = KINDS[kind];
  const all = (await Bookings.loadAll((b) => b.kind === kind));
  const active = all.filter((s) => s.active);
  const overdue = active.filter((s) => s.overdue).length;
  const pendingQty = round3(active.reduce((a, s) => a + s.pending, 0));
  const pendingValue = active.reduce((a, s) => a + s.pendingValue, 0);
  const held = all.reduce((a, s) => a + Math.max(0, s.advance.available), 0);
  let filter = pref.get('bookingFilter', 'active');
  const canNew = Auth.can(k.perm);
  const newHref = kind === 'sale' ? '#/bookings/new' : '#/bookings/new/supplier';

  $el.html(UI.pageHeader('Advance bookings', canNew ? `<a class="btn btn-primary btn-sm" href="${newHref}"><i class="bi bi-plus-lg"></i> New booking</a>` : '') + `
    ${Auth.can('purchase.manage') ? `<div class="segmented mb-3">
      <a href="#/bookings" class="${kind === 'sale' ? 'active' : ''}"><i class="bi bi-people"></i>Customer bookings</a>
      <a href="#/bookings/suppliers" class="${kind === 'purchase' ? 'active' : ''}"><i class="bi bi-truck"></i>Supplier bookings</a></div>` : ''}
    <div class="slab-banner mb-3"><div class="row g-3">
      <div class="col-6 col-lg-3"><div class="sb-l">Active bookings</div><div class="sb-v">${active.length}${overdue ? ` <small class="sb-warn">${overdue} overdue</small>` : ''}</div></div>
      <div class="col-6 col-lg-3"><div class="sb-l">Pieces / qty pending</div><div class="sb-v">${fmtQty(pendingQty)}</div></div>
      <div class="col-6 col-lg-3"><div class="sb-l">Value pending</div><div class="sb-v money">${money(pendingValue)}</div></div>
      <div class="col-6 col-lg-3"><div class="sb-l">${kind === 'sale' ? 'Advance held' : 'Advance with suppliers'}</div><div class="sb-v money sb-gold">${money(held)}</div></div>
    </div></div>
    <input type="search" class="form-control mb-2 q" placeholder="Search booking no., ${k.one.toLowerCase()} or marble…">
    <div class="chips mb-3">${[['active', 'Active'], ['overdue', 'Overdue'], ['completed', 'Completed'], ['cancelled', 'Cancelled'], ['all', 'All']]
      .map(([v, l]) => `<button type="button" class="chip" data-f="${v}">${l}</button>`).join('')}</div>
    <div class="bk-grid list"></div>`);

  const draw = () => {
    const q = $el.find('.q').val().trim().toLowerCase();
    $el.find('[data-f]').removeClass('active').filter(`[data-f="${filter}"]`).addClass('active');
    const list = all.filter((s) => (filter === 'all' || (filter === 'active' && s.active) || (filter === 'overdue' && s.overdue) || s.status === filter)
      && (!q || `${s.booking.number} ${s.booking.partyName} ${s.booking.lines.map((l) => l.name).join(' ')}`.toLowerCase().includes(q)));
    if (filter === 'active' || filter === 'overdue') list.sort((a, b) => (a.booking.dueDate || '9999').localeCompare(b.booking.dueDate || '9999'));
    $el.find('.list').toggleClass('bk-grid', list.length > 0).html(list.length ? list.map(bookingCard).join('')
      : UI.emptyState(all.length ? 'No bookings match this filter' : `No ${k.one.toLowerCase()} bookings yet`, 'calendar2-check',
        canNew && !all.length ? `<a class="btn btn-primary btn-sm mt-3" href="${newHref}">Create the first booking</a>` : ''));
  };
  draw();
  $el.on('input', '.q', debounce(draw, 150));
  $el.on('click', '[data-f]', function () { filter = this.dataset.f; pref.set('bookingFilter', filter); draw(); });
}

// ---------- create / edit form ----------
async function renderForm(el, kindArg, editId) {
  const $el = $(el);
  let st;
  const key = storageKey('draft.booking');
  if (editId) {
    const s = await Bookings.load(editId);
    if (!s) throw new AppError('Booking not found.');
    if (s.booking.status === 'cancelled') throw new AppError('A cancelled booking cannot be edited.');
    const b = s.booking;
    const done = Object.fromEntries(s.lines.map((l) => [l.lineId, l.delivered]));
    st = { kind: b.kind, id: b.id, editId: b.id, number: b.number, partyId: b.partyId, partyName: b.partyName, date: b.date, dueDate: b.dueDate, site: b.site || '',
      note: b.note || '', discount: b.discount, taxRate: b.taxRate || 0, partyLocked: s.docs.some((d) => d.status !== 'void') || s.vouchers.some((v) => v.status !== 'void'),
      lines: b.lines.map((l) => ({ ...l, delivered: done[l.lineId] || 0 })) };
  } else {
    const kind = kindArg;
    const set = getSettings();
    st = { kind, id: uuid(), editId: null, partyId: null, partyName: '', date: today(), dueDate: '', site: '', note: '', discount: 0,
      taxRate: kind === 'sale' && set.taxEnabled ? num(set.taxRate) : 0, lines: [] };
    // A cart sent over from the sale screen ("Save as advance booking").
    try {
      const d = JSON.parse(localStorage.getItem(key) || 'null');
      if (d && d.kind === kind) { Object.assign(st, { partyId: d.partyId, partyName: d.partyName, discount: d.discount || 0, lines: d.lines.map((l) => ({ ...l, lineId: uuid() })) }); localStorage.removeItem(key); }
    } catch { localStorage.removeItem(key); }
  }
  const k = KINDS[st.kind];
  Auth.require(k.perm);
  const accounts = await payAccountList();
  const reserved = await Bookings.reservedByProduct();
  const back = editId ? `#/bookings/${encodeURIComponent(editId)}` : st.kind === 'sale' ? '#/bookings' : '#/bookings/suppliers';
  const priceOf = (p) => (st.kind === 'sale' ? p.salePrice : p.purchasePrice) || 0;

  $el.html(UI.pageHeader(editId ? `Edit ${st.number}` : `New ${k.title.toLowerCase()}`, '', back) + `
    <div class="row g-3">
      <div class="col-lg-8">
        <div class="card mb-3"><div class="card-body">
          <label class="form-label">${k.one} *</label>
          <button type="button" class="btn btn-light w-100 text-start btn-party mb-2" ${st.partyLocked ? 'disabled' : ''}><i class="bi bi-person me-2"></i><span></span><i class="bi bi-chevron-right float-end"></i></button>
          <div class="row g-2">
            <div class="col-6"><label class="form-label">Booking date</label><input type="date" class="form-control f-date" value="${esc(st.date)}" max="${today()}"></div>
            <div class="col-6"><label class="form-label">Expected ${st.kind === 'sale' ? 'delivery' : 'arrival'}</label><input type="date" class="form-control f-due" value="${esc(st.dueDate)}"></div>
            <div class="col-md-6"><label class="form-label">${st.kind === 'sale' ? 'Site / delivery address' : 'Quarry / reference'}</label><input class="form-control f-site" maxlength="200" value="${esc(st.site)}"></div>
            <div class="col-md-6"><label class="form-label">Note</label><input class="form-control f-note" maxlength="500" value="${esc(st.note)}"></div>
          </div></div></div>
        <div class="card mb-3"><div class="card-body">
          <label class="form-label">Marble items *</label>
          <div class="input-group mb-2"><span class="input-group-text"><i class="bi bi-search"></i></span><input type="search" class="form-control q" placeholder="Search marble by name, size, finish or code…" autocomplete="off"></div>
          <div class="pick-strip mb-2"></div>
          <div class="lines"></div></div></div>
      </div>
      <div class="col-lg-4"><div class="card bk-summary mb-3"><div class="card-body">
        <h2 class="h6 mb-3">Booking summary</h2>
        <div class="d-flex justify-content-between mb-2"><span>Subtotal</span><b class="money t-sub"></b></div>
        <label class="form-label">Discount on booking</label><input class="form-control mb-2 f-discount" inputmode="decimal" value="${st.discount || ''}" placeholder="0">
        <div class="d-flex justify-content-between mb-2 t-tax-row"><span>Tax (${st.taxRate}%)</span><b class="money t-tax"></b></div>
        <div class="d-flex justify-content-between align-items-end border-top pt-2 mb-3"><span>Total</span><span class="checkout-total money t-total"></span></div>
        ${editId ? '' : `<div class="row g-2 mb-1">
          <div class="col-7"><label class="form-label">Advance ${st.kind === 'sale' ? 'received' : 'paid'}</label><input class="form-control f-advance" inputmode="decimal" placeholder="0"></div>
          <div class="col-5"><label class="form-label">Via</label><select class="form-select f-account">${UI.options(accounts, pref.get('payAccount', 'cash'))}</select></div></div>
          <div class="d-flex gap-2 mb-2">${[25, 50, 100].map((p) => `<button type="button" class="btn btn-sm btn-outline-secondary flex-fill" data-pct="${p}">${p}%</button>`).join('')}</div>`}
        <div class="small text-body-secondary mb-3 t-remaining"></div>
        <div class="alert alert-danger py-2 small d-none f-error"></div>
        <button class="btn btn-primary btn-lg w-100 btn-save"><i class="bi bi-bookmark-check me-1"></i>${editId ? 'Save changes' : 'Confirm booking'}</button>
        <div class="form-text">Booking does not move stock. Stock and accounts change when goods are ${k.doneLc}.</div>
      </div></div></div>
    </div>`);

  const totals = () => Posting.previewDoc(st.lines, st.discount, st.taxRate);
  const drawTotals = () => {
    const t = totals();
    $el.find('.t-sub').text(t ? money(t.subtotal).replace(/&amp;/g, '&') : '—');
    $el.find('.t-tax').text(t ? fmtNum(t.tax) : '—');
    $el.find('.t-tax-row').toggleClass('d-none', !st.taxRate);
    $el.find('.t-total').text(t ? `${cur()} ${fmtNum(t.total)}` : '—');
    const adv = num($el.find('.f-advance').val());
    $el.find('.t-remaining').text(t && !editId && adv ? `Remaining after advance: ${cur()} ${fmtNum(t.total - adv)}` : '');
  };
  const drawLines = () => {
    $el.find('.btn-party span').text(st.partyName || `Select ${k.one.toLowerCase()}…`);
    $el.find('.lines').html(st.lines.length ? st.lines.map((l, i) => {
      const p = Catalog.product(l.productId);
      const r = reserved.get(l.productId);
      const hint = !p || p.trackStock === false ? '' : st.kind === 'sale' ? `In yard ${fmtQty(p.stock)}${r?.booked ? ` · already booked ${fmtQty(r.booked)}` : ''}` : `In yard ${fmtQty(p.stock)}${r?.incoming ? ` · already incoming ${fmtQty(r.incoming)}` : ''}`;
      return `<div class="bk-line" data-i="${i}">${UI.swatch(p || l, 'bk-swatch')}
        <div class="bk-line-main"><div class="name">${esc(l.name)}</div><div class="meta">${esc(hint)}${l.delivered ? ` · <b>${fmtQty(l.delivered)} ${k.doneLc}</b>` : ''}</div></div>
        <label class="bk-field"><span>Qty${l.unit ? ' (' + esc(l.unit) + ')' : ''}</span><input class="form-control l-qty" inputmode="decimal" value="${esc(l.qty)}"></label>
        <label class="bk-field"><span>Rate</span><input class="form-control l-rate" inputmode="decimal" value="${esc(l.rate)}"></label>
        <div class="bk-amt money">${fmtNum(num(l.qty) * num(l.rate))}</div>
        <button type="button" class="btn btn-light btn-sm l-rm" aria-label="Remove item" ${l.delivered ? 'disabled' : ''}><i class="bi bi-x-lg"></i></button></div>`;
    }).join('') : UI.emptyState('Pick the marble being booked', 'grid-3x3-gap'));
    drawTotals();
  };
  const drawStrip = () => {
    const q = $el.find('.q').val().trim();
    const list = Catalog.searchProducts(q, { limit: 12 });
    $el.find('.pick-strip').html(list.length ? list.map((p) => `<button type="button" class="pick-tile" data-id="${esc(p.id)}">${UI.swatch(p, 'pick-swatch')}<span class="n">${esc(p.name)}</span><span class="p money">${fmtNum(priceOf(p))}</span></button>`).join('')
      : `<div class="small text-body-secondary py-2">No marble matches.${Auth.can('product.edit') ? ' <a href="#" class="quick-add">Add new item</a>' : ''}</div>`);
  };
  const add = (p) => {
    if (!p) return;
    let i = st.lines.findIndex((l) => l.productId === p.id);
    if (i >= 0) st.lines[i].qty = round3(num(st.lines[i].qty) + 1);
    else i = st.lines.push({ lineId: uuid(), productId: p.id, name: p.name, unit: p.unit, qty: 1, rate: priceOf(p) }) - 1;
    drawLines();
    $el.find(`.bk-line[data-i="${i}"] .l-qty`).trigger('focus').trigger('select');
  };
  drawLines(); drawStrip();

  $el.on('input', '.q', debounce(drawStrip, 150));
  $el.on('keydown', '.q', (e) => { if (e.key === 'Enter') { e.preventDefault(); const q = e.target.value; add(Catalog.findByCode(q) || Catalog.searchProducts(q, { limit: 1 })[0]); } });
  $el.on('click', '.pick-tile', function () { add(Catalog.product(this.dataset.id)); });
  $el.on('click', '.quick-add', async (e) => {
    e.preventDefault();
    const { editProduct } = await import('./products.js');
    const p = await editProduct(null, { name: $el.find('.q').val().trim() });
    if (p) { $el.find('.q').val(''); drawStrip(); add(Catalog.product(p.id)); }
  });
  $el.on('input', '.l-qty, .l-rate', function () {
    const $line = $(this).closest('.bk-line'); const l = st.lines[+$line.data('i')];
    l[$(this).hasClass('l-qty') ? 'qty' : 'rate'] = this.value;
    $line.find('.bk-amt').text(fmtNum(num(l.qty) * num(l.rate)));
    drawTotals();
  });
  $el.on('focus', '.l-qty, .l-rate', function () { this.select(); });
  $el.on('click', '.l-rm', function () { st.lines.splice(+$(this).closest('.bk-line').data('i'), 1); drawLines(); });
  $el.on('input', '.f-discount', function () { st.discount = num(this.value); drawTotals(); });
  $el.on('input', '.f-advance', drawTotals);
  $el.on('click', '[data-pct]', function () { const t = totals(); if (t) { $el.find('.f-advance').val(round2(t.total * Number(this.dataset.pct) / 100)); drawTotals(); } });
  $el.on('click', '.btn-party', async () => {
    const p = await partyPicker(k.partyStore);
    if (p) { st.partyId = p.id; st.partyName = p.name; if (!editId && st.kind === 'sale' && !$el.find('.f-site').val()) $el.find('.f-site').val(p.address || ''); drawLines(); }
  });
  let busy = false;
  $el.on('click', '.btn-save', async function () {
    if (busy) return; busy = true;
    const $b = $(this).prop('disabled', true);
    $el.find('.f-error').addClass('d-none');
    try {
      const account = $el.find('.f-account').val();
      if (account) pref.set('payAccount', account);
      const { doc } = await Bookings.saveBooking({
        kind: st.kind, id: st.id, editId: st.editId, partyId: st.partyId, lines: st.lines, discount: st.discount, taxRate: st.taxRate,
        date: $el.find('.f-date').val() || today(), dueDate: $el.find('.f-due').val(), site: $el.find('.f-site').val(), note: $el.find('.f-note').val(),
        advance: $el.find('.f-advance').val(), accountId: account,
      });
      UI.toast(editId ? `${doc.number} updated` : `${doc.number} booked`);
      location.hash = `#/bookings/${encodeURIComponent(doc.id)}`;
    } catch (e) {
      console.warn(e);
      $el.find('.f-error').text(e.message || String(e)).removeClass('d-none');
    } finally { busy = false; $b.prop('disabled', false); }
  });
}

// ---------- deliver / receive ----------
export async function fulfilDialog(id) {
  const s = await Bookings.load(id);
  const b = s.booking; const k = KINDS[b.kind]; const isSale = b.kind === 'sale';
  const lines = s.lines.filter((l) => l.pending > EPS);
  if (!lines.length) { UI.toast('Nothing is pending on this booking.', 'info'); return null; }
  const accounts = await payAccountList();
  const docId = uuid();
  const available = Math.max(0, s.advance.available);
  const qtyOf = ($m) => Object.fromEntries(lines.map((l, i) => [l.lineId, $m.find(`[name=q${i}]`).val()]));

  return UI.formModal({
    title: `${k.verb} — ${b.number}`, size: 'lg', submitLabel: isSale ? 'Deliver & make invoice' : 'Receive into yard', submitClass: 'btn-primary',
    body: `<div class="d-flex align-items-center justify-content-between mb-2"><div><div class="fw-semibold">${esc(b.partyName)}</div><div class="small text-body-secondary">${fmtQty(s.pending)} pending of ${fmtQty(s.qty)}</div></div>
        <div class="btn-group btn-group-sm"><button type="button" class="btn btn-outline-secondary q-all">All pending</button><button type="button" class="btn btn-outline-secondary q-none">Clear</button></div></div>
      <div class="list-card mb-3">${lines.map((l, i) => {
        const p = Catalog.product(l.productId);
        const short = isSale && p && p.trackStock !== false;
        return `<div class="list-row flex-wrap">${UI.swatch(p || l, 'bk-swatch')}<div class="main" style="min-width:140px"><div class="title">${esc(l.name)}</div>
          <div class="sub">Pending <b>${fmtQty(l.pending)}</b> ${esc(l.unit)} @ ${fmtNum(l.rate)}${short ? ` · <span class="${p.stock < l.pending ? 'text-danger' : ''}">in yard ${fmtQty(p.stock)}</span>` : ''}</div></div>
          <div class="qty-ctl" data-max="${l.pending}"><button type="button" class="q-dec" aria-label="Less">−</button><input name="q${i}" class="q-in" inputmode="decimal" placeholder="0" aria-label="Quantity to ${k.verb.toLowerCase()}"><button type="button" class="q-inc" aria-label="More">+</button></div></div>`;
      }).join('')}</div>
      <div class="money-panel mb-3">
        <div class="d-flex justify-content-between align-items-end mb-2"><span>This ${isSale ? 'invoice' : 'purchase'}</span><span class="checkout-total money m-total">0.00</span></div>
        <div class="row g-2">
          <div class="col-6"><label class="form-label">Adjust from advance</label><input name="useAdvance" class="form-control" inputmode="decimal" ${available ? '' : 'readonly'}><div class="form-text">Available ${fmtNum(available)}</div></div>
          <div class="col-6"><label class="form-label">${isSale ? 'Cash received now' : 'Paid now'}</label><input name="paid" class="form-control" inputmode="decimal" placeholder="0"><div class="form-text"><a href="#" class="pay-full">Pay the rest in full</a></div></div>
          <div class="col-12"><label class="form-label">Account</label><select name="accountId" class="form-select">${UI.options(accounts, pref.get('payAccount', 'cash'))}</select></div>
        </div>
        <div class="alert py-2 small mb-0 mt-2 m-result"></div>
      </div>
      <div class="row g-2">
        <div class="col-6 col-md-3"><label class="form-label">Date</label><input type="date" name="date" class="form-control" value="${today()}" min="${esc(b.date)}" max="${today()}"></div>
        <div class="col-6 col-md-3"><label class="form-label">Vehicle no.</label><input name="vehicleNo" class="form-control" maxlength="40"></div>
        <div class="col-6 col-md-3"><label class="form-label">Driver</label><input name="driver" class="form-control" maxlength="60"></div>
        <div class="col-6 col-md-3"><label class="form-label">${isSale ? 'Note' : 'Supplier invoice'}</label><input name="${isSale ? 'note' : 'refNo'}" class="form-control"></div>
      </div>`,
    onShown: ($m) => {
      let advanceTouched = false;
      const update = () => {
        let plan;
        try { plan = Bookings.planDelivery(s, qtyOf($m)); } catch (e) {
          $m.find('.m-total').text('—'); $m.find('.m-result').attr('class', 'alert alert-danger py-2 small mb-0 mt-2 m-result').text(e.message);
          $m.closest('.modal').find('.btn-submit').prop('disabled', true); return;
        }
        if (!advanceTouched) $m.find('[name=useAdvance]').val(round2(Math.min(available, plan.total)) || '');
        const adv = num($m.find('[name=useAdvance]').val()); const paid = num($m.find('[name=paid]').val());
        const rest = round2(plan.total - adv - paid);
        $m.find('.m-total').text(`${cur()} ${fmtNum(plan.total)}`);
        const bad = adv > Math.min(available, plan.total) + 0.001 || rest < -0.001;
        const cls = bad ? 'danger' : rest > 0.001 ? 'warning' : 'success';
        const msg = !plan.items.length ? `Enter how many to ${k.verb.toLowerCase()} now.`
          : bad ? (adv > Math.min(available, plan.total) + 0.001 ? 'Advance adjustment is more than available or more than this invoice.' : 'Advance plus payment is more than this invoice.')
            : `${fmtQty(plan.qtyTotal)} now · <b>${fmtQty(s.pending - plan.qtyTotal)}</b> will stay pending. ${rest > 0.001 ? `<b>${cur()} ${fmtNum(rest)}</b> goes to the ${k.one.toLowerCase()} account.` : 'Fully settled.'}`;
        $m.find('.m-result').attr('class', `alert alert-${plan.items.length ? cls : 'secondary'} py-2 small mb-0 mt-2 m-result`).html(msg);
        $m.closest('.modal').find('.btn-submit').prop('disabled', bad || !plan.items.length);
      };
      const setQty = ($ctl, v) => { const max = Number($ctl.data('max')); const q = Math.max(0, Math.min(max, round3(v))); $ctl.find('input').val(q || ''); update(); };
      $m.on('click', '.q-inc, .q-dec', function () { const $c = $(this).closest('.qty-ctl'); setQty($c, num($c.find('input').val()) + ($(this).hasClass('q-inc') ? 1 : -1)); });
      $m.on('input', '.q-in, [name=paid]', update);
      $m.on('input', '[name=useAdvance]', () => { advanceTouched = true; update(); });
      $m.find('.q-all').on('click', () => { $m.find('.qty-ctl').each(function () { setQty($(this), Number($(this).data('max'))); }); });
      $m.find('.q-none').on('click', () => { $m.find('.q-in').val(''); update(); });
      $m.on('click', '.pay-full', (e) => {
        e.preventDefault();
        try { const t = Bookings.planDelivery(s, qtyOf($m)).total; $m.find('[name=paid]').val(round2(Math.max(0, t - num($m.find('[name=useAdvance]').val()))) || ''); update(); } catch { /* invalid qty is already shown */ }
      });
      update();
      $m.find('[name=q0]').trigger('focus');
    },
    onSubmit: async (v) => {
      pref.set('payAccount', v.accountId);
      const { doc } = await Bookings.fulfil({ id: docId, bookingId: id, qty: Object.fromEntries(lines.map((l, i) => [l.lineId, v['q' + i]])),
        useAdvance: v.useAdvance, paid: v.paid, accountId: v.accountId, date: v.date, vehicleNo: v.vehicleNo, driver: v.driver, note: v.note, refNo: v.refNo });
      return doc;
    },
  });
}

function afterFulfil(kind, doc) {
  const k = KINDS[kind]; const isSale = kind === 'sale';
  const sellable = !isSale && Auth.can('sale.create');
  const m = UI.modal({
    title: `${k.done} against ${doc.bookingNo}`, fullscreenMobile: false, scrollable: false,
    body: `<div class="text-center"><div class="done-seal"><i class="bi bi-truck"></i></div>
      <div class="h5 mt-3 mb-0">${esc(doc.number)}</div><div class="text-body-secondary">${fmtQty(doc.qtyTotal)} ${k.doneLc} · ${money(doc.total)}</div>
      <div class="alert ${doc.bookingPendingAfter > EPS ? 'alert-info' : 'alert-success'} mt-3 mb-0 py-2">${doc.bookingPendingAfter > EPS ? `<b>${fmtQty(doc.bookingPendingAfter)}</b> still pending on this booking` : 'Booking completed'}</div>
      ${doc.balance > 0.004 ? `<div class="alert alert-warning mt-2 mb-0 py-2">Balance due: <b>${money(doc.balance)}</b></div>` : ''}</div>`,
    footer: `<button class="btn btn-outline-secondary btn-print"><i class="bi bi-printer me-1"></i>Print</button>
      <a class="btn btn-outline-secondary" href="#/${k.docRoute}/${encodeURIComponent(doc.id)}"><i class="bi bi-eye me-1"></i>View</a>
      ${sellable ? '<button class="btn btn-success btn-sell"><i class="bi bi-cart-plus me-1"></i>Sell these now</button>' : ''}
      <button class="btn btn-primary flex-grow-1" data-bs-dismiss="modal">Done</button>`,
  });
  m.$el.find('.btn-print').on('click', () => Printer.printDocument(k.docKind, doc));
  m.$el.find('a').on('click', () => m.close());
  m.$el.find('.btn-sell').on('click', async () => {
    // Put the pieces just received into the sale cart (added to whatever is already there).
    const items = await idb.getAllByIndex('purchaseItems', 'purchaseId', doc.id);
    const key = storageKey('draft.sale');
    let draft = {};
    try { draft = JSON.parse(localStorage.getItem(key) || '{}'); } catch { draft = {}; }
    const add = items.map((i) => ({ productId: i.productId, name: i.name, unit: i.unit, qty: i.qty, rate: Catalog.product(i.productId)?.salePrice || 0, discount: 0 }));
    localStorage.setItem(key, JSON.stringify({ ...draft, mode: 'sale', lines: [...add, ...(draft.lines || [])] }));
    m.close(); await m.closed;
    location.hash = '#/pos';
  });
}

// ---------- advance / refund ----------
async function paymentDialog(s, refund = false) {
  const b = s.booking; const k = KINDS[b.kind]; const isSale = b.kind === 'sale';
  const accounts = await payAccountList();
  const max = Math.max(0, refund ? s.advance.available : round2(s.pendingValue - s.advance.available));
  if (max <= 0) { UI.toast(refund ? 'There is no unused advance to refund.' : 'The pending value is already covered by advance.', 'info'); return null; }
  const vid = uuid();
  const incoming = isSale !== refund;
  return UI.formModal({
    title: `${refund ? 'Refund advance' : 'Add advance'} — ${b.number}`, submitLabel: incoming ? 'Receive money' : 'Pay money',
    body: `<p class="small text-body-secondary">${esc(b.partyName)} · ${refund ? 'unused advance' : 'can still take up to'} <b>${money(max)}</b></p>
      <div class="row g-2">
        <div class="col-6"><label class="form-label">Amount</label><input name="amount" class="form-control form-control-lg" inputmode="decimal" value="${refund ? max : ''}" required></div>
        <div class="col-6"><label class="form-label">Account</label><select name="accountId" class="form-select form-select-lg">${UI.options(accounts, pref.get('payAccount', 'cash'))}</select></div>
        <div class="col-6"><label class="form-label">Date</label><input type="date" name="date" class="form-control" value="${today()}" max="${today()}"></div>
        <div class="col-6"><label class="form-label">Method / Ref</label><input name="method" class="form-control" placeholder="Cash, cheque no…"></div>
        <div class="col-12"><label class="form-label">Note</label><input name="note" class="form-control"></div>
        <div class="col-12"><div class="form-check form-switch"><input class="form-check-input" type="checkbox" name="print" id="bk-print"><label class="form-check-label" for="bk-print">Print receipt</label></div></div>
      </div>`,
    onSubmit: async (v) => {
      pref.set('payAccount', v.accountId);
      const { doc } = await Bookings.addPayment({ ...v, id: vid, bookingId: b.id, refund });
      UI.toast(`${doc.number} saved`);
      if (v.print) setTimeout(() => Printer.printDocument('voucher', doc), 300);
      return doc;
    },
  });
}

async function cancelDialog(s) {
  const b = s.booking; const k = KINDS[b.kind];
  const accounts = await payAccountList();
  const available = Math.max(0, s.advance.available);
  const refundId = uuid();
  return UI.formModal({
    title: `Cancel ${b.number}`, submitLabel: 'Cancel booking', submitClass: 'btn-danger',
    body: `<p>The <b>${fmtQty(s.pending)}</b> still pending will be released. Anything already ${k.doneLc} stays as it is.</p>
      <label class="form-label">Reason *</label><input name="reason" class="form-control mb-2">
      ${available ? `<div class="row g-2"><div class="col-6"><label class="form-label">Refund advance now</label><input name="refund" class="form-control" inputmode="decimal" value="${available}"></div>
        <div class="col-6"><label class="form-label">Account</label><select name="accountId" class="form-select">${UI.options(accounts, 'cash')}</select></div>
        <div class="col-12 form-text">Unused advance: ${fmtNum(available)}. Anything not refunded stays as credit on the ${k.one.toLowerCase()} account.</div></div>` : ''}`,
    onSubmit: async (v) => {
      if (!v.reason.trim()) throw new AppError('Enter a reason.');
      const r = await Bookings.cancelBooking({ id: b.id, reason: v.reason, refund: v.refund, accountId: v.accountId, refundId });
      UI.toast(`${r.number} cancelled`);
      return r;
    },
  });
}

// ---------- detail ----------
function ring(s) {
  const r = 52; const c = 2 * Math.PI * r;
  return `<div class="ring"><svg viewBox="0 0 120 120" aria-hidden="true"><circle cx="60" cy="60" r="${r}" class="ring-bg"/><circle cx="60" cy="60" r="${r}" class="ring-fg" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - s.progress)}"/></svg>
    <div class="ring-txt"><b>${fmtQty(s.pending)}</b><span>pending</span></div></div>`;
}
// One small slab per booked piece (for whole quantities up to 40), otherwise a progress bar.
function slabs(l) {
  if (!Number.isInteger(l.qty) || !Number.isInteger(l.delivered) || l.qty > 40) return progressBar({ progress: l.qty ? l.delivered / l.qty : 0 });
  return `<div class="slabs" aria-label="${l.delivered} of ${l.qty} done">${Array.from({ length: l.qty }, (_, i) => `<span class="${i < l.delivered ? 'on' : ''}" style="--i:${i}"></span>`).join('')}</div>`;
}

async function renderDetail(el, id) {
  const $el = $(el).off();
  const s = await Bookings.load(id);
  if (!s) { $el.html(UI.pageHeader('Booking', '', '#/bookings') + UI.emptyState('Booking not found', 'x-circle')); return; }
  const b = s.booking; const k = KINDS[b.kind]; const isSale = b.kind === 'sale';
  if (!isSale) Auth.require('purchase.manage');
  const listHref = isSale ? '#/bookings' : '#/bookings/suppliers';
  const canEdit = b.status !== 'cancelled' && Auth.can(k.perm);
  const canCancel = s.active && Auth.can(k.cancelPerm);
  const canReopen = b.status === 'cancelled' && Auth.can(k.cancelPerm);
  const canDeliver = s.active && Auth.can(k.deliverPerm);
  const canAdvance = s.active && Auth.can(k.perm) && s.pendingValue - s.advance.available > 0.004;
  const canRefund = s.advance.available > 0.004 && Auth.can(k.cancelPerm);
  const balance = await Posting.accountBalance(Posting.partyAccount(k.partyStore, b.partyId));
  const owed = isSale ? balance : -balance;

  const events = [
    ...s.docs.map((d) => ({ at: d.createdAt, date: d.date, icon: 'truck', tone: 'ev-goods', void: d.status === 'void', href: `#/${k.docRoute}/${d.id}`,
      title: `${k.done} ${fmtQty(d.qtyTotal)} · ${d.number}`, sub: [d.vehicleNo && `Vehicle ${d.vehicleNo}`, d.driver, d.advanceApplied ? `advance used ${fmtNum(d.advanceApplied)}` : '', d.balance > 0.004 ? `due ${fmtNum(d.balance)}` : ''].filter(Boolean).join(' · '), amount: d.total })),
    ...s.vouchers.map((v) => ({ at: v.createdAt, date: v.date, icon: v.bookingRefund ? 'arrow-counterclockwise' : 'cash-coin', tone: v.bookingRefund ? 'ev-refund' : 'ev-money', void: v.status === 'void', href: `#/vouchers/${v.id}`,
      title: `${v.bookingRefund ? 'Advance refunded' : 'Advance'} · ${v.number}`, sub: [v.accountName, v.method].filter(Boolean).join(' · '), amount: v.amount })),
  ].sort((a, b2) => b2.at.localeCompare(a.at));

  const stat = (label, value, hint = '') => `<div class="col-6 col-lg-3"><div class="card stat-card h-100"><div class="card-body py-3"><div class="stat-label">${label}</div><div class="stat-value money">${value}</div>${hint ? `<div class="small text-body-secondary">${hint}</div>` : ''}</div></div></div>`;

  $el.html(UI.pageHeader(b.number, `<button class="btn btn-light btn-sm btn-print"><i class="bi bi-printer"></i><span class="d-none d-sm-inline"> Booking slip</span></button>
      ${canEdit || canCancel || canReopen || canRefund ? `<div class="dropdown"><button class="btn btn-light btn-sm" data-bs-toggle="dropdown" aria-label="Actions"><i class="bi bi-three-dots-vertical"></i></button><ul class="dropdown-menu dropdown-menu-end">
        ${canEdit ? `<li><a class="dropdown-item" href="#/bookings/edit/${encodeURIComponent(id)}"><i class="bi bi-pencil me-2"></i>Edit booking</a></li>` : ''}
        ${canRefund ? '<li><button class="dropdown-item btn-refund"><i class="bi bi-arrow-counterclockwise me-2"></i>Refund advance</button></li>' : ''}
        ${canReopen ? '<li><button class="dropdown-item btn-reopen"><i class="bi bi-arrow-repeat me-2"></i>Reopen booking</button></li>' : ''}
        ${canCancel ? '<li><button class="dropdown-item text-danger btn-cancel"><i class="bi bi-x-circle me-2"></i>Cancel booking</button></li>' : ''}
      </ul></div>` : ''}`, listHref) + `
    <div class="slab-banner bk-hero mb-3">
      <div class="flex-grow-1 min-w-0">
        <div class="sb-l">${k.title}</div>
        <a class="bk-hero-name" href="#/${k.partyStore}/${encodeURIComponent(b.partyId)}">${esc(b.partyName)}</a>
        <div class="d-flex flex-wrap gap-2 my-2">${statusPill(s)}<span class="pill"><i class="bi bi-calendar3"></i>Booked ${fmtDate(b.date)}</span>${b.dueDate ? `<span class="pill"><i class="bi bi-alarm"></i>Expected ${fmtDate(b.dueDate)}</span>` : ''}</div>
        ${b.site ? `<div class="bk-hero-sub"><i class="bi bi-geo-alt me-1"></i>${esc(b.site)}</div>` : ''}
        ${b.note ? `<div class="bk-hero-sub"><i class="bi bi-chat-left-text me-1"></i>${esc(b.note)}</div>` : ''}
        <div class="d-flex flex-wrap gap-2 mt-3">
          ${canDeliver ? `<button class="btn hero-cta btn-fulfil"><i class="bi bi-truck me-1"></i>${isSale ? 'Deliver &amp; sell' : 'Receive goods'}</button>` : ''}
          ${canAdvance ? `<button class="btn btn-outline-light btn-advance"><i class="bi bi-cash-coin me-1"></i>Add advance</button>` : ''}
        </div>
      </div>
      <div class="bk-hero-ring">${ring(s)}<div class="small">${fmtQty(s.delivered)} of ${fmtQty(s.qty)} ${k.doneLc}</div></div>
    </div>
    ${b.status === 'cancelled' ? `<div class="alert alert-secondary">Cancelled by ${esc(b.cancelledBy)}${b.cancelReason ? ': ' + esc(b.cancelReason) : ''}. ${fmtQty(s.pending)} was released.</div>` : ''}
    <div class="row g-2 mb-3">
      ${stat('Booking total', money(b.total), b.discount ? `discount ${fmtNum(b.discount)}` : '')}
      ${stat(`${k.done} value`, money(s.deliveredValue), s.pendingValue ? `pending ${fmtNum(s.pendingValue)}` : '')}
      ${stat('Advance unused', money(s.advance.available), `taken ${fmtNum(s.advance.received)} · used ${fmtNum(s.advance.applied)}${s.advance.refunded ? ` · refunded ${fmtNum(s.advance.refunded)}` : ''}`)}
      ${stat(`${k.one} account`, money(Math.abs(owed)), Math.abs(owed) < 0.005 ? 'settled' : owed > 0 ? (isSale ? 'to receive (all invoices)' : 'to pay (all purchases)') : (isSale ? 'credit with you' : 'advance with supplier'))}
    </div>
    <div class="row g-3">
      <div class="col-lg-7">
        <div class="section-title mt-0"><h2>Booked marble</h2></div>
        ${s.lines.map((l) => {
          const p = Catalog.product(l.productId);
          return `<div class="card bk-item mb-2"><div class="card-body">
            <div class="d-flex align-items-center gap-3 mb-2">${UI.swatch(p || l, 'bk-swatch lg')}<div class="flex-grow-1 min-w-0"><div class="fw-semibold">${esc(l.name)}</div>
              <div class="small text-body-secondary">${esc([p?.size, p?.thickness, p?.finish].filter(Boolean).join(' · '))}${p?.size || p?.thickness || p?.finish ? ' · ' : ''}${fmtNum(l.rate)} per ${esc(l.unit || 'unit')}${p && p.trackStock !== false ? ` · in yard ${fmtQty(p.stock)}` : ''}</div></div>
              <div class="text-end money fw-bold">${fmtNum(l.amount)}</div></div>
            ${slabs(l)}
            <div class="bk-trio"><div><span>Booked</span><b>${fmtQty(l.qty)}</b></div><div><span>${k.done}</span><b>${fmtQty(l.delivered)}</b></div><div class="${l.pending > EPS ? 'hot' : ''}"><span>Pending</span><b>${fmtQty(l.pending)}</b></div></div>
          </div></div>`;
        }).join('')}
      </div>
      <div class="col-lg-5">
        <div class="section-title mt-0"><h2>Booking history</h2></div>
        <div class="card"><div class="card-body">
          <div class="timeline">${events.map((e) => `<a class="tl-item ${e.tone} ${e.void ? 'is-void' : ''}" href="${esc(e.href)}"><span class="tl-dot"><i class="bi bi-${e.icon}"></i></span>
            <div class="min-w-0 flex-grow-1"><div class="tl-title">${esc(e.title)}${e.void ? ' <span class="badge text-bg-danger">Void</span>' : ''}</div><div class="tl-sub">${fmtDate(e.date)}${e.sub ? ' · ' + esc(e.sub) : ''}</div></div><div class="tl-amt money">${fmtNum(e.amount)}</div></a>`).join('')}
            <div class="tl-item ev-start"><span class="tl-dot"><i class="bi bi-bookmark-star"></i></span><div><div class="tl-title">Booking created</div><div class="tl-sub">${fmtDate(b.date)} · ${esc(b.userName || '')}</div></div></div>
          </div></div></div>
      </div>
    </div>`);

  const reload = () => renderDetail(el, id);
  $el.on('click', '.btn-fulfil', async () => { try { const d = await fulfilDialog(id); if (d) { await reload(); afterFulfil(b.kind, d); } } catch (e) { UI.toastError(e); } });
  $el.on('click', '.btn-advance', async () => { if (await paymentDialog(s)) reload(); });
  $el.on('click', '.btn-refund', async () => { if (await paymentDialog(s, true)) reload(); });
  $el.on('click', '.btn-cancel', async () => { if (await cancelDialog(s)) reload(); });
  $el.on('click', '.btn-reopen', async () => { try { await Bookings.reopenBooking(id); UI.toast('Booking reopened'); reload(); } catch (e) { UI.toastError(e); } });
  $el.on('click', '.btn-print', () => Printer.printDocument('booking', s));
}

export default {
  async render(el, { params, setTitle }) {
    const [a, b] = params;
    if (!a) { setTitle('Advance bookings'); return renderList(el, 'sale'); }
    if (a === 'suppliers') { Auth.require('purchase.manage'); return renderList(el, 'purchase'); }
    if (a === 'new') { setTitle('New booking'); return renderForm(el, b === 'supplier' ? 'purchase' : 'sale'); }
    if (a === 'edit') { setTitle('Edit booking'); return renderForm(el, null, b); }
    setTitle('Booking');
    return renderDetail(el, a);
  },
};
