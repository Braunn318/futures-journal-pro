// Pohyb ceny po výstupu načtený z trhu (4.8.110, Data trhu → postExit).
//
// Konektor NT8 (v11) N minut po uzavření pozice pošle z ticků extrémy ceny
// v okně (výstup, výstup + N]: high / low a čas, kdy na ně cena poprvé došla
// (zpráva market_postexit). Odtud „ticky po výstupu – ve směru zisku / proti“
// a „protipohyb přišel dřív?“. Když ticky okno nepokryjí, záloha z minutových
// svíček dne (J2) – pořadí ve stejné svíčce je jen ODHAD a tak se i označí.
//
// Ruční hodnota má vždy přednost: pole, která už vyplnil uživatel (nebo
// postExitSource 'manual'), se nikdy nepřepíšou. Čistá logika bez I/O.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FJPostExit = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const FIELDS = ['postExitFavorableTicks', 'postExitAdverseTicks', 'postExitAdverseFirst', 'observedMinutes'];
  const SOURCE_RANK = { 'bars-estimate': 1, 'nt8-ticks': 2 };
  const MINUTE = 60000;

  const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
  const ms = v => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : null; };
  const ticks = (diff, tick) => Math.max(0, Math.round((diff / tick) * 100) / 100);

  // Pořadí extrémů: „protipohyb přišel dřív?“. Strana bez pohybu nepřišla
  // vůbec, takže dřív je ta druhá; bez pohybu na obou stranách nic.
  function adverseFirstOf(fav, adv, favAt, advAt) {
    if (fav > 0 && adv > 0) return advAt != null && favAt != null && advAt !== favAt ? advAt < favAt : null;
    if (adv > 0) return true;
    if (fav > 0) return false;
    return null;
  }

  function sideOf(trade) {
    const s = String(trade?.side || '');
    return s === 'long' || s === 'short' ? s : null;
  }

  // Extrémy z ticků (data = uložená zpráva market_postexit).
  function fromTicks(trade, data, tickSize) {
    const side = sideOf(trade);
    const exit = num(trade?.exitPrice);
    const tick = num(tickSize);
    const hi = num(data?.high), lo = num(data?.low);
    if (!side || !(exit > 0) || !(tick > 0) || !(hi > 0) || !(lo > 0) || hi < lo) return null;
    const hiAt = ms(data.highTime), loAt = ms(data.lowTime);
    const up = ticks(hi - exit, tick), down = ticks(exit - lo, tick);
    const fav = side === 'long' ? up : down;
    const adv = side === 'long' ? down : up;
    const favAt = side === 'long' ? hiAt : loAt;
    const advAt = side === 'long' ? loAt : hiAt;
    const minutes = num(data.minutes);
    return {
      postExitFavorableTicks: fav,
      postExitAdverseTicks: adv,
      postExitAdverseFirst: adverseFirstOf(fav, adv, favAt, advAt),
      observedMinutes: minutes > 0 ? minutes : null,
      source: 'nt8-ticks'
    };
  }

  // Záloha z minutových svíček dne (bar.t = konec svíčky). Bere svíčky, které
  // okno (výstup, výstup + N] zasahují – svíčka výstupu celá (může obsahovat
  // i ceny těsně před výstupem; proto je výsledek vždy odhad).
  function fromBars(trade, dayFile, exitIso, minutes, tickSize) {
    const side = sideOf(trade);
    const exit = num(trade?.exitPrice);
    const tick = num(tickSize);
    const from = ms(exitIso);
    const n = num(minutes);
    const bars = Array.isArray(dayFile?.bars) ? dayFile.bars : [];
    if (!side || !(exit > 0) || !(tick > 0) || from == null || !(n > 0) || !bars.length) return null;
    const to = from + n * MINUTE;
    const win = bars.filter(b => { const end = ms(b.t); return end != null && end > from && end - MINUTE < to; });
    if (!win.length) return null;
    // Okno musí být svíčkami pokryté až do konce (jinak by čísla byla neúplná).
    if (ms(win[win.length - 1].t) < to) return null;
    let hiIdx = 0, loIdx = 0;
    win.forEach((b, i) => { if (b.h > win[hiIdx].h) hiIdx = i; if (b.l < win[loIdx].l) loIdx = i; });
    const hi = win[hiIdx].h, lo = win[loIdx].l;
    const up = ticks(hi - exit, tick), down = ticks(exit - lo, tick);
    const fav = side === 'long' ? up : down;
    const adv = side === 'long' ? down : up;
    let favAt = side === 'long' ? hiIdx : loIdx;
    let advAt = side === 'long' ? loIdx : hiIdx;
    if (favAt === advAt && fav > 0 && adv > 0) {
      // Obě extrémní ceny v jedné svíčce: odhad podle open → close
      // (býčí svíčka = nejdřív low, pak high; medvědí obráceně).
      const b = win[favAt];
      if (b.c === b.o) { favAt = null; advAt = null; }
      else {
        const lowFirst = b.c > b.o;
        const advIsLow = side === 'long';
        advAt = advIsLow === lowFirst ? 0 : 1;
        favAt = 1 - advAt;
      }
    }
    return {
      postExitFavorableTicks: fav,
      postExitAdverseTicks: adv,
      postExitAdverseFirst: adverseFirstOf(fav, adv, favAt, advAt),
      observedMinutes: n,
      source: 'bars-estimate'
    };
  }

  const filled = v => v !== undefined && v !== null && v !== '';

  // Vyplní pole z `result`. Nepřepíše ruční hodnoty ani lepší zdroj.
  // Vrací { trade, changed }.
  function applyPostExit(trade, result) {
    if (!trade || !result || !SOURCE_RANK[result.source]) return { trade, changed: false };
    const current = trade.postExitSource;
    if (current === 'manual') return { trade, changed: false };
    if (!current && FIELDS.slice(0, 2).some(k => filled(trade[k]))) return { trade, changed: false }; // vyplněno ručně před funkcí
    if (current && (SOURCE_RANK[current] || 0) > SOURCE_RANK[result.source]) return { trade, changed: false };
    const next = { ...trade, postExitSource: result.source };
    for (const key of FIELDS) {
      const v = result[key];
      if (v === null || v === undefined) delete next[key];
      else next[key] = v;
    }
    const changed = FIELDS.concat('postExitSource').some(k => next[k] !== trade[k]);
    return { trade: changed ? next : trade, changed };
  }

  // Ruční uložení: když uživatel změnil kterékoli načtené pole, zdroj je ruční.
  function sourceAfterEdit(saved, edited) {
    const src = saved?.postExitSource;
    if (!src || src === 'manual') return src;
    // Formulář ukládá „přišel dřív?“ vždy jako ano / ne – neznámé (null) = ne.
    const norm = (k, v) => k === 'postExitAdverseFirst' ? v === true : (filled(v) && Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : '');
    return FIELDS.every(k => norm(k, saved[k]) === norm(k, edited[k])) ? src : 'manual';
  }

  // Poslední výstupní exekuce obchodu (u sloučeného obchodu poslední noha).
  function lastExitExecutionId(trade) {
    const legs = Array.isArray(trade?.legs) ? trade.legs.filter(l => l && l.exitExecutionId) : [];
    if (legs.length) {
      const key = l => String(l.date || trade.date || '') + String(l.exitTime || '');
      return String([...legs].sort((a, b) => key(a).localeCompare(key(b))).at(-1).exitExecutionId).replace(/#\d+$/, '');
    }
    return trade?.exitExecutionId ? String(trade.exitExecutionId).replace(/#\d+$/, '') : '';
  }

  // Místní datum + čas HH:MM → ISO (jak je zapisuje import: toTimeString).
  function localIso(date, hhmm) {
    const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
    const t = /^(\d{1,2}):(\d{2})/.exec(String(hhmm || ''));
    if (!d || !t) return null;
    return new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(t[1]), Number(t[2])).toISOString();
  }

  // Zpětné doplnění: obchody bez načteného pohybu nebo jen s odhadem ze svíček
  // (ticky ho nahradí), nikdy s ručními hodnotami. `exitTimes` { exekuce: ISO }
  // = přesný čas výstupu; obchod sám zná jen HH:MM, okno by pak zabralo i pohyb
  // před výstupem.
  function planPostExitBackfill({ trades = [], stored = {}, now = Date.now(), minutes = 30, exitTimes = {} } = {}) {
    const out = [];
    for (const t of trades) {
      if (!t || t.kind === 'SWING' || t.recordType === 'SETUP_ONLY') continue;
      if (t.fillStatus && t.fillStatus !== 'FILLED') continue;
      const estimate = t.postExitSource === 'bars-estimate';
      if (!estimate && (t.postExitSource || filled(t.postExitFavorableTicks) || filled(t.postExitAdverseTicks))) continue;
      if (!(num(t.exitPrice) > 0) || !sideOf(t)) continue;
      const executionId = lastExitExecutionId(t) || 'pe-' + t.id;
      const exact = ms(exitTimes[executionId]);
      const time = exact != null ? new Date(exact).toISOString() : localIso(t.date, t.exitTime);
      if (!time || ms(time) + minutes * MINUTE > now) continue;
      if (stored[executionId]) continue;
      out.push({ executionId, root: t.instrument, day: t.date, time, minutes });
    }
    return out;
  }

  return { FIELDS, fromTicks, fromBars, applyPostExit, sourceAfterEdit, lastExitExecutionId, localIso, planPostExitBackfill, adverseFirstOf };
}));
