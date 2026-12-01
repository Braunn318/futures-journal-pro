'use strict';
// Mazání ve swing deníku (4.8.107): app/swing-delete.js + synchronizace, která smazané
// z cTraderu znovu nezaloží (planMcpSync, planOrderGroups, linkFills), evidence v readJournal.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../app/swing.js');
const G = require('../app/order-groups.js');
const M = require('../app/swing-merge.js');
const D = require('../app/swing-delete.js');
const { loadMain, loadFromSource, readRepoFile } = require('./helpers/extract');

const NOW = '2026-12-01T10:00:00.000Z';
const plain = v => JSON.parse(JSON.stringify(v));
const lotSizeOf = () => 100000;
const pos = (id, o = {}) => ({ id, symbolName: 'USDCHF', tradeSide: 'Sell', volumeInLots: 0.1, volumeInUnits: 10000, lotSize: 100000, entryPrice: 0.8125, openTime: '2026-11-20T09:00:00.000Z', stopLossPrice: 0.8165, takeProfitPrice: 0.805, ...o });
const hist = (id, o = {}) => ({ positionId: id, symbolName: 'USDCHF', side: 'Sell', volume: 10000, entryPrice: 0.8125, closePrice: 0.81, openTime: '2026-11-20T09:00:00.000Z', closeTime: '2026-11-21T09:00:00.000Z', grossProfit: 25, netProfit: 24, swap: 0, commission: -1, ...o });
const ct = (id, o = {}) => ({ id: 'ct_' + id, source: 'CTRADER', externalId: String(id), symbol: 'USDCHF', direction: 'short', orderType: 'LIMIT', price: 0.8125, sl: 0.8165, tp: 0.805, volume: 0.1, volumeInUnits: 10000, ...o });
const base = o => ({ trades: [], pendingOrders: [], orderGroups: [], ctraderDeleted: [], ...o });
const apply = (data, r) => { assert.equal(r.ok, true); return { ...data, ...r.data }; };
const del = { nowIso: NOW };

// Jedna synchronizace jako v syncSwingFromMcp.
function sync(data, { positions = [], history = [], orders = [] } = {}, nowIso = NOW) {
  const ids = D.deletedIds(data);
  const o = { deletedPositions: ids.positions, deletedOrders: ids.orders, nowIso, nowLocal: '2026-12-01T11:00', lotSizeOf, account: '222' };
  const st = G.syncStage(data.orderGroups, data.trades, orders, { positions, history }, { ...o, sources: ['MANUAL', 'CTRADER'] });
  const p = S.planMcpSync(st.trades, { positions, history }, o);
  return { data: { ...data, orderGroups: st.groups, trades: p.trades }, created: p.created + st.created, pairs: p.pairs };
}
const member = (id, state, o = {}) => ({ orderId: 'ct_' + id, source: 'CTRADER', price: 0.8125, sl: 0.8165, tp: 0.805, volume: 0.1, volumeInUnits: 10000, firstSeenAt: '2026-11-19T10:00:00.000Z', lastSeenAt: '2026-11-19T10:00:00.000Z', state,
  ...(state === 'FILLED' ? { fill: { positionId: 'ctrader-' + id, entryPrice: 0.8125, openedAt: '2026-11-20T10:00', openTime: '2026-11-20T09:00:00.000Z', volume: 0.1 } } : {}), ...o });
const group = (members, o = {}) => ({ id: 'g1', account: '111', symbol: 'USDCHF', direction: 'short', orderType: 'LIMIT', price: 0.8125, sl: 0.8165, groupManual: false, members,
  context: { swingSetup: 'M2 daily', images: [], targetLevels: {} }, contextFilledAt: '2026-11-19T10:00:00.000Z', tradeId: null, resolution: null, createdAt: NOW, updatedAt: NOW, ...o });

test('1: smazaná otevřená i uzavřená pozice se synchronizací nevrátí, ostatní ano; po povolení se načte', () => {
  const feed = { positions: [pos(1), pos(3, { symbolName: 'EURUSD' })], history: [hist(2)] };
  let d = sync(base(), feed).data;
  assert.equal(d.trades.length, 3);
  const kept = plain(d.trades.find(t => t.positionId === 'ctrader-3'));
  d = apply(d, D.deleteTrades(d, ['sw_ctrader-1', 'sw_ctrader-2'], del));
  assert.deepEqual(d.ctraderDeleted.map(e => e.type + ':' + e.id + ':' + e.deletedAt), ['position:ctrader-1:' + NOW, 'position:ctrader-2:' + NOW]);
  assert.match(d.ctraderDeleted[0].label, /USDCHF SHORT 0\.1 @ 0\.8125/);
  for (let i = 0; i < 2; i++) {
    const r = sync(d, feed);
    assert.equal(r.created, 0);
    assert.deepEqual(plain(r.data.trades), [kept]);
    d = r.data;
  }
  // z otevřené se mezitím stane uzavřená (a naopak nic)
  assert.equal(sync(d, { history: [hist(1), hist(2)] }).created, 0);
  const back = { ...d, ...D.restoreDeleted(d, ['position:ctrader-1']).data };
  const r = sync(back, feed);
  assert.equal(r.created, 1);
  assert.ok(r.data.trades.some(t => t.positionId === 'ctrader-1'));
  assert.ok(!r.data.trades.some(t => t.positionId === 'ctrader-2'));
});

