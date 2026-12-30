'use strict';
// Obnovení zapomenutého hesla souborem reset-hesla.txt a vypnutí hesla
// (4.8.111-test.2). Obnovení smí smazat JEN klíče hesla – v localStorage je
// i seznam deníků a všechna nastavení zobrazení.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const vm = require('vm');
const { webcrypto } = require('crypto');
const { readRepoFile, loadFromSource } = require('./helpers/extract');

const LOGIN_SRC = readRepoFile('app/login.js');
const PASSWORD_KEY = 'FuturesJournal_passwordHash';
const DISABLED_KEY = 'FuturesJournal_passwordDisabled';

function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); }
  };
}

function element(id) {
  const classes = new Set(id === 'loginForgotHelp' ? ['hidden'] : []);
  return {
    id, value: '', textContent: '', disabled: false, dataset: {}, style: {},
    classList: { add: c => classes.add(c), remove: c => classes.delete(c), toggle: c => (classes.has(c) ? classes.delete(c) : classes.add(c)), contains: c => classes.has(c) },
    removeAttribute() {}, addEventListener() {}, focus() {}, click() {}
  };
}

async function boot({ storage = {}, resetRequested = false, ackFails = false } = {}) {
  const ids = ['loginOverlay', 'loginPassword', 'loginPassword2', 'loginHint', 'loginButton', 'loginError', 'loginForgotLink', 'loginForgotHelp', 'loginForgotPath', 'loginForgotOpen', 'loginForgotStatus', 'loginForgotCopy'];
  const els = Object.fromEntries(ids.map(id => [id, element(id)]));
  const localStorage = makeStorage(storage);
  const calls = [];
  const events = [];
  const desktopAPI = {
    authResetRequested: async () => { calls.push(['requested', localStorage.getItem(PASSWORD_KEY)]); const n = calls.filter(c => c[0] === 'requested').length; return { requested: typeof resetRequested === 'function' ? resetRequested(n) : resetRequested }; },
    authAckReset: async () => { calls.push(['ack', localStorage.getItem(PASSWORD_KEY)]); if (ackFails) throw new Error('locked'); return { ok: true }; },
    authResetFolder: async () => ({ path: 'C:\\data', file: 'reset-hesla.txt' }),
    authOpenResetFolder: async () => ({ ok: true })
  };
  const timers = [];
  const listeners = {};
  const window = { dispatchEvent: e => events.push(e.type), addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f); } };
  const ctx = vm.createContext({
    window, localStorage, sessionStorage: makeStorage(), desktopAPI,
    document: { readyState: 'complete', getElementById: id => els[id] || null, addEventListener() {} },
    crypto: webcrypto, TextEncoder, CustomEvent: class { constructor(type) { this.type = type; } },
    requestAnimationFrame: () => {},
    setInterval: (f) => { timers.push(f); return timers.length; },
    clearInterval: (id) => { timers[id - 1] = null; }
  });
  ctx.globalThis = ctx;
  vm.runInContext(LOGIN_SRC, ctx, { filename: 'login.js' });
  await new Promise(r => setTimeout(r, 20));
  const tick = async () => { for (const f of timers) if (f) f(); await new Promise(r => setTimeout(r, 20)); };
  const activeTimers = () => timers.filter(Boolean).length;
  return { els, localStorage, calls, events, auth: window.FJAuth, tick, activeTimers, listeners };
}

test('obnovení souborem smaže jen klíče hesla a soubor potvrdí až potom', async () => {
  const { els, localStorage, calls, events } = await boot({
    storage: { [PASSWORD_KEY]: 'abc', FuturesJournal_passwordPlain: 'x', [DISABLED_KEY]: '1', FJ_journalProfiles: '[{"id":"a"}]', FJ_theme: '{"mode":"dark"}' },
    resetRequested: true
  });
  assert.equal(localStorage.getItem(PASSWORD_KEY), null);
  assert.equal(localStorage.getItem('FuturesJournal_passwordPlain'), null);
  assert.equal(localStorage.getItem(DISABLED_KEY), null);
  assert.equal(localStorage.getItem('FJ_journalProfiles'), '[{"id":"a"}]');
  assert.equal(localStorage.getItem('FJ_theme'), '{"mode":"dark"}');
  assert.deepEqual(calls.map(c => c[0]), ['requested', 'ack']);
  assert.equal(calls[1][1], null, 'ack až po smazání otisku');
  assert.equal(els.loginButton.dataset.mode, 'setup');
  assert.match(els.loginHint.textContent, /obnoveno/);
  assert.deepEqual(events, [], 'bez nového hesla se nevstoupí');
});

test('selhání smazání souboru nevadí – heslo se i tak obnoví', async () => {
  const { localStorage, els } = await boot({ storage: { [PASSWORD_KEY]: 'abc' }, resetRequested: true, ackFails: true });
  assert.equal(localStorage.getItem(PASSWORD_KEY), null);
  assert.equal(els.loginButton.dataset.mode, 'setup');
});

