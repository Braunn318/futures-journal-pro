// Pohyb ceny po výstupu načtený z trhu (4.8.110, FJPostExit, konektor v11).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const FJPostExit = require('../app/post-exit.js');
const FJMarketBars = require('../app/market-bars.js');
const FJMarket = require('../app/market-data.js');

const long = { id: 't1', side: 'long', exitPrice: 6000, fillStatus: 'FILLED', instrument: 'MES', date: '2026-12-10', exitTime: '15:30' };
const short = { ...long, side: 'short' };
const ticks = (o = {}) => ({ high: 6005, highTime: '2026-12-10T14:40:00.000Z', low: 5997.5, lowTime: '2026-12-10T14:35:00.000Z', minutes: 30, ticksComplete: true, ...o });

test('z ticků: long – ve směru = high − výstup, proti = výstup − low, pořadí podle času', () => {
  const r = FJPostExit.fromTicks(long, ticks(), 0.25);
  assert.equal(r.postExitFavorableTicks, 20);
  assert.equal(r.postExitAdverseTicks, 10);
  assert.equal(r.postExitAdverseFirst, true, 'low (proti) přišlo dřív');
  assert.equal(r.observedMinutes, 30);
  assert.equal(r.source, 'nt8-ticks');
});

test('z ticků: short obráceně', () => {
  const r = FJPostExit.fromTicks(short, ticks(), 0.25);
  assert.equal(r.postExitFavorableTicks, 10);
  assert.equal(r.postExitAdverseTicks, 20);
  assert.equal(r.postExitAdverseFirst, false, 'high (proti u shortu) přišlo později');
});

test('z ticků: nulový pohyb na jedné straně, chybějící vstupy = null', () => {
  const up = FJPostExit.fromTicks(long, ticks({ low: 6000 }), 0.25);
  assert.equal(up.postExitAdverseTicks, 0);
  assert.equal(up.postExitAdverseFirst, false);
  const flat = FJPostExit.fromTicks(long, ticks({ low: 6000, high: 6000 }), 0.25);
  assert.equal(flat.postExitAdverseFirst, null);
  assert.equal(FJPostExit.fromTicks({ ...long, exitPrice: '' }, ticks(), 0.25), null);
  assert.equal(FJPostExit.fromTicks({ ...long, side: '' }, ticks(), 0.25), null);
  assert.equal(FJPostExit.fromTicks(long, ticks(), 0), null);
  assert.equal(FJPostExit.fromTicks(long, ticks({ high: 5990 }), 0.25), null, 'high pod low');
});

// Svíčky: t = konec minuty (UTC). Výstup 14:30:00Z, okno 3 min.
const bar = (min, o, h, l, c) => ({ t: `2026-12-10T14:${String(min).padStart(2, '0')}:00.000Z`, o, h, l, c, v: 10 });

test('záloha ze svíček: extrémy v různých svíčkách podle času, vždy odhad', () => {
  const day = { bars: [bar(30, 1, 6100, 5900, 1), bar(31, 6000, 6001, 5998, 6000), bar(32, 6000, 6004, 5999, 6003), bar(33, 6003, 6003, 6001, 6002), bar(40, 1, 7000, 5000, 1)] };
  const r = FJPostExit.fromBars(long, day, '2026-12-10T14:30:00.000Z', 3, 0.25);
  assert.equal(r.source, 'bars-estimate');
  assert.equal(r.postExitFavorableTicks, 16, 'svíčka končící ve 14:30 (před výstupem) se nebere, 14:40 je mimo okno');
  assert.equal(r.postExitAdverseTicks, 8);
  assert.equal(r.postExitAdverseFirst, true);
  assert.equal(r.observedMinutes, 3);
});

