'use strict';
// Souběh zápisů deníku (2026-12-16): obchod z NT8 se naimportoval, ve stejné
// vteřině přišly svíčky dne a `put` (onMarketSaved) zapsal starou kopii deníku
// z paměti – nový obchod zmizel, událost už byla označená jako importovaná.
// Všechny zápisy teď jdou jednou frontou (queueJournalWrite) a import píše
// nad čerstvými daty (writeJournalFresh). Testy jedou přes skutečné funkce
// z app/index.html.
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('./helpers/extract');

const SETTINGS = { templates: [{ instrument: 'MES', pointValue: 5, tickSize: 0.25, commission: 0 }], breakEvenEnabled: false, autoMergeLegs: true };
const NAMES = [
  'normalizeInstrumentCode', 'findTemplate', 'getPointValueForInstrument',
  'getDefaultCommissionForInstrument', 'classifyResult', 'signed', 'tradeTotalPoints',
  'tradePointsTotal', 'displayPointsTotal', 'weightedExitFields', 'legFromTrade',
  'mergeSamePriceLegs', 'labelLegs', 'mergeContextFields', 'getTickSizeForInstrument', 'BUILTIN_TICK_SIZES', 'postExitFields', 'applyPostExitFields', 'postExitApplies', 'POST_EXIT_DERIVED_KEYS', 'combineTradeObjects', 'courseTicksFromEvent', 'mapCapturedTrade',
  'tradeHasSourceEventId', 'appendOrMergeCapturedTrade', 'ltaStatusCache', 'ltaSettings', 'ltaApplyToCapturedTrade',
  'ensureActiveJournalData', 'commitJournal', 'getAll', 'put'
];
const plain = v => JSON.parse(JSON.stringify(v));
const tick = () => new Promise(r => setTimeout(r, 1));

function world({ marketGate } = {}) {
  const disk = {
    j1: { trades: [{ id: 'A', instrument: 'MES', date: '2026-12-16', entryTime: '17:33', side: 'short', entryPrice: 6968.75, exitPrice: 6968.25, pnl: 1.92, positionId: 'pA' }], settings: [{ key: 'main', value: SETTINGS }], dayNotes: {} },
    j2: { trades: [], settings: [{ key: 'main', value: SETTINGS }], dayNotes: {} }
  };
  const window = { desktopAPI: {
    readJournal: async id => { await tick(); return { ok: true, data: plain(disk[id]) }; },
    writeJournal: async (id, data) => { await tick(); disk[id] = plain(data); return { ok: true }; }
  } };
  const globals = { settings: SETTINGS, Date, window, activeJournalId: 'j1', db: null };
  // Data trhu k importu: test je umí podržet, ať se do mezery vejde jiný zápis.
  if (marketGate) globals.applyMarketDataToTrade = async t => { await marketGate; return { trade: t, changed: [] }; };
  const r = loadRenderer(NAMES, globals);
  return { r, disk, ctx: r.__context };
}
const closeEvent = id => ({
  id, type: 'trade_closed', source: 'ninjatrader', account: 'PPN', instrument: 'MES', side: 'long',
  entryTime: '2026-12-16T17:10:03Z', exitTime: '2026-12-16T17:10:40Z', entryPrice: 6996.5, exitPrice: 7002.25,
  quantity: 2, contracts: 2, points: 5.75, grossPnl: 57.5, commission: 2.04, pnl: 55.46, positionId: 'p-' + id
});
const idsOn = (disk, j) => disk[j].trades.map(t => t.id || t.sourceEventId).length;

test('import a hned potom put ze staré paměti: nový obchod zůstane (případ 2026-12-16)', async () => {
  const { r, disk } = world();
  await r.ensureActiveJournalData();              // paměť načtená před importem
  assert.equal(await r.appendOrMergeCapturedTrade('j1', closeEvent('e1')), true);
  const a = (await r.getAll('trades')).find(t => t.id === 'A');
  await r.put('trades', { ...a, postExitMaxFavorableTicks: 4 }); // svíčky dne → onMarketSaved
  assert.equal(disk.j1.trades.length, 2, 'importovaný obchod se nesmí ztratit');
  assert.ok(disk.j1.trades.some(t => t.sourceEventId === 'e1'));
  assert.equal(disk.j1.trades.find(t => t.id === 'A').postExitMaxFavorableTicks, 4);
});

test('put během importu (import čeká na data trhu): obě změny zůstanou', async () => {
  let open; const gate = new Promise(res => { open = res; });
  const { r, disk } = world({ marketGate: gate });
  await r.ensureActiveJournalData();
  const importing = r.appendOrMergeCapturedTrade('j1', closeEvent('e1'));
  await tick(); await tick();
  const a = (await r.getAll('trades')).find(t => t.id === 'A');
  await r.put('trades', { ...a, comment: 'ruční poznámka' });
  open();
  assert.equal(await importing, true);
  assert.equal(disk.j1.trades.length, 2);
  assert.equal(disk.j1.trades.find(t => t.id === 'A').comment, 'ruční poznámka', 'import nesmí přepsat změnu uloženou mezitím');
  // Paměť = disk.
  assert.deepEqual(plain(await r.getAll('trades')), disk.j1.trades);
});

test('dva souběžné commitJournal: obě úpravy zůstanou', async () => {
  const { r, disk } = world();
  await r.ensureActiveJournalData();
  await Promise.all([
    r.commitJournal(j => { j.trades[0].comment = 'x'; }),
    r.commitJournal(j => { j.trades.push({ id: 'B' }); })
  ]);
  assert.equal(disk.j1.trades.length, 2);
  assert.equal(disk.j1.trades[0].comment, 'x');
});

test('import do neaktivního deníku paměť aktivního nemění; duplicita se nepřidá', async () => {
  const { r, disk } = world();
  const before = plain(await r.getAll('trades'));
  assert.equal(await r.appendOrMergeCapturedTrade('j2', closeEvent('e2')), true);
  assert.equal(await r.appendOrMergeCapturedTrade('j2', closeEvent('e2')), false);
  assert.equal(disk.j2.trades.length, 1);
  assert.deepEqual(plain(await r.getAll('trades')), before);
  assert.equal(idsOn(disk, 'j1'), 1);
});