test('1b: smazaná pozice se neptá na spárování; obchod, který pozici drží, se dál aktualizuje', () => {
  const manual = { id: 'm1', kind: 'SWING', source: 'MANUAL', symbol: 'USDCHF', direction: 'short', openedAt: '2026-11-20T10:01', entryPrice: 0.8125, volume: 0.1, exits: [] };
  const d = base({ trades: [manual], ctraderDeleted: [{ type: 'position', id: 'ctrader-1' }] });
  assert.equal(sync({ ...d, ctraderDeleted: [] }, { positions: [pos(1)] }).pairs.length, 1);
  const r = sync(d, { positions: [pos(1)] });
  assert.equal(r.pairs.length, 0);
  assert.deepEqual(plain(r.data.trades), [manual]);
  const owned = sync({ ...d, trades: [{ ...manual, positionId: 'ctrader-1' }] }, { history: [hist(1)] });
  assert.equal(owned.data.trades[0].exits.length, 1);
});

test('2: sloučený obchod – zapíšou se všechny jeho pozice', () => {
  const feed = { positions: [pos(1), pos(2)] };
  let d = sync(base(), feed).data;
  const m = M.mergeSwingTrades(d.trades, d.trades.map(t => t.id), { nowIso: NOW });
  assert.equal(m.ok, true);
  d = { ...d, trades: m.trades };
  d = apply(d, D.deleteTrades(d, [m.targetId], del));
  assert.deepEqual([...D.deletedIds(d).positions].sort(), ['ctrader-1', 'ctrader-2']);
  assert.deepEqual(sync(d, feed).data.trades, []);
});

test('3: obchod skupiny bez čekajících limitek – zmizí i skupina, nevrátí se ani s prázdným cTraderem', () => {
  let d = sync(base({ orderGroups: [group([member(1, 'FILLED'), member(2, 'GONE')])] })).data;
  assert.equal(d.trades.length, 1);
  d = apply(d, D.deleteTrades(d, [d.trades[0].id], del));
  assert.deepEqual(d.orderGroups, []);
  assert.deepEqual([...D.deletedIds(d).positions], ['ctrader-1']);
  assert.deepEqual([...D.deletedIds(d).orders].sort(), ['ct_1', 'ct_2']);
  assert.deepEqual(sync(d).data.trades, []);
  assert.deepEqual(sync(d, { positions: [pos(1)] }).data.trades, []);
});

test('4: obchod částečně naplněné skupiny – čekající limitka zůstane i s kontextem, obchod se nevrátí', () => {
  const live = { positions: [pos(1)], orders: [ct(2, { tp: 0.799 })] };
  let d = sync(base({ orderGroups: [group([member(1, 'FILLED'), member(2, 'PENDING', { tp: 0.799 })])] }), live).data;
  d = apply(d, D.deleteTrades(d, [d.trades[0].id], del));
  const g = d.orderGroups[0];
  assert.deepEqual(g.members.map(m => m.orderId), ['ct_2']);
  assert.equal(g.tradeId, null);
  assert.equal(g.context.swingSetup, 'M2 daily');
  assert.equal(G.groupView(g).status, 'PENDING');
  d = sync(d, live).data;
  assert.deepEqual(d.trades, []);
  assert.equal(d.orderGroups.length, 1);
});

test('5: limitky částečně naplněné skupiny – smaže se jen čekající, obchod se nemění', () => {
  const live = { positions: [pos(1)], orders: [ct(2)] };
  let d = sync(base({ orderGroups: [group([member(1, 'FILLED'), member(2, 'PENDING')])] }), live).data;
  const trade = plain(d.trades[0]);
  d = apply(d, D.deleteOrderGroups(d, [d.orderGroups[0]], del));
  assert.deepEqual(d.orderGroups[0].members.map(m => m.orderId), ['ct_1']);
  assert.equal(G.groupView(d.orderGroups[0]).status, 'FILLED', 'v Příkazech už není');
  const r = sync(d, live);
  assert.deepEqual(plain(r.data.trades), [trade]);
  assert.equal(r.data.orderGroups.length, 1);
  assert.equal(D.deleteOrder(d, d.orderGroups[0], 'ct_1').block, 'filled');
});

