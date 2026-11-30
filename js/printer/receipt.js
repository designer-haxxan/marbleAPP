// Builds a printer-independent receipt model and renders it to ESC/POS bytes or HTML.
import * as idb from '../db/idb.js';
import { getSettings } from '../core/settings.js';
import { fmtNum, fmtQty, fmtDateTime, fmtDate, esc, localDate } from '../core/utils.js';
import { EscPos, isPlain } from './escpos.js';
import * as Raster from './raster.js';

const TITLES = { sale: 'SALES RECEIPT', purchase: 'PURCHASE', saleReturn: 'SALE RETURN', purchaseReturn: 'PURCHASE RETURN', receipt: 'PAYMENT RECEIPT', payment: 'PAYMENT VOUCHER', transfer: 'TRANSFER' };

// Booking slip, built from a booking summary (see services/bookings.js).
function bookingSlip(m, s) {
  const b = s.booking;
  const isSale = b.kind === 'sale';
  m.title = isSale ? 'ADVANCE BOOKING' : 'SUPPLIER BOOKING';
  m.void = false;
  m.info.push(['No', b.number], ['Date', fmtDate(b.date)], [isSale ? 'Customer' : 'Supplier', b.partyName]);
  if (b.dueDate) m.info.push(['Expected', fmtDate(b.dueDate)]);
  if (b.site) m.info.push([isSale ? 'Site' : 'Ref', b.site]);
  m.info.push(['Status', b.status === 'cancelled' ? 'Cancelled' : s.pending ? 'Pending' : 'Completed']);
  m.items = s.lines.map((l) => ({ name: `${l.name} (${isSale ? 'delivered' : 'received'} ${fmtQty(l.delivered)}, pending ${fmtQty(l.pending)})`, qty: l.qty, unit: l.unit, rate: l.rate, amount: l.amount }));
  m.totals.push(['Subtotal', b.subtotal]);
  if (b.discount) m.totals.push(['Discount', -b.discount]);
  if (b.tax) m.totals.push([`Tax (${b.taxRate}%)`, b.tax]);
  m.totals.push(['BOOKING TOTAL', b.total, true], ['Advance taken', s.advance.received]);
  if (s.advance.applied) m.totals.push(['Advance adjusted', -s.advance.applied]);
  if (s.advance.refunded) m.totals.push(['Advance refunded', -s.advance.refunded]);
  m.totals.push(['Advance unused', s.advance.available, true]);
  if (b.note) m.note = b.note;
  return m;
}

export async function buildReceipt(kind, doc) {
  const s = getSettings();
  const b = s.business;
  const m = { header: [b.name, b.address, b.phone ? 'Tel: ' + b.phone : '', b.taxNo ? 'Tax No: ' + b.taxNo : ''].filter(Boolean), title: TITLES[kind] || kind.toUpperCase(),
    info: [], items: [], totals: [], footer: b.footer || '', void: doc.status === 'void' };
  if (kind === 'booking') return bookingSlip(m, doc);
  const sameDay = doc.createdAt && localDate(new Date(doc.createdAt)) === doc.date;
  m.info.push(['No', doc.number], ['Date', sameDay ? fmtDateTime(doc.createdAt) : fmtDate(doc.date)]);
  if (doc.userName) m.info.push(['User', doc.userName]);

  if (kind === 'sale' || kind === 'purchase') {
    const items = await idb.getAllByIndex(kind === 'sale' ? 'saleItems' : 'purchaseItems', kind === 'sale' ? 'saleId' : 'purchaseId', doc.id);
    const list = items.length ? items : (doc.voidedItems || []);
    list.sort((a, b) => a.line - b.line);
    m.info.push([kind === 'sale' ? 'Customer' : 'Supplier', kind === 'sale' ? doc.customerName : doc.supplierName]);
    if (doc.bookingNo) m.info.push(['Booking', doc.bookingNo]);
    if (doc.vehicleNo) m.info.push(['Vehicle', doc.vehicleNo]);
    if (doc.driver) m.info.push(['Driver', doc.driver]);
    m.items = list.map((i) => ({ name: i.name, qty: i.qty, unit: i.unit, rate: i.rate, discount: i.discount, amount: i.amount }));
    m.totals.push(['Subtotal', doc.subtotal]);
    if (doc.discount) m.totals.push(['Discount', -doc.discount]);
    if (doc.tax) m.totals.push([`Tax (${doc.taxRate}%)`, doc.tax]);
    m.totals.push(['TOTAL', doc.total, true]);
    if (kind === 'sale' && doc.tendered > doc.paid) m.totals.push(['Cash tendered', doc.tendered]);
    if (doc.advanceApplied) m.totals.push(['Advance adjusted', doc.advanceApplied]);
    m.totals.push(['Paid', doc.paid]);
    if (doc.change) m.totals.push(['Change', doc.change]);
    if (doc.balance) m.totals.push(['Balance due', doc.balance, true]);
    if (doc.bookingNo) m.totals.push(['Booking qty pending', fmtQty(doc.bookingPendingAfter), false, true]);
    m.payment = doc.paid ? doc.paymentAccountName : doc.advanceApplied ? 'Booking advance' : 'Credit';
  } else if (kind === 'saleReturn' || kind === 'purchaseReturn') {
    m.info.push(['Against', doc.docNo], [kind === 'saleReturn' ? 'Customer' : 'Supplier', doc.partyName || '']);
    m.items = doc.items.map((i) => ({ name: i.name, qty: i.qty, unit: i.unit, rate: i.rate, amount: i.amount }));
    m.totals.push(['RETURN TOTAL', doc.total, true]);
    m.totals.push([kind === 'saleReturn' ? 'Refunded' : 'Refund received', doc.refund]);
    m.payment = doc.refund ? doc.refundAccountName : 'Adjusted to account';
  } else {
    const party = { receipt: 'Received from', payment: 'Paid to', transfer: 'To account' }[doc.type];
    m.title = TITLES[doc.type];
    m.info.push([party, doc.counterName], [doc.type === 'transfer' ? 'From account' : 'Account', doc.accountName]);
    if (doc.note) m.info.push(['Note', doc.note]);
    m.totals.push(['AMOUNT', doc.amount, true]);
  }
  if (doc.note && kind !== 'voucher') m.note = doc.note;
  return m;
}

