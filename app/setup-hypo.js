'use strict';
// Hypotetický výsledek setupu bez vstupu (recordType 'SETUP_ONLY', 4.8.109).
//
// Setup, který se nenaplnil (nebo byl vědomě vynechán), se s přepínačem
// „včetně no fill obchodů“ / „včetně vědomě vynechaných“ započítá do statistik
// výkonu jako hypotetický obchod – BEZ převodu na celý obchod. Nic se
// nesimuluje ze svíček (rozhodnutí uživatele 2026-12-07): výsledek se vyvodí
// jen z cen, které uživatel zadal, a ruční volba má vždy přednost.
//
//  - Vstup = „jako by se naplnila, ale tam, kam cena skutečně došla“:
//    plánovaný vstup posunutý o „Minuto o“ ticků směrem k trhu
//    (long: plán + x·tick, short: plán − x·tick). Ruční `hypoEntryPrice` přepíše.
//  - Výsledek: ruční `hypoResult` (target | stoploss | breakeven | exit).
//    Bez ruční volby jen jeden dopočet: když „Max. pohyb ve směru“ (od
//    plánovaného vstupu) dosáhl ceny cíle 1 → cíl. Stop loss se sám nevyvozuje
//    (z polí setupu nejde poznat, co bylo dřív) – jinak výsledek neurčen.
//  - Kontrakty `contracts` (výchozí 1), komise = výchozí komise šablony ×
//    kontrakty, ruční `commission` přepíše.
//
// Všechno se počítá při čtení, nic se neukládá. Výstup má tvar obchodu
// (`sourceKind: 'SETUP_HYPO'`, nikdy `recordType`), aby ho stávající
// agregace (signed, computeOverallStats, …) braly beze změny.

