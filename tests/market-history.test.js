'use strict';
// Historie trhu – celé dny s deltou a VPOC pro Backtest Lab
// (docs/ZADANI_HISTORIE_TRHU.md §5). Modul je oddělený a výchozí vypnutý.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const B = require('../app/market-bars.js');
const H = require('../app/market-history.js');
const FJMarket = require('../app/market-data.js');
const FJSnapshot = require('../app/market-snapshot.js');
const { createMarketBarsStore } = require('../app/market-bars-store.js');
const { createHistoryStateStore } = require('../app/market-history-store.js');
const { loadMain, readRepoFile } = require('./helpers/extract');
const FIX = require('./fixtures/market-history-day.json');

const plain = v => JSON.parse(JSON.stringify(v));
const head = { source: 'ninjatrader', type: 'market_bars', requestId: 'h1', root: 'ES', instrumentFull: 'ES 12-26', day: '2026-11-11', tradingHours: 'ETH', timeZone: 'W. Europe Standard Time', sessionBegin: FIX.sessionBegin, sessionEnd: FIX.sessionEnd };
const full = (extra = {}) => ({ ...head, tickSize: 0.25, ...plain(FIX.history), ...extra });
const old = () => { const p = full(); return { ...head, bars: p.bars.map(b => b.slice(0, 6)), profile: p.profile }; };
const norm = p => B.normalizeBarsPayload(p, '2026-11-12T08:00:00.000Z');

