'use strict';
// Předvyplnění hladiny vstupu / OF potvrzení podle setupu (4.8.110).
// settings.taxonomy.SETUP.prefill = { setupKey: { ENTRY_LEVEL: [..], OF_CONFIRM: [..] } }

const test = require('node:test');
const assert = require('node:assert/strict');
const FJTaxonomy = require('../app/taxonomy.js');
const { readRepoFile } = require('./helpers/extract');

const plain = v => JSON.parse(JSON.stringify(v));
const SETUP = Object.keys(FJTaxonomy.SETUP)[0];
const LEVEL = Object.keys(FJTaxonomy.ENTRY_LEVEL)[0];
const OF = Object.keys(FJTaxonomy.OF_CONFIRM)[0];

test('sanitizeConfig: platné klíče zůstanou, neplatné a prázdné zmizí', () => {
  const clean = FJTaxonomy.sanitizeConfig({ SETUP: { prefill: {
    [SETUP]: { ENTRY_LEVEL: [LEVEL, LEVEL, 'NEEXISTUJE'], OF_CONFIRM: [], TREND: ['UP'] },
    NEEXISTUJE: { ENTRY_LEVEL: [LEVEL] },
    [Object.keys(FJTaxonomy.SETUP)[1]]: { ENTRY_LEVEL: ['NIC'] }
  } } });
  assert.deepEqual(plain(clean), { SETUP: { prefill: { [SETUP]: { ENTRY_LEVEL: [LEVEL] } } } });
});

test('vlastní setup i vlastní hladina projdou sanitizací; jde s exportem a importem', () => {
  const raw = {
    SETUP: { custom: { MY_SETUP: 'M2 + OF' }, prefill: { MY_SETUP: { ENTRY_LEVEL: ['MY_VPOC'], OF_CONFIRM: [OF] } } },
    ENTRY_LEVEL: { custom: { MY_VPOC: 'VPOC 1M svíce' } }
  };
  const payload = FJTaxonomy.exportPayload(raw, {});
  const back = FJTaxonomy.configFromImport(JSON.parse(JSON.stringify(payload)));
  const cfg = back.taxonomy || back.config || back;
  assert.deepEqual(plain(FJTaxonomy.setupPrefill('MY_SETUP', cfg)), { ENTRY_LEVEL: ['MY_VPOC'], OF_CONFIRM: [OF] });
});

test('setupPrefill: smazaná volba se nepředvyplní, bez nastavení = {}', () => {
  const cfg = { SETUP: { prefill: { [SETUP]: { ENTRY_LEVEL: [LEVEL], OF_CONFIRM: [OF] } } }, OF_CONFIRM: { removed: [OF] } };
  assert.deepEqual(plain(FJTaxonomy.setupPrefill(SETUP, cfg)), { ENTRY_LEVEL: [LEVEL] });
  assert.deepEqual(plain(FJTaxonomy.setupPrefill(SETUP, {})), {});
  assert.deepEqual(plain(FJTaxonomy.setupPrefill('', cfg)), {});
  assert.deepEqual(FJTaxonomy.PREFILL_GROUPS, ['ENTRY_LEVEL', 'OF_CONFIRM']);
});

test('formulář: předvyplňuje jen prázdné pole, sekundární setup ne', () => {
  const html = readRepoFile('app/index.html');
  const fn = html.slice(html.indexOf('function applySetupPrefill('), html.indexOf('function wireTaxonomyEditor('));
  assert.match(fn, /if\(readChipGrid\(id,g\)\.length\)continue;/, 'vyplněné pole se nemění');
  assert.match(fn, /taxFieldOff\(id\)/, 'vypnutý číselník se přeskočí');
  assert.match(fn, /id==='setupCode'\)applySetupPrefill/);
  assert.match(fn, /id==='sfSetup'\)applySetupPrefill/);
  assert.doesNotMatch(fn, /setupCode2/);
});
