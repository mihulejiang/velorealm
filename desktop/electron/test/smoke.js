// UI smoke test: boots the real desktop shell against a throwaway data folder and drives the web app with the
// keyboard-simulated trainer, once in Chinese and once in English. It fails on any uncaught page error, on a
// panel that does not open, and (in English) on leftover Chinese text or a missing dictionary entry.
// Run with `npm run smoke` (needs a display; not part of `npm test`). The window stays hidden.
const { app } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'velorealm-smoke-'))
app.setPath('userData', dataDir)

const failures = []
const pageErrors = []
const fail = (msg) => { failures.push(msg); console.error(`FAIL  ${msg}`) }

// Runs inside the page. Returns a plain report object.
const PAGE_SCRIPT = `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (id) => document.getElementById(id);
  const report = { panels: {}, leftovers: [] };
  for (let i = 0; i < 100 && !window.__velorealm?.state?.route; i++) await wait(200);
  if (!window.__velorealm?.state?.route) return { fatal: 'app did not finish loading a route' };
  const i18n = await import('./js/i18n.js');
  report.lang = i18n.getLang();
  const cjk = /[\\u3400-\\u9fff]/;
  const sweep = (where) => {
    if (report.lang !== 'en') return;
    const walker = document.createTreeWalker(document.body, 4);
    while (walker.nextNode()) {
      const n = walker.currentNode;
      const s = n.nodeValue.trim();
      if (s && s !== '中文' && cjk.test(s) && !n.parentElement.closest('script,style')) report.leftovers.push(where + ': ' + s.slice(0, 60));
    }
    for (const el of document.querySelectorAll('[title],[aria-label],[placeholder]')) {
      for (const a of ['title', 'aria-label', 'placeholder']) {
        const v = el.getAttribute(a);
        if (v && cjk.test(v)) report.leftovers.push(where + ' @' + a + ': ' + v.slice(0, 60));
      }
    }
  };
  sweep('boot');

  const open = async (name, trigger, isOpen, close) => {
    trigger();
    await wait(700);
    report.panels[name] = !!isOpen();
    sweep(name);
    close();
    await wait(200);
  };
  // Spindown calibration is refused while a ride is running, so check it before starting
  await open('spindown', () => { $('btnDevices').click(); $('btnSpindown').click(); }, () => $('spindownModal').open, () => $('spindownModal').close());

  // Ride with the keyboard-simulated trainer
  report.ready = !$('readyBanner').hidden && !document.querySelector('.overlay.show') && document.querySelector('.controls').hidden;
  $('readySim').click();
  await wait(500);
  report.idleSim = !window.__velorealm.state.ride.started && window.__velorealm.state.trainer?.kind === 'sim';
  for (let i = 0; i < 20; i++) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  await wait(6000);
  const ride = window.__velorealm.state.ride;
  report.dist = ride?.dist ?? 0;
  report.samples = ride?.samples?.length ?? 0;
  sweep('riding');
  const positions = [];
  for (const mode of ['sim', 'erg', 'res', 'sim']) {
    document.querySelector('#ctrlMode [data-cm=' + mode + ']').click();
    await wait(250);
    const r = $('ctrlMode').getBoundingClientRect();
    positions.push([r.left, r.top, r.width].join(','));
  }
  report.stable = new Set(positions).size === 1;
  $('btnPause').click();
  $('btnFinish').click();
  await wait(220);
  document.querySelector('[data-act=close]')?.click();
  report.pause = window.__velorealm.state.paused && !$('devicesMenu').classList.contains('open') && !$('btnDevices').closest('[inert]');
  $('btnPause').click();

  // Panels and dialogs
  await open('settings', () => $('btnSettings').click(), () => $('settingsMenu').classList.contains('open') || $('btnSettings').getAttribute('aria-expanded') === 'true', () => $('btnSettings').click());
  for (const tab of ['plan', 'library', 'athlete']) {
    await open('training-' + tab, () => { if (!$('trainPanel').classList.contains('open')) $('btnTraining').click(); document.querySelector('#trainTabs [data-tab=' + tab + ']').click(); },
      () => $('trainBody').children.length > 0, () => {});
  }
  $('btnTrainClose').click();
  await open('shortcuts', () => $('btnShortcuts').click(), () => $('shortcutsModal').open, () => $('shortcutsModal').close());
  await open('route-library', () => $('btnRouteLib').click(), () => $('routeLibModal').open && $('routeLibModal').querySelectorAll('.rl-card').length >= 3, () => $('routeLibModal').close());
  await open('history', () => $('btnHistory').click(), () => $('historyDrawer').classList.contains('open'), () => $('btnHistoryClose').click());
  await open('intervals', () => $('btnIntervals').click(), () => $('formModal').open && !!$('formModal').querySelector('#icuKeyIn'), () => $('formModal').querySelector('[data-cancel]').click());

  // Finish and save
  $('btnFinish').click();
  await wait(700);
  document.querySelector('[data-act=do-finish]')?.click();
  await wait(2500);
  report.finishActions = [...document.querySelectorAll('#dialog .actions [data-act]')].map((b) => b.dataset.act);
  sweep('finish');
  report.isolated = window.__velorealm.state.finishRec?.simulated && !document.querySelector('[data-act=icu-upload], [data-act=ai-ride]');
  document.querySelector('[data-section=power]')?.click();
  await wait(200);
  report.curve = $('curveChart')?.clientWidth > 0;
  document.querySelector('[data-act=done]')?.click();
  await wait(600);
  report.returned = !window.__velorealm.state.ride.started && !$('readyBanner').hidden;
  report.missing = i18n.missingKeys();
  return report;
})()`

