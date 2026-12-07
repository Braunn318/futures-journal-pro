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

  // Proč dopočet cíle nevyšel – konkrétně (chybějící pole nebo čísla).
  function derivedResultWhy(s, env, fmt) {
    const planned = num(s && s.plannedEntryPrice);
    const dir = dirOf(s && s.side);
    const mfe = num(s && s.maxFavorableTicks);
    const tick = num(env && env.tickSize);
    const target = targetPriceOf(s);
    const miss = [];
    if (mfe == null) miss.push('Max. pohyb ve směru');
    if (target == null) miss.push('Cena cílové hladiny 1');
    if (planned == null) miss.push('Plánovaná cena vstupu');
    if (miss.length) return 'výsledek nejde dopočítat – chybí ' + miss.join(', ') + (miss.length > 1 ? '. Doplň je' : '. Doplň ho') + ', nebo vyber výsledek ručně.';
    if (tick == null || tick <= 0) return 'výsledek nejde dopočítat – neznámá velikost ticku instrumentu. Vyber výsledek ručně.';
    if (!dir) return 'výsledek nejde dopočítat – chybí Směr.';
    if ((target - planned) * dir <= 0)
      return 'výsledek nejde dopočítat – cíl 1 (' + target + ') je u ' + (dir > 0 ? 'longu' : 'shortu') + ' na špatné straně plánovaného vstupu ' + planned + '. Zkontroluj ceny, nebo vyber výsledek ručně.';
    const reached = price(planned + dir * Math.abs(mfe) * tick);
    return 'max. pohyb ' + fmt(Math.abs(mfe)) + ' od plánovaného vstupu ' + planned + ' došel na ' + reached + ' – cíl 1 (' + target + ') nedosažen. Vyber výsledek ručně.';
  }

  // Rozpis pro UI i pro hypoTrade: co je dopočet, co ruční, a co přesně chybí.
  // problems = setup se nezapočte; warnings = spočítá se, ale ceny nesedí se směrem.
  function hypoDetail(s, env = {}) {
    const fmt = typeof env.fmtDist === 'function' ? env.fmtDist : (t => t + ' t');
    const out = {
      entry: null, entryDerived: null, entryManual: false,
      result: '', resultDerived: '', resultManual: false,
      exit: null, contracts: contractsOf(s),
      commission: null, commissionDerived: null, commissionManual: false,
      points: null, pnl: null, r: null, missing: '', problems: [], warnings: []
    };
    const problem = (code, text) => out.problems.push({ code, text });
    const finish = () => { out.missing = out.problems.map(p => p.text).join('; '); return out; };
    if (!s) { problem('setup', 'chybí setup'); return finish(); }
    const dir = dirOf(s.side);
    const inst = s.instrument ? ' pro ' + s.instrument : '';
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

    if (!dir) problem('side', 'chybí Směr');
    if (out.entry == null) {
      if (num(s.plannedEntryPrice) == null) problem('entry', 'chybí Plánovaná cena vstupu');
      else problem('tick', 'neznámá velikost ticku' + inst + ' (Nastavení → Instrumenty a účty → Šablony) – vyplň Hypotetický vstup ručně');
    }
    if (!out.result) problem('result', derivedResultWhy(s, env, fmt));
    else {
      if (out.result === 'target') out.exit = targetPriceOf(s);
      else if (out.result === 'stoploss') out.exit = num(s.slPrice);
      else if (out.result === 'breakeven') out.exit = out.entry;
      else out.exit = num(s.hypoExitPrice);
      if (out.exit == null)
        problem('exit', out.result === 'target' ? 'chybí Cena cílové hladiny 1' : out.result === 'stoploss' ? 'chybí Cena Stop Lossu' : 'chybí Cena výstupu');
    }
    const pv = num(env.pointValue);
    if (pv == null || pv <= 0) problem('pointValue', 'neznámá hodnota bodu' + inst + ' (Nastavení → Instrumenty a účty → Šablony)');

    // Kontrola cen vůči směru – jen upozornění, výpočet nezastaví.
    if (dir && out.entry != null) {
      const side = dir > 0 ? 'long' : 'short';
      const sl = num(s.slPrice), tg = targetPriceOf(s);
      if (sl != null && (out.entry - sl) * dir <= 0)
        out.warnings.push(side + ': SL ' + sl + ' má být ' + (dir > 0 ? 'pod' : 'nad') + ' vstupem ' + out.entry);
      if (tg != null && (tg - out.entry) * dir <= 0)
        out.warnings.push(side + ': cíl 1 ' + tg + ' má být ' + (dir > 0 ? 'nad' : 'pod') + ' vstupem ' + out.entry + (out.result === 'target' ? ' – výsledek „cíl“ tak vyjde jako ztráta' : ''));
      const planned = num(s.plannedEntryPrice);
      if (out.entryManual && planned != null && sl != null && (planned - sl) * dir <= 0)
        out.warnings.push(side + ': Plánovaná cena vstupu ' + planned + ' je na špatné straně SL ' + sl + ' (překlep?)');
    }
    if (out.problems.length) return finish();
    out.points = round((out.exit - out.entry) * dir, 6);
    out.pnl = round(out.points * pv * out.contracts - out.commission, 2);
    const sl = num(s.slPrice);
    const risk = sl != null ? Math.abs(out.entry - sl) : 0;
    out.r = risk > 0 ? round(out.points / risk, 2) : null;
    return finish();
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

  return { RESULTS, contractsOf, derivedEntry, derivedResult, derivedResultWhy, hypoDetail, hypoTrade };
}));