test('6: čekající skupina starého účtu i „limitky zmizely“ – zmizí; živá limitka se znovu neseskupí, jiná ano', () => {
  for (const state of ['PENDING', 'GONE']) {
    let d = base({ orderGroups: [group([member(1, state), member(2, state)])] });
    d = apply(d, D.deleteOrderGroups(d, d.orderGroups, del));
    assert.deepEqual(d.orderGroups, []);
    const again = D.deleteOrderGroups(d, [group([member(1, state)])], del);
    assert.equal(again.data.ctraderDeleted.length, 2, 'podruhé bez duplicit');
    const r = sync(d, { orders: [ct(1), ct(2), ct(3)] });
    assert.deepEqual(r.data.orderGroups.map(g => g.members.map(m => m.orderId)), [['ct_3']]);
    const back = { ...d, ...D.restoreDeleted(d, ['order:ct_1']).data };
    assert.deepEqual(sync(back, { orders: [ct(1), ct(2)] }).data.orderGroups[0].members.map(m => m.orderId), ['ct_1']);
  }
});

test('6b: skupina jen ze zobrazení (jiný účet / ještě neuložená) a nový člen uložené skupiny', () => {
  const foreign = { ...G.planOrderGroups([], [ct(9)], { nowIso: NOW, sources: ['CTRADER'], account: '?' }).groups[0], id: 'tmp_og_ct_9', transient: true };
  const other = group([member(1, 'PENDING')]);
  let d = apply(base({ orderGroups: [other] }), D.deleteOrderGroups(base({ orderGroups: [other] }), [foreign], del));
  assert.deepEqual([...D.deletedIds(d).orders], ['ct_9']);
  assert.deepEqual(plain(d.orderGroups), plain([other]));
  const r = G.planOrderGroups([], [ct(9)], { nowIso: NOW, deletedOrders: D.deletedIds(d).orders });
  assert.deepEqual(r.groups, []);
  assert.deepEqual([...D.deletedIds(apply(d, D.deleteOrder(d, { ...foreign, members: [member(8, 'PENDING')] }, 'ct_8', del))).orders], ['ct_9', 'ct_8']);
  // zobrazení zná o člena víc než uložená skupina
  d = apply(d, D.deleteOrderGroups(d, [{ ...other, members: [...other.members, member(5, 'PENDING')] }], del));
  assert.deepEqual([...D.deletedIds(d).orders].sort(), ['ct_1', 'ct_5', 'ct_9']);
});

test('7: ruční limitky – smazání skupiny i jedné limitky je odebere z pendingOrders a nic nezapíše do evidence', () => {
  const po = (id, tp) => ({ ...ct(1), id, tp, source: 'MANUAL', externalId: null });
  const orders = [po('po_a', 0.805), po('po_b', 0.799)];
  const groups = G.planOrderGroups([], orders, { nowIso: NOW }).groups;
  const d0 = base({ pendingOrders: orders, orderGroups: groups });
  const before = plain(d0);
  let d = apply(d0, D.deleteOrder(d0, groups[0], 'po_a', del));
  assert.deepEqual(plain(d0), before, 'vstup se nemění');
  assert.deepEqual(d.pendingOrders.map(o => o.id), ['po_b']);
  assert.deepEqual(d.orderGroups[0].members.map(m => m.orderId), ['po_b']);
  const last = apply(d, D.deleteOrder(d, d.orderGroups[0], 'po_b', del));
  assert.deepEqual([last.pendingOrders, last.orderGroups, last.ctraderDeleted], [[], [], []]);
  const all = apply(d0, D.deleteOrderGroups(d0, groups, del));
  assert.deepEqual([all.pendingOrders, all.orderGroups, all.ctraderDeleted], [[], [], []]);
});

