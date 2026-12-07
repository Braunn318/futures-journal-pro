'use strict';
// Úpravy zůstatku účtu (4.8.109): jen v settings.balanceAdjustments, mění
// pouze „Aktuální stav účtu“ – nikdy statistiky, equity ani exporty.
const test = require('node:test');
const assert = require('node:assert/strict');
const FJBalanceAdj = require('../app/balance-adjust.js');
const { loadRenderer, readRepoFile } = require('./helpers/extract');

const LIST = [
  { id: 'a', date: '2026-11-03', amount: 250, comment: 'chybějící obchod', createdAt: '2026-11-03T10:00:00Z' },
  { id: 'b', date: '2026-11-10', amount: -100.25, comment: '', createdAt: '2026-11-10T10:00:00Z' },
  { id: 'c', date: '2026-11-31', amount: 50 },          // neplatné datum
  { id: 'd', date: '2026-11-12', amount: 0 },           // nula
  { id: 'e', date: '2026-11-12', amount: 'abc' },       // ne číslo
  null,
];

test('validateEntry: datum, nenulová částka, komentář volitelný', () => {
  assert.equal(FJBalanceAdj.validateEntry({ date: '2026-12-07', amount: '-12,5' }), null);
  assert.equal(FJBalanceAdj.validateEntry({ date: '2026-12-07', amount: 10, comment: 'x' }), null);
  assert.match(FJBalanceAdj.validateEntry({ date: '', amount: 10 }), /datum/);
  assert.match(FJBalanceAdj.validateEntry({ date: '2026-02-30', amount: 10 }), /datum/);
  assert.match(FJBalanceAdj.validateEntry({ date: '2026-12-07', amount: '' }), /částku/);
  assert.match(FJBalanceAdj.validateEntry({ date: '2026-12-07', amount: 0 }), /nula/);
  assert.equal(FJBalanceAdj.amountOf('-12,5'), -12.5);
});

test('normalizeList přeskočí neplatné a seřadí podle data; vstup nemění', () => {
  const copy = JSON.parse(JSON.stringify(LIST));
  const n = FJBalanceAdj.normalizeList([LIST[1], LIST[0], ...LIST.slice(2)]);
  assert.deepEqual(n.map(x => x.id), ['a', 'b']);
  assert.deepEqual(LIST, copy);
  assert.deepEqual(FJBalanceAdj.normalizeList(undefined), []);
});

test('sumAdjustments: vše, rozsah včetně krajů, záporné částky', () => {
  assert.equal(FJBalanceAdj.sumAdjustments(LIST), 149.75);
  assert.equal(FJBalanceAdj.sumAdjustments(LIST, { from: '2026-11-04' }), -100.25);
  assert.equal(FJBalanceAdj.sumAdjustments(LIST, { to: '2026-11-03' }), 250);
  assert.equal(FJBalanceAdj.sumAdjustments(LIST, { from: '2026-11-10', to: '2026-11-10' }), -100.25);
  assert.equal(FJBalanceAdj.sumAdjustments([], {}), 0);
  assert.equal(FJBalanceAdj.countAdjustments(LIST), 2);
});

function fakeDom() {
  const els = {};
  return { els, $: id => (els[id] ||= { innerHTML: '', textContent: '', className: '' }) };
}

test('KPI: aktuální stav = počátek + P/L + úpravy, ostatní KPI beze změny', () => {
  const dom = fakeDom();
  const ctx = { $: dom.$, FJBalanceAdj, settings: { startingBalance: 10000, balanceAdjustments: LIST } };
  const r = loadRenderer(['money', 'balanceAdjustmentRange', 'balanceAdjustmentTotal', 'renderKpiStrip'], ctx);
  const adj = r.balanceAdjustmentTotal();
  assert.equal(adj.sum, 149.75);
  assert.equal(adj.count, 2);
  const stats = { winRate: 0.5, profitFactor: 2 };
  r.renderKpiStrip(500, 10000 + 500 + adj.sum, stats, adj);
  assert.match(dom.els.accountValue.innerHTML, /^\$10,649\.75/);
  assert.match(dom.els.accountValue.innerHTML, /vč\. úprav zůstatku \+\$149\.75/);
  assert.equal(dom.els.kpiNet.innerHTML, '+$500.00', 'čistý zisk bez úprav');
  assert.equal(dom.els.kpiStart.innerHTML, '$10,000.00');
  assert.equal(dom.els.kpiWinrate.textContent, '50.0 %');

  const dom2 = fakeDom();
  const r2 = loadRenderer(['money', 'renderKpiStrip'], { $: dom2.$, settings: { startingBalance: 10000 } });
  r2.renderKpiStrip(500, 10500, stats, { sum: 0, count: 0 });
  assert.equal(dom2.els.accountValue.innerHTML, '$10,500.00', 'bez úprav žádný řádek navíc');
});

test('zdroj: úpravy jen v aktuálním stavu účtu, nikdy v trades / equity / drawdownu; po přepnutí deníku se nepřenesou', () => {
  const src = readRepoFile('app/index.html');
  assert.ok(src.includes('balance=Number(settings.startingBalance)+total+adj.sum;'));
  // equity, drawdown a statistiky dál jen z obchodů
  assert.ok(!/drawEquityRows[\s\S]{0,400}balanceAdjust/.test(src.slice(src.indexOf('function drawEquityRows'), src.indexOf('function drawEquityRows') + 400)));
  assert.ok(!src.slice(src.indexOf('function computeDrawdownByDate'), src.indexOf('function computeDrawdownByDate') + 600).includes('balanceAdjust'));
  assert.ok(src.includes('settings.balanceAdjustments=Array.isArray(savedAdj)?savedAdj:[];'), 'load() nastaví seznam vždy z aktivního deníku');
  // „Obnovit výchozí“ úpravy nesmaže
  const defs = src.slice(src.indexOf('function settingsDefaults'), src.indexOf('function settingsDefaults') + 4000);
  assert.ok(!defs.includes('balanceAdj'));
  // nikdy se nezakládá záznam v trades
  assert.ok(!/recordType:\s*'BALANCE/.test(src));
});
