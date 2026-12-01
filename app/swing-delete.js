'use strict';
// Mazání ve swing deníku (4.8.107): obchody, otevřené pozice, plánované obchody (skupiny
// limitek) i jednotlivé limitky – bez ohledu na účet a bez spuštěného cTraderu.
//
// Co pochází z cTraderu, zapíše se do evidence deníku `ctraderDeleted`
// [{ type: 'position' | 'order', id, label, deletedAt }] a synchronizace (planMcpSync,
// planOrderGroups, linkFills) ani import z cBota to znovu nezaloží, dokud to uživatel
// nepovolí (restoreDeleted). Pozice = "ctrader-<id>", limitka = "ct_<id>".
//
// Čisté funkce nad kopiemi dat. Vrací { ok, data, … }, kde `data` jsou jen dotčené klíče
// deníku (Object.assign do kopie deníku v commitJournal). Do cTraderu se nic neposílá.

(function (root, factory) {
  const isNode = typeof module !== 'undefined' && module.exports;
  const swing = () => (isNode ? require('./swing.js') : root.FJSwing);
  const api = factory(swing);
  if (isNode) module.exports = api;
  if (root) root.FJSwingDelete = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function (FJSwing) {

  const TYPES = ['position', 'order'];
  const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const list = v => (Array.isArray(v) ? v : []);
  const keyOf = e => e.type + ':' + e.id;

  // Platné položky evidence (poškozený řádek se jen přeskočí).
  function deletedEntries(data) {
    return list(data && data.ctraderDeleted).filter(e => e && TYPES.includes(e.type) && e.id);
  }
  function deletedIds(data) {
    const out = { positions: new Set(), orders: new Set() };
    for (const e of deletedEntries(data)) (e.type === 'position' ? out.positions : out.orders).add(String(e.id));
    return out;
  }

  function open(data) {
    return {
      trades: [...list(data && data.trades)],
      pendingOrders: [...list(data && data.pendingOrders)],
      orderGroups: list(data && data.orderGroups).map(clone),
      ctraderDeleted: list(data && data.ctraderDeleted).map(clone)
    };
  }
  function remember(d, type, id, label, nowIso) {
    if (!id || deletedEntries(d).some(e => e.type === type && String(e.id) === String(id))) return;
    d.ctraderDeleted.push({ type, id: String(id), label, deletedAt: nowIso });
  }
  const side = x => (x.direction === 'short' ? 'SHORT' : 'LONG');
  const tradeLabel = t => [t.symbol || '—', side(t), t.volume != null ? t.volume : '', t.entryPrice != null ? '@ ' + t.entryPrice : '',
    t.openedAt ? '· ' + String(t.openedAt).replace('T', ' ') : ''].filter(v => v !== '').join(' ');
  function orderLabel(g, m) {
    const price = m.price != null ? m.price : g.price;
    return [g.symbol || '—', side(g), g.orderType === 'STOP' ? 'Stop' : 'Limit', m.volume != null ? m.volume : '', price != null ? '@ ' + price : '',
      m.tp != null ? '· TP ' + m.tp : ''].filter(v => v !== '').join(' ');
  }
  // Limitka pryč: ruční ze seznamu limitek, z cTraderu do evidence.
  function dropOrder(d, g, m, nowIso) {
    if (m.source === 'CTRADER') remember(d, 'order', m.orderId, orderLabel(g, m), nowIso);
    else d.pendingOrders = d.pendingOrders.filter(o => !(o && String(o.id) === String(m.orderId)));
  }
  const tradeOfGroup = (d, g) => d.trades.find(t => t && FJSwing().isSwingRecord(t) && ((g.tradeId && t.id === g.tradeId) || t.orderGroupId === g.id)) || null;

  // Smaže swing obchody (i otevřené pozice a SETUP_ONLY; futures záznam nikdy). Skupina
  // limitek smazaného obchodu přijde o naplněné členy – jinak by z nich planGroupTrades
  // založil obchod znovu. Čekající limitky zůstanou v Příkazech i s kontextem.
  function deleteTrades(data, ids, opts = {}) {
    const S = FJSwing();
    const nowIso = opts.nowIso || new Date().toISOString();
    const want = new Set(ids || []);
    const d = open(data);
    const gone = d.trades.filter(t => S.isSwingRecord(t) && want.has(t.id));
    if (!gone.length) return { ok: false, block: 'none', removed: [] };
    d.trades = d.trades.filter(t => !gone.includes(t));
    const pids = new Set();
    for (const t of gone) {
      for (const part of [t, ...list(t.mergedFrom)]) {
        for (const pid of S.tradePositionIds(part)) { pids.add(pid); remember(d, 'position', pid, tradeLabel(t), nowIso); }
      }
    }
    const groupIds = new Set(gone.flatMap(t => [t, ...list(t.mergedFrom)]).map(t => t && t.orderGroupId).filter(Boolean));
    const tradeIds = new Set(gone.map(t => t.id));
    d.orderGroups = d.orderGroups.filter(g => {
      if (!groupIds.has(g.id) && !tradeIds.has(g.tradeId)) return true;
      if (tradeIds.has(g.tradeId)) g.tradeId = null;
      const survivor = tradeOfGroup(d, g);
      g.members = list(g.members).filter(m => {
        if (m.state !== 'FILLED') return true;
        const pid = m.fill && m.fill.positionId;
        if (survivor && !pids.has(pid)) return true;
        if (pid) remember(d, 'position', pid, orderLabel(g, m), nowIso);
        dropOrder(d, g, m, nowIso);
        return false;
      });
      g.updatedAt = nowIso;
      if (survivor) return true;
      g.resolution = null;
      if (g.members.some(m => m.state === 'PENDING')) return true;
      for (const m of g.members) dropOrder(d, g, m, nowIso);
      return false;
    });
    return { ok: true, data: d, removed: gone.map(t => t.id) };
  }

  // Skupina po smazání limitek: obchod, který z ní vznikl, se nemění (skupina dál drží
  // jeho naplnění). `false` = skupina nemá co nést a odstraní se.
  function keepGroup(d, g, nowIso) {
    const trade = tradeOfGroup(d, g);
    g.updatedAt = nowIso;
    if (!trade) return g.members.length > 0;
    g.tradeId = trade.id;
    return true;
  }

  // Smaže plánované obchody (skupiny limitek). `groups` = skupiny ze zobrazení – uložené
  // i neuložené (nová limitka před zápisem, limitky jiného účtu; u těch se jen zapíšou id).
  function deleteOrderGroups(data, groups, opts = {}) {
    const nowIso = opts.nowIso || new Date().toISOString();
    const d = open(data);
    let removed = 0;
    for (const view of groups || []) {
      if (!view || !view.id) continue;
      const i = d.orderGroups.findIndex(g => g.id === view.id);
      const g = i >= 0 ? d.orderGroups[i] : null;
      const known = new Set(g ? list(g.members).map(m => m.orderId) : []);
      // členové, které zatím zná jen zobrazení
      for (const m of list(view.members)) if (!known.has(m.orderId) && m.state !== 'FILLED') dropOrder(d, view, m, nowIso);
      if (g) {
        const trade = tradeOfGroup(d, g);
        const out = m => (trade ? m.state === 'PENDING' : true);
        for (const m of list(g.members)) if (out(m)) dropOrder(d, g, m, nowIso);
        g.members = list(g.members).filter(m => !out(m));
        if (!keepGroup(d, g, nowIso)) d.orderGroups.splice(i, 1);
      }
      removed++;
    }
    return removed ? { ok: true, data: d, removed } : { ok: false, block: 'none', removed: 0 };
  }

  // Smaže jednu limitku skupiny. Naplněnou ne – tu nese obchod (maže se obchod).
  function deleteOrder(data, view, orderId, opts = {}) {
    const nowIso = opts.nowIso || new Date().toISOString();
    const d = open(data);
    const id = String(orderId);
    const i = d.orderGroups.findIndex(g => view && g.id === view.id);
    const g = i >= 0 ? d.orderGroups[i] : null;
    const stored = g && list(g.members).find(m => String(m.orderId) === id);
    const m = stored || list(view && view.members).find(x => String(x.orderId) === id);
    if (!m) return { ok: false, block: 'none' };
    if (m.state === 'FILLED') return { ok: false, block: 'filled' };
    dropOrder(d, g || view, m, nowIso);
    if (stored) {
      g.members = g.members.filter(x => x !== stored);
      if (!keepGroup(d, g, nowIso)) d.orderGroups.splice(i, 1);
    }
    return { ok: true, data: d, removed: 1 };
  }

  // Povolí znovu načíst vybrané položky evidence (klíče "position:…" / "order:…").
  function restoreDeleted(data, keys) {
    const drop = new Set(keys || []);
    return { ok: true, data: { ctraderDeleted: list(data && data.ctraderDeleted).filter(e => !(e && drop.has(keyOf(e)))).map(clone) } };
  }

  return { deletedEntries, deletedIds, keyOf, deleteTrades, deleteOrderGroups, deleteOrder, restoreDeleted };
}));
