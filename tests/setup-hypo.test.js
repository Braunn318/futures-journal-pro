'use strict';
// Hypotetický výsledek setupu bez vstupu (4.8.109, app/setup-hypo.js).
// Setup (recordType SETUP_ONLY) se s přepínačem „včetně no fill obchodů“ /
// „včetně vědomě vynechaných“ započítá do výkonu jako hypotetický obchod bez
// převodu na celý obchod. Vstup = plán posunutý o „minuto o“ směrem k trhu,
// výsledek ruční, jinak jen cíl z max. pohybu. Nic se neukládá.

const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../app/setup-hypo.js');
const { loadRenderer } = require('./helpers/extract');

const ES = { tickSize: 0.25, pointValue: 50, commissionPerContract: 2.5 };
const plain = v => JSON.parse(JSON.stringify(v));

function setup(extra) {
  return {
    id: 's1', recordType: 'SETUP_ONLY', date: '2026-12-07', entryTime: '18:31', instrument: 'ES', side: 'long',
    setupCode: 'M2_OF', fillStatus: 'NO_FILL', plannedEntryPrice: 7000, slPrice: 6998,
    targetLevel1: { types: ['VWAP'], price: 7004 }, ...extra
  };
}

test('vstup: long plán + minuto o ticky, short plán − ticky, ruční přepis má přednost', () => {
  assert.equal(H.hypoDetail(setup({ missedByTicks: 2 }), ES).entry, 7000.5);
  assert.equal(H.hypoDetail(setup({ side: 'short', missedByTicks: 2, slPrice: 7002, targetLevel1: { price: 6996 } }), ES).entry, 6999.5);
  assert.equal(H.hypoDetail(setup({}), ES).entry, 7000, 'bez minutí = plán');
  const m = H.hypoDetail(setup({ missedByTicks: 2, hypoEntryPrice: 7001 }), ES);
  assert.equal(m.entry, 7001);
  assert.equal(m.entryDerived, 7000.5, 'dopočet se dál ukazuje');
  assert.equal(m.entryManual, true);
  assert.equal(H.hypoDetail(setup({ missedByTicks: 2 }), {}).entry, null, 'bez velikosti ticku se nehádá');
});

test('výsledek: auto cíl jen z max. pohybu, jinak neurčeno; ruční volba má přednost', () => {
  assert.equal(H.hypoDetail(setup({ maxFavorableTicks: 16 }), ES).result, 'target', '7000 + 16·0.25 = 7004');
  assert.equal(H.hypoDetail(setup({ maxFavorableTicks: 15 }), ES).result, '');
  assert.equal(H.hypoTrade(setup({ maxFavorableTicks: 15 }), ES), null, 'neurčený výsledek se nezapočte');
  assert.equal(H.hypoTrade(setup({}), ES), null);
  const sl = H.hypoDetail(setup({ maxFavorableTicks: 40, hypoResult: 'stoploss' }), ES);
  assert.equal(sl.result, 'stoploss');
  assert.equal(sl.exit, 6998);
});

test('P/L, body, R, kontrakty a komise', () => {
  // long, vstup 7000.5 (minuto o 2), cíl 7004, 2 kontrakty, komise 2.5 × 2
  const t = H.hypoTrade(setup({ missedByTicks: 2, maxFavorableTicks: 20, contracts: 2 }), ES);
  assert.equal(t.result, 'target');
  assert.equal(t.entryPrice, 7000.5);
  assert.equal(t.exitPrice, 7004);
  assert.equal(t.points, 3.5);
  assert.equal(t.pointsTotal, 7);
  assert.equal(t.commission, 5);
  assert.equal(t.pnlRaw, 3.5 * 50 * 2 - 5);
  assert.equal(t.rMultiple, 1.4, '3.5 / 2.5');
  assert.equal(t.sourceKind, 'SETUP_HYPO');
  assert.equal(t.recordType, undefined, 'virtuální záznam není setup');
  assert.equal(t.fillStatus, 'NO_FILL');
  const loss = H.hypoTrade(setup({ hypoResult: 'stoploss', commission: 0 }), ES);
  assert.equal(loss.result, 'stoploss');
  assert.equal(loss.pnlRaw, -100, 'ruční komise 0 přepíše šablonu');
  const ex = H.hypoTrade(setup({ hypoResult: 'exit', hypoExitPrice: 7000 }), ES);
  assert.equal(ex.result, 'breakeven');
  assert.equal(ex.pnlRaw, -2.5);
  assert.equal(H.hypoTrade(setup({ hypoResult: 'exit' }), ES), null, 'výstup bez ceny');
  assert.equal(H.hypoTrade(setup({ hypoResult: 'target' }), { tickSize: 0.25 }), null, 'bez hodnoty bodu');
  assert.equal(H.hypoTrade(setup({ hypoResult: 'target', side: '' }), ES), null, 'bez směru');
  assert.equal(H.hypoTrade({ ...setup({ hypoResult: 'target' }), recordType: undefined }, ES), null, 'jen setupy');
});

