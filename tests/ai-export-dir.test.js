'use strict';
// Vlastní složka AI exportu (Nastavení → Data a zálohy → Exporty, 4.8.110).
// Cesta je v data-location.json (`aiExportDir`), výchozí = <složka dat>/ai-export.
// Testy jedou přes skutečné funkce z main.js; zápis deníků, LTA a svíček jsou
// náhrady, které jen zapíšou soubor do aktuální složky exportu.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadMain } = require('./helpers/extract');

const NAMES = ['dataLocationConfigPath', 'readDataLocationConfig', 'writeDataLocationPatch', 'writeDataLocationConfig',
  'dataDirState', 'dataDirMissingError', 'configuredDataDir', 'resolveDataDir', 'installDir', 'isInsideInstallDir', 'INSTALL_DIR_ERROR',
  'customAiExportDir', 'defaultAiExportRoot', 'aiExportRoot', 'aiExportDirProblem', 'regenerateAllAiExports', 'setAiExportDir', 'aiExportInfo'];

function setup({ dataDir = true, failMirror = false, lta = true, bars = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fj-aiexp-'));
  const userData = path.join(root, 'userData');
  const install = path.join(root, 'program');
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(install, { recursive: true });
  const data = path.join(root, 'FuturesJournalPRO-Data');
  if (dataDir) {
    fs.mkdirSync(path.join(data, 'journal-data'), { recursive: true });
    fs.writeFileSync(path.join(userData, 'data-location.json'), JSON.stringify({ customDataDir: data }));
  }
  let api;
  const logs = [];
  api = loadMain(NAMES, {
    fs, path, process: { env: { FJ_TEST_INSTALL_DIR: install } },
    app: { getPath: () => userData, isPackaged: false },
    imagesRoot: () => path.join(data, 'journal-data', 'images'),
    dataRoot: () => path.join(data, 'journal-data'),
    aiManifest: list => ({ journals: list.map(j => ({ id: j.id })) }),
    readJournal: id => ({ trades: [{ id: id + '-t' }] }),
    writeAiExportMirror: (id) => {
      if (failMirror) throw new Error('disk plný');
      fs.writeFileSync(path.join(api.aiExportRoot(), id + '.json'), '{}');
    },
    marketOn: key => (key === 'ltaExport' ? lta : key === 'marketBars' ? bars : false),
    ltaStore: () => ({ exportArchive: () => { const d = path.join(api.aiExportRoot(), 'lta-levels'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, '2026-12-16.json'), '{}'); } }),
    marketBarsStore: () => ({ exportAll: () => { const d = path.join(api.aiExportRoot(), 'market', 'MES'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, '2026-12-16.json'), '{}'); } }),
    logError: (c, e) => logs.push(c + ': ' + (e?.message || e)), logInfo: (c, m) => logs.push(c + ': ' + m)
  });
  const cfg = () => JSON.parse(fs.readFileSync(path.join(userData, 'data-location.json'), 'utf8'));
  return { root, userData, data, install, logs, cfg, ...api };
}
const J = [{ id: 'journal_a' }, { id: 'journal_b' }];

test('bez nastavení: export je dál <složka dat>/ai-export', () => {
  const s = setup();
  assert.equal(s.aiExportRoot(), path.join(s.data, 'ai-export'));
  assert.deepEqual(JSON.parse(JSON.stringify(s.aiExportInfo())), { path: path.join(s.data, 'ai-export'), isDefault: true, available: true, defaultPath: path.join(s.data, 'ai-export') });
});

test('vlastní složka: manifest, deníky, LTA levely i svíčky jdou tam; stará zůstane', () => {
  const s = setup();
  s.regenerateAllAiExports(J);
  const own = path.join(s.root, 'Cowork', 'export');
  const r = s.setAiExportDir(own, J);
  assert.equal(r.ok, true);
  assert.equal(r.path, own);
  assert.equal(r.previousPath, path.join(s.data, 'ai-export'), 'hláška řekne, kde zůstala stará složka');
  for (const f of ['index.json', 'journal_a.json', 'journal_b.json', path.join('lta-levels', '2026-12-16.json'), path.join('market', 'MES', '2026-12-16.json')]) {
    assert.ok(fs.existsSync(path.join(own, f)), f);
  }
  assert.ok(fs.existsSync(path.join(s.data, 'ai-export', 'journal_a.json')), 'stará složka se nemaže');
  assert.equal(s.cfg().aiExportDir, own);
  assert.equal(s.cfg().customDataDir, s.data, 'ukazatel na data zůstal');
  assert.equal(s.aiExportInfo().isDefault, false);
});

