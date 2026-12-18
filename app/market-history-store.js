'use strict';
// Historie trhu – uložený stav fronty <userData>/market-history/state.json
// (jen main proces). Stažené dny samotné jsou v <userData>/market
// (market-bars-store.js); tady je jen co se má ještě stáhnout, výsledek po
// dnech a dny bez seance. Smazání souboru nic neztratí – plán se spočte znovu.

const path = require('path');

function createHistoryStateStore({ userDataDir, fs = require('fs') }) {
  const file = path.join(userDataDir, 'market-history', 'state.json');

  function read() {
    try { const data = JSON.parse(fs.readFileSync(file, 'utf8')); return data && typeof data === 'object' ? data : null; } catch { return null; }
  }

  function write(state) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(state), 'utf8');
    fs.renameSync(file + '.tmp', file);
  }

  return { read, write, file };
}

module.exports = { createHistoryStateStore };