test('záloha ze svíček: obě extrémní ceny v jedné svíčce = odhad podle open → close', () => {
  const bull = { bars: [bar(31, 5999, 6004, 5996, 6003), bar(32, 6000, 6001, 5999, 6000)] };
  assert.equal(FJPostExit.fromBars(long, bull, '2026-12-10T14:30:00.000Z', 2, 0.25).postExitAdverseFirst, true, 'býčí: low dřív = proti dřív u longu');
  assert.equal(FJPostExit.fromBars(short, bull, '2026-12-10T14:30:00.000Z', 2, 0.25).postExitAdverseFirst, false, 'u shortu je proti high = později');
  const doji = { bars: [bar(31, 6000, 6004, 5996, 6000), bar(32, 6000, 6001, 5999, 6000)] };
  assert.equal(FJPostExit.fromBars(long, doji, '2026-12-10T14:30:00.000Z', 2, 0.25).postExitAdverseFirst, null);
});

test('záloha ze svíček: okno svíčkami nepokryté do konce = nic', () => {
  const day = { bars: [bar(31, 6000, 6004, 5996, 6003)] };
  assert.equal(FJPostExit.fromBars(long, day, '2026-12-10T14:30:00.000Z', 5, 0.25), null);
});

test('ruční hodnota má přednost; ticky nahradí odhad, odhad ticky ne', () => {
  const fromT = FJPostExit.fromTicks(long, ticks(), 0.25);
  const est = { ...fromT, postExitFavorableTicks: 3, source: 'bars-estimate' };
  const manual = { ...long, postExitFavorableTicks: 7, postExitSource: 'manual' };
  assert.equal(FJPostExit.applyPostExit(manual, fromT).changed, false);
  const typed = { ...long, postExitAdverseTicks: 4 };
  assert.equal(FJPostExit.applyPostExit(typed, fromT).changed, false, 'vyplněné ručně před funkcí');
  const a = FJPostExit.applyPostExit(long, est);
  assert.equal(a.trade.postExitSource, 'bars-estimate');
  const b = FJPostExit.applyPostExit(a.trade, fromT);
  assert.equal(b.changed, true);
  assert.equal(b.trade.postExitSource, 'nt8-ticks');
  assert.equal(b.trade.postExitFavorableTicks, 20);
  assert.equal(FJPostExit.applyPostExit(b.trade, est).changed, false);
  assert.equal(FJPostExit.applyPostExit(b.trade, fromT).changed, false, 'stejná data = beze změny');
});

test('uložení formuláře: změna pole = ruční zdroj; beze změny zůstane, null „dřív“ = ne', () => {
  const saved = { ...long, postExitFavorableTicks: 20, postExitAdverseTicks: 10, observedMinutes: 30, postExitSource: 'nt8-ticks' };
  assert.equal(FJPostExit.sourceAfterEdit(saved, { ...saved, postExitAdverseFirst: false }), 'nt8-ticks');
  assert.equal(FJPostExit.sourceAfterEdit(saved, { ...saved, postExitAdverseTicks: 12 }), 'manual');
  assert.equal(FJPostExit.sourceAfterEdit(saved, { ...saved, postExitAdverseFirst: true }), 'manual');
  assert.equal(FJPostExit.sourceAfterEdit({ ...saved, postExitSource: 'manual' }, saved), 'manual');
  assert.equal(FJPostExit.sourceAfterEdit(undefined, saved), undefined);
});

test('sloučený obchod bere poslední výstup; přípona #n se odřízne', () => {
  const t = { date: '2026-12-10', exitExecutionId: 'a#1', legs: [{ exitTime: '15:40', exitExecutionId: 'c' }, { exitTime: '15:30', exitExecutionId: 'b#2' }] };
  assert.equal(FJPostExit.lastExitExecutionId(t), 'c');
  assert.equal(FJPostExit.lastExitExecutionId({ exitExecutionId: 'a#1' }), 'a');
});