test('LTA a svíčky jen se zapnutým exportem v Datech trhu', () => {
  const s = setup({ lta: false, bars: false });
  const own = path.join(s.root, 'jinam');
  s.setAiExportDir(own, J);
  assert.ok(fs.existsSync(path.join(own, 'journal_a.json')));
  assert.ok(!fs.existsSync(path.join(own, 'lta-levels')));
  assert.ok(!fs.existsSync(path.join(own, 'market')));
});

test('návrat na výchozí: klíč zmizí, export je znovu ve složce dat', () => {
  const s = setup();
  s.setAiExportDir(path.join(s.root, 'jinam'), J);
  const r = s.setAiExportDir(null, J);
  assert.equal(r.path, path.join(s.data, 'ai-export'));
  assert.equal('aiExportDir' in s.cfg(), false);
  assert.ok(fs.existsSync(path.join(s.data, 'ai-export', 'journal_b.json')));
});

test('výběr výchozí složky se neuloží jako vlastní (stěhuje se dál s daty)', () => {
  const s = setup();
  s.setAiExportDir(path.join(s.data, 'ai-export'), J);
  assert.equal('aiExportDir' in s.cfg(), false);
});

test('selhání generování: nastavení se vrátí na předchozí', () => {
  const s = setup({ failMirror: true });
  assert.throws(() => s.setAiExportDir(path.join(s.root, 'jinam'), J), /disk plný/);
  assert.equal('aiExportDir' in s.cfg(), false);
  assert.equal(s.aiExportRoot(), path.join(s.data, 'ai-export'));
});

test('zakázaná místa: program, složka dat, deníky, konektor, obrázky, pojistné zálohy', () => {
  const s = setup();
  assert.match(s.aiExportDirProblem(path.join(s.install, 'export')), /složky programu/);
  assert.match(s.aiExportDirProblem(s.data), /Složka dat/);
  assert.match(s.aiExportDirProblem(path.join(s.data, 'journal-data', 'x')), /patří datům/);
  assert.match(s.aiExportDirProblem(path.join(s.data, 'trade-capture')), /patří datům/);
  assert.match(s.aiExportDirProblem(path.join(s.data, 'journal-data', 'images')), /patří datům/);
  assert.match(s.aiExportDirProblem(path.join(s.userData, 'safety-backups', 'a')), /patří datům/);
  assert.equal(s.aiExportDirProblem(path.join(s.data, 'ai-export')), null);
  assert.equal(s.aiExportDirProblem(path.join(s.root, 'Cowork')), null);
});

test('změna složky dat zachová vlastní složku exportu (a naopak)', () => {
  const s = setup();
  const own = path.join(s.root, 'jinam');
  s.setAiExportDir(own, J);
  s.writeDataLocationConfig(path.join(s.root, 'nova-data'));
  assert.equal(s.cfg().aiExportDir, own);
  s.writeDataLocationConfig(null);
  assert.deepEqual(s.cfg(), { aiExportDir: own }, 'návrat dat na výchozí nesmaže složku exportu');
  s.writeDataLocationPatch({ aiExportDir: null });
  assert.equal(fs.existsSync(path.join(s.userData, 'data-location.json')), false, 'prázdné nastavení = žádný soubor');
});

test('vlastní složka nezávisí na dostupnosti složky dat; odpojený disk = nedostupná', () => {
  const s = setup();
  const own = path.join(s.root, 'jinam');
  s.setAiExportDir(own, J);
  fs.rmSync(s.data, { recursive: true, force: true });
  assert.equal(s.aiExportRoot(), own);
  s.writeDataLocationPatch({ aiExportDir: path.join(s.root, 'neni', 'disk', 'export') });
  assert.equal(s.aiExportInfo().available, false);
});

test('bez seznamu deníků (čerstvá instalace): deníky se vezmou ze souborů v journal-data', () => {
  const s = setup();
  fs.writeFileSync(path.join(s.data, 'journal-data', 'default.json'), '{"trades":[]}');
  const own = path.join(s.root, 'jinam');
  const r = s.setAiExportDir(own, []);
  assert.equal(r.count, 1);
  assert.ok(fs.existsSync(path.join(own, 'default.json')));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(own, 'index.json'), 'utf8')).journals, [{ id: 'default' }]);
});
