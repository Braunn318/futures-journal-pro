'use strict';
// Zdvojené výstupy swing obchodu (4.8.108): uložení formuláře dávalo dvěma nohám zavřeným naráz
// za stejnou cenu stejné id dealu → synchronizace pak druhou nohu přidala znovu („Objem výstupů
// > objem“). restoreLegIds páruje 1 : 1, repairDuplicateLegs odebere vzniklou kopii.
const test = require('node:test');
const assert = require('node:assert/strict');
const FJSwing = require('../app/swing.js');
const { readRepoFile } = require('./helpers/extract');

const leg = (pid, units, volume, pnl, commission, ms) => ({
  closedAt: '2026-11-24T17:16', price: 0.83467, volume, reason: null, pnl, swap: 0, commission,
  externalId: `mcp:${pid}:2026-11-24T16:16:55.${ms}Z:${units}`, source: 'CTRADER'
});
const A = leg(16663068, 9000, 0.09, -62.76, -0.9, 807);
const B = leg(16663069, 10000, 0.1, -69.85, -0.99, 818);
const BROKEN = { ...B, externalId: A.externalId }; // kopie nohy B s id nohy A
const trade = exits => ({ id: 't1', kind: 'SWING', symbol: 'USDCHF', direction: 'long', volume: 0.19, exits });

test('repairDuplicateLegs: tvar USDCHF z deníku → kopie pryč, objem sedí', () => {
  const t = trade([A, BROKEN, B]);
  assert.equal(FJSwing.exitsVolumeError(t), true);
  const r = FJSwing.repairDuplicateLegs(t);
  assert.equal(r.removed, 1);
  assert.deepEqual(r.trade.exits, [A, B]);
  assert.equal(FJSwing.exitsVolumeError(r.trade), false);
  assert.equal(FJSwing.repairDuplicateLegs(r.trade).removed, 0, 'idempotentní');
});

test('repairDuplicateLegs: bez dvojčete s jiným id se nic nemaže', () => {
  for (const exits of [[A, B], [A, BROKEN], [A, { ...A, externalId: 'mcp:x' }], []]) {
    const t = trade(exits);
    const r = FJSwing.repairDuplicateLegs(t);
    assert.equal(r.removed, 0);
    assert.equal(r.trade, t);
  }
});

test('restoreLegIds: dvě nohy se stejným časem a cenou si drží svá různá id', () => {
  const strip = ({ externalId, source, ...e }) => e;
  // řádky formuláře s id (nový formulář)
  const withIds = FJSwing.restoreLegIds([A, B].map(e => ({ ...e })), [A, B]);
  assert.deepEqual(withIds.map(e => e.externalId), [A.externalId, B.externalId]);
  // řádky bez id (starý formulář) → párování podle času, ceny a objemu, každá noha jednou
  const sameVolume = { ...B, volume: 0.09 };
  const noIds = FJSwing.restoreLegIds([A, sameVolume].map(strip), [A, sameVolume]);
  assert.deepEqual(noIds.map(e => e.externalId), [A.externalId, sameVolume.externalId]);
  // ručně přidaný řádek id nedostane
  const added = FJSwing.restoreLegIds([strip(A), strip(A)], [A]);
  assert.equal(added[0].externalId, A.externalId);
  assert.equal(added[1].externalId, undefined);
});

test('repairDuplicateLegs: ruční důvod výstupu z kopie přejde na dvojče, vlastní důvod dvojčete zůstane', () => {
  const r = FJSwing.repairDuplicateLegs(trade([A, { ...BROKEN, reason: 'TP' }, B]));
  assert.equal(r.removed, 1);
  assert.equal(r.trade.exits.length, 2);
  assert.equal(r.trade.exits[1].externalId, B.externalId);
  assert.equal(r.trade.exits[1].reason, 'TP');
  const own = FJSwing.repairDuplicateLegs(trade([A, { ...BROKEN, reason: 'TP' }, { ...B, reason: 'SL' }]));
  assert.equal(own.trade.exits[1].reason, 'SL');
  assert.equal(B.reason, null, 'vstupní noha se nemění');
});

test('restoreLegIds: ručně přidaný řádek se stejným obsahem PŘED importovaným nesebere id', () => {
  const strip = ({ externalId, source, ...e }) => e;
  const out = FJSwing.restoreLegIds([strip(A), { ...A }], [A]);
  assert.equal(out[0].externalId, undefined);
  assert.equal(out[1].externalId, A.externalId);
  assert.equal(out[1].source, 'CTRADER');
});

test('formulář: řádek výstupu nese id nohy a uložení páruje přes restoreLegIds', () => {
  const ui = readRepoFile('app/swing-ui.js');
  assert.match(ui, /data-external-id="\$\{esc\(e\.externalId\)\}"/);
  assert.match(ui, /FJSwing\.restoreLegIds\(out\.exits,existing\?\.exits\|\|\[\]\)/);
  assert.doesNotMatch(ui, /prevExits\.find\(x=>x\.externalId&&x\.closedAt===e\.closedAt/);
});
