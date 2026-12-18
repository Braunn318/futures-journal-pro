'use strict';
// Ticky po výstupu se nedoplňovaly (2026-12-18): v NT8 běžel konektor v10, ač
// soubor byl v11 (bez F5). Požadavek čekal navždy, odhad ze svíček se nevyžádal,
// restart frontu zahodil a aplikace nic nehlásila.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadMain, loadRenderer } = require('./helpers/extract');
const FJPostExit = require('../app/post-exit.js');
const FJMarketBars = require('../app/market-bars.js');
const FJMarket = require('../app/market-data.js');

const plain = v => JSON.parse(JSON.stringify(v));
const ON = FJMarket.setEnabled(FJMarket.cleanMarketSettings({}), true);
const EXIT = '2026-12-18T15:36:49.824Z';

function harness({ events = [] } = {}) {
  const clock = { t: Date.parse(EXIT) };
  const queue = FJMarketBars.createMarketQueue({ now: () => clock.t });
  const sent = [];
  const m = loadMain(['marketPoll', 'MARKET_POLL_FRESH_MS', 'runningConnectorVersion', 'noteMarketPoll', 'connectorNeedsCompile',
    'SNAPSHOT_CONNECTOR_VERSION', 'POSTEXIT_CONNECTOR_VERSION', 'marketTakeForConnector', 'marketPostExitFallback',
    'marketAfterPositionClosed', 'postExitTimes', 'planBackfillPostExits'], {
    Date: class extends Date { constructor(...a) { if (a.length) super(...a); else super(clock.t); } static now() { return clock.t; } },
    FJPostExit: { ...FJPostExit, planPostExitBackfill: o => FJPostExit.planPostExitBackfill({ ...o, now: clock.t }) },
    marketQueue: () => queue, marketOn: k => FJMarket.isOn(ON, k), marketSettingsNow: () => ON,
    localDateOf: iso => String(iso).slice(0, 10), logError: () => {},
    readStoredPostExits: () => ({}), readCaptureEvents: () => events,
    mainWindow: { isDestroyed: () => false, webContents: { send: (ch, d) => sent.push([ch, plain(d)]) } }
  });
  return { m, clock, queue, sent };
}
const closed = { executionId: 'X1', instrument: 'MES', instrumentFull: 'MES 03-27', time: EXIT };

test('konektor v10: po okně svíčky dne právě jednou, ticky čekají na v11', () => {
  const h = harness();
  h.m.marketAfterPositionClosed(closed);
  h.clock.t += 10 * 60000;
  assert.deepEqual(plain(h.m.marketTakeForConnector(10)), [], 'okno ještě běží');
  h.clock.t += 21 * 60000;
  const first = h.m.marketTakeForConnector(10);
  assert.deepEqual(first.map(r => [r.type, r.day, r.time]), [['bars', '2026-12-18', EXIT]]);
  h.queue.done(first[0].id, true);
  assert.deepEqual(plain(h.m.marketTakeForConnector(10)), [], 'podruhé už ne');
  const ticks = h.m.marketTakeForConnector(11);
  assert.deepEqual(ticks.map(r => [r.type, r.executionId]), [['postexit', 'X1']]);
});

test('konektor v10: svíčky rozdané před koncem okna zálohu nezruší', () => {
  const h = harness();
  h.m.marketAfterPositionClosed(closed);
  h.clock.t += 30 * 60000;
  h.queue.enqueue({ root: 'MES', day: '2026-12-18', reason: 'close' });
  const early = h.m.marketTakeForConnector(10)[0];
  h.clock.t += 60000;
  assert.deepEqual(plain(h.m.marketTakeForConnector(10)), [], 'dotaz ještě běží');
  h.queue.done(early.id, true);
  assert.equal(h.m.marketTakeForConnector(10)[0]?.type, 'bars');
});

test('konektor v11: dostane ticky, žádné svíčky navíc', () => {
  const h = harness();
  h.m.marketAfterPositionClosed(closed);
  h.clock.t += 31 * 60000;
  assert.deepEqual(h.m.marketTakeForConnector(11).map(r => r.type), ['postexit']);
  assert.deepEqual(plain(h.m.marketTakeForConnector(11)), []);
});

const trade = o => ({ id: 't', side: 'long', instrument: 'MES', date: '2026-12-18', exitTime: '16:36', exitPrice: 7314.25, exitExecutionId: 'X1', ...o });

