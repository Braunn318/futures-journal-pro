'use strict';
// Data trhu – minutové svíčky celé seance dne obchodu (J2).
//
// Konektor NT8 (verze 5) si požadavky vyzvedává (GET /api/v1/market/requests)
// a odpovídá zprávou market_bars. Tady jsou jen čisté funkce: kontrola zprávy,
// pravidlo přepisu, fronta požadavků a plán zpětného doplnění.
//
// Svíčky se ukládají bez dopočtů. Den z Historie trhu (konektor v12, soubor
// verze 2) nese navíc deltu a VPOC svíček a 30min svíčky s profilem – to jsou
// měření z ticků stejně jako profil dne, ne dopočty. Svíčka, kterou ticky
// nepokrývají celou, má delta i vpoc null. HVN, value area 30min svíček ani nic
// hodnoticího se neukládá (počítá Backtest Lab). Čas svíčky `t` = její konec
// (jako v NT8), ISO UTC. V Playbacku vrací NinjaTrader jen
// přehrávaný den, i když se žádá jiný (docs/SNAPSHOT_DISCOVERY.md) – proto se
// každá svíčka kontroluje proti seanci, kterou konektor hledal.

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.FJMarketBars = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {

  const FILE_VERSION = 1;          // svíčky + profil dne
  const FILE_VERSION_MEASURED = 2; // + delta / VPOC svíček a bars30m
  const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  // Den je úplný, když poslední svíčka končí nejvýš 5 minut před koncem seance.
  const COMPLETE_SLACK_MS = 5 * 60000;

  const num = v => (typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN));

  function rootOf(instrument) {
    return String(instrument || '').trim().toUpperCase().split(/\s+/)[0] || '';
  }

  // Cena leží na ticku (bez známého ticku se nekontroluje).
  function onTick(price, tick) {
    if (!(tick > 0)) return true;
    const k = price / tick;
    return Math.abs(k - Math.round(k)) < 1e-6;
  }
  const isPrice = (p, tick) => Number.isFinite(p) && p > 0 && onTick(p, tick);

  // Delta a VPOC svíčky, nebo null (nezměřeno / neplatné – nikdy odhad).
  function measuredOf(delta, vpoc, v, tick) {
    const d = delta === null || delta === undefined ? NaN : num(delta);
    const list = Array.isArray(vpoc) ? vpoc.map(num) : [];
    if (!Number.isFinite(d) || Math.abs(d) > v || !list.length || !list.every(p => isPrice(p, tick))) return null;
    return { delta: d, vpoc: [...new Set(list)].sort((a, b) => a - b) };
  }

  // 30min svíčky z ticků: [t, o, h, l, c, v, delta, [vpoc], [[cena, objem]]].
  // Řádek s cenou mimo tick, záporným objemem nebo bez profilu se zahodí celý.
  function normalizeBars30(list, begin, end, tick) {
    const byTime = new Map();
    for (const b of Array.isArray(list) ? list : []) {
      if (!Array.isArray(b)) continue;
      const t = Date.parse(b[0]);
      const [o, h, l, c, v] = [b[1], b[2], b[3], b[4], b[5]].map(num);
      if (!Number.isFinite(t) || t <= begin || t > end || ![o, h, l, c].every(p => isPrice(p, tick)) || !(v >= 0)) continue;
      const m = measuredOf(b[6], b[7], v, tick);
      const profile = Array.isArray(b[8]) ? b[8].map(r => [num(Array.isArray(r) ? r[0] : NaN), num(Array.isArray(r) ? r[1] : NaN)]) : [];
      if (!m || !profile.length || !profile.every(([p, x]) => isPrice(p, tick) && Number.isFinite(x) && x >= 0)) continue;
      byTime.set(t, { t: new Date(t).toISOString(), o, h, l, c, v, ...m, profile: profile.sort((x, y) => x[0] - y[0]) });
    }
    return [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1]);
  }

  // Zpráva market_bars → { ok, data, dropped } nebo { ok:false, error }.
  // Rozšířený tvar (Historie trhu) = bars30m v payloadu → soubor verze 2;
  // bez něj je výsledek stejný jako dřív.
  function normalizeBarsPayload(p, receivedAt) {
    if (!p || typeof p !== 'object') return { ok: false, error: 'invalid' };
    if (p.error) return { ok: false, error: String(p.error).slice(0, 200) };
    const root = rootOf(p.root || p.instrumentFull);
    const day = String(p.day || '');
    const begin = Date.parse(p.sessionBegin);
    const end = Date.parse(p.sessionEnd);
    if (!root || !DAY_RE.test(day) || !Number.isFinite(begin) || !Number.isFinite(end) || end <= begin) return { ok: false, error: 'invalid' };
    const list = Array.isArray(p.bars) ? p.bars : [];
    const extended = Array.isArray(p.bars30m);
    const tick = extended && num(p.tickSize) > 0 ? num(p.tickSize) : 0;
    const byTime = new Map();
    let dropped = 0;
    for (const b of list) {
      const raw = Array.isArray(b) ? { t: b[0], o: b[1], h: b[2], l: b[3], c: b[4], v: b[5], delta: b[6], vpoc: b[7] } : (b || {});
      const t = Date.parse(raw.t);
      const o = num(raw.o), h = num(raw.h), l = num(raw.l), c = num(raw.c), v = num(raw.v);
      const valid = Number.isFinite(t) && [o, h, l, c].every(x => Number.isFinite(x) && x > 0) && Number.isFinite(v) && v >= 0;
      // Svíčka končící přesně začátkem seance patří předchozí seanci.
      if (!valid || t <= begin || t > end || (extended && ![o, h, l, c].every(x => onTick(x, tick)))) { dropped++; continue; }
      byTime.set(t, { t: new Date(t).toISOString(), o, h, l, c, v, ...(extended ? measuredOf(raw.delta, raw.vpoc, v, tick) || { delta: null, vpoc: null } : {}) });
    }
    if (!byTime.size) return { ok: false, error: list.length ? 'out_of_range' : 'empty' };
    const bars = [...byTime.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1]);
    dropped += list.length - dropped - bars.length;
    // Objem na cenách za seanci (konektor v6, z ticků) – pro VPOC / VAH / VAL
    // předchozího dne ve snímku trhu (J3). Starší konektor ho neposílá.
    const profile = Array.isArray(p.profile)
      ? p.profile.map(r => [num(Array.isArray(r) ? r[0] : NaN), num(Array.isArray(r) ? r[1] : NaN)])
        .filter(([pr, v]) => isPrice(pr, tick) && Number.isFinite(v) && v >= 0)
        .sort((a, b) => a[0] - b[0])
      : null;
    // Bez jediné změřené svíčky (ticky pro den nejsou) jde o obyčejný soubor svíček.
    const measured = extended && bars.some(b => b.delta !== null);
    if (extended && !measured) for (const b of bars) { delete b.delta; delete b.vpoc; }
    return {
      ok: true,
      dropped,
      ...(extended ? { extended: true, ticksError: p.ticksError ? String(p.ticksError).slice(0, 200) : null } : {}),
      data: {
        ...(profile && profile.length ? { profile } : {}),
        v: measured ? FILE_VERSION_MEASURED : FILE_VERSION,
        root,
        instrumentFull: String(p.instrumentFull || ''),
        day,
        tradingHours: String(p.tradingHours || ''),
        timeZone: String(p.timeZone || ''),
        sessionBegin: new Date(begin).toISOString(),
        sessionEnd: new Date(end).toISOString(),
        receivedAt: receivedAt || new Date().toISOString(),
        source: 'ninjatrader',
        ...(measured ? {
          ...(tick ? { tickSize: tick } : {}),
          ticksComplete: p.ticksComplete === true,
          ticksUntil: Number.isFinite(Date.parse(p.ticksUntil)) ? new Date(Date.parse(p.ticksUntil)).toISOString() : null,
          ...(Array.isArray(p.ticksGap) && p.ticksGap.length === 2 && p.ticksGap.every(x => Number.isFinite(Date.parse(x))) ? { ticksGap: p.ticksGap.map(x => new Date(Date.parse(x)).toISOString()) } : {}),
          bars30m: normalizeBars30(p.bars30m, begin, end, tick)
        } : {}),
        bars
      }
    };
  }

  // Počet svíček s deltou a VPOC z ticků (0 = soubor bez nich).
  function measuredCount(data) {
    return Array.isArray(data?.bars) ? data.bars.reduce((n, b) => n + (b && b.delta !== null && b.delta !== undefined && Array.isArray(b.vpoc) ? 1 : 0), 0) : 0;
  }

  // Přepis jen tehdy, když přibyly svíčky (delší soubor se nikdy nenahradí
  // kratším), nebo když stejně dlouhý soubor nově nese objem na cenách.
  // Soubor s deltou a VPOC nahradí soubor bez nich i při stejném počtu svíček;
  // soubor bez nich nikdy nenahradí soubor, který je má.
  function shouldReplace(current, next) {
    if (!next || !Array.isArray(next.bars)) return false;
    const have = Array.isArray(current?.bars) ? current.bars.length : 0;
    const haveMeasured = measuredCount(current), nextMeasured = measuredCount(next);
    if (haveMeasured || nextMeasured) return next.bars.length >= have && nextMeasured > haveMeasured;
    if (next.bars.length !== have) return next.bars.length > have;
    return !Array.isArray(current?.profile) && Array.isArray(next.profile) && next.profile.length > 0;
  }

  // Dva soubory TÉHOŽ dne a kontraktu, z nichž aspoň jeden má měření z ticků:
  // nic se neztratí. Svíčky z delšího, delta a VPOC z kteréhokoli (jen u svíčky
  // se stejným objemem), 30min svíčky z obou, profil dne ten s větším objemem.
  // Vrací nový obsah, nebo null, když `next` nic nepřidal.
  function mergeDay(current, next) {
    const base = next.bars.length >= current.bars.length ? next : current;
    const other = base === next ? current : next;
    const has = b => b && b.delta !== null && b.delta !== undefined && Array.isArray(b.vpoc);
    const byTime = new Map(other.bars.map(b => [b.t, b]));
    const bars = base.bars.map(b => {
      const m = has(b) ? b : byTime.get(b.t);
      const ok = has(m) && m.v === b.v;
      return { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, delta: ok ? m.delta : null, vpoc: ok ? m.vpoc : null };
    });
    const halves = new Map();
    for (const f of [current, next]) for (const b of f.bars30m || []) halves.set(b.t, b);
    const volume = p => (Array.isArray(p) ? p : []).reduce((s, r) => s + (Number(r[1]) || 0), 0);
    const profile = volume(next.profile) >= volume(current.profile) ? next.profile : current.profile;
    const src = measuredCount(next) >= measuredCount(current) ? next : current; // odkud jsou údaje o ticích
    const complete = bars.length === src.bars.length && src.ticksComplete === true;
    const { profile: _p, bars: _b, bars30m: _h, v: _v, tickSize, ticksComplete: _c, ticksUntil, ticksGap, history: _y, ...rest } = base;
    const merged = {
      ...(profile && profile.length ? { profile } : {}), v: FILE_VERSION_MEASURED, ...rest, receivedAt: next.receivedAt,
      ...(src.tickSize ? { tickSize: src.tickSize } : {}), ticksComplete: complete, ticksUntil: src.ticksUntil ?? null,
      ...(src.ticksGap ? { ticksGap: src.ticksGap } : {}),
      bars30m: [...halves.values()].sort((a, b) => (a.t < b.t ? -1 : 1)), bars,
      ...(current.history === true && next.history === true ? { history: true } : {})
    };
    const gained = bars.length > current.bars.length || measuredCount(merged) > measuredCount(current)
      || merged.bars30m.length > (current.bars30m || []).length || (complete && current.ticksComplete !== true)
      || volume(profile) > volume(current.profile);
    return gained ? merged : null;
  }

  function isComplete(data) {
    if (!data || !Array.isArray(data.bars) || !data.bars.length) return false;
    const last = Date.parse(data.bars[data.bars.length - 1].t);
    const end = Date.parse(data.sessionEnd);
    return Number.isFinite(last) && Number.isFinite(end) && last >= end - COMPLETE_SLACK_MS;
  }

  // Co o dni potřebuje vědět Historie trhu a manifest (bez svíček samotných).
  function dayInfo(data) {
    const measured = measuredCount(data);
    const barVolume = (data?.bars || []).reduce((s, b) => s + (Number(b?.v) || 0), 0);
    const tickVolume = (data?.profile || []).reduce((s, r) => s + (Number(r?.[1]) || 0), 0);
    return {
      complete: isComplete(data), bars: data?.bars?.length || 0, measured,
      ticksComplete: data?.ticksComplete === true,
      history: data?.history === true,
      // Objem ticků proti objemu minutových svíček (1 = sedí); bez profilu null.
      volumeRatio: barVolume > 0 && tickVolume > 0 ? tickVolume / barVolume : null
    };
  }

  // Fronta požadavků pro konektor. Požadavek = kořen + den (+ kontrakt a čas
  // uvnitř seance). Rozdaný požadavek bez odpovědi se po `timeoutMs` vrátí do
  // fronty, po `maxTries` pokusech je chyba „timeout".
  function createMarketQueue({ now = () => Date.now(), timeoutMs = 180000, maxTries = 2, limit = 5000 } = {}) {
    const items = [];
    let seq = 0;
    const active = it => it.state === 'pending' || it.state === 'inflight';

    function enqueue(req, batch = null) {
      const root = rootOf(req?.root || req?.instrumentFull);
      const day = String(req?.day || '');
      if (!root || !DAY_RE.test(day)) return null;
      // Typ: 'bars' = svíčky dne (kořen + den), 'snapshot' = snímek při vstupu (exekuce),
      // 'postexit' = pohyb ceny po výstupu (exekuce výstupu, okno `minutes`).
      const type = req.type === 'snapshot' || req.type === 'postexit' ? req.type : 'bars';
      const executionId = String(req.executionId || '');
      if (type !== 'bars' && !executionId) return null;
      const same = items.find(it => active(it) && it.type === type && (type !== 'bars' ? it.executionId === executionId : it.root === root && it.day === day));
      if (same) {
        if (!same.instrumentFull && req.instrumentFull) same.instrumentFull = String(req.instrumentFull);
        return same;
      }
      const it = {
        id: 'm' + now().toString(36) + '-' + (++seq).toString(36),
        type, executionId,
        root, day,
        instrumentFull: String(req.instrumentFull || ''),
        time: String(req.time || ''),
        reason: String(req.reason || ''),
        // Pohyb po výstupu: rozdat až po skončení okna (ms od epochy).
        minutes: Number(req.minutes) > 0 ? Math.round(Number(req.minutes)) : 0,
        notBefore: Number(req.notBefore) > 0 ? Number(req.notBefore) : 0,
        batch, state: 'pending', tries: 0, takenAt: null, error: null
      };
      items.push(it);
      if (items.length > limit) {
        const idx = items.findIndex(x => !active(x));
        if (idx >= 0) items.splice(idx, 1);
      }
      return it;
    }

    function expire() {
      const t = now();
      for (const it of items) {
        if (it.state !== 'inflight' || t - it.takenAt < timeoutMs) continue;
        if (it.tries >= maxTries) { it.state = 'failed'; it.error = 'timeout'; }
        else it.state = 'pending';
      }
    }

    // `accept(item)` = které požadavky konektor umí (v5 jen svíčky).
    function take(max = 1, accept = () => true) {
      expire();
      const out = [];
      for (const it of items) {
        if (out.length >= max) break;
        if (it.state !== 'pending' || (it.notBefore && it.notBefore > now()) || !accept(it)) continue;
        it.state = 'inflight';
        it.tries += 1;
        it.takenAt = now();
        out.push(it);
      }
      return out;
    }

    // Požadavky, kterým už čas vypršel (notBefore) a pořád čekají na konektor.
    function due(type) {
      return items.filter(it => it.type === type && it.state === 'pending' && it.notBefore <= now());
    }

    // Byl už požadavek na exekuci v tomhle běhu aplikace zařazený (i neúspěšně)?
    function known(type, executionId) {
      return items.some(it => it.type === type && it.executionId === String(executionId) && it.state !== 'cancelled');
    }

    function done(id, ok, error) {
      const it = items.find(x => x.id === id);
      if (!it || !active(it)) return null;
      it.state = ok ? 'done' : 'failed';
      it.error = ok ? null : String(error || 'error');
      return it;
    }

    function cancelBatch(batch) {
      let n = 0;
      for (const it of items) if (it.batch === batch && it.state === 'pending') { it.state = 'cancelled'; n++; }
      return n;
    }

    function progress(batch) {
      expire();
      const list = batch === undefined ? items : items.filter(it => it.batch === batch);
      const p = { total: list.length, done: 0, failed: 0, pending: 0, inflight: 0, cancelled: 0, errors: {} };
      for (const it of list) {
        p[it.state] += 1;
        if (it.state === 'failed') p.errors[it.error] = (p.errors[it.error] || 0) + 1;
      }
      return p;
    }

    function get(id) { return items.find(x => x.id === id) || null; }

    return { enqueue, take, due, known, done, cancelBatch, progress, get };
  }

  // Den YYYY-MM-DD → čas uvnitř seance (poledne místního dne) pro konektor.
  function timeForDay(day) {
    const [y, m, d] = String(day).split('-').map(Number);
    return new Date(y, m - 1, d, 12).toISOString();
  }

  // Zpětné doplnění: dny s obchody (po kořenech) a dny archivu LTA levelů
  // (pro kořeny, které uživatel obchoduje). Bez swingových obchodů, bez dnů
  // s úplným souborem a bez dnů po dnešku. Nejnovější první.
  function planBackfill({ trades = [], archiveDays = [], stored = {}, today } = {}) {
    const days = new Map(); // root → Set(day)
    const add = (root, day) => {
      if (!root || !DAY_RE.test(day) || (today && day > today)) return;
      if (!days.has(root)) days.set(root, new Set());
      days.get(root).add(day);
    };
    for (const t of trades) {
      if (!t || t.kind === 'SWING') continue;
      add(rootOf(t.instrument), String(t.date || ''));
    }
    for (const root of [...days.keys()]) for (const d of archiveDays) add(root, String(d));
    const out = [];
    for (const [root, set] of days) {
      for (const day of set) if (stored[root + '|' + day] !== true) out.push({ root, day, time: timeForDay(day) });
    }
    return out.sort((a, b) => (a.day === b.day ? a.root.localeCompare(b.root) : b.day.localeCompare(a.day)));
  }

  // Odpověď pro konektor: jeden požadavek na řádek, pole oddělená tabulátorem
  // (id, kořen, kontrakt, den, čas, typ, exekuce) – C# nemusí parsovat JSON.
  // Konektor v5 čte jen prvních pět sloupců (a dostává jen svíčky).
  function requestsText(list) {
    const clean = v => String(v || '').replace(/[\t\r\n]/g, ' ');
    // 8. sloupec: minuty okna pohybu po výstupu (v11), u historie pauza po dni v s (v12).
    return (list || []).map(r => [r.id, r.root, r.instrumentFull, r.day, r.time, r.type || 'bars', r.executionId, ...(r.type === 'postexit' ? [r.minutes || ''] : r.type === 'history' ? [r.pauseSec ?? ''] : [])].map(clean).join('\t') + '\n').join('');
  }

  return { FILE_VERSION, FILE_VERSION_MEASURED, measuredCount, mergeDay, dayInfo, rootOf, normalizeBarsPayload, shouldReplace, isComplete, createMarketQueue, timeForDay, planBackfill, requestsText };
}));