// ---------------------------------------------------- zapojení do výkonu

const SETTINGS = { startingBalance: 10000, usdCzkRate: 23, risk: {}, templates: [] };
const BASE = ['isSetupRecord', 'tradeRecords', 'signed', 'INCLUDE_SKIP_LIVE_KEY', 'isSkipLive', 'readIncludeSkipLive', 'includeSkipLive',
  'INCLUDE_NO_FILL_KEY', 'INCLUDE_SKIPPED_KEY', 'hypotheticalGroup', 'readIncludeFlag', 'includeNoFill', 'includeSkipped', 'currentInclude',
  'performanceRecords', 'setupHypoEnv', 'setupHypoRecords', 'withSetupRows', 'computeOverallStats'];
function load() {
  return loadRenderer(BASE, {
    settings: SETTINGS, getTickSizeForInstrument: () => 0.25, getPointValueForInstrument: () => 50,
    getDefaultCommissionForInstrument: () => 0
  });
}
const TRADE = { id: 't1', date: '2026-12-07', instrument: 'ES', side: 'long', result: 'target', pnl: 100, pnlRaw: 100, contracts: 1 };
const ROWS = [
  TRADE,
  setup({ id: 'nf', maxFavorableTicks: 16 }),                                   // +200
  setup({ id: 'sk', fillStatus: 'SKIPPED', hypoResult: 'stoploss' }),           // −100
  setup({ id: 'un' })                                                           // neurčeno
];
const OFF = { skipLive: false, noFill: false, skipped: false };

test('performanceRecords: setup bez převodu jen se svým přepínačem', () => {
  const r = load();
  assert.deepEqual(plain(r.performanceRecords(ROWS, OFF).map(t => t.id)), ['t1'], 'vypnuto = jako dřív');
  assert.deepEqual(plain(r.performanceRecords(ROWS, { ...OFF, noFill: true }).map(t => t.id)), ['t1', 'nf']);
  assert.deepEqual(plain(r.performanceRecords(ROWS, { ...OFF, skipped: true }).map(t => t.id)), ['t1', 'sk']);
  assert.deepEqual(plain(r.performanceRecords(ROWS, { ...OFF, noFill: true, skipped: true }).map(t => t.id)), ['t1', 'nf', 'sk']);
  assert.equal(r.computeOverallStats(ROWS, { ...OFF, noFill: true }).netPnl, 300);
  assert.equal(r.computeOverallStats(ROWS, { ...OFF, noFill: true, skipped: true }).netPnl, 200);
  assert.equal(r.computeOverallStats(ROWS, OFF).netPnl, 100);
});

test('performanceRecords: opakované volání nezdvojí, převedený setup se nepočítá dvakrát', () => {
  const r = load();
  const inc = { ...OFF, noFill: true, skipped: true };
  const once = r.performanceRecords(ROWS, inc);
  assert.deepEqual(plain(r.performanceRecords(once, inc)), plain(once));
  // Převedený setup už není SETUP_ONLY → je jen jednou (jako obchod).
  const converted = { ...TRADE, id: 'nf', fillStatus: 'NO_FILL' };
  const rows = r.withSetupRows([TRADE, converted], [setup({ id: 'nf', maxFavorableTicks: 16 })]);
  assert.equal(rows.length, 2, 'setup se stejným id jako obchod se nepřidá');
  assert.deepEqual(plain(r.performanceRecords(rows, inc).map(t => t.id)), ['t1', 'nf']);
});

