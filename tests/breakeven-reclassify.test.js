'use strict';
// Změna nastavení Break Even se musí promítnout i do starších obchodů
// (hlášení uživatele 2026-12-06: BE ±10 USD nastavené dodatečně, obchod
// za pár dolarů zůstal TARGET). reclassifyTradeResults přepočítá uložený
// `result` z čisté částky stejnou funkcí, jakou ho počítá import i formulář.

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer } = require('./helpers/extract');

const load = () => loadRenderer(['classifyResult', 'reclassifyTradeResults'], { settings: {} });
const ON = { breakEvenEnabled: true, breakEvenThreshold: 10 };
const OFF = { breakEvenEnabled: false, breakEvenThreshold: 10 };

test('zapnutí BE: malý zisk / ztráta → breakeven, větší zůstává', () => {
  const r = load();
  const trades = [
    { id: 'a', pnlRaw: 8, pnl: 8, result: 'target' },
    { id: 'b', pnlRaw: -3, pnl: 3, result: 'stoploss' },
    { id: 'c', pnlRaw: -12, pnl: 12, result: 'stoploss' },
    { id: 'd', pnlRaw: 40, pnl: 40, result: 'target' }
  ];
  const out = r.reclassifyTradeResults(trades, ON);
  assert.equal(out.changed, 2);
  assert.deepEqual(out.trades.map(t => t.result), ['breakeven', 'breakeven', 'stoploss', 'target']);
  assert.equal(trades[0].result, 'target', 'vstup se nemění');
  assert.equal(out.trades[3], trades[3], 'nezměněný obchod je týž objekt');
  assert.equal(r.reclassifyTradeResults(out.trades, ON).changed, 0, 'idempotentní');
});

test('vypnutí BE vrátí breakeven na target / stoploss podle znaménka', () => {
  const r = load();
  const out = r.reclassifyTradeResults([
    { id: 'a', pnlRaw: 0, result: 'breakeven' },
    { id: 'b', pnlRaw: -3, result: 'breakeven' }
  ], OFF);
  assert.deepEqual(out.trades.map(t => t.result), ['target', 'stoploss']);
});

test('nohy se přepočtou, popisky zůstanou', () => {
  const r = load();
  const t = {
    id: 'm', pnlRaw: 45, result: 'target',
    legs: [
      { label: 'TP1', pnlRaw: 50, result: 'target' },
      { label: 'TP2', pnlRaw: -5, result: 'stoploss' }
    ]
  };
  const out = r.reclassifyTradeResults([t], ON);
  assert.equal(out.changed, 1);
  assert.equal(out.trades[0].result, 'target');
  assert.equal(out.trades[0].legs[1].result, 'breakeven');
  assert.equal(out.trades[0].legs[1].label, 'TP2');
});

test('swing, záznam bez pnlRaw a záznam bez výsledku se nemění', () => {
  const r = load();
  const trades = [
    { id: 's', kind: 'SWING', pnlRaw: 2, result: 'target' },
    { id: 'o', pnl: 4, result: 'target' },
    { id: 'n', pnlRaw: 1 }
  ];
  const out = r.reclassifyTradeResults(trades, ON);
  assert.equal(out.changed, 0);
  out.trades.forEach((x, i) => assert.equal(x, trades[i]));
});