test('8: SETUP_ONLY jde smazat i se skupinou; futures a nevybrané záznamy zůstanou', () => {
  const setup = { id: 's1', kind: 'SWING', recordType: 'SETUP_ONLY', symbol: 'USDCHF', direction: 'short', orderGroupId: 'g1' };
  const fut = { id: 'f1', instrument: 'MES', date: '2026-11-20' };
  const other = { id: 'o1', kind: 'SWING', symbol: 'EURUSD', direction: 'long', openedAt: '2026-11-20T10:00' };
  const d0 = base({ trades: [setup, fut, other], orderGroups: [group([member(1, 'GONE')], { tradeId: 's1', resolution: 'NO_FILL' })] });
  const d = apply(d0, D.deleteTrades(d0, ['s1', 'f1'], del));
  assert.deepEqual(d.trades, [fut, other]);
  assert.deepEqual(d.orderGroups, []);
  assert.equal(D.deleteTrades(d, ['f1', 'nic']).block, 'none');
});

test('9: smazanou pozici si nevezme jiná skupina', () => {
  const g = group([member(7, 'GONE', { goneAt: '2026-11-20T09:05:00.000Z' })]);
  const feed = { positions: [pos(1)], history: [] };
  const o = { nowIso: NOW, lotSizeOf };
  assert.equal(G.linkFills([g], [], feed, o).linked, 1, 'bez evidence by se spárovala');
  assert.equal(G.linkFills([g], [], feed, { ...o, deletedPositions: new Set(['ctrader-1']) }).linked, 0);
});

test('10: poškozená nebo chybějící evidence nevadí', () => {
  assert.deepEqual([...D.deletedIds(undefined).positions], []);
  const ids = D.deletedIds({ ctraderDeleted: [null, {}, { type: 'x', id: '1' }, { type: 'order', id: 'ct_1' }] });
  assert.deepEqual([[...ids.positions], [...ids.orders]], [[], ['ct_1']]);
});

test('11: evidence přežije readJournal() a zápis', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fj-swing-delete-'));
  try {
    const main = loadMain(['safeJournalId', 'journalPath', 'readJournal', 'writeJournalFile'], {
      fs, path, dataRoot: () => root, defaultJournalData: () => ({ trades: [], settings: [] }),
      deflateJournalImages: () => 0, remapRenamedImages: () => 0, backupJournalFile: () => ({ ok: true }), logInfo: () => {}
    });
    const ctraderDeleted = [{ type: 'position', id: 'ctrader-1', label: 'x', deletedAt: NOW }];
    main.writeJournalFile('j1', { trades: [], settings: [], ctraderDeleted });
    main.writeJournalFile('j1', main.readJournal('j1'));
    assert.deepEqual(plain(main.readJournal('j1').ctraderDeleted), ctraderDeleted);
    main.writeJournalFile('j2', { trades: [], settings: [] });
    assert.deepEqual(plain(main.readJournal('j2').ctraderDeleted), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ---- rozhraní: jediná cesta mazání (runSwingDelete) ----
function uiEnv({ confirm = true, backup = { ok: true } } = {}) {
  const calls = [];
  const disk = { trades: [{ id: 'a' }, { id: 'zDisku' }] };
  const globals = {
    activeJournalId: 'j1', db: { data: { trades: [{ id: 'a' }] } }, swingDeleteBusy: false, swingImportChain: Promise.resolve(),
    window: { desktopAPI: {
      backupJournal: async (id, reason) => { calls.push('backup:' + reason); return backup; },
      readJournal: async () => { calls.push('read'); return { ok: true, data: plain(disk) }; }
    } },
    showConfirm: async () => confirm, showToast: m => calls.push('toast:' + m),
    commitJournal: async fn => { const j = plain(globals.db.data); calls.push('commit'); const r = fn(j); calls.push(j); return r; },
    load: async () => calls.push('load'), renderPositionsTab: () => {}
  };
  // db se v runSwingDelete přiřazuje → stejný objekt globals jako kontext
  const api = loadFromSource(readRepoFile('app/swing-ui.js'), ['runSwingDelete'], globals);
  return { api, calls };
}
const dropA = j => ({ ok: true, data: { trades: j.trades.filter(t => t.id !== 'a') } });

test('12: UI – záloha před zápisem; zrušené potvrzení ani chyba zálohy nic nezapíšou', async () => {
  const ok = uiEnv();
  assert.equal(await ok.api.runSwingDelete('x', 'y', dropA), true);
  assert.deepEqual(ok.calls.slice(0, 3), ['backup:pred-smazanim', 'read', 'commit']);
  const no = uiEnv({ confirm: false });
  assert.equal(await no.api.runSwingDelete('x', 'y', dropA), false);
  assert.deepEqual(no.calls, []);
  const bad = uiEnv({ backup: { ok: false, error: 'plný disk' } });
  assert.equal(await bad.api.runSwingDelete('x', 'y', dropA), false);
  assert.ok(!bad.calls.includes('commit'));
  assert.match(bad.calls.at(-1), /^toast:Nic se nesmazalo: .*plný disk/);
});