// Async because Urdu/non-Latin lines are rendered with the Jameel Noori Nastaleeq web font.
export async function toEscPos(m, width = 58) {
  await Raster.ensureFont();
  const p = new EscPos(width, Raster, { imageMode: getSettings().printer.imageMode });
  const cur = getSettings().currency;
  p.align('center');
  m.header.forEach((h, i) => { if (i === 0) p.bold(true).size(true).wrap(h, Math.floor(p.cols / 2)).size(false).bold(false); else p.wrap(h); });
  p.hr().bold(true).line(m.title).bold(false);
  if (m.void) p.bold(true).line('*** VOID ***').bold(false);
  p.align('left');
  m.info.forEach(([k, v]) => p.lr(k + ':', String(v ?? '')));
  if (m.items.length) {
    p.hr();
    m.items.forEach((i) => {
      p.wrap(i.name);
      p.lr(`  ${fmtQty(i.qty)} ${i.unit || ''} x ${fmtNum(i.rate)}`, fmtNum(i.amount));
      if (i.discount) p.lr('  Discount', '-' + fmtNum(i.discount));
    });
  }
  p.hr();
  m.totals.forEach(([k, v, strong, plain]) => { if (strong) p.bold(true); p.lr(k, plain ? String(v) : `${v < 0 ? '-' : ''}${cur} ${fmtNum(Math.abs(v))}`); if (strong) p.bold(false); });
  if (m.payment) p.lr('Payment', m.payment);
  if (m.note) { p.hr(); p.wrap('Note: ' + m.note); }
  p.hr().align('center');
  if (m.footer) p.wrap(m.footer);
  p.feed(3).cut();
  return p.bytes();
}

// Urdu/RTL text is wrapped so it uses Jameel Noori Nastaleeq and right-to-left layout.
const t = (s) => (isPlain(s) ? esc(s) : `<span class="ur" dir="auto">${esc(s)}</span>`);

export function toHTML(m, width = 58) {
  const cur = esc(getSettings().currency);
  const row = (l, r, cls = '') => `<tr class="${cls}"><td>${l}</td><td class="r">${r}</td></tr>`;
  return `<div class="receipt w${Number(width) === 80 ? 80 : 58}">
    ${m.header.map((h, i) => `<div class="c ${i === 0 ? 'b big' : ''}">${t(h)}</div>`).join('')}
    <hr><div class="c b">${esc(m.title)}</div>${m.void ? '<div class="c b">*** VOID ***</div>' : ''}
    <table>${m.info.map(([k, v]) => row(esc(k) + ':', t(v))).join('')}</table>
    ${m.items.length ? '<hr><table>' + m.items.map((i) => `<tr><td colspan="2">${t(i.name)}</td></tr>${row(`&nbsp;&nbsp;${fmtQty(i.qty)} ${esc(i.unit || '')} x ${fmtNum(i.rate)}`, fmtNum(i.amount))}${i.discount ? row('&nbsp;&nbsp;Discount', '-' + fmtNum(i.discount)) : ''}`).join('') + '</table>' : ''}
    <hr><table>${m.totals.map(([k, v, strong, plain]) => row(esc(k), plain ? esc(v) : `${v < 0 ? '-' : ''}${cur} ${fmtNum(Math.abs(v))}`, strong ? 'b' : '')).join('')}
    ${m.payment ? row('Payment', t(m.payment)) : ''}</table>
    ${m.note ? `<hr><div>Note: ${t(m.note)}</div>` : ''}
    <hr>${m.footer ? `<div class="c">${t(m.footer)}</div>` : ''}</div>`;
}
