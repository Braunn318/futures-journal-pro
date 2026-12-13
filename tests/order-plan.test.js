'use strict';
// Počáteční SL / TP z příkazů NinjaTraderu (konektor v10, order_update; 4.8.110).
// TradingAss / ATM po naplnění vstupu pošle StopMarket (SL) a Limit (targety).

const test = require('node:test');
const assert = require('node:assert/strict');

const FJOrderPlan = require('../app/order-plan.js');
const { loadMain, loadRenderer, readRepoFile } = require('./helpers/extract');
const { captureHarness, CAPTURE_NAMES } = require('./helpers/capture-harness');

const plain = v => JSON.parse(JSON.stringify(v));
const ACC = 'Sim101', ROOT = 'MES', FULL = 'MES 12-26';
const longPos = { account: ACC, instrument: ROOT, instrumentFull: FULL, side: 'long', avgPrice: 6000, openedAt: '2026-12-01T15:00:00.000Z' };
const shortPos = { ...longPos, side: 'short' };
const order = f => ({ account: ACC, instrument: ROOT, instrumentFull: FULL, orderState: 'Working', quantity: 1, time: '2026-12-01T15:00:01.000Z', ...f });
const run = (pos, orders) => orders.reduce((plan, o) => FJOrderPlan.applyOrderToPlan(plan, o, pos), null);

// ------------------------------------------------------------- čistá logika

test('long: Sell stop = SL, Sell limity = targety seřazené od vstupu', () => {
  const plan = run(longPos, [
    order({ orderId: 'T2', orderAction: 'Sell', orderType: 'Limit', limitPrice: 6010 }),
    order({ orderId: 'S1', orderAction: 'Sell', orderType: 'StopMarket', stopPrice: 5995 }),
    order({ orderId: 'T1', orderAction: 'Sell', orderType: 'Limit', limitPrice: 6005 })
  ]);
  assert.deepEqual(plain(FJOrderPlan.planForTrade(plan)), { slPrice: 5995, targets: [6005, 6010], source: 'nt8-orders' });
});

test('short: Buy stop nad vstupem = SL, Buy limit pod vstupem = target', () => {
  const plan = run(shortPos, [
    order({ orderId: 'S1', orderAction: 'BuyToCover', orderType: 'StopMarket', stopPrice: 6004 }),
    order({ orderId: 'T1', orderAction: 'Buy', orderType: 'Limit', limitPrice: 5990 })
  ]);
  assert.deepEqual(plain(FJOrderPlan.planForTrade(plan)), { slPrice: 6004, targets: [5990], source: 'nt8-orders' });
});

test('posun SL / TP (BE, trail) plán nemění – platí počáteční cena', () => {
  const plan = run(longPos, [
    order({ orderId: 'S1', orderAction: 'Sell', orderType: 'StopMarket', stopPrice: 5995 }),
    order({ orderId: 'T1', orderAction: 'Sell', orderType: 'Limit', limitPrice: 6005 }),
    order({ orderId: 'S1', orderAction: 'Sell', orderType: 'StopMarket', stopPrice: 5999, orderState: 'Accepted' }),
    order({ orderId: 'T1', orderAction: 'Sell', orderType: 'Limit', limitPrice: 6008 }),
    // druhý stop (další skupina TradingAss) SL nemění, i když je jinde
    order({ orderId: 'S2', orderAction: 'Sell', orderType: 'StopMarket', stopPrice: 5997 })
  ]);
  assert.deepEqual(plain(FJOrderPlan.planForTrade(plan)), { slPrice: 5995, targets: [6005], source: 'nt8-orders' });
});

test('ignoruje: vstupní stranu, jiný účet / instrument, špatnou stranu ceny, Market, starší příkaz', () => {
  const plan = run(longPos, [
    order({ orderId: 'E1', orderAction: 'Buy', orderType: 'Limit', limitPrice: 5990 }),
    order({ orderId: 'X1', account: 'Jiny', orderAction: 'Sell', orderType: 'StopMarket', stopPrice: 5995 }),
    order({ orderId: 'X2', instrument: 'MNQ', instrumentFull: 'MNQ 12-26', orderAction: 'Sell', orderType: 'StopMarket', stopPrice: 5995 }),
    order({ orderId: 'X3', orderAction: 'Sell', orderType: 'Limit', limitPrice: 5990 }), // „target“ pod vstupem longu
    order({ orderId: 'X4', orderAction: 'Sell', orderType: 'StopMarket', stopPrice: 6002 }), // „SL“ nad vstupem longu
    order({ orderId: 'X5', orderAction: 'Sell', orderType: 'Market' }),
    order({ orderId: 'X6', orderAction: 'Sell', orderType: 'StopMarket', stopPrice: 5994, time: '2026-12-01T14:50:00.000Z' })
  ]);
  assert.equal(FJOrderPlan.planForTrade(plan), null);
});

test('stejná cena dvou targetů (víc skupin) se zapíše jednou; MIT = target', () => {
  const plan = run(longPos, [
    order({ orderId: 'T1', orderAction: 'Sell', orderType: 'Limit', limitPrice: 6005 }),
    order({ orderId: 'T3', orderAction: 'Sell', orderType: 'Limit', limitPrice: 6005 }),
    order({ orderId: 'T4', orderAction: 'Sell', orderType: 'MIT', stopPrice: 6012 })
  ]);
  assert.deepEqual(plain(FJOrderPlan.planForTrade(plan).targets), [6005, 6012]);
});

// ------------------------------------------------------- main.js (capture)

