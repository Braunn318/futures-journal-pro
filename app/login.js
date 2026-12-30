(() => {
  'use strict';

  const PASSWORD_KEY = 'FuturesJournal_passwordHash';
  const LEGACY_PLAIN_KEY = 'FuturesJournal_passwordPlain';
  const SESSION_AUTH_KEY = 'FuturesJournal_sessionAuthenticated';
  // Heslo vypnuté v Nastavení → Přihlášení a heslo (4.8.111-test.2). Otisk se
  // při vypnutí maže; příznak platí jen, dokud žádný otisk není.
  const DISABLED_KEY = 'FuturesJournal_passwordDisabled';
  const RESET_FILE = 'reset-hesla.txt';
  const RESET_WATCH_MS = 5000;
  const RESET_NOTE = 'Heslo bylo obnoveno (soubor reset-hesla.txt). Nastav si nové heslo – data deníku zůstala beze změny.';
  const resetWatch = { timer: null, busy: false, bound: false };
  const byId = (id) => document.getElementById(id);

  async function sha256(value) {
    const text = String(value ?? '');
    if (globalThis.crypto?.subtle && globalThis.TextEncoder) {
      const bytes = new TextEncoder().encode(text);
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    }
    return null;
  }

  function hashPassword(value) {
    const text = String(value ?? '');
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      h1 = Math.imul(h1 ^ code, 16777619);
      h2 = Math.imul(h2 ^ code, 2246822519);
    }
    return `v2-${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
  }

  async function verifyPassword(entered) {
    const stored = localStorage.getItem(PASSWORD_KEY);
    if (!stored) return false;
    const secureHash = await sha256(entered);
    const matches = stored === secureHash || stored === hashPassword(entered) || stored === entered || localStorage.getItem(LEGACY_PLAIN_KEY) === entered;
    if (matches && stored !== secureHash && secureHash) localStorage.setItem(PASSWORD_KEY, secureHash);
    if (matches) localStorage.removeItem(LEGACY_PLAIN_KEY);
    return matches;
  }

  async function storePassword(value) {
    const secureHash = await sha256(value);
    localStorage.setItem(PASSWORD_KEY, secureHash || hashPassword(value));
    localStorage.removeItem(LEGACY_PLAIN_KEY);
    localStorage.removeItem(DISABLED_KEY);
  }

  const hasPassword = () => !!localStorage.getItem(PASSWORD_KEY);
  const isDisabled = () => localStorage.getItem(DISABLED_KEY) === '1' && !hasPassword();

  // Vypnutí hesla jen se současným heslem: smaže otisk a nastaví příznak.
  async function disablePassword(current) {
    if (!hasPassword()) return { ok: false, error: 'Heslo není nastavené.' };
    if (!(await verifyPassword(current))) return { ok: false, error: 'Současné heslo nesouhlasí.' };
    localStorage.removeItem(PASSWORD_KEY);
    localStorage.removeItem(LEGACY_PLAIN_KEY);
    localStorage.setItem(DISABLED_KEY, '1');
    return { ok: true };
  }

  async function enablePassword(next) {
    const text = String(next ?? '');
    if (text.length < 4) return { ok: false, error: 'Heslo musí mít alespoň 4 znaky.' };
    await storePassword(text);
    return { ok: true };
  }

  // Obnovení souborem reset-hesla.txt (main.js auth:*). Smaže JEN klíče hesla,
  // soubor se maže až potom. Vrací true, když obnovení proběhlo.
  async function consumeResetRequest() {
    const api = globalThis.desktopAPI;
    if (!api?.authResetRequested) return false;
    let requested = false;
    try { requested = !!(await api.authResetRequested())?.requested; } catch (e) { return false; }
    if (!requested) return false;
    localStorage.removeItem(PASSWORD_KEY);
    localStorage.removeItem(LEGACY_PLAIN_KEY);
    localStorage.removeItem(DISABLED_KEY);
    try { sessionStorage.removeItem(SESSION_AUTH_KEY); } catch (e) { /* ignore */ }
    // Když se soubor smazat nepodaří, příště se heslo obnoví znovu – nic se neztratí.
    try { await api.authAckReset?.(); } catch (e) { /* ignore */ }
    return true;
  }

  function setError(message = '') {
    const element = byId('loginError');
    if (element) element.textContent = message;
  }

  function unlockInputs() {
    for (const id of ['loginPassword', 'loginPassword2', 'loginButton']) {
      const element = byId(id);
      if (!element) continue;
      element.disabled = false;
      element.removeAttribute('readonly');
      element.style.pointerEvents = 'auto';
    }
  }

  function authenticate() {
    const overlay = byId('loginOverlay');
    if (!overlay) return;
    overlay.classList.add('hidden');
    stopResetWatch();
    try { sessionStorage.setItem(SESSION_AUTH_KEY, '1'); } catch (e) { /* ignore */ }
    window.dispatchEvent(new CustomEvent('journal:authenticated'));
  }

  function setMode(setup, note = '') {
    const overlay = byId('loginOverlay');
    const password = byId('loginPassword');
    const confirmation = byId('loginPassword2');
    const hint = byId('loginHint');
    const button = byId('loginButton');
    if (!overlay || !password || !confirmation || !hint || !button) return;

    overlay.classList.remove('hidden');
    unlockInputs();
    password.value = '';
    confirmation.value = '';
    confirmation.style.display = setup ? 'block' : 'none';
    hint.textContent = note || (setup
      ? 'Při prvním spuštění si vytvoř vlastní přihlašovací heslo.'
      : 'Přihlášení do obchodního deníku');
    button.textContent = setup ? 'Uložit heslo a vstoupit' : 'Přihlásit se';
    button.dataset.mode = setup ? 'setup' : 'login';
    const forgot = byId('loginForgotLink');
    if (forgot) forgot.style.display = setup ? 'none' : '';
    const help = byId('loginForgotHelp');
    if (help) help.classList.add('hidden');
    setError('');
    if (setup) stopResetWatch(); else startResetWatch();
    requestAnimationFrame(() => {
      password.focus();
      password.click();
    });
  }

  async function submitLogin() {
    const button = byId('loginButton');
    const password = byId('loginPassword');
    const confirmation = byId('loginPassword2');
    if (!button || !password || !confirmation) return;

    unlockInputs();
    setError('');
    const entered = password.value;

    if (button.dataset.mode === 'setup') {
      if (entered.length < 4) return setError('Heslo musí mít alespoň 4 znaky.');
      if (entered !== confirmation.value) return setError('Hesla se neshodují.');
      await storePassword(entered);
      authenticate();
      return;
    }

    const stored = localStorage.getItem(PASSWORD_KEY);
    if (!stored) return setMode(true);
    const matches = await verifyPassword(entered);
    if (!matches) return setError('Nesprávné heslo.');
    authenticate();
  }

  // Obnovení za běhu (4.8.112): aplikace po zavření okna běží dál v tray a
  // startuje s Windows na pozadí – přihlašovací obrazovka se tedy nenačte
  // znovu a kontrola jen při startu soubor nikdy neuvidí. Dokud čeká na heslo,
  // ptá se proto znovu při návratu do okna a každých 5 s.
  function loginWaiting() {
    const overlay = byId('loginOverlay');
    const button = byId('loginButton');
    return !!overlay && !overlay.classList.contains('hidden') && button?.dataset.mode === 'login';
  }

  async function checkResetLive() {
    if (resetWatch.busy || !loginWaiting()) return false;
    resetWatch.busy = true;
    try {
      if (await consumeResetRequest()) {
        setMode(true, RESET_NOTE);
        return true;
      }
      const status = byId('loginForgotStatus');
      if (status) status.textContent = 'Soubor zatím nenalezen – jakmile ho vložíš, obrazovka to do pár sekund pozná sama.';
      return false;
    } finally { resetWatch.busy = false; }
  }

  function startResetWatch() {
    if (!globalThis.desktopAPI?.authResetRequested) return;
    if (!resetWatch.bound) {
      resetWatch.bound = true;
      try { window.addEventListener?.('focus', () => { void checkResetLive(); }); } catch (e) { /* ignore */ }
      try { document.addEventListener?.('visibilitychange', () => { if (!document.hidden) void checkResetLive(); }); } catch (e) { /* ignore */ }
    }
    if (!resetWatch.timer && typeof setInterval === 'function') resetWatch.timer = setInterval(() => { void checkResetLive(); }, RESET_WATCH_MS);
  }

  function stopResetWatch() {
    if (resetWatch.timer) { clearInterval(resetWatch.timer); resetWatch.timer = null; }
  }

  function resetCommand(dir) {
    return `New-Item -ItemType File -Force -Path "${dir}\\${RESET_FILE}"`;
  }

  async function copyResetCommand() {
    const api = globalThis.desktopAPI;
    let dir = '';
    try { dir = (await api?.authResetFolder?.())?.userData || ''; } catch (e) { dir = ''; }
    const cmd = resetCommand(dir || '$env:APPDATA\\Futures Journal PRO');
    try {
      await navigator.clipboard.writeText(cmd);
      setError('');
      const status = byId('loginForgotStatus');
      if (status) status.textContent = 'Příkaz zkopírován. Win+R → powershell → vlož (pravé tlačítko) → Enter.';
    } catch (e) { setError('Kopírování se nepodařilo. Příkaz: ' + cmd); }
  }

  // „Zapomenuté heslo?“: jen návod a otevření složky. Soubor reset-hesla.txt
  // z přihlašovací obrazovky NIKDY nevytváříme – jinak by heslo obešel kdokoli.
  async function toggleForgotHelp() {
    const help = byId('loginForgotHelp');
    if (!help) return;
    help.classList.toggle('hidden');
    const pathEl = byId('loginForgotPath');
    const api = globalThis.desktopAPI;
    if (pathEl && api?.authResetFolder) {
      try {
        const info = await api.authResetFolder();
        pathEl.textContent = info?.path ? `${info.path}\\${info.file || RESET_FILE}` : '';
      } catch (e) { pathEl.textContent = ''; }
    }
    if (!help.classList.contains('hidden')) void checkResetLive();
  }

  async function openForgotFolder() {
    const api = globalThis.desktopAPI;
    if (!api?.authOpenResetFolder) return;
    try {
      const result = await api.authOpenResetFolder();
      if (result && !result.ok) setError(`Složku se nepodařilo otevřít: ${result.error || result.path}`);
    } catch (e) { setError('Složku se nepodařilo otevřít.'); }
  }

  async function bind() {
    const button = byId('loginButton');
    const password = byId('loginPassword');
    const confirmation = byId('loginPassword2');
    if (!button || !password || !confirmation) return;

    unlockInputs();
    button.onclick = (event) => { event.preventDefault(); void submitLogin(); };
    const onEnter = (event) => {
      if (event.key === 'Enter') { event.preventDefault(); void submitLogin(); }
    };
    password.onkeydown = onEnter;
    confirmation.onkeydown = onEnter;

    for (const field of [password, confirmation]) {
      field.addEventListener('mousedown', () => field.focus());
      field.addEventListener('touchstart', () => field.focus(), { passive: true });
    }
    const forgot = byId('loginForgotLink');
    if (forgot) forgot.onclick = (event) => { event.preventDefault(); void toggleForgotHelp(); };
    const openFolder = byId('loginForgotOpen');
    if (openFolder) openFolder.onclick = (event) => { event.preventDefault(); void openForgotFolder(); };
    const copyCmd = byId('loginForgotCopy');
    if (copyCmd) copyCmd.onclick = (event) => { event.preventDefault(); void copyResetCommand(); };

    if (await consumeResetRequest()) {
      setMode(true, RESET_NOTE);
      return;
    }

    if (isDisabled()) {
      authenticate();
      return;
    }

    // Heslo se má vyžadovat jen jednou za spuštění aplikace, ne při každém
    // interním location.reload() (např. při přepnutí/vytvoření deníku).
    // sessionStorage přežije reload té samé stránky, ale ne zavření aplikace.
    let alreadyAuthenticated = false;
    try { alreadyAuthenticated = sessionStorage.getItem(SESSION_AUTH_KEY) === '1'; } catch (e) { /* ignore */ }
    if (alreadyAuthenticated && hasPassword()) {
      authenticate();
      return;
    }

    setMode(!hasPassword());
  }

  // Malé API pro zbytek aplikace (změna / vypnutí hesla, ruční zamknutí) – viz
  // Nastavení → Obecné → Přihlášení a heslo.
  window.FJAuth = {
    hasPassword,
    isDisabled,
    verifyPassword,
    setPassword: storePassword,
    disable: disablePassword,
    enable: enablePassword,
    lock: () => {
      if (!hasPassword()) return false;
      try { sessionStorage.removeItem(SESSION_AUTH_KEY); } catch (e) { /* ignore */ }
      setMode(false);
      return true;
    }
  };

  const start = () => { void bind(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
