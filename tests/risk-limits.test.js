'use strict';
// Řízení rizika v kalendáři (4.8.110): porušení = limit překročen (červeně,
// ikona porušení), dosažení = limit přesně naplněn a dodržen (žlutě).
// stop = dosažen / překročen limit S/L nebo max. denní ztráty (ikona STOP).
// Denní ztráta má toleranci pod / nad limitem; celkový drawdown beze změny.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('./helpers/extract');

const plain = value => JSON.parse(JSON.stringify(value));
const BASE_NAMES = ['isSetupRecord', 'tradeRecords', 'signed', 'INCLUDE_SKIP_LIVE_KEY', 'isSkipLive', 'readIncludeSkipLive', 'includeSkipLive', 'INCLUDE_NO_FILL_KEY', 'INCLUDE_SKIPPED_KEY', 'hypotheticalGroup', 'readIncludeFlag', 'includeNoFill', 'includeSkipped', 'currentInclude', 'performanceRecords', 'evaluateDayRisk'];

const D = '2026-12-01';
let n = 0;
const tr = (result, pnlRaw) => ({ id: 't' + (++n), date: D, entryTime: '15:30', instrument: 'MES', side: 'long', result, pnl: Math.abs(pnlRaw), pnlRaw, commission: 0, contracts: 1, journalId: 'j1' });
const times = (k, f) => Array.from({ length: k }, f);

function evalDay(risk, rows, dd) {
  const r = loadRenderer(BASE_NAMES, { settings: { startingBalance: 10000, risk, templates: [] }, trades: rows, dualMoneyText: v => String(v) });
  return plain(r.evaluateDayRisk(D, dd || {}, rows));
}

test('celkový limit obchodů: == limit dosaženo (bez STOP), > limit porušeno', () => {
  const four = evalDay({ maxTradesPerDay: 4 }, times(4, () => tr('target', 10)));
  assert.deepEqual(four.violations, []);
  assert.equal(four.reached.length, 1);
  assert.equal(four.stop, false);
  const five = evalDay({ maxTradesPerDay: 4 }, times(5, () => tr('target', 10)));
  assert.equal(five.violations.length, 1);
  assert.deepEqual(five.reached, []);
  assert.equal(five.stop, false);
  assert.deepEqual(evalDay({ maxTradesPerDay: 4 }, times(3, () => tr('target', 10))).reached, []);
});

test('limit S/L: == limit dosaženo se STOP, > limit porušeno se STOP', () => {
  const two = evalDay({ maxSlPerDay: 2 }, times(2, () => tr('stoploss', -10)));
  assert.deepEqual(two.violations, []);
  assert.equal(two.reached.length, 1);
  assert.equal(two.stop, true);
  const three = evalDay({ maxSlPerDay: 2 }, times(3, () => tr('stoploss', -10)));
  assert.equal(three.violations.length, 1);
  assert.equal(three.stop, true);
  assert.equal(evalDay({ maxSlPerDay: 2 }, [tr('stoploss', -10)]).stop, false);
});

test('limit profit obchodů: == dosaženo, > porušeno, bez STOP', () => {
  const r = evalDay({ maxProfitTradesPerDay: 2 }, times(2, () => tr('target', 10)));
  assert.equal(r.reached.length, 1);
  assert.equal(r.stop, false);
  assert.equal(evalDay({ maxProfitTradesPerDay: 2 }, times(3, () => tr('target', 10))).violations.length, 1);
});

test('denní ztráta s tolerancí pod / nad limitem', () => {
  const risk = { maxDailyDrawdown: 1000, dailyLossTolBelow: 50, dailyLossTolAbove: 50 };
  const at = loss => evalDay(risk, [tr('stoploss', -loss)]);
  assert.deepEqual(at(949), { violations: [], achievements: [], reached: [], stop: false }, 'pod pásmem nic');
  for (const loss of [950, 980, 1000, 1050]) {
    const r = at(loss);
    assert.deepEqual(r.violations, [], String(loss));
    assert.equal(r.reached.length, 1, String(loss));
    assert.equal(r.stop, true, String(loss));
  }
  const over = at(1050.01);
  assert.equal(over.violations.length, 1);
  assert.deepEqual(over.reached, []);
  assert.equal(over.stop, true);
});

test('denní ztráta bez tolerance: == limit dosaženo, > limit porušeno; zisk nic', () => {
  assert.equal(evalDay({ maxDailyDrawdown: 1000 }, [tr('stoploss', -1000)]).reached.length, 1);
  assert.equal(evalDay({ maxDailyDrawdown: 1000 }, [tr('stoploss', -999)]).reached.length, 0);
  assert.equal(evalDay({ maxDailyDrawdown: 1000 }, [tr('stoploss', -1001)]).violations.length, 1);
  assert.equal(evalDay({ maxDailyDrawdown: 1000, dailyLossTolBelow: '' }, [tr('target', 1000)]).stop, false);
});

test('celkový drawdown beze změny: ≥ limit = porušení, bez STOP', () => {
  const r = evalDay({ maxTotalDrawdown: 500 }, [tr('stoploss', -100)], { [D]: 500 });
  assert.equal(r.violations.length, 1);
  assert.deepEqual(r.reached, []);
  assert.equal(r.stop, false);
});

test('limit S/L po sobě: série podle času vstupu, přeruší jen ziskový obchod', () => {
  const at = (time, result) => ({ ...tr(result, result === 'target' ? 10 : (result === 'stoploss' ? -10 : 0)), entryTime: time });
  const risk = { maxConsecutiveSl: 2 };
  const two = evalDay(risk, [at('15:00', 'stoploss'), at('15:10', 'stoploss')]);
  assert.equal(two.reached.length, 1);
  assert.deepEqual(two.violations, []);
  assert.equal(two.stop, true);
  assert.equal(evalDay(risk, [at('15:00', 'stoploss'), at('15:05', 'breakeven'), at('15:10', 'stoploss')]).reached.length, 1, 'BE sérii nepřeruší');
  assert.deepEqual(evalDay(risk, [at('15:00', 'stoploss'), at('15:05', 'target'), at('15:10', 'stoploss')]), { violations: [], achievements: [], reached: [], stop: false }, 'zisk sérii přeruší');
  assert.equal(evalDay(risk, times(3, (_, i) => at('15:0' + i, 'stoploss'))).violations.length, 1, '3 po sobě > 2');
  // v datech mimo pořadí: 15:20 S/L, 15:00 S/L, 15:10 zisk → podle času série 1
  assert.deepEqual(evalDay(risk, [at('15:20', 'stoploss'), at('15:00', 'stoploss'), at('15:10', 'target')]).reached, [], 'řazení podle času vstupu');
});