function tempStore() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fj-hist-'));
  const store = createMarketBarsStore({ userDataDir: path.join(base, 'user'), exportDir: () => path.join(base, 'ai-export', 'market') });
  return { base, store, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

// ------------------------------------------------------- 1, 2 příjem dat

test('1 delta, VPOC a bars30m se uloží beze ztráty (i do zrcadla exportu)', () => {
  const h = tempStore();
  try {
    const r = h.store.save(full(), { history: true });
    assert.equal(r.written, true);
    assert.equal(r.info.ticksComplete, true);
    const data = JSON.parse(fs.readFileSync(path.join(h.base, 'ai-export', 'market', 'ES', '2026-11-11.json'), 'utf8'));
    assert.equal(data.v, 2);
    assert.equal(data.tickSize, 0.25);
    assert.equal(data.bars.length, 90);
    FIX.history.bars.forEach((b, i) => assert.deepEqual(data.bars[i], { t: new Date(b[0]).toISOString(), o: b[1], h: b[2], l: b[3], c: b[4], v: b[5], delta: b[6], vpoc: b[7] }));
    assert.equal(data.bars30m.length, 3);
    FIX.history.bars30m.forEach((b, i) => assert.deepEqual(data.bars30m[i], { t: new Date(b[0]).toISOString(), o: b[1], h: b[2], l: b[3], c: b[4], v: b[5], delta: b[6], vpoc: b[7], profile: b[8] }));
    assert.deepEqual(data.profile, FIX.history.profile);
    assert.equal(r.info.volumeRatio, 1, 'objem ticků = objem svíček');
  } finally { h.cleanup(); }
});

test('1 ceny mimo tick nebo záporný objem se zahodí', () => {
  const p = full();
  p.bars[0][7] = [7600.1];        // VPOC mimo tick → svíčka zůstane, nezměřená
  p.bars[1][5] = -5;              // záporný objem → svíčka pryč
  p.bars[2][1] = 7600.13;         // open mimo tick → svíčka pryč
  p.bars30m[0][8][0][1] = -1;     // záporný objem v profilu → 30min svíčka pryč
  p.bars30m[1][7] = [7600.07];
  p.profile.push([7600.11, 5]);
  const d = norm(p).data;
  assert.equal(d.bars.length, 88);
  assert.deepEqual([d.bars[0].delta, d.bars[0].vpoc], [null, null]);
  assert.equal(d.bars30m.length, 1);
  assert.ok(!d.profile.some(r => r[0] === 7600.11));
});

test('2 svíčka s delta null zůstane null; den bez jediné delty = obyčejný soubor', () => {
  const p = full();
  p.bars[5][6] = null; p.bars[5][7] = null;
  const d = norm(p).data;
  assert.equal(d.bars[5].delta, null);
  assert.equal(d.bars[5].vpoc, null);
  assert.equal(B.measuredCount(d), 89);
  const none = full({ bars30m: [], ticksComplete: false, ticksError: 'empty' });
  none.bars.forEach(b => { b[6] = null; b[7] = null; });
  const r = norm(none);
  assert.equal(r.data.v, 1);
  assert.ok(!('delta' in r.data.bars[0]));
  assert.equal(r.ticksError, 'empty');
});

// ---------------------------------------------------------- 3 regrese

test('3 starý payload → soubor jako dnes; včerejší VPOC / VAH / VAL stejné z obou verzí', () => {
  const a = norm(old()).data, b = norm(full()).data;
  assert.equal(a.v, 1);
  assert.deepEqual(Object.keys(a.bars[0]), ['t', 'o', 'h', 'l', 'c', 'v']);
  assert.deepEqual(Object.keys(a).sort(), ['bars', 'day', 'instrumentFull', 'profile', 'receivedAt', 'root', 'sessionBegin', 'sessionEnd', 'source', 'timeZone', 'tradingHours', 'v'].sort());
  const prev = FJSnapshot.prevDayFromFile(a, 70);
  assert.ok(prev);
  assert.deepEqual(plain(FJSnapshot.prevDayFromFile(b, 70)), plain(prev));
  const rows = [{ level: 'VPOC_DAY', price: b.bars[40].c }];
  assert.deepEqual(plain(FJSnapshot.autoTestStates(rows, b.bars, b.bars[60].t)), plain(FJSnapshot.autoTestStates(rows, a.bars, a.bars[60].t)));
});

// --------------------------------------------------- 4 pravidlo přepisu

test('4 shouldReplace: s deltou nahradí bez delty při stejném počtu svíček, obráceně nikdy', () => {
  const a = norm(old()).data, b = norm(full()).data;
  assert.equal(B.shouldReplace(a, b), true);
  assert.equal(B.shouldReplace(b, a), false);
  assert.equal(B.shouldReplace(b, b), false);
  const longer = { ...a, bars: [...a.bars, { ...a.bars[0], t: 'x' }] };
  assert.equal(B.shouldReplace(b, longer), false, 'ani delší soubor bez delty měření nesmaže');
  assert.equal(B.shouldReplace(longer, b), false, 'delší soubor se nenahradí kratším');
  const part = norm((() => { const p = full(); p.bars[0][6] = null; p.bars[0][7] = null; return p; })()).data;
  assert.equal(B.shouldReplace(part, b), true);
  assert.equal(B.shouldReplace(b, part), false);
});

// -------------------------------------------------------------- 5 plán

test('5 planHistory: posledních N, hotové dny, dny bez seance, víc kořenů', () => {
  const done = { bars: 1380, measured: 1380, ticksComplete: true, complete: true };
  const r = H.planHistory({
    roots: ['ES', 'mes', 'ES'], lastDays: 4, today: '2026-11-16',
    stored: { 'ES|2026-11-13': done, 'ES|2026-11-12': { measured: 0 }, 'MES|2026-11-12': { measured: 900, ticksComplete: false } },
    noSession: { 'ES|2026-11-11': true }
  });
  assert.deepEqual(r.days.ES, ['2026-11-13', '2026-11-12', '2026-11-10', '2026-11-09'], 'bez víkendu, dneška a dne bez seance');
  assert.deepEqual(r.days.MES, ['2026-11-13', '2026-11-12', '2026-11-11', '2026-11-10']);
  assert.deepEqual(r.plan.map(p => p.root + p.day.slice(5)), ['MES11-13', 'ES11-12', 'MES11-12', 'MES11-11', 'ES11-10', 'MES11-10', 'ES11-09']);
});

test('5 planHistory: od–do; konec nejpozději včera; neplatný rozsah nic', () => {
  const p = o => H.planHistory({ roots: ['ES'], mode: 'range', today: '2026-11-16', ...o }).plan.map(x => x.day);
  assert.deepEqual(p({ from: '2026-11-05', to: '2026-11-09' }), ['2026-11-09', '2026-11-06', '2026-11-05']);
  assert.deepEqual(p({ from: '2026-11-12', to: '' }), ['2026-11-13', '2026-11-12']);
  assert.deepEqual(p({ from: '2026-11-12', to: '2027-01-01' }), ['2026-11-13', '2026-11-12']);
  assert.deepEqual(p({ from: '', to: '2026-11-09' }), []);
  assert.deepEqual(H.planHistory({ roots: [], today: '2026-11-16' }).plan, []);
});

// ------------------------------------------------------------- 6 fronta

const DAYS = [{ root: 'ES', day: '2026-11-13' }, { root: 'ES', day: '2026-11-12' }, { root: 'ES', day: '2026-11-11' }];
const good = { ok: true, info: { bars: 1380, measured: 1380, ticksComplete: true, complete: true } };

test('6 fronta: po jednom dni, pozastavení zastaví rozdávání, po restartu pokračuje', () => {
  const clock = { t: 1000 };
  const q = H.createHistoryQueue({ now: () => clock.t });
  q.start(DAYS);
  const a = q.take();
  assert.equal(a.day, '2026-11-13');
  assert.equal(a.type, 'history');
  assert.equal(q.take(), null, 'druhý den až po odpovědi');
  q.done(a.id, good);
  q.pause();
  assert.equal(q.take(), null);
  q.resume();
  assert.equal(q.take().day, '2026-11-12');
  const q2 = H.createHistoryQueue({ now: () => clock.t, state: plain(q.toJSON()) });
  assert.equal(q2.progress().done, 1);
  assert.equal(q2.take().day, '2026-11-12', 'rozdaný den bez odpovědi jde po restartu znovu');
  q2.pause();
  assert.equal(H.createHistoryQueue({ state: q2.toJSON() }).progress().paused, true, 'pozastavení přežije restart');
});

test('6 fronta: výsledky dnů, den bez seance se pamatuje, Playback čeká a nic neztratí, timeout', () => {
  const clock = { t: 0 };
  const q = H.createHistoryQueue({ now: () => clock.t, timeoutMs: 1000, maxTries: 2 });
  q.start([...DAYS, { root: 'ES', day: '2026-11-10' }]);
  q.done(q.take().id, { ok: false, error: 'no_session_that_day' });
  assert.deepEqual(q.noSession(), { 'ES|2026-11-13': true });
  q.done(q.take().id, { ok: true, info: { measured: 0 } });
  q.done(q.take().id, { ok: true, info: { measured: 500, ticksComplete: false } });
  let p = q.progress();
  assert.deepEqual([p.noSession, p.failed, p.partial, p.errors.no_ticks], [1, 1, 1, 1]);
  q.done(q.take().id, { ok: false, error: 'playback' });
  assert.equal(q.progress().waiting, 'playback');
  assert.equal(q.take(), null);
  clock.t += 5 * 60000;
  const again = q.take();
  assert.equal(again.day, '2026-11-10');
  clock.t += 1000; assert.equal(q.take().day, '2026-11-10', 'timeout → ještě jednou');
  clock.t += 1000; assert.equal(q.take(), null);
  p = q.progress();
  assert.equal(p.errors.timeout, 1);
});

function mainHarness(settings) {
  const trades = B.createMarketQueue({ now: () => 0 });
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fj-hm-'));
  const sent = [];
  const bars = createMarketBarsStore({ userDataDir: base });
  const m = loadMain(['marketHistoryInstance', 'marketHistory', 'marketHistoryTake', 'marketHistorySnapshot', 'notifyMarketHistory', 'marketHistoryPlan', 'marketTakeForConnector', 'handleMarketBars'], {
    require: id => (id.startsWith('./app/') ? require('../app/' + id.slice(6)) : require(id)),
    app: { getPath: () => base }, FJMarketBarsMain: () => B, marketQueue: () => trades, marketPoll: { at: 1, version: 12 },
    marketSettingsNow: () => settings, marketOn: k => FJMarket.isOn(settings, k), marketBarsStore: () => bars, logError: (w, e) => { throw e; }, logInfo: () => {},
    SNAPSHOT_CONNECTOR_VERSION: 8, POSTEXIT_CONNECTOR_VERSION: 11, marketPostExitFallback: () => {}, scheduleManifestExtras: () => {}, notifyMarketProgress: () => {},
    localDateOf: iso => iso.slice(0, 10), mainWindow: { isDestroyed: () => false, webContents: { send: (ch, d) => sent.push([ch, plain(d)]) } }
  });
  return { m, trades, bars, base, sent, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}
const onSettings = (history = true) => FJMarket.applyPatch(FJMarket.setEnabled({}, true), { features: { history } });

test('6 main: požadavek z obchodu předběhne historii; jen konektor v12; stav se ukládá', () => {
  const h = mainHarness(onSettings());
  try {
    h.m.marketHistory().queue.start(DAYS);
    assert.equal(h.m.marketTakeForConnector(11).length, 0, 'starší konektor historii nedostane');
    h.trades.enqueue({ type: 'snapshot', executionId: 'E1', root: 'MES', day: '2026-11-16', time: '2026-11-16T15:00:00.000Z' });
    assert.equal(h.m.marketTakeForConnector(12)[0].type, 'snapshot');
    const req = h.m.marketTakeForConnector(12)[0];
    assert.equal(req.type, 'history');
    assert.equal(B.requestsText([req]).split('\t').length, 8);
    assert.equal(B.requestsText([req]).trimEnd().split('\t')[7], '2', 'pauza konektoru');
    h.trades.enqueue({ root: 'MES', day: '2026-11-16' });
    assert.equal(h.m.marketTakeForConnector(12)[0].type, 'bars', 'svíčky po obchodu jdou před dalším dnem');
    const r = h.m.handleMarketBars(full({ requestId: req.id }));
    assert.equal(r.written, true);
    assert.equal(h.m.marketHistory().queue.progress().done, 1);
    assert.equal(createHistoryStateStore({ userDataDir: h.base }).read().items[0].state, 'done');
    assert.equal(h.sent.filter(([ch]) => ch === 'market:saved').length, 1, 'obchod toho dne se doplní');
    assert.equal(h.bars.isHistoryDay('ES', '2026-11-11'), true);
  } finally { h.cleanup(); }
});

// --------------------------------------------------------- 7 vypnuto

test('7 vypnutý modul: výchozí stav, žádný požadavek, panel skrytý', () => {
  assert.equal(FJMarket.cleanMarketSettings({}).features.history, false);
  assert.equal(FJMarket.setEnabled({}, true).features.history, false, 'nezapne ho ani doporučená sada');
  const h = mainHarness(onSettings(false));
  try {
    h.m.marketHistory().queue.start(DAYS);
    assert.deepEqual(plain(h.m.marketTakeForConnector(12)), []);
  } finally { h.cleanup(); }
  const html = readRepoFile('app/index.html');
  assert.match(html, /id="marketHistoryPanel"[^>]*display:none/);
  assert.match(html, /const on=FJMarket\.isOn\(s,'history'\)/);
  const main = readRepoFile('main.js');
  assert.match(main, /marketOn\('history'\) \? \{ fileVersion/, 'manifest se rozšíří jen se zapnutým modulem');
  assert.match(main, /marketOn\('history'\) \? Math\.max\(postExitRequired/, 'novější konektor se chce jen se zapnutým modulem');
});

test('7 nastavení: výchozí ES, 120 dní, pauza 2 s; víc kořenů a od–do', () => {
  const d = FJMarket.cleanMarketSettings({}).history;
  assert.deepEqual(plain(d), { roots: ['ES'], mode: 'last', lastDays: 120, from: '', to: '', pauseSec: 2 });
  const s = FJMarket.applyPatch({}, { history: { roots: ['es', 'MES'], mode: 'range', from: '2026-06-01', to: 'x', pauseSec: '0' } }).history;
  assert.deepEqual(plain(s), { roots: ['ES', 'MES'], mode: 'range', lastDays: 120, from: '2026-06-01', to: '', pauseSec: 0 });
  assert.deepEqual(FJMarket.applyPatch({}, { history: { roots: [] } }).history.roots, []);
});

test('7 živé ticky: den z Historie trhu nepřidá instrument do sledovaných', () => {
  const day = new Date().toISOString().slice(0, 10);
  const m = loadMain(['marketWatchList'], {
    marketOn: () => true, FJMarketBarsMain: () => B, marketSettingsNow: () => ({ liveTickRoots: [] }), readCaptureState: () => ({}),
    localDateOf: iso => iso.slice(0, 10), path, fs: { readdirSync: () => [] }, app: { getPath: () => '' },
    marketBarsStore: () => ({ storedIndex: () => ({ ['ES|' + day]: true, ['MES|' + day]: true }), isHistoryDay: r => r === 'ES' })
  });
  assert.deepEqual(plain(m.marketWatchList().map(w => w.root)), ['MES']);
});

test('manifest: dny s deltou a první / poslední den za kořen', () => {
  const h = tempStore();
  try {
    h.store.save(full(), { history: true });
    h.store.save({ ...old(), root: 'MES' });
    const s = h.store.measuredSummary();
    assert.equal(s.measuredDays, 1);
    assert.deepEqual(plain(s.byRoot.ES), { days: 1, first: '2026-11-11', last: '2026-11-11', measuredDays: 1, measuredFirst: '2026-11-11', measuredLast: '2026-11-11' });
    assert.equal(s.byRoot.MES.measuredDays, 0);
    assert.equal(h.store.isHistoryDay('MES', '2026-11-11'), false);
  } finally { h.cleanup(); }
});

// ------------------------------------------- nálezy nezávislé kontroly

const nullDelta = (p, from, to) => { p.bars.slice(from, to).forEach(b => { b[6] = null; b[7] = null; }); return p; };

test('kontrola: díra v ticích ani useknutý den není hotový', () => {
  const info = p => B.dayInfo(norm(p).data);
  assert.equal(H.isDone(info(full())), true);
  assert.equal(H.isDone(info(nullDelta(full(), 20, 60))), false);
  const cut = full(); cut.bars = cut.bars.slice(0, 40);
  assert.equal(H.isDone(info(cut)), false);
});

test('kontrola: den s obchodem – jiný kontrakt historie nepřepíše, obchod přepíše historii', () => {
  const h = tempStore();
  try {
    h.store.save({ ...old(), instrumentFull: 'ES 09-26' });
    assert.equal(h.store.contractOf('ES', '2026-11-11'), 'ES 09-26', 'historie si řekne o stejný kontrakt');
    assert.deepEqual(h.store.save(full(), { history: true }), { ok: false, error: 'other_contract' });
    assert.equal(h.store.read('ES', '2026-11-11').instrumentFull, 'ES 09-26');
    h.store.save(full({ root: 'MES', instrumentFull: 'MES 12-26' }), { history: true });
    assert.equal(h.store.contractOf('MES', '2026-11-11'), '');
    assert.equal(h.store.save({ ...old(), root: 'MES', instrumentFull: 'MES 09-26' }).written, true);
    assert.equal(h.store.read('MES', '2026-11-11').instrumentFull, 'MES 09-26');
  } finally { h.cleanup(); }
});

test('kontrola: částečné měření nezahodí úplný profil ani svíčky; opakované stažení se uloží', () => {
  const h = tempStore();
  const read = () => h.store.read('ES', '2026-11-11');
  try {
    h.store.save(old());
    const part = nullDelta(full({ ticksComplete: false, profile: [[7600, 25]] }), 20, 90);
    part.bars = part.bars.slice(0, 89); part.bars30m = [];
    const r = h.store.save(part, { history: true });
    assert.equal(r.written, true);
    assert.equal(r.info.measured, 20, 'kratší odpověď měření doplní, ne „nemá ticky“');
    assert.equal(read().bars.length, 90);
    assert.deepEqual(read().profile, norm(old()).data.profile);
    assert.equal('history' in read(), false, 'den s obchodem zůstává dnem s obchodem');
    assert.equal(h.store.save(full({ ticksComplete: false }), { history: true }).written, true);
    const again = h.store.save(full(), { history: true });
    assert.equal(again.written, true, 'stejně svíček, ale ticky už jsou celé');
    assert.equal(H.isDone(again.info), true);
    assert.deepEqual(read().bars, norm(full()).data.bars);
    assert.equal(h.store.save(full(), { history: true }).written, false);
    assert.equal(h.store.save(old()).written, false, 'svíčky bez delty měření nesmažou');
    assert.equal(read().ticksComplete, true);
  } finally { h.cleanup(); }
});

test('kontrola: delší svíčky z obchodu se přidají k částečnému dni z historie', () => {
  const h = tempStore();
  try {
    const cut = full(); cut.bars = cut.bars.slice(0, 40);
    h.store.save(cut, { history: true });
    assert.equal(h.store.save(old()).written, true);
    const d = h.store.read('ES', '2026-11-11');
    assert.equal(d.bars.length, 90);
    assert.equal(B.measuredCount(d), 40);
    assert.equal(d.ticksComplete, false);
    assert.equal(d.history, undefined);
  } finally { h.cleanup(); }
});

test('kontrola: pozdní odpověď po timeoutu platí; nový plán za běhu nechá rozdaný den', () => {
  const clock = { t: 0 };
  const q = H.createHistoryQueue({ now: () => clock.t, timeoutMs: 10, maxTries: 1 });
  q.start(DAYS);
  const a = q.take(); clock.t = 20; q.progress();
  q.done(a.id, good);
  assert.equal(q.progress().done, 1);
  const b = q.take();
  q.start([{ root: 'MES', day: '2026-11-10' }]);
  assert.equal(q.take(), null);
  q.done(b.id, good);
  assert.equal(q.take().root, 'MES');
});

test('kontrola: odpověď po vypnutí modulu se neuloží a fronta zůstane', () => {
  const s = onSettings();
  const h = mainHarness(s);
  try {
    h.m.marketHistory().queue.start(DAYS);
    const req = h.m.marketTakeForConnector(12)[0];
    s.features.history = false;
    assert.deepEqual(plain(h.m.handleMarketBars(full({ requestId: req.id }))), { ok: false, error: 'off' });
    assert.equal(h.bars.read('ES', '2026-11-11'), null);
    assert.equal(h.m.marketHistory().queue.progress().pending, 3);
  } finally { h.cleanup(); }
});

// ----------------------------------------------------------- 8 shoda

test('8 delta a VPOC svíčky dne = snímek u téže svíčky (výstup konektoru nad stejnými ticky)', () => {
  const d = norm(full()).data;
  const byTime = new Map(d.bars.map(b => [Date.parse(b.t), b]));
  assert.ok(FIX.snapshot.bars1m.length >= 20);
  for (const s of FIX.snapshot.bars1m) {
    const b = byTime.get(Date.parse(s[0]));
    assert.deepEqual([b.o, b.h, b.l, b.c, b.v, b.delta, b.vpoc], s.slice(1));
  }
  FIX.snapshot.bars30m.forEach((s, i) => assert.deepEqual(d.bars30m[i].vpoc, s[6]));
});

test('konektor v12: historie jen čte, v Playbacku odmítne, mimo vlákno UI, pauza mezi dny', () => {
  const src = readRepoFile('CONNECTORS/NinjaTrader8/FuturesJournalCapture.cs');
  assert.ok(Number(/FJ_CONNECTOR_VERSION:\s*(\d+)/.exec(src)[1]) >= H.HISTORY_CONNECTOR_VERSION);
  assert.match(src, /PlaybackConnection != null\) return "playback"/);
  assert.match(src, /Task\.Run\(\(\) => SendHistoryDay/);
  assert.match(src, /left = HistoryPauseMs\(.*marketPollWanted == 0/, 'pauzu přeruší čekající obchod');
  assert.doesNotMatch(src, /\.Submit\(|CreateOrder|\.Cancel\(|\.Change\(|\.Flatten\(/);
});