test('zpětné doplnění: jen naplněné obchody bez hodnot, po skončení okna, bez uložených dat', () => {
  const now = new Date(2026, 11, 11).getTime();
  const trades = [
    { ...long, exitExecutionId: 'x1' },
    { ...long, id: 't2' },
    { ...long, id: 't3', postExitSource: 'manual' },
    { ...long, id: 't4', postExitAdverseTicks: 3 },
    { ...long, id: 't5', kind: 'SWING' },
    { ...long, id: 't6', fillStatus: 'NO_FILL' },
    { ...long, id: 't7', exitExecutionId: 'x7' },
    { ...long, id: 't8', date: '2026-12-11', exitTime: '00:10' }
  ];
  const plan = FJPostExit.planPostExitBackfill({ trades, stored: { x7: {} }, now, minutes: 30 });
  assert.deepEqual(plan.map(p => p.executionId), ['x1', 'pe-t2']);
  assert.equal(plan[0].minutes, 30);
  assert.equal(plan[0].time, new Date(2026, 11, 10, 15, 30).toISOString());
});

test('fronta: postexit se rozdá až po notBefore, sloupec minut jen u postexit', () => {
  const clock = { t: 1000 };
  const q = FJMarketBars.createMarketQueue({ now: () => clock.t });
  q.enqueue({ type: 'postexit', executionId: 'e1', root: 'MES', day: '2026-12-10', time: '2026-12-10T14:30:00.000Z', minutes: 30, notBefore: 5000 });
  q.enqueue({ type: 'postexit', executionId: 'e1', root: 'MES', day: '2026-12-10', time: 'x', minutes: 30, notBefore: 5000 });
  q.enqueue({ root: 'MES', day: '2026-12-10' });
  const first = q.take(5);
  assert.deepEqual(first.map(r => r.type || 'bars'), ['bars'], 'před koncem okna jen svíčky, duplicita se nezařadí');
  clock.t = 6000;
  const later = q.take(5);
  assert.equal(later.length, 1);
  assert.equal(later[0].type, 'postexit');
  const line = FJMarketBars.requestsText(later).trim().split('\t');
  assert.equal(line.length, 8);
  assert.equal(line[7], '30');
  assert.equal(FJMarketBars.requestsText(first).replace(/\n$/, '').split('\t').length, 7, 'starší konektor dostane u svíček stejný řádek');
  assert.equal(q.enqueue({ type: 'postexit', root: 'MES', day: '2026-12-10' }), null, 'bez exekuce nic');
});

test('nastavení: feature postExit (doporučená, potřebuje svíčky) a okno 1–240 min', () => {
  const f = FJMarket.FEATURES.find(x => x.key === 'postExit');
  assert.ok(f && f.recommended && f.ready);
  assert.deepEqual(f.requires, ['marketBars']);
  assert.equal(FJMarket.cleanMarketSettings({}).postExitMinutes, 30);
  assert.equal(FJMarket.cleanMarketSettings({ postExitMinutes: 999 }).postExitMinutes, 240);
  const on = FJMarket.setEnabled(FJMarket.cleanMarketSettings({}), true);
  assert.equal(FJMarket.isOn(on, 'postExit'), true);
  assert.equal(FJMarket.isOn(FJMarket.setFeature(on, 'marketBars', false), 'postExit'), false);
});

test('konektor v11: postexit jen čte, posílá market_postexit z historie + živých ticků', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'CONNECTORS', 'NinjaTrader8', 'FuturesJournalCapture.cs'), 'utf8');
  assert.match(src, /CONNECTOR_VERSION = "12"/);
  assert.match(src, /f\[5\] == "postexit"\) await SendPostExit/);
  const body = src.slice(src.indexOf('Task SendPostExit'), src.indexOf('// Z minutových svíček a ticků (sessionBegin'));
  assert.match(body, /WithTicks\(/);
  assert.match(body, /LiveSlice\(/);
  assert.match(body, /market_postexit/);
  assert.doesNotMatch(body, /\.Submit\(|CreateOrder|Cancel\(|Change\(/, 'jen čtení');
});

test('main: pohyb po výstupu – požadavek po zavření, uložení, připojení k neimportovanému obchodu', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /const POSTEXIT_CONNECTOR_VERSION = 11/);
  assert.match(src, /afterClose: info =>/);
  assert.match(src, /payload\?\.type === 'market_postexit'/);
  assert.match(src, /postExits: readStoredPostExits\(root, day\)/);
  assert.match(src, /planBackfillPostExits\(trades, marketBatch\)/);
});