test('dohnání po restartu: přesný čas výstupu z událostí, odhad znovu, ruční a ticky ne', () => {
  const h = harness({ events: [{ type: 'trade_closed', source: 'ninjatrader', sourceExecutionId: 'X1#2', exitTime: EXIT }] });
  h.clock.t += 24 * 3600000;
  const list = [trade(), trade({ id: 'e', exitExecutionId: 'X2', postExitSource: 'bars-estimate', postExitFavorableTicks: 4 }),
    trade({ id: 'm', exitExecutionId: 'X3', postExitSource: 'manual' }), trade({ id: 'n', exitExecutionId: 'X4', postExitSource: 'nt8-ticks' }),
    trade({ id: 'r', exitExecutionId: 'X5', postExitFavorableTicks: 7 })];
  assert.equal(h.m.planBackfillPostExits(list, null, { onlyNew: true }), 2);
  const a = h.m.marketTakeForConnector(11)[0];
  assert.equal(a.executionId, 'X1');
  assert.equal(a.time, EXIT, 'ne začátek minuty');
  h.queue.done(a.id, false, 'no_ticks');
  assert.equal(h.m.planBackfillPostExits(list, null, { onlyNew: true }), 0, 'neúspěch se v tomto běhu neopakuje');
  assert.equal(h.m.planBackfillPostExits([list[0]], 'b1'), 1, 'ruční zpětné doplnění zkusit smí');
});

test('běžící verze: needsCompile jen když soubor stačí a v NT8 běží starší', () => {
  const h = harness();
  const st = { installed: true, outdated: false, installedVersion: 11, currentVersion: 11 };
  assert.equal(h.m.runningConnectorVersion(), null, 'ještě se neozval');
  assert.equal(h.m.connectorNeedsCompile(st, 11, null), false);
  h.m.noteMarketPoll(10);
  h.m.noteMarketPoll(10);
  assert.equal(h.m.runningConnectorVersion(), 10);
  assert.equal(h.m.connectorNeedsCompile(st, 11, 10), true);
  assert.equal(h.m.connectorNeedsCompile(st, 10, 10), false, 'zapnutým funkcím v10 stačí');
  assert.equal(h.m.connectorNeedsCompile({ ...st, outdated: true }, 11, 10), false, 'to řeší přeinstalace');
  h.m.noteMarketPoll(11);
  assert.equal(h.m.connectorNeedsCompile(st, 11, 11), false);
  assert.deepEqual(h.sent, [['market:connector', { version: 10 }], ['market:connector', { version: 11 }]], 'jen při změně');
  h.clock.t += 200000;
  assert.equal(h.m.runningConnectorVersion(), null, 'NT8 už neběží');
});

test('upozornění: kompilace až po závažnějších a jednou za běh', () => {
  const r = loadRenderer(['shouldShowConnectorNotice', 'ntUpdateNoticeAction', 'connectorNoticeKind', 'connectorCompileText'], {});
  const st = { installed: true, needsCompile: true, runningVersion: 10, installedVersion: 11, currentVersion: 11 };
  assert.equal(r.connectorNoticeKind(st, null), 'compile');
  assert.equal(r.connectorNoticeKind(st, null, { compileNoticeShown: true }), null);
  assert.equal(r.connectorNoticeKind({ ...st, keyMismatch: true }, null), 'key');
  assert.equal(r.connectorNoticeKind({ ...st, needsCompile: false }, null), null);
  assert.match(r.connectorCompileText(st), /běží konektor v10, nainstalovaná je v11.*F5/);
});

test('otevření deníku doplní obchody; mezitím upravený nebo smazaný nechá být', async () => {
  const day = new Date().toISOString().slice(0, 10);
  const disk = { trades: [{ id: 'a', date: day }, { id: 'b', date: day }, { id: 'c', date: day }, { id: 'old', date: '2026-01-02' }] };
  const trades = plain(disk.trades);
  const seen = [];
  let loads = 0;
  const r = loadRenderer(['localDateStr', 'MARKET_REFILL_DAYS', 'marketRefillDone', 'refillRecentMarketData'], {
    Date, trades, activeJournalId: 'j1', marketSettings: async () => ({ enabled: true }),
    applyMarketDataToTrade: async t => {
      seen.push(t.id);
      if (t.id === 'b') disk.trades[1].comment = 'ruční';
      if (t.id === 'c') disk.trades.splice(2, 1);
      return { trade: { ...t, postExitSource: 'nt8-ticks' }, changed: ['postExit'] };
    },
    writeJournalFresh: async (id, mutate) => mutate(disk) !== false,
    load: async () => { loads++; }
  });
  assert.equal(await r.refillRecentMarketData(), 1);
  assert.deepEqual(seen, ['a', 'b', 'c'], 'starší než 14 dnů ne');
  assert.equal(disk.trades[0].postExitSource, 'nt8-ticks');
  assert.deepEqual(disk.trades.map(t => t.id), ['a', 'b', 'old']);
  assert.equal(disk.trades[1].postExitSource, undefined);
  assert.equal(disk.trades[1].comment, 'ruční');
  assert.equal(loads, 1);
  assert.equal(await r.refillRecentMarketData(), 0, 'jednou za otevření');
});
