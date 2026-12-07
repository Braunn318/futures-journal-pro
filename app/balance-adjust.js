'use strict';
// Úpravy zůstatku účtu (4.8.109).
//
// Korekce zůstatku („dummy obchod“): datum, částka se znaménkem a komentář.
// Ukládá se do nastavení deníku `settings.balanceAdjustments`, NIKDY jako
// záznam v `trades` – proto ji žádná statistika, kalendář, equity, drawdown,
// CSV ani AI export nevidí. Mění jen zobrazený aktuální stav účtu.
//
// Tvar položky: { id, date:'YYYY-MM-DD', amount:<číslo ≠ 0, USD>, comment, createdAt }

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.FJBalanceAdj = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {

  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  function validDate(d) {
    if (typeof d !== 'string' || !DATE_RE.test(d)) return false;
    const t = new Date(d + 'T00:00:00Z');
    return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
  }

  function amountOf(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(typeof v === 'string' ? v.replace(',', '.').replace(/\s+/g, '') : v);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
  }

  // Chybová hláška pro formulář, nebo null. Komentář je volitelný.
  function validateEntry(e) {
    const x = e || {};
    if (!validDate(x.date)) return 'Zadej platné datum.';
    const a = amountOf(x.amount);
    if (a === null) return 'Zadej částku (kladnou nebo zápornou).';
    if (a === 0) return 'Částka nesmí být nula.';
    return null;
  }

  // Platné položky seřazené podle data (neplatné se jen přeskočí – v uložených
  // datech zůstávají, nic se nemaže).
  function normalizeList(list) {
    if (!Array.isArray(list)) return [];
    return list
      .filter(x => x && validateEntry(x) === null)
      .map(x => ({ ...x, amount: amountOf(x.amount), comment: typeof x.comment === 'string' ? x.comment : '' }))
      .sort((a, b) => a.date.localeCompare(b.date) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  }

  // Součet úprav v rozsahu {from, to} (včetně krajů); bez rozsahu všechny.
  function sumAdjustments(list, range) {
    const r = range || {};
    const sum = normalizeList(list)
      .filter(x => (!r.from || x.date >= r.from) && (!r.to || x.date <= r.to))
      .reduce((s, x) => s + x.amount, 0);
    return Math.round(sum * 100) / 100;
  }

  function countAdjustments(list, range) {
    const r = range || {};
    return normalizeList(list).filter(x => (!r.from || x.date >= r.from) && (!r.to || x.date <= r.to)).length;
  }

  return { validateEntry, normalizeList, sumAdjustments, countAdjustments, amountOf, validDate };
}));
