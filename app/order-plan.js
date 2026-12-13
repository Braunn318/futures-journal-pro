// Plánované SL / TP z příkazů NinjaTraderu (konektor v10, zpráva order_update).
//
// TradingAss (i ATM a ruční bracket) po naplnění vstupu posílá do NT8 obyčejné
// výstupní příkazy: StopMarket = Stop Loss, Limit = target (TradingAss jich má
// víc – T1, T2 …). Deník si u otevřené pozice pamatuje POČÁTEČNÍ ceny: první
// cenu, se kterou se každý příkaz objevil. Pozdější posun příkazu (BE, trail,
// ruční přetažení) plán nemění – rozhodnutí uživatele 2026-12-13.
//
// Čistá logika bez I/O; používá main.js (processOrderUpdate) a testy.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FJOrderPlan = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const STOP_TYPES = new Set(['StopMarket', 'StopLimit']);
  const TARGET_TYPES = new Set(['Limit', 'MIT']);
  // Příkaz, který přišel těsně před exekucí vstupu (jiný HTTP požadavek může
  // předběhnout), se ještě bere – čas příkazu smí být nejvýš tolik před vstupem.
  const BEFORE_OPEN_MS = 2000;
  const MAX_SEEN = 200;

  function num(v) {
    const n = Number(v);
    return Number.isFinite(n) && n !== 0 && Math.abs(n) < 1e12 ? n : null;
  }
  function timeMs(v) {
    const ms = Date.parse(v || '');
    return Number.isFinite(ms) ? ms : null;
  }

  function normalizeOrder(p) {
    if (!p || typeof p !== 'object') return null;
    const orderId = String(p.orderId || '').trim();
    if (!orderId) return null;
    return {
      orderId,
      account: String(p.account || ''),
      instrument: String(p.instrument || ''),
      instrumentFull: String(p.instrumentFull || p.instrument || ''),
      action: String(p.orderAction || ''),
      type: String(p.orderType || ''),
      limitPrice: num(p.limitPrice),
      stopPrice: num(p.stopPrice),
      quantity: Math.abs(Number(p.quantity) || 0),
      state: String(p.orderState || ''),
      time: p.time || '',
      name: String(p.orderName || ''),
      oco: String(p.oco || '')
    };
  }

  // Výstupní strana pozice: long zavírá prodej, short nákup.
  function isExitSide(order, side) {
    const a = String(order?.action || '');
    if (side === 'long') return a === 'Sell' || a === 'SellShort';
    if (side === 'short') return a === 'Buy' || a === 'BuyToCover';
    return false;
  }

  // Co příkaz znamená: stop = SL, limit / MIT = target. Jiné typy (Market) nic.
  function orderLevel(order) {
    if (!order) return null;
    if (STOP_TYPES.has(order.type) && order.stopPrice != null) return { kind: 'stop', price: order.stopPrice };
    if (order.type === 'Limit' && order.limitPrice != null) return { kind: 'target', price: order.limitPrice };
    if (order.type === 'MIT' && order.stopPrice != null) return { kind: 'target', price: order.stopPrice };
    return null;
  }

  function samePosition(order, position) {
    if (!order || !position) return false;
    if (String(position.account || '') !== order.account) return false;
    const full = String(position.instrumentFull || '');
    const root = String(position.instrument || '');
    return (full && full === order.instrumentFull) || (root && root === order.instrument);
  }

  // Referenční vstup pozice: cena prvního lotu, jinak průměr.
  function entryOf(position) {
    const ref = Number(position?.entryRefPrice);
    if (ref > 0) return ref;
    const lot = Array.isArray(position?.lots) && position.lots[0] ? Number(position.lots[0].price) : NaN;
    if (lot > 0) return lot;
    const avg = Number(position?.avgPrice);
    return avg > 0 ? avg : null;
  }

  // Vrátí nový plán (nebo ten samý objekt, když příkaz nic nemění).
  // plan = { slPrice, targets:[ceny], seen:{ orderId: 1 } }
  function applyOrderToPlan(plan, rawOrder, position) {
    const order = rawOrder && rawOrder.orderId && 'action' in rawOrder ? rawOrder : normalizeOrder(rawOrder);
    const current = plan && typeof plan === 'object' ? plan : null;
    if (!order || !position || !samePosition(order, position)) return current;
    if (!isExitSide(order, position.side)) return current;
    const level = orderLevel(order);
    if (!level) return current;
    const opened = timeMs(position.openedAt);
    const at = timeMs(order.time);
    if (opened != null && at != null && at < opened - BEFORE_OPEN_MS) return current;
    const seen = { ...(current?.seen || {}) };
    if (seen[order.orderId]) return current; // posun téhož příkazu = beze změny
    // Stop musí být na ztrátové a target na ziskové straně vstupu – jinak to
    // není SL / TP této pozice (např. čekající vstup opačného směru).
    const entry = entryOf(position);
    const dir = position.side === 'long' ? 1 : -1;
    if (entry != null) {
      const diff = (level.price - entry) * dir;
      if (level.kind === 'stop' && diff >= 0) return current;
      if (level.kind === 'target' && diff <= 0) return current;
    }
    seen[order.orderId] = 1;
    const keys = Object.keys(seen);
    if (keys.length > MAX_SEEN) for (const k of keys.slice(0, keys.length - MAX_SEEN)) delete seen[k];
    const next = {
      slPrice: current?.slPrice ?? null,
      targets: Array.isArray(current?.targets) ? [...current.targets] : [],
      seen
    };
    if (level.kind === 'stop') {
      if (next.slPrice == null) next.slPrice = level.price;
    } else if (!next.targets.some(p => Math.abs(p - level.price) < 1e-9)) {
      next.targets.push(level.price);
      if (entry != null) next.targets.sort((a, b) => Math.abs(a - entry) - Math.abs(b - entry));
    }
    return next;
  }

  // Co odejde s trade_closed: jen ceny, bez evidence příkazů. Nic = null.
  function planForTrade(plan) {
    if (!plan || typeof plan !== 'object') return null;
    const slPrice = num(plan.slPrice);
    const targets = (Array.isArray(plan.targets) ? plan.targets : []).map(num).filter(v => v != null);
    if (slPrice == null && !targets.length) return null;
    return { ...(slPrice != null ? { slPrice } : {}), ...(targets.length ? { targets } : {}), source: 'nt8-orders' };
  }

  return { normalizeOrder, isExitSide, orderLevel, samePosition, applyOrderToPlan, planForTrade, BEFORE_OPEN_MS };
}));
