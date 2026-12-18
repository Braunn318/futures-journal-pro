'use strict';
// Historie trhu – hromadné stažení dnů s deltou a VPOC pro Backtest Lab
// (docs/ZADANI_HISTORIE_TRHU.md). Samostatný modul Dat trhu, výchozí vypnutý.
//
// Čisté funkce: které dny chybí (planHistory) a fronta stahování
// (createHistoryQueue). Fronta je oddělená od fronty obchodů
// (FJMarketBars.createMarketQueue) a konektor z ní dostane den jen tehdy, když
// žádný požadavek z obchodu nečeká. Stav fronty jde uložit (toJSON) a po
// restartu obnovit. Soubory píše market-history-store.js a market-bars-store.js.

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.FJMarketHistory = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {

  const HISTORY_CONNECTOR_VERSION = 12;
  const STATE_VERSION = 1;
  const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  const ROOT_RE = /^[A-Z0-9_.-]{1,20}$/;
  // Pojistka proti nesmyslnému rozsahu (od–do přes desítky let).
  const MAX_DAYS = 1500;
  // Chyby, které nejsou chybou dne: den zůstane ve frontě a zkusí se později.
  const WAIT_ERRORS = new Set(['playback', 'not_connected', 'off']);
  const WAIT_MS = 5 * 60000;

  const keyOf = (root, day) => root + '|' + day;
  const isDay = d => DAY_RE.test(String(d || '')) && !Number.isNaN(Date.parse(d + 'T12:00:00Z'));

  function shiftDay(day, n) {
    const t = new Date(day + 'T12:00:00Z');
    t.setUTCDate(t.getUTCDate() + n);
    return t.toISOString().slice(0, 10);
  }
  const weekday = day => new Date(day + 'T12:00:00Z').getUTCDay();

  // Den je hotový, když svíčky končí se seancí a aspoň 98 % jich má deltu a VPOC
  // z ticků, které seanci pokrývají. Cokoli jiného je „částečně“ a Stáhnout ho
  // zkusí znovu (NT8 ticky doplňuje se zpožděním).
  const DONE_SHARE = 0.98;
  function isDone(info) {
    return !!info && info.measured > 0 && info.measured >= info.bars * DONE_SHARE && info.ticksComplete === true && info.complete === true;
  }

  // Dny ke stažení, nejnovější první. `stored` = { 'KOŘEN|den': dayInfo },
  // `noSession` = { 'KOŘEN|den': true } (víkendy a svátky, které už konektor
  // odmítl). Dnešek se nebere – seance ještě běží. Vrací { plan, days }, kde
  // `days` jsou všechny dny rozsahu po kořenech (i hotové).
  function planHistory({ roots = [], mode = 'last', lastDays = 120, from = '', to = '', today, stored = {}, noSession = {} } = {}) {
    const plan = [];
    const days = {};
    if (!isDay(today)) return { plan, days };
    const newest = shiftDay(today, -1);
    for (const raw of roots) {
      const root = String(raw || '').trim().toUpperCase();
      if (!ROOT_RE.test(root) || days[root]) continue;
      const list = [];
      const take = day => { if (weekday(day) !== 0 && weekday(day) !== 6 && !noSession[keyOf(root, day)]) list.push(day); };
      if (mode === 'range') {
        if (!isDay(from)) { days[root] = list; continue; }
        const last = isDay(to) && to < newest ? to : newest;
        for (let day = last, n = 0; day >= from && n < MAX_DAYS * 2; day = shiftDay(day, -1), n++) take(day);
      } else {
        const want = Math.min(MAX_DAYS, Math.max(1, Math.round(Number(lastDays)) || 1));
        for (let day = newest, n = 0; list.length < want && n < MAX_DAYS * 2; day = shiftDay(day, -1), n++) take(day);
      }
      days[root] = list;
    }
    for (const [root, list] of Object.entries(days)) {
      for (const day of list) if (!isDone(stored[keyOf(root, day)])) plan.push({ root, day });
    }
    plan.sort((a, b) => (a.day === b.day ? a.root.localeCompare(b.root) : b.day.localeCompare(a.day)));
    return { plan, days };
  }

  // Fronta historie. Položka: { id, root, day, state, tries, error }.
  // Stavy: pending | inflight | done | partial (uloženo, ale ticky nepokrývají
  // celý den) | failed | noSession.
  function createHistoryQueue({ now = () => Date.now(), timeoutMs = 480000, maxTries = 2, timeForDay = day => day + 'T12:00:00.000Z', state = null } = {}) {
    let items = [];
    let paused = false;
    let waiting = null; // { reason, until }
    let seq = 0;
    const noSession = {};

    const finished = it => it.state !== 'pending' && it.state !== 'inflight';
    const newId = () => 'h' + now().toString(36) + '-' + (++seq).toString(36);

    if (state && typeof state === 'object') {
      paused = state.paused === true;
      for (const k of Array.isArray(state.noSession) ? state.noSession : []) if (/^[A-Z0-9_.-]{1,20}\|\d{4}-\d{2}-\d{2}$/.test(k)) noSession[k] = true;
      for (const x of Array.isArray(state.items) ? state.items : []) {
        if (!x || !ROOT_RE.test(x.root) || !isDay(x.day)) continue;
        // Rozdaný den před vypnutím aplikace bez odpovědi = znovu na řadu.
        const st = ['done', 'partial', 'failed', 'noSession'].includes(x.state) ? x.state : 'pending';
        items.push({ id: newId(), root: x.root, day: x.day, state: st, tries: 0, takenAt: null, error: x.error ? String(x.error) : null });
      }
    }

    // Nový plán nahradí starý; den, na který se právě čeká, zůstane.
    function start(plan) {
      const inflight = items.filter(it => it.state === 'inflight');
      const busy = new Set(inflight.map(it => keyOf(it.root, it.day)));
      items = inflight.concat((plan || []).filter(p => !busy.has(keyOf(p.root, p.day)))
        .map(p => ({ id: newId(), root: p.root, day: p.day, state: 'pending', tries: 0, takenAt: null, error: null })));
      paused = false;
      waiting = null;
      return items.length;
    }

    function expire() {
      let changed = false;
      for (const it of items) {
        if (it.state !== 'inflight' || now() - it.takenAt < timeoutMs) continue;
        changed = true;
        if (it.tries >= maxTries) { it.state = 'failed'; it.error = 'timeout'; } else it.state = 'pending';
      }
      return changed;
    }

    // Další den pro konektor, vždy jen jeden naráz. Pozastaveno = nic.
    function take() {
      expire();
      if (waiting && waiting.until <= now()) waiting = null;
      if (paused || waiting || items.some(it => it.state === 'inflight')) return null;
      const it = items.find(x => x.state === 'pending');
      if (!it) return null;
      it.state = 'inflight';
      it.tries += 1;
      it.takenAt = now();
      return { id: it.id, type: 'history', root: it.root, instrumentFull: '', day: it.day, time: timeForDay(it.day), executionId: '' };
    }

    // Odpověď konektoru. `info` = dayInfo uloženého souboru (jen při ok).
    function done(id, result) {
      const it = items.find(x => x.id === id);
      // Odpověď po vypršení času se počítá – den se uložil.
      if (!it || (finished(it) && !(it.state === 'failed' && it.error === 'timeout'))) return null;
      const error = result?.ok ? null : String(result?.error || 'error');
      if (error && WAIT_ERRORS.has(error)) {
        it.state = 'pending';
        it.tries = Math.max(0, it.tries - 1);
        waiting = { reason: error, until: now() + WAIT_MS };
        return it;
      }
      it.error = error;
      if (error === 'no_session_that_day') { it.state = 'noSession'; noSession[keyOf(it.root, it.day)] = true; }
      else if (error) it.state = 'failed';
      else if (isDone(result.info)) it.state = 'done';
      else if (result.info?.measured > 0) it.state = 'partial';
      else { it.state = 'failed'; it.error = 'no_ticks'; }
      return it;
    }

    const has = id => items.some(x => x.id === id);
    function pause() { paused = true; }
    function resume() { paused = false; waiting = null; }

    function progress() {
      expire();
      const p = { total: items.length, pending: 0, inflight: 0, done: 0, partial: 0, failed: 0, noSession: 0, errors: {}, paused, waiting: waiting && waiting.until > now() ? waiting.reason : null, current: null };
      for (const it of items) {
        p[it.state] += 1;
        if (it.state === 'failed') p.errors[it.error] = (p.errors[it.error] || 0) + 1;
        if (it.state === 'inflight') p.current = { root: it.root, day: it.day };
      }
      return p;
    }

    // Stav po dnech pro přehled v Nastavení.
    const list = () => items.map(({ root, day, state: s, error }) => ({ root, day, state: s, error }));
    const toJSON = () => ({ v: STATE_VERSION, paused, noSession: Object.keys(noSession).sort(), items: list() });

    return { start, take, done, has, pause, resume, progress, list, toJSON, noSession: () => ({ ...noSession }) };
  }

  return { HISTORY_CONNECTOR_VERSION, planHistory, createHistoryQueue, isDone, keyOf };
}));