// ------------------------------------------- přesné hlášky (4.8.109-test.2)

test('hlášky: chybějící pole jmenovitě', () => {
  const d = H.hypoDetail(setup({ side: '', plannedEntryPrice: null, targetLevel1: null }), ES);
  const texts = d.problems.map(p => p.text);
  assert.ok(texts.includes('chybí Směr'));
  assert.ok(texts.includes('chybí Plánovaná cena vstupu'));
  assert.ok(texts.some(t => t.includes('chybí Max. pohyb ve směru, Cena cílové hladiny 1, Plánovaná cena vstupu')), texts.join(' | '));
  const ex = H.hypoDetail(setup({ hypoResult: 'exit' }), ES);
  assert.deepEqual(ex.problems.map(p => p.text), ['chybí Cena výstupu']);
  const pv = H.hypoDetail(setup({ hypoResult: 'target' }), { tickSize: 0.25 });
  assert.match(pv.missing, /neznámá hodnota bodu pro ES/);
});

test('hlášky: dopočet cíle nevyšel – s čísly a jednotkou z fmtDist', () => {
  // Případ uživatele 2026-12-07: short, plán 7422.75 (překlep), max. pohyb 248 t = 62 b.
  const s = setup({ instrument: 'MES', side: 'short', plannedEntryPrice: 7422.75, slPrice: 7250.5,
    targetLevel1: { price: 7233.25 }, missedByTicks: 8, maxFavorableTicks: 248, hypoEntryPrice: 7232.75 });
  const d = H.hypoDetail(s, { ...ES, fmtDist: t => (t * 0.25) + ' b' });
  assert.equal(d.problems.length, 1);
  assert.equal(d.problems[0].text,
    'max. pohyb 62 b od plánovaného vstupu 7422.75 došel na 7360.75 – cíl 1 (7233.25) nedosažen. Vyber výsledek ručně.');
  assert.ok(d.warnings.some(w => w.includes('cíl 1 7233.25 má být pod vstupem 7232.75')), d.warnings.join(' | '));
  assert.ok(d.warnings.some(w => w.includes('Plánovaná cena vstupu 7422.75 je na špatné straně SL 7250.5')));
});

test('varování směru nezastaví výpočet', () => {
  const t = H.hypoTrade(setup({ slPrice: 7001, hypoResult: 'stoploss' }), ES);
  assert.ok(t, 'spočítá se');
  const d = H.hypoDetail(setup({ slPrice: 7001, hypoResult: 'stoploss' }), ES);
  assert.deepEqual(d.warnings, ['long: SL 7001 má být pod vstupem 7000']);
  assert.deepEqual(H.hypoDetail(setup({ maxFavorableTicks: 16 }), ES).warnings, [], 'správné ceny = bez varování');
});

test('komise v okně setupu: šablona × kontrakty přímo do pole', () => {
  const vals = { sfInstrument: 'MES', sfContracts: '2', sfCommission: '' };
  const $ = id => ({ get value() { return vals[id]; }, set value(v) { vals[id] = String(v); } });
  const r = loadRenderer(['applySetupTemplateCommission'], { $, getDefaultCommissionForInstrument: () => 1.9 });
  r.applySetupTemplateCommission();
  assert.equal(vals.sfCommission, '3.8');
  vals.sfContracts = '';
  r.applySetupTemplateCommission();
  assert.equal(vals.sfCommission, '1.9', 'prázdné kontrakty = 1');
  const none = loadRenderer(['applySetupTemplateCommission'], { $, getDefaultCommissionForInstrument: () => null });
  vals.sfCommission = '7';
  none.applySetupTemplateCommission();
  assert.equal(vals.sfCommission, '7', 'bez šablony se ruční hodnota nemění');
});