const ENTRY = { executionId: 'E1', orderId: 'OE1E', time: '2026-10-12T14:28:20.000Z', orderAction: 'Buy', orderName: 'OE1E', quantity: 1, price: 6000, positionAfter: 1, marketPosition: 'Long', commission: 1 };
const EXIT = { executionId: 'X1', orderId: 'OE1S1', time: '2026-10-12T14:35:00.000Z', orderAction: 'Sell', orderName: 'OE1S1', quantity: 1, price: 5999, positionAfter: 0, marketPosition: 'Flat', commission: 1 };

function harness(settings = {}) {
  const h = captureHarness();
  const extra = loadMain([...CAPTURE_NAMES, 'EARLY_ORDER_MS', 'earlyOrders', 'orderPricesOn', 'orderPlanField', 'applyEarlyOrders', 'processOrderUpdate'], {
    readCaptureState: () => h.state,
    writeCaptureState: () => {},
    takeScreenshots: async label => [`${label}.png`],
    appendCaptureEvent: payload => { const e = { id: 'ev' + h.events.length, ...payload }; h.events.push(e); return e; },
    readCaptureEvents: () => h.events,
    writeCaptureEvents: () => {},
    marketAfterTradeClosed: () => null,
    marketAfterEntry: () => null,
    takeEarlyMarketSnapshot: () => ({}),
    crypto: { randomUUID: () => 'pos-1' },
    logInfo: () => {},
    readCaptureSettings: () => settings,
    FJOrderPlan
  });
  const base = { source: 'ninjatrader', account: h.account, instrument: 'MES', instrumentFull: 'MES 12-26', pointValue: 5, rate: 1, tickSize: 0.25 };
  return {
    ...h,
    exec: f => extra.processExecution({ ...base, type: 'execution', ...f }),
    order: f => extra.processOrderUpdate({ ...base, type: 'order_update', orderState: 'Working', quantity: 1, time: '2026-10-12T14:28:21.000Z', ...f })
  };
}

test('capture: příkazy po vstupu → trade_closed nese počáteční SL a target', async () => {
  const h = harness();
  await h.exec(ENTRY);
  assert.equal(h.order({ orderId: 'OE1S1', orderAction: 'Sell', orderType: 'StopMarket', stopPrice: 5995 }), true);
  assert.equal(h.order({ orderId: 'OE1T1', orderAction: 'Sell', orderType: 'Limit', limitPrice: 6010 }), true);
  assert.equal(h.order({ orderId: 'OE1S1', orderAction: 'Sell', orderType: 'StopMarket', stopPrice: 5999 }), false, 'posun = beze změny');
  await h.exec(EXIT);
  assert.deepEqual(plain(h.closed()[0].orderPlan), { slPrice: 5995, targets: [6010], source: 'nt8-orders' });
});

test('capture: příkaz předběhne exekuci vstupu → počká a použije se', async () => {
  const h = harness();
  assert.equal(h.order({ orderId: 'OE1S1', orderAction: 'Sell', orderType: 'StopMarket', stopPrice: 5995 }), false);
  await h.exec(ENTRY);
  await h.exec(EXIT);
  assert.equal(h.closed()[0].orderPlan.slPrice, 5995);
});

test('capture: vypnuté v nastavení / bez příkazů → pole orderPlan chybí', async () => {
  const off = harness({ ntOrderPrices: false });
  await off.exec(ENTRY);
  assert.equal(off.order({ orderId: 'OE1S1', orderAction: 'Sell', orderType: 'StopMarket', stopPrice: 5995 }), false);
  await off.exec(EXIT);
  assert.equal('orderPlan' in off.closed()[0], false);
  const none = harness();
  await none.exec(ENTRY);
  await none.exec(EXIT);
  assert.equal('orderPlan' in none.closed()[0], false);
});

// -------------------------------------------------------- renderer (import)

test('import: orderPlan vyplní SL (s příznakem) a ceny targetů nového obchodu', () => {
  const r = loadRenderer(['mapCapturedTrade', 'courseTicksFromEvent', 'getDefaultCommissionForInstrument', 'findTemplate', 'classifyResult'], {
    FJPoints: require('../app/points.js'), settings: {}
  });
  const t = r.mapCapturedTrade({ id: 'ev1', source: 'ninjatrader', instrument: 'MES', entryTime: '2026-10-12T14:28:20.000Z', exitTime: '2026-10-12T14:35:00.000Z', entryPrice: 6000, exitPrice: 5999, quantity: 1, pnl: -6, grossPnl: -5, orderPlan: { slPrice: 5995, targets: [6005, 6010], source: 'nt8-orders' } }, [], {});
  assert.equal(t.slPrice, 5995);
  assert.equal(t.slPriceSource, 'nt8-order');
  assert.equal(t.slDerived, false);
  assert.equal(t.targetLevel1.price, 6005);
  assert.equal(t.targetLevel2.price, 6010);
  const bare = r.mapCapturedTrade({ id: 'ev2', instrument: 'MES', entryPrice: 6000, exitPrice: 5999, quantity: 1, pnl: -6, grossPnl: -5 }, [], {});
  assert.equal('slPrice' in bare, false);
  assert.equal('targetLevel1' in bare, false);
});

test('konektor v10 posílá čekající Stop / Limit příkazy a nic do NT neposílá', () => {
  const src = readRepoFile('CONNECTORS/NinjaTrader8/FuturesJournalCapture.cs');
  assert.match(src, /account\.OrderUpdate \+= OnOrderUpdate;/);
  assert.match(src, /account\.OrderUpdate -= OnOrderUpdate;/);
  assert.match(src, /\\"type\\":\\"order_update\\"/);
  assert.doesNotMatch(src, /\.Submit\(|CreateOrder\(|\.Cancel\(|\.Change\(/, 'konektor jen čte');
});