async function runLang(win, lang) {
  const wc = win.webContents
  await wc.executeJavaScript(`localStorage.clear(); localStorage.setItem('velorealm.lang', ${JSON.stringify(lang)}); indexedDB.databases().then((dbs) => Promise.all(dbs.map((d) => new Promise((r) => { const q = indexedDB.deleteDatabase(d.name); q.onsuccess = q.onerror = q.onblocked = r; }))))`)
  const loaded = new Promise((resolve) => wc.once('did-finish-load', resolve))
  wc.reload()
  await loaded
  const report = await wc.executeJavaScript(PAGE_SCRIPT)
  if (report.fatal) { fail(`[${lang}] ${report.fatal}`); return }
  if (report.lang !== lang) fail(`[${lang}] page language is ${report.lang}`)
  if (!(report.dist > 5 && report.samples > 0)) fail(`[${lang}] simulated ride did not move (dist ${report.dist}, samples ${report.samples})`)
  for (const [name, ok] of Object.entries(report.panels)) if (!ok) fail(`[${lang}] ${name} did not open`)
  for (const key of ['ready', 'idleSim', 'stable', 'pause', 'isolated', 'curve', 'returned']) {
    if (!report[key]) fail(`[${lang}] ride flow failed at ${key}`)
  }
  for (const act of ['export', 'export-tcx', 'again']) {
    if (!report.finishActions.includes(act)) fail(`[${lang}] finish page is missing the "${act}" action`)
  }
  for (const s of [...new Set(report.leftovers)]) fail(`[${lang}] untranslated: ${s}`)
  for (const k of report.missing) fail(`[${lang}] no dictionary entry: ${k}`)
  console.log(`ok    [${lang}] rode ${report.dist.toFixed(0)} m, ${Object.keys(report.panels).length} panels, finish actions: ${report.finishActions.join(', ')}`)
}

app.on('browser-window-created', (_event, win) => {
  win.show = () => {} // keep the smoke run off the screen
  win.webContents.on('console-message', (details) => {
    const level = details.level ?? ''
    const message = details.message ?? ''
    if ((level === 'error' || level === 3) && /Uncaught|Error:/.test(message)) pageErrors.push(message)
  })
  win.webContents.once('did-finish-load', async () => {
    if (!win.webContents.getURL().startsWith('app://velorealm/')) return
    const timer = setTimeout(() => { fail('timed out after 120 s'); finish() }, 120000)
    try {
      await runLang(win, 'zh')
      await runLang(win, 'en')
    } catch (err) {
      fail(`smoke script crashed: ${err?.stack || err}`)
    }
    clearTimeout(timer)
    finish()
  })
})

function finish() {
  for (const e of new Set(pageErrors)) fail(`page error: ${e}`)
  // Chromium may still be flushing its cache during teardown.
  try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
  catch (error) { fail(`temporary profile cleanup failed: ${error.message}`) }
  console.log(failures.length ? `\n${failures.length} failure(s)` : '\nsmoke passed')
  app.exit(failures.length ? 1 : 0)
}

require('../main.js')