test('bez souboru se heslo chce jako dřív', async () => {
  const { els, localStorage, events, calls } = await boot({ storage: { [PASSWORD_KEY]: 'abc' } });
  assert.equal(localStorage.getItem(PASSWORD_KEY), 'abc');
  assert.equal(els.loginButton.dataset.mode, 'login');
  assert.deepEqual(events, []);
  assert.deepEqual(calls.map(c => c[0]), ['requested']);
});

test('vypnutí jen se správným heslem; vypnuté heslo = bez přihlášení', async () => {
  const first = await boot();
  assert.equal(first.els.loginButton.dataset.mode, 'setup');
  await first.auth.setPassword('tajne1');
  const hash = first.localStorage.getItem(PASSWORD_KEY);
  assert.ok(hash);

  const wrong = await first.auth.disable('spatne');
  assert.equal(wrong.ok, false);
  assert.equal(first.localStorage.getItem(PASSWORD_KEY), hash);

  const ok = await first.auth.disable('tajne1');
  assert.equal(ok.ok, true);
  assert.equal(first.localStorage.getItem(PASSWORD_KEY), null);
  assert.equal(first.auth.isDisabled(), true);
  assert.equal(first.auth.lock(), false, 'bez hesla zamknout nejde');

  const next = await boot({ storage: Object.fromEntries(first.localStorage.map) });
  assert.deepEqual(next.events, ['journal:authenticated']);
  assert.equal(next.els.loginOverlay.classList.contains('hidden'), true);

  const short = await next.auth.enable('123');
  assert.equal(short.ok, false);
  const on = await next.auth.enable('nove12');
  assert.equal(on.ok, true);
  assert.equal(next.auth.isDisabled(), false);
  assert.equal(next.localStorage.getItem(DISABLED_KEY), null);
  assert.equal(await next.auth.verifyPassword('nove12'), true);
});

test('main.js: soubor se hledá v userData a ve složce dat (bez duplicit)', () => {
  const { passwordResetDirs } = loadFromSource(readRepoFile('main.js'), ['passwordResetDirs'], { path });
  assert.deepEqual([...passwordResetDirs('C:\\u', null)], ['C:\\u']);
  assert.deepEqual([...passwordResetDirs('C:\\u', 'C:\\u')], ['C:\\u']);
  assert.deepEqual([...passwordResetDirs('C:\\u', 'E:\\data')], ['C:\\u', 'E:\\data']);
  assert.match(readRepoFile('main.js'), /const PASSWORD_RESET_FILE = 'reset-hesla\.txt'/);
});

test('soubor vložený za běhu se pozná bez restartu (aplikace běží v tray)', async () => {
  const app = await boot({ storage: { [PASSWORD_KEY]: 'abc', FuturesJournal_profiles: '[{"id":"a"}]' }, resetRequested: n => n >= 3 });
  assert.equal(app.els.loginButton.dataset.mode, 'login');
  assert.equal(app.activeTimers(), 1, 'na přihlašovací obrazovce se hlídá');
  assert.ok(app.listeners.focus?.length, 'i při návratu do okna');
  await app.tick();
  assert.equal(app.els.loginButton.dataset.mode, 'login');
  await app.tick();
  assert.equal(app.els.loginButton.dataset.mode, 'setup');
  assert.match(app.els.loginHint.textContent, /obnoveno/);
  assert.equal(app.localStorage.getItem(PASSWORD_KEY), null);
  assert.equal(app.localStorage.getItem('FuturesJournal_profiles'), '[{"id":"a"}]');
  assert.equal(app.activeTimers(), 0, 'v nastavení nového hesla se už nehlídá');
});

test('po přihlášení se soubor už nehledá', async () => {
  const first = await boot();
  await first.auth.setPassword('tajne1');
  const app = await boot({ storage: Object.fromEntries(first.localStorage.map) });
  app.els.loginPassword.value = 'tajne1';
  app.els.loginButton.onclick({ preventDefault() {} });
  await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(app.events, ['journal:authenticated']);
  assert.equal(app.activeTimers(), 0);
  const before = app.calls.length;
  for (const f of app.listeners.focus || []) f();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(app.calls.length, before);
});

test('main.js: název souboru i se skrytou příponou', () => {
  const { isPasswordResetName } = loadFromSource(readRepoFile('main.js'), ['PASSWORD_RESET_NAME_RE', 'isPasswordResetName']);
  for (const ok of ['reset-hesla.txt', 'reset-hesla.txt.txt', 'reset-hesla', 'RESET-HESLA.TXT', 'reset_hesla.txt', 'reset hesla.txt', ' reset-hesla.txt ']) assert.equal(isPasswordResetName(ok), true, ok);
  for (const no of ['reset-hesla-stare.txt', 'reset-hesla.docx', 'xreset-hesla.txt', 'heslo.txt', '']) assert.equal(isPasswordResetName(no), false, no);
});