(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.FJSetupHypo = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {

  const RESULTS = ['target', 'stoploss', 'breakeven', 'exit'];

  const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const round = (v, d) => { const f = Math.pow(10, d); return Math.round(v * f) / f; };
  const price = v => round(v, 8);
  const dirOf = side => (side === 'long' ? 1 : side === 'short' ? -1 : 0);

  function contractsOf(s) {
    const c = num(s && s.contracts);
    return c != null && c > 0 ? c : 1;
  }

  function targetPriceOf(s) {
    return num(s && s.targetLevel1 && s.targetLevel1.price);
  }

  // Dopočtený vstup (bez ručního přepisu) – null, když chybí plán nebo směr.
  function derivedEntry(s, env) {
    const planned = num(s && s.plannedEntryPrice);
    const dir = dirOf(s && s.side);
    if (planned == null || !dir) return null;
    const missed = num(s.missedByTicks);
    if (missed == null || missed === 0) return planned;
    const tick = num(env && env.tickSize);
    if (tick == null || tick <= 0) return null;
    return price(planned + dir * Math.abs(missed) * tick);
  }

  // Dopočtený výsledek (bez ruční volby): jen cíl z max. pohybu ve směru.
  function derivedResult(s, env) {
    const planned = num(s && s.plannedEntryPrice);
    const dir = dirOf(s && s.side);
    const mfe = num(s && s.maxFavorableTicks);
    const tick = num(env && env.tickSize);
    const target = targetPriceOf(s);
    if (planned == null || !dir || mfe == null || tick == null || tick <= 0 || target == null) return '';
    if ((target - planned) * dir <= 0) return '';
    const reached = planned + dir * Math.abs(mfe) * tick;
    return (reached - target) * dir >= -1e-9 ? 'target' : '';
  }

  // Rozpis pro UI i pro hypoTrade: co je dopočet, co ruční, a proč nejde spočítat.
  function hypoDetail(s, env = {}) {
    const out = {
      entry: null, entryDerived: null, entryManual: false,
      result: '', resultDerived: '', resultManual: false,
      exit: null, contracts: contractsOf(s),
      commission: null, commissionDerived: null, commissionManual: false,
      points: null, pnl: null, r: null, missing: ''
    };
    if (!s) { out.missing = 'chybí setup'; return out; }
    const dir = dirOf(s.side);
    out.entryDerived = derivedEntry(s, env);
    const manualEntry = num(s.hypoEntryPrice);
    out.entryManual = manualEntry != null;
    out.entry = out.entryManual ? manualEntry : out.entryDerived;
    out.resultDerived = derivedResult(s, env);
    const manualResult = RESULTS.includes(s.hypoResult) ? s.hypoResult : '';
    out.resultManual = !!manualResult;
    out.result = manualResult || out.resultDerived;
    const per = num(env.commissionPerContract);
    out.commissionDerived = per != null ? round(Math.abs(per) * out.contracts, 2) : null;
    const manualComm = num(s.commission);
    out.commissionManual = manualComm != null;
    out.commission = out.commissionManual ? Math.abs(manualComm) : (out.commissionDerived != null ? out.commissionDerived : 0);

    if (!dir) { out.missing = 'chybí směr'; return out; }
    if (out.entry == null) {
      out.missing = num(s.plannedEntryPrice) == null ? 'chybí plánovaná cena vstupu' : 'neznámá velikost ticku instrumentu';
      return out;
    }
    if (!out.result) { out.missing = 'výsledek neurčen – vyber ho ručně'; return out; }
    if (out.result === 'target') out.exit = targetPriceOf(s);
    else if (out.result === 'stoploss') out.exit = num(s.slPrice);
    else if (out.result === 'breakeven') out.exit = out.entry;
    else out.exit = num(s.hypoExitPrice);
    if (out.exit == null) {
      out.missing = out.result === 'target' ? 'chybí cena cíle 1' : out.result === 'stoploss' ? 'chybí cena stop lossu' : 'chybí cena výstupu';
      return out;
    }
    const pv = num(env.pointValue);
    if (pv == null || pv <= 0) { out.missing = 'neznámá hodnota bodu instrumentu'; return out; }
    out.points = round((out.exit - out.entry) * dir, 6);
    out.pnl = round(out.points * pv * out.contracts - out.commission, 2);
    const sl = num(s.slPrice);
    const risk = sl != null ? Math.abs(out.entry - sl) : 0;
    out.r = risk > 0 ? round(out.points / risk, 2) : null;
    return out;
  }

  // Záznam ve tvaru obchodu, nebo null (nejde spočítat → nezapočte se).
  function hypoTrade(s, env = {}) {
    if (!s || s.recordType !== 'SETUP_ONLY' || s.kind === 'SWING') return null;
    const d = hypoDetail(s, env);
    if (d.missing || d.points == null) return null;
    const result = d.points > 0 ? 'target' : d.points < 0 ? 'stoploss' : 'breakeven';
    const out = {
      id: s.id, date: s.date || '', entryTime: s.entryTime || '', exitTime: '',
      instrument: s.instrument || '', side: s.side,
      setupCode: s.setupCode || '', fillStatus: s.fillStatus || 'NO_FILL',
      entryPrice: d.entry, exitPrice: d.exit, slPrice: num(s.slPrice),
      result, contracts: d.contracts, commission: d.commission,
      points: Math.abs(d.points), pointsTotal: round(Math.abs(d.points) * d.contracts, 6),
      pnl: Math.abs(d.pnl), pnlRaw: d.pnl,
      sourceKind: 'SETUP_HYPO', hypoResultSource: d.resultManual ? 'manual' : 'derived'
    };
    if (d.r != null) out.rMultiple = Math.abs(d.r);
    for (const k of ['journalId', 'journalName', 'skippedReason', 'entryLevels', 'ofConfirm', 'targetLevel1', 'wouldSkipLive'])
      if (s[k] !== undefined) out[k] = s[k];
    return out;
  }

  return { RESULTS, contractsOf, derivedEntry, derivedResult, hypoDetail, hypoTrade };
}));
