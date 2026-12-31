/*
 * End-to-end smoke test.
 *
 * Drives a running TCG Forge in headless Chromium and checks the paths that
 * break most easily: template loading, field binding, asset placement, layer
 * effects, undo/redo, save/open round trips and image export.
 *
 * Usage:
 *   python launch.py --no-browser &            # start the app first
 *   npm i playwright && npx playwright install chromium
 *   node tools/smoke_test.mjs [http://127.0.0.1:7870]
 *
 * Exits non-zero if anything fails, so CI can gate on it.
 */

import { chromium } from 'playwright';
import fs from 'fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const BASE = process.argv[2] || 'http://127.0.0.1:7870';
const LAUNCH_OPTIONS = process.env.CHROMIUM_PATH
  ? { executablePath: process.env.CHROMIUM_PATH }
  : {};

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};

/* Raw HTTP, so the request headers a browser refuses to forge can be tested. */
function rawRequest({ method = 'GET', path = '/api/status', headers = {}, body = null }) {
  const url = new URL(BASE);
  const sized = body
    ? { ...headers, 'Content-Length': String(Buffer.byteLength(body)) }
    : headers;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: url.hostname, port: url.port, method, path, headers: sized },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/* Announce a body far larger than the limit and never send it. */
function oversizedBodyProbe() {
  const url = new URL(BASE);
  return new Promise((resolve) => {
    let text = '';
    const socket = net.connect(Number(url.port), url.hostname, () => {
      socket.write(
        `POST /api/write HTTP/1.1\r\nHost: ${url.host}\r\n` +
          'Content-Type: application/json\r\nContent-Length: 200000000\r\n\r\n{"junk":1}'
      );
    });
    socket.setTimeout(4000, () => socket.destroy());
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('close', () => resolve(text));
    socket.on('error', () => resolve(text));
  });
}

const browser = await chromium.launch(LAUNCH_OPTIONS);
const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });

const consoleErrors = [];
page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
page.on('pageerror', (e) => consoleErrors.push(`${e.message}`));

try {
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => !!window.TCGForge, null, { timeout: 15000 });
  await page.waitForTimeout(1200);

  check('app boots with no console errors', consoleErrors.length === 0, consoleErrors[0] || '');
  check('backend detected', (await page.textContent('#serverPill')).includes('local server'));

  /* ---- the local API is not open to the rest of the web ---------------- */
  const foreign = await rawRequest({
    method: 'POST',
    path: '/api/write',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ path: 'projects/smoke-foreign.json', content: '{}' }),
  });
  const rebound = await rawRequest({ headers: { Host: 'cards.evil.example' } });
  const sameOrigin = await rawRequest({
    method: 'POST',
    path: '/api/mkdir',
    headers: { 'Content-Type': 'application/json', Origin: BASE.replace(/\/$/, '') },
    body: JSON.stringify({ path: 'exports/smoke-guard' }),
  });
  const noOrigin = await rawRequest({ path: '/api/templates' });
  check('the workspace API refuses a foreign origin',
    foreign.status === 403 && /close/i.test(foreign.headers.connection || ''),
    `POST → ${foreign.status} (${foreign.headers.connection})`);
  check('the workspace API refuses a rebound host name', rebound.status === 403, `GET → ${rebound.status}`);
  check('the app itself and header-less callers still get through',
    sameOrigin.status === 200 && noOrigin.status === 200,
    `same-origin ${sameOrigin.status}, no Origin ${noOrigin.status}`);

  const files = await rawRequest({ path: '/files/assets/icons/star.svg' });
  check('workspace files are not readable cross-origin',
    files.status === 200 && !files.headers['access-control-allow-origin'],
    files.headers['access-control-allow-origin'] || 'no CORS header');

  const oversized = await oversizedBodyProbe();
  check('an over-large body closes its connection instead of desyncing it',
    oversized.startsWith('HTTP/1.1 400') && /\r\nConnection: close\r\n/i.test(oversized),
    oversized.split('\r\n')[0] || 'no response');

  /* ---- templates ------------------------------------------------------ */
  const templateCount = (await page.$$('#templateList .list-item')).length;
  check('templates listed', templateCount >= 4, `${templateCount} found`);

  for (const item of await page.$$('#templateList .list-item')) {
    if ((await item.textContent()).includes('Classic Spell')) {
      await item.click();
      break;
    }
  }
  await page.waitForTimeout(900);
  const layers = await page.evaluate(() => window.TCGForge.editor.objects().length);
  check('template loads onto the canvas', layers >= 9, `${layers} layers`);

  /* ---- field binding + auto-fit --------------------------------------- */
  await page.fill('#ff_title', 'Smoke Test Wyrm');
  await page.waitForTimeout(250);
  const title = await page.evaluate(() => window.TCGForge.editor.findBySlot('title')[0].text);
  check('card fields drive the canvas', title === 'Smoke Test Wyrm');

  await page.fill('#ff_rules', 'Trample. Whenever this creature attacks it deals damage equal to its power to each defending creature. '.repeat(4));
  await page.waitForTimeout(600);
  const fit = await page.evaluate(() => {
    const o = window.TCGForge.editor.findBySlot('rules')[0];
    return { size: o.fontSize, max: o.tcgFitSize, height: Math.round(o.height), target: o.tcgFitHeight };
  });
  check('auto-fit shrinks overflowing text', fit.size < fit.max && fit.height <= fit.target + 4, JSON.stringify(fit));

  /* ---- assets --------------------------------------------------------- */
  const placeFromLibrary = async (category, index) => {
    await page.click(`#assetTabs .tab[data-cat="${category}"]`);
    await page.waitForTimeout(250);
    const cells = await page.$$('#assetGrid .asset-cell');
    if (!cells[index]) throw new Error(`no asset at ${category}[${index}]`);
    await cells[index].click();
    await page.waitForTimeout(600);
  };
  await placeFromLibrary('backgrounds', 0);
  await placeFromLibrary('icons', 1);
  const afterAssets = await page.evaluate(() => window.TCGForge.editor.objects().length);
  check('assets place from the library', afterAssets === layers + 2, `${afterAssets} layers`);

  const art = await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    const before = window.TCGForge.editor.objects().length;
    const img = await t.setFieldImage('art', '/files/assets/backgrounds/starfield.svg', {
      assetPath: 'assets/backgrounds/starfield.svg',
    });
    return { stable: before === window.TCGForge.editor.objects().length, clipped: !!img.clipPath, slot: img.tcgSlot };
  });
  check('art drops into its slot and clips', art.stable && art.clipped && art.slot === 'art', JSON.stringify(art));

  /* A blob: URL dies with the tab, so a file picked from disk has to become
     something the saved project can still find. */
  const picked = await page.evaluate(async () => {
    const { assets } = await import('/js/core/assets.js');
    const { api } = await import('/js/core/api.js');
    const png =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ' +
      'AAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const blob = await (await fetch(png)).blob();
    const file = new File([blob], 'smoke-picked.png', { type: 'image/png' });
    const source = await assets.sourceForFile(file, 'art');
    await api.trash(source.path).catch(() => {});   // leave the library as found
    return source;
  });
  check('a file picked from disk lands in the workspace, not a blob URL',
    /^assets\/art\//.test(picked.path || '') && picked.url.startsWith('/files/'),
    JSON.stringify(picked));

  /* ---- effects -------------------------------------------------------- */
  await page.evaluate(() => {
    const panel = window.TCGForge.editor.objects().find((o) => o.tcgName === 'Text panel');
    window.TCGForge.editor.select(panel);
  });
  await page.waitForTimeout(300);
  await page.click('#fillMode .seg-btn[data-mode="linear"]');
  await page.check('#shadowOn');
  await page.selectOption('#pBlend', 'multiply');
  await page.waitForTimeout(400);
  const effects = await page.evaluate(() => {
    const o = window.TCGForge.editor.objects().find((x) => x.tcgName === 'Text panel');
    return { fill: typeof o.fill === 'object' ? o.fill.type : o.fill, shadow: !!o.shadow, blend: o.globalCompositeOperation };
  });
  check('gradient, shadow and blend mode apply',
    effects.fill === 'linear' && effects.shadow && effects.blend === 'multiply', JSON.stringify(effects));

  /* ---- history -------------------------------------------------------- */
  const history = await page.evaluate(async () => {
    const { editor, history } = window.TCGForge;
    const start = editor.objects().length;
    editor.insert('rect');
    await new Promise((r) => setTimeout(r, 400));
    editor.insert('ellipse');
    await new Promise((r) => setTimeout(r, 400));
    const grown = editor.objects().length;
    await history.undo();
    await history.undo();
    const undone = editor.objects().length;
    await history.redo();
    return { start, grown, undone, redone: editor.objects().length };
  });
  check('undo and redo restore state',
    history.grown === history.start + 2 && history.undone === history.start && history.redone === history.start + 1,
    JSON.stringify(history));

  /* ---- export --------------------------------------------------------- */
  await page.check('#showSafeZone');
  await page.check('#showBleed');
  await page.waitForTimeout(250);
  const dataURL = await page.evaluate(() => window.TCGForge.editor.toDataURL({ multiplier: 1 }));
  fs.writeFileSync('smoke-export.png', Buffer.from(dataURL.split(',')[1], 'base64'));
  check('export renders a PNG', dataURL.startsWith('data:image/png') && dataURL.length > 20000,
    `${Math.round(dataURL.length / 1024)} KB base64`);

  /* ---- project round trip --------------------------------------------- */
  const roundTrip = await page.evaluate(async () => {
    const p = await import('/js/core/project.js');
    const before = window.TCGForge.editor.objects().length;
    const beforeTitle = window.TCGForge.editor.findBySlot('title')[0].text;
    const saved = await p.saveProject({ name: 'Smoke Test Card' });
    await p.newProject({});
    const cleared = window.TCGForge.editor.objects().length;
    await p.openProjectPath(saved.path);
    return {
      cleared,
      restored: window.TCGForge.editor.objects().length === before,
      titleKept: window.TCGForge.editor.findBySlot('title')[0]?.text === beforeTitle,
    };
  });
  check('project saves and reopens intact',
    roundTrip.cleared === 0 && roundTrip.restored && roundTrip.titleKept, JSON.stringify(roundTrip));

  const imageRefs = await page.evaluate(() =>
    window.TCGForge.editor
      .objects()
      .filter((o) => o.type === 'image')
      .map((o) => ({ asset: o.tcgAsset, embedded: String(o.getSrc?.() || '').startsWith('data:') }))
  );
  check('images reference workspace paths, not base64',
    imageRefs.length > 0 && imageRefs.every((i) => i.asset && !i.embedded), `${imageRefs.length} images`);

  /* ---- batch renderer -------------------------------------------------- */
  const batch = await page.evaluate(async () => {
    const b = await import('/js/core/batch.js');
    const csv = 'title,type,rules,stats\nAlpha Drake,Creature — Drake,"Flying, haste.",2 / 2\nBeta Golem,Creature — Golem,"Defender, reach.",0 / 6\n';
    const table = b.parseTable(csv);
    const mapping = Object.fromEntries(table.columns.map((c) => [c, c]));
    const run = await b.runBatch({
      rows: table.rows,
      mapping,
      options: { multiplier: 1, format: 'png', pattern: 'smoke-{title}', subfolder: 'smoke', saveProjects: false, toWorkspace: true },
    });
    return { columns: table.columns.length, rows: table.rows.length, rendered: run.rendered.length, failed: run.failed.length };
  });
  check('batch renders a set from CSV',
    batch.columns === 4 && batch.rows === 2 && batch.rendered === 2 && batch.failed === 0, JSON.stringify(batch));

  /* A file with headers and no rows used to replace the loaded table and only
     then report the error, losing the spreadsheet that was already open. */
  await page.click('[data-action="batch"]');
  await page.waitForTimeout(300);
  const dataInput = await page.$('#modalBody input[type="file"]');
  const loadCsv = async (name, text) => {
    await dataInput.setInputFiles({ name, mimeType: 'text/csv', buffer: Buffer.from(text) });
    await page.waitForTimeout(400);
  };
  /* Rendering a preview is the only thing that proves the rows are still
     there: the summary line is not rewritten by a failed load either way. */
  const previewRenders = async () => {
    await page.evaluate(() => { document.querySelector('#modalBody .batch-preview').innerHTML = ''; });
    for (const button of await page.$$('#modalBody .btn')) {
      if ((await button.textContent()) === 'Preview first row') { await button.click(); break; }
    }
    await page.waitForTimeout(2000);
    return page.$$eval('#modalBody .batch-preview img', (nodes) => nodes.length > 0);
  };

  await loadCsv('smoke-good.csv', 'title,rules\nAlpha,x\nBeta,y\n');
  const loadedSummary = await page.$$eval('#modalBody .hint', (nodes) =>
    nodes.find((n) => /rows ×/.test(n.textContent))?.textContent || '');
  const beforeEmpty = await previewRenders();
  await loadCsv('smoke-empty.csv', 'title,rules\n');
  const afterEmpty = await previewRenders();
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  check('a headers-only data file keeps the table that was already loaded',
    /2 rows/.test(loadedSummary) && beforeEmpty && afterEmpty,
    JSON.stringify({ loadedSummary, beforeEmpty, afterEmpty }));

  await page.screenshot({ path: 'smoke-ui.png' });

  /* ---- regression guards ---------------------------------------------- */
  /* These exercise failure paths, so they run last: they deliberately wreck
     the canvas and leave the card setup pointing somewhere else. */

  const gradient = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const fx = await import('/js/core/effects.js');
    const rect = editor.insert('rect');
    rect.set('tcgName', 'gradient-probe');
    fx.setGradientFill(rect, { type: 'linear', from: '#ff0000', to: '#0000ff', angle: 30 });
    const before = fx.fillColors(rect).angle;
    await editor.loadJSON(JSON.parse(JSON.stringify(editor.toJSON())));
    const reloaded = editor.objects().find((o) => o.tcgName === 'gradient-probe');
    return { before, after: reloaded ? fx.fillColors(reloaded).angle : null };
  });
  check('gradient angle survives a save and reload',
    gradient.before === 30 && gradient.after === 30, JSON.stringify(gradient));

  const cardSetup = await page.evaluate(() => {
    window.TCGForge.editor.setCard({ width: 825, height: 1425, dpi: 600, preset: 'tarot' });
    return {
      dpi: document.getElementById('cardDpi').value,
      preset: document.getElementById('cardPreset').value,
      width: document.getElementById('cardWidth').value,
    };
  });
  check('card setup mirrors the card, not the last thing typed',
    cardSetup.dpi === '600' && cardSetup.preset === 'tarot' && cardSetup.width === '825',
    JSON.stringify(cardSetup));

  const afterBadLoad = await page.evaluate(async () => {
    const { editor, state } = window.TCGForge;
    let threw = false;
    try {
      await editor.loadJSON({ version: '6.9.1', objects: [{ type: 'NoSuchThing' }] });
    } catch { threw = true; }
    state.dirty = false;
    editor.touch();
    return { threw, suspended: editor.suspendEvents, stillTracking: state.dirty };
  });
  check('a failed canvas load still leaves edits tracked',
    afterBadLoad.threw && afterBadLoad.suspended === false && afterBadLoad.stillTracking === true,
    JSON.stringify(afterBadLoad));

  /* "Clip to card" installs a clipPath and marks it as ours. If that marker
     is not persisted the option cannot be switched off again after a reload. */
  const clipRoundTrip = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const rect = editor.insert('rect');
    rect.set('tcgName', 'clip-probe');
    const clip = document.getElementById('pClip');
    clip.checked = true;
    clip.dispatchEvent(new Event('change', { bubbles: true }));
    const applied = !!rect.clipPath;
    await editor.loadJSON(JSON.parse(JSON.stringify(editor.toJSON())));
    const back = editor.objects().find((o) => o.tcgName === 'clip-probe');
    const survived = !!back.clipPath?.tcgCardClip;
    editor.select(back);
    clip.checked = false;
    clip.dispatchEvent(new Event('change', { bubbles: true }));
    return { applied, survived, released: !back.clipPath };
  });
  check('clip to card can still be switched off after a reload',
    clipRoundTrip.applied && clipRoundTrip.survived && clipRoundTrip.released,
    JSON.stringify(clipRoundTrip));

  /* A multi-layer drag must snap to the rest of the card, not to its own
     members — they sit at zero distance and win every comparison. */
  const snap = await page.evaluate(() => {
    const { editor, state } = window.TCGForge;
    editor.clear();
    editor.setZoom(1);
    state.settings.snap = true;
    const box = (left, top) => {
      const o = editor.insert('rect');
      o.set({ left, top, width: 50, height: 50, scaleX: 1, scaleY: 1 });
      o.setCoords();
      return o;
    };
    box(100, 600);                       // the thing to snap against
    const a = box(400, 200);
    const b = box(500, 200);
    editor.select([a, b]);
    const sel = editor.active();
    sel.set({ left: sel.left + (103 - sel.getBoundingRect().left) });
    sel.setCoords();
    editor.handleMoving({ target: sel });
    return {
      members: sel.getObjects().length,
      guides: editor.guides.filter((g) => g.axis === 'x').map((g) => g.at),
      left: Math.round(sel.getBoundingRect().left),
    };
  });
  check('a multi-layer drag snaps to the card, not to itself',
    snap.members === 2 && snap.left === 100 && snap.guides.includes(100), JSON.stringify(snap));

  /* Re-rendering the layer list detaches the rename input, which fires blur —
     so cancelling must not go through the commit path. */
  const rename = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const target = editor.objects()[editor.objects().length - 1];
    target.set('tcgName', 'Original name');
    editor.touch();
    await new Promise((r) => setTimeout(r, 80));
    const row = document.querySelector('#layerList .layer-row .layer-name');
    row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const input = row.querySelector('input');
    input.value = 'Typed then cancelled';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise((r) => setTimeout(r, 120));
    return { name: target.tcgName };
  });
  check('Escape abandons a layer rename instead of committing it',
    rename.name === 'Original name', JSON.stringify(rename));

  /* Tab has to stay inside a dialog: aria-modal does nothing to the keyboard. */
  await page.evaluate(async () => {
    const d = await import('/js/ui/dialogs.js');
    d.openModal({
      title: 'Focus probe',
      body: 'nothing here',
      buttons: [{ label: 'One', onClick: () => {} }, { label: 'Two', primary: true, onClick: () => {} }],
    });
  });
  for (let i = 0; i < 5; i += 1) await page.keyboard.press('Tab');
  const trapped = await page.evaluate(async () => {
    const inside = document.getElementById('modalRoot').contains(document.activeElement);
    const labelled = document.querySelector('#modalRoot .modal').getAttribute('aria-labelledby');
    (await import('/js/ui/dialogs.js')).closeModal();
    return { inside, labelled };
  });
  check('keyboard focus stays inside an open dialog',
    trapped.inside && trapped.labelled === 'modalTitle', JSON.stringify(trapped));

  const afterBadStep = await page.evaluate(async () => {
    const { history } = window.TCGForge;
    let threw = false;
    try {
      await history.apply(JSON.stringify({ card: {}, canvas: { version: '6.9.1', objects: [{ type: 'NoSuchThing' }] } }));
    } catch { threw = true; }
    return { threw, locked: history.locked };
  });
  check('a failed history step releases the lock',
    afterBadStep.threw && afterBadStep.locked === false, JSON.stringify(afterBadStep));

  /* Every way out of a dialog has to answer its caller exactly once: the
     buttons, Enter, Escape and the ✕. */
  const answers = await page.evaluate(async () => {
    const d = await import('/js/ui/dialogs.js');
    const settle = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r('NEVER SETTLED'), 500))]);
    const tick = () => new Promise((r) => setTimeout(r, 60));
    const footButton = (label) =>
      [...document.querySelectorAll('#modalFoot .btn')].find((b) => b.textContent === label);

    const out = {};
    let p = settle(d.confirmDialog({ title: 'T', message: 'M', confirmLabel: 'Go' }));
    await tick();
    footButton('Go').click();
    out.confirmed = await p;

    p = settle(d.confirmDialog({ title: 'T', message: 'M' }));
    await tick();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    out.escaped = await p;

    p = settle(d.promptDialog({ title: 'T', value: 'typed name' }));
    await tick();
    footButton('OK').click();
    out.prompted = await p;

    p = settle(d.promptDialog({ title: 'T' }));
    await tick();
    document.querySelector('#modalRoot .modal-head [data-close]').click();
    out.dismissed = await p;
    return out;
  });
  check('every way out of a dialog answers its caller',
    answers.confirmed === true && answers.escaped === false &&
    answers.prompted === 'typed name' && answers.dismissed === null,
    JSON.stringify(answers));

  /* A render that throws must not latch the flag that hides the guides, nor
     leave a transparent background behind. */
  const exportFailure = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const real = editor.canvas.toDataURL.bind(editor.canvas);
    const background = editor.canvas.backgroundColor;
    editor.canvas.toDataURL = () => { throw new Error('render failed'); };
    let threw = false;
    try { editor.toDataURL({ transparent: true }); } catch { threw = true; }
    editor.canvas.toDataURL = real;
    return { threw, exporting: editor.exporting, backgroundKept: editor.canvas.backgroundColor === background };
  });
  check('a failed export leaves the guides and background alone',
    exportFailure.threw && exportFailure.exporting === false && exportFailure.backgroundKept,
    JSON.stringify(exportFailure));

  /* templateId is a slug; the row label is a display name. */
  const highlight = await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    const { api, state } = window.TCGForge;
    const list = await api.listTemplates();
    const wanted = list.find((x) => /classic/i.test(x.name));
    await t.applyTemplate(await api.readJSON(wanted.path));
    await new Promise((r) => setTimeout(r, 200));
    const active = [...document.querySelectorAll('#templateList .list-item.active .li-title')];
    return { id: wanted.id, templateId: state.project.templateId, active: active.map((n) => n.textContent) };
  });
  check('the template browser marks the template that is loaded',
    highlight.id === highlight.templateId && highlight.active.length === 1 &&
      /Classic/i.test(highlight.active[0]),
    JSON.stringify(highlight));

  /* ---- print sheets ---------------------------------------------------- */
  const geometry = await page.evaluate(async () => {
    const ps = await import('/js/core/printSheet.js');
    const a4 = ps.planSheet({ cardWidth: 750, cardHeight: 1050, cardDpi: 300, page: 'a4', dpi: 300, marginMm: 6 });
    const land = ps.planSheet({ cardWidth: 750, cardHeight: 1050, cardDpi: 300, page: 'letter', landscape: true, dpi: 300 });
    const hidpi = ps.planSheet({ cardWidth: 1500, cardHeight: 2100, cardDpi: 600, page: 'a4', dpi: 300, marginMm: 6 });
    let refused = null;
    try { ps.planSheet({ cardWidth: 6000, cardHeight: 9000, cardDpi: 300, page: 'a4' }); }
    catch (err) { refused = err.message; }
    return {
      a4: { grid: `${a4.cols}x${a4.rows}`, page: [a4.pageWidth, a4.pageHeight], trim: a4.trimInches, slot: Math.round(a4.slots[0].width) },
      land: `${land.cols}x${land.rows}`,
      hidpiTrim: hidpi.trimInches,
      refused,
    };
  });
  check('a print sheet places cards at their true physical size',
    geometry.a4.grid === '3x3' && geometry.a4.page[0] === 2480 && geometry.a4.page[1] === 3508 &&
      geometry.a4.trim[0] === 2.5 && geometry.a4.slot === 750 &&
      geometry.land === '4x2' && geometry.hidpiTrim[0] === 2.5 && !!geometry.refused,
    JSON.stringify(geometry));

  /* The PDF is hand-rolled, so its byte offsets are the thing most likely to
     rot silently: walk the xref table and confirm every entry resolves. */
  const pdfShape = await page.evaluate(async () => {
    const ps = await import('/js/core/printSheet.js');
    const pdf = await import('/js/core/pdf.js');
    const plan = ps.planSheet({ cardWidth: 750, cardHeight: 1050, cardDpi: 300, page: 'a4', dpi: 150 });
    const card = document.createElement('canvas');
    card.width = 150; card.height = 210;
    card.getContext('2d').fillRect(0, 0, 150, 210);
    const image = await ps.loadImage(card.toDataURL('image/png'));
    const sheet = ps.composePage([image, image], plan, { guides: 'crop' });
    const bytes = pdf.buildPDF(
      [{
        jpeg: pdf.dataURLToBytes(sheet.toDataURL('image/jpeg', 0.9)),
        pixelWidth: sheet.width,
        pixelHeight: sheet.height,
        widthPt: plan.pagePoints[0],
        heightPt: plan.pagePoints[1],
      }],
      { title: 'smoke' }
    );
    const text = new TextDecoder('windows-1252').decode(bytes);
    const box = (text.match(/\/MediaBox \[ ([\d.]+) ([\d.]+) ([\d.]+) ([\d.]+) \]/) || []).slice(3).map(Number);
    const startxref = Number((text.match(/startxref\s+(\d+)/) || [])[1]);
    const rows = [...text.slice(startxref).matchAll(/(\d{10}) (\d{5}) ([nf])/g)];
    return {
      header: text.slice(0, 8),
      box,
      objects: rows.length,
      resolved: rows.every((row, i) => row[3] === 'f' || text.startsWith(`${i} 0 obj`, Number(row[1]))),
      jpegStream: /\/Filter \/DCTDecode/.test(text),
      url: pdf.pdfDataURL(bytes).slice(0, 28),
      bytes: bytes.length,
    };
  });
  check('the print sheet PDF states its page size and its xref resolves',
    pdfShape.header === '%PDF-1.4' && Math.abs(pdfShape.box[0] - 595.28) < 1 &&
      Math.abs(pdfShape.box[1] - 841.89) < 1 && pdfShape.resolved && pdfShape.jpegStream &&
      pdfShape.url === 'data:application/pdf;base64,' && pdfShape.bytes > 5000,
    JSON.stringify({ ...pdfShape, url: undefined }));

  /* And the dialog actually writes them. */
  await page.click('[data-action="print-sheet"]');
  await page.waitForTimeout(400);
  const dialogFit = await page.$eval('#printFit', (node) => node.textContent);
  for (const button of await page.$$('#modalFoot .btn')) {
    if ((await button.textContent()) === 'Make sheets') { await button.click(); break; }
  }
  await page.waitForTimeout(6000);
  await page.screenshot({ path: 'smoke-print.png' });
  const sheetFiles = await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const data = await api.request('/api/list?path=exports/print').catch(() => ({ entries: [] }));
    return (data.entries || []).map((e) => ({ name: e.name, size: e.size }));
  });
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  check('the print dialog writes a sheet into the workspace',
    /cards per/.test(dialogFit) && sheetFiles.some((f) => /\.pdf$/.test(f.name) && f.size > 10000),
    JSON.stringify({ dialogFit, sheetFiles }));

  /* ---- card backs: duplex and gutterfold ------------------------------- */
  /* The geometry is the feature. A back has to land on the far side of the
     page centre line from its front, because that is what the sheet of paper
     does when the printer turns it over. */
  const duplex = await page.evaluate(async () => {
    const ps = await import('/js/core/printSheet.js');
    const base = { cardWidth: 750, cardHeight: 1050, cardDpi: 300, page: 'a4', dpi: 150, marginMm: 6 };
    const plain = ps.planSheet(base);
    const long = ps.planSheet({ ...base, backMode: 'duplex', flipEdge: 'long' });
    const short = ps.planSheet({ ...base, backMode: 'duplex', flipEdge: 'short' });
    const shifted = ps.planSheet({ ...base, backMode: 'duplex', flipEdge: 'long', shiftXMm: 2, shiftYMm: -1 });
    const mirrorsX = long.slots.every((slot, i) =>
      Math.abs(long.backSlots[i].left + slot.width - (long.pageWidth - slot.left)) < 0.01 &&
      Math.abs(long.backSlots[i].top - slot.top) < 0.01);
    const mirrorsY = short.slots.every((slot, i) =>
      Math.abs(short.backSlots[i].top + slot.height - (short.pageHeight - slot.top)) < 0.01 &&
      Math.abs(short.backSlots[i].left - slot.left) < 0.01);
    const mmX = 2 / 25.4 * 150;
    const mmY = -1 / 25.4 * 150;
    const shiftApplied =
      Math.abs(shifted.backSlots[0].left - (long.backSlots[0].left + mmX)) < 0.01 &&
      Math.abs(shifted.backSlots[0].top - (long.backSlots[0].top + mmY)) < 0.01;
    return {
      plainHasNoBacks: plain.backSlots === null,
      perPageUnchanged: long.perPage === plain.perPage,
      mirrorsX,
      mirrorsY,
      shiftApplied,
      // Rounding the page to whole pixels leaves the mirrored grid a fraction
      // of a pixel off the printed one; a millimetre is 6 pixels here.
      firstBackOverLastFront:
        Math.abs(long.backSlots[0].left - long.slots[long.cols - 1].left) < 1,
    };
  });
  check('a duplex back lands on the far side of the page from its front',
    duplex.plainHasNoBacks && duplex.perPageUnchanged && duplex.mirrorsX && duplex.mirrorsY &&
      duplex.shiftApplied && duplex.firstBackOverLastFront,
    JSON.stringify(duplex));

  const gutter = await page.evaluate(async () => {
    const ps = await import('/js/core/printSheet.js');
    const base = { cardWidth: 750, cardHeight: 1050, cardDpi: 300, page: 'a4', dpi: 150, marginMm: 6 };
    const plain = ps.planSheet(base);
    const fold = ps.planSheet({ ...base, backMode: 'gutterfold' });
    let refused = null;
    try { ps.planSheet({ ...base, cardHeight: 1800, backMode: 'gutterfold' }); }
    catch (err) { refused = err.message; }
    return {
      halfThePage: fold.perPage < plain.perPage && fold.rows < plain.rows && fold.cols === plain.cols,
      foldAtCentre: fold.foldY === fold.pageHeight / 2,
      rotated: fold.backRotated === true,
      frontsBelowFold: fold.slots.every((s) => s.top > fold.foldY),
      backsAboveFold: fold.backSlots.every((s) => s.top + s.height < fold.foldY),
      mirrorsFold: fold.slots.every((s, i) =>
        Math.abs(fold.backSlots[i].top + s.height - (fold.pageHeight - s.top)) < 0.01 &&
        Math.abs(fold.backSlots[i].left - s.left) < 0.01),
      refused,
    };
  });
  check('a gutterfold sheet puts the backs across the fold from the fronts',
    gutter.halfThePage && gutter.foldAtCentre && gutter.rotated && gutter.frontsBelowFold &&
      gutter.backsAboveFold && gutter.mirrorsFold && /half of/.test(gutter.refused || ''),
    JSON.stringify(gutter));

  /* Geometry can be right on paper and wrong on the page. Paint real sheets
     and read the pixels back: the wrong mirror, or a back printed the right
     way up on a folded sheet, is invisible in the source and obvious here. */
  const painted = await page.evaluate(async () => {
    const ps = await import('/js/core/printSheet.js');
    const swatch = (top, bottom = top) => {
      const c = document.createElement('canvas');
      c.width = 60; c.height = 84;
      const x = c.getContext('2d');
      x.fillStyle = top; x.fillRect(0, 0, 60, 42);
      x.fillStyle = bottom; x.fillRect(0, 42, 60, 42);
      return c.toDataURL('image/png');
    };
    const at = (canvas, x, y) => {
      const d = canvas.getContext('2d').getImageData(Math.round(x), Math.round(y), 1, 1).data;
      return `${d[0]},${d[1]},${d[2]}`;
    };

    const base = { cardWidth: 750, cardHeight: 1050, cardDpi: 300, page: 'a4', dpi: 150, marginMm: 6 };
    const plan = ps.planSheet({ ...base, backMode: 'duplex', flipEdge: 'long' });
    const fronts = await Promise.all(['#ff0000', '#00ff00', '#0000ff'].map((c) => ps.loadImage(swatch(c))));
    const backs = await Promise.all(['#00ffff', '#ff00ff', '#ffff00'].map((c) => ps.loadImage(swatch(c))));
    const pages = await ps.buildSheets(
      fronts.map((_, i) => swatch(['#ff0000', '#00ff00', '#0000ff'][i])),
      plan,
      { backs: ['#00ffff', '#ff00ff', '#ffff00'].map((c) => swatch(c)), guides: 'none', pageLabel: 'smoke' }
    );

    const front = pages[0].canvas;
    const back = pages[1].canvas;
    const mid = (slot) => [slot.left + slot.width / 2, slot.top + slot.height / 2];
    // Back 0 must sit exactly where front 2 sits, so the sheet turned over
    // puts each back behind its own card.
    const backOfFirst = at(back, ...mid(plan.slots[2]));
    const frontOfFirst = at(front, ...mid(plan.slots[0]));

    /* gutterfold: the back is printed upside down, so the half that was on
       top comes out at the bottom. */
    const foldPlan = ps.planSheet({ ...base, backMode: 'gutterfold' });
    const foldPages = await ps.buildSheets([swatch('#ff0000')], foldPlan, {
      backs: [swatch('#000080', '#ffffff')],
      guides: 'none',
    });
    const bs = foldPlan.backSlots[0];
    const foldTop = at(foldPages[0].canvas, bs.left + bs.width / 2, bs.top + bs.height * 0.15);
    const foldBottom = at(foldPages[0].canvas, bs.left + bs.width / 2, bs.top + bs.height * 0.85);

    return {
      pageCount: pages.length,
      sides: pages.map((p) => p.side).join(','),
      frontOfFirst,
      backOfFirst,
      emptyWhereBackIsNot: at(back, ...mid(plan.slots[6])),
      foldPages: foldPages.length,
      foldTop,
      foldBottom,
    };
  });
  check('a printed back sits behind its own card, and a folded one upside down',
    painted.pageCount === 2 && painted.sides === 'front,back' &&
      painted.frontOfFirst === '255,0,0' && painted.backOfFirst === '0,255,255' &&
      painted.emptyWhereBackIsNot === '255,255,255' &&
      painted.foldPages === 1 && painted.foldTop === '255,255,255' && painted.foldBottom === '0,0,128',
    JSON.stringify(painted));

  const pairing = await page.evaluate(async () => {
    const ps = await import('/js/core/printSheet.js');
    const errors = [];
    const grab = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };
    errors.push(grab(() => ps.pairBacks([], 4)));
    errors.push(grab(() => ps.pairBacks(['a', 'b'], 4)));
    return {
      oneForAll: ps.pairBacks(['back.png'], 4),
      onePerCard: ps.pairBacks(['a', 'b', 'c'], 3).join(''),
      errors,
    };
  });
  check('card backs pair one for the set, or one per card, or not at all',
    pairing.oneForAll.length === 4 && pairing.oneForAll.every((u) => u === 'back.png') &&
      pairing.onePerCard === 'abc' && /single-sided/.test(pairing.errors[0] || '') &&
      /2 backs for 4 cards/.test(pairing.errors[1] || ''),
    JSON.stringify(pairing));

  /* And the dialog drives all of it. */
  await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const c = document.createElement('canvas');
    c.width = 750; c.height = 1050;
    const x = c.getContext('2d');
    x.fillStyle = '#204080'; x.fillRect(0, 0, 750, 1050);
    await api.exportImage({
      filename: 'smoke-back.png', dataURL: c.toDataURL('image/png'),
      folder: 'smoke-backs', overwrite: true,
    });
  });
  await page.click('[data-action="print-sheet"]');
  await page.waitForTimeout(500);
  await page.selectOption('#printBackMode', 'duplex');
  await page.selectOption('#printBackFolder', 'exports/smoke-backs');
  await page.selectOption('#printFormat', 'png');
  await page.fill('#printCopies', '2');
  const duplexFit = await page.$eval('#printFit', (node) => node.textContent);
  for (const button of await page.$$('#modalFoot .btn')) {
    if ((await button.textContent()) === 'Make sheets') { await button.click(); break; }
  }
  await page.waitForTimeout(7000);
  await page.screenshot({ path: 'smoke-duplex.png' });
  const duplexStatus = await page.$eval('#printStatus', (node) => node.textContent);
  const duplexFiles = await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const data = await api.request('/api/list?path=exports/print').catch(() => ({ entries: [] }));
    return (data.entries || []).map((e) => e.name);
  });
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  check('the print dialog writes a front page and a back page',
    /double-sided/.test(duplexFit) && /fronts and backs interleaved/.test(duplexStatus) &&
      duplexFiles.some((n) => /-sheet-01(-\d+)?\.png$/.test(n)) &&
      duplexFiles.some((n) => /-sheet-01-back(-\d+)?\.png$/.test(n)),
    JSON.stringify({ duplexFit, duplexStatus, duplexFiles: duplexFiles.slice(0, 6) }));

  /* ---- per-card quantities --------------------------------------------- */
  /* A deck is four of one card and one of another. The counting is arithmetic,
     so it is checked as arithmetic first: what a spreadsheet cell may hold,
     what a manifest may claim, and the ceiling that stops a mistyped count
     from trying to lay out a million cards. */
  const deckMath = await page.evaluate(async () => {
    const ps = await import('/js/core/printSheet.js');
    const refusal = (fn) => { try { fn(); return null; } catch (err) { return err.message; } };
    return {
      expanded: ps.expandByQuantity(['a', 'b', 'c'], [3, 1, 2]).join(''),
      noCounts: ps.expandByQuantity(['a', 'b'], null).join(''),
      cells: [ps.readQuantity(''), ps.readQuantity('x'), ps.readQuantity('0'),
        ps.readQuantity('-4'), ps.readQuantity('2.7'), ps.readQuantity(4)].join(','),
      // A manifest may only name a file in the folder it was found in.
      strippedPath: ps.parseDeck({
        format: 'tcgforge.deck',
        cards: [{ file: '../../launch.py', qty: 2 }],
      })[0].file,
      refused: [
        refusal(() => ps.parseDeck({ format: 'not-a-deck', cards: [{ file: 'a.png' }] })),
        refusal(() => ps.parseDeck({ format: 'tcgforge.deck', cards: [] })),
        refusal(() => ps.expandByQuantity(['a', 'b', 'c'], [9999, 9999, 9999])),
      ],
    };
  });
  check('a deck list counts copies, and refuses what it cannot count',
    deckMath.expanded === 'aaabcc' && deckMath.noCounts === 'ab' &&
      deckMath.cells === '1,1,1,1,2,4' && deckMath.strippedPath === 'launch.py' &&
      deckMath.refused.every(Boolean) && /2000/.test(deckMath.refused[2]),
    JSON.stringify(deckMath));

  /* The count has to reach the paper. Three designs in three colours, laid out
     from a deck list, must appear on the sheet as many times as the list says
     — read back off the page, not off a number that agrees with itself. */
  const deckSheet = await page.evaluate(async () => {
    const ps = await import('/js/core/printSheet.js');
    const swatch = (colour) => {
      const canvas = document.createElement('canvas');
      canvas.width = 100;
      canvas.height = 140;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = colour;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/png');
    };
    const designs = [swatch('#ff0000'), swatch('#00ff00'), swatch('#0000ff')];
    const urls = ps.expandByQuantity(designs, [3, 1, 2]);
    const plan = ps.planSheet({ cardWidth: 750, cardHeight: 1050, cardDpi: 300, dpi: 150 });
    const pages = await ps.buildSheets(urls, plan, { guides: 'none' });
    const ctx = pages[0].canvas.getContext('2d');
    const counts = {};
    for (const slot of plan.slots) {
      const px = ctx.getImageData(
        Math.round(slot.left + slot.width / 2),
        Math.round(slot.top + slot.height / 2), 1, 1).data;
      const key = `${px[0]},${px[1]},${px[2]}`;
      counts[key] = (counts[key] || 0) + 1;
    }
    return { cards: urls.length, pages: pages.length, perPage: plan.perPage, counts };
  });
  check('a deck prints as many of each card as the list asks for',
    deckSheet.cards === 6 && deckSheet.pages === 1 && deckSheet.perPage === 9 &&
      deckSheet.counts['255,0,0'] === 3 && deckSheet.counts['0,255,0'] === 1 &&
      deckSheet.counts['0,0,255'] === 2 && deckSheet.counts['255,255,255'] === 3,
    JSON.stringify(deckSheet));

  /* A run with a quantity column renders each design once and writes the
     counts beside the images — one file per design, not one per copy. */
  const deckWrite = await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const batch = await import('/js/core/batch.js');
    const templates = await import('/js/core/templates.js');
    await templates.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    const result = await batch.runBatch({
      rows: [
        { title: 'Smoke Triple', qty: '3' },
        { title: 'Smoke Single', qty: '' },   // an empty cell is one, not none
        { title: 'Smoke Double', qty: '2' },
      ],
      mapping: { title: 'title' },
      options: { multiplier: 1, pattern: '{title}', subfolder: 'smoke-deck', qtyColumn: 'qty' },
    });
    const listing = await api.request('/api/list?path=exports/smoke-deck');
    // A missing list is this check's own failure, not a reason to abandon the run.
    const deck = await api.readJSON('exports/smoke-deck/deck.json').catch(() => null);
    return {
      guessed: batch.guessQtyColumn(['title', 'Qty', 'art']),
      noColumn: batch.guessQtyColumn(['title', 'art']),
      rendered: result.rendered.length,
      deckPath: result.deckPath,
      images: (listing.entries || []).filter((e) => /\.png$/.test(e.name)).length,
      counts: (deck?.cards || []).map((card) => card.qty).join(','),
      total: deck?.total ?? null,
    };
  });
  check('a batch run records how many of each card the deck wants',
    deckWrite.rendered === 3 && deckWrite.guessed === 'Qty' && deckWrite.noColumn === '' &&
      deckWrite.deckPath === 'exports/smoke-deck/deck.json' &&
      deckWrite.counts === '3,1,2' && deckWrite.total === 6 && deckWrite.images === 3,
    JSON.stringify(deckWrite));

  /* And the dialog finds that list on its own, without being told. */
  await page.click('[data-action="print-sheet"]');
  await page.waitForTimeout(500);
  await page.selectOption('#printSource', 'folder');
  await page.selectOption('#printFolder', 'exports/smoke-deck');
  await page.waitForTimeout(600);
  const deckHint = await page.$eval('#printDeckHint', (node) => node.textContent);
  const deckToggle = await page.$eval('#printUseQty', (node) => node.checked && !node.disabled);
  const pressPreview = async () => {
    for (const button of await page.$$('#modalFoot .btn')) {
      if ((await button.textContent()) === 'Preview') { await button.click(); break; }
    }
    await page.waitForTimeout(3500);
    return page.$eval('#printStatus', (node) => node.textContent);
  };
  const deckStatus = await pressPreview();
  await page.screenshot({ path: 'smoke-deck.png' });
  // Set rather than click: with no list found the box is disabled, and this
  // check has to report that as a failure instead of stalling on it.
  await page.$eval('#printUseQty', (node) => { node.checked = false; });
  const plainStatus = await pressPreview();
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  check('the print dialog finds the deck list and lays the copies out',
    /6 cards/.test(deckHint) && /3 designs/.test(deckHint) && deckToggle &&
      /6 cards from 3 designs/.test(deckStatus) &&
      /3 cards/.test(plainStatus) && !/designs/.test(plainStatus),
    JSON.stringify({ deckHint, deckToggle, deckStatus, plainStatus }));

  /* ---- bug guards ------------------------------------------------------ */
  /* A batch that cannot put the canvas back must still hand the history lock
     over, or undo and redo are dead for the rest of the session and nothing
     on screen says why. */
  const batchLock = await page.evaluate(async () => {
    const { history, editor } = window.TCGForge;
    const batch = await import('/js/core/batch.js');
    const real = editor.loadJSON.bind(editor);
    let calls = 0;
    editor.loadJSON = async (json) => {
      calls += 1;
      if (calls >= 2) throw new Error('simulated restore failure');
      return real(json);
    };
    try {
      await batch.runBatch({
        rows: [{ title: 'Lock probe' }], mapping: { title: 'title' },
        options: { toWorkspace: false },
      });
    } catch { /* the restore failure is the point */ }
    editor.loadJSON = real;
    const locked = history.locked;
    const depthBefore = history.status().depth;
    editor.insert('rect');
    await new Promise((r) => setTimeout(r, 700));
    const depthAfter = history.status().depth;
    editor.remove(editor.objects().slice(-1));
    history.locked = false;
    return { locked, depthBefore, depthAfter, stillRecording: depthAfter > depthBefore };
  });
  check('a batch that fails to restore still hands back the history lock',
    batchLock.locked === false && batchLock.stillRecording, JSON.stringify(batchLock));

  /* Opening a project replaces the canvas as completely as New does. */
  const openGuard = await page.evaluate(async () => {
    const { state, editor } = window.TCGForge;
    state.setDirty(true);
    const layersBefore = editor.objects().length;
    document.querySelector('[data-action="open-project"]').click();
    await new Promise((r) => setTimeout(r, 400));
    const title = document.querySelector('#modalTitle').textContent;
    // Cancel, and nothing may have happened to the card.
    const cancel = [...document.querySelectorAll('#modalFoot .btn')]
      .find((b) => b.textContent === 'Cancel');
    cancel?.click();
    await new Promise((r) => setTimeout(r, 300));
    return {
      title,
      asked: /unsaved|Open another/i.test(title),
      closed: document.querySelector('#modalRoot').hidden,
      layersKept: editor.objects().length === layersBefore,
    };
  });
  check('opening a project asks before discarding unsaved work',
    openGuard.asked && openGuard.closed && openGuard.layersKept, JSON.stringify(openGuard));

  /* A panel field owns its own undo stack while the caret is in it. */
  const fieldUndo = await page.evaluate(async () => {
    const { editor, history, state } = window.TCGForge;
    state.setDirty(false);
    const input = document.querySelector('#fieldForm input[type="text"]');
    if (!input) return { skipped: true };
    const slot = input.id.replace(/^ff_/, '');
    input.focus();
    input.value = 'Undo probe';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 600));
    const indexBefore = history.status().index;
    const event = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    await new Promise((r) => setTimeout(r, 600));
    return {
      hijacked: event.defaultPrevented,
      indexBefore,
      indexAfter: history.status().index,
      textKept: editor.findBySlot(slot)[0]?.text === 'Undo probe',
    };
  });
  check('undo inside a card field is left to the field',
    fieldUndo.hijacked === false && fieldUndo.indexAfter === fieldUndo.indexBefore && fieldUndo.textKept,
    JSON.stringify(fieldUndo));

  /* The library feeds the canvas, and the canvas feeds the project file. */
  const offlineImport = await page.evaluate(async () => {
    const { assets, api } = window.TCGForge;
    const was = api.online;
    api.online = false;
    const c = document.createElement('canvas');
    c.width = 4; c.height = 4;
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    const file = new File([blob], 'offline-probe.png', { type: 'image/png' });
    const imported = await assets.importFiles([file], 'art');
    api.online = was;
    const entry = (assets.index.art || []).find((i) => i.file === 'offline-probe.png');
    assets.index.art = (assets.index.art || []).filter((i) => i.file !== 'offline-probe.png');
    return {
      returned: String(imported[0]?.url || '').slice(0, 11),
      indexed: String(entry?.url || '').slice(0, 11),
    };
  });
  check('an import without the backend keeps the picture, not a blob URL',
    offlineImport.returned === 'data:image/' && offlineImport.indexed === 'data:image/',
    JSON.stringify(offlineImport));

  /* Loading a template must not leave Save aimed at the project that was open.
     The top bar has already swapped to the template's name, so an overwrite
     there is silent, total, and impossible to see coming. */
  const templateTarget = await page.evaluate(async () => {
    const { state, api } = window.TCGForge;
    const project = await import('/js/core/project.js');
    const templates = await import('/js/core/templates.js');
    state.project.path = null;
    const victim = await project.saveProject({ name: 'Smoke Victim' });
    const before = (await api.readJSON(victim.path)).name;

    const list = await api.listTemplates();
    await templates.applyTemplate(await api.readJSON(list[0].path));
    const pathAfter = state.project.path;

    const saved = await project.saveProject({});          // the user presses Ctrl+S
    const after = (await api.readJSON(victim.path)).name;
    await api.trash(victim.path).catch(() => {});
    if (saved.path !== victim.path) await api.trash(saved.path).catch(() => {});
    return { victim: victim.path, pathAfter, savedTo: saved.path, before, after };
  });
  check('loading a template does not aim Save at the project that was open',
    templateTarget.pathAfter === null && templateTarget.savedTo !== templateTarget.victim &&
      templateTarget.after === templateTarget.before,
    JSON.stringify(templateTarget));

  /* The batch dialog keeps its spreadsheet between openings. A reopened dialog
     that does not show it looks empty while Render set still holds every row,
     mapped onto slots this card may no longer have. */
  const batchReopen = await page.evaluate(async () => {
    const dialogs = await import('/js/ui/dialogs.js');
    const panel = await import('/js/ui/batchPanel.js');
    const { api } = window.TCGForge;
    const csv = (await api.request('/api/read?path=batch/sample-set.csv')).content;
    const readBack = () => ({
      summary: document.querySelector('#batchSummary').textContent,
      rows: document.querySelectorAll('#modalBody .map-row').length,
      qty: document.querySelector('#batchQtyColumn')?.value,
    });

    panel.openBatchDialog();
    await new Promise((r) => setTimeout(r, 250));
    const input = document.querySelector('#modalBody input[type=file]');
    const transfer = new DataTransfer();
    transfer.items.add(new File([csv], 'sample-set.csv', { type: 'text/csv' }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change'));
    await new Promise((r) => setTimeout(r, 700));
    const loaded = readBack();

    dialogs.closeModal();
    panel.openBatchDialog();
    await new Promise((r) => setTimeout(r, 500));
    const reopened = readBack();
    dialogs.closeModal();
    return { loaded, reopened };
  });
  check('a reopened batch dialog shows the spreadsheet it still holds',
    /6 rows/.test(batchReopen.loaded.summary) && batchReopen.loaded.rows > 0 &&
      batchReopen.loaded.qty === 'qty' &&
      batchReopen.reopened.summary === batchReopen.loaded.summary &&
      batchReopen.reopened.rows === batchReopen.loaded.rows &&
      batchReopen.reopened.qty === 'qty',
    JSON.stringify(batchReopen));

  /* ---- layers that follow a field -------------------------------------- */
  /* The Classic Spell cost gem carries tcgShowIf: 'cost'. Emptying the field
     has to take the gem off the rendered card — read the pixel, not the flag —
     and the rule has to survive a save and reload. */
  const showIf = await page.evaluate(async () => {
    const { api, editor } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const p = await import('/js/core/project.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    const gem = () => editor.objects().find((o) => o.tcgName === 'Cost gem');
    // Sample the gem's rim, clear of the digit painted over its middle.
    const pixelAtGem = async () => {
      const g = gem();
      const url = editor.toDataURL({ multiplier: 1 });
      const img = new Image();
      await new Promise((r) => { img.onload = r; img.src = url; });
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const x = Math.round(g.left + g.radius);
      const y = Math.round(g.top + g.radius * 0.35);
      return Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3)).join(',');
    };

    const filledPixel = await pixelAtGem();
    t.setFieldText('cost', '');
    const emptyVisible = gem().visible;
    const emptyPixel = await pixelAtGem();
    t.setFieldText('cost', '   ');
    const blankVisible = gem().visible;
    t.setFieldText('cost', '7');
    const refilledVisible = gem().visible;

    // "!cost" is the other way round.
    const probe = editor.insert('rect');
    probe.set('tcgShowIf', '!cost');
    editor.touch();
    const negatedWhileFilled = probe.visible;
    t.setFieldText('cost', '');
    const negatedWhileEmpty = probe.visible;
    editor.remove(probe);

    const saved = await p.serializeProject({ embed: false });
    await p.applyProject(saved);
    const reloaded = gem();
    return {
      filledPixel, emptyPixel, emptyVisible, blankVisible, refilledVisible,
      negatedWhileFilled, negatedWhileEmpty,
      reloadedRule: reloaded?.tcgShowIf, reloadedVisible: reloaded?.visible,
    };
  });
  check('a layer tied to a field leaves the card when the field is empty',
    showIf.emptyVisible === false && showIf.blankVisible === false &&
      showIf.refilledVisible === true && showIf.filledPixel !== showIf.emptyPixel &&
      showIf.negatedWhileFilled === false && showIf.negatedWhileEmpty === true &&
      showIf.reloadedRule === 'cost' && showIf.reloadedVisible === false,
    JSON.stringify(showIf));

  /* A batch run decides per card: the sorcery with no stats loses its plate,
     the creature beside it keeps one, and the canvas comes back as it was. */
  const showIfBatch = await page.evaluate(async () => {
    const { api, editor } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const b = await import('/js/core/batch.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    const plate = editor.objects().find((o) => o.tcgName === 'Stats plate');
    // The plate's gold rim, clear of the text painted inside it.
    const at = { x: Math.round(plate.left + 20), y: Math.round(plate.top + 1) };
    const res = await b.runBatch({
      rows: [{ title: 'Beast', stats: '3 / 3' }, { title: 'Spell', stats: '' }],
      mapping: { title: 'title', stats: 'stats' },
      options: { multiplier: 1, pattern: '{n:3}', subfolder: 'smoke-showif' },
    });
    const sample = async (path) => {
      if (!path) return null;
      const img = new Image();
      await new Promise((r, j) => { img.onload = r; img.onerror = j; img.src = `/files/${path}?t=${Date.now()}`; })
        .catch(() => null);
      if (!img.width) return null;
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return Array.from(ctx.getImageData(at.x, at.y, 1, 1).data.slice(0, 3));
    };
    const withStats = await sample(res.rendered[0]?.path);
    const without = await sample(res.rendered[1]?.path);
    return {
      rendered: res.rendered.length,
      withStats, without,
      plateAfterRun: editor.objects().find((o) => o.tcgName === 'Stats plate')?.visible,
    };
  });
  const brightness = (rgb) => (rgb ? rgb[0] + rgb[1] + rgb[2] : -1);
  check('a batch run drops the ornament only from the card whose cell is blank',
    showIfBatch.rendered === 2 && showIfBatch.withStats && showIfBatch.without &&
      brightness(showIfBatch.withStats) - brightness(showIfBatch.without) > 150 &&
      showIfBatch.plateAfterRun === true,
    JSON.stringify(showIfBatch));

  /* The control lives in Properties → Layer, offers every field both ways
     round, and takes the Visible box away while it is in charge. */
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.select(editor.objects().find((o) => o.tcgName === 'Cost gem'));
  });
  await page.waitForTimeout(150);
  const showIfUI = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const select = document.querySelector('#pShowIf');
    const options = Array.from(select.options).map((o) => o.value);
    const value = select.value;
    const visibleLocked = document.querySelector('#pVisible').disabled;
    const badge = Array.from(document.querySelectorAll('#layerList .layer-cond')).map((n) => n.textContent);
    const t = await import('/js/core/templates.js');
    t.setFieldText('cost', '');
    select.value = '';
    select.dispatchEvent(new Event('change'));
    const gem = editor.objects().find((o) => o.tcgName === 'Cost gem');
    return {
      options: options.filter((o) => /cost/.test(o)),
      value, visibleLocked, badge,
      clearedRule: gem.tcgShowIf ?? null,
      shownAgain: gem.visible,
    };
  });
  check('the properties panel sets the condition and the layer list shows it',
    showIfUI.options.includes('cost') && showIfUI.options.includes('!cost') &&
      showIfUI.value === 'cost' && showIfUI.visibleLocked === true &&
      showIfUI.badge.includes('if cost') &&
      showIfUI.clearedRule === null && showIfUI.shownAgain === true,
    JSON.stringify(showIfUI));

  /* ---- 0.6.0 bug guards ------------------------------------------------ */
  /* A dialog's buttons are not typing targets, so the editor's own keys used
     to reach straight past it: Delete removed the selected layer. */
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.select(editor.objects().find((o) => o.selectable !== false));
  });
  const behindBefore = await page.evaluate(() => {
    const o = window.TCGForge.editor.active();
    return { count: window.TCGForge.editor.objects().length, left: Math.round(o.left) };
  });
  await page.evaluate(async () => (await import('/js/ui/toolbar.js')).openShortcuts());
  await page.waitForTimeout(150);
  await page.keyboard.press('Delete');
  await page.keyboard.press('ArrowRight');
  const behindAfter = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    return {
      count: editor.objects().length,
      left: Math.round(editor.active()?.left ?? -1),
      dialogOpen: !document.querySelector('#modalRoot').hidden,
    };
  });
  await page.keyboard.press('Escape');
  check('keys pressed in a dialog do not reach the layers behind it',
    behindAfter.dialogOpen && behindAfter.count === behindBefore.count &&
      behindAfter.left === behindBefore.left,
    JSON.stringify({ behindBefore, behindAfter }));

  /* Members of a multi-layer selection hold coordinates relative to the
     selection, and clones taken from them landed far off the card. */
  const multiClone = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const a = editor.insert('rect');
    a.set({ left: 100, top: 100 }); a.setCoords();
    const b = editor.insert('ellipse');
    b.set({ left: 400, top: 600 }); b.setCoords();
    const where = (list) => {
      editor.canvas.discardActiveObject();
      return list.map((o) => [Math.round(o.getBoundingRect().left), Math.round(o.getBoundingRect().top)]);
    };
    editor.select([a, b]);
    const n = editor.objects().length;
    await editor.duplicate();
    const dup = where(editor.objects().slice(n));
    editor.select([a, b]);
    await editor.copy();
    await editor.paste();
    const pasted = where(editor.objects().slice(-2));
    const originals = where([a, b]);
    editor.remove(editor.objects().slice(n - 2));
    return { originals, dup, pasted };
  });
  const near = (p, q, d) => Math.abs(p[0] - q[0] - d) <= 2 && Math.abs(p[1] - q[1] - d) <= 2;
  check('a duplicated or pasted multi-layer selection lands beside the originals',
    near(multiClone.dup[0], multiClone.originals[0], 24) && near(multiClone.dup[1], multiClone.originals[1], 24) &&
      near(multiClone.pasted[0], multiClone.originals[0], 28) && near(multiClone.pasted[1], multiClone.originals[1], 28),
    JSON.stringify(multiClone));

  /* Grouped artwork used to keep the absolute URL the browser resolved — the
     port baked in — and was left out when a project embedded its images. */
  const grouped = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const p = await import('/js/core/project.js');
    const img = await editor.addImage('/files/assets/icons/star.svg', { assetPath: 'assets/icons/star.svg' });
    const r = editor.insert('rect');
    editor.select([img, r]);
    editor.toggleGroup();
    const group = editor.active();
    const inner = async (embed) => {
      const data = await p.serializeProject({ embed });
      const g = data.canvas.objects.find((o) => String(o.type).toLowerCase() === 'group');
      return g?.objects.find((o) => String(o.type).toLowerCase() === 'image')?.src || '';
    };
    const plain = await inner(false);
    const embedded = await inner(true);
    editor.remove(group);
    return { plain, embedded: embedded.slice(0, 26) };
  });
  check('grouped artwork is saved by workspace path, and embedded when asked',
    grouped.plain === '/files/assets/icons/star.svg' && grouped.embedded.startsWith('data:image/'),
    JSON.stringify(grouped));

  /* Batch exports overwrite on purpose, so two rows filling the pattern the
     same way used to write one file twice and lose the first card. */
  const collide = await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const b = await import('/js/core/batch.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    const res = await b.runBatch({
      rows: [{ title: 'Goblin', qty: '2' }, { title: 'Goblin', qty: '3' }, { title: 'Elf', qty: '1' }],
      mapping: { title: 'title' },
      options: { multiplier: 1, pattern: '{title}', subfolder: 'smoke-collide', qtyColumn: 'qty' },
    });
    const listing = await api.request('/api/list?path=exports/smoke-collide').catch(() => ({ entries: [] }));
    const deck = await api.readJSON('exports/smoke-collide/deck.json').catch(() => null);
    return {
      files: listing.entries.map((e) => e.name).filter((n) => n.endsWith('.png')).sort(),
      deck: (deck?.cards || []).map((c) => `${c.file}×${c.qty}`),
    };
  });
  check('two rows that fill the pattern alike both survive a batch run',
    collide.files.join() === 'elf.png,goblin-2.png,goblin.png' &&
      collide.deck.join() === 'goblin.png×2,goblin-2.png×3,elf.png×1',
    JSON.stringify(collide));

  /* The preview told you the default pattern's name whatever you had typed. */
  const previewName = await page.evaluate(async () => {
    const dialogs = await import('/js/ui/dialogs.js');
    const panel = await import('/js/ui/batchPanel.js');
    panel.openBatchDialog();
    await new Promise((r) => setTimeout(r, 300));
    const pattern = document.querySelector('#batchPattern');
    pattern.value = '{title}-proof';
    document.querySelector('#batchPreview').click();
    await new Promise((r) => setTimeout(r, 1500));
    const status = document.querySelector('#batchStatus')?.textContent || '';
    dialogs.closeModal();
    return status;
  });
  check('the batch preview names the file the pattern will actually write',
    /→ ember-wyrm-proof$/.test(previewName), previewName);

  /* The workspace root is not a file. A write to "." put its temporary file
     beside the workspace folder, outside the sandbox. */
  const rootWrite = await rawRequest({
    method: 'POST',
    path: '/api/write',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: '.', content: 'x' }),
  });
  const rootTrash = await rawRequest({
    method: 'POST',
    path: '/api/trash',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: './' }),
  });
  const rootList = await rawRequest({ path: '/api/list?path=.' });
  check('the workspace root cannot be written over or thrown away',
    rootWrite.status === 400 && rootTrash.status === 400 && rootList.status === 200,
    `write ${rootWrite.status}, trash ${rootTrash.status}, list ${rootList.status}`);

  /* Collapsed panels are remembered between sessions, so a header the
     keyboard cannot reach is a panel a keyboard user can never open. */
  const head = page.locator('.panel[data-panel] .panel-head').first();
  await head.focus().catch(() => {});
  const headBefore = await page.evaluate(() => {
    const h = document.querySelector('.panel[data-panel] .panel-head');
    return { focused: document.activeElement === h, expanded: h.getAttribute('aria-expanded'),
      collapsed: h.closest('.panel').classList.contains('collapsed') };
  });
  await page.keyboard.press('Enter');
  const headAfter = await page.evaluate(() => {
    const h = document.querySelector('.panel[data-panel] .panel-head');
    return { expanded: h.getAttribute('aria-expanded'),
      collapsed: h.closest('.panel').classList.contains('collapsed') };
  });
  if (headAfter.collapsed !== headBefore.collapsed) await page.keyboard.press('Enter');
  check('panel headers open and close from the keyboard',
    headBefore.focused && headAfter.collapsed !== headBefore.collapsed &&
      headAfter.expanded === String(!headAfter.collapsed),
    JSON.stringify({ headBefore, headAfter }));

  /* ---- 0.7.0 bug guards ------------------------------------------------- */

  /* An edit made less than a debounce before Ctrl+Z was not on the stack yet,
     so undo stepped back past it and it could never be redone. Real keys. */
  const fastUndo = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const r = editor.insert('rect');
    r.set({ left: 100, top: 100 }); r.setCoords(); editor.touch();
    editor.select(r);
    await new Promise((res) => setTimeout(res, 500));
    window.__fastUndo = r;
    return r.left;
  });
  await page.mouse.move(5, 5);
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(500);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(150);
  const fastUndoAfter = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const tcgId = window.__fastUndo.tcgId;
    return editor.objects().find((o) => o.tcgId === tcgId)?.left;
  });
  await page.keyboard.press('Control+Shift+z');
  await page.waitForTimeout(150);
  const fastRedo = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const obj = editor.objects().find((o) => o.tcgId === window.__fastUndo.tcgId);
    const left = obj?.left;
    if (obj) editor.remove(obj);
    return left;
  });
  check('undo straight after an edit steps back one edit, and redo brings it back',
    fastUndoAfter === fastUndo + 1 && fastRedo === fastUndo + 2,
    JSON.stringify({ start: fastUndo, afterUndo: fastUndoAfter, afterRedo: fastRedo }));

  /* A preview or a run writes into the slots, then puts the canvas back; the
     project it started from was saved and still is. */
  const batchDirty = await page.evaluate(async () => {
    try {
      const { state } = window.TCGForge;
      const batch = await import('/js/core/batch.js');
      const p = await import('/js/core/project.js');
      await p.saveProject({ name: 'Smoke Clean', path: null });
      const saved = state.dirty;
      await batch.renderRow({ title: 'Preview Only' }, { title: 'title' });
      const afterPreview = state.dirty;
      await batch.runBatch({ rows: [{ title: 'A' }], mapping: { title: 'title' }, options: { subfolder: 'smoke-clean' } });
      return { saved, afterPreview, afterRun: state.dirty };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a batch preview or run leaves a saved project saved',
    batchDirty.saved === false && batchDirty.afterPreview === false && batchDirty.afterRun === false,
    JSON.stringify(batchDirty));

  /* A project that cannot open (an image it names has gone) used to resize and
     rename the card behind the error and leave it marked saved, so the next
     Save wrote that over the project that was open. */
  const brokenOpen = await page.evaluate(async () => {
    try {
      const { state, editor, api } = window.TCGForge;
      const p = await import('/js/core/project.js');
      await p.saveProject({ name: 'Smoke Keeper', path: null });
      const keeper = state.project.path;
      const layers = editor.objects().length;
      await api.writeJSON('projects/smoke-broken.json', {
        format: 'tcgforge.project', version: 1, name: 'Broken One', templateId: 'other',
        card: { width: 500, height: 500, dpi: 150, radius: 0, background: '#ff0000', preset: 'square' },
        fields: [],
        canvas: { objects: [{ type: 'Image', src: '/files/assets/art/smoke-gone.png', tcgAsset: 'assets/art/smoke-gone.png', width: 10, height: 10 }] },
      });
      let error = null;
      await p.openProjectPath('projects/smoke-broken.json').catch((e) => { error = e.message; });
      const after = { name: state.project.name, width: state.card.width, path: state.project.path,
        dirty: state.dirty, layers: editor.objects().length, canvasWidth: editor.canvas.getWidth() / editor.zoom };
      await p.saveProject({});
      const written = await api.readJSON(keeper).catch(() => null);
      await api.trash('projects/smoke-broken.json').catch(() => {});
      return { error: !!error, keeper, layers, after, writtenName: written?.name, writtenWidth: written?.card?.width };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a project that fails to open leaves the open card exactly as it was',
    brokenOpen.error === true && brokenOpen.after?.name === 'Smoke Keeper' && brokenOpen.after.width === 750 &&
      brokenOpen.after.path === brokenOpen.keeper && brokenOpen.after.dirty === false &&
      brokenOpen.after.layers === brokenOpen.layers && Math.abs(brokenOpen.after.canvasWidth - 750) < 2 &&
      brokenOpen.writtenName === 'Smoke Keeper' && brokenOpen.writtenWidth === 750,
    JSON.stringify(brokenOpen));

  /* The size box raised the font; the next keystroke in the text put it back. */
  const fitSize = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const t = editor.insert('text');
    // A box with room to spare, so the fit has no reason to shrink anything
    // and whatever size the text ends at is the cap's doing.
    t.set({ text: 'Hi', tcgFitHeight: 600 });
    editor.select(t);
    const auto = document.getElementById('pAutoFit');
    auto.checked = true;
    auto.dispatchEvent(new Event('change', { bubbles: true }));
    const size = document.getElementById('pFontSize');
    size.value = String(Math.round(t.fontSize) + 6);
    size.dispatchEvent(new Event('input', { bubbles: true }));
    const asked = Number(size.value);
    const text = document.getElementById('pText');
    text.value = 'Hi!';
    text.dispatchEvent(new Event('input', { bubbles: true }));
    const result = { asked, afterEdit: t.fontSize, cap: t.tcgFitSize };
    editor.remove(t);
    return result;
  });
  check('a font size set on an auto-fit layer survives the next edit of its text',
    fitSize.afterEdit === fitSize.asked && fitSize.cap === fitSize.asked, JSON.stringify(fitSize));

  /* Replacing a big picture with a small one kept the old scale, so the new
     one landed at a fraction of the room the old one took. */
  const replaceBefore = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const c = document.createElement('canvas');
    c.width = 3000; c.height = 2000;
    c.getContext('2d').fillRect(0, 0, 3000, 2000);
    const img = await editor.addImage(c.toDataURL('image/png'), { tcgName: 'Smoke big' });
    editor.select(img);
    window.__replaceTarget = img;
    return { w: Math.round(img.getScaledWidth()), h: Math.round(img.getScaledHeight()) };
  });
  const smallPng = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 400; c.height = 400;
    c.getContext('2d').fillRect(0, 0, 400, 400);
    return c.toDataURL('image/png').split(',')[1];
  });
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null),
    page.click('[data-action="img-replace"]').catch(() => null),
  ]);
  if (chooser) {
    await chooser.setFiles({ name: 'smoke-small.png', mimeType: 'image/png', buffer: Buffer.from(smallPng, 'base64') });
  }
  await page.waitForTimeout(800);
  const replaceAfter = await page.evaluate(async () => {
    const { editor, api } = window.TCGForge;
    const img = window.__replaceTarget;
    const out = { w: Math.round(img.getScaledWidth()), h: Math.round(img.getScaledHeight()), natural: img.width, asset: img.tcgAsset };
    editor.remove(img);
    if (img.tcgAsset) await api.trash(img.tcgAsset).catch(() => {});
    return out;
  });
  check('a replaced picture takes the room the old one had',
    !!chooser && replaceAfter.natural === 400 && replaceAfter.h === replaceBefore.h && replaceAfter.w === replaceBefore.h,
    JSON.stringify({ before: replaceBefore, after: replaceAfter }));

  /* Changing from one back mode to another re-ticked sheet numbering that the
     user had just unticked. */
  await page.keyboard.press('Control+p');
  await page.waitForSelector('#printBackMode');
  await page.selectOption('#printBackMode', 'duplex');
  const labelsOn = await page.isChecked('#printPageLabels');
  await page.evaluate(() => {
    const box = document.getElementById('printPageLabels');
    box.checked = false;
    box.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.selectOption('#printBackMode', 'gutterfold');
  const labelsKept = await page.isChecked('#printPageLabels');
  await page.keyboard.press('Escape');
  check('sheet numbering stays off when switching between back modes',
    labelsOn === true && labelsKept === false, JSON.stringify({ labelsOn, labelsKept }));

  /* ---- multi-card projects --------------------------------------------- */

  /* A project from before 0.7.0 is one card, opens as one, and is not
     rewritten on disk until it is saved. */
  const v1 = await page.evaluate(async () => {
    try {
      const { state, api, editor } = window.TCGForge;
      const p = await import('/js/core/project.js');
      const cards = await import('/js/core/cards.js');
      const tpl = await api.readJSON('templates/classic-spell.json');
      const legacy = { format: 'tcgforge.project', version: 1, name: 'Smoke Legacy', templateId: 'classic-spell',
        card: tpl.card, fields: tpl.fields, canvas: tpl.canvas, meta: { app: 'TCG Forge' } };
      const text = JSON.stringify(legacy, null, 2);
      await api.request('/api/write', { method: 'POST', body: JSON.stringify({ path: 'projects/smoke-legacy.json', content: text }) });
      await p.openProjectPath('projects/smoke-legacy.json');
      const onDisk = (await api.request('/api/read?path=projects/smoke-legacy.json')).content;
      const opened = { cards: cards.cardList().length, title: editor.findBySlot('title')[0]?.text, untouched: onDisk === text };
      await p.saveProject({});
      const saved = await api.readJSON('projects/smoke-legacy.json');
      await api.trash('projects/smoke-legacy.json').catch(() => {});
      await api.trash('projects/smoke-legacy.json.bak').catch(() => {});
      return { ...opened, savedVersion: saved.version, savedCards: saved.cards?.length,
        savedTitle: saved.cards?.[0]?.values?.title, activeCard: saved.activeCard };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a version-1 project opens as one card and is only rewritten when saved',
    v1.cards === 1 && v1.untouched === true && v1.savedVersion === 2 && v1.savedCards === 1 &&
      v1.savedTitle === v1.title && v1.activeCard === 0,
    JSON.stringify(v1));

  /* The point of the feature: slots are per card, everything else is shared.
     Art comes and goes with its card, the placeholder comes back for a card
     with none, a frame moved on one card has moved on all of them, and the
     whole list survives a save and reopen — pixels, not labels. */
  const multi = await page.evaluate(async () => {
    try {
      const { state, api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const p = await import('/js/core/project.js');
      const cards = await import('/js/core/cards.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const art = () => editor.findBySlot('art')[0];
      const pixel = () => {
        const { left, top, width, height } = art().getBoundingRect();
        const url = editor.toDataURL({ multiplier: 1 });
        return new Promise((resolve) => {
          const img = new Image();
          img.onload = () => {
            const c = document.createElement('canvas');
            c.width = img.width; c.height = img.height;
            const ctx = c.getContext('2d');
            ctx.drawImage(img, 0, 0);
            resolve(Array.from(ctx.getImageData(Math.round(left + width / 2), Math.round(top + height / 2), 1, 1).data.slice(0, 3)).join(','));
          };
          img.src = url;
        });
      };
      const emptyArt = await pixel();
      t.setFieldText('title', 'Card One');
      await t.setFieldImage('art', '/files/assets/backgrounds/ember.svg', { assetPath: 'assets/backgrounds/ember.svg' });
      const oneArt = await pixel();
      await cards.addCard();
      t.setFieldText('title', 'Card Two');
      const two = { title: editor.findBySlot('title')[0].text, artType: art().type, pixel: await pixel() };
      const frame = editor.objects().find((o) => !o.tcgSlot && !o.tcgShowIf && o.selectable !== false);
      frame.set('left', frame.left + 7); frame.setCoords(); editor.touch();
      const frameLeft = frame.left;
      const frameId = frame.tcgId;
      await cards.switchCard(0);
      const one = { title: editor.findBySlot('title')[0].text, asset: art().tcgAsset, pixel: await pixel(),
        frameLeft: editor.objects().find((o) => o.tcgId === frameId)?.left };
      await p.saveProject({ name: 'Smoke Multi', path: null });
      const saved = await api.readJSON(state.project.path);
      await cards.switchCard(1);
      await p.saveProject({});
      await p.openProjectPath(state.project.path);
      const reopened = { cards: cards.cardList().length, active: cards.activeIndex(),
        title: editor.findBySlot('title')[0].text, artType: art().type };
      await cards.switchCard(0);
      reopened.firstTitle = editor.findBySlot('title')[0].text;
      reopened.firstAsset = art().tcgAsset;
      reopened.firstPixel = await pixel();
      await api.trash(state.project.path).catch(() => {});
      await api.trash(`${state.project.path}.bak`).catch(() => {});
      return { emptyArt, oneArt, two, one, frameLeft, reopened,
        savedValues: saved.cards.map((c) => [c.values.title, c.values.art]), savedVersion: saved.version };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('each card keeps its own fields and art while the layout is shared',
    multi.two?.title === 'Card Two' && multi.two.artType !== 'image' && multi.two.pixel === multi.emptyArt &&
      multi.oneArt !== multi.emptyArt && multi.one.title === 'Card One' &&
      multi.one.asset === 'assets/backgrounds/ember.svg' && multi.one.pixel === multi.oneArt &&
      multi.one.frameLeft === multi.frameLeft &&
      JSON.stringify(multi.savedValues) === JSON.stringify([['Card One', 'assets/backgrounds/ember.svg'], ['Card Two', null]]),
    JSON.stringify(multi));
  check('a multi-card project reopens on the card it was saved on, with every card intact',
    multi.reopened?.cards === 2 && multi.reopened.active === 1 && multi.reopened.title === 'Card Two' &&
      multi.reopened.artType !== 'image' && multi.reopened.firstTitle === 'Card One' &&
      multi.reopened.firstAsset === 'assets/backgrounds/ember.svg' && multi.reopened.firstPixel === multi.oneArt,
    JSON.stringify(multi.reopened));

  /* Rows become cards without rendering anything, and the project renders
     back out as one image per card — each with its own art, not the one on
     screen. */
  const rowsAndExport = await page.evaluate(async () => {
    try {
      const { state, api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const batch = await import('/js/core/batch.js');
      const cards = await import('/js/core/cards.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      state.project.name = 'Smoke Rows';
      const text = (await api.request('/api/read?path=batch/sample-set.csv')).content;
      const table = batch.parseAny(text, 'sample-set.csv');
      const mapping = Object.fromEntries(table.columns.map((c) => [c, cards.slotKinds().has(c) ? c : '-']));
      const before = cards.cardList().length;
      const added = await cards.addRows(table.rows, mapping, batch.resolveAsset);
      await cards.removeCard(0);
      const titles = cards.cardList().map((c) => c.values.title);
      await cards.switchCard(2);
      const shown = { title: editor.findBySlot('title')[0].text, art: editor.findBySlot('art')[0].tcgAsset || null };
      const urls = await cards.renderCards({ multiplier: 0.25 });
      const result = await cards.exportCards({ multiplier: 0.25 });
      const folder = result.rendered[0]?.path?.split('/').slice(0, -1).join('/');
      const listed = folder ? (await api.request(`/api/list?path=${folder}`)).entries.map((e) => e.name) : [];
      return { before, added: added.added, missing: added.missing, titles, expected: table.rows.map((r) => r.title),
        expectedArt: table.rows[2].art, shown, distinct: new Set(urls).size, rendered: urls.length,
        folder, listed, activeAfter: cards.activeIndex(), titleAfter: editor.findBySlot('title')[0].text };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('spreadsheet rows become cards in the project, each opening with its own values',
    rowsAndExport.added === rowsAndExport.expected?.length && rowsAndExport.missing?.length === 0 &&
      JSON.stringify(rowsAndExport.titles) === JSON.stringify(rowsAndExport.expected) &&
      rowsAndExport.shown.title === rowsAndExport.expected[2] && !!rowsAndExport.shown.art &&
      rowsAndExport.shown.art.includes(rowsAndExport.expectedArt),
    JSON.stringify(rowsAndExport));
  check('every card in a project renders and exports as its own image',
    rowsAndExport.rendered === rowsAndExport.expected?.length && rowsAndExport.distinct === rowsAndExport.rendered &&
      rowsAndExport.folder === 'exports/smoke-rows' &&
      rowsAndExport.listed.filter((name) => name.endsWith('.png')).length === rowsAndExport.rendered &&
      rowsAndExport.activeAfter === 2 && rowsAndExport.titleAfter === rowsAndExport.expected[2],
    JSON.stringify({ rendered: rowsAndExport.rendered, distinct: rowsAndExport.distinct, folder: rowsAndExport.folder, listed: rowsAndExport.listed }));

  /* The strip itself, driven the way a person drives it. */
  await page.click('[data-card-action="add"]');
  await page.waitForTimeout(400);
  const stripAdded = await page.evaluate(() => ({
    tiles: document.querySelectorAll('#cardTiles .card-tile').length,
    active: [...document.querySelectorAll('#cardTiles .card-tile')].findIndex((t) => t.classList.contains('active')),
    count: document.getElementById('cardCount').textContent,
  }));
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press('PageUp');
  await page.waitForTimeout(400);
  const afterPageUp = await page.evaluate(() => window.TCGForge.editor.findBySlot('title')[0].text);
  await page.click('[data-card-action="delete"]');
  await page.click('#modalFoot .btn.danger');
  await page.waitForTimeout(400);
  const stripDeleted = await page.evaluate(() => ({
    tiles: document.querySelectorAll('#cardTiles .card-tile').length,
    thumbs: document.querySelectorAll('#cardTiles .card-tile img').length,
  }));
  check('the card strip adds, steps through and deletes cards',
    stripAdded.tiles === 7 && stripAdded.active === 3 && stripAdded.count === '4 / 7' &&
      afterPageUp === rowsAndExport.expected?.[2] && stripDeleted.tiles === 6 && stripDeleted.thumbs >= 1,
    JSON.stringify({ stripAdded, afterPageUp, stripDeleted }));

  /* A card only glimpsed on the way past still gets its picture. The capture
     used to be skipped while a switch was starting, and it cancelled the one
     waiting to be taken, so stepping quickly left blank tiles behind. */
  const passing = await page.evaluate(() => window.TCGForge.state.project.activeCard + 1);
  const total = await page.evaluate(() => window.TCGForge.state.project.cards.length);
  await page.keyboard.press('PageDown');
  // Straight on as soon as the strip says the first step has landed — well
  // inside the pause the after-edit capture waits for.
  await page.waitForFunction((want) => document.getElementById('cardCount').textContent === want,
    `${passing + 1} / ${total}`, { timeout: 5000 }).catch(() => {});
  await page.keyboard.press('PageDown');
  await page.waitForTimeout(600);
  const glimpsed = await page.evaluate((index) => {
    const tile = document.querySelectorAll('#cardTiles .card-tile')[index];
    return { index, thumb: !!tile?.querySelector('img'), active: window.TCGForge.state.project.activeCard };
  }, passing);
  check('a card stepped past quickly keeps its thumbnail',
    glimpsed.thumb && glimpsed.active === passing + 1, JSON.stringify(glimpsed));

  /* Print straight from the project, one of each card. */
  await page.keyboard.press('Control+p');
  await page.waitForSelector('#printSource');
  const hasProject = await page.$eval('#printSource', (s) => [...s.options].some((o) => o.value === 'project'));
  if (hasProject) await page.selectOption('#printSource', 'project');
  for (const button of await page.$$('#modalFoot .btn')) {
    if ((await button.textContent()) === 'Preview') { await button.click(); break; }
  }
  await page.waitForFunction(() => /cards/.test(document.getElementById('printStatus')?.textContent || '') &&
    !/Drawing|Loading/.test(document.getElementById('printStatus').textContent), null, { timeout: 30000 }).catch(() => {});
  const projectPrint = await page.$eval('#printStatus', (n) => n.textContent).catch(() => '');
  await page.keyboard.press('Escape');
  check('the print dialog lays out every card in the project',
    hasProject && /\b6 cards\b/.test(projectPrint), projectPrint);


  /* ---- per-card copies (0.8.0) ---------------------------------------- */

  /* A count lives on the card record: saved only where it is not one, read
     back on open, carried by Duplicate, and one for any card that has none. */
  const counts = await page.evaluate(async () => {
    try {
      const { state, api } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const p = await import('/js/core/project.js');
      const cards = await import('/js/core/cards.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      t.setFieldText('title', 'Counted');
      await cards.addCard();
      t.setFieldText('title', 'Single');
      const settled = cards.setCardQty(0, '3');
      const clamped = cards.setCardQty(1, '0');
      await p.saveProject({ name: 'Smoke Counts', path: null });
      const saved = await api.readJSON(state.project.path);
      await p.openProjectPath(state.project.path);
      const reopened = cards.cardQuantities();
      await cards.switchCard(0);
      await cards.addCard({ copy: true });
      const afterCopy = cards.cardQuantities();
      await api.trash(state.project.path).catch(() => {});
      await api.trash(`${state.project.path}.bak`).catch(() => {});
      // A file from before counts existed.
      await p.openProjectData({ ...saved, cards: saved.cards.map(({ id, values }) => ({ id, values })) });
      const legacy = cards.cardQuantities();
      return { settled, clamped, savedQty: saved.cards.map((c) => c.qty ?? null), reopened, afterCopy, legacy };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('each card keeps its own number of copies through save, reopen and Duplicate',
    counts.settled === 3 && counts.clamped === 1 &&
      JSON.stringify(counts.savedQty) === JSON.stringify([3, null]) &&
      JSON.stringify(counts.reopened) === JSON.stringify([3, 1]) &&
      JSON.stringify(counts.afterCopy) === JSON.stringify([3, 3, 1]) &&
      JSON.stringify(counts.legacy) === JSON.stringify([1, 1]),
    JSON.stringify(counts));

  /* Rows added as cards take their counts from the quantity column; the
     project then exports a deck list saying so, and a later export with the
     counts changed rewrites the list rather than leaving the old one. */
  const deckOut = await page.evaluate(async () => {
    try {
      const { state, api } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const batch = await import('/js/core/batch.js');
      const cards = await import('/js/core/cards.js');
      const sheet = await import('/js/core/printSheet.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      state.project.name = 'Smoke Deck Cards';
      const text = (await api.request('/api/read?path=batch/sample-set.csv')).content;
      const table = batch.parseAny(text, 'sample-set.csv');
      const mapping = Object.fromEntries(table.columns.map((c) => [c, cards.slotKinds().has(c) ? c : '-']));
      const qtyColumn = batch.guessQtyColumn(table.columns);
      await cards.addRows(table.rows, mapping, batch.resolveAsset, { qtyColumn });
      await cards.removeCard(0);
      const wanted = table.rows.map((row) => sheet.readQuantity(row[qtyColumn]));
      const got = cards.cardQuantities();
      const first = await cards.exportCards({ multiplier: 0.2 });
      const listOne = await api.readJSON(first.deckPath).catch(() => null);
      cards.cardList().forEach((_, i) => cards.setCardQty(i, 1));
      const second = await cards.exportCards({ multiplier: 0.2 });
      const listTwo = await api.readJSON(second.deckPath).catch(() => null);
      const folder = first.rendered[0]?.path?.split('/').slice(0, -1).join('/');
      if (folder) await api.trash(folder).catch(() => {});
      return { qtyColumn, wanted, got, deckPath: first.deckPath,
        firstQty: listOne?.cards?.map((c) => c.qty), firstFiles: listOne?.cards?.map((c) => c.file),
        rendered: first.rendered.map((r) => r.path.split('/').pop()),
        secondQty: listTwo?.cards?.map((c) => c.qty) };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('rows added as cards take their copies from the quantity column',
    deckOut.qtyColumn === 'qty' && deckOut.wanted?.some((n) => n > 1) &&
      JSON.stringify(deckOut.got) === JSON.stringify(deckOut.wanted),
    JSON.stringify({ wanted: deckOut.wanted, got: deckOut.got, error: deckOut.error }));
  check('exporting every card writes a deck list of each card\'s copies, and rewrites it when they change',
    /smoke-deck-cards\/deck\.json$/.test(deckOut.deckPath || '') &&
      JSON.stringify(deckOut.firstQty) === JSON.stringify(deckOut.wanted) &&
      JSON.stringify(deckOut.firstFiles) === JSON.stringify(deckOut.rendered) &&
      deckOut.secondQty?.length === deckOut.wanted.length && deckOut.secondQty.every((n) => n === 1),
    JSON.stringify(deckOut));

  /* The strip's Copies box, typed into like a person would, and the print
     dialog laying the project out by those counts. */
  await page.evaluate(async () => {
    const { api, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const cards = await import('/js/core/cards.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    t.setFieldText('title', 'Strip One');
    await cards.addCard();
    t.setFieldText('title', 'Strip Two');
    await cards.addCard();
    t.setFieldText('title', 'Strip Three');
    await cards.switchCard(1);
    state.setDirty(false);
  });
  await page.fill('#cardQty', '4');
  await page.waitForTimeout(200);
  const strip = await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    const tile = document.querySelectorAll('#cardTiles .card-tile')[1];
    return { qty: cards.cardQuantities(), badge: tile?.querySelector('.tile-qty')?.textContent || '',
      total: document.getElementById('cardDeckTotal')?.textContent || '',
      dirty: window.TCGForge.state.dirty };
  });
  check('the Copies box in the card strip sets the card on screen, and the strip says so',
    JSON.stringify(strip.qty) === JSON.stringify([1, 4, 1]) && strip.badge === '×4' &&
      strip.total === '6 in the deck' && strip.dirty === true,
    JSON.stringify(strip));

  const printCounts = async () => {
    for (const button of await page.$$('#modalFoot .btn')) {
      if ((await button.textContent()) === 'Preview') { await button.click(); break; }
    }
    await page.waitForFunction(() => /cards/.test(document.getElementById('printStatus')?.textContent || '') &&
      !/Drawing|Loading/.test(document.getElementById('printStatus').textContent), null, { timeout: 30000 }).catch(() => {});
    return page.$eval('#printStatus', (n) => n.textContent).catch(() => '');
  };
  // Ctrl+P is left to the browser while a box has the caret.
  await page.$eval('#cardQty', (n) => n.blur());
  await page.keyboard.press('Control+p');
  await page.waitForSelector('#printSource', { timeout: 5000 }).catch(() => {});
  await page.selectOption('#printSource', 'project', { timeout: 5000 }).catch(() => {});
  const byCount = await printCounts();
  const hint = await page.$eval('#printDeckHint', (n) => (n.hidden ? '' : n.textContent)).catch(() => '');
  await page.$eval('#printUseQty', (n) => { n.checked = false; n.dispatchEvent(new Event('change')); }).catch(() => {});
  const oneEach = await printCounts();
  await page.keyboard.press('Escape');
  check('printing every card lays each one out as many times as its Copies say',
    /\b6 cards from 3 designs\b/.test(byCount) && /\b3 cards\b/.test(oneEach) && !/designs/.test(oneEach) &&
      /6 copies of 3 designs/.test(hint),
    JSON.stringify({ byCount, oneEach, hint }));

  /* ---- 0.8.0 bug guards ------------------------------------------------- */

  /* A blank art cell in a batch row gets the layout's own art window, not the
     picture on the card that happens to be on screen. Read from the pixels. */
  const blankArt = await page.evaluate(async () => {
    try {
      const { api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const batch = await import('/js/core/batch.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const box = editor.findBySlot('art')[0].getBoundingRect();
      const at = (url) => new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          const c = document.createElement('canvas');
          c.width = img.width; c.height = img.height;
          const ctx = c.getContext('2d');
          ctx.drawImage(img, 0, 0);
          resolve(Array.from(ctx.getImageData(Math.round(box.left + box.width / 2),
            Math.round(box.top + box.height / 2), 1, 1).data.slice(0, 3)).join(','));
        };
        img.src = url;
      });
      const empty = await at(editor.toDataURL({ multiplier: 1 }));
      await t.setFieldImage('art', api.fileURL('assets/backgrounds/ember.svg'), { assetPath: 'assets/backgrounds/ember.svg' });
      const placed = await at(editor.toDataURL({ multiplier: 1 }));
      const urls = [];
      await batch.runBatch({
        rows: [{ title: 'Blank art', art: '' }, { title: 'Spaces', art: '  ' }],
        mapping: { title: 'title', art: 'art' },
        options: { multiplier: 1, sink: (url) => urls.push(url) },
      });
      const rows = [];
      for (const url of urls) rows.push(await at(url));
      return { empty, placed, rows, after: editor.findBySlot('art')[0].tcgAsset || null };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a blank art cell in a batch row renders the layout\'s art window, not the art on screen',
    blankArt.placed !== blankArt.empty && blankArt.rows?.length === 2 &&
      blankArt.rows.every((px) => px === blankArt.empty) && blankArt.after === 'assets/backgrounds/ember.svg',
    JSON.stringify(blankArt));

  const forgot = await page.evaluate(async () => {
    try {
      const { api } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const p = await import('/js/core/project.js');
      const cards = await import('/js/core/cards.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      await cards.addCard();
      cards.cardList()[0].values = { title: 'Ghost', art: 'assets/art/smoke-missing-wyrm.png' };
      const failed = await cards.switchCard(0);
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const saved = await p.serializeProject({ embed: false });
      return { failed, art: saved.cards[0].values.art, cards: saved.cards.length };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('loading a template forgets artwork the previous project could not load',
    forgot.failed?.length === 1 && forgot.art === null && forgot.cards === 1, JSON.stringify(forgot));

  /* One run at a time: a preview started inside a run is refused, and the
     run keeps history locked the whole way through. */
  const oneRun = await page.evaluate(async () => {
    try {
      const { api, history, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const batch = await import('/js/core/batch.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      t.setFieldText('title', 'Mine');
      const locks = [];
      const rows = Array.from({ length: 5 }, (_, i) => ({ title: `Row ${i}` }));
      const run = batch.runBatch({ rows, mapping: { title: 'title' },
        options: { multiplier: 0.2, sink: () => locks.push(history.locked) } });
      await new Promise((r) => setTimeout(r, 20));
      const during = batch.isRendering();
      const preview = await batch.renderRow({ title: 'Preview' }, { title: 'title' }).then(() => 'rendered', (e) => e.message);
      await run;
      return { during, preview, locks, after: batch.isRendering(), title: editor.findBySlot('title')[0].text,
        unlocked: history.locked === false };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a preview cannot start inside a run, and the run keeps history locked throughout',
    oneRun.during === true && /still rendering/.test(oneRun.preview || '') && oneRun.locks?.length === 5 &&
      oneRun.locks.every(Boolean) && oneRun.after === false && oneRun.unlocked && oneRun.title === 'Mine',
    JSON.stringify(oneRun));

  /* Escape on the export dialog while every card is rendering must not hand
     the editor back: the run would put its snapshot over whatever came next. */
  await page.evaluate(async () => {
    const { api, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const cards = await import('/js/core/cards.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    await cards.addCard();
    await cards.addCard();
    await cards.switchCard(0);
    state.setDirty(false);
    window.__realExport = api.exportImage;
    window.__realWrite = api.writeJSON;
    api.exportImage = ({ filename }) => new Promise((resolve) =>
      setTimeout(() => resolve({ path: `exports/smoke-stub/${filename}` }), 450));
    api.writeJSON = async (path) => ({ path });
  });
  await page.keyboard.press('Control+e');
  await page.waitForSelector('#exportEveryCard');
  await page.$eval('#exportEveryCard', (n) => { n.checked = true; n.dispatchEvent(new Event('change')); });
  for (const button of await page.$$('#modalFoot .btn')) {
    if ((await button.textContent()) === 'Export') { await button.click(); break; }
  }
  await page.waitForTimeout(200);
  await page.keyboard.press('Escape');
  await page.click('.modal-head [data-close]').catch(() => {});
  const exportHold = await page.evaluate(async () => {
    const batch = await import('/js/core/batch.js');
    const held = { rendering: batch.isRendering(), open: !document.getElementById('modalRoot').hidden };
    while (batch.isRendering()) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 100));
    held.closedAfter = document.getElementById('modalRoot').hidden;
    const { api } = window.TCGForge;
    api.exportImage = window.__realExport;
    api.writeJSON = window.__realWrite;
    return held;
  });
  await page.fill('#ff_title', 'Kept After Export').catch(() => {});
  await page.waitForTimeout(400);
  exportHold.title = await page.evaluate(() => window.TCGForge.editor.findBySlot('title')[0].text);
  check('the export dialog stays up while every card renders, so nothing typed is lost',
    exportHold.rendering === true && exportHold.open === true && exportHold.closedAfter === true &&
      exportHold.title === 'Kept After Export',
    JSON.stringify(exportHold));

  /* Ctrl+S with the caret still in the name box saves under the new name. */
  await page.evaluate(() => {
    const { state } = window.TCGForge;
    state.project.path = null;
    state.project.name = 'Smoke Old Name';
    document.getElementById('projectName').value = 'Smoke Old Name';
  });
  await page.fill('#projectName', 'Smoke Named Deck');
  await page.keyboard.press('Control+s');
  await page.waitForTimeout(600);
  const named = await page.evaluate(() => ({ path: window.TCGForge.state.project.path,
    name: window.TCGForge.state.project.name }));
  named.file = await page.evaluate(async (path) =>
    (await window.TCGForge.api.readJSON(path).catch(() => null))?.name ?? null, 'projects/smoke-named-deck.json');
  check('Ctrl+S from the project name box saves under the name just typed',
    named.path === 'projects/smoke-named-deck.json' && named.file === 'Smoke Named Deck', JSON.stringify(named));

  /* The rows that open, load or pick things answer the keyboard. */
  await page.evaluate(() => {
    const { state } = window.TCGForge;
    state.project.path = null;
    state.project.name = 'Somewhere Else';
    document.getElementById('projectName').value = 'Somewhere Else';
    state.setDirty(false);
  });
  await page.keyboard.press('Control+o');
  await page.waitForSelector('#modalBody .list-item', { timeout: 5000 }).catch(() => {});
  let reached = '';
  for (let i = 0; i < 40 && !reached.includes('smoke-named-deck'); i += 1) {
    await page.keyboard.press('Tab');
    reached = await page.evaluate(() => (document.activeElement?.classList.contains('list-item')
      ? document.activeElement.textContent : ''));
  }
  if (reached.includes('smoke-named-deck')) await page.keyboard.press('Enter');
  await page.waitForTimeout(700);
  const keyed = await page.evaluate(() => ({ opened: window.TCGForge.state.project.path,
    closed: document.getElementById('modalRoot').hidden }));
  if (!keyed.closed) await page.keyboard.press('Escape');

  await page.evaluate(() => window.TCGForge.state.setDirty(false));
  await page.focus('#templateList .list-item[data-path="templates/minimal-modern.json"]').catch(() => {});
  await page.keyboard.press('Enter');
  await page.waitForTimeout(900);
  keyed.template = await page.evaluate(() => ({ id: window.TCGForge.state.project.templateId,
    focus: document.activeElement?.dataset?.path || document.activeElement?.tagName }));
  await page.focus('#layerList .layer-row[data-index="0"]').catch(() => {});
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  keyed.layer = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    return { picked: editor.selection()[0] === editor.objects()[0],
      focus: document.activeElement?.classList.contains('layer-row') ? document.activeElement.dataset.index : null };
  });
  await page.evaluate(async () => {
    const { api } = window.TCGForge;
    await api.trash('projects/smoke-named-deck.json').catch(() => {});
    await api.trash('projects/smoke-named-deck.json.bak').catch(() => {});
  });
  check('saved projects, templates and layers can be chosen from the keyboard',
    keyed.opened === 'projects/smoke-named-deck.json' && keyed.closed &&
      keyed.template.id === 'minimal-modern' && keyed.template.focus === 'templates/minimal-modern.json' &&
      keyed.layer.picked && keyed.layer.focus === '0',
    JSON.stringify(keyed));

  /* ---- distribute (0.9.0) ---------------------------------------------- */
  /* Three rects of different widths, out of order on the canvas: the toolbar
     button has to leave equal gaps between their edges, keep the outer edges
     where they were, and redraw the selection box around the result. */
  const spread = await page.evaluate(async () => {
    try {
      const { api, editor, state } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const o = await import('/js/core/objects.js');
      await t.applyTemplate(await api.readJSON('templates/blank-starter.json'));
      const make = (left, top, width, height, name) => {
        const r = o.makeRect({ left, top, width, height, tcgName: name, strokeWidth: 0 });
        editor.canvas.add(r);
        return r;
      };
      const a = make(40, 100, 40, 40, 'Pip A');
      const c = make(600, 180, 60, 40, 'Pip C');
      const b = make(90, 300, 100, 40, 'Pip B');
      editor.select([a, b]);
      await new Promise((r) => setTimeout(r, 50));
      const twoDisabled = document.getElementById('distributeH').disabled;
      editor.select([c, a, b]);
      await new Promise((r) => setTimeout(r, 50));
      state.setDirty(false);
      return { twoDisabled, threeEnabled: !document.getElementById('distributeH').disabled };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.click('#distributeH').catch(() => {});
  await page.waitForTimeout(400);
  Object.assign(spread, await page.evaluate(() => {
    const { editor, state } = window.TCGForge;
    const rects = editor.objects().filter((obj) => /^Pip /.test(obj.tcgName || ''));
    const boxes = rects.map((obj) => ({ name: obj.tcgName, ...obj.getBoundingRect() }))
      .sort((p, q) => p.left - q.left);
    const gaps = boxes.slice(1).map((box, i) => Math.round((box.left - (boxes[i].left + boxes[i].width)) * 100) / 100);
    const sel = editor.canvas.getActiveObject()?.getBoundingRect();
    return {
      order: boxes.map((box) => box.name).join(),
      lefts: boxes.map((box) => Math.round(box.left)),
      gaps,
      tops: rects.map((obj) => Math.round(obj.getBoundingRect().top)).sort((p, q) => p - q),
      selected: editor.selection().length,
      selBox: sel ? [Math.round(sel.left), Math.round(sel.left + sel.width)] : null,
      dirty: state.dirty,
    };
  }));
  check('distributing three layers leaves equal gaps and keeps the outer edges',
    spread.twoDisabled === true && spread.threeEnabled === true &&
      spread.order === 'Pip A,Pip B,Pip C' && spread.lefts[0] === 40 && spread.lefts[2] === 600 &&
      spread.gaps.length === 2 && Math.abs(spread.gaps[0] - spread.gaps[1]) < 0.01 &&
      Math.abs(spread.gaps[0] - 210) < 0.51 &&
      spread.tops.join() === '100,180,300' && spread.selected === 3 &&
      spread.selBox?.[0] === 40 && spread.selBox?.[1] === 660 && spread.dirty === true,
    JSON.stringify(spread));

  /* Alt+Shift+V from the keyboard, undo in one step, and a refusal below three. */
  const column = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const rects = editor.objects().filter((obj) => /^Pip /.test(obj.tcgName || ''));
    editor.select(rects);
    document.activeElement?.blur?.();
    await new Promise((r) => setTimeout(r, 300));
    return { before: rects.map((obj) => Math.round(obj.getBoundingRect().top)) };
  });
  await page.keyboard.press('Alt+Shift+V');
  await page.waitForTimeout(400);
  Object.assign(column, await page.evaluate(async () => {
    const { editor, history } = window.TCGForge;
    const rects = editor.objects().filter((obj) => /^Pip /.test(obj.tcgName || ''));
    const boxes = rects.map((obj) => obj.getBoundingRect()).sort((p, q) => p.top - q.top);
    const gaps = boxes.slice(1).map((box, i) => Math.round((box.top - (boxes[i].top + boxes[i].height)) * 100) / 100);
    await new Promise((r) => setTimeout(r, 350));
    await history.undo();
    await new Promise((r) => setTimeout(r, 200));
    const after = editor.objects().filter((obj) => /^Pip /.test(obj.tcgName || ''))
      .map((obj) => Math.round(obj.getBoundingRect().top));
    const two = editor.objects().filter((obj) => /^Pip /.test(obj.tcgName || '')).slice(0, 2);
    editor.select(two);
    const twoBefore = two.map((obj) => Math.round(obj.getBoundingRect().top)).join();
    return { gaps, undone: after, twoBefore };
  }));
  await page.keyboard.press('Alt+Shift+V');
  await page.waitForTimeout(300);
  Object.assign(column, await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const two = editor.objects().filter((obj) => /^Pip /.test(obj.tcgName || '')).slice(0, 2);
    return {
      twoAfter: two.map((obj) => Math.round(obj.getBoundingRect().top)).join(),
      toast: Array.from(document.querySelectorAll('#toasts .toast')).map((n) => n.textContent).pop() || '',
    };
  }));
  check('Alt+Shift+V spaces layers down the card, undoes in one step, and refuses two',
    column.gaps.length === 2 && Math.abs(column.gaps[0] - column.gaps[1]) < 0.01 &&
      Math.abs(column.gaps[0] - 60) < 0.51 &&
      column.undone.join() === column.before.join() &&
      column.twoAfter === column.twoBefore && /three or more/.test(column.toast),
    JSON.stringify(column));

  /* ---- 0.9.0 bug guards ------------------------------------------------ */
  /* An edit made while a save was writing was marked saved with it. */
  const midSave = await page.evaluate(async () => {
    try {
      const { api, editor, state } = window.TCGForge;
      const toolbar = await import('/js/ui/toolbar.js');
      const t = await import('/js/core/templates.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const real = api.writeJSON;
      let written = null;
      api.writeJSON = async (path, data) => {
        written = data;
        await new Promise((r) => setTimeout(r, 600));
        return { path };
      };
      state.project.path = 'projects/smoke-midsave.json';
      try {
        const saving = toolbar.handleSave();
        await new Promise((r) => setTimeout(r, 150));
        editor.findBySlot('title')[0].set('text', 'Typed during the save');
        editor.touch();
        await saving;
      } finally {
        api.writeJSON = real;
      }
      const dirtyAfterEdit = state.dirty;
      await toolbar.handleSave();
      return { dirtyAfterEdit, inFile: JSON.stringify(written).includes('Typed during the save'), dirtyAfterResave: state.dirty };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.evaluate(async () => {
    const { api, state } = window.TCGForge;
    await api.trash('projects/smoke-midsave.json').catch(() => {});
    await api.trash('projects/smoke-midsave.json.bak').catch(() => {});
    state.project.path = null;
  });
  check('an edit made while a save is writing is still unsaved afterwards',
    midSave.dirtyAfterEdit === true && midSave.inFile === false && midSave.dirtyAfterResave === false,
    JSON.stringify(midSave));

  /* The Export dialog's Cancel and the Print dialog's Close handed the editor
     back while every card was still rendering; the run then put its snapshot
     over whatever came next. */
  await page.evaluate(async () => {
    const { api, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const cards = await import('/js/core/cards.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    await cards.addCard();
    await cards.addCard();
    await cards.switchCard(0);
    state.setDirty(false);
    window.__realExport = api.exportImage;
    window.__realWrite = api.writeJSON;
    api.exportImage = ({ filename }) => new Promise((resolve) =>
      setTimeout(() => resolve({ path: `exports/smoke-stub/${filename}` }), 450));
    api.writeJSON = async (path) => ({ path });
  });
  const footButton = async (label) => {
    for (const button of await page.$$('#modalFoot .btn')) {
      if ((await button.textContent()) === label) return button;
    }
    return null;
  };
  await page.keyboard.press('Control+e');
  await page.waitForSelector('#exportEveryCard', { timeout: 5000 }).catch(() => {});
  await page.$eval('#exportEveryCard', (n) => { n.checked = true; n.dispatchEvent(new Event('change')); }).catch(() => {});
  await (await footButton('Export'))?.click({ timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(200);
  await (await footButton('Cancel'))?.click({ timeout: 3000 }).catch(() => {});
  const cancelHold = await page.evaluate(async () => {
    const batch = await import('/js/core/batch.js');
    const held = { rendering: batch.isRendering(), open: !document.getElementById('modalRoot').hidden };
    while (batch.isRendering()) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 100));
    held.closedAfter = document.getElementById('modalRoot').hidden;
    held.title = window.TCGForge.editor.findBySlot('title')[0].text;
    return held;
  });
  await page.evaluate(async () => {
    if (!document.getElementById('modalRoot').hidden) (await import('/js/ui/dialogs.js')).closeModal();
  });
  await page.keyboard.press('Control+p');
  await page.waitForSelector('#printSource', { timeout: 5000 }).catch(() => {});
  await page.selectOption('#printSource', 'project').catch(() => {});
  // Drawing a card is quick; slow its images so Close lands mid-run.
  await page.route('**/files/**', async (route) => {
    await new Promise((r) => setTimeout(r, 300));
    await route.continue().catch(() => {});
  });
  await (await footButton('Preview'))?.click({ timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(150);
  await (await footButton('Close'))?.click({ timeout: 3000 }).catch(() => {});
  const closeHold = await page.evaluate(async () => {
    const batch = await import('/js/core/batch.js');
    const held = { rendering: batch.isRendering(), open: !document.getElementById('modalRoot').hidden };
    while (batch.isRendering()) await new Promise((r) => setTimeout(r, 50));
    return held;
  });
  await page.unroute('**/files/**');
  await (await footButton('Close'))?.click({ timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(200);
  closeHold.closedLater = await page.evaluate(() => document.getElementById('modalRoot').hidden);
  await page.evaluate(() => {
    const { api } = window.TCGForge;
    api.exportImage = window.__realExport;
    api.writeJSON = window.__realWrite;
  });
  check('Cancel and Close cannot hand the editor back while every card is rendering',
    cancelHold.rendering === true && cancelHold.open === true && cancelHold.closedAfter === true &&
      closeHold.rendering === true && closeHold.open === true && closeHold.closedLater === true,
    JSON.stringify({ cancelHold, closeHold }));

  /* Escape during the batch preview closed the dialog while the preview still
     held the canvas; its restore then wiped what was typed next. */
  await page.evaluate(() => {
    const { editor, state } = window.TCGForge;
    editor.findBySlot('title')[0].set('text', 'Before the preview');
    editor.touch();
    state.setDirty(false);
  });
  fs.writeFileSync('smoke-preview.csv', 'title,art\nPreview Row,starfield\n');
  await page.keyboard.press('Control+b');
  await page.waitForSelector('#batchPreview', { timeout: 5000 }).catch(() => {});
  await page.setInputFiles('#modalBody input[type=file]', 'smoke-preview.csv').catch(() => {});
  await page.waitForTimeout(500);
  await page.route('**/files/assets/**', async (route) => {
    await new Promise((r) => setTimeout(r, 700));
    await route.continue().catch(() => {});
  });
  await page.click('#batchPreview').catch(() => {});
  await page.waitForTimeout(150);
  await page.keyboard.press('Escape');
  const previewHold = await page.evaluate(async () => {
    const batch = await import('/js/core/batch.js');
    return { rendering: batch.isRendering(), open: !document.getElementById('modalRoot').hidden };
  });
  previewHold.settled = await page.evaluate(async () => {
    const batch = await import('/js/core/batch.js');
    for (let i = 0; i < 400 && batch.isRendering(); i += 1) await new Promise((r) => setTimeout(r, 50));
    return !batch.isRendering();
  });
  await page.unroute('**/files/assets/**');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  previewHold.closedLater = await page.evaluate(() => document.getElementById('modalRoot').hidden);
  await page.fill('#ff_title', 'Typed after the preview').catch(() => {});
  await page.waitForTimeout(300);
  previewHold.title = await page.evaluate(() => window.TCGForge.editor.findBySlot('title')[0].text);
  fs.rmSync('smoke-preview.csv', { force: true });
  check('Escape waits for the batch preview to give the canvas back',
    previewHold.rendering === true && previewHold.open === true && previewHold.closedLater === true &&
      previewHold.title === 'Typed after the preview',
    JSON.stringify(previewHold));

  /* A real double-click on a layer name never reached the name — picking the
     layer redrew every row between the two clicks — and clicking into the
     rename box ended the rename. */
  await page.evaluate(async () => {
    if (!document.getElementById('modalRoot').hidden) (await import('/js/ui/dialogs.js')).closeModal();
  });
  const layerName = await page.$('#layerList .layer-row[data-index="0"] .layer-name');
  await layerName?.dblclick();
  await page.waitForTimeout(200);
  const renameBox = await page.$('#layerList input');
  const renaming = { opened: !!renameBox };
  if (renameBox) {
    await renameBox.fill('Renamed by mouse');
    await renameBox.click();
    await page.waitForTimeout(150);
    renaming.stillOpen = (await page.$$('#layerList input')).length === 1;
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
  }
  renaming.name = await page.evaluate(() => window.TCGForge.editor.objects()[0].tcgName || null);
  renaming.row = await page.evaluate(() =>
    document.querySelector('#layerList .layer-row[data-index="0"] .layer-name')?.textContent || '');
  check('a layer can be renamed with a real double-click, and clicking the box keeps it open',
    renaming.opened && renaming.stillOpen && renaming.name === 'Renamed by mouse' && renaming.row === 'Renamed by mouse',
    JSON.stringify(renaming));

  /* A picture imported from the Fonts tab went into assets/fonts, which only
     lists font files — written to disk and never seen again. */
  await page.click('#assetTabs [data-cat="fonts"]').catch(() => {});
  const uploads = [];
  const watchUpload = (req) => {
    if (req.url().endsWith('/api/upload')) uploads.push(JSON.parse(req.postData() || '{}').category);
  };
  page.on('request', watchUpload);
  fs.writeFileSync('smoke-fonts-tab.svg',
    '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>');
  await page.setInputFiles('#assetFileInput', 'smoke-fonts-tab.svg').catch(() => {});
  await page.waitForTimeout(1200);
  page.off('request', watchUpload);
  fs.rmSync('smoke-fonts-tab.svg', { force: true });
  const fontsTab = await page.evaluate(async (sent) => {
    const { api, assets } = window.TCGForge;
    const found = (assets.index.art || []).find((a) => /^smoke-fonts-tab/.test(a.file || ''));
    const toast = Array.from(document.querySelectorAll('#toasts .toast')).map((n) => n.textContent).pop() || '';
    if (found?.path) await api.trash(found.path).catch(() => {});
    await assets.refresh();
    return { sent, listed: found?.path || null, toast };
  }, uploads);
  await page.click('#assetTabs [data-cat="frames"]').catch(() => {});
  check('an image imported from the Fonts tab lands in art, where it is listed',
    fontsTab.sent.join() === 'art' && /^assets\/art\/smoke-fonts-tab/.test(fontsTab.listed || '') &&
      /into art/.test(fontsTab.toast),
    JSON.stringify(fontsTab));

  /* The zoom readout resets to 100% on a click, and now on Enter too. */
  await page.evaluate(() => window.TCGForge.editor.setZoom(0.5));
  await page.focus('#zoomLabel').catch(() => {});
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  const zoomKey = await page.evaluate(() => ({ zoom: window.TCGForge.editor.zoom,
    focusable: document.getElementById('zoomLabel').tabIndex }));
  await page.evaluate(() => window.TCGForge.editor.fitToWindow());
  check('the zoom readout resets the zoom from the keyboard',
    zoomKey.zoom === 1 && zoomKey.focusable === 0, JSON.stringify(zoomKey));

  /* ---- card numbering (0.10.0) ---------------------------------------- */
  const numberingUnit = await page.evaluate(async () => {
    const { formatNumbering } = await import('/js/core/editor.js');
    return [
      formatNumbering('{n:3}/{total}', { n: 7, total: 60 }),
      formatNumbering('No. {n} of {total:2}', { n: 12, total: 9 }),
      formatNumbering('{title} {n}', { n: 2, total: 3 }),
    ];
  });
  check('a numbering pattern fills {n}, {total} and their padded forms',
    JSON.stringify(numberingUnit) === JSON.stringify(['007/60', 'No. 12 of 09', '{title} 2']),
    JSON.stringify(numberingUnit));

  /* The shipped Classic Spell numbers itself from the card's place in the
     project: adding, switching, reordering and deleting cards all move it, the
     pattern survives a save and reopen, and the layer cannot be typed into. */
  const numbered = await page.evaluate(async () => {
    try {
      const { state, api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const p = await import('/js/core/project.js');
      const cards = await import('/js/core/cards.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const layer = () => editor.objects().find((o) => o.tcgNumbering);
      const seen = { fresh: layer()?.text, editable: layer()?.editable };
      await cards.addCard();
      await cards.addCard();
      seen.third = layer().text;
      await cards.switchCard(0);
      seen.first = layer().text;
      cards.moveCard(0, 1);
      seen.moved = layer().text;
      await cards.removeCard(2);
      seen.removed = layer().text;
      seen.dirtyBeforeSave = state.dirty;
      await p.saveProject({ name: 'Smoke Numbered', path: null });
      const saved = await api.readJSON(state.project.path);
      const savedLayer = saved.canvas.objects.find((o) => o.tcgNumbering);
      await p.openProjectPath(state.project.path);
      seen.reopened = { text: layer()?.text, pattern: layer()?.tcgNumbering, cards: cards.cardList().length,
        active: cards.activeIndex(), dirty: state.dirty };
      seen.savedPattern = savedLayer?.tcgNumbering;
      await api.trash(state.project.path).catch(() => {});
      await api.trash(`${state.project.path}.bak`).catch(() => {});
      return seen;
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a numbered layer follows its card through adding, switching, reordering and deleting',
    numbered.fresh === '001/001' && numbered.editable === false && numbered.third === '003/003' &&
      numbered.first === '001/003' && numbered.moved === '002/003' && numbered.removed === '002/002',
    JSON.stringify(numbered));
  check('a numbering pattern is saved with the layout and renumbers on reopen',
    numbered.savedPattern === '{n:3}/{total:3}' && numbered.reopened?.pattern === '{n:3}/{total:3}' &&
      numbered.reopened.text === '002/002' && numbered.reopened.cards === 2 && numbered.reopened.active === 1 &&
      numbered.reopened.dirty === false,
    JSON.stringify(numbered.reopened));

  /* In a run, each row is numbered as a card of the run: three rows with the
     same words render three different images (only the number differs), each
     with its own number, and the canvas is numbered as the project again
     afterwards. */
  const numberedRun = await page.evaluate(async () => {
    try {
      const { api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const batch = await import('/js/core/batch.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const layer = () => editor.objects().find((o) => o.tcgNumbering);
      const texts = [];
      const images = [];
      const rows = [{ title: 'Same' }, { title: 'Same' }, { title: 'Same' }];
      await batch.runBatch({
        rows, mapping: { title: 'title' },
        options: { multiplier: 0.5, pattern: '{n}', sink: (url) => { texts.push(layer().text); images.push(url); } },
      });
      const preview = { before: layer().text };
      editor.setNumberContext({ n: 4, total: 9 });
      preview.set = layer().text;
      editor.setNumberContext(null);
      preview.after = layer().text;
      return { texts, distinct: new Set(images).size, after: layer().text, preview };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('every row of a run is numbered as its own card, and the canvas is renumbered after',
    JSON.stringify(numberedRun.texts) === JSON.stringify(['001/003', '002/003', '003/003']) &&
      numberedRun.distinct === 3 && numberedRun.after === '001/001' &&
      numberedRun.preview?.set === '004/009' && numberedRun.preview.after === '001/001',
    JSON.stringify(numberedRun));

  /* The Properties panel: the numbered layer shows its pattern, its Text and
     Field slot boxes are shut, a pattern typed for real rewrites the text,
     the Layers row carries a # badge, and clearing it opens the Text box. */
  const numberRowIndex = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const objs = editor.objects();
    return objs.indexOf(objs.find((o) => o.tcgNumbering));
  });
  await page.click(`#layerList .layer-row[data-index="${numberRowIndex}"] .layer-name`).catch(() => {});
  await page.waitForTimeout(200);
  const numberUi = { pattern: await page.inputValue('#pNumbering').catch(() => null),
    textShut: await page.$eval('#pText', (n) => n.disabled).catch(() => null),
    slotShut: await page.$eval('#pSlot', (n) => n.disabled).catch(() => null) };
  await page.click('#pNumbering', { clickCount: 3 }).catch(() => {});
  await page.keyboard.type('No. {n} of {total}');
  await page.waitForTimeout(250);
  numberUi.typed = await page.evaluate(() =>
    window.TCGForge.editor.objects().find((o) => o.tcgNumbering)?.text);
  numberUi.pText = await page.inputValue('#pText').catch(() => null);
  numberUi.badge = await page.$eval(`#layerList .layer-row[data-index="${numberRowIndex}"] .layer-number`,
    (n) => n.textContent).catch(() => null);
  await page.click('#pNumbering', { clickCount: 3 }).catch(() => {});
  await page.keyboard.press('Backspace');
  await page.waitForTimeout(250);
  numberUi.cleared = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const o = editor.selection()[0];
    return { pattern: o?.tcgNumbering ?? null, editable: o?.editable, textOpen: !document.getElementById('pText').disabled };
  });
  check('the properties panel sets a numbering pattern and shuts the text it owns',
    numberUi.pattern === '{n:3}/{total:3}' && numberUi.textShut === true && numberUi.slotShut === true &&
      numberUi.typed === 'No. 1 of 1' && numberUi.pText === 'No. 1 of 1' && numberUi.badge === '#' &&
      numberUi.cleared.pattern === null && numberUi.cleared.editable === true && numberUi.cleared.textOpen,
    JSON.stringify(numberUi));

  /* ---- 0.10.0 bug guards ----------------------------------------------- */
  const canvasPoint = (slot) => page.evaluate((s) => {
    const { editor } = window.TCGForge;
    const o = editor.findBySlot(s)[0];
    const r = o.getBoundingRect();
    const c = editor.canvas.upperCanvasEl.getBoundingClientRect();
    const z = editor.canvas.getZoom();
    return { x: c.left + (r.left + r.width / 2) * z, y: c.top + (r.top + r.height / 2) * z };
  }, slot);

  /* Typing straight onto the canvas marks the project unsaved while the caret
     is still in the text, so Open asks before throwing it away. */
  await page.evaluate(async () => {
    const { api, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await t.applyTemplate(await api.readJSON('templates/blank-starter.json'));
    state.setDirty(false);
  });
  await page.waitForTimeout(300);
  const titleAt = await canvasPoint('title');
  await page.mouse.click(titleAt.x, titleAt.y);
  await page.mouse.dblclick(titleAt.x, titleAt.y);
  await page.keyboard.press('End');
  await page.keyboard.type(' TYPED');
  await page.waitForTimeout(150);
  const canvasTyping = await page.evaluate(() => ({
    text: window.TCGForge.editor.findBySlot('title')[0].text, dirty: window.TCGForge.state.dirty }));
  await page.click('[data-action="open-project"]', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(400);
  canvasTyping.asked = /unsaved changes/i.test(await page.textContent('#modalBody').catch(() => '') || '');
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  await page.evaluate(() => window.TCGForge.editor.canvas.getActiveObject()?.exitEditing?.());
  check('typing on the canvas marks the card unsaved before editing ends',
    /TYPED$/.test(canvasTyping.text) && canvasTyping.dirty === true && canvasTyping.asked === true,
    JSON.stringify(canvasTyping));

  /* The Properties Text box follows an edit made in Card Fields, so typing in
     it afterwards extends that edit instead of writing the old text back. */
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.select(editor.findBySlot('title')[0]);
  });
  await page.fill('#ff_title', 'Ember Wyrm');
  await page.waitForTimeout(250);
  const staleText = { shown: await page.inputValue('#pText') };
  await page.click('#pText');
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await page.waitForTimeout(250);
  staleText.after = await page.evaluate(() => window.TCGForge.editor.findBySlot('title')[0].text);
  check('the properties text box follows Card Fields, so typing there keeps the edit',
    staleText.shown === 'Ember Wyrm' && staleText.after === 'Ember Wyrm!', JSON.stringify(staleText));

  /* Placing a background sends it to the back; the Layers list has to say so,
     or a drag there moves the wrong layer. Properties shows the fitted size. */
  await page.click('#assetTabs [data-cat="backgrounds"]');
  await page.waitForTimeout(400);
  await page.click('#assetGrid > *:first-child').catch(() => {});
  await page.waitForTimeout(600);
  const placedBg = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const objs = editor.objects();
    const canvas = objs.map((o) => o.tcgId);
    const rows = Array.from(document.querySelectorAll('#layerList .layer-row'))
      .map((r) => objs[Number(r.dataset.index)]?.tcgId);
    const labels = Array.from(document.querySelectorAll('#layerList .layer-row .layer-name')).map((n) => n.textContent);
    const sel = editor.selection()[0];
    return { bottomIsBg: /^Background/.test(objs[0]?.tcgName || ''),
      listTop: labels[0], listBottom: labels[labels.length - 1],
      rowsMatch: JSON.stringify(rows.slice().reverse()) === JSON.stringify(canvas) || JSON.stringify(rows) === JSON.stringify(canvas),
      pW: Number(document.getElementById('pW').value), width: Math.round(sel?.getScaledWidth() || 0) };
  });
  await page.click('#assetTabs [data-cat="frames"]').catch(() => {});
  check('a placed background is listed at the bottom of the layers, at its fitted size',
    placedBg.bottomIsBg && /^Background/.test(placedBg.listBottom || '') && placedBg.rowsMatch &&
      placedBg.pW === placedBg.width, JSON.stringify(placedBg));

  /* A locked layer, picked from the Layers panel, is not moved by the arrow
     keys or removed by Delete; the toast says why. */
  const lockIndex = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.canvas.discardActiveObject();
    const objs = editor.objects();
    return objs.indexOf(objs.find((o) => o.tcgSlot === 'title'));
  });
  await page.click(`#layerList .layer-row[data-index="${lockIndex}"] .layer-btn[title^="Lock"]`).catch(() => {});
  await page.waitForTimeout(150);
  await page.click(`#layerList .layer-row[data-index="${lockIndex}"] .layer-name`).catch(() => {});
  await page.waitForTimeout(150);
  const lockBefore = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const o = editor.findBySlot('title')[0];
    return { left: o.left, count: editor.objects().length, selected: editor.selection().includes(o), locked: o.selectable === false };
  });
  await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.press('Delete');
  await page.waitForTimeout(200);
  const lockAfter = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const o = editor.findBySlot('title')[0];
    return { left: o?.left, count: editor.objects().length,
      toast: Array.from(document.querySelectorAll('#toasts .toast')).map((n) => n.textContent).pop() || '' };
  });
  await page.click(`#layerList .layer-row[data-index="${lockIndex}"] .layer-btn[title^="Lock"]`).catch(() => {});
  check('a locked layer picked from the Layers panel is not nudged or deleted from the keyboard',
    lockBefore.locked && lockBefore.selected && lockAfter.left === lockBefore.left &&
      lockAfter.count === lockBefore.count && /locked/i.test(lockAfter.toast),
    JSON.stringify({ lockBefore, lockAfter }));

  /* A column set to "ignore" in the batch dialog stays ignored when the dialog
     is opened again. */
  const ignoreCsv = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tcg-smoke-')), 'ignore.csv');
  fs.writeFileSync(ignoreCsv, 'title,rules\nFire,Burn it\nIce,Freeze\n');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+b');
  await page.waitForSelector('#modalBody', { timeout: 5000 }).catch(() => {});
  const ignoreChooser = page.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null);
  await page.click('#modalBody button:text-is("Load file…")', { timeout: 3000 }).catch(() => {});
  const ignoreFile = await ignoreChooser;
  if (ignoreFile) await ignoreFile.setFiles(ignoreCsv);
  await page.waitForTimeout(400);
  await page.selectOption('#modalBody select[aria-label="Slot for column title"]', '-', { timeout: 3000 }).catch(() => {});
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await page.keyboard.press('Control+b');
  await page.waitForTimeout(400);
  const ignoredMap = await page.$$eval('#modalBody .map-row select', (ns) => ns.map((n) => [n.getAttribute('aria-label'), n.value]));
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  check('a column set to ignore in the batch dialog stays ignored when it is reopened',
    JSON.stringify(ignoredMap) === JSON.stringify([['Slot for column title', '-'], ['Slot for column rules', 'rules']]),
    JSON.stringify(ignoredMap));

  /* ---- per-card changes (0.11.0) --------------------------------------- */
  /* A layer made the card's own keeps that card's position, turn and colour;
     every other card, the saved layout, a template built from it and a copy of
     the layer all see the layout. */
  const ownLayer = await page.evaluate(async () => {
    try {
      const { state, api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const p = await import('/js/core/project.js');
      const cards = await import('/js/core/cards.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      t.setFieldText('title', 'First');
      await cards.addCard();
      t.setFieldText('title', 'Second');
      await cards.addCard();
      t.setFieldText('title', 'Third');
      await cards.switchCard(1);
      const title = () => editor.findBySlot('title')[0];
      const look = () => {
        const o = title();
        return { left: Math.round(o.left), top: Math.round(o.top), angle: o.angle, fill: o.fill, own: !!o.tcgBase };
      };
      const base = look();
      const allowed = { title: cards.canOverride(title()), art: cards.canOverride(editor.findBySlot('art')[0]) };
      cards.setOverride(title(), true);
      title().set({ left: title().left + 60, top: title().top + 40, angle: 5, fill: '#ff0000' });
      editor.touch();
      const second = look();
      await cards.switchCard(0);
      const first = look();
      await cards.switchCard(2);
      const third = look();
      await cards.switchCard(1);
      const back = look();
      const template = JSON.stringify(t.buildTemplate({ name: 'Smoke Own' }).canvas);
      await p.saveProject({ name: 'Smoke Own Layer', path: null });
      const saved = await api.readJSON(state.project.path);
      const savedTitle = saved.canvas.objects.find((o) => o.tcgSlot === 'title');
      const id = title().tcgId;
      await p.openProjectPath(state.project.path);
      const reopened = { ...look(), active: cards.activeIndex(), dirty: state.dirty };
      await cards.switchCard(0);
      reopened.first = look();
      await cards.switchCard(1);
      editor.select(title());
      await editor.duplicate();
      const copy = editor.canvas.getActiveObject();
      const copyOwn = !!copy?.tcgBase;
      editor.remove([copy]);
      await api.trash(state.project.path).catch(() => {});
      await api.trash(`${state.project.path}.bak`).catch(() => {});
      return {
        allowed, base, second, first, third, back, reopened, copyOwn,
        savedTitle: { left: Math.round(savedTitle.left), fill: savedTitle.fill, own: 'tcgBase' in savedTitle },
        savedCanvasClean: !JSON.stringify(saved.canvas).includes('tcgBase'),
        templateClean: !template.includes('tcgBase') && !template.includes('#ff0000'),
        savedOverrides: saved.cards.map((c) => c.overrides?.[id] || null),
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  const sameLook = (a, b) => a && b && a.left === b.left && a.top === b.top && a.angle === b.angle && a.fill === b.fill;
  check('a layer changed on one card keeps the change there and nowhere else',
    ownLayer.allowed?.title === true && ownLayer.allowed.art === false &&
      ownLayer.second.own && ownLayer.second.left === ownLayer.base.left + 60 &&
      ownLayer.second.top === ownLayer.base.top + 40 && ownLayer.second.fill === '#ff0000' &&
      sameLook(ownLayer.first, ownLayer.base) && !ownLayer.first.own &&
      sameLook(ownLayer.third, ownLayer.base) && sameLook(ownLayer.back, ownLayer.second) &&
      ownLayer.copyOwn === false,
    JSON.stringify(ownLayer));
  check('a card\'s own changes are saved apart from the layout and come back on reopen',
    ownLayer.savedCanvasClean && ownLayer.templateClean && ownLayer.savedTitle?.left === ownLayer.base?.left &&
      ownLayer.savedTitle.own === false && ownLayer.savedOverrides?.[0] === null && ownLayer.savedOverrides[2] === null &&
      ownLayer.savedOverrides[1]?.left === ownLayer.second.left && ownLayer.savedOverrides[1]?.angle === 5 &&
      ownLayer.savedOverrides[1]?.fill === '#ff0000' && !('scaleX' in ownLayer.savedOverrides[1]) &&
      sameLook(ownLayer.reopened, ownLayer.second) && ownLayer.reopened.active === 1 &&
      ownLayer.reopened.dirty === false && sameLook(ownLayer.reopened.first, ownLayer.base),
    JSON.stringify({ saved: ownLayer.savedOverrides, reopened: ownLayer.reopened, savedTitle: ownLayer.savedTitle }));

  /* Rendering: every card is drawn with its own changes, and a spreadsheet
     run — started while a card with a change is on screen — is drawn from the
     layout. Pixels are read back from the rendered images. */
  const ownRender = await page.evaluate(async () => {
    try {
      const { api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      const batch = await import('/js/core/batch.js');
      await t.applyTemplate(await api.readJSON('templates/blank-starter.json'));
      const block = editor.insert('rect');
      block.set({ left: 100, top: 100, width: 160, height: 160, scaleX: 1, scaleY: 1, angle: 0, fill: '#00ff00',
        stroke: null, strokeWidth: 0, originX: 'left', originY: 'top', tcgName: 'Block' });
      block.setCoords();
      editor.touch();
      await cards.addCard();
      await cards.addCard();
      await cards.switchCard(1);
      cards.setOverride(block, true);
      block.set({ left: 400, top: 600, fill: '#ff00ff', scaleX: 1.5 });
      // Resizing a box folds its scale into its width, as a drag does.
      editor.bakeScale(block);
      editor.touch();
      const pixel = async (url, x, y) => {
        const img = new Image();
        img.src = url;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        const g = c.getContext('2d');
        g.drawImage(img, 0, 0);
        return Array.from(g.getImageData(x, y, 1, 1).data.slice(0, 3)).join(',');
      };
      const urls = await cards.renderCards({ multiplier: 1 });
      const set = [];
      for (const url of urls) {
        set.push({ base: await pixel(url, 180, 180), moved: await pixel(url, 480, 680), wide: await pixel(url, 630, 680),
          edge: await pixel(url, 300, 180) });
      }
      const sheet = [];
      await batch.runBatch({
        rows: [{ title: 'Row' }], mapping: { title: 'title' },
        options: { multiplier: 1, pattern: '{n}', sink: (url) => sheet.push(url) },
      });
      const row = { base: await pixel(sheet[0], 180, 180), moved: await pixel(sheet[0], 480, 680) };
      const preview = await batch.renderRow({ title: 'Preview' }, { title: 'title' }, { multiplier: 1 });
      const previewed = { base: await pixel(preview, 180, 180), moved: await pixel(preview, 480, 680) };
      return {
        set, row, previewed,
        saved: cards.cardList()[1].overrides,
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  const green = '0,255,0';
  const magenta = '255,0,255';
  check('every card renders with its own changes, and a spreadsheet run renders the layout',
    ownRender.set?.length === 3 &&
      ownRender.set[0].base === green && ownRender.set[0].moved !== magenta &&
      ownRender.set[1].base !== green && ownRender.set[1].moved === magenta && ownRender.set[1].wide === magenta &&
      ownRender.set[0].edge !== green && ownRender.set[2].edge !== green &&
      Object.values(ownRender.saved || {})[0]?.width === 240 &&
      ownRender.set[2].base === green && ownRender.set[2].moved !== magenta &&
      ownRender.row.base === green && ownRender.row.moved !== magenta &&
      ownRender.previewed.base === green && ownRender.previewed.moved !== magenta,
    JSON.stringify(ownRender));

  /* The Properties box, with real clicks and keys: tick it, nudge the layer,
     step to the next card and back, untick it. */
  await page.evaluate(async () => {
    const { api, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const cards = await import('/js/core/cards.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    await cards.addCard();
    await cards.switchCard(0);
    state.setDirty(false);
  });
  await page.waitForTimeout(300);
  const ownUiAt = await canvasPoint('title');
  await page.mouse.click(ownUiAt.x, ownUiAt.y);
  await page.waitForTimeout(150);
  const ownUi = { artDisabled: null };
  ownUi.before = await page.evaluate(() => ({
    left: window.TCGForge.editor.findBySlot('title')[0].left,
    disabled: document.querySelector('#pCardOnly').disabled,
    checked: document.querySelector('#pCardOnly').checked,
  }));
  await page.click('#pCardOnly', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(150);
  ownUi.ticked = await page.evaluate(() => ({
    own: !!window.TCGForge.editor.findBySlot('title')[0].tcgBase,
    badge: Array.from(document.querySelectorAll('#layerList .layer-own')).map((n) => n.textContent),
    hint: document.querySelector('#pCardOnlyHint').textContent,
    dirty: window.TCGForge.state.dirty,
  }));
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('Shift+ArrowRight');
  await page.waitForTimeout(100);
  const ownLeft = () => page.evaluate(() => ({
    left: window.TCGForge.editor.findBySlot('title')[0].left,
    badge: document.querySelectorAll('#layerList .layer-own').length,
  }));
  ownUi.nudged = await ownLeft();
  await page.keyboard.press('PageDown');
  await page.waitForTimeout(700);
  ownUi.nextCard = await ownLeft();
  await page.keyboard.press('PageUp');
  await page.waitForTimeout(700);
  ownUi.backAgain = await ownLeft();
  await page.mouse.click(ownUiAt.x + 10, ownUiAt.y);
  await page.waitForTimeout(150);
  ownUi.boxBack = await page.evaluate(() => document.querySelector('#pCardOnly').checked);
  await page.click('#pCardOnly', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(150);
  ownUi.unticked = await ownLeft();
  await page.evaluate(() => window.TCGForge.editor.select(window.TCGForge.editor.findBySlot('art')[0]));
  await page.waitForTimeout(150);
  ownUi.artDisabled = await page.evaluate(() => document.querySelector('#pCardOnly').disabled);
  await page.evaluate(() => window.TCGForge.editor.canvas.discardActiveObject());
  check('the Only on this card box makes a layer the card\'s own and gives it back',
    ownUi.before.disabled === false && ownUi.before.checked === false && ownUi.ticked.own === true &&
      JSON.stringify(ownUi.ticked.badge) === '["this card"]' && ownUi.ticked.dirty === true &&
      ownUi.nudged.left === ownUi.before.left + 10 &&
      ownUi.nextCard.left === ownUi.before.left && ownUi.nextCard.badge === 0 &&
      ownUi.backAgain.left === ownUi.before.left + 10 && ownUi.backAgain.badge === 1 && ownUi.boxBack === true &&
      ownUi.unticked.left === ownUi.before.left && ownUi.unticked.badge === 0 && ownUi.artDisabled === true,
    JSON.stringify(ownUi));

  /* ---- 0.11.0 bug guards ----------------------------------------------- */
  /* A two-card project, the second card's art slowed down so a switch to it
     takes a moment: the window in which a save or an undo used to act on the
     wrong card. */
  const slowStar = async (ms) => {
    await page.unroute('**/assets/icons/star.svg').catch(() => {});
    if (ms) {
      await page.route('**/assets/icons/star.svg', async (route) => {
        await new Promise((r) => setTimeout(r, ms));
        await route.continue();
      });
    }
  };
  const switchPair = async (name) => page.evaluate(async (projectName) => {
    const { state, api, editor, history } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const p = await import('/js/core/project.js');
    const cards = await import('/js/core/cards.js');
    const batch = await import('/js/core/batch.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    await batch.applyRow({ title: 'Card One', art: 'assets/icons/gem.svg' }, { title: 'title', art: 'art' });
    await cards.addCard();
    await batch.applyRow({ title: 'Card Two', art: 'assets/icons/star.svg' }, { title: 'title', art: 'art' });
    await cards.switchCard(0);
    history.reset();
    await p.saveProject({ name: projectName, path: null });
    document.activeElement?.blur?.();
    editor.canvas.discardActiveObject();
    return state.project.path;
  }, name);

  const switchSavePath = await switchPair('Smoke Switch Save');
  await slowStar(1500);
  await page.keyboard.press('PageDown');
  await page.waitForTimeout(150);
  await page.keyboard.press('Control+s');
  await page.waitForTimeout(2600);
  const switchSave = await page.evaluate(async (file) => {
    const { state, api, editor } = window.TCGForge;
    const cards = await import('/js/core/cards.js');
    const saved = await api.readJSON(file).catch(() => null);
    const out = {
      saved: saved?.cards?.map((c) => [c.values.title, c.values.art]),
      memory: cards.cardList().map((c) => c.values.title),
      canvas: editor.findBySlot('title')[0]?.text,
      active: cards.activeIndex(),
      dirty: state.dirty,
    };
    return out;
  }, switchSavePath);
  check('a save pressed while a card is still switching writes each card as itself',
    JSON.stringify(switchSave.saved) ===
      JSON.stringify([['Card One', 'assets/icons/gem.svg'], ['Card Two', 'assets/icons/star.svg']]) &&
      JSON.stringify(switchSave.memory) === JSON.stringify(['Card One', 'Card Two']) &&
      switchSave.canvas === 'Card Two' && switchSave.active === 1,
    JSON.stringify(switchSave));

  /* Undo pressed mid-switch must not load the other card's step over the
     switch — that left two art layers in one slot. */
  await slowStar(0);
  await switchPair('Smoke Switch Undo');
  await page.evaluate(async () => {
    const { editor, history } = window.TCGForge;
    const f = await import('/js/core/templates.js');
    f.setFieldText('title', 'Card One edited');
    editor.touch();
    history.flush();
    document.activeElement?.blur?.();
  });
  await slowStar(1500);
  await page.keyboard.press('PageDown');
  await page.waitForTimeout(150);
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(2600);
  const switchUndo = await page.evaluate(async () => {
    const { editor, api, state } = window.TCGForge;
    const cards = await import('/js/core/cards.js');
    const out = {
      artLayers: editor.findBySlot('art').length,
      title: editor.findBySlot('title')[0]?.text,
      active: cards.activeIndex(),
      first: cards.cardList()[0].values.title,
    };
    await api.trash(state.project.path).catch(() => {});
    await api.trash(`${state.project.path}.bak`).catch(() => {});
    return out;
  });
  await page.evaluate(async (file) => {
    const { api } = window.TCGForge;
    await api.trash(file).catch(() => {});
    await api.trash(`${file}.bak`).catch(() => {});
  }, switchSavePath);
  check('an undo pressed while a card is still switching leaves one art layer on the new card',
    switchUndo.artLayers === 1 && switchUndo.title === 'Card Two' && switchUndo.active === 1 &&
      switchUndo.first === 'Card One edited',
    JSON.stringify(switchUndo));

  /* Two undos pressed faster than a step can load land two steps back, with
     both steps still there to redo. */
  await slowStar(0);
  await page.evaluate(async () => {
    const { api, editor, history } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const batch = await import('/js/core/batch.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    history.reset();
    t.setFieldText('title', 'T1'); editor.touch(); history.flush();
    await batch.applyRow({ art: 'assets/icons/star.svg' }, { art: 'art' }); editor.touch(); history.flush();
    t.setFieldText('title', 'T2'); editor.touch(); history.flush();
    editor.canvas.discardActiveObject();
    document.activeElement?.blur?.();
  });
  await slowStar(400);
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(40);
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(1500);
  await slowStar(0);
  const quickUndos = await page.evaluate(async () => {
    const { editor, history } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    return { ...history.status(), title: editor.findBySlot('title')[0]?.text,
      art: t.isPlacedArt(editor.findBySlot('art')[0]), artLayers: editor.findBySlot('art').length,
      locked: history.locked };
  });
  check('two quick undos step back twice and keep both steps to redo',
    quickUndos.index === 1 && quickUndos.depth === 4 && quickUndos.title === 'T1' && quickUndos.art === false &&
      quickUndos.artLayers === 1 && quickUndos.locked === false,
    JSON.stringify(quickUndos));

  /* A first save under a name another project already has asks before it
     replaces that file. */
  const clash = await page.evaluate(async () => {
    const { api, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const p = await import('/js/core/project.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    t.setFieldText('title', 'The first card');
    await p.saveProject({ name: 'Smoke Clash', path: null });
    const first = state.project.path;
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    t.setFieldText('title', 'A different card');
    state.setDirty(true);
    return { first, pathAfterTemplate: state.project.path };
  });
  await page.fill('#projectName', 'Smoke Clash');
  await page.keyboard.press('Control+s');
  await page.waitForTimeout(500);
  clash.asked = await page.isVisible('#modalFoot .btn.danger').catch(() => false);
  await page.click('#modalFoot button:text-is("Cancel")', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(300);
  clash.afterCancel = await page.evaluate(async (file) => {
    const { api, state } = window.TCGForge;
    const data = await api.readJSON(file).catch(() => null);
    const title = data?.cards?.[0]?.values?.title;
    return { title, path: state.project.path, dirty: state.dirty };
  }, clash.first);
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('Control+s');
  await page.waitForTimeout(500);
  await page.click('#modalFoot .btn.danger', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(600);
  clash.afterReplace = await page.evaluate(async (file) => {
    const { api, state } = window.TCGForge;
    const data = await api.readJSON(file).catch(() => null);
    const out = { title: data?.cards?.[0]?.values?.title, path: state.project.path, dirty: state.dirty };
    await api.trash(file).catch(() => {});
    await api.trash(`${file}.bak`).catch(() => {});
    return out;
  }, clash.first);
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  check('saving a new project under a name already taken asks before replacing that file',
    clash.pathAfterTemplate === null && clash.asked === true &&
      clash.afterCancel.title === 'The first card' && clash.afterCancel.path === null &&
      clash.afterCancel.dirty === true &&
      clash.afterReplace.title === 'A different card' && clash.afterReplace.path === clash.first,
    JSON.stringify(clash));

  /* A name typed into Properties is kept when the next thing the user does is
     click another layer on the canvas. */
  await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
  });
  await page.waitForTimeout(300);
  const renameFrom = await canvasPoint('title');
  await page.mouse.click(renameFrom.x, renameFrom.y);
  await page.waitForTimeout(150);
  await page.click('#pName', { clickCount: 3 });
  await page.keyboard.type('Hero Banner');
  const renameTo = await canvasPoint('rules');
  await page.mouse.click(renameTo.x, renameTo.y);
  await page.waitForTimeout(250);
  const renamed = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    return { title: editor.findBySlot('title')[0].tcgName, rules: editor.findBySlot('rules')[0].tcgName,
      selected: editor.canvas.getActiveObject()?.tcgSlot, box: document.querySelector('#pName').value };
  });
  check('a layer name typed in Properties is kept when another layer is clicked on the canvas',
    renamed.title === 'Hero Banner' && renamed.rules !== 'Hero Banner' && renamed.selected === 'rules' &&
      renamed.box === renamed.rules,
    JSON.stringify(renamed));

  /* Raising or lowering several layers moves them as one block, in their own
     stacking order, whichever order they were picked in. */
  const blockOrder = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const p = await import('/js/core/project.js');
    await p.newProject({});
    const make = (name) => {
      const o = editor.insert('rect');
      o.set('tcgName', name);
      return o;
    };
    const [A, B, C, D] = ['A', 'B', 'C', 'D'].map(make);
    const names = () => editor.objects().filter((o) => /^[ABCD]$/.test(o.tcgName)).map((o) => o.tcgName).join('');
    const reset = () => [A, B, C, D].forEach((o, i) => editor.canvas.moveObjectTo(o, editor.objects().length - 4 + i));
    const run = (picked, action) => {
      reset();
      editor.select(picked);
      editor.order(action);
      const out = names();
      editor.canvas.discardActiveObject();
      return out;
    };
    return {
      start: names(),
      upAB: run([A, B], 'up'),
      upBA: run([B, A], 'up'),
      bottomAB: run([A, B], 'bottom'),
      topBA: run([B, A], 'top'),
      downDC: run([D, C], 'down'),
      downCD: run([C, D], 'down'),
      upAtTop: run([C, D], 'up'),
    };
  });
  check('raising or lowering several layers moves them as one block',
    blockOrder.start === 'ABCD' && blockOrder.upAB === 'CABD' && blockOrder.upBA === 'CABD' &&
      blockOrder.bottomAB === 'ABCD' && blockOrder.topBA === 'CDAB' && blockOrder.downDC === 'ACDB' &&
      blockOrder.downCD === 'ACDB' && blockOrder.upAtTop === 'ABCD',
    JSON.stringify(blockOrder));

  /* A library font with a hyphen or underscore in its file name is applied
     under the family name it was registered as. */
  const fontName = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const { placeAsset } = await import('/js/ui/assetPanel.js');
    const { assets } = await import('/js/core/assets.js');
    const o = editor.insert('text');
    await placeAsset({ category: 'fonts', name: 'Smoke-Font_Bold', file: 'Smoke-Font_Bold.ttf',
      path: 'assets/fonts/Smoke-Font_Bold.ttf' });
    return { type: o?.type, family: o?.fontFamily, registered: assets.familyOf?.({ name: 'Smoke-Font_Bold' }) };
  });
  check('a library font is applied under the family name it was registered as',
    fontName.family === 'Smoke Font Bold' && fontName.registered === 'Smoke Font Bold',
    JSON.stringify(fontName));

  /* ---- 0.12.0 bug guards ------------------------------------------------ */
  await page.evaluate(async () => {
    const { api, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    state.setDirty(false);
  });
  await page.waitForTimeout(300);

  /* "Embed images" fetched each picture without asking whether the fetch
     worked, so a picture that had gone from the workspace was embedded as the
     server's JSON error — and the project could then never be opened again,
     even after the file came back. */
  const embedGone = await page.evaluate(async () => {
    try {
      const { api } = await import('/js/core/api.js');
      const t = await import('/js/core/templates.js');
      const p = await import('/js/core/project.js');
      const png =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ' +
        'AAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      const up = await api.uploadAsset({ category: 'art', filename: 'smoke-embed-gone.png', dataURL: png });
      await t.setFieldImage('art', api.fileURL(up.path), { assetPath: up.path });
      await api.trash(up.path);
      const data = await p.serializeProject({ embed: true });
      let src = null;
      const walk = (list) => (list || []).forEach((o) => {
        if (o.tcgAsset === up.path) src = o.src;
        walk(o.objects);
      });
      walk(data.canvas.objects);
      t.clearFieldImage?.('art');
      return { path: up.path, src: String(src).slice(0, 60) };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('embedding a picture that has gone keeps its path instead of an error page',
    !embedGone.error && embedGone.src === `/files/${embedGone.path}`, JSON.stringify(embedGone));

  /* A file dropped straight into an asset folder keeps its own name, and a
     "#" or "?" in it cut the address short: the library listed it and every
     attempt to load it was a 404. */
  const hashName = await page.evaluate(async () => {
    try {
      const { api } = await import('/js/core/api.js');
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#0f0"/></svg>';
      const path = 'assets/art/smoke hash #1?.svg';
      await api.post('/api/write', { path, content: svg });
      const listing = await api.request('/api/assets');
      const item = (listing.assets?.art || listing.art || []).find((a) => a.path === path);
      const listed = item ? (await fetch(item.url)).status : null;
      const direct = (await fetch(api.fileURL(path))).status;
      await api.trash(path).catch(() => {});
      return { found: !!item, listed, direct };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a library file with # or ? in its name can be loaded',
    hashName.found && hashName.listed === 200 && hashName.direct === 200, JSON.stringify(hashName));

  /* Artwork a card names that would not load was remembered while the card
     was on screen — but not across a save and reopen, so stepping off that
     card after reopening wrote null over the path. */
  const lostArt = await page.evaluate(async () => {
    try {
      const c = await import('/js/core/cards.js');
      const p = await import('/js/core/project.js');
      await c.addCard();
      c.cardList()[0].values.art = 'assets/art/smoke-missing-art.png';
      await c.switchCard(0);
      const saved = await p.serializeProject();
      await p.openProjectData(saved);
      await c.switchCard(1);
      const after = c.cardList()[0].values.art;
      const resaved = (await p.serializeProject()).cards[0].values.art;
      return { saved: saved.cards[0].values.art, after, resaved };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('art that would not load survives a reopen and a card switch',
    lostArt.after === 'assets/art/smoke-missing-art.png' && lostArt.resaved === lostArt.after,
    JSON.stringify(lostArt));

  /* "Save an editable project file per card" wrote straight over any project
     of the same name, with none of the backup an ordinary save keeps — and
     then (0.32.0) a second run wrote the first run's file over that backup.
     A hand-made file is now never replaced: the run's goes beside it. */
  const batchBak = await page.evaluate(async () => {
    try {
      const { api } = await import('/js/core/api.js');
      const b = await import('/js/core/batch.js');
      await api.writeJSON('projects/smoke-batch-own.json', { format: 'tcgforge.project', name: 'Hand-made' });
      const run = () => b.runBatch({
        rows: [{ title: 'Own' }], mapping: { title: 'title' },
        options: { pattern: 'smoke-batch-own', subfolder: '', saveProjects: true, multiplier: 1 },
      });
      await run();
      await run();
      const now = await api.readJSON('projects/smoke-batch-own.json').catch(() => null);
      const beside = await api.readJSON('projects/smoke-batch-own-2.json').catch(() => null);
      const names = (await api.listFolder('projects')).map((e) => e.name).filter((n) => n.startsWith('smoke-batch-own'));
      for (const name of names) await api.trash(`projects/${name}`).catch(() => {});
      await api.trash('exports/smoke-batch-own.png').catch(() => {});
      return { now: now?.name, beside: beside?.cards?.[0]?.values?.title, names: names.sort().join(' ') };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a batch run never replaces a project file saved by hand, however often it runs',
    batchBak.now === 'Hand-made' && batchBak.beside === 'Own'
      && batchBak.names === 'smoke-batch-own-2.json smoke-batch-own.json', JSON.stringify(batchBak));

  /* Opening a dialog from the keyboard left focus on the toolbar button
     behind it whenever the dialog's first input was a hidden file picker. */
  await page.evaluate(() => window.TCGForge.state.setDirty(false));
  await page.focus('[data-action="open-project"]');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#modalRoot:not([hidden])', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(300);
  const dialogFocus = await page.evaluate(() => {
    const a = document.activeElement;
    const inModal = !!a?.closest('.modal');
    return { tag: a?.tagName, type: a?.type || '', inModal };
  });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  check('a dialog opened from the keyboard takes the focus',
    dialogFocus.inModal && dialogFocus.type !== 'file', JSON.stringify(dialogFocus));

  /* The server took a JSON array as a request and answered with a 500 from
     deep inside the handler; anything but an object is a 400 now. */
  const arrayBody = await rawRequest({
    method: 'POST', path: '/api/write',
    headers: { 'Content-Type': 'application/json' }, body: '[1]',
  });
  check('a request body that is not a JSON object is refused as a bad request',
    arrayBody.status === 400, `POST [1] → ${arrayBody.status}`);

  /* Every write used the same temp file, so two writes to one path at the
     same moment could rename or remove each other's and one came back 404. */
  const racing = [];
  for (let round = 0; round < 4; round += 1) {
    const batch = await Promise.all(Array.from({ length: 8 }, (_, i) => rawRequest({
      method: 'POST', path: '/api/write',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'projects/smoke-racing.json', content: JSON.stringify({ i, pad: 'x'.repeat(150000) }) }),
    })));
    racing.push(...batch.map((r) => r.status));
  }
  await page.evaluate(async () => {
    const { api } = await import('/js/core/api.js');
    await api.trash('projects/smoke-racing.json').catch(() => {});
  });
  check('simultaneous writes to one file all succeed',
    racing.length === 32 && racing.every((s) => s === 200),
    `${racing.filter((s) => s === 200).length}/32 → 200`);

  /* Serving the network (--host 0.0.0.0) used to switch the Host check off
     altogether, so a page arriving under its own DNS name — a rebinding
     attack on the user's own browser — could write to the workspace. Any
     address that is not 127.0.0.1 counts as serving the network; 127.0.0.2
     says so without opening a port to the network (or a firewall prompt),
     except on macOS, which only answers on 127.0.0.1. */
  const network = await (async () => {
    const { spawn } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const launcher = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'launch.py');
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tcg-network-'));
    const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const bind = process.platform === 'darwin' ? '0.0.0.0' : '127.0.0.2';
    const child = spawn(python, ['-u', launcher, '--no-browser', '--host', bind, '--port', '7960',
      '--workspace', scratch, '--allow-host', 'cards.example'], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      const port = await new Promise((resolve) => {
        let out = '';
        const timer = setTimeout(() => resolve(null), 8000);
        child.stdout.on('data', (chunk) => {
          out += chunk;
          const m = out.match(/running\s*:\s*http:\/\/[^:]+:(\d+)\//);
          if (m) { clearTimeout(timer); resolve(Number(m[1])); }
        });
        child.on('exit', () => { clearTimeout(timer); resolve(null); });
      });
      if (!port) return { error: 'launcher did not start' };
      const probe = (host) => new Promise((resolve) => {
        const req = http.request({ host: bind === '0.0.0.0' ? '127.0.0.1' : bind, port, path: '/api/status',
          headers: { Host: `${host}:${port}` } },
          (res) => { res.resume(); resolve(res.statusCode); });
        req.on('error', () => resolve(null));
        req.end();
      });
      return {
        rebound: await probe('cards.evil.example'),
        address: await probe('192.168.1.20'),
        named: await probe('cards.example'),
        loopback: await probe('localhost'),
      };
    } catch (err) {
      return { error: err.message };
    } finally {
      child.kill();
    }
  })();
  check('serving the network still refuses a name nobody gave the server',
    network.rebound === 403 && network.address === 200 && network.named === 200 && network.loopback === 200,
    JSON.stringify(network));

  /* Every error the app reports is a toast, and the toasts were silent to a
     screen reader. */
  const spoken = await page.evaluate(async () => {
    const { toast } = await import('/js/ui/dialogs.js');
    toast('Smoke error', 'err', 400);
    const host = document.querySelector('#toasts');
    const last = host.lastElementChild;
    return { live: host.getAttribute('aria-live'), role: host.getAttribute('role'), errRole: last?.getAttribute('role') };
  });
  check('toasts are announced, and errors interrupt',
    spoken.live === 'polite' && spoken.role === 'status' && spoken.errRole === 'alert', JSON.stringify(spoken));

  /* ---- icons in text ---------------------------------------------------- */

  /* The shipped icon font is what the builder makes from the shipped icons,
     byte for byte — so it is reproducible and cannot drift from the SVGs —
     and a rebuild keeps every icon's code point, because a card's text stores
     the code point itself. */
  const iconBuild = await (async () => {
    const { spawnSync } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const builder = path.join(root, 'tools', 'build_icon_font.py');
    const shipped = ['element-air', 'element-dark', 'element-earth', 'element-fire', 'element-light',
      'element-water', 'gem', 'heart', 'shield', 'skull', 'star', 'sword'];
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tcg-icons-'));
    const icons = path.join(scratch, 'icons');
    fs.mkdirSync(icons);
    for (const name of shipped) {
      fs.copyFileSync(path.join(root, 'workspace', 'assets', 'icons', `${name}.svg`), path.join(icons, `${name}.svg`));
    }
    const out = path.join(scratch, 'Forge-Icons.ttf');
    const run = (...args) => spawnSync(python, [builder, '--icons', icons, '--out', out, ...args], { encoding: 'utf8' });
    const first = run();
    if (first.status !== 0) return { error: first.stderr || first.error?.message || 'builder failed' };
    const same = Buffer.compare(fs.readFileSync(out),
      fs.readFileSync(path.join(root, 'workspace', 'assets', 'fonts', 'Forge-Icons.ttf'))) === 0;
    const table = () => Object.fromEntries(run('--list').stdout.trim().split('\n')
      .map((line) => line.match(/U\+([0-9A-F]+)\s+\{(.+)\}/)).filter(Boolean).map((m) => [m[2], m[1]]));
    const before = table();
    // A new icon that sorts first, and one taken away.
    fs.copyFileSync(path.join(icons, 'star.svg'), path.join(icons, 'aaa-new.svg'));
    fs.rmSync(path.join(icons, 'gem.svg'));
    run();
    const after = table();
    const kept = shipped.filter((n) => n !== 'gem').every((n) => before[n] && before[n] === after[n]);
    return { same, count: Object.keys(before).length, gem: before.gem, kept, added: after['aaa-new'], gone: !after.gem };
  })().catch((err) => ({ error: err.message }));
  check('the icon font is rebuilt from the icons byte for byte, keeping every code point',
    iconBuild.same && iconBuild.count === 12 && iconBuild.gem === 'E006' && iconBuild.kept &&
      iconBuild.added === 'E00C' && iconBuild.gone,
    JSON.stringify(iconBuild));

  /* The app reads the icon names out of the font, and the canvas draws and
     measures an icon from it: two icons paint different shapes (a missing
     glyph paints the same box for both) at the font's own advance width. */
  const iconPaint = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const icons = await import('/js/core/icons.js');
      const list = icons.iconList();
      const gem = list.find((i) => i.name === 'gem');
      const o = editor.insert('text');
      o.set({ left: 20, top: 20, width: 500, fontSize: 300, fill: '#ff00ff', text: '\ue007', opacity: 1 });
      o.initDimensions();
      const advance = Math.round(o.getLineWidth(0));
      const mask = () => new Promise((resolve) => {
        const url = editor.toDataURL({ multiplier: 1 });
        const img = new Image();
        img.onload = () => {
          const c = document.createElement('canvas');
          c.width = img.width;
          c.height = img.height;
          const ctx = c.getContext('2d');
          ctx.drawImage(img, 0, 0);
          const d = ctx.getImageData(20, 20, 420, 420).data;
          let ink = 0;
          let hash = 0;
          for (let i = 0; i < d.length; i += 4) {
            const on = d[i] > 200 && d[i + 1] < 80 && d[i + 2] > 200;
            if (on) { ink += 1; hash = (hash * 31 + i) % 1000000007; }
          }
          resolve({ ink, hash });
        };
        img.src = url;
      });
      const heart = await mask();
      o.set('text', '\ue00a');
      o.initDimensions();
      editor.canvas.requestRenderAll();
      const star = await mask();
      editor.canvas.remove(o);
      editor.touch();
      return {
        count: list.length, gem: gem?.char.codePointAt(0).toString(16), families: icons.iconFamilies(),
        loaded: document.fonts.check('20px "Forge Icons"'), advance, heart, star,
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('icons are read from the font and drawn on the canvas at their own width',
    !iconPaint.error && iconPaint.count === 12 && iconPaint.gem === 'e006' && iconPaint.loaded &&
      Math.abs(iconPaint.advance - 291) <= 3 && iconPaint.heart.ink > 3000 && iconPaint.star.ink > 3000 &&
      iconPaint.heart.hash !== iconPaint.star.hash,
    JSON.stringify(iconPaint));

  /* Typed into Card Fields with real keys: a finished {name} becomes the icon
     in the box and on the card, the caret stays put, and braces that name no
     icon are left alone. */
  await page.evaluate(async () => {
    const { api, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    state.setDirty(false);
  });
  await page.waitForTimeout(300);
  await page.click('#ff_rules');
  await page.keyboard.press('Control+A');
  await page.keyboard.type('Pay {gem} and {nothing} now');
  await page.waitForTimeout(250);
  const typedIcon = await page.evaluate(() => ({
    field: document.querySelector('#ff_rules').value,
    canvas: window.TCGForge.editor.findBySlot('rules')[0].text,
    caret: document.querySelector('#ff_rules').selectionStart,
  }));
  check('{name} typed into a card field becomes the icon, on the card too',
    typedIcon.field === 'Pay \ue006 and {nothing} now' && typedIcon.canvas === typedIcon.field &&
      typedIcon.caret === typedIcon.field.length,
    JSON.stringify(typedIcon));

  /* The palette puts the icon at the caret of the box that had it last — not
     simply the first field — and gives that box the focus back (a real mouse
     click and a real keyboard press). */
  await page.click('#ff_rules');
  await page.keyboard.press('Control+A');
  await page.keyboard.type('Bolt');
  await page.keyboard.press('Home');
  await page.click('#iconPalette [data-icon="star"]');
  await page.keyboard.type(' ');
  await page.waitForTimeout(200);
  const paletteMouse = await page.evaluate(() => ({
    field: document.querySelector('#ff_rules').value,
    canvas: window.TCGForge.editor.findBySlot('rules')[0].text,
    focus: document.activeElement?.id,
  }));
  await page.focus('#iconPalette [data-icon="heart"]');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  const paletteKeys = await page.evaluate(() => ({
    field: document.querySelector('#ff_rules').value,
    focus: document.activeElement?.id,
  }));
  check('the icon palette inserts at the caret of the last text box',
    paletteMouse.field === '\ue00a Bolt' && paletteMouse.canvas === paletteMouse.field &&
      paletteMouse.focus === 'ff_rules' && paletteKeys.field === '\ue00a \ue007Bolt' && paletteKeys.focus === 'ff_rules',
    JSON.stringify({ paletteMouse, paletteKeys }));

  /* On the canvas a token turns into the icon when typing ends, and in the
     Properties text box as it is typed. A short title keeps it on one line,
     so End is the end of the text. */
  await page.fill('#ff_title', 'Bolt');
  await page.waitForTimeout(150);
  const titleLayer = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const o = editor.findBySlot('title')[0];
    const r = o.getBoundingRect();
    const z = editor.canvas.getZoom();
    const box = editor.canvas.upperCanvasEl.getBoundingClientRect();
    return { x: box.left + (r.left + 30) * z, y: box.top + (r.top + r.height / 2) * z };
  });
  await page.mouse.click(titleLayer.x, titleLayer.y);
  await page.mouse.dblclick(titleLayer.x, titleLayer.y);
  await page.keyboard.press('End');
  await page.keyboard.type(' {skull}');
  const whileTyping = await page.evaluate(() => window.TCGForge.editor.findBySlot('title')[0].text);
  await page.evaluate(() => window.TCGForge.editor.canvas.getActiveObject()?.exitEditing?.());
  await page.waitForTimeout(200);
  const canvasIcon = await page.evaluate(() => ({
    text: window.TCGForge.editor.findBySlot('title')[0].text,
    field: document.querySelector('#ff_title').value,
  }));
  await page.evaluate(() => window.TCGForge.editor.select(window.TCGForge.editor.findBySlot('rules')[0]));
  await page.waitForTimeout(200);
  await page.click('#pText');
  await page.keyboard.press('Control+A');
  await page.keyboard.type('Gain {heart}.');
  await page.waitForTimeout(200);
  const propsIcon = await page.evaluate(() => ({
    box: document.querySelector('#pText').value,
    canvas: window.TCGForge.editor.findBySlot('rules')[0].text,
  }));
  check('a token typed on the canvas or in Properties becomes the icon',
    whileTyping.endsWith(' {skull}') && canvasIcon.text.endsWith(' \ue009') && canvasIcon.field === canvasIcon.text &&
      propsIcon.box === 'Gain \ue007.' && propsIcon.canvas === propsIcon.box,
    JSON.stringify({ whileTyping, canvasIcon, propsIcon }));

  /* A spreadsheet cell's {name} is the icon on the rendered card, and the
     canvas comes back as it was. */
  const batchIcons = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const b = await import('/js/core/batch.js');
      const before = editor.findBySlot('rules')[0].text;
      const seen = [];
      const images = [];
      await b.runBatch({
        rows: [{ rules: 'Pay {gem}.' }, { rules: 'Pay {GEM} and {star}.' }],
        mapping: { rules: 'rules' },
        options: {
          multiplier: 1,
          sink: (url) => images.push(url),
          prepare: () => seen.push(editor.findBySlot('rules')[0].text),
        },
      });
      return { seen, images: images.length, after: editor.findBySlot('rules')[0].text === before };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a {name} in a spreadsheet cell renders as the icon',
    batchIcons.seen?.[0] === 'Pay \ue006.' && batchIcons.seen?.[1] === 'Pay \ue006 and \ue00a.' &&
      batchIcons.images === 2 && batchIcons.after,
    JSON.stringify(batchIcons));

  /* ---- 0.13.0: bug guards ---------------------------------------------- */

  /* A path the API hands out can be handed straight back. A `%` in a file
     name dropped into the workspace by hand was decoded a second time, so the
     server listed `set 100%41.json` and then looked for `set 100A.json`. */
  const percentName = await page.evaluate(async () => {
    try {
      const { api } = window.TCGForge;
      const path = 'projects/smoke 100%41.json';
      await api.writeJSON(path, { format: 'tcgforge.project', name: 'Percent Probe' });
      const listed = (await api.listProjects()).some((p) => p.path === path);
      const wrongTwin = (await api.listProjects()).some((p) => p.path === 'projects/smoke 100A.json');
      const read = await api.readJSON(path).then((d) => d.name).catch((e) => `error: ${e.message}`);
      const served = (await fetch(api.fileURL(path))).status;
      const trashed = await api.trash(path).then(() => true).catch(() => false);
      return { listed, wrongTwin, read, served, trashed };
    } catch (err) {
      return { error: err.message };
    }
  });
  const percentTraversal = await rawRequest({ path: '/files/assets/%2e%2e/%2e%2e/launch.py' });
  check('a file with % in its name reads, serves and trashes by the path the API lists',
    percentName.listed && !percentName.wrongTwin && percentName.read === 'Percent Probe' &&
      percentName.served === 200 && percentName.trashed && percentTraversal.status !== 200,
    JSON.stringify({ ...percentName, traversal: percentTraversal.status }));

  /* A code point is handed out once. Taking the newest icon out and adding
     another must not give the new one the old one's point — saved cards that
     held the old icon would quietly show the new one — and putting the file
     back restores the old point. A second font in the same folder starts
     after the first, instead of mapping U+E000 again. */
  const retiredIcons = await (async () => {
    const { spawnSync } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const builder = path.join(root, 'tools', 'build_icon_font.py');
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tcg-retired-'));
    const icons = path.join(scratch, 'icons');
    const fonts = path.join(scratch, 'fonts');
    fs.mkdirSync(icons);
    fs.mkdirSync(fonts);
    const shippedIcons = path.join(root, 'workspace', 'assets', 'icons');
    for (const file of fs.readdirSync(shippedIcons)) fs.copyFileSync(path.join(shippedIcons, file), path.join(icons, file));
    const out = path.join(fonts, 'Forge-Icons.ttf');
    fs.copyFileSync(path.join(root, 'workspace', 'assets', 'fonts', 'Forge-Icons.ttf'), out);
    const run = (dir, font, ...args) => spawnSync(python, [builder, '--icons', dir, '--out', font, ...args], { encoding: 'utf8' });
    const table = (font) => Object.fromEntries(run(icons, font, '--list').stdout.trim().split('\n')
      .map((line) => line.match(/U\+([0-9A-F]+)\s+\{(.+)\}/)).filter(Boolean).map((m) => [m[2], m[1]]));
    const before = table(out);
    fs.rmSync(path.join(icons, 'sword.svg'));
    const removed = run(icons, out);
    fs.copyFileSync(path.join(icons, 'gem.svg'), path.join(icons, 'axe.svg'));
    run(icons, out);
    const withAxe = table(out);
    fs.copyFileSync(path.join(shippedIcons, 'sword.svg'), path.join(icons, 'sword.svg'));
    run(icons, out);
    const restored = table(out);
    const runes = path.join(scratch, 'runes');
    fs.mkdirSync(runes);
    fs.copyFileSync(path.join(shippedIcons, 'star.svg'), path.join(runes, 'rune.svg'));
    const second = path.join(fonts, 'Rune-Icons.ttf');
    run(runes, second);
    const runeTable = table(second);
    return {
      sword: before.sword, warned: /sword/.test(removed.stderr || ''), axe: withAxe.axe,
      swordGone: !withAxe.sword, back: restored.sword, axeKept: restored.axe, rune: runeTable.rune,
      runeBytes: [...fs.readFileSync(second)],
    };
  })().catch((err) => ({ error: err.message }));
  check('the icon builder never hands one code point to two icons',
    retiredIcons.sword === 'E00B' && retiredIcons.warned && retiredIcons.swordGone && retiredIcons.axe === 'E00C' &&
      retiredIcons.back === 'E00B' && retiredIcons.axeKept === 'E00C' && retiredIcons.rune === 'E00D',
    JSON.stringify({ ...retiredIcons, runeBytes: retiredIcons.runeBytes?.length }));

  /* The app's side of the same promise: a second icon font that maps a point
     the first already maps (most icon fonts start at U+E000) is left out of
     the catalogue, because the canvas would draw the first font's glyph. */
  const sharedPoint = await page.evaluate(async () => {
    try {
      const icons = await import('/js/core/icons.js');
      // Forge Icons' own bytes under another family and with every name
      // changed: same code points, new names.
      const res = await fetch(window.TCGForge.api.fileURL('assets/fonts/Forge-Icons.ttf'));
      const bytes = new Uint8Array(await res.arrayBuffer());
      const text = new TextDecoder('latin1').decode(bytes);
      for (const name of ['element-air', 'gem']) {
        const at = text.indexOf(name);
        bytes[at] = 'z'.charCodeAt(0);
      }
      const added = icons.addIconFont('Smoke Clash Icons', bytes.buffer);
      const list = icons.iconList();
      return {
        added,
        clash: list.filter((i) => i.name === 'zlement-air' || i.name === 'zem').length,
        air: list.find((i) => i.name === 'element-air')?.family,
        families: icons.iconFamilies().includes('Smoke Clash Icons'),
        collapsed: icons.collapseIcons('Pay \ue006 or \ue000.'),
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('an icon font that reuses another font\'s code points cannot claim them',
    sharedPoint.added === 0 && sharedPoint.clash === 0 && sharedPoint.air === 'Forge Icons' &&
      !sharedPoint.families && sharedPoint.collapsed === 'Pay {gem} or {element-air}.',
    JSON.stringify(sharedPoint));

  /* The palette never types into a box that is out of sight. Properties →
     Text stays in the page, hidden, once the selection is not a text layer;
     an icon put there changed nothing anyone could see. */
  const hiddenTarget = await (async () => {
    await page.evaluate(async () => {
      const { editor, api } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      editor.select(editor.findBySlot('title')[0]);
      editor.emitSelection();
    });
    await page.click('#pText');
    await page.evaluate(() => {
      const { editor } = window.TCGForge;
      editor.select([]);
      editor.emitSelection();
    });
    const pTextShown = await page.evaluate(() => document.querySelector('#pText').checkVisibility());
    const firstField = await page.evaluate(() => document.querySelector('#fieldForm [data-icon-target]')?.id);
    const before = await page.evaluate((id) => document.getElementById(id).value, firstField);
    await page.click('#iconPalette [data-icon="star"]');
    await page.waitForTimeout(200);
    return page.evaluate(({ id, before }) => ({
      pTextShown: document.querySelector('#pText').checkVisibility(),
      pTextHasIcon: document.querySelector('#pText').value.includes('\ue00a'),
      field: id,
      fieldGotIcon: !before.includes('\ue00a') && document.getElementById(id).value.includes('\ue00a'),
      focus: document.activeElement?.id,
    }), { id: firstField, before }).then((r) => ({ ...r, hiddenBefore: !pTextShown }));
  })().catch((err) => ({ error: err.message }));
  check('the icon palette skips a text box that is hidden',
    hiddenTarget.hiddenBefore && !hiddenTarget.pTextHasIcon && hiddenTarget.fieldGotIcon &&
      hiddenTarget.focus === hiddenTarget.field,
    JSON.stringify(hiddenTarget));

  /* ---- 0.13.0: cards out to a spreadsheet and back --------------------- */

  /* Save as CSV in the strip writes one row per card, with its id, every
     slot, its copies, icons as {name}; the batch parser reads the same cells
     back. Then the sheet is edited as a person would — the card on screen
     retitled and given new art, another card's art cleared and its copies
     changed, one row copied as a new card — and brought back with *Add rows
     as cards*: the cards are updated in place, per-card layer changes kept,
     the copied row added, and the card on screen redrawn. A picture kept
     only inside the project file goes out as a blank cell and survives the
     blank cell coming back. */
  const sheetSetup = await page.evaluate(async () => {
    try {
      const { state, api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const batch = await import('/js/core/batch.js');
      const cards = await import('/js/core/cards.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      state.project.name = 'Smoke Sheet Set';
      const text = (await api.request('/api/read?path=batch/sample-set.csv')).content;
      const table = batch.parseAny(text, 'sample-set.csv');
      const mapping = Object.fromEntries(table.columns.map((c) => [c, cards.slotKinds().has(c) ? c : '-']));
      await cards.addRows(table.rows.slice(0, 3), mapping, batch.resolveAsset, { qtyColumn: 'qty' });
      await cards.removeCard(0);
      await cards.switchCard(1);
      // Card 2 nudges its title for itself alone.
      const title = editor.findBySlot('title')[0];
      cards.setOverride(title, true);
      title.set({ left: title.left + 40 });
      editor.touch();
      await cards.switchCard(0);
      await cards.switchCard(1);
      // Card 1's art lives only inside the project file: no path to write.
      cards.cardList()[0].values.art = 'data:image/svg+xml;base64,' +
        btoa('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>');
      return {
        ids: cards.cardList().map((c) => c.id),
        titles: cards.cardList().map((c) => c.values.title),
        arts: cards.cardList().map((c) => c.values.art),
        rules0: cards.cardList()[0].values.rules,
        overridden: Object.keys(cards.cardList()[1].overrides || {}).length,
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.evaluate(() => window.TCGForge.api.trash('batch/smoke-sheet-set.csv').catch(() => {}));
  await page.click('#cardsCsv');
  await page.waitForTimeout(600);
  const sheetFile = await page.evaluate(async () => {
    try {
      const { api } = window.TCGForge;
      const batch = await import('/js/core/batch.js');
      // The bytes on disk, not /api/read's text (which reads line ends loosely).
      const bytes = new Uint8Array(await (await fetch(api.fileURL('batch/smoke-sheet-set.csv'))).arrayBuffer());
      const raw = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
      const table = batch.parseAny(raw, 'smoke-sheet-set.csv');
      return { raw, columns: table.columns, rows: table.rows, bom: raw.charCodeAt(0) === 0xfeff, crlf: raw.includes('\r\n') };
    } catch (err) {
      return { error: err.message };
    }
  });
  const sheetRows = sheetFile.rows || [];
  check('Save as CSV writes every card with its id, slots, copies and icons by name',
    sheetFile.bom && sheetFile.crlf && sheetFile.columns?.[0] === '_id' && sheetFile.columns.includes('qty') &&
      ['title', 'rules', 'art'].every((c) => sheetFile.columns.includes(c)) &&
      JSON.stringify(sheetRows.map((r) => r._id)) === JSON.stringify(sheetSetup.ids) &&
      JSON.stringify(sheetRows.map((r) => r.title)) === JSON.stringify(sheetSetup.titles) &&
      JSON.stringify(sheetRows.map((r) => r.art)) === JSON.stringify(['', ...(sheetSetup.arts || []).slice(1)]) &&
      sheetRows[0]?.rules.includes('{element-fire}') && !/[\ue000-\uf8ff]/.test(sheetFile.raw) &&
      sheetRows[0]?.rules.includes('\n') && sheetRows.map((r) => r.qty).join() === '4,1,4' &&
      sheetSetup.overridden === 1,
    JSON.stringify({ setup: sheetSetup, columns: sheetFile.columns, qty: sheetRows.map((r) => r.qty), rules0: sheetRows[0]?.rules, pua: /[\ue000-\uf8ff]/.test(sheetFile.raw || ''), bom: sheetFile.bom, crlf: sheetFile.crlf, error: sheetFile.error }));

  // Edit the sheet as a person would, and save it back where it came from.
  const sheetEdited = await page.evaluate(async (rows) => {
    try {
      const { api } = window.TCGForge;
      const batch = await import('/js/core/batch.js');
      const columns = Object.keys(rows[0]);
      const edited = rows.map((r) => ({ ...r }));
      edited[1].title = 'Retitled In A Sheet';
      edited[1].art = 'assets/icons/heart.svg';
      edited[1].rules = 'Gain {heart}, then +1/+1.';
      edited[2].art = '';
      edited[2].qty = '7';
      edited.push({ ...rows[0], title: 'A Copied Row' });
      await api.writeText('batch/smoke-sheet-set.csv', batch.toCSV(columns, edited));
      return { ok: true };
    } catch (err) {
      return { error: err.message };
    }
  }, sheetRows);

  // Bring it back through the batch dialog, the way a person would.
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('Control+b');
  await page.waitForSelector('#batchSummary');
  await page.waitForTimeout(300);
  await page.waitForFunction(() => !!document.querySelector('#batchWorkspaceFile option[value="batch/smoke-sheet-set.csv"]'),
    null, { timeout: 5000 }).catch(() => {});
  await page.selectOption('#batchWorkspaceFile', 'batch/smoke-sheet-set.csv', { timeout: 3000 }).catch(() => {});
  await page.click('#batchOpenFile', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(400);
  const idMapping = await page.evaluate(() => document.querySelector('select[aria-label="Slot for column _id"]')?.value);
  await page.click('#batchAddCards');
  await page.waitForFunction(() => /Updated/.test(document.querySelector('#batchStatus')?.textContent || ''), null, { timeout: 8000 }).catch(() => {});
  const sheetBack = await page.evaluate(async () => {
    try {
      const { editor, state } = window.TCGForge;
      const cards = await import('/js/core/cards.js');
      const status = document.querySelector('#batchStatus').textContent;
      (await import('/js/ui/dialogs.js')).closeModal();
      const list = cards.cardList();
      const onScreen = {
        title: editor.findBySlot('title')[0].text,
        art: editor.findBySlot('art')[0].tcgAsset || null,
        rules: editor.findBySlot('rules')[0].text,
        titleOwn: !!editor.findBySlot('title')[0].tcgBase,
      };
      return {
        status,
        count: list.length,
        active: state.project.activeCard,
        ids: list.map((c) => c.id),
        titles: list.map((c) => c.values.title),
        arts: list.map((c) => c.values.art ?? null),
        qty: list.map((c) => cards.qtyOf(c)),
        keptOverride: Object.keys(list[1].overrides || {}).length,
        onScreen,
        dirty: state.dirty,
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a saved sheet comes back as an update to the same cards',
    sheetEdited.ok && idMapping === '-' && sheetBack.count === 4 &&
      JSON.stringify(sheetBack.ids?.slice(0, 3)) === JSON.stringify(sheetSetup.ids) &&
      sheetBack.titles?.[1] === 'Retitled In A Sheet' && sheetBack.titles?.[3] === 'A Copied Row' &&
      sheetBack.titles?.[0] === sheetSetup.titles?.[0] &&
      sheetBack.arts?.[0]?.startsWith('data:') && sheetBack.arts?.[3] === null &&
      sheetBack.arts?.[1] === 'assets/icons/heart.svg' && sheetBack.arts?.[2] === null &&
      sheetBack.qty?.join() === '4,1,7,4' && sheetBack.keptOverride === 1 &&
      sheetBack.active === 1 && sheetBack.onScreen.title === 'Retitled In A Sheet' &&
      sheetBack.onScreen.art === 'assets/icons/heart.svg' && sheetBack.onScreen.rules === 'Gain \ue007, then +1/+1.' &&
      sheetBack.onScreen.titleOwn && sheetBack.dirty && /Updated 3 cards and added 1 card/.test(sheetBack.status),
    JSON.stringify({ idMapping, ...sheetBack }));
  await page.evaluate(async () => {
    const { api } = window.TCGForge;
    for (const path of ['batch/smoke-sheet-set.csv', 'batch/smoke-sheet-set.csv.bak']) await api.trash(path).catch(() => {});
  });

  /* ---- 0.14.0: bug guards ---------------------------------------------- */

  /* Embedding awaits every picture. A card switch that started in that wait
     moved the active card under the save: the file's canvas showed one card
     while its activeCard named the other, so reopening and stepping off wrote
     the first card's words over the second. */
  const raceSaved = await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const b = await import('/js/core/batch.js');
    const c = await import('/js/core/cards.js');
    const p = await import('/js/core/project.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    t.setFieldText('title', 'Race Alpha');
    await b.applyRow({ art: 'assets/backgrounds/ember.svg' }, { art: 'art' });
    await c.addCard();
    t.setFieldText('title', 'Race Beta');
    await c.switchCard(0);
    window.TCGForge.state.settings.embedImages = true;
    await p.saveProject({ name: 'Smoke Embed Race', path: 'projects/smoke-embed-race.json' });
    document.activeElement?.blur?.();
    return (await api.readJSON('projects/smoke-embed-race.json')).meta.modified;
  });
  await page.route('**/files/assets/**', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    route.continue().catch(() => {});
  });
  await page.click('#canvasScroll', { position: { x: 5, y: 5 } }).catch(() => {});
  await page.keyboard.press('Control+s');
  await page.waitForTimeout(150);
  await page.keyboard.press('PageDown');
  // Every picture on the layout is slowed, so the save takes several seconds.
  for (let waited = 0; waited < 30000; waited += 500) {
    await page.waitForTimeout(500);
    const modified = await page.evaluate(async () =>
      (await window.TCGForge.api.readJSON('projects/smoke-embed-race.json').catch(() => null))?.meta.modified);
    if (modified && modified !== raceSaved) break;
  }
  await page.unroute('**/files/assets/**');
  const embedRace = await page.evaluate(async () => {
    const { api, state } = window.TCGForge;
    state.settings.embedImages = false;
    const data = await api.readJSON('projects/smoke-embed-race.json').catch(() => null);
    for (const path of ['projects/smoke-embed-race.json', 'projects/smoke-embed-race.json.bak']) await api.trash(path).catch(() => {});
    if (!data) return { error: 'no file' };
    const canvasTitle = data.canvas.objects.find((o) => o.tcgSlot === 'title')?.text;
    return { canvasTitle, active: data.activeCard, cards: data.cards.map((card) => card.values.title) };
  });
  check('a card switch during an embedding save cannot split the file between two cards',
    embedRace.cards?.join() === 'Race Alpha,Race Beta' && embedRace.canvasTitle === embedRace.cards[embedRace.active],
    JSON.stringify(embedRace));

  /* Art picked while a switch is still loading the incoming card's picture
     landed beside it: the slot held two images, and the stray one stayed on
     the layout for every card. */
  await page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    const t = await import('/js/core/templates.js');
    const b = await import('/js/core/batch.js');
    await c.switchCard(0);
    await b.applyRow({ art: null }, { art: 'art' });
    t.setFieldText('title', 'Art Race A');
    await c.switchCard(1);
    await b.applyRow({ art: 'assets/backgrounds/ember.svg' }, { art: 'art' });
    await c.switchCard(0);
    document.activeElement?.blur?.();
  });
  await page.route('**/files/assets/backgrounds/ember.svg', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    route.continue().catch(() => {});
  });
  await page.click('#canvasScroll', { position: { x: 5, y: 5 } }).catch(() => {});
  await page.keyboard.press('PageDown');
  await page.waitForTimeout(200);
  await page.evaluate(async () => {
    const a = await import('/js/ui/assetPanel.js');
    await a.placeAsset({ category: 'art', name: 'abyss', path: 'assets/backgrounds/abyss.svg' });
  });
  await page.waitForTimeout(2500);
  await page.unroute('**/files/assets/backgrounds/ember.svg');
  const artRace = await page.evaluate(async () => {
    try {
      const c = await import('/js/core/cards.js');
      const { editor, state } = window.TCGForge;
      const onB = editor.findBySlot('art').map((o) => o.tcgAsset || o.type);
      await c.switchCard(0);
      const onA = editor.findBySlot('art').map((o) => o.tcgAsset || o.type);
      return { onB, onA, records: state.project.cards.map((card) => card.values.art) };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('art picked during a card switch replaces the slot instead of joining it',
    artRace.onB?.join() === 'assets/backgrounds/abyss.svg' && artRace.onA?.length === 1 &&
      artRace.onA[0] !== 'assets/backgrounds/abyss.svg' && artRace.records?.[1] === 'assets/backgrounds/abyss.svg',
    JSON.stringify(artRace));

  /* A layout with a slot called `qty` writes the card counts as `copies`; the
     way back picked `qty` (the slot's text) as the count and overwrote every
     card's Copies with it. */
  await page.evaluate(async () => {
    const { api, editor, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const c = await import('/js/core/cards.js');
    const o = await import('/js/core/objects.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    editor.place(o.makeText('2', { tcgSlot: 'qty', tcgName: 'Printed count' }));
    t.setFieldText('title', 'Qty Alpha');
    t.setFieldText('qty', '7');
    c.setCardQty(0, 4);
    await c.addCard();
    t.setFieldText('title', 'Qty Beta');
    t.setFieldText('qty', '9');
    c.setCardQty(1, 3);
    state.project.name = 'Smoke Qty Slot';
    document.activeElement?.blur?.();
  });
  await page.click('#cardsCsv');
  await page.waitForTimeout(900);
  await page.keyboard.press('Control+b');
  await page.waitForSelector('#batchWorkspaceFile', { timeout: 5000 }).catch(() => {});
  await page.selectOption('#batchWorkspaceFile', 'batch/smoke-qty-slot.csv').catch(() => {});
  await page.click('#batchOpenFile', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(500);
  const qtyChosen = await page.inputValue('#batchQtyColumn').catch(() => '');
  await page.click('#batchAddCards', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(1200);
  const qtySlotSheet = await page.evaluate(async () => {
    const { state, api } = window.TCGForge;
    const d = await import('/js/ui/dialogs.js');
    d.closeModal();
    const out = state.project.cards.map((card) => ({ qtySlot: card.values.qty, copies: card.qty ?? 1 }));
    for (const path of ['batch/smoke-qty-slot.csv', 'batch/smoke-qty-slot.csv.bak']) await api.trash(path).catch(() => {});
    return out;
  });
  check('a slot called qty does not take over the copy count on the way back from a sheet',
    qtyChosen === 'copies' && JSON.stringify(qtySlotSheet) === '[{"qtySlot":"7","copies":4},{"qtySlot":"9","copies":3}]',
    JSON.stringify({ qtyChosen, qtySlotSheet }));

  /* Save as template wrote templates/<name>.json without looking, so the
     default name (the project's) silently replaced an earlier template, or a
     shipped one. It asks now, and No goes back to the dialog as typed. */
  await page.evaluate(async () => {
    const { api, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    t.setFieldText('title', 'Clash Original');
    await t.saveTemplate({ name: 'Smoke Clash' });
    t.setFieldText('title', 'Clash Replacement');
    state.project.name = 'Smoke Clash';
    document.activeElement?.blur?.();
  });
  const clashFoot = async (label) => {
    for (const button of await page.$$('#modalFoot .btn')) {
      if ((await button.textContent()) === label) return button;
    }
    return null;
  };
  const clashTitle = () => page.$eval('#modalTitle', (n) => n.textContent).catch(() => '');
  const clashFile = () => page.evaluate(async () => {
    const data = await window.TCGForge.api.readJSON('templates/smoke-clash.json').catch(() => null);
    return data?.canvas.objects.find((o) => o.tcgSlot === 'title')?.text ?? null;
  });
  await page.click('[data-action="save-template"]');
  await page.waitForTimeout(300);
  await (await clashFoot('Save template'))?.click({ timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(500);
  const askedTitle = await clashTitle();
  const hasDanger = !!(await page.$('#modalFoot .btn.danger'));
  await (await clashFoot('Cancel'))?.click({ timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(400);
  const backTitle = await clashTitle();
  const keptName = await page.$eval('#modalBody input', (n) => n.value).catch(() => '');
  const afterNo = await clashFile();
  await (await clashFoot('Save template'))?.click({ timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(500);
  await page.click('#modalFoot .btn.danger', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(700);
  const afterYes = await clashFile();
  const templateClash = { askedTitle, hasDanger, backTitle, keptName, afterNo, afterYes };
  await page.evaluate(async () => {
    const { api } = window.TCGForge;
    (await import('/js/ui/dialogs.js')).closeModal();
    for (const path of ['templates/smoke-clash.json', 'templates/smoke-clash.json.bak']) await api.trash(path).catch(() => {});
  });
  check('saving a template over one of the same name asks first, and No keeps the old file',
    /Replace an existing template/.test(askedTitle) && hasDanger && backTitle === 'Save as template' &&
      keptName === 'Smoke Clash' && afterNo === 'Clash Original' && afterYes === 'Clash Replacement',
    JSON.stringify(templateClash));

  /* A `/files/…` cell (a URL copied out of a saved file) was stored as the
     URL, so embedding fetched /files/files/… and quietly left the art out. */
  const filesCell = await page.evaluate(async () => {
    try {
      const { api } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const c = await import('/js/core/cards.js');
      const b = await import('/js/core/batch.js');
      const p = await import('/js/core/project.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      await c.addRows([{ title: 'URL art', art: '/files/assets/backgrounds/ember.svg' }], { title: 'title', art: 'art' }, b.resolveAsset);
      const stored = c.cardList()[1]?.values.art;
      const data = await p.serializeProject({ embed: true });
      return { stored, embedded: String(data.cards[1]?.values.art).slice(0, 22) };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a /files/ cell is stored as a workspace path, so the art embeds',
    filesCell.stored === 'assets/backgrounds/ember.svg' && filesCell.embedded === 'data:image/svg+xml;bas',
    JSON.stringify(filesCell));

  /* A font file named with a quote registered its family with the quote, but
     every CSS font list writes the family without one — so the font was never
     drawn. Measured by painting a glyph only that font has. */
  const quotedFont = await page.evaluate(async () => {
    try {
      const { assets } = window.TCGForge;
      const bytes = await (await fetch('/files/assets/fonts/Forge-Icons.ttf')).arrayBuffer();
      const family = await assets.registerFontFromFile(new File([bytes], 'Smoke"Quote.ttf'));
      const css = `"${family.replace(/["\\]/g, '')}"`;
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.font = `300px ${css}, monospace`;
      return { family, width: Math.round(ctx.measureText('\ue007').width) };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a font whose file name holds a quote is still drawn',
    quotedFont.family === 'SmokeQuote' && quotedFont.width === 291, JSON.stringify(quotedFont));

  /* New icons took the point after the highest one in use, so a neighbouring
     font with a glyph at U+F8FF left no room for any — and the build said only
     "No icons to build." without the warnings that explained it. */
  const iconRoom = await (async () => {
    const { spawnSync } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const tools = path.join(root, 'tools');
    const builder = path.join(tools, 'build_icon_font.py');
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tcg-room-'));
    const fonts = path.join(scratch, 'fonts');
    const icons = path.join(scratch, 'icons');
    const broken = path.join(scratch, 'broken');
    for (const dir of [fonts, icons, broken]) fs.mkdirSync(dir);
    const neighbour = path.join(fonts, 'Vendor-Logo.ttf');
    const made = spawnSync(python, ['-c', [
      'import sys', `sys.path.insert(0, ${JSON.stringify(tools)})`, 'import build_icon_font as b',
      "g = [('.notdef', None, b.notdef_contours(), b.ADVANCE), ('space', 0x20, [], b.SPACE_ADVANCE),"
        + " ('logo', 0xF8FF, b.notdef_contours(), b.ADVANCE)]",
      `open(${JSON.stringify(neighbour)}, 'wb').write(b.build_font(g, {}))`,
    ].join('\n')], { encoding: 'utf8' });
    fs.copyFileSync(path.join(root, 'workspace', 'assets', 'icons', 'gem.svg'), path.join(icons, 'gem.svg'));
    const built = spawnSync(python, [builder, '--icons', icons, '--out', path.join(fonts, 'Mine.ttf')], { encoding: 'utf8' });
    fs.writeFileSync(path.join(broken, 'bad.svg'), '<svg');
    const empty = spawnSync(python, [builder, '--icons', broken, '--out', path.join(scratch, 'Empty.ttf')], { encoding: 'utf8' });
    return {
      neighbour: made.status, status: built.status, gem: (built.stdout.match(/U\+([0-9A-F]+)\s+\{gem\}/) || [])[1],
      emptyStatus: empty.status, said: /bad\.svg/.test(empty.stderr || ''),
    };
  })().catch((err) => ({ error: err.message }));
  check('the icon builder uses the lowest free code point, and says why when nothing builds',
    iconRoom.neighbour === 0 && iconRoom.status === 0 && iconRoom.gem === 'E000' &&
      iconRoom.emptyStatus === 1 && iconRoom.said, JSON.stringify(iconRoom));

  /* The canvas element is a whole number of screen pixels at the current
     zoom, and Fabric sized exports from it: a 750 px card at most zooms came
     out 749 px wide — a card that prints a hair narrow on every sheet. */
  const exactSize = await page.evaluate(async () => {
    try {
      const { editor, state } = window.TCGForge;
      const before = editor.zoom;
      const sizes = [];
      for (const zoom of [0.37, 0.61, 0.83]) {
        editor.setZoom(zoom);
        for (const multiplier of [1, 2]) {
          const img = new Image();
          img.src = editor.toDataURL({ multiplier, format: 'png' });
          await img.decode();
          sizes.push(`${img.naturalWidth}x${img.naturalHeight}`);
        }
      }
      editor.setZoom(before);
      return { card: `${state.card.width}x${state.card.height}`, sizes };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('an export is the card\'s own size at any zoom',
    exactSize.card === '750x1050' && exactSize.sizes?.join() === '750x1050,1500x2100,750x1050,1500x2100,750x1050,1500x2100',
    JSON.stringify(exactSize));

  /* ---- 0.14.0: bleed made from the card's edges ------------------------ */

  /* The mirror itself, pixel for pixel: every pixel of the margin is the
     pixel the same distance inside the edge, sides across one axis and
     corners across both. A source whose colour encodes its own coordinates
     makes any wrong strip, flip or offset show up. */
  const bleedMirror = await page.evaluate(async () => {
    try {
      const { mirrorBleed, bleedPixels } = await import('/js/core/bleed.js');
      const w = 40;
      const h = 20;
      const src = document.createElement('canvas');
      src.width = w;
      src.height = h;
      const sctx = src.getContext('2d');
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          sctx.fillStyle = `rgb(${x * 6},${y * 12},200)`;
          sctx.fillRect(x, y, 1, 1);
        }
      }
      const out = mirrorBleed(src, 5, 3);
      const data = out.getContext('2d').getImageData(0, 0, out.width, out.height).data;
      const fold = (i, n) => (i < 0 ? -1 - i : i >= n ? 2 * n - 1 - i : i);
      let wrong = 0;
      let first = null;
      for (let y = 0; y < out.height; y += 1) {
        for (let x = 0; x < out.width; x += 1) {
          const sx = fold(x - 5, w);
          const sy = fold(y - 3, h);
          const at = (y * out.width + x) * 4;
          if (data[at] !== sx * 6 || data[at + 1] !== sy * 12) {
            wrong += 1;
            first ??= { x, y, got: [data[at], data[at + 1]], want: [sx * 6, sy * 12] };
          }
        }
      }
      return { size: [out.width, out.height], wrong, first, px: [bleedPixels(3, 300), bleedPixels(3, 300, 2), bleedPixels(0), bleedPixels(-1)] };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('mirrored bleed copies each edge outward, sides and corners',
    bleedMirror.size?.join() === '50,26' && bleedMirror.wrong === 0 && bleedMirror.px?.join() === '35,71,0,0',
    JSON.stringify(bleedMirror));

  /* The export dialog, driven for real: 3 mm on a 750 × 1050 card at 300 dpi
     is 35 px a side, the corners come out square (no transparent pixels where
     the radius was), the margin mirrors the edge, and the trim inside is the
     card itself, not a stretched copy. */
  await page.evaluate(async () => {
    const { api, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    t.setFieldText('title', 'Bleed Probe');
    state.project.name = 'Smoke Bleed';
    document.activeElement?.blur?.();
  });
  await page.keyboard.press('Control+e');
  await page.waitForSelector('#exportBleed', { timeout: 5000 }).catch(() => {});
  await page.$eval('#modalBody select', (s) => { s.value = '1'; s.dispatchEvent(new Event('change')); }).catch(() => {});
  await page.fill('#exportBleed', '3').catch(() => {});
  const bleedHint = await page.$eval('#exportBleedHint', (n) => n.textContent).catch(() => '');
  for (const button of await page.$$('#modalFoot .btn')) {
    if ((await button.textContent()) === 'Export') { await button.click({ timeout: 3000 }).catch(() => {}); break; }
  }
  await page.waitForTimeout(1500);
  const bleedExport = await page.evaluate(async () => {
    try {
      const { api, editor } = window.TCGForge;
      const pixels = async (url) => {
        const img = new Image();
        img.src = url;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        return { w: c.width, h: c.height, at: (x, y) => [...ctx.getImageData(x, y, 1, 1).data] };
      };
      const out = await pixels(`${api.fileURL('exports/smoke-bleed.png')}?t=${Date.now()}`);
      const trim = await pixels(editor.toDataURL({ multiplier: 1, format: 'png', squareCorners: true }));
      const same = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 2);
      const mid = 500;
      let mirrored = true;
      for (let k = 0; k < 6; k += 1) {
        if (!same(out.at(34 - k, mid), out.at(35 + k, mid))) mirrored = false;
        if (!same(out.at(mid, 34 - k), out.at(mid, 35 + k))) mirrored = false;
      }
      let inside = true;
      for (const [x, y] of [[0, 0], [375, 525], [749, 1049], [10, 600], [700, 40]]) {
        if (!same(out.at(x + 35, y + 35), trim.at(x, y))) inside = false;
      }
      await api.trash('exports/smoke-bleed.png').catch(() => {});
      return { size: [out.w, out.h], corner: out.at(2, 2)[3], innerCorner: out.at(36, 36)[3], mirrored, inside };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('Export with bleed writes a larger, square-cornered card with its edges mirrored out',
    /35 px/.test(bleedHint) && /820 × 1120/.test(bleedHint) && bleedExport.size?.join() === '820,1120' &&
      bleedExport.corner === 255 && bleedExport.innerCorner === 255 && bleedExport.mirrored && bleedExport.inside,
    JSON.stringify({ bleedHint, ...bleedExport }));

  /* Every card, and a batch preview through the batch dialog's own box: the
     bleed reaches runBatch() for both. */
  const bleedCards = await page.evaluate(async () => {
    try {
      const { api } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const c = await import('/js/core/cards.js');
      t.setFieldText('title', 'Bleed One');
      await c.addCard();
      t.setFieldText('title', 'Bleed Two');
      const result = await c.exportCards({ multiplier: 1, bleedMm: 3 });
      const sizes = [];
      for (const card of result.rendered) {
        const img = new Image();
        img.src = `${api.fileURL(card.path)}?t=${Date.now()}`;
        await img.decode();
        sizes.push(`${img.naturalWidth}x${img.naturalHeight}`);
      }
      for (const card of result.rendered) await api.trash(card.path).catch(() => {});
      if (result.deckPath) await api.trash(result.deckPath).catch(() => {});
      return { sizes, failed: result.failed.length };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.keyboard.press('Control+b');
  await page.waitForSelector('#batchBleed', { timeout: 5000 }).catch(() => {});
  await page.selectOption('#batchWorkspaceFile', 'batch/sample-set.csv').catch(() => {});
  await page.click('#batchOpenFile', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(500);
  const rememberedBleed = await page.inputValue('#batchBleed').catch(() => '');
  await page.fill('#batchBleed', '2').catch(() => {});
  await page.click('#batchPreview', { timeout: 3000 }).catch(() => {});
  await page.waitForFunction(() => document.querySelector('.batch-preview img')?.complete, null, { timeout: 15000 }).catch(() => {});
  const previewSize = await page.$eval('.batch-preview img', (img) => `${img.naturalWidth}x${img.naturalHeight}`).catch(() => '');
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  check('every-card export and the batch preview carry the bleed too',
    bleedCards.sizes?.join() === '820x1120,820x1120' && bleedCards.failed === 0 &&
      rememberedBleed === '3' && previewSize === '798x1098',
    JSON.stringify({ ...bleedCards, rememberedBleed, previewSize }));

  /* The print sheet makes the bleed from a trim-size image instead of
     stretching it over the bleed. A card with a 4 px green band down its left
     edge, laid out 1:1: two pixels inside the trim are still green when
     mirrored, red when stretched (the band was pushed out into the bleed). */
  const bleedSheet = await page.evaluate(async () => {
    try {
      const ps = await import('/js/core/printSheet.js');
      const card = document.createElement('canvas');
      card.width = 100;
      card.height = 140;
      const cctx = card.getContext('2d');
      cctx.fillStyle = '#ff0000';
      cctx.fillRect(0, 0, 100, 140);
      cctx.fillStyle = '#00ff00';
      cctx.fillRect(0, 0, 4, 140);
      const url = card.toDataURL('image/png');
      const plan = ps.planSheet({ cardWidth: 100, cardHeight: 140, cardDpi: 100, dpi: 100, page: 'a4', marginMm: 6, bleedMm: 0.762 });
      const sample = async (mirror) => {
        const [page] = await ps.buildSheets([url], plan, { guides: 'none', mirror });
        const ctx = page.canvas.getContext('2d');
        const s = plan.slots[0];
        const at = (x, y) => [...ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data].slice(0, 3).join();
        return { inside: at(s.left + 2, s.top + 70), outside: at(s.left - 2, s.top + 70), corner: at(s.left - 2, s.top - 2) };
      };
      return { bleed: plan.bleed, mirror: await sample(true), stretch: await sample(false) };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a print sheet mirrors bleed out of trim-size cards rather than stretching them',
    Math.abs(bleedSheet.bleed - 3) < 1e-6 && bleedSheet.mirror?.inside === '0,255,0' && bleedSheet.mirror.outside === '0,255,0' &&
      bleedSheet.mirror.corner === '0,255,0' && bleedSheet.stretch?.inside === '255,0,0',
    JSON.stringify(bleedSheet));

  /* And the print dialog uses it: its preview of the current card with 3 mm
     bleed is compared with the two ways the same page could be built. */
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('Control+p');
  await page.waitForSelector('#printBleedFrom', { timeout: 5000 }).catch(() => {});
  const bleedDefault = await page.inputValue('#printBleedFrom').catch(() => '');
  await page.selectOption('#printSource', 'card').catch(() => {});
  await page.fill('#printBleed', '3').catch(() => {});
  await page.$eval('#printPageLabels', (n) => { n.checked = false; n.dispatchEvent(new Event('change')); }).catch(() => {});
  for (const button of await page.$$('#modalFoot .btn')) {
    if ((await button.textContent()) === 'Preview') { await button.click({ timeout: 3000 }).catch(() => {}); break; }
  }
  await page.waitForFunction(() => /showing page 1/.test(document.getElementById('printStatus')?.textContent || ''), null, { timeout: 30000 }).catch(() => {});
  const bleedDialog = await page.evaluate(async () => {
    try {
      const { editor, state } = window.TCGForge;
      const ps = await import('/js/core/printSheet.js');
      const shown = document.querySelector('#modalBody .batch-preview img');
      if (!shown) return { error: 'no preview' };
      await shown.decode();
      const plan = ps.planSheet({
        cardWidth: state.card.width, cardHeight: state.card.height, cardDpi: state.card.dpi || 300,
        page: document.getElementById('printPage')?.value || 'a4', dpi: 300, marginMm: 6, bleedMm: 3,
      });
      const count = plan.perPage;
      const build = async (mirror) => {
        const url = editor.toDataURL({ multiplier: 1, format: 'png', squareCorners: mirror });
        const [first] = await ps.buildSheets(Array.from({ length: Math.min(count, 9) }, () => url), plan, { guides: 'crop', mirror });
        return first.canvas;
      };
      const small = (source) => {
        const c = document.createElement('canvas');
        c.width = 200;
        c.height = 283;
        const ctx = c.getContext('2d');
        ctx.drawImage(source, 0, 0, c.width, c.height);
        return ctx.getImageData(0, 0, c.width, c.height).data;
      };
      const seen = small(shown);
      const diff = (canvas) => {
        const d = small(canvas);
        let total = 0;
        for (let i = 0; i < d.length; i += 4) total += Math.abs(d[i] - seen[i]) + Math.abs(d[i + 1] - seen[i + 1]) + Math.abs(d[i + 2] - seen[i + 2]);
        return Math.round(total / (d.length / 4));
      };
      return { mirrorDiff: diff(await build(true)), stretchDiff: diff(await build(false)) };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.evaluate(async () => {
    (await import('/js/ui/dialogs.js')).closeModal();
    window.TCGForge.state.set('lastExportBleed', 0);
  });
  check('the print dialog mirrors bleed by default',
    bleedDefault === 'mirror' && bleedDialog.mirrorDiff * 2 < bleedDialog.stretchDiff,
    JSON.stringify({ bleedDefault, ...bleedDialog }));

  /* ---- 0.15.0: bug guards ---------------------------------------------- */

  /* Opening a template or a project while a card switch is still loading its
     art: the switch used to finish into the new canvas, so the template (or
     the project just opened) showed the outgoing card's words and picture,
     marked saved. The art is slowed so the switch is still in flight. */
  const switchSetup = async () => page.evaluate(async () => {
    try {
      const { state, api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      editor.findBySlot('title')[0].set({ text: 'Alpha' });
      editor.touch();
      await cards.addCard();
      const { setFieldImage, setFieldText } = t;
      setFieldText('title', 'Bravo');
      await setFieldImage('art', api.fileURL('assets/backgrounds/ember.svg'), { assetPath: 'assets/backgrounds/ember.svg' });
      await cards.switchCard(0);
      state.setDirty(false);
      return { ok: cards.cardList().length === 2 };
    } catch (err) {
      return { error: err.message };
    }
  });
  const slowEmber = async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    await route.continue().catch(() => {});
  };
  const midSwitch = async (open) => {
    await page.route('**/files/assets/backgrounds/ember.svg*', slowEmber);
    const result = await page.evaluate(async (open) => {
      try {
        const { state, api, editor } = window.TCGForge;
        const strip = await import('/js/ui/cardStrip.js');
        const t = await import('/js/core/templates.js');
        const project = await import('/js/core/project.js');
        const stepping = strip.stepCard(1);
        await new Promise((r) => setTimeout(r, 150));
        if (open === 'template') await t.applyTemplate(await api.readJSON('templates/minimal-modern.json'));
        else await project.openProjectPath('projects/smoke-other-set.json');
        await stepping;
        await new Promise((r) => setTimeout(r, 300));
        return {
          title: editor.findBySlot('title')[0]?.text,
          art: editor.findBySlot('art').map((o) => o.tcgAsset || o.type),
          dirty: state.dirty,
          path: state.project.path,
        };
      } catch (err) {
        return { error: err.message };
      }
    }, open);
    await page.unroute('**/files/assets/backgrounds/ember.svg*', slowEmber);
    return result;
  };
  const otherSet = await page.evaluate(async () => {
    try {
      const { state, api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const project = await import('/js/core/project.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      editor.findBySlot('title')[0].set({ text: 'Other card' });
      editor.touch();
      state.project.name = 'Smoke Other Set';
      await project.saveProject({ path: 'projects/smoke-other-set.json' });
      return { saved: true };
    } catch (err) {
      return { error: err.message };
    }
  });
  await switchSetup();
  const switchTpl = await midSwitch('template');
  check('loading a template during a card switch shows the template, not the card being left',
    switchTpl.title !== 'Bravo' && !String(switchTpl.title).includes('Alpha') &&
      !(switchTpl.art || []).includes('assets/backgrounds/ember.svg') && switchTpl.path === null,
    JSON.stringify(switchTpl));
  await switchSetup();
  const switchOpen = await midSwitch('project');
  check('opening a project during a card switch shows that project\'s card',
    otherSet.saved && switchOpen.title === 'Other card' &&
      !(switchOpen.art || []).includes('assets/backgrounds/ember.svg') &&
      switchOpen.path === 'projects/smoke-other-set.json',
    JSON.stringify({ otherSet, ...switchOpen }));
  await page.evaluate(() => window.TCGForge.api.trash('projects/smoke-other-set.json').catch(() => {}));

  /* Ctrl+C / Ctrl+V of a field layer kept its slot (Ctrl+D did not), so two
     layers held one slot and the copy carried the first card's words or art
     onto every card. */
  const pasteSlot = await page.evaluate(async () => {
    try {
      const { api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      editor.select([editor.findBySlot('title')[0]]);
      document.activeElement?.blur?.();
      return { ok: true };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.keyboard.press('Control+c');
  await page.waitForTimeout(150);
  await page.keyboard.press('Control+v');
  await page.waitForTimeout(300);
  Object.assign(pasteSlot, await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const pasted = editor.active();
    return {
      titles: editor.findBySlot('title').length,
      pastedSlot: pasted?.tcgSlot ?? null,
      pastedText: pasted?.text ?? null,
      layers: editor.objects().length,
    };
  }));
  check('a pasted field layer is a plain layer, not a second home for the slot',
    pasteSlot.titles === 1 && pasteSlot.pastedSlot === null && !!pasteSlot.pastedText,
    JSON.stringify(pasteSlot));

  /* Grouping field layers took them out of the slot system (it looks at
     top-level layers), and the next card switch saved the card without its
     words and left them over the next card. Grouping them is refused with a
     reason; grouping other layers still works. */
  const groupSlots = await page.evaluate(async () => {
    try {
      const { api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      editor.select([editor.findBySlot('title')[0], editor.findBySlot('rules')[0]]);
      document.activeElement?.blur?.();
      return { before: editor.objects().length };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.keyboard.press('Control+g');
  await page.waitForTimeout(200);
  Object.assign(groupSlots, await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const plain = editor.objects().filter((o) => !o.tcgSlot && !o.tcgShowIf && !o.lockMovementX).slice(0, 2);
    const result = {
      after: editor.objects().length,
      groups: editor.objects().filter((o) => o.type === 'group').length,
      title: editor.findBySlot('title').length,
      rules: editor.findBySlot('rules').length,
      fields: document.querySelectorAll('#fieldForm [data-icon-target]').length,
      toast: Array.from(document.querySelectorAll('#toasts .toast')).map((n) => n.textContent).pop() || '',
      plain: plain.length,
    };
    editor.select(plain);
    document.activeElement?.blur?.();
    return result;
  }));
  await page.keyboard.press('Control+g');
  await page.waitForTimeout(200);
  groupSlots.plainGrouped = await page.evaluate(() =>
    window.TCGForge.editor.objects().filter((o) => o.type === 'group').length);
  await page.keyboard.press('Control+g');
  await page.waitForTimeout(200);
  check('field layers cannot be grouped out of the slot system, other layers still can',
    groupSlots.after === groupSlots.before && groupSlots.groups === 0 && groupSlots.title === 1 &&
      groupSlots.rules === 1 && groupSlots.fields >= 2 && /cannot go in a group/.test(groupSlots.toast) &&
      groupSlots.plain === 2 && groupSlots.plainGrouped === 1,
    JSON.stringify(groupSlots));

  /* Long batch names: the server cut the whole name at 120 characters, so
     the ".png" went, and with it the "-2" that kept two cards apart. */
  const longNames = await page.evaluate(async () => {
    try {
      const { api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const batch = await import('/js/core/batch.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const long = 'When this creature enters the battlefield draw two cards then discard a card unless you control another creature';
      const rows = [
        { title: 'Long One', rules: `${long} with flying` },
        { title: 'Long One', rules: `${long} with flying, it gains haste` },
        { title: 'Short', rules: 'x' },
      ];
      const res = await batch.runBatch({
        rows,
        mapping: { title: 'title', rules: 'rules' },
        options: { pattern: '{title}-{rules}', subfolder: 'smoke-long', multiplier: 0.2 },
      });
      const direct = await api.exportImage({
        filename: `${'a'.repeat(140)}.png`,
        dataURL: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
        folder: 'smoke-long',
        overwrite: true,
      });
      const listed = await api.request('/api/list?path=exports/smoke-long');
      return {
        rendered: (res.rendered || []).length,
        files: (listed.entries || []).map((f) => f.name).filter((n) => n !== 'deck.json'),
        direct: direct.path,
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('long batch file names keep their extension and stay apart',
    longNames.rendered === 3 && longNames.files?.length === 4 &&
      longNames.files.every((n) => /\.png$/.test(n)) && /\/a{100,116}\.png$/.test(longNames.direct || ''),
    JSON.stringify(longNames));
  await page.evaluate(() => window.TCGForge.api.trash('exports/smoke-long').catch(() => {}));

  /* A POST outside /api/ was answered without its body being read, so the
     body was then parsed as a second request on the same connection. */
  const smuggled = await new Promise((resolve) => {
    const url = new URL(BASE);
    const inner = `GET /api/status HTTP/1.1\r\nHost: ${url.host}\r\n\r\n`;
    const badLength = `POST /api/write HTTP/1.1\r\nHost: ${url.host}\r\nContent-Length: 1x\r\n\r\n${inner}`;
    const results = [];
    for (const head of [
      `POST /index.html HTTP/1.1\r\nHost: ${url.host}\r\nContent-Length: ${inner.length}\r\n\r\n${inner}`,
      badLength,
    ]) {
      results.push(new Promise((done) => {
        let text = '';
        const socket = net.connect(Number(url.port), url.hostname, () => socket.write(head));
        socket.setTimeout(2500, () => socket.destroy());
        socket.on('data', (chunk) => { text += chunk; });
        // Not anchored to a line: a second response starts straight after the
        // first one's body.
        socket.on('close', () => done((text.match(/HTTP\/1\.[01] \d{3}/g) || []).join(', ')));
        socket.on('error', () => done(text));
      }));
    }
    Promise.all(results).then(resolve);
  });
  check('a POST body the server does not read is never answered as a second request',
    /^HTTP\/1\.[01] 404$/.test(smuggled[0]) && /^HTTP\/1\.[01] 400$/.test(smuggled[1]),
    JSON.stringify(smuggled));

  /* ---- 0.15.0: filtering the card strip --------------------------------- */

  /* The parser: words, "quoted words", field:words, #number, and a prefix
     that names no field kept as text. */
  const filterParse = await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    const terms = cards.parseFilter('title:"Ember Wyrm" FIRE 10:30 #12 nope:"a b"', new Set(['title', 'rules']));
    const values = { title: 'Ember Wyrm', rules: 'Deals 2 \ue005 damage', art: 'data:image/png;base64,QUFBemJ' };
    return {
      terms,
      fieldOnly: cards.cardMatches(values, cards.parseFilter('rules:wyrm', new Set(['rules'])), 1),
      anywhere: cards.cardMatches(values, cards.parseFilter('wyrm deals', new Set()), 1),
      number: [cards.cardMatches(values, cards.parseFilter('#3'), 3), cards.cardMatches(values, cards.parseFilter('#3'), 4)],
      dataUrl: cards.cardMatches(values, cards.parseFilter('azb'), 1),
    };
  });
  check('the card filter reads words, quotes, field:words and #number',
    JSON.stringify(filterParse.terms) === JSON.stringify([
      { slot: 'title', text: 'ember wyrm' }, { slot: null, text: 'fire' }, { slot: null, text: '10:30' },
      { number: 12 }, { slot: null, text: 'nope:a b' },
    ]) && filterParse.fieldOnly === false && filterParse.anywhere === true &&
      filterParse.number.join() === 'true,false' && filterParse.dataUrl === false,
    JSON.stringify(filterParse));

  /* The real box over the six sample cards: it narrows the tiles, the card on
     screen stays (faded) when it does not match, Page Down and the › button
     step through the matches only, Enter wraps like a find, field:words and
     {icon} work, the card on screen is matched by what it shows now, Escape
     clears, and none of it touches the project. */
  const filterSetup = await page.evaluate(async () => {
    try {
      const { state, api } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const batch = await import('/js/core/batch.js');
      const cards = await import('/js/core/cards.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const text = (await api.request('/api/read?path=batch/sample-set.csv')).content;
      const table = batch.parseAny(text, 'sample-set.csv');
      const mapping = Object.fromEntries(table.columns.map((c) => [c, cards.slotKinds().has(c) ? c : '-']));
      await cards.addRows(table.rows, mapping, batch.resolveAsset);
      await cards.removeCard(0);
      await cards.switchCard(0);
      state.setDirty(false);
      return { ids: cards.cardList().map((c) => c.id) };
    } catch (err) {
      return { error: err.message };
    }
  });
  const stripState = () => page.evaluate(() => ({
    tiles: Array.from(document.querySelectorAll('#cardTiles .card-tile')).map((n) =>
      `${n.querySelector('.tile-label').textContent.split('.')[0]}${n.classList.contains('no-match') ? '~' : ''}`).join(' '),
    count: document.querySelector('#cardFilterCount').textContent,
    active: window.TCGForge.state.project.activeCard,
    prev: document.querySelector('[data-card-action="prev"]').disabled,
    next: document.querySelector('[data-card-action="next"]').disabled,
  }));
  const filterUi = {};
  await page.fill('#cardFilter', 'flying');
  filterUi.flying = await stripState();
  await page.click('#canvasScroll', { position: { x: 5, y: 5 } });
  await page.keyboard.press('PageDown');
  await page.waitForTimeout(700);
  filterUi.pageDown = await stripState();
  await page.click('#cardFilter');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(700);
  filterUi.enterWraps = await stripState();
  await page.fill('#cardFilter', 'rules:{element-fire}');
  filterUi.fieldIcon = await stripState();
  await page.fill('#cardFilter', 'art:starfield');
  filterUi.art = await stripState();
  await page.click('[data-card-action="next"]', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(700);
  filterUi.nextButton = await stripState();
  await page.fill('#cardFilter', 'type:sorcery #5');
  filterUi.scoped = await stripState();
  // The card on screen is matched by what it shows, not by its stale record.
  await page.fill('#ff_title', 'Zebra Herald');
  await page.fill('#cardFilter', 'zebra');
  filterUi.live = await stripState();
  await page.fill('#cardFilter', 'nothing-matches-this');
  filterUi.none = await stripState();
  filterUi.emptyNote = await page.$eval('#cardTiles', (n) => n.querySelector('.strip-empty')?.textContent || '');
  await page.focus('#cardFilter');
  await page.keyboard.press('Escape');
  filterUi.cleared = await stripState();
  filterUi.clearedBox = await page.$eval('#cardFilter', (n) => n.value);
  await page.click('#canvasScroll', { position: { x: 5, y: 5 } });
  await page.keyboard.press('/');
  filterUi.slashFocus = await page.evaluate(() => document.activeElement?.id);
  filterUi.project = await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    return { cards: cards.cardList().length, order: cards.cardList().map((c) => c.id).join('|') };
  });
  check('the strip filter narrows the tiles and the card on screen stays, faded',
    filterUi.flying.tiles === '1 3' && filterUi.flying.count === '2 of 6 match' &&
      filterUi.fieldIcon.tiles === '1 5' && filterUi.fieldIcon.count === '2 of 6 match' &&
      filterUi.art.tiles === '1~ 3 6',
    JSON.stringify({ flying: filterUi.flying, fieldIcon: filterUi.fieldIcon }));
  check('Page Down, the next button and Enter step through the matching cards only',
    filterUi.pageDown.active === 2 && filterUi.pageDown.next === true && filterUi.pageDown.prev === false &&
      filterUi.enterWraps.active === 0 &&
      filterUi.nextButton.active === 2,
    JSON.stringify({ pageDown: filterUi.pageDown, enterWraps: filterUi.enterWraps, art: filterUi.art, next: filterUi.nextButton }));
  check('the strip filter searches one field, a card number and the card on screen as it is now',
    filterUi.scoped.tiles === '3~ 5' && filterUi.scoped.count === '1 of 6 match' &&
      filterUi.live.tiles === '3' && filterUi.live.count === '1 of 6 match' &&
      filterUi.none.count === '0 of 6 match' && /No card matches/.test(filterUi.emptyNote),
    JSON.stringify({ scoped: filterUi.scoped, live: filterUi.live, none: filterUi.none, note: filterUi.emptyNote }));
  check('Escape clears the filter, / comes back to it, and the project is untouched',
    filterUi.cleared.tiles === '1 2 3 4 5 6' && filterUi.cleared.count === '' && filterUi.clearedBox === '' &&
      filterUi.slashFocus === 'cardFilter' && filterUi.project.cards === 6 &&
      filterUi.project.order === (filterSetup.ids || []).join('|'),
    JSON.stringify({ cleared: filterUi.cleared, slash: filterUi.slashFocus, project: filterUi.project }));
  await page.evaluate(async () => (await import('/js/ui/cardStrip.js')).clearFilter());
  await page.evaluate(() => document.activeElement?.blur?.());

  /* ---- 0.16.0: nothing borrows or replaces the canvas mid-switch ------- */

  /* Two cards — Alpha with no art, Beta with ember — and ember slowed so a
     switch to Beta is still drawing for ~1.2 s. Each guard starts a switch
     without awaiting it, then does the thing that used to read the half-drawn
     canvas. */
  const switchTwo = async () => page.evaluate(async () => {
    try {
      const { state, api } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      t.setFieldText('title', 'Alpha');
      await t.clearFieldImage('art');
      const list = cards.cardList();
      list.push({ id: 'card-beta', values: { title: 'Beta', art: 'assets/backgrounds/ember.svg' } });
      cards.syncActive();
      state.project.name = 'Smoke Switch';
      state.setDirty(false);
      return { cards: list.length };
    } catch (err) {
      return { error: err.message };
    }
  });
  const slowEmberRoute = '**/files/assets/backgrounds/ember.svg';
  await page.route(slowEmberRoute, async (route) => {
    await new Promise((r) => setTimeout(r, 1200));
    route.continue().catch(() => {});
  });
  /* Records the title and art each render saw; `stop()` puts toDataURL back. */
  const watchRenders = () => page.evaluate(() => {
    const { editor } = window.TCGForge;
    const original = editor.toDataURL;
    window.__smokeRenders = [];
    editor.toDataURL = function watched(options) {
      const art = editor.findBySlot('art')[0];
      window.__smokeRenders.push(`${editor.findBySlot('title')[0]?.text}/${art?.tcgAsset ? 'ember' : 'none'}`);
      return original.call(editor, options);
    };
    window.__smokeStopRenders = () => { editor.toDataURL = original; };
  });
  const onScreen = () => page.evaluate(() => {
    const { editor, state } = window.TCGForge;
    const art = editor.findBySlot('art')[0];
    return {
      active: state.project.activeCard,
      shown: `${editor.findBySlot('title')[0]?.text}/${art?.tcgAsset ? 'ember' : 'none'}`,
      records: (state.project.cards || []).map((c) => `${c.values.title}/${c.values.art ? 'ember' : 'none'}`).join(' '),
      dirty: state.dirty,
    };
  });

  await switchTwo();
  const newMidSwitch = await page.evaluate(async () => {
    try {
      const cards = await import('/js/core/cards.js');
      const p = await import('/js/core/project.js');
      const { editor, state } = window.TCGForge;
      const sw = cards.switchCard(1);
      await new Promise((r) => setTimeout(r, 120));
      await p.newProject({});
      await sw;
      await cards.settled();
      return {
        layers: editor.objects().map((o) => o.tcgSlot || o.type),
        cards: state.project.cards ? state.project.cards.length : null,
        dirty: state.dirty,
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'New during a card switch gives a blank card, not the last project\'s art',
    newMidSwitch.layers?.length === 0 && newMidSwitch.dirty === false,
    JSON.stringify(newMidSwitch)
  );

  await switchTwo();
  await watchRenders();
  const exportMidSwitch = await page.evaluate(async () => {
    try {
      const cards = await import('/js/core/cards.js');
      const p = await import('/js/core/project.js');
      const sw = cards.switchCard(1);
      await new Promise((r) => setTimeout(r, 120));
      const res = await p.exportImage({ multiplier: 0.2, filename: 'smoke-midswitch.png' });
      await sw;
      await window.TCGForge.api.trash(res.path).catch(() => {});
      return { renders: window.__smokeRenders.slice() };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.evaluate(() => window.__smokeStopRenders?.());
  check(
    'exporting during a card switch draws the card being switched to',
    exportMidSwitch.renders?.join() === 'Beta/ember',
    JSON.stringify(exportMidSwitch)
  );

  await switchTwo();
  await watchRenders();
  const everyMidSwitch = await page.evaluate(async () => {
    try {
      const cards = await import('/js/core/cards.js');
      const sw = cards.switchCard(1);
      await new Promise((r) => setTimeout(r, 120));
      const res = await cards.exportCards({ multiplier: 0.2 });
      await sw;
      const folder = res.rendered[0]?.path?.split('/').slice(0, -1).join('/');
      if (folder) await window.TCGForge.api.trash(folder).catch(() => {});
      return { renders: window.__smokeRenders.slice(), folder };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.evaluate(() => window.__smokeStopRenders?.());
  const everyAfter = await onScreen();
  await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    await cards.switchCard(0);
  });
  const everyBack = await onScreen();
  check(
    'every card exported during a switch: each drawn as itself, and no card overwritten',
    everyMidSwitch.renders?.join() === 'Alpha/none,Beta/ember' &&
      everyAfter.active === 1 && everyAfter.shown === 'Beta/ember' &&
      everyBack.records === 'Alpha/none Beta/ember',
    JSON.stringify({ everyMidSwitch, everyAfter, everyBack })
  );

  await switchTwo();
  const previewMidSwitch = await page.evaluate(async () => {
    try {
      const cards = await import('/js/core/cards.js');
      const batch = await import('/js/core/batch.js');
      const sw = cards.switchCard(1);
      await new Promise((r) => setTimeout(r, 120));
      await batch.renderRow({ title: 'Row One' }, { title: 'title' }, { multiplier: 0.2 });
      await sw;
      return { ok: true };
    } catch (err) {
      return { error: err.message };
    }
  });
  const previewAfter = await onScreen();
  await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    await cards.switchCard(0);
  });
  const previewBack = await onScreen();
  check(
    'a batch preview during a switch leaves the card on screen and both records as they were',
    !previewMidSwitch.error && previewAfter.active === 1 && previewAfter.shown === 'Beta/ember' &&
      previewBack.records === 'Alpha/none Beta/ember',
    JSON.stringify({ previewMidSwitch, previewAfter, previewBack })
  );

  /* Real keys into Card Fields while the switch draws: refused, rather than
     landing on the card being left and vanishing a moment later. The art is
     held until the keys are in, so the switch is still drawing however slowly
     the clicks and keys arrive — a fixed delay let a slow runner finish the
     switch first and type into the new card, which proved nothing. Beta's
     art is a picture this page has never loaded, so no browser cache can
     hand it over without the held request. */
  await switchTwo();
  const heldArt = `assets/art/smoke-held-${Date.now()}.svg`;
  await page.evaluate(async (path) => {
    const { api, state } = window.TCGForge;
    await api.writeText(path, '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#0f0"/></svg>');
    state.project.cards[1].values.art = path;
  }, heldArt);
  let releaseHeld = () => {};
  const heldGate = new Promise((resolve) => { releaseHeld = resolve; });
  const heldRoute = `**/files/${heldArt}`;
  await page.route(heldRoute, async (route) => {
    await heldGate;
    route.continue().catch(() => {});
  });
  await page.waitForTimeout(400);
  await page.click('[data-card-action="next"]', { timeout: 3000 }).catch(() => {});
  let typedMidSwitch = false;
  for (let i = 0; i < 30 && !typedMidSwitch; i += 1) {
    await page.waitForTimeout(100);
    typedMidSwitch = await page.evaluate(() => {
      const { state, editor } = window.TCGForge;
      return state.project.activeCard === 1 && editor.findBySlot('title')[0]?.text === 'Alpha';
    });
  }
  await page.click('#ff_title', { timeout: 3000 }).catch(() => {});
  await page.keyboard.press('End');
  await page.keyboard.type('Typed');
  const typedDuring = await page.evaluate(() => ({
    box: document.querySelector('#ff_title')?.value,
    canvas: window.TCGForge.editor.findBySlot('title')[0]?.text,
    // Beta's art is still held, so the switch cannot have finished.
    stillSwitching: window.TCGForge.state.project.activeCard === 1 &&
      !window.TCGForge.editor.findBySlot('art')[0]?.tcgAsset,
  }));
  releaseHeld();
  await page.evaluate(async () => (await import('/js/core/cards.js')).settled());
  await page.waitForTimeout(100);
  const typedAfter = await page.evaluate(() => ({
    box: document.querySelector('#ff_title')?.value,
    canvas: window.TCGForge.editor.findBySlot('title')[0]?.text,
    records: (window.TCGForge.state.project.cards || []).map((c) => c.values.title).join(' '),
  }));
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.unroute(heldRoute);
  await page.evaluate((path) => window.TCGForge.api.trash(path).catch(() => {}), heldArt);
  check(
    'typing into Card Fields during a switch is held, and the box then shows the new card',
    typedMidSwitch && typedDuring.stillSwitching &&
      !/Typed/.test(typedDuring.canvas || '') && !/Typed/.test(typedDuring.box || '') &&
      typedAfter.box === 'Beta' && typedAfter.canvas === 'Beta' && typedAfter.records === 'Alpha Beta',
    JSON.stringify({ typedMidSwitch, typedDuring, typedAfter })
  );
  await page.unroute(slowEmberRoute);

  /* A subfolder with a slash: images, deck list and per-card projects all in
     one folder, and the status names that folder. */
  const subfolderRun = await page.evaluate(async () => {
    try {
      const { api } = window.TCGForge;
      const batch = await import('/js/core/batch.js');
      const res = await batch.runBatch({
        rows: [{ title: 'Sub One', qty: '2' }, { title: 'Sub Two', qty: '1' }],
        mapping: { title: 'title' },
        options: { multiplier: 0.2, subfolder: 'Smoke Sub/2', saveProjects: true, qtyColumn: 'qty' },
      });
      const list = async (path) => ((await api.request(`/api/list?path=${encodeURIComponent(path)}`).catch(() => ({}))).entries || [])
        .map((e) => e.name).sort().join(',');
      const out = {
        folder: res.folder,
        deckPath: res.deckPath,
        images: await list('exports/smoke-sub-2'),
        projects: await list('projects/smoke-sub-2'),
        stray: await list('exports/2'),
      };
      for (const path of ['exports/smoke-sub-2', 'projects/smoke-sub-2', 'exports/2']) await api.trash(path).catch(() => {});
      return out;
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'a batch subfolder is one folder for images, deck list and projects',
    subfolderRun.folder === 'smoke-sub-2' &&
      subfolderRun.images === '001-sub-one.png,002-sub-two.png,deck.json' &&
      subfolderRun.projects === '001-sub-one.json,002-sub-two.json' &&
      subfolderRun.deckPath === 'exports/smoke-sub-2/deck.json' && subfolderRun.stray === '',
    JSON.stringify(subfolderRun)
  );

  /* The card on screen names art that will not load; a batch row with a blank
     art cell must not be saved with that card's missing picture. */
  const lostArtRow = await page.evaluate(async () => {
    try {
      const { api, state } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      const batch = await import('/js/core/batch.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      cards.cardList().push({ id: 'card-gone', values: { title: 'Gone', art: 'assets/art/smoke-not-there.png' } });
      const missing = await cards.switchCard(1);
      await batch.runBatch({
        rows: [{ title: 'No Art Row', art: '' }],
        mapping: { title: 'title', art: 'art' },
        options: { multiplier: 0.2, subfolder: 'smoke-lost-art', saveProjects: true },
      });
      const saved = await api.readJSON('projects/smoke-lost-art/001-no-art-row.json').catch(() => null);
      const kept = cards.cardList()[1].values.art;
      for (const path of ['exports/smoke-lost-art', 'projects/smoke-lost-art']) await api.trash(path).catch(() => {});
      state.setDirty(false);
      return { missing, savedArt: saved ? saved.cards[0].values.art : 'unread', kept: cards.captureValues().art || kept };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'a batch row\'s project file does not inherit art the card on screen could not load',
    lostArtRow.missing?.length === 1 && lostArtRow.savedArt === null &&
      lostArtRow.kept === 'assets/art/smoke-not-there.png',
    JSON.stringify(lostArtRow)
  );

  /* ---- 0.16.0: tabletop deck sheets ------------------------------------ */

  const tabletopPlan = await page.evaluate(async () => {
    try {
      const tt = await import('/js/core/tabletop.js');
      const one = tt.planTabletop({ count: 69, cardWidth: 750, cardHeight: 1050 });
      const two = tt.planTabletop({ count: 70, cardWidth: 750, cardHeight: 1050 });
      const six = tt.planTabletop({ count: 6, cardWidth: 750, cardHeight: 1050 });
      const tiny = tt.planTabletop({ count: 1, cardWidth: 750, cardHeight: 1050 });
      let refused = '';
      try { tt.planTabletop({ count: 0, cardWidth: 750, cardHeight: 1050 }); } catch (err) { refused = err.message; }
      const grid = (p) => p.sheets.map((s) => `${s.columns}x${s.rows}:${s.number}@${s.hiddenSlot}`).join(' ');
      return {
        one: grid(one), oneCell: `${one.cell.width}x${one.cell.height}`, oneSheet: `${one.sheets[0].width}x${one.sheets[0].height}`,
        two: grid(two), twoCell: `${two.cell.width}x${two.cell.height}`,
        six: grid(six), sixCell: `${six.cell.width}x${six.cell.height}`,
        tiny: grid(tiny),
        refused,
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'a tabletop deck is cut into sheets of at most 69 cards, within 4096 px, last slot kept',
    tabletopPlan.one === '10x7:69@69' && tabletopPlan.oneCell === '409x573' && tabletopPlan.oneSheet === '4090x4011' &&
      tabletopPlan.two === '10x7:69@69 2x2:1@3' && tabletopPlan.twoCell === '409x573' &&
      tabletopPlan.six === '4x2:6@7' && tabletopPlan.sixCell === '750x1050' &&
      tabletopPlan.tiny === '2x2:1@3' && /no cards/.test(tabletopPlan.refused),
    JSON.stringify(tabletopPlan)
  );

  /* Paint a sheet from flat colours and read every slot back: faces in order
     (copies repeated), empty slots left black, the back in the last slot. */
  const tabletopPaint = await page.evaluate(async () => {
    try {
      const tt = await import('/js/core/tabletop.js');
      const swatch = (colour) => {
        const c = document.createElement('canvas');
        c.width = 50; c.height = 70;
        const ctx = c.getContext('2d');
        ctx.fillStyle = colour; ctx.fillRect(0, 0, 50, 70);
        return c.toDataURL('image/png');
      };
      const red = swatch('#ff0000');
      const green = swatch('#00ff00');
      const blue = swatch('#0000ff');
      const built = await tt.buildTabletopSheets([red, green, green, blue], { back: swatch('#ff00ff') });
      const sheet = built.sheets[0];
      const ctx = sheet.canvas.getContext('2d');
      const slots = [];
      for (let i = 0; i < sheet.columns * sheet.rows; i += 1) {
        const r = tt.slotRect(sheet, built.cell, i);
        const [R, G, B] = ctx.getImageData(r.left + r.width / 2, r.top + r.height / 2, 1, 1).data;
        slots.push(`${R > 128 ? 1 : 0}${G > 128 ? 1 : 0}${B > 128 ? 1 : 0}`);
      }
      return { grid: `${sheet.columns}x${sheet.rows}`, size: `${sheet.canvas.width}x${sheet.canvas.height}`, slots: slots.join(' ') };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'a tabletop sheet holds each face in order, its copies, and the back in the last slot',
    tabletopPaint.grid === '3x2' && tabletopPaint.size === '150x140' &&
      tabletopPaint.slots === '100 010 010 001 000 101',
    JSON.stringify(tabletopPaint)
  );

  /* The real dialog over a project of six sample cards, one of them three
     copies, with a back: the sheet, the back and the manifest are written,
     the faces are the cards in strip order, and the project is untouched. */
  const tabletopSetup = await page.evaluate(async () => {
    try {
      const { state, api } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const batch = await import('/js/core/batch.js');
      const cards = await import('/js/core/cards.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const text = (await api.request('/api/read?path=batch/sample-set.csv')).content;
      const table = batch.parseAny(text, 'sample-set.csv');
      const mapping = Object.fromEntries(table.columns.map((c) => [c, cards.slotKinds().has(c) ? c : '-']));
      await cards.addRows(table.rows, mapping, batch.resolveAsset);
      await cards.removeCard(0);
      await cards.switchCard(0);
      cards.setCardQty(1, 3);
      state.project.name = 'Smoke Table';
      const c = document.createElement('canvas');
      c.width = 75; c.height = 105;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#ff00ff'; ctx.fillRect(0, 0, 75, 105);
      await api.exportImage({ filename: 'back.png', dataURL: c.toDataURL('image/png'), folder: 'smoke-tt-back', overwrite: true });
      state.setDirty(false);
      return { ids: cards.cardList().map((card) => card.id).join('|') };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.click('[data-action="tabletop"]');
  await page.waitForSelector('#tabletopSource');
  await page.waitForFunction(() => document.querySelector('#tabletopBack')?.options.length > 1);
  await page.selectOption('#tabletopSource', 'project');
  await page.selectOption('#tabletopBack', 'exports/smoke-tt-back');
  await page.waitForTimeout(200);
  const tabletopFit = await page.textContent('#tabletopFit');
  for (const button of await page.$$('#modalFoot button')) {
    if ((await button.textContent()) === 'Make deck sheets') { await button.click(); break; }
  }
  for (let i = 0; i < 60; i += 1) {
    await page.waitForTimeout(500);
    const text = await page.textContent('#tabletopStatus').catch(() => '');
    if (/→|failed/.test(text)) break;
  }
  const tabletopStatus = await page.textContent('#tabletopStatus').catch(() => '');
  const tabletopFiles = await page.evaluate(async (ids) => {
    try {
      const { api, state } = window.TCGForge;
      const cards = await import('/js/core/cards.js');
      const manifest = await api.readJSON('exports/smoke-table-tabletop/tabletop.json').catch(() => null);
      const listed = ((await api.request('/api/list?path=exports/smoke-table-tabletop').catch(() => ({}))).entries || [])
        .map((e) => e.name).sort().join(',');
      const out = { manifest, listed, project: { same: cards.cardList().map((c) => c.id).join('|') === ids, active: state.project.activeCard, dirty: state.dirty } };
      if (manifest) {
        const img = new Image();
        img.src = api.fileURL(`exports/smoke-table-tabletop/${manifest.sheets[0].file}`);
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const [w, h] = manifest.cardSize;
        const cols = manifest.sheets[0].width;
        const at = (i) => Array.from(ctx.getImageData((i % cols) * w + w / 2, Math.floor(i / cols) * h + h * 0.3, 1, 1).data.slice(0, 3));
        const close = (a, b) => a.every((v, k) => Math.abs(v - b[k]) < 24);
        out.size = `${img.width}x${img.height}`;
        out.copiesMatch = close(at(1), at(2)) && close(at(2), at(3));
        out.neighboursDiffer = !close(at(0), at(1)) && !close(at(3), at(4));
        out.hidden = at(manifest.sheets[0].width * manifest.sheets[0].height - 1);
      }
      return out;
    } catch (err) {
      return { error: err.message };
    }
  }, tabletopSetup.ids);
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  check(
    'the tabletop dialog writes a sheet, the back and a manifest for a project',
    /^8 cards → 1 sheet \(3 × 3\)/.test(tabletopFit) &&
      /Width 3, Height 3, Number 8/.test(tabletopStatus) &&
      tabletopFiles.listed === 'back.png,smoke-table.jpg,tabletop.json' &&
      tabletopFiles.manifest?.cards === 8 && tabletopFiles.manifest?.back === 'back.png' &&
      tabletopFiles.manifest?.sheets?.[0]?.number === 8 && tabletopFiles.size === '2250x3150' &&
      tabletopFiles.copiesMatch && tabletopFiles.neighboursDiffer &&
      tabletopFiles.hidden?.[0] > 200 && tabletopFiles.hidden?.[1] < 60 && tabletopFiles.hidden?.[2] > 200 &&
      tabletopFiles.project?.same && tabletopFiles.project?.active === 0 && tabletopFiles.project?.dirty === false,
    JSON.stringify({ tabletopFit, tabletopStatus, tabletopFiles })
  );

  /* A folder from Export → Every card brings its deck list: the counts come
     from deck.json without the project being drawn again. */
  const tabletopFolder = await page.evaluate(async () => {
    try {
      const cards = await import('/js/core/cards.js');
      const res = await cards.exportCards({ multiplier: 0.2 });
      return { folder: res.rendered[0]?.path?.split('/').slice(0, -1).join('/') };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.click('[data-action="tabletop"]');
  await page.waitForFunction(() => document.querySelector('#tabletopFolder')?.options.length > 1);
  await page.selectOption('#tabletopSource', 'folder');
  if (tabletopFolder.folder) await page.selectOption('#tabletopFolder', tabletopFolder.folder).catch(() => {});
  await page.waitForTimeout(500);
  const tabletopFolderFit = await page.textContent('#tabletopFit');
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  await page.evaluate(async (folder) => {
    const { api, state } = window.TCGForge;
    for (const path of [folder, 'exports/smoke-table-tabletop', 'exports/smoke-tt-back']) {
      if (path) await api.trash(path).catch(() => {});
    }
    state.setDirty(false);
  }, tabletopFolder.folder);
  check(
    'a folder\'s deck list sets the tabletop copies',
    tabletopFolder.folder === 'exports/smoke-table' &&
      /^8 cards → 1 sheet \(3 × 3\) · copies from deck\.json/.test(tabletopFolderFit),
    JSON.stringify({ tabletopFolder, tabletopFolderFit })
  );

  /* ---- 0.17.0: art framing per card, and the bugs found with it ------- */

  /* Art placed from the library, then a switch before the picture loads: the
     picture belongs to the card it was placed on. The request is held until
     the switch has been asked for, so the race is open however slow the
     runner is; the picture is new to this page, so no cache can skip it. */
  const placeArtPath = `assets/art/smoke-place-${Date.now()}.svg`;
  let releasePlace = () => {};
  const placeGate = new Promise((resolve) => { releasePlace = resolve; });
  let placeHeld = false;
  const placeRoute = `**/files/${placeArtPath}`;
  await page.route(placeRoute, async (route) => {
    placeHeld = true;
    await placeGate;
    route.continue().catch(() => {});
  });
  const placeSetup = await page.evaluate(async (path) => {
    try {
      const { state, api } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      await api.writeText(path, '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#f0f"/></svg>');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      t.setFieldText('title', 'Alpha');
      await t.clearFieldImage('art');
      cards.cardList().push({ id: 'card-place-b', values: { title: 'Beta', art: null } });
      cards.syncActive();
      state.setDirty(false);
      const panel = await import('/js/ui/assetPanel.js');
      window.__smokePlace = panel.placeAsset({ category: 'art', path, name: 'held' }).catch((err) => err.message);
      return { ok: true };
    } catch (err) {
      return { error: err.message };
    }
  }, placeArtPath);
  for (let i = 0; i < 40 && !placeHeld; i += 1) await page.waitForTimeout(100);
  await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    window.__smokePlaceSwitch = cards.switchCard(1).catch((err) => err.message);
  });
  await page.waitForTimeout(300);
  const placeWhileHeld = await page.evaluate(() => window.TCGForge.state.project.activeCard);
  releasePlace();
  const placedOn = await page.evaluate(async () => {
    try {
      await window.__smokePlace;
      await window.__smokePlaceSwitch;
      const { state, editor } = window.TCGForge;
      const art = editor.findBySlot('art')[0];
      const records = state.project.cards.map((c) => `${c.values.title}:${c.values.art ? 'art' : 'none'}`).join(' ');
      return { active: state.project.activeCard, shown: art?.tcgAsset ? 'art' : 'none', records };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.unroute(placeRoute);
  await page.evaluate((path) => window.TCGForge.api.trash(path).catch(() => {}), placeArtPath);
  check(
    'art placed just before a card switch lands on the card it was placed on',
    placeSetup.ok && placeHeld && placeWhileHeld === 0 &&
      placedOn.active === 1 && placedOn.shown === 'none' && placedOn.records === 'Alpha:art Beta:none',
    JSON.stringify({ placeSetup, placeHeld, placeWhileHeld, placedOn })
  );

  /* A deck list names files as the folder spells them; a space in a name
     must not make the card's copies disappear. */
  const spacedDeck = await page.evaluate(async () => {
    try {
      const { api } = window.TCGForge;
      const c = document.createElement('canvas');
      c.width = 30; c.height = 42;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#c33'; ctx.fillRect(0, 0, 30, 42);
      await api.exportImage({ filename: 'fire card.png', dataURL: c.toDataURL(), folder: 'smoke-deck-space', overwrite: true });
      ctx.fillStyle = '#33c'; ctx.fillRect(0, 0, 30, 42);
      await api.exportImage({ filename: 'water.png', dataURL: c.toDataURL(), folder: 'smoke-deck-space', overwrite: true });
      await api.writeJSON('exports/smoke-deck-space/deck.json', {
        format: 'tcgforge.deck',
        cards: [{ file: 'fire card.png', qty: 3 }, { file: 'water.png', qty: 2 }],
      });
      return { ok: true };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.click('[data-action="tabletop"]', { timeout: 3000 }).catch(() => {});
  await page.waitForSelector('#tabletopSource', { timeout: 5000 }).catch(() => {});
  await page.selectOption('#tabletopSource', 'folder', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(400);
  await page.selectOption('#tabletopFolder', 'exports/smoke-deck-space', { timeout: 3000 }).catch(() => {});
  let spacedFit = '';
  for (let i = 0; i < 30 && !/copies/.test(spacedFit); i += 1) {
    await page.waitForTimeout(100);
    spacedFit = await page.evaluate(() => document.querySelector('#tabletopFit')?.textContent || '');
  }
  for (const b of await page.$$('#modalFoot button')) {
    if ((await b.textContent()) === 'Preview') { await b.click({ timeout: 3000 }).catch(() => {}); break; }
  }
  let spacedStatus = '';
  for (let i = 0; i < 50 && !/Number|failed/.test(spacedStatus); i += 1) {
    await page.waitForTimeout(100);
    spacedStatus = await page.evaluate(() => document.querySelector('#tabletopStatus')?.textContent || '');
  }
  await page.evaluate(async () => {
    const dialogs = await import('/js/ui/dialogs.js');
    dialogs.closeModal();
    await window.TCGForge.api.trash('exports/smoke-deck-space').catch(() => {});
  });
  check(
    'a deck list naming a file with a space keeps that card\'s copies',
    spacedDeck.ok && spacedFit.startsWith('5 cards') && /Number 5\b/.test(spacedStatus),
    JSON.stringify({ spacedDeck, spacedFit, spacedStatus })
  );

  /* HEAD answers to the same Host and Origin checks as GET, and a workspace
     file opened on its own cannot run a script as this origin. */
  const headForeign = await rawRequest({ method: 'HEAD', path: '/index.html', headers: { Origin: 'http://evil.example' } }).catch((err) => ({ error: err.message }));
  const headRebound = await rawRequest({ method: 'HEAD', path: '/index.html', headers: { Host: 'evil.example' } }).catch((err) => ({ error: err.message }));
  const headOwn = await rawRequest({ method: 'HEAD', path: '/index.html' }).catch((err) => ({ error: err.message }));
  check(
    'HEAD is refused for a foreign Origin or a rebound Host',
    headForeign.status === 403 && headRebound.status === 403 && headOwn.status === 200,
    JSON.stringify({ foreign: headForeign.status, rebound: headRebound.status, own: headOwn.status })
  );

  const scriptSvg = `assets/art/smoke-script-${Date.now()}.svg`;
  const scriptTarget = `projects/smoke-svg-wrote-${Date.now()}.json`;
  await page.evaluate(([svgPath, target]) => window.TCGForge.api.writeText(
    svgPath,
    '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>' +
      `fetch('/api/write',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path:'${target}',content:'{}'})})` +
      '</script></svg>'
  ), [scriptSvg, scriptTarget]);
  const svgPage = await browser.newPage();
  const svgResponse = await svgPage.goto(`${BASE}/files/${scriptSvg}`).catch(() => null);
  await svgPage.waitForTimeout(1200);
  await svgPage.close();
  const svgWrote = await page.evaluate(async (target) => {
    const res = await fetch(window.TCGForge.api.fileURL(target));
    if (res.ok) await window.TCGForge.api.trash(target).catch(() => {});
    return res.ok;
  }, scriptTarget);
  await page.evaluate((path) => window.TCGForge.api.trash(path).catch(() => {}), scriptSvg);
  check(
    'a script inside a workspace picture cannot call the API when the picture is opened',
    svgWrote === false && /sandbox/.test(svgResponse?.headers()['content-security-policy'] || ''),
    JSON.stringify({ svgWrote, csp: svgResponse?.headers()['content-security-policy'] })
  );

  /* The feature. A tall picture, left half red and right half blue, covers
     the art window edge to edge across its width. */
  const framePath = `assets/art/smoke-frame-${Date.now()}.svg`;
  const frameSetup = await page.evaluate(async (path) => {
    try {
      const { state, api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      await api.writeText(path, '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="80">' +
        '<rect width="10" height="80" fill="#f00"/><rect x="10" width="10" height="80" fill="#00f"/></svg>');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      state.project.name = 'Smoke Framing';
      t.setFieldText('title', 'Framed');
      await t.setFieldImage('art', api.fileURL(path), { assetPath: path });
      const art = editor.findBySlot('art')[0];
      // Move the picture right by half its window, as a drag would.
      art.set({ left: art.left + art.tcgArtBox.width / 2 });
      art.setCoords();
      editor.touch();
      // Same picture on the second card, not framed.
      cards.cardList().push({ id: 'card-frame-b', values: { title: 'Plain', art: path } });
      await cards.switchCard(1);
      const plain = t.readFraming(editor.findBySlot('art')[0]);
      await cards.switchCard(0);
      const back = t.readFraming(editor.findBySlot('art')[0]);
      const file = await (await import('/js/core/project.js')).serializeProject({ embed: false });
      return {
        plain,
        back,
        records: cards.cardList().map((c) => c.framing || null),
        fileFraming: file?.cards?.map((c) => c.framing || null) ?? null,
      };
    } catch (err) {
      return { error: err.message };
    }
  }, framePath);
  check(
    'a card keeps how its art is framed across a switch, and the same picture on another card starts plain',
    frameSetup.plain === null && frameSetup.back?.x === 0.5 && frameSetup.back?.zoom === 1 &&
      frameSetup.records?.[0]?.art?.x === 0.5 && frameSetup.records?.[1] === null &&
      frameSetup.fileFraming?.[0]?.art?.x === 0.5 && frameSetup.fileFraming?.[1] === null,
    JSON.stringify(frameSetup)
  );

  /* Every card drawn: the framed one shows the picture's red half three
     quarters across the window, the plain one its blue half. */
  const framePaint = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const cards = await import('/js/core/cards.js');
      const box = editor.findBySlot('art')[0].tcgArtBox;
      const urls = await cards.renderCards({ multiplier: 1, squareCorners: true });
      const sample = async (url) => {
        const img = new Image();
        img.src = url;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const [r, g, b] = ctx.getImageData(Math.round(box.left + box.width * 0.75), Math.round(box.top + box.height * 0.5), 1, 1).data;
        return r > 200 && b < 60 ? 'red' : b > 200 && r < 60 ? 'blue' : `${r},${g},${b}`;
      };
      return { colours: await Promise.all(urls.map(sample)) };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'every card is drawn with its own art framing',
    framePaint.colours?.join() === 'red,blue',
    JSON.stringify(framePaint)
  );

  /* Card Fields: the zoom slider (driven by keys) and Refit. */
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.focus('#ffz_art', { timeout: 3000 }).catch(() => {});
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  const zoomed = await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    const art = window.TCGForge.editor.findBySlot('art')[0];
    return {
      framing: t.readFraming(art),
      readout: document.querySelector('#ffzo_art')?.textContent,
      refit: document.querySelector('[data-refit-slot="art"]')?.disabled,
    };
  });
  await page.click('[data-refit-slot="art"]', { timeout: 3000 }).catch(() => {});
  const refitted = await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    return {
      framing: t.readFraming(window.TCGForge.editor.findBySlot('art')[0]),
      slider: document.querySelector('#ffz_art')?.value,
      refit: document.querySelector('[data-refit-slot="art"]')?.disabled,
    };
  });
  await page.evaluate(async (path) => {
    document.activeElement?.blur?.();
    window.TCGForge.state.setDirty(false);
    await window.TCGForge.api.trash(path).catch(() => {});
  }, framePath);
  check(
    'the Card Fields zoom keeps the picture where it was moved to, and Refit fills the window again',
    zoomed.framing?.zoom === 7.95 && zoomed.framing?.x === 0.5 && zoomed.readout === '795%' && zoomed.refit === false &&
      refitted.framing === null && refitted.slider === '100' && refitted.refit === true,
    JSON.stringify({ zoomed, refitted })
  );

  /* ---- 0.18.0: a card's own changes, and the bugs found with it ------- */

  /* A project whose card picture has gone from the workspace could not be
     opened at all — Fabric refused the whole file. It opens now, with the
     slot's placeholder, and the card keeps the picture's path and framing, so
     putting the file back brings the art back as it was. */
  const goneArtPath = `assets/art/smoke-gone-${Date.now()}.svg`;
  // The file names a picture this page has never fetched, so no image cache
  // can stand in for it.
  const goneLaterPath = `assets/art/smoke-gone-later-${Date.now()}.svg`;
  const goneArtSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#0c0"/></svg>';
  const goneOpen = await page.evaluate(async ({ first, path, svg }) => {
    try {
      const { state, api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      const p = await import('/js/core/project.js');
      await api.writeText(first, svg);
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      t.setFieldText('title', 'Gone One');
      await t.setFieldImage('art', api.fileURL(first), { assetPath: first });
      t.applyFraming(editor.findBySlot('art')[0], { zoom: 2, x: 0, y: 0 });
      editor.touch();
      cards.cardList().push({ id: 'card-gone-b', values: { title: 'Other', art: null } });
      const saved = await p.saveProject({ name: 'Smoke Gone Art', path: 'projects/smoke-gone-art.json' });
      await api.trash(first);
      const text = JSON.stringify(await api.readJSON(saved.path)).split(first).join(path);
      await api.writeJSON(saved.path, JSON.parse(text));
      let error = null;
      let opened = null;
      try {
        opened = await p.openProjectPath(saved.path);
      } catch (err) {
        error = err.message;
      }
      const art = editor.findBySlot('art')[0];
      const shown = t.isPlacedArt(art) ? 'art' : 'placeholder';
      // Off the card and back while the picture is still missing.
      if (!error) {
        await cards.switchCard(1);
        await cards.switchCard(0);
      }
      const record = cards.cardList()[0];
      await p.saveProject({});
      const file = await api.readJSON(saved.path).catch(() => null);
      // The picture comes back: the card shows it framed as it was.
      await api.writeText(path, svg);
      if (!error) {
        await cards.switchCard(1);
        await cards.switchCard(0);
      }
      const back = t.readFraming(editor.findBySlot('art')[0]);
      await api.trash(path).catch(() => {});
      await api.trash(saved.path).catch(() => {});
      state.setDirty(false);
      return {
        error,
        missing: opened?.missingArt ?? null,
        shown,
        recordArt: record?.values?.art === path,
        recordZoom: record?.framing?.art?.zoom ?? null,
        fileArt: file?.cards?.[0]?.values?.art === path,
        fileZoom: file?.cards?.[0]?.framing?.art?.zoom ?? null,
        back,
      };
    } catch (err) {
      return { error: err.message };
    }
  }, { first: goneArtPath, path: goneLaterPath, svg: goneArtSvg });
  check(
    'a project whose card art has gone missing still opens, showing the placeholder and naming the file',
    goneOpen.error === null && goneOpen.missing?.[0] === goneLaterPath && goneOpen.shown === 'placeholder' &&
      goneOpen.recordArt === true && goneOpen.fileArt === true,
    JSON.stringify(goneOpen)
  );
  check(
    'a card keeps its art framing while the picture is missing, and shows it again when the file is back',
    goneOpen.error === null && goneOpen.recordZoom === 2 && goneOpen.fileZoom === 2 && goneOpen.back?.zoom === 2,
    JSON.stringify(goneOpen)
  );

  /* Flip, crop and stretch from Properties were undone by the next card
     switch, by Duplicate, and by every *Every card* render. */
  const flipPath = `assets/art/smoke-flip-${Date.now()}.svg`;
  const flipKept = await page.evaluate(async (path) => {
    try {
      const { state, api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      const fx = await import('/js/core/effects.js');
      await api.writeText(path, '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="80">' +
        '<rect width="10" height="80" fill="#f00"/><rect x="10" width="10" height="80" fill="#00f"/></svg>');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      t.setFieldText('title', 'Flipped');
      await t.setFieldImage('art', api.fileURL(path), { assetPath: path });
      const art = editor.findBySlot('art')[0];
      art.set({ flipX: true });
      editor.touch();
      cards.cardList().push({ id: 'card-flip-b', values: { title: 'Plain', art: path } });
      const box = art.tcgArtBox;
      const urls = await cards.renderCards({ multiplier: 1, squareCorners: true });
      const sample = async (url) => {
        const img = new Image();
        img.src = url;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const [r, , b] = ctx.getImageData(Math.round(box.left + box.width * 0.25), Math.round(box.top + box.height * 0.5), 1, 1).data;
        return r > 200 && b < 60 ? 'red' : b > 200 && r < 60 ? 'blue' : `${r},${b}`;
      };
      const colours = (await Promise.all(urls.map(sample))).join();
      // Crop to the left half and stretch it, then off the card and back.
      const shown = editor.findBySlot('art')[0];
      fx.applyCrop(shown, { w: 50, h: 100, x: 0, y: 50 });
      shown.set({ scaleY: shown.scaleY * 2 });
      editor.touch();
      const before = t.readFraming(shown);
      await cards.switchCard(1);
      const plain = t.readFraming(editor.findBySlot('art')[0]);
      await cards.switchCard(0);
      const after = t.readFraming(editor.findBySlot('art')[0]);
      await cards.addCard({ copy: true });
      const copy = cards.cardList()[1].framing?.art ?? null;
      state.setDirty(false);
      return { colours, before, plain, after, copy };
    } catch (err) {
      return { error: err.message };
    }
  }, flipPath);
  await page.evaluate((path) => window.TCGForge.api.trash(path).catch(() => {}), flipPath);
  check(
    'flipped, cropped and stretched art stays so across switches, Duplicate and Every card renders',
    flipKept.colours === 'blue,red' && flipKept.plain === null &&
      flipKept.before?.flipX === true && flipKept.before?.crop?.w === 0.5 && flipKept.before?.stretch === 2 &&
      JSON.stringify(flipKept.after) === JSON.stringify(flipKept.before) &&
      JSON.stringify(flipKept.copy) === JSON.stringify(flipKept.before),
    JSON.stringify(flipKept)
  );

  /* *Every card* (export, print, tabletop) asked for while a picture was
     still being placed read the card before it landed: the card was drawn
     without it. Held so the race is open on any machine. */
  const heldRenderPath = `assets/art/smoke-render-${Date.now()}.svg`;
  let releaseHeldRender = () => {};
  const heldRenderGate = new Promise((resolve) => { releaseHeldRender = resolve; });
  let heldRenderSeen = false;
  const heldRenderRoute = `**/files/${heldRenderPath}`;
  await page.route(heldRenderRoute, async (route) => {
    heldRenderSeen = true;
    await heldRenderGate;
    route.continue().catch(() => {});
  });
  await page.evaluate(async (path) => {
    const { state, api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const cards = await import('/js/core/cards.js');
    await api.writeText(path, '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#0c0"/></svg>');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    await t.clearFieldImage('art');
    cards.cardList().push({ id: 'card-render-b', values: { title: 'Beta', art: null } });
    state.setDirty(false);
    const panel = await import('/js/ui/assetPanel.js');
    window.__smokeHeldPlace = panel.placeAsset({ category: 'art', path, name: 'held' }).catch((err) => err.message);
    window.__smokeHeldRender = cards.renderCards({ multiplier: 1, squareCorners: true }).catch((err) => err.message);
  }, heldRenderPath);
  for (let i = 0; i < 40 && !heldRenderSeen; i += 1) await page.waitForTimeout(100);
  releaseHeldRender();
  const heldRender = await page.evaluate(async () => {
    try {
      await window.__smokeHeldPlace;
      const urls = await window.__smokeHeldRender;
      if (!Array.isArray(urls)) return { error: String(urls) };
      const box = window.TCGForge.editor.findBySlot('art')[0].tcgArtBox;
      const img = new Image();
      img.src = urls[0];
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const [r, g, b] = ctx.getImageData(Math.round(box.left + box.width / 2), Math.round(box.top + box.height / 2), 1, 1).data;
      window.TCGForge.state.setDirty(false);
      return { pixel: `${r},${g},${b}` };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.unroute(heldRenderRoute);
  await page.evaluate((path) => window.TCGForge.api.trash(path).catch(() => {}), heldRenderPath);
  check(
    'every card drawn while art is still being placed shows that art',
    heldRenderSeen && heldRender.pixel === '0,204,0',
    JSON.stringify({ heldRenderSeen, heldRender })
  );

  /* Properties → Replace… then a card switch while the picture uploads: the
     replacement went to the card switched to (both cards showing the same
     file share the layer across the switch). The upload is held; the switch
     must wait for it, and the picture land on the card it was chosen on. */
  const replaceFile = path.join(os.tmpdir(), `smoke-replace-${Date.now()}.png`);
  const replaceArtPath = `assets/art/smoke-replace-base-${Date.now()}.svg`;
  const replacePng = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 16; c.height = 16;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#f0f';
    ctx.fillRect(0, 0, 16, 16);
    return c.toDataURL('image/png').split(',')[1];
  });
  fs.writeFileSync(replaceFile, Buffer.from(replacePng, 'base64'));
  await page.evaluate(async (base) => {
    const { state, api, editor } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const cards = await import('/js/core/cards.js');
    await api.writeText(base, '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#08f"/></svg>');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    t.setFieldText('title', 'Chosen');
    await t.setFieldImage('art', api.fileURL(base), { assetPath: base });
    await cards.addCard({ copy: true });
    await cards.switchCard(0);
    editor.select(editor.findBySlot('art')[0]);
    state.setDirty(false);
  }, replaceArtPath);
  let releaseUpload = () => {};
  const uploadGate = new Promise((resolve) => { releaseUpload = resolve; });
  let uploadHeld = false;
  await page.route('**/api/upload', async (route) => {
    uploadHeld = true;
    await uploadGate;
    route.continue().catch(() => {});
  });
  let replaceStarted = true;
  try {
    const chooser = page.waitForEvent('filechooser', { timeout: 5000 });
    await page.click('[data-action="img-replace"]', { timeout: 3000 });
    await (await chooser).setFiles(replaceFile);
  } catch {
    replaceStarted = false;
  }
  for (let i = 0; i < 40 && !uploadHeld; i += 1) await page.waitForTimeout(100);
  await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    window.__smokeReplaceSwitch = cards.switchCard(1).catch((err) => err.message);
  });
  await page.waitForTimeout(300);
  const replaceWhileHeld = await page.evaluate(() => window.TCGForge.state.project.activeCard);
  releaseUpload();
  const replaced = await page.evaluate(async (base) => {
    try {
      await window.__smokeReplaceSwitch;
      const cards = await import('/js/core/cards.js');
      cards.syncActive();
      const arts = cards.cardList().map((c) => c.values.art);
      const uploaded = arts.find((a) => a && a !== base) || null;
      window.TCGForge.state.setDirty(false);
      return { first: arts[0] === base ? 'old' : /smoke-replace/.test(arts[0] || '') ? 'new' : arts[0], second: arts[1] === base ? 'old' : arts[1], uploaded };
    } catch (err) {
      return { error: err.message };
    }
  }, replaceArtPath);
  await page.unroute('**/api/upload');
  await page.evaluate(async ({ base, uploaded }) => {
    await window.TCGForge.api.trash(base).catch(() => {});
    if (uploaded) await window.TCGForge.api.trash(uploaded).catch(() => {});
  }, { base: replaceArtPath, uploaded: replaced.uploaded });
  fs.rmSync(replaceFile, { force: true });
  check(
    'a picture chosen with Replace… lands on its own card when a switch starts during the upload',
    replaceStarted && uploadHeld && replaceWhileHeld === 0 && replaced.first === 'new' && replaced.second === 'old',
    JSON.stringify({ replaceStarted, uploadHeld, replaceWhileHeld, replaced })
  );

  /* The strip's Copies box during a switch wrote to the incoming card while
     it still showed the outgoing card's count. Refused for that moment. */
  const qtyHeldPath = `assets/art/smoke-qty-${Date.now()}.svg`;
  let releaseQty = () => {};
  const qtyGate = new Promise((resolve) => { releaseQty = resolve; });
  let qtyHeld = false;
  const qtyRoute = `**/files/${qtyHeldPath}`;
  await page.route(qtyRoute, async (route) => {
    qtyHeld = true;
    await qtyGate;
    route.continue().catch(() => {});
  });
  await page.evaluate(async (path) => {
    const { state, api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const cards = await import('/js/core/cards.js');
    await api.writeText(path, '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#fa0"/></svg>');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    await t.clearFieldImage('art');
    cards.cardList().push({ id: 'card-qty-b', values: { title: 'Beta', art: path } });
    state.setDirty(false);
    window.__smokeQtySwitch = cards.switchCard(1).catch((err) => err.message);
  }, qtyHeldPath);
  for (let i = 0; i < 40 && !qtyHeld; i += 1) await page.waitForTimeout(100);
  const qtyMidSwitch = await page.evaluate(async () => (await import('/js/core/cards.js')).isSwitching());
  await page.click('#cardQty', { clickCount: 3, timeout: 3000 }).catch(() => {});
  await page.keyboard.type('4');
  releaseQty();
  const qtyAfter = await page.evaluate(async () => {
    try {
      await window.__smokeQtySwitch;
      const cards = await import('/js/core/cards.js');
      await cards.settled();
      await new Promise((r) => setTimeout(r, 50));
      const counts = cards.cardList().map((c) => cards.qtyOf(c)).join(',');
      return { counts, box: document.getElementById('cardQty').value };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.click('#cardQty', { clickCount: 3, timeout: 3000 }).catch(() => {});
  await page.keyboard.type('3');
  const qtyLater = await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    document.activeElement?.blur?.();
    const counts = cards.cardList().map((c) => cards.qtyOf(c)).join(',');
    window.TCGForge.state.setDirty(false);
    return counts;
  });
  await page.unroute(qtyRoute);
  await page.evaluate((path) => window.TCGForge.api.trash(path).catch(() => {}), qtyHeldPath);
  check(
    'a count typed into Copies during a card switch does not land on the other card',
    qtyHeld && qtyMidSwitch === true && qtyAfter.counts === '1,1' && qtyAfter.box === '1' && qtyLater === '1,3',
    JSON.stringify({ qtyHeld, qtyMidSwitch, qtyAfter, qtyLater })
  );

  /* Art shrunk below the cover fit on the canvas: the zoom slider sat at
     100 % beside a 50 % readout, and one step jumped to 105 %. */
  const belowCover = await page.evaluate(async () => {
    try {
      const { api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const { bus, EVT } = await import('/js/util/bus.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      await t.setFieldImage('art', api.fileURL('assets/backgrounds/starfield.svg'), { assetPath: 'assets/backgrounds/starfield.svg' });
      t.applyFraming(editor.findBySlot('art')[0], { zoom: 0.5, x: 0, y: 0 });
      editor.touch();
      bus.emit(EVT.OBJECTS, editor.objects());
      return { slider: document.getElementById('ffz_art')?.value, readout: document.getElementById('ffzo_art')?.textContent };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.focus('#ffz_art', { timeout: 3000 }).catch(() => {});
  await page.keyboard.press('ArrowRight');
  const belowStep = await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    document.activeElement?.blur?.();
    window.TCGForge.state.setDirty(false);
    return t.readFraming(window.TCGForge.editor.findBySlot('art')[0])?.zoom ?? null;
  });
  check(
    'the zoom slider shows art shrunk below the window and steps on from there',
    belowCover.slider === '50' && belowCover.readout === '50%' && belowStep === 0.55,
    JSON.stringify({ belowCover, belowStep })
  );

  /* The feature. Three cards: the second frames its art its own way, the
     third moves its title for itself. The strip marks both, the filter
     finds them with has:changes, Card Fields offers the way back, and the
     card on screen is marked the moment it changes, without a switch. */
  const ownSetup = await page.evaluate(async () => {
    try {
      const { state, api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      t.setFieldText('title', 'Plain');
      await t.setFieldImage('art', api.fileURL('assets/backgrounds/starfield.svg'), { assetPath: 'assets/backgrounds/starfield.svg' });
      const title = editor.findBySlot('title')[0];
      cards.cardList().push(
        { id: 'card-own-b', values: { title: 'Framed', art: 'assets/backgrounds/starfield.svg' }, framing: { art: { zoom: 2, x: 0, y: 0 } } },
        { id: 'card-own-c', values: { title: 'Moved', art: 'assets/backgrounds/starfield.svg' }, overrides: { [title.tcgId]: { left: title.left + 40 } } }
      );
      cards.syncActive();
      const { bus, EVT } = await import('/js/util/bus.js');
      bus.emit(EVT.CARDS, cards.cardList());
      state.setDirty(false);
      return { ok: true };
    } catch (err) {
      return { error: err.message };
    }
  });
  const ownTiles = () => page.evaluate(() =>
    [...document.querySelectorAll('#cardTiles .card-tile')]
      .map((tile) => (tile.querySelector('.tile-own') ? 'own' : '-') + (tile.classList.contains('no-match') ? '~' : ''))
      .join(' '));
  const ownStrip = {
    tiles: await ownTiles(),
    label: await page.evaluate(() => document.querySelectorAll('#cardTiles .card-tile')[2]?.getAttribute('aria-label')),
    box: await page.evaluate(() => document.getElementById('cardOwn')?.hidden ?? null),
  };
  await page.fill('#cardFilter', 'has:changes');
  const ownFiltered = { tiles: await ownTiles(), count: await page.textContent('#cardFilterCount') };
  // The card on screen made one of its layers its own: marked at once.
  const ownLive = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const cards = await import('/js/core/cards.js');
    cards.setOverride(editor.findBySlot('title')[0], true);
    return { text: document.getElementById('cardOwnText')?.textContent, box: document.getElementById('cardOwn')?.hidden };
  });
  const ownLiveTiles = await ownTiles();
  await page.evaluate(async () => {
    const strip = await import('/js/ui/cardStrip.js');
    strip.clearFilter();
    document.activeElement?.blur?.();
  });
  check(
    'the strip marks the cards that change the layout for themselves, and has:changes finds them',
    ownSetup.ok && ownStrip.tiles === '- own own' && /has its own changes: 1 layer$/.test(ownStrip.label || '') &&
      ownStrip.box === true && ownFiltered.tiles === '-~ own own' && ownFiltered.count === '2 of 3 match' &&
      ownLive.text === 'This card\'s own: 1 layer' && ownLive.box === false && ownLiveTiles === 'own own own',
    JSON.stringify({ ownSetup, ownStrip, ownFiltered, ownLive, ownLiveTiles })
  );

  /* Reset on the third card: its title goes back to the layout and the art
     to the plain fit, the marks go, and Ctrl+Z brings the change back. */
  const ownReset = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      const { history } = await import('/js/core/history.js');
      await cards.switchCard(2);
      t.applyFraming(editor.findBySlot('art')[0], { zoom: 1.5, x: 0, y: 0 });
      editor.touch();
      const layoutLeft = editor.findBySlot('title')[0].tcgBase?.left;
      const movedLeft = editor.findBySlot('title')[0].left;
      const shown = { text: document.getElementById('cardOwnText').textContent };
      document.getElementById('cardOwnReset').click();
      const title = editor.findBySlot('title')[0];
      const after = {
        left: title.left,
        own: !!title.tcgBase,
        framing: t.readFraming(editor.findBySlot('art')[0]),
        box: document.getElementById('cardOwn').hidden,
        tile: !!document.querySelector('#cardTiles .card-tile.active .tile-own'),
      };
      cards.syncActive();
      const record = { overrides: cards.cardList()[2].overrides ?? null, framing: cards.cardList()[2].framing ?? null };
      await history.flush?.();
      await new Promise((r) => setTimeout(r, 400));
      await history.undo();
      const undone = { own: !!editor.findBySlot('title')[0].tcgBase, left: editor.findBySlot('title')[0].left };
      window.TCGForge.state.setDirty(false);
      return { layoutLeft, movedLeft, shown, after, record, undone };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'Reset to layout puts a card\'s own layers and art framing back, and Ctrl+Z undoes it',
    ownReset.shown?.text === 'This card\'s own: 1 layer, framed art' && ownReset.movedLeft === ownReset.layoutLeft + 40 &&
      ownReset.after?.left === ownReset.layoutLeft && ownReset.after.own === false && ownReset.after.framing === null &&
      ownReset.after.box === true && ownReset.after.tile === false &&
      ownReset.record?.overrides === null && ownReset.record?.framing === null &&
      ownReset.undone?.own === true && ownReset.undone?.left === ownReset.movedLeft,
    JSON.stringify(ownReset)
  );

  /* ---- 0.19.0: missing pictures relinked, and the bugs found with it -- */

  /* A small PNG on disk, for the checks that pick a file the way a user does. */
  const pickedFile = path.join(os.tmpdir(), `smoke-picked-${Date.now()}.png`);
  const pickedPng = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 16; c.height = 16;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#0ff';
    ctx.fillRect(0, 0, 16, 16);
    return c.toDataURL('image/png').split(',')[1];
  });
  fs.writeFileSync(pickedFile, Buffer.from(pickedPng, 'base64'));
  const pickedUploads = [];
  const pickWith = async (selector) => {
    try {
      const chooser = page.waitForEvent('filechooser', { timeout: 5000 });
      await page.click(selector, { timeout: 3000 });
      await (await chooser).setFiles(pickedFile);
      return true;
    } catch {
      return false;
    }
  };
  const turnedArtPath = `assets/art/smoke-turned-${Date.now()}.svg`;

  /* Replace… on art that was turned or flipped worked out the new picture's
     corner as if it were upright, so it landed almost entirely outside its
     window — and that framing was saved with the card. */
  await page.evaluate(async (art) => {
    const { state, api, editor } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await api.writeText(art, '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="40"><rect width="60" height="40" fill="#c33"/></svg>');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    await t.setFieldImage('art', api.fileURL(art), { assetPath: art });
    const img = editor.findBySlot('art')[0];
    t.applyFraming(img, { zoom: 1, x: 0, y: 0, angle: 90, flipX: true });
    editor.touch();
    editor.select(img);
    state.setDirty(false);
  }, turnedArtPath);
  const turnedPicked = await pickWith('[data-action="img-replace"]');
  const turnedReplace = await page.evaluate(async (art) => {
    try {
      const { editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      for (let i = 0; i < 50; i += 1) {
        const img = editor.findBySlot('art')[0];
        if (img?.tcgAsset && img.tcgAsset !== art) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await cards.settled();
      const img = editor.findBySlot('art')[0];
      const centre = img.getCenterPoint();
      const box = img.tcgArtBox;
      return {
        asset: img.tcgAsset,
        framing: t.readFraming(img),
        offset: Math.round(Math.hypot(centre.x - (box.left + box.width / 2), centre.y - (box.top + box.height / 2))),
      };
    } catch (err) {
      return { error: err.message };
    }
  }, turnedArtPath);
  if (turnedReplace.asset && turnedReplace.asset !== turnedArtPath) pickedUploads.push(turnedReplace.asset);
  check(
    'Replace… on turned and flipped art keeps the new picture centred in its window',
    turnedPicked && turnedReplace.offset === 0 && turnedReplace.framing?.x === 0 && turnedReplace.framing?.y === 0 &&
      turnedReplace.framing?.angle === 90 && turnedReplace.framing?.flipX === true,
    JSON.stringify({ turnedPicked, turnedReplace })
  );

  /* Reset to layout with the card's layer inside a multi-layer selection
     wrote the layout's card coordinates into a selection-relative layer, so
     it landed hundreds of pixels away — and, unmarked, became the layout. */
  const resetSelected = await page.evaluate(async () => {
    try {
      const { state, api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const title = editor.findBySlot('title')[0];
      const layout = { left: Math.round(title.left), top: Math.round(title.top) };
      cards.setOverride(title, true);
      title.set({ left: title.left + 40, top: title.top + 30 });
      title.setCoords();
      editor.touch();
      const other = editor.objects().find((o) => o !== title && !o.tcgSlot && o.selectable !== false);
      editor.select([title, other]);
      const selected = editor.canvas.getActiveObject()?.type;
      document.querySelector('#cardOwnReset').click();
      editor.canvas.discardActiveObject();
      const live = editor.findBySlot('title')[0];
      state.setDirty(false);
      return { selected, layout, after: { left: Math.round(live.left), top: Math.round(live.top) }, own: !!live.tcgBase };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'Reset to layout puts a layer back where the layout has it even inside a multi-layer selection',
    resetSelected.selected === 'activeselection' && resetSelected.own === false &&
      resetSelected.after?.left === resetSelected.layout?.left && resetSelected.after?.top === resetSelected.layout?.top,
    JSON.stringify(resetSelected)
  );

  /* A card whose picture was missing got it back after the user placed other
     art and then cleared the slot: the remembered path reappeared and was
     saved over the user's "no art". */
  const forgottenPath = `assets/art/smoke-forgotten-${Date.now()}.svg`;
  await page.evaluate(async (gone) => {
    const { state, api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const cards = await import('/js/core/cards.js');
    const p = await import('/js/core/project.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    await t.clearFieldImage('art');
    t.setFieldText('title', 'Forgotten');
    const data = await p.serializeProject();
    data.cards[0].values.art = gone;
    await p.openProjectData(data);
    state.setDirty(false);
    window.__smokeForgottenOpened = cards.captureValues().art;
  }, forgottenPath);
  const forgottenPicked = await pickWith('[data-pick-slot="art"]');
  const forgotten = await page.evaluate(async (gone) => {
    try {
      const { editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      for (let i = 0; i < 50 && !t.isPlacedArt(editor.findBySlot('art')[0]); i += 1) await new Promise((r) => setTimeout(r, 100));
      await cards.settled();
      const placed = cards.captureValues().art;
      document.querySelector('[data-clear-slot="art"]').click();
      for (let i = 0; i < 20 && t.isPlacedArt(editor.findBySlot('art')[0]); i += 1) await new Promise((r) => setTimeout(r, 50));
      const cleared = cards.captureValues().art;
      return { opened: window.__smokeForgottenOpened === gone, placed, cleared };
    } catch (err) {
      return { error: err.message };
    }
  }, forgottenPath);
  if (forgotten.placed && forgotten.placed !== forgottenPath) pickedUploads.push(forgotten.placed);
  check(
    'a missing picture stays forgotten once other art is placed in its slot and then cleared',
    forgottenPicked && forgotten.opened === true && /smoke-picked/.test(forgotten.placed || '') && forgotten.cleared === null,
    JSON.stringify({ forgottenPicked, forgotten })
  );

  /* Card Fields → Choose image… uploaded first and placed after, so a card
     switch in between finished and the picture went onto the next card. The
     upload is held; the switch must wait for it. */
  await page.evaluate(async () => {
    const { state, api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const cards = await import('/js/core/cards.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    await t.clearFieldImage('art');
    t.setFieldText('title', 'Picked On');
    cards.cardList().push({ id: 'card-picked-b', values: { title: 'Not Me', art: null } });
    state.setDirty(false);
  });
  let releasePick = () => {};
  const pickGate = new Promise((resolve) => { releasePick = resolve; });
  let pickHeld = false;
  await page.route('**/api/upload', async (route) => {
    pickHeld = true;
    await pickGate;
    route.continue().catch(() => {});
  });
  const pickStarted = await pickWith('[data-pick-slot="art"]');
  for (let i = 0; i < 40 && !pickHeld; i += 1) await page.waitForTimeout(100);
  await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    window.__smokePickSwitch = cards.switchCard(1).catch((err) => err.message);
  });
  await page.waitForTimeout(300);
  const pickWhileHeld = await page.evaluate(() => window.TCGForge.state.project.activeCard);
  releasePick();
  const pickedOn = await page.evaluate(async () => {
    try {
      await window.__smokePickSwitch;
      const cards = await import('/js/core/cards.js');
      await cards.settled();
      cards.syncActive();
      window.TCGForge.state.setDirty(false);
      return cards.cardList().map((c) => c.values.art);
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.unroute('**/api/upload');
  if (Array.isArray(pickedOn)) pickedUploads.push(...pickedOn.filter(Boolean));
  check(
    'a picture chosen in Card Fields lands on its own card when a switch starts during the upload',
    pickStarted && pickHeld && pickWhileHeld === 0 && Array.isArray(pickedOn) &&
      /smoke-picked/.test(pickedOn[0] || '') && pickedOn[1] === null,
    JSON.stringify({ pickStarted, pickHeld, pickWhileHeld, pickedOn })
  );

  /* After a batch preview or run, the "own changes" box and the strip badge
     stayed hidden although the card still had its own changes: the panels
     stood aside while the run held the canvas and nothing told them again. */
  const ownAfterRun = await page.evaluate(async () => {
    try {
      const { state, api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      const batch = await import('/js/core/batch.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const title = editor.findBySlot('title')[0];
      cards.setOverride(title, true);
      title.set({ left: title.left + 40 });
      title.setCoords();
      editor.touch();
      const read = () => ({
        box: !document.querySelector('#cardOwn').hidden,
        tile: !!document.querySelector('#cardTiles .card-tile.active .tile-own'),
      });
      const before = read();
      await batch.renderRow({ title: 'A Row' }, { title: 'title' });
      await new Promise((r) => setTimeout(r, 50));
      const after = read();
      state.setDirty(false);
      return { before, after };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'the card\'s own-changes box and strip badge come back after a batch preview',
    ownAfterRun.before?.box === true && ownAfterRun.before?.tile === true &&
      ownAfterRun.after?.box === true && ownAfterRun.after?.tile === true,
    JSON.stringify(ownAfterRun)
  );

  /* Replace… with an undo while the picture uploaded: the undo reloaded the
     canvas, the new picture was set on a layer no longer on it, and nothing
     said so. */
  await page.evaluate(async (art) => {
    const { state, api, editor } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    await t.setFieldImage('art', api.fileURL(art), { assetPath: art });
    await new Promise((r) => setTimeout(r, 400));
    t.setFieldText('title', 'Undo Me');
    editor.touch();
    await new Promise((r) => setTimeout(r, 400));
    editor.select(editor.findBySlot('art')[0]);
    state.setDirty(false);
  }, turnedArtPath);
  let releaseUndoUpload = () => {};
  const undoUploadGate = new Promise((resolve) => { releaseUndoUpload = resolve; });
  let undoUploadHeld = false;
  await page.route('**/api/upload', async (route) => {
    undoUploadHeld = true;
    await undoUploadGate;
    route.continue().catch(() => {});
  });
  const undoPicked = await pickWith('[data-action="img-replace"]');
  for (let i = 0; i < 40 && !undoUploadHeld; i += 1) await page.waitForTimeout(100);
  const undoneTitle = await page.evaluate(async () => {
    const { editor, history } = window.TCGForge;
    await history.undo();
    await history.settled();
    return editor.findBySlot('title')[0]?.text;
  });
  releaseUndoUpload();
  const replacedAfterUndo = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const cards = await import('/js/core/cards.js');
      await new Promise((r) => setTimeout(r, 300));
      await cards.settled();
      const toasts = [...document.querySelectorAll('#toasts .toast')].map((n) => n.textContent);
      window.TCGForge.state.setDirty(false);
      return { art: editor.findBySlot('art')[0]?.tcgAsset, refused: toasts.some((text) => /Could not replace/.test(text)) };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.unroute('**/api/upload');
  if (/smoke-picked/.test(replacedAfterUndo.art || '')) pickedUploads.push(replacedAfterUndo.art);
  check(
    'Replace… with an undo during the upload lands the picture or says it could not',
    undoPicked && undoUploadHeld && undoneTitle !== 'Undo Me' &&
      (/smoke-picked/.test(replacedAfterUndo.art || '') || replacedAfterUndo.refused === true),
    JSON.stringify({ undoPicked, undoUploadHeld, undoneTitle, replacedAfterUndo })
  );

  /* A template saved from a card whose picture later went missing could not
     be applied at all; it now shows the art box, as a project does. */
  const tplGonePath = `assets/art/smoke-tpl-gone-${Date.now()}.svg`;
  const tplGone = await page.evaluate(async ({ art, gone }) => {
    try {
      const { state, api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const data = await api.readJSON('templates/classic-spell.json');
      await t.applyTemplate(data);
      await t.setFieldImage('art', api.fileURL(art), { assetPath: art });
      const layout = t.buildTemplate ? await t.buildTemplate({ name: 'Smoke Gone Template' }) : null;
      const saved = layout || { ...data, canvas: editor.toJSON() };
      const text = JSON.stringify(saved).split(art).join(gone);
      let error = null;
      let result = null;
      try {
        result = await t.applyTemplate(JSON.parse(text));
      } catch (err) {
        error = err.message;
      }
      const slot = editor.findBySlot('art')[0];
      state.setDirty(false);
      return { error, missing: result?.missingArt ?? null, placeholder: !!slot && !t.isPlacedArt(slot) };
    } catch (err) {
      return { error: err.message };
    }
  }, { art: turnedArtPath, gone: tplGonePath });
  check(
    'a template whose placed art has gone missing still applies, with the art box in its place',
    tplGone.error === null && tplGone.missing?.[0] === tplGonePath && tplGone.placeholder === true,
    JSON.stringify(tplGone)
  );

  /* The feature: pictures the cards name that are not in the workspace are
     listed, matched by file name, and every card naming one is pointed at
     where the file is now — keeping how it framed the picture. */
  const relinkStamp = Date.now();
  const relinkLost = `assets/art/smoke-lost-${relinkStamp}.svg`;
  const relinkMoved = `assets/art/smoke-moved-${relinkStamp}/smoke-lost-${relinkStamp}.svg`;
  const relinkTwin = `assets/art/smoke-twin-${relinkStamp}.svg`;
  const relinkTwinA = `assets/art/smoke-twin-a-${relinkStamp}/smoke-twin-${relinkStamp}.svg`;
  const relinkTwinB = `assets/art/smoke-twin-b-${relinkStamp}/smoke-twin-${relinkStamp}.svg`;
  const relinkPaths = { lost: relinkLost, moved: relinkMoved, twin: relinkTwin, twinA: relinkTwinA, twinB: relinkTwinB };
  const relinkCore = await page.evaluate(async ({ lost, moved, twin, twinA, twinB }) => {
    try {
      const { state, api, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      const p = await import('/js/core/project.js');
      const svg = (fill) => `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="${fill}"/></svg>`;
      await api.writeText(moved, svg('#3c3'));
      await api.writeText(twinA, svg('#33c'));
      await api.writeText(twinB, svg('#c3c'));
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      await t.clearFieldImage('art');
      t.setFieldText('title', 'Lost One');
      const data = await p.serializeProject();
      data.cards = [
        { id: 'card-lost-a', values: { ...data.cards[0].values, title: 'Lost One', art: lost }, framing: { art: { zoom: 2, x: 0, y: 0 } } },
        { id: 'card-lost-b', values: { ...data.cards[0].values, title: 'Kept', art: null } },
        { id: 'card-lost-c', values: { ...data.cards[0].values, title: 'Lost Too', art: lost } },
        { id: 'card-lost-d', values: { ...data.cards[0].values, title: 'Twin', art: twin } },
      ];
      data.activeCard = 0;
      await p.openProjectData(data);
      state.setDirty(false);
      const missing = await cards.missingArt();
      return { missing };
    } catch (err) {
      return { error: err.message };
    }
  }, relinkPaths);
  check(
    'the pictures a project\'s cards name that are not in the workspace are listed with their cards',
    JSON.stringify(relinkCore.missing) === JSON.stringify([
      { path: relinkLost, cards: [0, 2] },
      { path: relinkTwin, cards: [3] },
    ]),
    JSON.stringify(relinkCore)
  );
  // The notice in Card Fields, and the dialog it opens.
  for (let i = 0; i < 30; i += 1) {
    if (await page.evaluate(() => !document.querySelector('#cardMissing').hidden)) break;
    await page.waitForTimeout(100);
  }
  const relinkNotice = await page.evaluate(() => ({
    shown: !document.querySelector('#cardMissing').hidden,
    text: document.querySelector('#cardMissingText')?.textContent,
  }));
  await page.click('#cardMissingFind', { timeout: 3000 }).catch(() => {});
  for (let i = 0; i < 30; i += 1) {
    if (await page.evaluate(() => !!document.querySelector('#missingPick_1'))) break;
    await page.waitForTimeout(100);
  }
  const relinkDialog = await page.evaluate(() => ({
    rows: document.querySelectorAll('#missingList .missing-row').length,
    first: document.querySelector('#missingPick_0')?.value ?? null,
    second: document.querySelector('#missingPick_1')?.value ?? null,
    status: document.querySelector('#missingStatus')?.textContent,
  }));
  check(
    'Card Fields says pictures are missing, and Relink… opens them with a single same-name match chosen',
    relinkNotice.shown === true && relinkNotice.text === '2 pictures are missing (3 cards)' &&
      relinkDialog.rows === 2 && relinkDialog.first === relinkMoved && relinkDialog.second === '' &&
      /^1 found by file name/.test(relinkDialog.status || ''),
    JSON.stringify({ relinkNotice, relinkDialog })
  );
  await page.evaluate(async () => {
    const buttons = [...document.querySelectorAll('#modalFoot button')];
    buttons.find((b) => b.textContent === 'Relink')?.click();
  });
  for (let i = 0; i < 50; i += 1) {
    if (await page.evaluate(() => /^Relinked/.test(document.querySelector('#missingStatus')?.textContent || ''))) break;
    await page.waitForTimeout(100);
  }
  const relinked = await page.evaluate(async ({ lost, moved, twin }) => {
    try {
      const { state, editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      const status = document.querySelector('#missingStatus')?.textContent;
      const rows = document.querySelectorAll('#missingList .missing-row').length;
      const art = editor.findBySlot('art')[0];
      const shown = t.isPlacedArt(art) ? art.tcgAsset : 'placeholder';
      const zoom = t.readFraming(art)?.zoom ?? null;
      const dirty = state.dirty;
      document.querySelector('#modalFoot button')?.click();
      cards.syncActive();
      const values = cards.cardList().map((c) => c.values.art);
      await new Promise((r) => setTimeout(r, 600));
      return {
        status, rows, shown, zoom, dirty,
        values: values.map((v) => (v === moved ? 'moved' : v === lost ? 'lost' : v === twin ? 'twin' : v)),
        notice: document.querySelector('#cardMissingText')?.textContent,
      };
    } catch (err) {
      return { error: err.message };
    }
  }, relinkPaths);
  check(
    'Relink points every card naming the picture at its new place, shows it framed as before, and leaves the rest',
    /^Relinked 1 picture on 2 cards\./.test(relinked.status || '') && relinked.rows === 1 &&
      relinked.shown === relinkMoved && relinked.zoom === 2 && relinked.dirty === true &&
      JSON.stringify(relinked.values) === JSON.stringify(['moved', null, 'moved', 'twin']) &&
      relinked.notice === '1 picture is missing (1 card)',
    JSON.stringify(relinked)
  );
  await page.evaluate(async ({ paths, uploads }) => {
    const { api, state } = window.TCGForge;
    for (const folder of [paths.moved, paths.twinA, paths.twinB]) {
      await api.trash(folder.split('/').slice(0, -1).join('/')).catch(() => {});
    }
    await api.trash(paths.turned).catch(() => {});
    for (const upload of uploads) await api.trash(upload).catch(() => {});
    state.setDirty(false);
  }, { paths: { ...relinkPaths, turned: turnedArtPath }, uploads: [...new Set(pickedUploads)] });
  fs.rmSync(pickedFile, { force: true });

  /* ---- 0.20.0: missing pictures through undo, embedded art, the notice -- */
  /* A card's missing picture must survive an undo of the art placed over it,
     an embedded picture must stay the card's, and the missing-pictures notice
     and dialog must follow what is actually missing. */
  const guardStamp = Date.now();
  const guardArt = `assets/art/smoke-guard-${guardStamp}.svg`;
  const guardPaths = {
    art: guardArt,
    // None of these is ever written, so the page never has them cached.
    goneUndo: `assets/art/smoke-gone-undo-${guardStamp}.svg`,
    elsewhere: `assets/art/smoke-elsewhere-${guardStamp}.svg`,
    goneNotice: `assets/art/smoke-gone-notice-${guardStamp}.svg`,
    goneTwice: `assets/art/smoke-gone-twice-${guardStamp}.svg`,
  };
  const undoMissing = await page.evaluate(async ({ art, goneUndo }) => {
    try {
      const { api, history, state } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      const p = await import('/js/core/project.js');
      await api.writeText(art, '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#c93"/></svg>');
      await t.applyTemplate(await api.readJSON('templates/blank-starter.json'));
      const data = await p.serializeProject();
      data.cards = [
        { id: 'card-undo-a', values: { ...data.cards[0].values, art: goneUndo } },
        { id: 'card-undo-b', values: { ...data.cards[0].values, art: null } },
      ];
      data.activeCard = 0;
      await p.openProjectData(data);
      const before = cards.captureValues().art;
      // What the Asset Library and Card Fields do when a picture is chosen.
      await cards.placeArt(async () => {
        const img = await t.setFieldImage('art', api.fileURL(art), { assetPath: art });
        cards.forgetMissingArt('art');
        return img;
      });
      await new Promise((r) => setTimeout(r, 400));
      const placed = cards.captureValues().art;
      await history.undo();
      const afterUndo = cards.captureValues().art;
      await history.redo();
      const afterRedo = cards.captureValues().art;
      await history.undo();
      await cards.switchCard(1);
      const stored = cards.cardList()[0].values.art;
      state.setDirty(false);
      return { before, placed, afterUndo, afterRedo, stored };
    } catch (err) {
      return { error: err.message };
    }
  }, guardPaths);
  check(
    'undoing art placed over a missing picture brings the missing picture back to the card',
    undoMissing.before === guardPaths.goneUndo && undoMissing.placed === guardArt &&
      undoMissing.afterUndo === guardPaths.goneUndo && undoMissing.afterRedo === guardArt &&
      undoMissing.stored === guardPaths.goneUndo,
    JSON.stringify(undoMissing)
  );

  const embedKept = await page.evaluate(async ({ art, elsewhere }) => {
    try {
      const { api, editor, state } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      const p = await import('/js/core/project.js');
      await t.applyTemplate(await api.readJSON('templates/blank-starter.json'));
      await t.setFieldImage('art', api.fileURL(art), { assetPath: art });
      await cards.addCard();
      await cards.switchCard(0);
      const data = await p.serializeProject({ embed: true });
      // Opened on another computer, where the picture is not at that path.
      let renamed = 0;
      for (const obj of data.canvas.objects) {
        if (obj.tcgAsset === art) { obj.tcgAsset = elsewhere; renamed += 1; }
      }
      await p.openProjectData(data);
      const head = (v) => String(v).slice(0, 5);
      const onOpen = head(cards.captureValues().art);
      const missing = (await cards.missingArt()).map((m) => m.path);
      await cards.switchCard(1);
      const record = head(cards.cardList()[0].values.art);
      await cards.switchCard(0);
      const shown = editor.findBySlot('art')[0];
      const back = shown.type === 'image' && shown.getSrc().startsWith('data:');
      state.setDirty(false);
      return { renamed, onOpen, missing, record, back };
    } catch (err) {
      return { error: err.message };
    }
  }, guardPaths);
  check(
    'an embedded picture stays the card\'s own when its file is not in the workspace',
    embedKept.renamed === 1 && embedKept.onOpen === 'data:' && embedKept.missing?.length === 0 &&
      embedKept.record === 'data:' && embedKept.back === true,
    JSON.stringify(embedKept)
  );

  const missingNotice = () => page.evaluate(() => ({
    hidden: document.querySelector('#cardMissing').hidden,
    text: document.querySelector('#cardMissingText').textContent,
  }));
  const waitNotice = async (hidden) => {
    let seen = await missingNotice();
    for (let i = 0; i < 20 && seen.hidden !== hidden; i += 1) {
      await page.waitForTimeout(150);
      seen = await missingNotice();
    }
    return seen;
  };
  await page.evaluate(async ({ goneNotice }) => {
    const { api, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const p = await import('/js/core/project.js');
    await t.applyTemplate(await api.readJSON('templates/blank-starter.json'));
    const data = await p.serializeProject();
    data.cards = [{ id: 'card-notice', values: { ...data.cards[0].values, art: goneNotice } }];
    data.activeCard = 0;
    await p.openProjectData(data);
    state.setDirty(false);
  }, guardPaths);
  const staleBefore = await waitNotice(false);
  await page.evaluate(async ({ art }) => {
    const { api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const cards = await import('/js/core/cards.js');
    await cards.placeArt(async () => {
      const img = await t.setFieldImage('art', api.fileURL(art), { assetPath: art });
      cards.forgetMissingArt('art');
      return img;
    });
  }, guardPaths);
  const staleAfter = await waitNotice(true);
  await page.evaluate(async () => {
    const { history } = window.TCGForge;
    await history.undo();
  });
  const staleUndone = await waitNotice(false);
  check(
    'the missing-pictures notice goes when the missing picture is replaced, and comes back on undo',
    staleBefore.hidden === false && staleAfter.hidden === true && staleUndone.hidden === false,
    JSON.stringify({ staleBefore, staleAfter, staleUndone })
  );

  await page.evaluate(async ({ goneTwice }) => {
    const { api, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const p = await import('/js/core/project.js');
    await t.applyTemplate(await api.readJSON('templates/blank-starter.json'));
    const data = await p.serializeProject();
    data.cards = [{ id: 'card-twice', values: { ...data.cards[0].values, art: goneTwice } }];
    data.activeCard = 0;
    await p.openProjectData(data);
    state.setDirty(false);
  }, guardPaths);
  await waitNotice(false);
  let releaseLook;
  const lookGate = new Promise((resolve) => { releaseLook = resolve; });
  let lookHeld = 0;
  const lookRoute = async (route) => {
    lookHeld += 1;
    if (lookHeld === 1) await lookGate;
    route.continue().catch(() => {});
  };
  await page.route('**/api/assets', lookRoute);
  await page.click('#cardMissingFind');
  for (let i = 0; i < 20 && !lookHeld; i += 1) await page.waitForTimeout(100);
  const lookWhileHeld = lookHeld;
  await page.evaluate(() => {
    const again = Array.from(document.querySelectorAll('#modalFoot button')).find((b) => b.textContent === 'Look again');
    again?.click();
  });
  await page.waitForTimeout(400);
  releaseLook();
  await page.waitForTimeout(1200);
  const lookTwice = await page.evaluate(() => ({
    rows: Array.from(document.querySelectorAll('#missingList .missing-path')).map((n) => n.textContent),
    ids: Array.from(document.querySelectorAll('#missingList select')).map((n) => n.id),
  }));
  await page.unroute('**/api/assets', lookRoute);
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  check(
    'Look again while the missing-pictures dialog is still looking lists each picture once',
    lookWhileHeld === 1 && JSON.stringify(lookTwice.rows) === JSON.stringify([guardPaths.goneTwice]) &&
      JSON.stringify(lookTwice.ids) === JSON.stringify(['missingPick_0']),
    JSON.stringify({ lookWhileHeld, ...lookTwice })
  );

  /* ---- 0.20.0: the key layer, Align to and Match size ------------------- */
  /* Several layers are measured against a key layer — the first one picked,
     or the one chosen in Properties — which is outlined on the card. Match
     gives the others its width, height or both; Align to lines several
     layers up with the selection, the key layer or the card. */
  await page.evaluate(async () => {
    const { api, editor, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await t.applyTemplate(await api.readJSON('templates/blank-starter.json'));
    const rect = (name, left, top, width, height, fill) => {
      const obj = new window.fabric.Rect({ left, top, width, height, fill, strokeWidth: 0 });
      obj.set('tcgName', name);
      editor.place(obj, { center: false, select: false });
      return obj;
    };
    rect('Key Blue', 400, 760, 200, 80, '#3366cc');
    rect('Key Red', 100, 760, 100, 50, '#cc3333');
    const locked = rect('Key Locked', 100, 900, 60, 60, '#33cc66');
    locked.set({ selectable: false, lockMovementX: true, lockMovementY: true });
    editor.canvas.discardActiveObject();
    editor.canvas.requestRenderAll();
    state.setDirty(false);
  });
  const keyPoint = (name) => page.evaluate((name) => {
    const { editor } = window.TCGForge;
    const obj = editor.objects().find((o) => o.tcgName === name);
    const bb = obj.getBoundingRect();
    const vt = editor.canvas.viewportTransform;
    const box = editor.canvas.upperCanvasEl.getBoundingClientRect();
    return { x: box.left + (bb.left + bb.width / 2) * vt[0] + vt[4], y: box.top + (bb.top + bb.height / 2) * vt[3] + vt[5] };
  }, name);
  const pickInOrder = async (first, second) => {
    await page.evaluate(() => window.TCGForge.editor.select([]));
    const a = await keyPoint(first);
    const b = await keyPoint(second);
    await page.mouse.click(a.x, a.y);
    await page.keyboard.down('Shift');
    await page.mouse.click(b.x, b.y);
    await page.keyboard.up('Shift');
    await page.waitForTimeout(100);
    return page.evaluate(() => ({
      selected: window.TCGForge.editor.selection().length,
      key: window.TCGForge.editor.keyLayer()?.tcgName || null,
      shown: document.querySelector('#pKey')?.selectedOptions[0]?.textContent || null,
      panel: document.querySelector('#pSeveral')?.hidden === false,
    }));
  };
  const keyRedFirst = await pickInOrder('Key Red', 'Key Blue');
  const keyBlueFirst = await pickInOrder('Key Blue', 'Key Red');
  check(
    'the first layer picked into a selection is its key layer, named in Properties',
    keyRedFirst.selected === 2 && keyRedFirst.key === 'Key Red' && keyRedFirst.shown === 'Key Red' && keyRedFirst.panel &&
      keyBlueFirst.key === 'Key Blue' && keyBlueFirst.shown === 'Key Blue',
    JSON.stringify({ keyRedFirst, keyBlueFirst })
  );

  // The key layer is outlined on the card, and only on screen.
  const keyPaint = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const red = editor.objects().find((o) => o.tcgName === 'Key Red');
      const blue = editor.objects().find((o) => o.tcgName === 'Key Blue');
      editor.select([]);
      editor.select([red, blue]);
      editor.canvas.renderAll();
      const vt = editor.canvas.viewportTransform;
      const rs = editor.canvas.getRetinaScaling?.() || 1;
      const ctx = editor.canvas.lowerCanvasEl.getContext('2d');
      // Three screen pixels outside the layer's left edge, half way down.
      const at = (obj) => {
        const bb = obj.getBoundingRect();
        const x = Math.round((bb.left * vt[0] + vt[4] - 3) * rs);
        const y = Math.round(((bb.top + bb.height / 2) * vt[3] + vt[5]) * rs);
        return Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3)).join(',');
      };
      const keyEdge = at(red);
      const otherEdge = at(blue);
      const bb = red.getBoundingRect();
      const url = editor.toDataURL({ multiplier: 1 });
      const img = new Image();
      await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = url; });
      const out = document.createElement('canvas');
      out.width = img.width;
      out.height = img.height;
      const octx = out.getContext('2d');
      octx.drawImage(img, 0, 0);
      const ex = Math.round(bb.left - 3 / editor.zoom);
      const ey = Math.round(bb.top + bb.height / 2);
      const exported = Array.from(octx.getImageData(ex, ey, 1, 1).data.slice(0, 3)).join(',');
      return { keyEdge, otherEdge, exported };
    } catch (err) {
      return { error: err.message };
    }
  });
  const gold = (rgb) => {
    const [r, g, b] = String(rgb).split(',').map(Number);
    return r > 200 && g > 130 && g < 200 && b < 110;
  };
  check(
    'the key layer is outlined on the canvas and not in an export',
    gold(keyPaint.keyEdge) && !gold(keyPaint.otherEdge) && !gold(keyPaint.exported),
    JSON.stringify(keyPaint)
  );

  // Match: Red is the key (picked first); Blue, the title and a locked layer
  // come along. The title is a text box, so it takes a width and no height.
  // Picked with the mouse, Red first, so the order differs from the stacking
  // order Fabric keeps; the locked layer joins from the Layers panel.
  await pickInOrder('Key Red', 'Key Blue');
  const titlePoint = await keyPoint('Title');
  await page.keyboard.down('Shift');
  await page.mouse.click(titlePoint.x, titlePoint.y);
  await page.keyboard.up('Shift');
  await page.evaluate(() => {
    const row = Array.from(document.querySelectorAll('.layer-name')).find((n) => n.textContent === 'Key Locked');
    row?.setAttribute('data-smoke', 'locked-row');
  });
  await page.click('[data-smoke="locked-row"]', { modifiers: ['Control'], timeout: 3000 }).catch(() => {});
  const matchPicked = await page.evaluate(() => window.TCGForge.editor.selection().length);
  const keySizes = () => page.evaluate(() => {
    const { editor } = window.TCGForge;
    const named = (name) => editor.objects().find((o) => o.tcgName === name);
    // Where a layer is, in card coordinates even inside the selection.
    const size = (o) => {
      const bb = o.getBoundingRect();
      return { w: Math.round(o.getScaledWidth()), h: Math.round(o.getScaledHeight()), x: Math.round(bb.left), y: Math.round(bb.top), sy: o.scaleY };
    };
    return {
      red: size(named('Key Red')),
      blue: size(named('Key Blue')),
      title: size(editor.findBySlot('title')[0]),
      locked: size(named('Key Locked')),
      key: editor.keyLayer()?.tcgName || null,
      toast: Array.from(document.querySelectorAll('#toasts .toast')).map((n) => n.textContent).pop() || '',
    };
  });
  // Each click is its own undo step: wait out the history debounce between.
  await page.click('#pMatchW');
  await page.waitForTimeout(400);
  const matchedW = await keySizes();
  await page.click('#pMatchH');
  await page.waitForTimeout(400);
  const matchedH = await keySizes();
  await page.evaluate(async () => { await window.TCGForge.history.undo(); });
  const matchUndone = await keySizes();
  check(
    'Match width and Match height give the other layers the key layer\'s size, corners kept',
    matchPicked === 4 && matchedW.key === 'Key Red' && matchedW.blue.w === 100 && matchedW.blue.h === 80 && matchedW.blue.x === 400 && matchedW.blue.y === 760 &&
      // A text box is never narrower than its longest word.
      matchedW.title.w >= 100 && matchedW.title.w < 140 && matchedW.locked.w === 60 && matchedW.red.w === 100 &&
      matchedH.key === 'Key Red' && matchedH.blue.w === 100 && matchedH.blue.h === 50 &&
      matchedH.blue.y === 760 && matchedH.title.sy === 1 && matchedH.locked.h === 60 &&
      /text box keeps its height/.test(matchedH.toast) &&
      matchUndone.blue.w === 100 && matchUndone.blue.h === 80,
    JSON.stringify({ matchPicked, matchedW, matchedH, matchUndone })
  );

  // Align to: the key layer (chosen in Properties), then the card.
  const keyAlign = await (async () => {
    await page.evaluate(() => {
      const { editor } = window.TCGForge;
      const named = (name) => editor.objects().find((o) => o.tcgName === name);
      editor.select([]);
      editor.select([named('Key Red'), named('Key Blue')]);
    });
    const blueIndex = await page.evaluate(() => {
      const { editor } = window.TCGForge;
      return String(editor.selection().findIndex((o) => o.tcgName === 'Key Blue'));
    });
    await page.selectOption('#pKey', blueIndex);
    await page.selectOption('#pAlignTo', 'key');
    const chosen = await page.evaluate(() => window.TCGForge.editor.keyLayer()?.tcgName || null);
    await page.click('[data-align="left"]');
    const edges = () => page.evaluate(() => {
      const { editor } = window.TCGForge;
      const named = (name) => editor.objects().find((o) => o.tcgName === name);
      const bb = (o) => o.getBoundingRect();
      const red = bb(named('Key Red'));
      const blue = bb(named('Key Blue'));
      return { redLeft: Math.round(red.left), blueLeft: Math.round(blue.left), redRight: Math.round(red.left + red.width), blueRight: Math.round(blue.left + blue.width) };
    });
    const toKey = await edges();
    await page.selectOption('#pAlignTo', 'card');
    await page.click('[data-align="right"]');
    const toCard = await edges();
    const setting = await page.evaluate(() => window.TCGForge.state.settings.alignTo);
    await page.selectOption('#pAlignTo', 'selection');
    return { chosen, toKey, toCard, setting };
  })();
  check(
    'Align to the key layer leaves the key where it is; Align to the card lines each layer up with the card',
    keyAlign.chosen === 'Key Blue' && keyAlign.toKey.blueLeft === 400 && keyAlign.toKey.redLeft === 400 &&
      keyAlign.toCard.redRight === 750 && keyAlign.toCard.blueRight === 750 && keyAlign.setting === 'card',
    JSON.stringify(keyAlign)
  );

  await page.evaluate(async ({ art }) => {
    const { api, editor, state } = window.TCGForge;
    editor.canvas.discardActiveObject();
    for (const obj of editor.objects().filter((o) => /^Key /.test(o.tcgName || ''))) editor.canvas.remove(obj);
    state.set('alignTo', 'selection');
    state.setDirty(false);
    await api.trash(art).catch(() => {});
  }, guardPaths);

  /* ---- 0.21.0: spacing by a typed gap, and two arranging fixes --------- */
  /* Guards first, each returning data. A multi-selection the user stretched
     or turned as a whole keeps its members in its own space: Align, Match
     and the arrow keys measured in card pixels and wrote them there. Match
     size and the Width box left out a layer's stroke. */
  await page.evaluate(async () => {
    const { api, editor, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await t.applyTemplate(await api.readJSON('templates/blank-starter.json'));
    editor.canvas.discardActiveObject();
    state.setDirty(false);
  });
  const gapRects = (list) => page.evaluate((list) => {
    const { editor } = window.TCGForge;
    editor.canvas.discardActiveObject();
    for (const obj of editor.objects().filter((o) => /^Gap /.test(o.tcgName || ''))) editor.canvas.remove(obj);
    for (const [name, left, top, width, height, stroke = 0] of list) {
      const obj = new window.fabric.Rect({ left, top, width, height, fill: '#3366cc', stroke: '#ffffff', strokeWidth: stroke, strokeUniform: true });
      obj.set('tcgName', name);
      editor.place(obj, { center: false, select: false });
    }
    editor.canvas.discardActiveObject();
    editor.canvas.requestRenderAll();
  }, list);
  const stretchedSelection = async (action) => {
    await gapRects([['Gap A', 100, 100, 100, 50], ['Gap B', 300, 300, 200, 80]]);
    return page.evaluate((action) => {
      try {
        const { editor } = window.TCGForge;
        const named = (name) => editor.objects().find((o) => o.tcgName === name);
        editor.select([named('Gap A'), named('Gap B')]);
        editor.setKeyLayer(named('Gap A'));
        // What dragging a corner of the selection box leaves behind.
        const box = editor.active();
        if (action === 'turned') box.rotate(90); else box.set({ scaleX: 2, scaleY: 2 });
        box.setCoords();
        const bb = (name) => { const b = named(name).getBoundingRect(); return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width) }; };
        const before = { a: bb('Gap A'), b: bb('Gap B') };
        if (action === 'alignKey') editor.align('left', { to: 'key' });
        if (action === 'alignSelection' || action === 'turned') editor.align('left', { to: 'selection' });
        if (action === 'match') editor.matchSize('width');
        if (action === 'nudge') editor.nudge(10, 0);
        editor.canvas.discardActiveObject();
        return { before, after: { a: bb('Gap A'), b: bb('Gap B') } };
      } catch (err) {
        return { error: err.message };
      }
    }, action);
  };
  const stretchAlignKey = await stretchedSelection('alignKey');
  const stretchAlignSel = await stretchedSelection('alignSelection');
  const stretchTurned = await stretchedSelection('turned');
  const stretchMatch = await stretchedSelection('match');
  const stretchNudge = await stretchedSelection('nudge');
  check(
    'Align, Match and the arrow keys measure in card pixels when the selection itself was stretched or turned',
    stretchAlignKey.after?.b.x === stretchAlignKey.after?.a.x && stretchAlignKey.after?.a.x === stretchAlignKey.before?.a.x &&
      stretchAlignSel.after?.b.x === stretchAlignSel.after?.a.x &&
      stretchTurned.after?.a.x === stretchTurned.after?.b.x && stretchTurned.after?.a.y === stretchTurned.before?.a.y &&
      stretchMatch.after?.b.w === stretchMatch.after?.a.w &&
      stretchNudge.after?.a.x === stretchNudge.before?.a.x + 10 && stretchNudge.after?.b.x === stretchNudge.before?.b.x + 10 &&
      stretchNudge.after?.a.y === stretchNudge.before?.a.y,
    JSON.stringify({ stretchAlignKey, stretchAlignSel, stretchTurned, stretchMatch, stretchNudge })
  );

  await gapRects([['Gap Key', 100, 100, 300, 60], ['Gap Stroked', 100, 300, 200, 60, 12], ['Gap Wide', 100, 500, 150, 60, 12]]);
  const strokeMatch = await page.evaluate(() => {
    try {
      const { editor } = window.TCGForge;
      const named = (name) => editor.objects().find((o) => o.tcgName === name);
      editor.select([named('Gap Key'), named('Gap Stroked')]);
      editor.setKeyLayer(named('Gap Key'));
      const result = editor.matchSize('width');
      editor.canvas.discardActiveObject();
      return { result, key: named('Gap Key').getScaledWidth(), stroked: Math.round(named('Gap Stroked').getScaledWidth()) };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.select(editor.objects().find((o) => o.tcgName === 'Gap Wide'));
  });
  await page.fill('#pW', '240');
  await page.fill('#pH', '90');
  const strokeBoxes = await page.evaluate(() => {
    const obj = window.TCGForge.editor.objects().find((o) => o.tcgName === 'Gap Wide');
    return { w: Math.round(obj.getScaledWidth()), h: Math.round(obj.getScaledHeight()) };
  });
  await page.evaluate(() => { document.activeElement?.blur?.(); window.TCGForge.editor.canvas.discardActiveObject(); });
  check(
    'Match size and the Width and Height boxes count a layer\'s stroke in the size they give it',
    strokeMatch.result?.changed === 1 && strokeMatch.key === 300 && strokeMatch.stroked === 300 &&
      strokeBoxes.w === 240 && strokeBoxes.h === 90,
    JSON.stringify({ strokeMatch, strokeBoxes })
  );

  /* Spacing by a typed gap (Properties → Space from the key by …):
     the key layer stays put, the others close up to it or follow it in the
     order they start, exactly that many pixels apart. */
  await gapRects([
    ['Gap Left', 40, 700, 60, 40], ['Gap Key', 300, 720, 120, 40],
    ['Gap Right', 650, 690, 50, 40], ['Gap Far', 520, 740, 30, 40],
  ]);
  const gapPicked = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const named = (name) => editor.objects().find((o) => o.tcgName === name);
    editor.select(['Gap Left', 'Gap Key', 'Gap Right', 'Gap Far'].map(named));
    return String(editor.selection().findIndex((o) => o.tcgName === 'Gap Key'));
  });
  await page.selectOption('#pKey', gapPicked);
  const gapRow = () => page.evaluate(() => {
    const { editor } = window.TCGForge;
    const row = {};
    for (const obj of editor.objects().filter((o) => /^Gap /.test(o.tcgName || ''))) {
      const b = obj.getBoundingRect();
      row[obj.tcgName.slice(4)] = [Math.round(b.left * 100) / 100, Math.round(b.top * 100) / 100, Math.round(b.width), Math.round(b.height)];
    }
    return { row, toast: Array.from(document.querySelectorAll('#toasts .toast')).map((n) => n.textContent).pop() || '' };
  });
  const gapBefore = await gapRow();
  await page.fill('#pGap', '12');
  await page.click('#pSpaceH');
  await page.waitForTimeout(400);
  const gapAcross = await gapRow();
  const gapSetting = await page.evaluate(() => window.TCGForge.state.settings.spaceGap);
  await page.fill('#pGap', '0');
  await page.click('#pSpaceV');
  await page.waitForTimeout(400);
  const gapDown = await gapRow();
  await page.evaluate(async () => { await window.TCGForge.history.undo(); });
  const gapUndone = await gapRow();
  const ends = ({ row }) => Object.fromEntries(Object.entries(row).map(([k, [x, y, w, h]]) => [k, { x, y, r: x + w, b: y + h }]));
  const across = ends(gapAcross);
  const down = ends(gapDown);
  check(
    'Space them by a typed gap keeps the key layer where it is and sets the others exactly that far apart, in order',
    // Across: Left · Key · Far · Right, 12 px between each, Key unmoved.
    across.Key.x === 300 && across.Left.r === 300 - 12 && across.Far.x === across.Key.r + 12 &&
      across.Right.x === across.Far.r + 12 && gapAcross.row.Left[1] === 700 &&
      /12 px apart across the card, from Gap Key/.test(gapAcross.toast) && gapSetting === 12 &&
      // Down, gap 0: by top edge Right(690) · Left(700) · Key(720) · Far(740), butted.
      down.Key.y === 720 && down.Left.b === 720 && down.Right.b === down.Left.y && down.Far.y === down.Key.b &&
      JSON.stringify(gapUndone.row) === JSON.stringify(gapAcross.row),
    JSON.stringify({ gapBefore, gapAcross, gapDown, gapUndone, gapSetting })
  );

  // Two layers are enough with a gap (equal shares still need three); a
  // locked key still anchors the row; a blank gap moves nothing and says why.
  await gapRects([['Gap Key', 300, 400, 100, 40], ['Gap Other', 50, 400, 80, 40]]);
  const gapTwo = await page.evaluate(() => {
    try {
      const { editor } = window.TCGForge;
      const named = (name) => editor.objects().find((o) => o.tcgName === name);
      const key = named('Gap Key');
      key.set({ selectable: false, lockMovementX: true, lockMovementY: true });
      editor.select([key, named('Gap Other')]);
      editor.setKeyLayer(key);
      const equal = editor.distribute('horizontal');
      const typed = editor.distribute('horizontal', { gap: 20 });
      editor.canvas.discardActiveObject();
      const b = named('Gap Other').getBoundingRect();
      return { equal, typed, keyX: key.getBoundingRect().left, otherRight: Math.round(b.left + b.width) };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const named = (name) => editor.objects().find((o) => o.tcgName === name);
    named('Gap Key').set({ selectable: true, lockMovementX: false, lockMovementY: false });
    editor.select([named('Gap Other'), named('Gap Key')]);
  });
  const gapBlankBefore = await gapRow();
  await page.fill('#pGap', '');
  await page.click('#pSpaceH', { timeout: 3000 }).catch(() => {});
  const gapBlank = await gapRow();
  check(
    'a typed gap spaces two layers from a locked key; a blank gap moves nothing and says so',
    gapTwo.equal === false && gapTwo.typed === true && gapTwo.keyX === 300 && gapTwo.otherRight === 280 &&
      JSON.stringify(gapBlank.row) === JSON.stringify(gapBlankBefore.row) && /Type the gap in pixels/.test(gapBlank.toast),
    JSON.stringify({ gapTwo, gapBlank })
  );

  await page.evaluate(() => {
    const { editor, state } = window.TCGForge;
    document.activeElement?.blur?.();
    editor.canvas.discardActiveObject();
    for (const obj of editor.objects().filter((o) => /^Gap /.test(o.tcgName || ''))) editor.canvas.remove(obj);
    state.set('spaceGap', 0);
    state.setDirty(false);
  });

  /* ---- 0.22.0: arranging with a locked layer, JPEG corners, upload names, icon colours */

  // Align to the selection counts a locked member's edges: it is never moved,
  // but it was selected. With one unlocked layer left the selection's bounds
  // used to fall back to the card, so the other layer went to the card edge.
  const lockedAlign = await page.evaluate(() => {
    try {
      const { editor, state } = window.TCGForge;
      state.set('alignTo', 'selection');
      const a = editor.insert('rect');
      a.set({ left: 200, top: 100, width: 100, height: 50, strokeWidth: 0, tcgName: 'Locked Align A' });
      const b = editor.insert('rect');
      b.set({ left: 400, top: 300, width: 100, height: 50, strokeWidth: 0, tcgName: 'Locked Align B' });
      a.setCoords();
      b.setCoords();
      b.set({ selectable: false, lockMovementX: true, lockMovementY: true });
      const edges = () => {
        editor.canvas.discardActiveObject();
        const r = a.getBoundingRect();
        return [Math.round(r.left), Math.round(r.left + r.width)];
      };
      editor.select([a, b]);
      editor.align('left');
      const left = edges();
      editor.select([a, b]);
      editor.align('right');
      const right = edges();
      return { left, right, bLeft: Math.round(b.getBoundingRect().left) };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.canvas.discardActiveObject();
    for (const obj of editor.objects().filter((o) => /^Locked Align /.test(o.tcgName || ''))) editor.canvas.remove(obj);
  });
  check(
    'Align to the selection measures a locked layer in it instead of sending the other layer to the card edge',
    lockedAlign.left?.[0] === 200 && lockedAlign.right?.[1] === 500 && lockedAlign.bLeft === 400,
    JSON.stringify(lockedAlign)
  );

  // A JPEG has no transparency: the rounded corners (and a transparent
  // background) were encoded black unless bleed was on.
  const jpegCorners = await page.evaluate(async () => {
    try {
      const { state } = window.TCGForge;
      const { renderCard } = await import('/js/core/project.js');
      const corner = async (url) => {
        const img = new Image();
        img.src = url;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        return [...ctx.getImageData(1, 1, 1, 1).data.slice(0, 3)];
      };
      return {
        radius: state.card.radius,
        plain: await corner(await renderCard({ multiplier: 1, format: 'jpeg' })),
        transparent: await corner(await renderCard({ multiplier: 1, format: 'jpeg', transparent: true })),
        png: await corner(await renderCard({ multiplier: 1, format: 'png' })),
        jpegType: (await renderCard({ multiplier: 1, format: 'jpeg' })).slice(0, 15),
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  const whiteish = (rgb) => Array.isArray(rgb) && rgb.every((v) => v > 240);
  check(
    'a JPEG export lays the rounded corners and a transparent background on white, not black',
    jpegCorners.radius > 0 && whiteish(jpegCorners.plain) && whiteish(jpegCorners.transparent) &&
      jpegCorners.jpegType === 'data:image/jpeg',
    JSON.stringify(jpegCorners)
  );

  // An upload called "..png" or ".png" lost its extension ("png") and never
  // showed in the library.
  const dotUpload = await page.evaluate(async () => {
    try {
      const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
      const send = async (filename) => {
        const res = await fetch('/api/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename, category: 'art', data: pixel }),
        });
        return (await res.json()).path || '';
      };
      const paths = [await send('..png'), await send('.png')];
      const listed = await (await fetch('/api/assets')).json();
      const art = JSON.stringify(listed);
      const shown = paths.map((p) => art.includes(JSON.stringify(p)));
      for (const path of paths) await window.TCGForge.api.trash(path).catch(() => {});
      return { paths, shown };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'an upload named "..png" or ".png" keeps its extension and is listed in the library',
    Array.isArray(dotUpload.paths) && dotUpload.paths.every((p) => /^assets\/art\/untitled(-\d+)?\.png$/.test(p)) &&
      dotUpload.shown.every(Boolean),
    JSON.stringify(dotUpload)
  );

  // Icon colours. Count, inside a layer's box on a render, the pixels of a
  // pure colour no template uses — so only an icon drawn in it can paint them.
  const iconInk = async ({ slot = null, name = null, colours }) =>
    page.evaluate(async ({ slot, name, colours }) => {
      try {
        const { editor } = window.TCGForge;
        const { renderCard } = await import('/js/core/project.js');
        const layer = editor.objects().find((o) => (slot ? o.tcgSlot === slot : o.tcgName === name));
        editor.canvas.discardActiveObject();
        const box = layer.getBoundingRect();
        const img = new Image();
        img.src = await renderCard({ multiplier: 1, format: 'png' });
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const data = ctx.getImageData(Math.floor(box.left), Math.floor(box.top), Math.ceil(box.width), Math.ceil(box.height)).data;
        const out = Object.fromEntries(Object.keys(colours).map((k) => [k, 0]));
        for (let i = 0; i < data.length; i += 4) {
          for (const [k, [r, g, b]] of Object.entries(colours)) {
            if (Math.abs(data[i] - r) < 40 && Math.abs(data[i + 1] - g) < 40 && Math.abs(data[i + 2] - b) < 40 && data[i + 3] > 200) out[k] += 1;
          }
        }
        return out;
      } catch (err) {
        return { error: err.message };
      }
    }, { slot, name, colours });

  // One icon coloured through the real Properties inputs, then every other
  // icon through "All icons"; the text and the uncoloured icon stay black.
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const text = editor.insert('text');
    text.set({
      left: 60, top: 60, width: 600, fontSize: 140, fill: '#0000ff', stroke: null, strokeWidth: 0, shadow: null,
      fontWeight: 'normal', text: 'X{gem}{gem}{skull}', tcgName: 'Icon Ink', tcgAutoFit: false,
    });
    editor.select([text]);
  });
  await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const { expandIcons } = await import('/js/core/icons.js');
    const text = editor.objects().find((o) => o.tcgName === 'Icon Ink');
    text.set('text', expandIcons('X{gem}{gem}{skull}'));
    text.initDimensions();
    editor.touch();
    editor.select([text]);
  });
  await page.waitForTimeout(300);
  const inkColours = { red: [255, 0, 0], green: [0, 255, 0], blue: [0, 0, 255] };
  const inkBefore = await iconInk({ name: 'Icon Ink', colours: inkColours });
  // A render drops the selection (as an export does); pick the layer again.
  const inkSelect = () => page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.select([editor.objects().find((o) => o.tcgName === 'Icon Ink')]);
  });
  await inkSelect();
  const inkRows = await page.evaluate(() => ({
    hidden: document.getElementById('pIconColours').hidden,
    rows: [...document.querySelectorAll('#pIconColourRows .ic-row')].map((r) => r.dataset.iconRow).join(' '),
  }));
  await page.fill('#pIconColourRows input[data-icon-colour="gem"]', '#ff0000');
  await page.waitForTimeout(200);
  const inkGem = await iconInk({ name: 'Icon Ink', colours: inkColours });
  await inkSelect();
  await page.fill('#pIconColourRows input[data-icon-colour="*"]', '#00ff00');
  await page.waitForTimeout(200);
  const inkAll = await iconInk({ name: 'Icon Ink', colours: inkColours });
  await inkSelect();
  const inkStored = await page.evaluate(() => window.TCGForge.editor.objects().find((o) => o.tcgName === 'Icon Ink').tcgIconColors);
  check(
    'an icon given a colour in Properties is drawn in it, "All icons" colours the rest, and the words keep the text colour',
    !inkRows.hidden && inkRows.rows === '* gem skull' &&
      // Blue is the text's own colour: the X and every icon at first, then
      // less of it as each icon takes a colour, and never none (the X).
      inkBefore.red === 0 && inkBefore.green === 0 && inkBefore.blue > 500 &&
      inkGem.red > 500 && inkGem.green === 0 && inkGem.blue > 200 && inkGem.blue < inkBefore.blue &&
      inkAll.red === inkGem.red && inkAll.green > 200 && inkAll.blue > 200 && inkAll.blue < inkGem.blue &&
      inkStored?.gem === '#ff0000' && inkStored?.['*'] === '#00ff00',
    JSON.stringify({ inkRows, inkBefore, inkGem, inkAll, inkStored })
  );

  // The colours belong to the layer, not to the words: a row of the list
  // stays when its icon leaves the text, Reset hands the icon back to the
  // text colour, a picked icon joins the list, and undo puts a colour back.
  const inkUi = await page.evaluate(async () => {
    try {
      const { editor, history } = window.TCGForge;
      const { expandIcons } = await import('/js/core/icons.js');
      const text = editor.objects().find((o) => o.tcgName === 'Icon Ink');
      const rows = () => [...document.querySelectorAll('#pIconColourRows .ic-row')].map((r) => `${r.dataset.iconRow}${r.classList.contains('unset') ? '' : '!'}`).join(' ');
      text.set('text', expandIcons('Y{heart}'));
      editor.touch();
      const afterText = rows();
      document.querySelector('[data-icon-colour-clear="gem"]').click();
      const afterReset = rows();
      const gemAfterReset = text.tcgIconColors?.gem ?? null;
      // Let the history record the reset as its own step before the next.
      await new Promise((r) => setTimeout(r, 450));
      const add = document.getElementById('pIconColourAdd');
      add.value = 'star';
      add.dispatchEvent(new Event('change'));
      document.getElementById('pIconColourAddBtn').click();
      const afterAdd = rows();
      const focused = document.activeElement?.dataset?.iconColour || '';
      await history.flush?.();
      await new Promise((r) => setTimeout(r, 400));
      await history.undo();
      await new Promise((r) => setTimeout(r, 300));
      const undone = editor.objects().find((o) => o.tcgName === 'Icon Ink')?.tcgIconColors || null;
      return { afterText, afterReset, gemAfterReset, afterAdd, focused, undone };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'the icon-colour list keeps coloured icons that left the text, Reset and "Colour another icon" work, and undo takes a picked colour back off',
    inkUi.afterText === '*! heart gem!' && inkUi.afterReset === '*! heart' && inkUi.gemAfterReset === null &&
      inkUi.afterAdd === '*! heart star!' && inkUi.focused === 'star' &&
      inkUi.undone && !('star' in inkUi.undone) && !('gem' in inkUi.undone) && inkUi.undone['*'] === '#00ff00',
    JSON.stringify(inkUi)
  );
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.canvas.discardActiveObject();
    for (const obj of editor.objects().filter((o) => o.tcgName === 'Icon Ink')) editor.canvas.remove(obj);
    editor.emitSelection();
  });

  // On a real template: a rules box that colours {gem} keeps doing so on a
  // second card, through a card switch, in a batch row and in the saved file.
  const inkProject = await page.evaluate(async () => {
    try {
      const { editor, api } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const project = await import('/js/core/project.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const rules = () => editor.objects().find((o) => o.tcgSlot === 'rules');
      editor.setIconColour(rules(), 'gem', '#00ff00');
      return { ok: true, saved: JSON.stringify((await project.serializeProject({ embed: false })).canvas.objects.find((o) => o.tcgSlot === 'rules').tcgIconColors) };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.fill('#ff_rules', 'Pay {gem}{gem} now.');
  await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    await cards.addCard();
  });
  await page.waitForTimeout(300);
  await page.fill('#ff_rules', 'Two {gem}{gem}{gem} here.');
  await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    await cards.switchCard(0);
    await cards.switchCard(1);
  });
  const greenOnly = { green: [0, 255, 0] };
  const inkCard2 = await iconInk({ slot: 'rules', colours: greenOnly });
  await page.evaluate(async () => { const cards = await import('/js/core/cards.js'); await cards.switchCard(0); });
  const inkCard1 = await iconInk({ slot: 'rules', colours: greenOnly });
  const inkBatch = await page.evaluate(async () => {
    try {
      const batch = await import('/js/core/batch.js');
      const url = await batch.renderRow({ r: 'Row {gem}{gem}{gem}{gem}' }, { r: 'rules' }, { multiplier: 1 });
      const img = new Image();
      img.src = url;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      let green = 0;
      for (let i = 0; i < data.length; i += 4) if (data[i] < 40 && data[i + 1] > 215 && data[i + 2] < 40) green += 1;
      return { green };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'a coloured icon keeps its colour on every card, through a switch, in a batch row and in the saved project',
    inkProject.saved === '{"gem":"#00ff00"}' && inkCard1.green > 100 && inkCard2.green > 100 && inkBatch.green > 100,
    JSON.stringify({ inkProject, inkCard1, inkCard2, inkBatch })
  );
  await page.evaluate(async () => {
    const { editor, api, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    document.activeElement?.blur?.();
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    editor.canvas.discardActiveObject();
    state.setDirty(false);
  });

  /* ---- 0.23.0: icon-colour fixes, folder names, rulers and guides ------ */

  // Icon colours were only drawn on Textbox layers: IText and plain Text
  // inherit the line shortcut from a parent class the wrap never reached.
  const iconOtherKinds = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const { expandIcons } = await import('/js/core/icons.js');
      const { renderCard } = await import('/js/core/project.js');
      const made = [];
      for (const [Kind, top] of [[fabric.IText, 120], [fabric.FabricText, 420]]) {
        const t = new Kind(expandIcons('X{gem}'), { left: 60, top, fontSize: 140, fill: '#0000ff', tcgName: 'Icon Kind' });
        editor.canvas.add(t);
        editor.setIconColour(t, 'gem', '#ff0000');
        made.push(t);
      }
      editor.canvas.discardActiveObject();
      const img = new Image();
      img.src = await renderCard({ multiplier: 1, format: 'png' });
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const red = made.map((t) => {
        const box = t.getBoundingRect();
        const data = ctx.getImageData(Math.floor(box.left), Math.floor(box.top), Math.ceil(box.width), Math.ceil(box.height)).data;
        let n = 0;
        for (let i = 0; i < data.length; i += 4) if (data[i] > 215 && data[i + 1] < 40 && data[i + 2] < 40) n += 1;
        return n;
      });
      for (const t of made) editor.canvas.remove(t);
      return { red };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'an icon colour is drawn on IText and plain text layers too, not only text boxes',
    Array.isArray(iconOtherKinds.red) && iconOtherKinds.red.every((n) => n > 500),
    JSON.stringify(iconOtherKinds)
  );

  // Copying text asks Fabric for each character's full style; that answer
  // carried the icon's colour, so a pasted icon kept it as a style of its own
  // that the target layer's Icon colours could neither show nor reset.
  const iconPasted = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const { expandIcons } = await import('/js/core/icons.js');
      const { renderCard } = await import('/js/core/project.js');
      const from = editor.insert('text');
      const to = editor.insert('text');
      for (const [t, top, name] of [[from, 60, 'Paste From'], [to, 420, 'Paste To']]) {
        t.set({ left: 60, top, width: 600, fontSize: 140, fill: '#0000ff', stroke: null, strokeWidth: 0, shadow: null, text: expandIcons('X{gem}'), tcgName: name, tcgAutoFit: false });
        t.initDimensions();
      }
      editor.setIconColour(from, 'gem', '#ff0000');
      // What Fabric's copy (and a text drag) takes with the characters.
      const copied = from.getSelectionStyles(0, from.text.length, true);
      to.insertChars(from.text, copied, to.text.length);
      to.initDimensions();
      editor.canvas.discardActiveObject();
      const box = to.getBoundingRect();
      const img = new Image();
      img.src = await renderCard({ multiplier: 1, format: 'png' });
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(Math.floor(box.left), Math.floor(box.top), Math.ceil(box.width), Math.ceil(box.height)).data;
      let red = 0;
      for (let i = 0; i < data.length; i += 4) if (data[i] > 215 && data[i + 1] < 40 && data[i + 2] < 40) red += 1;
      const copiedFill = copied.map((s) => s.fill);
      editor.canvas.remove(from);
      editor.canvas.remove(to);
      return { copiedFill, red };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'copying text does not bake a layer\'s icon colour into the pasted characters',
    Array.isArray(iconPasted.copiedFill) && iconPasted.copiedFill.every((f) => f === '#0000ff') && iconPasted.red === 0,
    JSON.stringify(iconPasted)
  );

  // A gradient-filled text layer: "Colour another icon" started the new row
  // at black (the fallback for a fill that is not a string), painting the
  // icon black at once.
  const iconGradient = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const { expandIcons } = await import('/js/core/icons.js');
      const effects = await import('/js/core/effects.js');
      const t = editor.insert('text');
      t.set({ left: 60, top: 60, width: 600, fontSize: 100, text: expandIcons('X{gem}'), tcgName: 'Icon Gradient', tcgAutoFit: false });
      effects.setGradientFill(t, { from: '#ffcc00', to: '#ffcc00' });
      editor.select([t]);
      await new Promise((r) => setTimeout(r, 100));
      const add = document.getElementById('pIconColourAdd');
      add.value = 'skull';
      add.dispatchEvent(new Event('change'));
      document.getElementById('pIconColourAddBtn')?.click();
      const colours = t.tcgIconColors || null;
      editor.canvas.remove(t);
      return { colours };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    '"Colour another icon" on a gradient-filled layer starts from the gradient\'s colour, not black',
    iconGradient.colours?.skull === '#ffcc00',
    JSON.stringify(iconGradient)
  );

  // The add-select coloured an icon on every arrow key (a closed select
  // changes as you step through it), and Reset dropped focus to the page.
  await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const { expandIcons } = await import('/js/core/icons.js');
    const t = editor.insert('text');
    t.set({ left: 60, top: 60, width: 600, fontSize: 100, fill: '#0000ff', text: expandIcons('X{gem}'), tcgName: 'Icon Keys', tcgAutoFit: false });
    editor.setIconColour(t, 'gem', '#ff0000');
    editor.select([t]);
  });
  await page.waitForTimeout(450);
  await page.focus('#pIconColourAdd');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(100);
  const iconArrowed = await page.evaluate(() => ({
    colours: window.TCGForge.editor.objects().find((o) => o.tcgName === 'Icon Keys')?.tcgIconColors || null,
    focused: document.activeElement?.id || document.activeElement?.tagName,
  }));
  await page.focus('#pIconColourRows [data-icon-colour-clear="gem"]');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  const iconResetFocus = await page.evaluate(() => ({
    colours: window.TCGForge.editor.objects().find((o) => o.tcgName === 'Icon Keys')?.tcgIconColors || null,
    focused: document.activeElement?.dataset?.iconColour ?? document.activeElement?.tagName,
  }));
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    document.activeElement?.blur?.();
    editor.canvas.discardActiveObject();
    for (const o of editor.objects().filter((x) => x.tcgName === 'Icon Keys')) editor.canvas.remove(o);
  });
  check(
    'stepping through "Colour another icon" with the arrow keys colours nothing until Add',
    JSON.stringify(iconArrowed.colours) === '{"gem":"#ff0000"}' && iconArrowed.focused === 'pIconColourAdd',
    JSON.stringify(iconArrowed)
  );
  check(
    'Reset on an icon colour leaves keyboard focus in the list',
    !iconResetFocus.colours?.gem && iconResetFocus.focused === 'gem',
    JSON.stringify(iconResetFocus)
  );

  // 0.22.0's ".png → untitled.png" rule also turned a folder ".cards" into
  // "untitled.cards" for an export folder or an upload group.
  const dotFolders = await page.evaluate(async () => {
    try {
      const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
      const post = async (route, body) => (await (await fetch(`/api/${route}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })).json()).path || '';
      const uploaded = await post('upload', { category: 'art', filename: 'dot.png', group: '.smokegroup', data: pixel });
      const exported = await post('export', { folder: '.smoke-dot', filename: 'dot.png', data: `data:image/png;base64,${pixel}` });
      for (const p of [uploaded, exported]) {
        if (p) await window.TCGForge.api.trash(p.split('/').slice(0, -1).join('/')).catch(() => {});
      }
      return { uploaded, exported };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'a folder name that starts with a dot loses the dot, without becoming "untitled.<name>"',
    dotFolders.uploaded === 'assets/art/smokegroup/dot.png' && dotFolders.exported === 'exports/smoke-dot/dot.png',
    JSON.stringify(dotFolders)
  );

  // Snapping read the layer's box from before the mouse's latest move (Fabric
  // moves the layer without refreshing its corners), so a layer dragged in
  // ordinary small steps landed off the card's centre by the last step.
  const snapStepGeometry = await page.evaluate(() => {
    const { editor, state } = window.TCGForge;
    state.set('snap', true);
    for (const o of editor.objects()) {
      o.smokeWasVisible = o.visible;
      o.visible = false;
    }
    const rect = editor.insert('rect');
    rect.set({ left: 100, top: 820, width: 60, height: 60, angle: 0, strokeWidth: 0, tcgName: 'Snap Steps' });
    rect.setCoords();
    editor.canvas.discardActiveObject();
    editor.canvas.requestRenderAll();
    const c = editor.canvas.lowerCanvasEl.getBoundingClientRect();
    return { cx: c.left, cy: c.top, scale: c.width / state.card.width };
  });
  {
    const sx = (x) => snapStepGeometry.cx + x * snapStepGeometry.scale;
    const sy = (y) => snapStepGeometry.cy + y * snapStepGeometry.scale;
    await page.mouse.move(sx(130), sy(850));
    await page.mouse.down();
    // Centre 130 → 372: the last steps fall inside the snap to the centre (375).
    for (let i = 1; i <= 8; i++) await page.mouse.move(sx(130 + (242 * i) / 8), sy(850));
    await page.mouse.up();
  }
  const snapSteps = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const rect = editor.objects().find((o) => o.tcgName === 'Snap Steps');
    const centre = rect ? Math.round((rect.left + 30) * 10) / 10 : null;
    editor.canvas.discardActiveObject();
    if (rect) editor.canvas.remove(rect);
    for (const o of editor.objects()) {
      o.visible = o.smokeWasVisible !== false;
      delete o.smokeWasVisible;
    }
    editor.canvas.requestRenderAll();
    return { centre };
  });
  check(
    'a layer dragged in small steps snaps exactly onto the card\'s centre',
    snapSteps.centre === 375,
    JSON.stringify(snapSteps)
  );

  /* -- rulers and guides -- */

  // The core: guides are layout, kept to the card, saved with the project
  // (and only when there are some), cleared by a file without them, undone.
  const guideCore = await page.evaluate(async () => {
    try {
      const { editor, state, api, history } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const project = await import('/js/core/project.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const fresh = JSON.stringify(state.card.guides);
      const plainFile = await project.serializeProject({ embed: false });
      const added = [editor.addGuide('x', 100.04), editor.addGuide('y', 2000), editor.addGuide('x', 'abc')];
      const moved = editor.moveGuide('x', 0, -50);
      const afterEdit = JSON.stringify(state.card.guides);
      const saved = (await project.serializeProject({ embed: false })).card.guides;
      await project.saveProject({ name: 'Smoke Guides' });
      const path = state.project.path;
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const afterTemplate = JSON.stringify(state.card.guides);
      await project.openProjectPath(path);
      const reopened = JSON.stringify(state.card.guides);
      await new Promise((r) => setTimeout(r, 450));
      editor.removeGuide('y', 0);
      await history.flush?.();
      await new Promise((r) => setTimeout(r, 400));
      const removed = JSON.stringify(state.card.guides);
      await history.undo();
      const undone = JSON.stringify(state.card.guides);
      await api.trash(path).catch(() => {});
      return { fresh, plainHasGuides: 'guides' in plainFile.card, added, moved, afterEdit, saved, afterTemplate, reopened, removed, undone };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'guides are kept inside the card, saved with the project, cleared by a layout without them, and undone',
    guideCore.fresh === '{"x":[],"y":[]}' && guideCore.plainHasGuides === false &&
      JSON.stringify(guideCore.added) === '[0,0,-1]' && guideCore.moved === true &&
      guideCore.afterEdit === '{"x":[0],"y":[1050]}' && JSON.stringify(guideCore.saved) === '{"x":[0],"y":[1050]}' &&
      guideCore.afterTemplate === '{"x":[],"y":[]}' && guideCore.reopened === '{"x":[0],"y":[1050]}' &&
      guideCore.removed === '{"x":[0],"y":[]}' && guideCore.undone === '{"x":[0],"y":[1050]}',
    JSON.stringify(guideCore)
  );

  // Guides never reach an output: a render with guides is the same image as
  // one without.
  const guideExport = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const { renderCard } = await import('/js/core/project.js');
      editor.removeAllGuides();
      const without = await renderCard({ multiplier: 1, format: 'png' });
      editor.addGuide('x', 200);
      editor.addGuide('y', 300);
      const withGuides = await renderCard({ multiplier: 1, format: 'png' });
      // And the editor does draw them: the on-screen canvas changes.
      const lower = editor.canvas.lowerCanvasEl;
      const zoom = editor.zoom * (editor.canvas.getRetinaScaling?.() || 1);
      editor.canvas.renderAll();
      const at = (x, y) => [...lower.getContext('2d').getImageData(Math.round(x * zoom), Math.round(y * zoom), 1, 1).data.slice(0, 3)];
      const onScreen = at(200, 700);
      editor.removeAllGuides();
      editor.canvas.renderAll();
      const offScreen = at(200, 700);
      return { same: without === withGuides, onScreen, offScreen };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'guides are drawn on the editor\'s canvas but never in an export',
    guideExport.same === true && JSON.stringify(guideExport.onScreen) !== JSON.stringify(guideExport.offScreen),
    JSON.stringify(guideExport)
  );

  // The rulers, with the real mouse: pull a guide down from the top ruler
  // and one across from the left, move a mark, drop a new one back on its
  // ruler (nothing), and drag a mark past the end of the card (removed).
  await page.evaluate(() => {
    const { editor, state } = window.TCGForge;
    editor.removeAllGuides();
    state.set('snap', false);
    editor.canvas.discardActiveObject();
  });
  await page.waitForTimeout(200);
  const rulerGeometry = () => page.evaluate(() => {
    const { editor } = window.TCGForge;
    const c = editor.canvas.lowerCanvasEl.getBoundingClientRect();
    const t = document.getElementById('rulerTop').getBoundingClientRect();
    const l = document.getElementById('rulerLeft').getBoundingClientRect();
    return { cx: c.left, cy: c.top, scale: c.width / window.TCGForge.state.card.width, top: t.top + t.height / 2, left: l.left + l.width / 2 };
  });
  const rulerAt = await rulerGeometry();
  const rulerDrag = async (from, to) => {
    await page.mouse.move(from[0], from[1]);
    await page.mouse.down();
    await page.mouse.move((from[0] + to[0]) / 2, (from[1] + to[1]) / 2, { steps: 4 });
    await page.mouse.move(to[0], to[1], { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(50);
  };
  const rulerX = (x) => rulerAt.cx + x * rulerAt.scale;
  const rulerY = (y) => rulerAt.cy + y * rulerAt.scale;
  const guidesNow = () => page.evaluate(() => JSON.stringify(window.TCGForge.state.card.guides));
  await rulerDrag([rulerX(400), rulerAt.top], [rulerX(400), rulerY(300)]);
  const rulerPulledDown = await guidesNow();
  await rulerDrag([rulerAt.left, rulerY(500)], [rulerX(200), rulerY(500)]);
  const rulerPulledAcross = await guidesNow();
  await rulerDrag([rulerX(200), rulerAt.top], [rulerX(260), rulerAt.top]);
  const rulerMoved = await guidesNow();
  await rulerDrag([rulerX(500), rulerAt.top], [rulerX(520), rulerAt.top]);
  const rulerStayed = await guidesNow();
  await rulerDrag([rulerAt.left, rulerY(300)], [rulerAt.left, rulerY(-60)]);
  const rulerRemoved = await guidesNow();
  check(
    'a guide pulled from a ruler lands where it is dropped, its mark moves it, and past the card\'s end removes it',
    rulerPulledDown === '{"x":[],"y":[300]}' && rulerPulledAcross === '{"x":[200],"y":[300]}' &&
      rulerMoved === '{"x":[260],"y":[300]}' && rulerStayed === rulerMoved && rulerRemoved === '{"x":[260],"y":[]}',
    JSON.stringify({ rulerAt, rulerPulledDown, rulerPulledAcross, rulerMoved, rulerStayed, rulerRemoved })
  );

  // Snapping both ways: a guide dropped near the card's centre lands on it,
  // and a layer dragged near a guide lands on the guide — until Ctrl+;
  // hides rulers and guides, which also stops the snap. The template's own
  // layers are hidden meanwhile, so their edges are not snapped to instead.
  await page.evaluate(() => {
    const { editor, state } = window.TCGForge;
    state.set('snap', true);
    editor.removeAllGuides();
    for (const o of editor.objects()) {
      o.smokeWasVisible = o.visible;
      o.visible = false;
    }
  });
  await rulerDrag([rulerAt.left, rulerY(500)], [rulerX(378), rulerY(500)]);
  const guideSnapped = await guidesNow();
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.removeAllGuides();
    editor.addGuide('x', 200);
    const rect = editor.insert('rect');
    rect.set({ left: 100, top: 820, width: 60, height: 60, angle: 0, strokeWidth: 0, tcgName: 'Guide Snap' });
    rect.setCoords();
    editor.canvas.discardActiveObject();
    editor.canvas.requestRenderAll();
  });
  const guideRectDrag = async (dx) => {
    const p = await page.evaluate(() => {
      const r = window.TCGForge.editor.objects().find((o) => o.tcgName === 'Guide Snap');
      return { x: r.left + 30, y: r.top + 30 };
    });
    await rulerDrag([rulerX(p.x), rulerY(p.y)], [rulerX(p.x + dx), rulerY(p.y)]);
    return page.evaluate(() => Math.round(window.TCGForge.editor.objects().find((o) => o.tcgName === 'Guide Snap').getBoundingRect().left * 10) / 10);
  };
  const guideLayerSnap = await guideRectDrag(103);
  await page.evaluate(() => {
    const r = window.TCGForge.editor.objects().find((o) => o.tcgName === 'Guide Snap');
    r.set({ left: 100 });
    r.setCoords();
  });
  await page.click('#canvasScroll', { position: { x: 5, y: 5 } });
  await page.keyboard.press('Control+;');
  const guideHidden = await page.evaluate(() => ({
    shown: window.TCGForge.editor.guidesShown(),
    ruler: getComputedStyle(document.getElementById('rulerTop')).display,
    box: document.getElementById('showRulers').checked,
  }));
  const guideLayerFree = await guideRectDrag(103);
  await page.keyboard.press('Control+;');
  const guideBack = await page.evaluate(() => ({
    shown: window.TCGForge.editor.guidesShown(),
    ruler: getComputedStyle(document.getElementById('rulerTop')).display,
  }));
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.canvas.discardActiveObject();
    for (const o of editor.objects().filter((x) => x.tcgName === 'Guide Snap')) editor.canvas.remove(o);
    for (const o of editor.objects()) {
      o.visible = o.smokeWasVisible !== false;
      delete o.smokeWasVisible;
    }
    editor.removeAllGuides();
    editor.canvas.requestRenderAll();
  });
  check(
    'a guide snaps to the card\'s centre, a layer snaps to a guide, and Ctrl+; hides rulers and guides (and their snap)',
    guideSnapped === '{"x":[375],"y":[]}' && guideLayerSnap === 200 &&
      guideHidden.shown === false && guideHidden.ruler === 'none' && guideHidden.box === false &&
      Math.abs(guideLayerFree - 203) <= 2 && guideBack.shown === true && guideBack.ruler === 'block',
    JSON.stringify({ guideSnapped, guideLayerSnap, guideHidden, guideLayerFree, guideBack })
  );

  // The keyboard way: Card Setup adds a guide at the middle and focuses its
  // box, typing moves it, × removes it, and Clear empties the list.
  await page.click('#guideAddV');
  const guideTyped = { added: await guidesNow(), focused: await page.evaluate(() => document.activeElement?.id) };
  await page.keyboard.type('120');
  guideTyped.typed = await guidesNow();
  await page.click('#guideAddH');
  guideTyped.label = await page.evaluate(() => document.getElementById('guideAt_y_0')?.getAttribute('aria-label'));
  await page.focus('[data-guide-remove="x:0"]');
  await page.keyboard.press('Enter');
  guideTyped.removed = await guidesNow();
  guideTyped.afterRemove = await page.evaluate(() => document.activeElement?.dataset?.guideRemove || document.activeElement?.id);
  await page.click('#guideClear');
  guideTyped.cleared = await guidesNow();
  guideTyped.clearDisabled = await page.evaluate(() => document.getElementById('guideClear').disabled);
  guideTyped.empty = await page.evaluate(() => document.querySelector('#guideList .guide-empty')?.textContent || '');
  await page.evaluate(() => {
    document.activeElement?.blur?.();
    window.TCGForge.state.setDirty(false);
  });
  check(
    'Card Setup → Guides adds, types, removes and clears guides from the keyboard',
    guideTyped.added === '{"x":[375],"y":[]}' && guideTyped.focused === 'guideAt_x_0' &&
      guideTyped.typed === '{"x":[120],"y":[]}' && guideTyped.label === 'Horizontal guide 1, pixels from the top edge' &&
      guideTyped.removed === '{"x":[],"y":[525]}' && guideTyped.afterRemove === 'y:0' &&
      guideTyped.cleared === '{"x":[],"y":[]}' && guideTyped.clearDisabled === true && guideTyped.empty !== '',
    JSON.stringify(guideTyped)
  );

  /* ---- 0.24.0: server answers to HEAD, bad base64, a file in the way ---- */

  // A damaged data URL decoded to nothing and was written as an empty file
  // over an existing card image (batch runs overwrite), reporting success.
  const badBase64 = await page.evaluate(async () => {
    try {
      const { api } = window.TCGForge;
      const good = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      const post = (data) => fetch('/api/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: 'card.png', folder: 'smoke-b64', overwrite: true, data }),
      }).then(async (r) => ({ status: r.status, body: await r.json() }));
      const first = await post(good);
      const before = (await (await fetch(api.fileURL('exports/smoke-b64/card.png'))).arrayBuffer()).byteLength;
      const bad = await post('data:image/png;base64,@@@');
      const after = (await (await fetch(api.fileURL('exports/smoke-b64/card.png'))).arrayBuffer()).byteLength;
      await api.trash('exports/smoke-b64').catch(() => {});
      return { first: first.status, before, bad: bad.status, error: bad.body.error, after };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'a body that is not base64 is refused, and the image it would have replaced keeps its bytes',
    badBase64.first === 200 && badBase64.before > 0 && badBase64.bad === 400 && badBase64.after === badBase64.before,
    JSON.stringify(badBase64)
  );

  // HEAD fell through to the static handler, which looks under web/ — so the
  // API and every workspace file answered 404 to HEAD and 200 to GET.
  const headStatus = await rawRequest({ method: 'HEAD', path: '/api/status' }).catch((err) => ({ error: err.message }));
  const headFile = await rawRequest({ method: 'HEAD', path: '/files/templates/classic-spell.json' }).catch((err) => ({ error: err.message }));
  const getFile = await rawRequest({ method: 'GET', path: '/files/templates/classic-spell.json' }).catch((err) => ({ error: err.message }));
  const headMissing = await rawRequest({ method: 'HEAD', path: '/files/templates/smoke-none.json' }).catch((err) => ({ error: err.message }));
  check(
    'HEAD answers the API and workspace files as GET does, without a body',
    headStatus.status === 200 && headFile.status === 200 && headMissing.status === 404 &&
      headFile.headers?.['content-length'] === getFile.headers?.['content-length'] &&
      headFile.headers?.['content-security-policy'] === 'sandbox',
    JSON.stringify({ api: headStatus.status, file: headFile.status, missing: headMissing.status,
      length: [headFile.headers?.['content-length'], getFile.headers?.['content-length']] })
  );

  // A write whose folder would have to be made through an existing file
  // answered a 500 naming the exception; it is the caller's mistake (400).
  const fileInTheWay = await page.evaluate(async () => {
    const post = (route, body) => fetch(`/api/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, error: (await r.json()).error }));
    return {
      write: await post('write', { path: 'templates/classic-spell.json/smoke.json', content: '{}' }),
      deeper: await post('write', { path: 'templates/classic-spell.json/a/smoke.json', content: '{}' }),
      mkdir: await post('mkdir', { path: 'templates/classic-spell.json' }),
    };
  });
  check(
    'a write or folder through an existing file is refused as a bad request, not a server error',
    fileInTheWay.write.status === 400 && fileInTheWay.deeper.status === 400 && fileInTheWay.mkdir.status === 400 &&
      /in the way/.test(fileInTheWay.write.error || ''),
    JSON.stringify(fileInTheWay)
  );

  /* ---- 0.24.0: arced text ---------------------------------------------- */

  // The geometry: an arc's ends are the box's ends and its middle stands off
  // by the sagitta; small or silly angles are straight.
  const arcMaths = await page.evaluate(async () => {
    const { cleanArc, arcGeometry } = await import('/js/core/arc.js');
    const half = arcGeometry(200, 180);
    const sixty = arcGeometry(600, 60);
    return {
      clean: [cleanArc(0.3), cleanArc(-500), cleanArc('abc'), cleanArc(42.26), cleanArc(undefined)],
      half: Math.round(half.sag * 100) / 100,
      sixty: Math.round(sixty.radius),
      straight: arcGeometry(300, 0).sag,
      down: arcGeometry(600, -60).d.startsWith('M 0 0 A'),
    };
  });
  check(
    'arc geometry: a half circle stands off half its width, 60° is a radius of the width, tiny or bad angles are straight',
    JSON.stringify(arcMaths.clean) === '[0,-180,0,42.3,0]' && arcMaths.half === 100 &&
      arcMaths.sixty === 600 && arcMaths.straight === 0 && arcMaths.down === true,
    JSON.stringify(arcMaths)
  );

  // Where the words are drawn: the title in pure green, rendered straight,
  // arched and smiling. The ink's height at the ends against the middle tells
  // which way it bends; nothing else on the card is pure green.
  const arcInk = await page.evaluate(async () => {
    try {
      const { editor, api } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const { renderCard } = await import('/js/core/project.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const title = () => editor.objects().find((o) => o.tcgSlot === 'title');
      t.setFieldText('title', 'WW WW WW WW');
      title().set({ fill: '#00ff00', textAlign: 'center', top: 200 });
      // The words fill the box, so the ink at its ends is the arc's ends.
      title().set('width', Math.ceil(title().getLineWidth(0)) + 2);
      title().setCoords();
      const measure = async () => {
        const url = await renderCard({ multiplier: 1, format: 'png' });
        const img = new Image();
        await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const data = ctx.getImageData(0, 0, c.width, 500).data;
        const band = (x0, x1) => {
          let sum = 0;
          let n = 0;
          for (let y = 0; y < 500; y += 1) {
            for (let x = x0; x < x1; x += 1) {
              const i = (y * c.width + x) * 4;
              if (data[i] < 60 && data[i + 1] > 200 && data[i + 2] < 60) { sum += y; n += 1; }
            }
          }
          return n ? Math.round(sum / n) : null;
        };
        const box = title().getBoundingRect();
        const third = box.width / 3;
        return { ends: band(Math.round(box.left), Math.round(box.left + third / 2)), middle: band(Math.round(box.left + third * 1.25), Math.round(box.left + third * 1.75)) };
      };
      const straight = await measure();
      const plainHeight = title().height;
      const plainTop = title().getBoundingRect().top;
      const plainBottom = plainTop + title().getBoundingRect().height;
      editor.setTextArc(title(), 60);
      const arched = await measure();
      const box = title().getBoundingRect();
      const archedBox = { height: Math.round(title().height - plainHeight), sag: Math.round(title()._arcSag), bottom: Math.round(box.top + box.height - plainBottom) };
      editor.setTextArc(title(), -60);
      const smile = await measure();
      archedBox.smileTop = Math.round(title().getBoundingRect().top - plainTop);
      // Card Fields, a batch row or a card switch write the text again; the
      // bend is made from the box each time, not kept from the last text.
      t.setFieldText('title', 'MM MM MM MM');
      const rewritten = await measure();
      return { straight, arched, archedBox, smile, rewritten };
    } catch (err) {
      return { error: err.message };
    }
  });
  const bend = (m) => (m && m.ends !== null && m.middle !== null ? m.ends - m.middle : null);
  check(
    'an arced title draws its ends lower than its middle (a smile the other way), and its box grows by the bend from the line the words were on',
    Math.abs(bend(arcInk.straight)) <= 3 && bend(arcInk.arched) > 25 && bend(arcInk.smile) < -25 &&
      bend(arcInk.rewritten) < -25 && arcInk.archedBox?.height === arcInk.archedBox?.sag &&
      Math.abs(arcInk.archedBox?.bottom) <= 1 && Math.abs(arcInk.archedBox?.smileTop) <= 1,
    JSON.stringify({ ...arcInk, bends: [bend(arcInk.straight), bend(arcInk.arched), bend(arcInk.smile), bend(arcInk.rewritten)] })
  );

  // Fabric draws every line of a path text on the same curve; here wrapped
  // lines run parallel. Down the middle of the box, two arced lines cover as
  // much height as two straight ones, not one line's worth.
  const arcLines = await page.evaluate(async () => {
    try {
      const { editor, api } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const { renderCard } = await import('/js/core/project.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const rules = () => editor.objects().find((o) => o.tcgSlot === 'rules');
      t.setFieldText('rules', 'MMMMM MMMMM MMMMM MMMMM MMMMM MMMMM MMMMM MMMMM');
      rules().set({ fill: '#00ff00', textAlign: 'center', tcgAutoFit: false });
      rules().initDimensions();
      const spread = async () => {
        const url = await renderCard({ multiplier: 1, format: 'png' });
        const img = new Image();
        await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const box = rules().getBoundingRect();
        const mid = Math.round(box.left + box.width / 2);
        const data = ctx.getImageData(mid - 40, 0, 80, c.height).data;
        let top = null;
        let bottom = null;
        for (let y = 0; y < c.height; y += 1) {
          for (let x = 0; x < 80; x += 1) {
            const i = (y * 80 + x) * 4;
            if (data[i] < 60 && data[i + 1] > 200 && data[i + 2] < 60) {
              if (top === null) top = y;
              bottom = y;
            }
          }
        }
        return top === null ? null : bottom - top;
      };
      const lines = rules()._textLines.length;
      const straight = await spread();
      editor.setTextArc(rules(), 50);
      const arced = await spread();
      return { lines, straight, arced };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'wrapped lines of arced text run parallel instead of drawing over each other',
    arcLines.lines === 2 && arcLines.straight > 40 && arcLines.arced >= arcLines.straight * 0.85 &&
      arcLines.arced <= arcLines.straight * 1.3,
    JSON.stringify(arcLines)
  );

  // Auto-fit fits the words, not the bend: arcing a full rules box must not
  // shrink its font.
  const arcFit = await page.evaluate(async () => {
    try {
      const { editor, api } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
      const rules = () => editor.objects().find((o) => o.tcgSlot === 'rules');
      t.setFieldText('rules', 'Deal three damage to any target. Draw a card, then discard a card. Your units gain one power until the end of the turn. Then look at the top four cards of your deck and put them back in any order, or shuffle your deck and gain a shield.');
      const straight = { size: rules().fontSize, height: Math.round(rules().height), fit: Math.round(rules().tcgFitHeight) };
      editor.setTextArc(rules(), -40);
      const arced = { size: rules().fontSize, height: Math.round(rules().height), sag: Math.round(rules()._arcSag) };
      return { straight, arced };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'auto-fit keeps the font size when its box is arced',
    arcFit.straight?.size === arcFit.arced?.size && arcFit.arced.sag > 0 &&
      arcFit.straight.height + arcFit.arced.sag > arcFit.straight.fit,
    JSON.stringify(arcFit)
  );

  // Saved as an angle only — no Fabric path in the file — and rebuilt from it
  // on open; a resized box re-bends to its new width; undo straightens.
  const arcFile = await page.evaluate(async () => {
    try {
      const { editor, state, history, api } = window.TCGForge;
      const project = await import('/js/core/project.js');
      const title = () => editor.objects().find((o) => o.tcgSlot === 'title');
      await new Promise((r) => setTimeout(r, 450));
      editor.setTextArc(title(), 75);
      const file = await project.serializeProject({ embed: false });
      const layer = file.canvas.objects.find((o) => o.tcgSlot === 'title');
      const plain = file.canvas.objects.find((o) => o.tcgSlot === 'type');
      await project.saveProject({ name: 'Smoke Arc' });
      const path = state.project.path;
      editor.setTextArc(title(), 0);
      await project.openProjectPath(path);
      const reopened = { arc: title().tcgArc, bent: !!title().path, chord: Math.round(title().path?.width) === Math.round(title().width) };
      title().set('width', 400);
      const resized = { width: title().width, chord: Math.round(title().path?.width) };
      await new Promise((r) => setTimeout(r, 450));
      editor.setTextArc(title(), 0);
      await new Promise((r) => setTimeout(r, 450));
      const straightened = !title().path && title().tcgArc === undefined;
      await history.undo();
      const undone = { arc: title().tcgArc, bent: !!title().path };
      await api.trash(path).catch(() => {});
      return { saved: layer.tcgArc, hasPath: 'path' in layer, plainKey: 'tcgArc' in plain, reopened, resized, straightened, undone };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'an arc is saved as its angle alone, rebuilt on open, re-bent to a new width, and undone',
    arcFile.saved === 75 && arcFile.hasPath === false && arcFile.plainKey === false &&
      arcFile.reopened?.arc === 75 && arcFile.reopened.bent && arcFile.reopened.chord &&
      arcFile.resized?.chord === 400 && arcFile.straightened === true &&
      arcFile.undone?.arc === 75 && arcFile.undone.bent,
    JSON.stringify(arcFile)
  );

  // Properties: the slider is keyboard-driven, the readout follows, Straighten
  // returns focus to the slider, and only text boxes show the row.
  const arcUi = await page.evaluate(async () => {
    const { editor, api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    editor.select([editor.objects().find((o) => o.tcgSlot === 'title')]);
  });
  await page.focus('#pArc');
  for (let i = 0; i < 3; i += 1) await page.keyboard.press('ArrowRight');
  const arcStepped = await page.evaluate(() => ({
    arc: window.TCGForge.editor.active()?.tcgArc,
    readout: document.getElementById('pArcVal').textContent,
    flat: document.getElementById('pArcFlat').disabled,
    row: document.getElementById('pArcRow').hidden,
  }));
  await page.keyboard.press('Home');
  const arcHome = await page.evaluate(() => window.TCGForge.editor.active()?.tcgArc);
  await page.click('#pArcFlat');
  const arcFlat = await page.evaluate(() => ({
    arc: window.TCGForge.editor.active()?.tcgArc,
    readout: document.getElementById('pArcVal').textContent,
    flat: document.getElementById('pArcFlat').disabled,
    focus: document.activeElement?.id,
  }));
  const arcOther = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.select([editor.objects().find((o) => o.tcgSlot === 'art')]);
    const rect = !document.getElementById('pArcRow').checkVisibility();
    editor.select([editor.objects().find((o) => o.tcgSlot === 'title')]);
    const title = !document.getElementById('pArcRow').checkVisibility();
    document.activeElement?.blur?.();
    editor.canvas.discardActiveObject();
    window.TCGForge.state.setDirty(false);
    return { rect, title };
  });
  check(
    'Properties → Arc bends the text from the keyboard, shows the angle, and Straighten keeps focus',
    arcUi === undefined && arcStepped.arc === 15 && arcStepped.readout === '15°' && arcStepped.flat === false &&
      arcStepped.row === false && arcHome === -180 && arcFlat.arc === undefined && arcFlat.readout === '0°' &&
      arcFlat.flat === true && arcFlat.focus === 'pArc' && arcOther.rect === true && arcOther.title === false,
    JSON.stringify({ arcStepped, arcHome, arcFlat, arcOther })
  );

  /* ---- 0.25.0: arc ends when scaled or per card, undo from a slider ----- */

  // Fills the page with a fresh Classic Spell, so a check starts clean.
  const markupFresh = () => page.evaluate(async () => {
    const { editor, api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    editor.canvas.discardActiveObject();
    window.TCGForge.state.setDirty(false);
  });

  // setTextArc kept the ends of the words by moving the box half the bend,
  // measured unscaled: a text box stretched by its handles moved its words by
  // the difference (78 px at ×2), and a flipped one moved the wrong way.
  await markupFresh();
  const arcScaledEnds = await page.evaluate(() => {
    try {
      const { editor } = window.TCGForge;
      const out = [];
      for (const [scale, flipY, angle] of [[2, false, 0], [1.5, true, 0], [2, true, 30]]) {
        const t = editor.insert('text');
        t.set({ text: 'Arc words', scaleX: scale, scaleY: scale, flipY, angle });
        t.setCoords();
        const end = (o) => {
          const sag = o._arcSag || 0;
          const y = (Math.sign(o.tcgArc || 0) > 0 ? sag : 0) + (o.height - sag) / 2 - o.height / 2;
          const p = fabric.util.transformPoint(new fabric.Point(-o.width / 2, y), o.calcTransformMatrix());
          return [p.x, p.y];
        };
        const before = end(t);
        editor.setTextArc(t, 120);
        const up = end(t);
        editor.setTextArc(t, -60);
        const down = end(t);
        out.push(Math.round(Math.max(...[up, down].map((p) => Math.hypot(p[0] - before[0], p[1] - before[1])))));
        editor.canvas.remove(t);
      }
      return out;
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'arcing a scaled, flipped or turned text box keeps the ends of its words in place',
    Array.isArray(arcScaledEnds) && arcScaledEnds.every((d) => d <= 1),
    JSON.stringify(arcScaledEnds)
  );

  // The arc is layout, but on a layer the card on screen changes for itself
  // the box's move went into the card's own copy only — so every other card
  // drew the new arc at the old place and its title dropped by the whole bend.
  await markupFresh();
  const arcOtherCard = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const cards = await import('/js/core/cards.js');
      const title = () => editor.objects().find((o) => o.tcgSlot === 'title');
      const ends = (o) => Math.round(o.getCenterPoint().y + Math.sign(o.tcgArc || 0) * (o._arcSag || 0) / 2);
      const before = ends(title());
      await cards.addCard();
      await cards.switchCard(0);
      cards.setOverride(title(), true);
      editor.setTextArc(title(), 90);
      const own = ends(title());
      await cards.switchCard(1);
      const other = { ends: ends(title()), arc: title().tcgArc };
      await cards.switchCard(0);
      const back = ends(title());
      return { before, own, other, back };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'an arc set on a card that moves its title for itself keeps the other cards\' titles in place',
    arcOtherCard.before > 0 && arcOtherCard.own === arcOtherCard.before &&
      arcOtherCard.other?.ends === arcOtherCard.before && arcOtherCard.other.arc === 90 &&
      arcOtherCard.back === arcOtherCard.before,
    JSON.stringify(arcOtherCard)
  );

  // Every <input> counted as typing, so Ctrl+Z was left to the browser on a
  // slider — which has no undo — and nothing happened. A text box keeps its own.
  await markupFresh();
  await page.evaluate(() => {
    const { editor, history } = window.TCGForge;
    editor.select([editor.objects().find((o) => o.tcgSlot === 'title')]);
    window.__smokeUndos = 0;
    if (!history.__smokeCounted) {
      const undo = history.undo.bind(history);
      history.undo = (...args) => { window.__smokeUndos += 1; return undo(...args); };
      history.__smokeCounted = true;
    }
  });
  await page.focus('#pArc');
  for (let i = 0; i < 4; i += 1) await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(450);
  const sliderUndo = { bent: await page.evaluate(() => window.TCGForge.editor.objects().find((o) => o.tcgSlot === 'title').tcgArc) };
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(400);
  sliderUndo.undone = await page.evaluate(() => window.TCGForge.editor.objects().find((o) => o.tcgSlot === 'title').tcgArc ?? 0);
  sliderUndo.sliderUndos = await page.evaluate(() => window.__smokeUndos);
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.select([editor.objects().find((o) => o.tcgSlot === 'title')]);
  });
  await page.focus('#pText');
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await page.waitForTimeout(450);
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(400);
  sliderUndo.textUndos = await page.evaluate(() => window.__smokeUndos);
  await page.evaluate(() => document.activeElement?.blur?.());
  check(
    'Ctrl+Z on a focused slider undoes the card; in a text box it is still the box\'s own',
    sliderUndo.bent === 20 && sliderUndo.undone === 0 && sliderUndo.sliderUndos === 1 && sliderUndo.textUndos === 1,
    JSON.stringify(sliderUndo)
  );

  // Fabric lays path text by left/centre/right and widens a justified line's
  // spaces afterwards, so a justified arc drew exactly as a left-aligned one.
  await markupFresh();
  const arcJustified = await page.evaluate(() => {
    try {
      const { editor } = window.TCGForge;
      const rules = editor.objects().find((o) => o.tcgSlot === 'rules');
      rules.set({ text: 'One two three four five six seven eight nine ten eleven twelve thirteen fourteen', tcgAutoFit: false });
      editor.setTextArc(rules, 60);
      const lastOfFirstLine = () => {
        rules.initDimensions();
        rules.getLineWidth(0);
        const line = rules.__charBounds[0];
        return Math.round(line[rules._textLines[0].length - 1].renderLeft);
      };
      rules.set('textAlign', 'left');
      const left = lastOfFirstLine();
      rules.set('textAlign', 'justify');
      const justified = lastOfFirstLine();
      // The far end of the arc, in the same frame as renderLeft.
      const end = Math.round(rules.width / 2);
      return { left, justified, end, lines: rules._textLines.length };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'justified arced text fills the curve to its end instead of drawing left-aligned',
    arcJustified.lines >= 2 && Math.abs(arcJustified.end - arcJustified.justified) < 15 &&
      arcJustified.justified - arcJustified.left > 20,
    JSON.stringify(arcJustified)
  );

  // Removing a horizontal guide's row put focus on a vertical guide: the
  // index counts within one axis but was used on the whole list.
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.removeAllGuides();
    editor.addGuide('x', 100);
    editor.addGuide('x', 200);
    editor.addGuide('y', 300);
    editor.addGuide('y', 400);
  });
  await page.focus('[data-guide-remove="y:0"]');
  await page.keyboard.press('Enter');
  const guideRowFocus = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const out = { focus: document.activeElement?.dataset?.guideRemove || document.activeElement?.id, guides: JSON.stringify(editor.cardGuides()) };
    editor.removeAllGuides();
    document.activeElement?.blur?.();
    window.TCGForge.state.setDirty(false);
    return out;
  });
  check(
    'removing a horizontal guide from the list leaves focus on the next horizontal guide',
    guideRowFocus.focus === 'y:0' && guideRowFocus.guides === '{"x":[100,200],"y":[400]}',
    JSON.stringify(guideRowFocus)
  );

  /* ---- 0.25.0: bold and italic words in text --------------------------- */

  const markupParse = await page.evaluate(async () => {
    const { markupKinds, plainText, hasMarkup } = await import('/js/core/markup.js');
    const kinds = markupKinds([[...'a<b>b</B>'], [...'<i>c'], [...'d</i>e</b>']]).map((l) => l.join(''));
    return { kinds, plain: plainText('<b>Flying</b>, <I>haste</I> <u>x</u>'), has: [hasMarkup('a <i>b'), hasMarkup('a < b')] };
  });
  check(
    'formatting tags are read across lines, case-insensitively, and left out of the plain text',
    JSON.stringify(markupParse.kinds) === '["044414444","4442","2444404444"]' &&
      markupParse.plain === 'Flying, haste <u>x</u>' && markupParse.has[0] === true && markupParse.has[1] === false,
    JSON.stringify(markupParse)
  );

  // The tags take no room and are never painted, and the words between them
  // are set bold or italic: a layer reading "<i>…</i>" draws pixel for pixel
  // as the same words in an italic layer, and wraps at the same places.
  await markupFresh();
  const markupInk = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const rules = editor.objects().find((o) => o.tcgSlot === 'rules');
      const flavor = editor.objects().find((o) => o.tcgSlot === 'flavor');
      const words = 'Whenever this creature attacks, draw a card and then discard a card at random';
      const render = async () => {
        editor.canvas.requestRenderAll();
        const url = editor.toDataURL({ multiplier: 1 });
        const img = new Image();
        img.src = url;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(0, 0, c.width, c.height).data;
      };
      const diff = (a, b) => {
        let n = 0;
        for (let i = 0; i < a.length; i += 4) {
          if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 30) n += 1;
        }
        return n;
      };
      const out = {};
      for (const [key, tag, prop, value] of [['italic', 'i', 'fontStyle', 'italic'], ['bold', 'b', 'fontWeight', 'bold']]) {
        rules.set({ text: `<${tag}>${words}</${tag}>`, fontStyle: 'normal', fontWeight: 'normal' });
        editor.autoFitText(rules);
        const tagged = await render();
        const taggedLines = rules._textLines.map((l) => l.join('')).join('|');
        const taggedSize = rules.fontSize;
        rules.set({ text: words, [prop]: value });
        editor.autoFitText(rules);
        const styled = await render();
        const styledLines = rules._textLines.map((l) => l.join('')).join('|');
        rules.set({ [prop]: 'normal' });
        editor.autoFitText(rules);
        const plain = await render();
        out[key] = {
          same: diff(tagged, styled), plainDiffers: diff(tagged, plain),
          lines: taggedLines.replace(/<\/?[bi]>/g, '') === styledLines, size: taggedSize === rules.fontSize,
        };
      }
      // Bold in the middle of a line, with icons and the layer's letter
      // spacing: the tags still take no room.
      flavor.set({ text: 'Deal <b>two</b> damage.', charSpacing: 120 });
      flavor.initDimensions();
      const spaced = flavor.getLineWidth(0);
      flavor.set({ text: 'Deal two damage.' });
      flavor.initDimensions();
      out.spacing = { tagged: Math.round(spaced), plain: Math.round(flavor.getLineWidth(0)) };
      return out;
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'a tagged word draws exactly as the same word set italic or bold, wraps the same, and its tags take no room',
    markupInk.italic?.same === 0 && markupInk.bold?.same === 0 &&
      markupInk.italic.plainDiffers > 200 && markupInk.bold.plainDiffers > 200 &&
      markupInk.italic.lines && markupInk.bold.lines &&
      Math.abs(markupInk.spacing.tagged - markupInk.spacing.plain) < 8,
    JSON.stringify(markupInk)
  );

  // An arced layer measures and draws with the tags too.
  await markupFresh();
  const markupArc = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const title = editor.objects().find((o) => o.tcgSlot === 'title');
      editor.setTextArc(title, 60);
      const last = () => {
        title.initDimensions();
        title.getLineWidth(0);
        // The last character that shows (a closing tag has no width).
        const shown = title.__charBounds[0].slice(0, title._textLines[0].length).filter((c) => c.kernedWidth > 0);
        return Math.round(shown[shown.length - 1].renderLeft);
      };
      title.set({ text: 'Ember <i>Wyrm</i>', fontStyle: 'normal' });
      const tagged = last();
      title.set({ text: 'Ember Wyrm' });
      const plain = last();
      title.set({ text: '<i>Ember Wyrm</i>' });
      const whole = last();
      title.set({ text: 'Ember Wyrm', fontStyle: 'italic' });
      const styled = last();
      return { tagged, plain, whole, styled };
    } catch (err) {
      return { error: err.message };
    }
  });
  check(
    'arced text places tagged words by their italic widths, and the tags take no room on the curve',
    markupArc.whole === markupArc.styled && markupArc.tagged !== markupArc.plain &&
      Math.abs(markupArc.tagged - markupArc.plain) < 20,
    JSON.stringify(markupArc)
  );

  // Ctrl+I / Ctrl+B in Card Fields wrap the selected words, and again take
  // the tags away; the canvas has them at once. Copying on the canvas does
  // not stamp the bold into the pasted characters' own styles, and the strip
  // filter reads the words without their tags.
  await markupFresh();
  await page.fill('#ff_rules', 'Flying, haste');
  await page.focus('#ff_rules');
  await page.evaluate(() => document.getElementById('ff_rules').setSelectionRange(0, 6));
  await page.keyboard.press('Control+b');
  const markupKeys = { bolded: await page.inputValue('#ff_rules') };
  markupKeys.selected = await page.evaluate(() => {
    const n = document.getElementById('ff_rules');
    return n.value.slice(n.selectionStart, n.selectionEnd);
  });
  markupKeys.canvas = await page.evaluate(() => window.TCGForge.editor.objects().find((o) => o.tcgSlot === 'rules').text);
  markupKeys.batchOpen = await page.evaluate(async () => (await import('/js/ui/dialogs.js')).isModalOpen());
  await page.keyboard.press('Control+b');
  markupKeys.unbolded = await page.inputValue('#ff_rules');
  await page.evaluate(() => document.getElementById('ff_rules').setSelectionRange(8, 13));
  await page.keyboard.press('Control+i');
  markupKeys.italic = await page.inputValue('#ff_rules');
  await page.evaluate(() => document.activeElement?.blur?.());
  const markupMore = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const cards = await import('/js/core/cards.js');
      const rules = editor.objects().find((o) => o.tcgSlot === 'rules');
      rules.set('text', '<b>Flying</b>, haste');
      rules.initDimensions();
      const copied = rules.getSelectionStyles(3, 9, true);
      const project = await import('/js/core/project.js');
      const file = await project.serializeProject({ embed: false });
      const saved = file.canvas.objects.find((o) => o.tcgSlot === 'rules');
      return {
        copiedBold: copied.some((s) => s.fontWeight === 'bold'),
        drawnBold: rules.getCompleteStyleDeclaration(0, 4).fontWeight,
        savedText: saved.text,
        savedStyles: JSON.stringify(saved.styles || []),
        found: cards.matchingCards('"flying, haste"')?.length,
        label: cards.cardLabel({ values: { title: '<i>Ember</i> Wyrm' } }, 0, new Map([['title', 'text']])),
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.evaluate(() => window.TCGForge.state.setDirty(false));
  check(
    'Ctrl+B / Ctrl+I wrap and unwrap the selected words; copies, files and the filter keep tags as text',
    markupKeys.bolded === '<b>Flying</b>, haste' && markupKeys.selected === 'Flying' &&
      markupKeys.canvas === '<b>Flying</b>, haste' && markupKeys.batchOpen === false &&
      markupKeys.unbolded === 'Flying, haste' && markupKeys.italic === 'Flying, <i>haste</i>' &&
      markupMore.copiedBold === false && markupMore.drawnBold === 'bold' &&
      markupMore.savedText === '<b>Flying</b>, haste' && markupMore.savedStyles === '[]' &&
      markupMore.found === 1 && markupMore.label === 'Ember Wyrm',
    JSON.stringify({ markupKeys, markupMore })
  );
  await markupFresh();

  /* ---- 0.26.0: undo in text boxes, plain names, card pages -------------- */
  const pagesFresh = () => page.evaluate(async () => {
    const { editor, api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    editor.canvas.discardActiveObject();
    window.TCGForge.state.setDirty(false);
  });

  // Ctrl+B / I, the icon palette and a typed {name} changed the box from
  // script (setRangeText / value =), which never reaches the box's own undo
  // list and empties it; the editor leaves Ctrl+Z to the box, so nothing at
  // all could be undone there afterwards — not even the typing before.
  await pagesFresh();
  await page.fill('#ff_rules', '');
  await page.focus('#ff_rules');
  await page.keyboard.type('hello world');
  await page.evaluate(() => document.getElementById('ff_rules').setSelectionRange(6, 11));
  await page.keyboard.press('Control+b');
  const boxUndo = { bolded: await page.inputValue('#ff_rules') };
  await page.keyboard.press('Control+z');
  boxUndo.undone = await page.inputValue('#ff_rules');
  boxUndo.canvas = await page.evaluate(() => window.TCGForge.editor.objects().find((o) => o.tcgSlot === 'rules')?.text);
  await page.keyboard.press('Control+y');
  boxUndo.redone = await page.inputValue('#ff_rules');
  // The palette puts an icon at the caret of the last box used.
  await page.evaluate(() => {
    const n = document.getElementById('ff_rules');
    n.setSelectionRange(n.value.length, n.value.length);
  });
  await page.click('#iconPalette [data-icon="gem"]', { timeout: 3000 }).catch(() => {});
  boxUndo.withIcon = await page.inputValue('#ff_rules');
  await page.keyboard.press('Control+z');
  boxUndo.iconUndone = await page.inputValue('#ff_rules');
  // A typed {name} becomes its icon; undoing that gives the name back and
  // leaves it as typed rather than turning it straight back into the icon,
  // so the next Ctrl+Z can reach the typing before it.
  await page.evaluate(() => {
    const n = document.getElementById('ff_rules');
    n.setSelectionRange(n.value.length, n.value.length);
  });
  await page.keyboard.type(' {gem}');
  boxUndo.typedIcon = await page.inputValue('#ff_rules');
  await page.keyboard.press('Control+z');
  boxUndo.typedUndone = await page.inputValue('#ff_rules');
  // The card draws `{gem}` as the icon whichever way it is written.
  boxUndo.typedCanvas = await page.evaluate(() => window.TCGForge.editor.objects().find((o) => o.tcgSlot === 'rules')?.text);
  await page.keyboard.press('Control+z');
  boxUndo.typingUndone = await page.inputValue('#ff_rules');
  await page.evaluate(() => document.activeElement?.blur?.());
  const gemChar = await page.evaluate(async () => {
    const icons = await import('/js/core/icons.js');
    return icons.expandIcons('{gem}');
  });
  check('Ctrl+Z in a text box takes back Ctrl+B, a palette icon and a typed {name}',
    boxUndo.bolded === 'hello <b>world</b>' && boxUndo.undone === 'hello world' &&
      boxUndo.canvas === 'hello world' && boxUndo.redone === 'hello <b>world</b>' &&
      boxUndo.withIcon === `hello <b>world</b>${gemChar}` &&
      boxUndo.iconUndone === 'hello <b>world</b>' &&
      boxUndo.typedIcon === `hello <b>world</b> ${gemChar}` &&
      boxUndo.typedUndone === 'hello <b>world</b> {gem}' &&
      boxUndo.typedCanvas === `hello <b>world</b> ${gemChar}` &&
      boxUndo.typingUndone === 'hello <b>world</b> {gem',
    JSON.stringify({ ...boxUndo, gemChar }).replace(/[\ue000-\uf8ff]/g, (c) => `\\u${c.charCodeAt(0).toString(16)}`));
  await pagesFresh();

  // Batch file names and the Layers panel read a title's tags as letters:
  // `<b>Lightning Bolt</b>` was saved as b-lightning-bolt-b.png and listed
  // as “<b>Lightning Bolt</b>”. Export already named it lightning-bolt.
  const plainNames = await page.evaluate(async () => {
    try {
      const batch = await import('/js/core/batch.js');
      const objects = await import('/js/core/objects.js');
      return {
        file: batch.fillPattern('{title}', { title: '<b>Lightning Bolt</b>' }, 0),
        numbered: batch.fillPattern('{n:3}-{title}', { title: '<I>Fire</I>ball' }, 4),
        layer: objects.labelOf(new fabric.Textbox('<b>Flying</b> haste')),
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('batch file names and layer names leave out <b> and <i> tags',
    plainNames.file === 'lightning-bolt' && plainNames.numbered === '005-fireball' &&
      plainNames.layer === '“Flying haste”',
    JSON.stringify(plainNames));

  // Card pages: each page is the card plus its bleed, nothing else on it.
  const cardPagePlan = await page.evaluate(async () => {
    try {
      const ps = await import('/js/core/printSheet.js');
      const base = { cardWidth: 750, cardHeight: 1050, cardDpi: 300, page: 'card', dpi: 300, bleedMm: 3.175 };
      const plan = ps.planSheet({ ...base, marginMm: 20, landscape: true, backMode: 'duplex', shiftXMm: 2 });
      let folded = null;
      try { ps.planSheet({ ...base, backMode: 'gutterfold' }); } catch (err) { folded = err.message; }
      return {
        perPage: plan.perPage,
        page: [plan.pageWidth, plan.pageHeight],
        points: plan.pagePoints.map((p) => Math.round(p * 100) / 100),
        slot: plan.slots[0],
        back: plan.backSlots?.[0],
        folded,
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a card page is the card plus its bleed, one card, back in the same place',
    cardPagePlan.perPage === 1 && cardPagePlan.page?.[0] === 825 && cardPagePlan.page?.[1] === 1125 &&
      cardPagePlan.points?.[0] === 198 && cardPagePlan.points?.[1] === 270 &&
      Math.abs(cardPagePlan.slot?.left - 37.5) < 1e-6 && cardPagePlan.slot?.width === 750 &&
      JSON.stringify(cardPagePlan.back) === JSON.stringify(cardPagePlan.slot) &&
      /gutterfold/.test(cardPagePlan.folded || ''),
    JSON.stringify(cardPagePlan));

  // The order is the point: every face first and one page for a back the
  // deck shares, or each face followed by its own back. Read every page back
  // by colour, including the bleed corner, and look for a label's ink.
  const cardPagePaint = await page.evaluate(async () => {
    try {
      const ps = await import('/js/core/printSheet.js');
      const swatch = (colour) => {
        const c = document.createElement('canvas');
        c.width = 75; c.height = 105;
        const x = c.getContext('2d');
        x.fillStyle = colour; x.fillRect(0, 0, 75, 105);
        return c.toDataURL('image/png');
      };
      const name = (canvas, x, y) => {
        const d = canvas.getContext('2d').getImageData(Math.round(x), Math.round(y), 1, 1).data;
        return { '255,0,0': 'R', '0,255,0': 'G', '0,0,255': 'B', '0,255,255': 'c', '255,0,255': 'm', '255,255,0': 'y' }[`${d[0]},${d[1]},${d[2]}`] || '?';
      };
      const dark = (canvas) => {
        const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
        let n = 0;
        for (let i = 0; i < data.length; i += 4) if (data[i] + data[i + 1] + data[i + 2] < 60) n += 1;
        return n;
      };
      const read = (pages, plan) => pages.map((p) => {
        const s = plan.slots[0];
        return name(p.canvas, s.left + s.width / 2, s.top + s.height / 2) + name(p.canvas, 1, 1);
      }).join(' ');
      const base = { cardWidth: 750, cardHeight: 1050, cardDpi: 300, page: 'card', dpi: 100, bleedMm: 3 };
      const fronts = ['#ff0000', '#00ff00', '#0000ff'].map(swatch);
      const after = ps.planSheet({ ...base, backMode: 'duplex', backOrder: 'after' });
      const afterPages = await ps.buildSheets(fronts, after, {
        backs: [swatch('#00ffff')], guides: 'crop', pageLabel: 'smoke', mirror: true,
      });
      const pairs = ps.planSheet({ ...base, backMode: 'duplex', backOrder: 'pairs' });
      const pairPages = await ps.buildSheets(fronts, pairs, {
        backs: ['#00ffff', '#ff00ff', '#ffff00'].map(swatch), guides: 'lines', pageLabel: 'smoke', mirror: true,
      });
      const single = ps.planSheet(base);
      const singlePages = await ps.buildSheets(fronts, single, { guides: 'crop', pageLabel: 'smoke', mirror: true });
      return {
        after: read(afterPages, after),
        afterSides: afterPages.map((p) => p.side).join(','),
        pairs: read(pairPages, pairs),
        single: read(singlePages, single),
        sizes: [...new Set(afterPages.concat(pairPages, singlePages).map((p) => `${p.canvas.width}x${p.canvas.height}`))].join(),
        ink: afterPages.concat(pairPages, singlePages).reduce((n, p) => n + dark(p.canvas), 0),
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('card pages put every face first and a shared back once, or each face before its back, with no marks',
    cardPagePaint.after === 'RR GG BB cc' && cardPagePaint.afterSides === 'front,front,front,back' &&
      cardPagePaint.pairs === 'RR cc GG mm BB yy' && cardPagePaint.single === 'RR GG BB' &&
      cardPagePaint.sizes === '274x374' && cardPagePaint.ink === 0,
    JSON.stringify(cardPagePaint));

  // And the dialog: paper controls step aside, gutterfold is off the menu,
  // and the PDF it writes has one card-sized page per card plus the back.
  await pagesFresh();
  await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const c = document.createElement('canvas');
    c.width = 750; c.height = 1050;
    const x = c.getContext('2d');
    x.fillStyle = '#802040'; x.fillRect(0, 0, 750, 1050);
    await api.exportImage({
      filename: 'back.png', dataURL: c.toDataURL('image/png'),
      folder: 'smoke-card-pages-back', overwrite: true,
    });
  });
  await page.click('[data-action="print-sheet"]');
  await page.waitForTimeout(500);
  await page.selectOption('#printBackMode', 'gutterfold');
  await page.selectOption('#printPage', 'card', { timeout: 3000 }).catch(() => {});
  const cardPageUi = await page.evaluate(() => {
    const seen = (id) => !!document.getElementById(id)?.checkVisibility();
    return {
      backMode: document.getElementById('printBackMode').value,
      foldOff: document.querySelector('#printBackMode option[value="gutterfold"]').disabled,
      orientation: seen('printOrientation'),
      guides: seen('printGuides'),
      labels: seen('printPageLabels'),
      flip: seen('printFlipEdge'),
      order: seen('printBackOrder'),
      hint: seen('printCardPageHint'),
    };
  });
  await page.fill('#printBleed', '3');
  await page.selectOption('#printBackFolder', 'exports/smoke-card-pages-back', { timeout: 3000 }).catch(() => {});
  await page.selectOption('#printFormat', 'pdf');
  await page.fill('#printCopies', '3');
  cardPageUi.fit = await page.$eval('#printFit', (node) => node.textContent);
  for (const button of await page.$$('#modalFoot .btn')) {
    if ((await button.textContent()) === 'Make sheets') { await button.click(); break; }
  }
  for (let i = 0; i < 30; i += 1) {
    await page.waitForTimeout(500);
    cardPageUi.status = await page.$eval('#printStatus', (node) => node.textContent).catch(() => '');
    if (/→|failed/.test(cardPageUi.status)) break;
  }
  await page.screenshot({ path: 'smoke-card-pages.png' });
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  const cardPagePdf = await page.evaluate(async (status) => {
    const { api } = window.TCGForge;
    const path = (status.match(/→ (\S+\.pdf)/) || [])[1];
    try {
      if (!path) return { path };
      const res = await fetch(api.fileURL(path));
      const text = new TextDecoder('windows-1252').decode(await res.arrayBuffer());
      const boxes = [...text.matchAll(/\/MediaBox \[ 0 0 ([\d.]+) ([\d.]+) \]/g)].map((m) => `${m[1]}x${m[2]}`);
      return { path, pages: boxes.length, boxes: [...new Set(boxes)].join() };
    } catch (err) {
      return { path, error: err.message };
    } finally {
      if (path) await api.trash(path).catch(() => {});
      await api.trash('exports/smoke-card-pages-back').catch(() => {});
    }
  }, cardPageUi.status || '');
  check('the print dialog writes card pages as one PDF, faces first, sized to the card and its bleed',
    cardPageUi.backMode === 'duplex' && cardPageUi.foldOff && !cardPageUi.orientation && !cardPageUi.guides &&
      !cardPageUi.labels && !cardPageUi.flip && cardPageUi.order && cardPageUi.hint &&
      /One card per page/.test(cardPageUi.fit) && /faces first, then backs/.test(cardPageUi.status || '') &&
      /-cards\.pdf$/.test(cardPagePdf.path || '') && cardPagePdf.pages === 4 &&
      cardPagePdf.boxes === '197.01x269.01',
    JSON.stringify({ cardPageUi, cardPagePdf }));
  await pagesFresh();

  /* ---- 0.27.0: a shared back with one design, layers shown by a value ---- */
  /* A folder whose deck asks for three copies of its one design, printed as
     card pages with one back and "faces, then the backs": the one back was
     taken for a back per design and repeated per copy, so the PDF had a back
     page after every face's copy (6 pages) instead of one shared back (4). */
  await pagesFresh();
  await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const swatch = (colour) => {
      const c = document.createElement('canvas');
      c.width = 75; c.height = 105;
      const x = c.getContext('2d');
      x.fillStyle = colour; x.fillRect(0, 0, 75, 105);
      return c.toDataURL('image/png');
    };
    await api.exportImage({ filename: 'fire.png', dataURL: swatch('#c03020'), folder: 'smoke-one-design', overwrite: true });
    await api.writeJSON('exports/smoke-one-design/deck.json',
      { format: 'tcgforge.deck', cards: [{ file: 'fire.png', qty: 3 }] });
    await api.exportImage({ filename: 'back.png', dataURL: swatch('#203080'), folder: 'smoke-one-design-back', overwrite: true });
  });
  await page.click('[data-action="print-sheet"]');
  await page.waitForFunction(() => document.querySelector('#printFolder option[value="exports/smoke-one-design"]'),
    null, { timeout: 5000 }).catch(() => {});
  await page.selectOption('#printSource', 'folder');
  await page.selectOption('#printFolder', 'exports/smoke-one-design');
  await page.selectOption('#printPage', 'card');
  await page.selectOption('#printBackMode', 'duplex');
  await page.selectOption('#printBackFolder', 'exports/smoke-one-design-back', { timeout: 3000 }).catch(() => {});
  await page.selectOption('#printBackOrder', 'after');
  await page.waitForFunction(() => /asks for 3 cards/.test(document.getElementById('printDeckHint')?.textContent || ''),
    null, { timeout: 5000 }).catch(() => {});
  for (const button of await page.$$('#modalFoot .btn')) {
    if ((await button.textContent()) === 'Preview') { await button.click(); break; }
  }
  await page.waitForFunction(() => /showing page|failed/.test(document.getElementById('printStatus')?.textContent || ''),
    null, { timeout: 20000 }).catch(() => {});
  const oneDesignBack = { status: await page.$eval('#printStatus', (node) => node.textContent).catch(() => '') };
  await page.evaluate(async () => {
    const { api } = window.TCGForge;
    (await import('/js/ui/dialogs.js')).closeModal();
    await api.trash('exports/smoke-one-design').catch(() => {});
    await api.trash('exports/smoke-one-design-back').catch(() => {});
  });
  check('card pages from a one-design deck print its shared back once, not once per copy',
    /^4 pages · 3 cards from 1 design/.test(oneDesignBack.status) && /faces first, then backs/.test(oneDesignBack.status),
    JSON.stringify(oneDesignBack));

  /* A layer shown by what a field says: Classic Spell with a "rarity" field
     added, a green marker shown only while rarity is "rare", and its mirror
     shown while it is anything else. Read the rendered pixel, not the flag;
     case, spacing, tags and icons as typed all compare as the same value. */
  await pagesFresh();
  const valueRule = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const p = await import('/js/core/project.js');
    const field = editor.insert('text');
    field.set({ tcgSlot: 'rarity', left: 60, top: 980 });
    const marker = (name, rule, colour, left) => {
      const box = editor.insert('rect');
      box.set({ tcgName: name, tcgShowIf: rule, fill: colour, left, top: 420, width: 60, height: 60, strokeWidth: 0 });
      return box;
    };
    marker('Rare gem', 'rarity=Rare', '#00ff00', 200);
    marker('Not rare', '!rarity=rare', '#ff00ff', 500);
    marker('Gem rune', 'rarity={gem}', '#0000ff', 350);
    editor.touch();
    const pixel = async (x) => {
      const img = new Image();
      await new Promise((r) => { img.onload = r; img.src = editor.toDataURL({ multiplier: 1 }); });
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return Array.from(ctx.getImageData(x, 450, 1, 1).data.slice(0, 3)).join(',');
    };
    const seen = async () => [
      (await pixel(230)) === '0,255,0' ? 'R' : '-',
      (await pixel(530)) === '255,0,255' ? 'N' : '-',
      (await pixel(380)) === '0,0,255' ? 'G' : '-',
    ].join('');
    const out = {};
    for (const value of ['Rare', '  RARE ', '<b>rare</b>', 'Common', '', '{gem}', 'rare-ish']) {
      t.setFieldText('rarity', value);
      out[value || '(empty)'] = await seen();
    }
    // The UPPERCASE toggle writes "RARE" into the layer; still rare.
    field.set('tcgUppercase', true);
    t.setFieldText('rarity', 'rare');
    out.uppercase = await seen();
    field.set('tcgUppercase', false);

    // A slot whose own name has "=" in it keeps the old filled/empty rule.
    const odd = editor.insert('text');
    odd.set({ tcgSlot: 'a=b', left: 60, top: 60 });
    const oddProbe = editor.insert('rect');
    oddProbe.set({ tcgShowIf: 'a=b', left: 600, top: 60, width: 20, height: 20 });
    t.setFieldText('a=b', 'anything');
    const oddFilled = oddProbe.visible;
    t.setFieldText('a=b', '');
    const oddEmpty = oddProbe.visible;
    editor.remove(odd); editor.remove(oddProbe);

    t.setFieldText('rarity', 'Rare');
    const saved = await p.serializeProject({ embed: false });
    t.setFieldText('rarity', 'Common');
    await p.applyProject(saved);
    const rules = editor.objects().filter((o) => /^(Rare gem|Not rare|Gem rune)$/.test(o.tcgName))
      .map((o) => o.tcgShowIf).join('|');
    out.reloaded = await seen();
    return { out, oddFilled, oddEmpty, rules };
  });
  check('a layer can be shown by the value of a field, case, spacing, tags and icons aside',
    valueRule.out.Rare === 'R--' && valueRule.out['  RARE '] === 'R--' && valueRule.out['<b>rare</b>'] === 'R--' &&
      valueRule.out.Common === '-N-' && valueRule.out['(empty)'] === '-N-' && valueRule.out['{gem}'] === '-NG' &&
      valueRule.out['rare-ish'] === '-N-' && valueRule.out.uppercase === 'R--' &&
      valueRule.oddFilled === true && valueRule.oddEmpty === false &&
      valueRule.rules === 'rarity=Rare|!rarity=rare|rarity={gem}' && valueRule.out.reloaded === 'R--',
    JSON.stringify(valueRule));

  /* Every row of a batch run decides for itself: one rare, one common. */
  const valueBatch = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const b = await import('/js/core/batch.js');
    const res = await b.runBatch({
      rows: [{ title: 'Shiny', rarity: 'rare' }, { title: 'Plain', rarity: 'common' }],
      mapping: { title: 'title', rarity: 'rarity' },
      options: { multiplier: 1, pattern: '{n:3}', subfolder: 'smoke-value-rule' },
    });
    const sample = async (path) => {
      const img = new Image();
      await new Promise((r, j) => { img.onload = r; img.onerror = j; img.src = `/files/${path}?t=${Date.now()}`; })
        .catch(() => null);
      if (!img.width) return null;
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return [230, 530].map((x) => Array.from(ctx.getImageData(x, 450, 1, 1).data.slice(0, 3)).join(',')).join(' ');
    };
    const rows = [];
    for (const r of res.rendered) rows.push(await sample(r.path));
    await window.TCGForge.api.trash(`exports/${res.folder}`).catch(() => {});
    const gem = editor.objects().find((o) => o.tcgName === 'Rare gem');
    return { rows, after: gem?.visible };
  });
  check('a batch run shows a value-ruled layer only on the rows whose cell has that value',
    valueBatch.rows.length === 2 && valueBatch.rows[0]?.startsWith('0,255,0 ') && !valueBatch.rows[0]?.endsWith(' 255,0,255') &&
      valueBatch.rows[1]?.endsWith(' 255,0,255') && !valueBatch.rows[1]?.startsWith('0,255,0 ') &&
      valueBatch.after === true,
    JSON.stringify(valueBatch));

  /* The control: Properties offers "is…" and "is not…" for a text field (not
     for a picture), the value box appears, typing into it is the rule, the
     list can turn it round without losing the value, and Always puts it away. */
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.select(editor.objects().find((o) => o.tcgName === 'Rare gem'));
  });
  await page.waitForTimeout(150);
  const valueUi = await page.evaluate(() => {
    const options = Array.from(document.querySelector('#pShowIf').options).map((o) => o.value);
    return {
      chosen: document.querySelector('#pShowIf').value,
      boxValue: document.querySelector('#pShowIfValue').value,
      boxShown: document.querySelector('#pShowIfValueRow').checkVisibility(),
      offersText: options.includes('rarity=') && options.includes('!rarity='),
      offersArt: options.some((o) => /^!?art=/.test(o)),
      badge: Array.from(document.querySelectorAll('#layerList .layer-cond')).map((n) => n.textContent),
    };
  });
  await page.fill('#pShowIfValue', '');
  await page.click('#pShowIfValue');
  await page.keyboard.type('Mythic');
  valueUi.typed = await page.evaluate(() => window.TCGForge.editor.objects().find((o) => o.tcgName === 'Rare gem').tcgShowIf);
  await page.selectOption('#pShowIf', '!rarity=');
  valueUi.turned = await page.evaluate(() => ({
    rule: window.TCGForge.editor.objects().find((o) => o.tcgName === 'Rare gem').tcgShowIf,
    focus: document.activeElement?.id,
    badge: Array.from(document.querySelectorAll('#layerList .layer-cond')).map((n) => n.textContent),
  }));
  await page.selectOption('#pShowIf', '');
  valueUi.cleared = await page.evaluate(() => ({
    rule: window.TCGForge.editor.objects().find((o) => o.tcgName === 'Rare gem').tcgShowIf ?? null,
    boxShown: document.querySelector('#pShowIfValueRow').checkVisibility(),
  }));
  await page.selectOption('#pShowIf', 'rarity=');
  await page.keyboard.type('rare');
  valueUi.again = await page.evaluate(() => window.TCGForge.editor.objects().find((o) => o.tcgName === 'Rare gem').tcgShowIf);
  // The selection moves while the caret is still in the box (a canvas click
  // does that on mousedown): the box must show the other layer's value, or
  // the next keystroke writes this layer's rule onto it.
  valueUi.moved = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.select(editor.objects().find((o) => o.tcgName === 'Gem rune'));
    return { focus: document.activeElement?.id, box: document.querySelector('#pShowIfValue').value };
  });
  await page.keyboard.type('!');
  valueUi.moved.rule = await page.evaluate(() => window.TCGForge.editor.objects().find((o) => o.tcgName === 'Gem rune').tcgShowIf);
  await page.waitForTimeout(200);
  await page.screenshot({ path: 'smoke-value-rule.png' });
  check('properties sets a value rule from the list and the value box, and the layer list names it',
    valueUi.chosen === 'rarity=' && valueUi.boxValue === 'Rare' && valueUi.boxShown && valueUi.offersText &&
      !valueUi.offersArt && valueUi.badge.includes('if rarity = Rare') && valueUi.badge.includes('unless rarity = rare') &&
      valueUi.typed === 'rarity=Mythic' && valueUi.turned.rule === '!rarity=Mythic' &&
      valueUi.turned.focus === 'pShowIfValue' && valueUi.turned.badge.includes('unless rarity = Mythic') &&
      valueUi.cleared.rule === null && valueUi.cleared.boxShown === false && valueUi.again === 'rarity=rare' &&
      valueUi.moved.focus === 'pShowIfValue' && valueUi.moved.box === '{gem}' && valueUi.moved.rule === 'rarity={gem}!',
    JSON.stringify(valueUi));
  await pagesFresh();

  /* ---- 0.28.0 bug guards ------------------------------------------------ */
  /* Renaming a field's slot in Properties lost every other card's words for
     it: the other cards still held them under the old name, so the next
     visit read the renamed slot as empty and wrote the emptiness back. The
     name is typed through "rules" (another field) on its way to "rules2",
     which must not take that field's words either; a condition naming the
     slot follows it; and an undo of the rename finds the words again. */
  await pagesFresh();
  const renameCards = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const cards = await import('/js/core/cards.js');
      const t = await import('/js/core/templates.js');
      const lore = editor.insert('text');
      lore.set({ tcgSlot: 'flavour', tcgName: 'Smoke flavour' });
      const plate = editor.insert('rect');
      plate.set({ tcgShowIf: '!flavour', tcgName: 'Smoke no flavour' });
      t.setFieldText('flavour', 'First flavour');
      t.setFieldText('rules', 'First rules');
      await cards.addCard();
      t.setFieldText('flavour', 'Second flavour');
      t.setFieldText('rules', 'Second rules');
      await cards.switchCard(0);
      editor.select([lore]);
      return { ok: true };
    } catch (err) {
      return { error: err.message };
    }
  });
  await page.waitForTimeout(200);
  await page.fill('#pSlot', '').catch(() => {});
  await page.type('#pSlot', 'rules2', { delay: 15 }).catch(() => {});
  await page.$eval('#pSlot', (n) => n.blur()).catch(() => {});
  const renameRead = () => page.evaluate(async () => {
    try {
      const { editor, state } = window.TCGForge;
      const cards = await import('/js/core/cards.js');
      const lore = editor.objects().find((o) => o.tcgName === 'Smoke flavour');
      const plate = editor.objects().find((o) => o.tcgName === 'Smoke no flavour');
      await cards.switchCard(1);
      const shown = { lore: lore.text, rules: editor.findBySlot('rules')[0]?.text, condition: plate.tcgShowIf };
      await cards.switchCard(0);
      const record = state.project.cards[1].values;
      return { slot: lore.tcgSlot, shown, record: { rules: record.rules, rules2: record.rules2 } };
    } catch (err) {
      return { error: err.message };
    }
  });
  renameCards.renamed = await renameRead();
  // Rename once more, then undo it: the layer gets its old name back and
  // every card its words under it.
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.select([editor.objects().find((o) => o.tcgName === 'Smoke flavour')]);
  });
  await page.waitForTimeout(150);
  await page.fill('#pSlot', 'lore').catch(() => {});
  await page.$eval('#pSlot', (n) => n.blur()).catch(() => {});
  await page.waitForTimeout(450);
  renameCards.undone = await page.evaluate(async () => {
    const { history } = window.TCGForge;
    await history.undo();
    await history.settled();
    return true;
  }).catch((err) => err.message);
  renameCards.afterUndo = await renameRead();
  check('renaming a field\'s slot carries every card\'s words to the new name, and an undo brings the old one back',
    renameCards.ok === true && renameCards.renamed.slot === 'rules2' &&
      renameCards.renamed.shown.lore === 'Second flavour' && renameCards.renamed.shown.rules === 'Second rules' &&
      renameCards.renamed.shown.condition === '!rules2' &&
      renameCards.renamed.record.rules === 'Second rules' && renameCards.renamed.record.rules2 === 'Second flavour' &&
      renameCards.afterUndo.slot === 'rules2' && renameCards.afterUndo.shown.lore === 'Second flavour' &&
      renameCards.afterUndo.shown.condition === '!rules2',
    JSON.stringify(renameCards));

  /* A slot whose name starts with "!" was offered as four conditions, all
     of which named a slot "foil" that does not exist ("!foil" reads back as
     "foil is empty"). Such a slot is not offered at all. */
  await pagesFresh();
  const bangSlot = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const foil = editor.insert('text');
      foil.set({ tcgSlot: '!foil', tcgName: 'Smoke bang' });
      const mark = editor.insert('rect');
      mark.set({ tcgName: 'Smoke bang mark' });
      editor.select([mark]);
      await new Promise((r) => setTimeout(r, 150));
      const values = Array.from(document.querySelectorAll('#pShowIf option')).map((o) => o.value);
      return { values, offersRules: values.includes('rules') };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a slot named with a leading "!" is not offered as a condition that would mean another slot',
    bangSlot.offersRules === true && !bangSlot.values.some((v) => v.includes('foil')),
    JSON.stringify(bangSlot));

  /* ---- 0.28.0: text that does not fit ----------------------------------- */
  /* The same words fit when auto-fit may shrink them as far as it likes, and
     do not at a smallest size of 20 px: the layer stops at 20, its words run
     past the box, and overflowing() names it — through a save and reopen. */
  await pagesFresh();
  const fitFloorCore = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const p = await import('/js/core/project.js');
      const t = await import('/js/core/templates.js');
      const rules = editor.findBySlot('rules')[0];
      const long = Array.from({ length: 24 }, () => 'Deal three damage to any target, then draw a card.').join(' ');
      const read = () => ({
        size: rules.fontSize,
        over: editor.overflowing().map((o) => o.tcgName).join('|'),
      });
      t.setFieldText('rules', long);
      const free = read();
      rules.set('tcgFitMin', 20);
      editor.autoFitText(rules);
      const floored = read();
      const saved = await p.serializeProject({ embed: false });
      t.setFieldText('rules', 'Short.');
      const short = read();
      t.setFieldText('rules', long);
      await p.applyProject(saved);
      const back = editor.findBySlot('rules')[0];
      return {
        free, floored, short,
        reopened: { min: back.tcgFitMin, size: back.fontSize, over: editor.overflowing().map((o) => o.tcgName).join('|') },
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('auto-fit stops at the smallest size a layer allows, and words that still do not fit are named',
    fitFloorCore.free?.over === '' && fitFloorCore.free.size < 20 && fitFloorCore.free.size > 6 &&
      fitFloorCore.floored.size === 20 && fitFloorCore.floored.over === 'Rules text' &&
      fitFloorCore.short.size === 26 && fitFloorCore.short.over === '' &&
      fitFloorCore.reopened.min === 20 && fitFloorCore.reopened.size === 20 &&
      fitFloorCore.reopened.over === 'Rules text',
    JSON.stringify(fitFloorCore));

  /* The outline is on screen and never in an export: a pixel on the words'
     left edge is red on the canvas while they overflow, not when they fit,
     and not in the exported image. */
  const fitOutline = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const rules = editor.findBySlot('rules')[0];
      editor.canvas.discardActiveObject();
      const sample = () => {
        editor.canvas.renderAll();
        const bb = rules.getBoundingRect();
        const el = editor.canvas.lowerCanvasEl;
        const scale = el.width / el.clientWidth;
        const vt = editor.canvas.viewportTransform;
        const x = Math.round((bb.left * vt[0] + vt[4]) * scale);
        const y = Math.round(((bb.top + bb.height * 0.75) * vt[3] + vt[5]) * scale);
        const d = el.getContext('2d').getImageData(x, y, 1, 1).data;
        return { px: [d[0], d[1], d[2]].join(','), at: [Math.round(bb.left), Math.round(bb.top + bb.height * 0.75)] };
      };
      const red = (px) => { const [r, g, b] = px.split(',').map(Number); return r > 180 && g < 120 && b < 140; };
      const over = sample();
      const img = new Image();
      img.src = editor.toDataURL({ multiplier: 1, format: 'png' });
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      c.getContext('2d').drawImage(img, 0, 0);
      const e = c.getContext('2d').getImageData(over.at[0], over.at[1], 1, 1).data;
      const exported = [e[0], e[1], e[2]].join(',');
      t.setFieldText('rules', 'Short.');
      const fits = sample();
      return { over: over.px, fits: fits.px, exported, overRed: red(over.px), fitsRed: red(fits.px), exportRed: red(exported) };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('words that do not fit are outlined on the canvas, never in the export',
    fitOutline.overRed === true && fitOutline.fitsRed === false && fitOutline.exportRed === false,
    JSON.stringify(fitOutline));

  /* Properties' Smallest size box and Card Fields' notice, driven for real. */
  await pagesFresh();
  await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    t.setFieldText('rules', Array.from({ length: 24 }, () => 'Deal three damage to any target, then draw a card.').join(' '));
    editor.select([editor.findBySlot('rules')[0]]);
  });
  await page.waitForTimeout(200);
  const fitUi = { enabledWithFit: await page.$eval('#pFitMin', (n) => !n.disabled).catch(() => null) };
  fitUi.noticeBefore = await page.$eval('#cardOverflow', (n) => n.hidden).catch(() => null);
  await page.fill('#pFitMin', '20').catch(() => {});
  await page.waitForTimeout(200);
  Object.assign(fitUi, await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const rules = editor.findBySlot('rules')[0];
    editor.canvas.discardActiveObject();
    editor.canvas.requestRenderAll();
    return { min: rules.tcgFitMin, size: rules.fontSize };
  }));
  await page.waitForTimeout(150);
  fitUi.notice = await page.$eval('#cardOverflow', (n) => (n.hidden ? null : n.textContent)).catch(() => null);
  await page.click('#cardOverflowSelect', { timeout: 3000 }).catch(() => {});
  fitUi.selected = await page.evaluate(() => window.TCGForge.editor.canvas.getActiveObject()?.tcgName || null);
  fitUi.boxShows = await page.$eval('#pFitMin', (n) => n.value).catch(() => null);
  await page.$eval('#pAutoFit', (n) => { n.checked = false; n.dispatchEvent(new Event('change')); }).catch(() => {});
  fitUi.disabledWithoutFit = await page.$eval('#pFitMin', (n) => n.disabled).catch(() => null);
  fitUi.noticeAfter = await page.evaluate(() => document.getElementById('cardOverflow')?.hidden ?? null);
  check('Properties sets the smallest size, and Card Fields names the words that do not fit and selects them',
    fitUi.enabledWithFit === true && fitUi.noticeBefore === true && fitUi.min === 20 && fitUi.size === 20 &&
      fitUi.notice?.includes('Rules text') && fitUi.selected === 'Rules text' && fitUi.boxShows === '20' &&
      fitUi.disabledWithoutFit === true && fitUi.noticeAfter === true,
    JSON.stringify(fitUi));

  /* Export → Every card names the cards whose words ran out of their box, by
     their place in the strip; the run itself lists them by row. */
  await pagesFresh();
  await page.evaluate(async () => {
    const { api, editor, state } = window.TCGForge;
    const cards = await import('/js/core/cards.js');
    const t = await import('/js/core/templates.js');
    editor.findBySlot('rules')[0].set('tcgFitMin', 18);
    const long = Array.from({ length: 24 }, () => 'Deal three damage to any target, then draw a card.').join(' ');
    t.setFieldText('rules', 'Fits.');
    await cards.addCard();
    t.setFieldText('rules', long);
    await cards.addCard();
    t.setFieldText('rules', 'Fits too.');
    await cards.addCard();
    t.setFieldText('rules', long);
    await cards.switchCard(0);
    state.setDirty(false);
    window.__realExport = api.exportImage;
    window.__realWrite = api.writeJSON;
    api.exportImage = async ({ filename }) => ({ path: `exports/smoke-fit/${filename}` });
    api.writeJSON = async (path) => ({ path });
    document.getElementById('toasts').innerHTML = '';
  });
  await page.click('#canvasScroll', { position: { x: 5, y: 5 } }).catch(() => {});
  await page.keyboard.press('Control+e');
  await page.waitForSelector('#exportEveryCard', { timeout: 5000 }).catch(() => {});
  await page.$eval('#exportEveryCard', (n) => { n.checked = true; n.dispatchEvent(new Event('change')); }).catch(() => {});
  for (const button of await page.$$('#modalFoot .btn')) {
    if ((await button.textContent()) === 'Export') { await button.click({ timeout: 3000 }).catch(() => {}); break; }
  }
  const fitExport = await page.evaluate(async () => {
    const batch = await import('/js/core/batch.js');
    const cards = await import('/js/core/cards.js');
    const { api } = window.TCGForge;
    for (let i = 0; i < 100 && !batch.isRendering(); i += 1) await new Promise((r) => setTimeout(r, 20));
    while (batch.isRendering()) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 200));
    const toast = Array.from(document.querySelectorAll('#toasts .toast')).map((n) => n.textContent).join(' / ');
    const run = await cards.exportCards({ multiplier: 1 });
    api.exportImage = window.__realExport;
    api.writeJSON = window.__realWrite;
    return { toast, overflow: run.overflow };
  });
  await page.evaluate(async () => {
    if (!document.getElementById('modalRoot').hidden) (await import('/js/ui/dialogs.js')).closeModal();
  });
  check('exporting every card names the cards whose words do not fit',
    fitExport.toast.includes('text too long to fit on cards #2, #4') &&
      JSON.stringify(fitExport.overflow.map((o) => [o.index, o.layers])) === '[[1,["Rules text"]],[3,["Rules text"]]]',
    JSON.stringify(fitExport));
  await pagesFresh();

  /* ---- unsaved work kept in workspace/.recovery (0.29.0) --------------- */
  // Each tab keeps a copy of its unsaved work, removes it once saved, and a
  // later session offers a copy left behind back. Polled from Node: the copy
  // is written by a timer, after the work has been still for a moment.
  const recoveryFiles = async (target = page) => target.evaluate(async () => {
    const { api } = window.TCGForge;
    const entries = await api.listFolder('.recovery').catch(() => []);
    const out = {};
    for (const entry of entries) {
      out[entry.path] = await api.readJSON(entry.path).catch((err) => ({ error: err.message }));
    }
    return out;
  });
  const recoveryWait = async (test, target = page, ms = 9000) => {
    let files = {};
    for (let waited = 0; waited <= ms; waited += 300) {
      files = await recoveryFiles(target);
      if (test(files)) return files;
      await page.waitForTimeout(300);
    }
    return files;
  };
  const recoveryTitle = (copy) => {
    const project = copy?.project;
    return project?.cards?.[project.activeCard]?.values?.title;
  };
  const recoveryOpen = async () => {
    const other = await browser.newPage({ viewport: { width: 1600, height: 950 } });
    await other.goto(BASE, { waitUntil: 'networkidle' });
    await other.waitForFunction(() => !!window.TCGForge?.state?.project?.templateId, null, { timeout: 15000 }).catch(() => {});
    await other.waitForFunction(() => !document.getElementById('recoveryNotice')?.hidden, null, { timeout: 5000 }).catch(() => {});
    return other;
  };

  await pagesFresh();
  await recoveryWait((files) => !Object.keys(files).length, page, 4000);
  const recoveryBefore = Object.keys(await recoveryFiles());
  await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    t.setFieldText('title', 'Kept Words');
  });
  const recoveryKept = await recoveryWait((files) => Object.values(files).some((c) => recoveryTitle(c) === 'Kept Words'));
  const recoveryOwn = Object.keys(recoveryKept).find((p) => recoveryTitle(recoveryKept[p]) === 'Kept Words');
  const recoveryDot = await page.getAttribute('#dirtyDot', 'title');
  await page.evaluate(async () => {
    const p = await import('/js/core/project.js');
    await p.saveProject({ path: 'projects/smoke-recovery.json' });
  });
  const recoverySaved = await recoveryWait((files) => !(recoveryOwn in files), page, 4000);
  check('unsaved work is kept as a copy in .recovery while the project is dirty, and removed once saved',
    recoveryBefore.length === 0 && !!recoveryOwn && /^\.recovery\/[a-z0-9-]+\.json$/.test(recoveryOwn) &&
      recoveryKept[recoveryOwn]?.format === 'tcgforge.recovery' &&
      recoveryKept[recoveryOwn]?.project?.format === 'tcgforge.project' &&
      recoveryKept[recoveryOwn]?.path === null &&
      /\.recovery/.test(recoveryDot || '') &&
      !(recoveryOwn in recoverySaved),
    JSON.stringify({ recoveryBefore, recoveryOwn, title: recoveryTitle(recoveryKept[recoveryOwn]),
      from: recoveryKept[recoveryOwn]?.path, dot: recoveryDot, after: Object.keys(recoverySaved) }));

  // A run draws spreadsheet rows on the canvas and renames the project after
  // each; a copy taken then would be a row, not the user's card.
  await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    const cards = await import('/js/core/cards.js');
    t.setFieldText('title', 'First Of Two');
    await cards.addCard();
    t.setFieldText('title', 'Second Of Two');
    await cards.switchCard(0);
  });
  let recoveryRelease;
  const recoveryGate = new Promise((resolve) => { recoveryRelease = resolve; });
  await page.route('**/api/export', async (route) => {
    await recoveryGate;
    await route.continue().catch(() => {});
  });
  const recoveryDuringRun = await page.evaluate(async () => {
    try {
      const cards = await import('/js/core/cards.js');
      const batch = await import('/js/core/batch.js');
      const recovery = await import('/js/core/recovery.js');
      window.__smokeRecoveryRun = cards.exportCards({ multiplier: 1 }).catch((err) => ({ error: err.message }));
      for (let i = 0; i < 200 && !batch.isRendering(); i += 1) await new Promise((r) => setTimeout(r, 20));
      await new Promise((r) => setTimeout(r, 300));
      const rendering = batch.isRendering();
      const kept = await recovery.keepCopy();
      return { rendering, kept };
    } catch (err) {
      return { error: err.message };
    }
  });
  recoveryRelease();
  const recoveryRun = await page.evaluate(async () => {
    const run = await window.__smokeRecoveryRun;
    return { folder: run?.folder, error: run?.error };
  });
  await page.unroute('**/api/export');
  check('no copy of unsaved work is taken while a run holds the canvas',
    recoveryDuringRun.rendering === true && recoveryDuringRun.kept === null,
    JSON.stringify({ recoveryDuringRun, recoveryRun }));
  if (recoveryRun.folder) {
    await page.evaluate(async (folder) => window.TCGForge.api.trash(`exports/${folder}`).catch(() => {}), recoveryRun.folder);
  }

  // The tab "dies" with unsaved work on a saved project; the next one offers
  // it back, restores it unsaved under the file it came from, and removes
  // the copy it restored.
  await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    t.setFieldText('title', 'Never Saved Words');
  });
  const recoveryLeft = await recoveryWait((files) => Object.values(files).some((c) => recoveryTitle(c) === 'Never Saved Words'));
  const recoveryLeftPath = Object.keys(recoveryLeft).find((p) => recoveryTitle(recoveryLeft[p]) === 'Never Saved Words');
  const recoveryPage = await recoveryOpen();
  const recoveryOffered = await recoveryPage.evaluate(() => ({
    notice: document.getElementById('recoveryNotice')?.hidden === false
      ? document.getElementById('recoveryNotice').textContent : null,
    dirty: window.TCGForge.state.dirty,
  }));
  await recoveryPage.click('#recoveryNotice', { timeout: 3000 }).catch(() => {});
  await recoveryPage.waitForSelector('#recoveryList', { timeout: 3000 }).catch(() => {});
  const recoveryListed = await recoveryPage.evaluate(() => document.getElementById('recoveryList')?.textContent || '');
  await recoveryPage.click('#recoveryRestore_0', { timeout: 3000 }).catch(() => {});
  await recoveryPage.waitForFunction(() => document.getElementById('modalRoot').hidden, null, { timeout: 5000 }).catch(() => {});
  const recoveryRestored = await recoveryPage.evaluate(async () => {
    const { editor, state } = window.TCGForge;
    const cards = await import('/js/core/cards.js');
    return {
      title: editor.findBySlot('title')[0]?.text,
      count: cards.cardList().length,
      dirty: state.dirty,
      path: state.project.path,
      notice: document.getElementById('recoveryNotice').hidden,
    };
  });
  const recoveryAfter = await recoveryWait((files) => !(recoveryLeftPath in files), recoveryPage, 4000);
  check('a copy left behind is offered by the next session and restored unsaved under its own file',
    !!recoveryLeftPath && recoveryLeft[recoveryLeftPath]?.path === 'projects/smoke-recovery.json' &&
      /kept/.test(recoveryOffered.notice || '') && recoveryOffered.dirty === false &&
      recoveryListed.includes('2 cards') && recoveryListed.includes('projects/smoke-recovery.json') &&
      recoveryRestored.title === 'Never Saved Words' && recoveryRestored.count === 2 &&
      recoveryRestored.dirty === true && recoveryRestored.path === 'projects/smoke-recovery.json' &&
      recoveryRestored.notice === true && !(recoveryLeftPath in recoveryAfter),
    JSON.stringify({ recoveryLeftPath, recoveryOffered, recoveryListed, recoveryRestored,
      after: Object.keys(recoveryAfter) }));
  // The restoring tab now keeps its own copy; marking it clean removes it.
  await recoveryPage.evaluate(() => window.TCGForge.state.setDirty(false));
  await recoveryWait((files) => !Object.keys(files).length, recoveryPage, 4000);
  await recoveryPage.close();

  // Discarding a copy takes two presses and then deletes it outright.
  await page.evaluate(() => window.TCGForge.state.setDirty(false));
  await recoveryWait((files) => !Object.keys(files).length, page, 4000);
  await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const p = await import('/js/core/project.js');
    const project = await p.serializeProject();
    project.name = 'Smoke Discard';
    await api.writeJSON('.recovery/smoke-discard.json', {
      format: 'tcgforge.recovery', version: 1, savedAt: new Date().toISOString(), path: null, project,
    });
  });
  const discardPage = await recoveryOpen();
  await discardPage.click('#recoveryNotice', { timeout: 3000 }).catch(() => {});
  await discardPage.click('#recoveryDiscard_0', { timeout: 3000 }).catch(() => {});
  await discardPage.waitForTimeout(400);
  const recoveryOnce = await recoveryFiles(discardPage);
  const recoveryOnceLabel = await discardPage.textContent('#recoveryDiscard_0').catch(() => null);
  await discardPage.click('#recoveryDiscard_0', { timeout: 3000 }).catch(() => {});
  await discardPage.waitForTimeout(600);
  const recoveryTwice = await recoveryFiles(discardPage);
  const recoveryDiscardUi = await discardPage.evaluate(() => ({
    list: document.getElementById('recoveryList')?.textContent || '',
    notice: document.getElementById('recoveryNotice').hidden,
    title: window.TCGForge.editor.findBySlot('title')[0]?.text,
  }));
  await discardPage.close();
  check('discarding a kept copy asks twice, then deletes it and leaves the card alone',
    '.recovery/smoke-discard.json' in recoveryOnce && recoveryOnceLabel === 'Discard for good' &&
      !('.recovery/smoke-discard.json' in recoveryTwice) && recoveryDiscardUi.list.includes('Nothing left') &&
      recoveryDiscardUi.notice === true && recoveryDiscardUi.title !== 'Smoke Discard',
    JSON.stringify({ once: Object.keys(recoveryOnce), recoveryOnceLabel, twice: Object.keys(recoveryTwice), recoveryDiscardUi }));

  // Forgetting deletes outright, so it reaches nothing outside .recovery.
  const recoveryForget = await page.evaluate(async () => {
    const post = async (path) => {
      const res = await fetch('/api/forget', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }),
      });
      return res.status;
    };
    const { api } = window.TCGForge;
    await api.writeText('.recovery/notes.txt', 'not a copy');
    await api.writeText('.recovery/deeper/x.json', '{}');
    const out = {
      project: await post('projects/smoke-recovery.json'),
      climbed: await post('.recovery/../projects/smoke-recovery.json'),
      text: await post('.recovery/notes.txt'),
      deeper: await post('.recovery/deeper/x.json'),
      folder: await post('.recovery'),
      missing: await post('.recovery/smoke-none.json'),
    };
    out.projectKept = !!(await api.readJSON('projects/smoke-recovery.json').catch(() => null));
    await api.trash('.recovery/notes.txt').catch(() => {});
    await api.trash('.recovery/deeper').catch(() => {});
    await api.trash('projects/smoke-recovery.json').catch(() => {});
    return out;
  });
  check('the server forgets only kept copies inside .recovery',
    recoveryForget.project === 400 && recoveryForget.climbed === 400 && recoveryForget.text === 400 &&
      recoveryForget.deeper === 400 && recoveryForget.folder === 400 && recoveryForget.missing === 404 &&
      recoveryForget.projectKept === true,
    JSON.stringify(recoveryForget));
  await pagesFresh();

  /* ---- 0.30.0: restore keeps a copy, scaled text boxes, print finishes -- */
  const finishFresh = () => page.evaluate(async () => {
    const { editor, api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    editor.canvas.discardActiveObject();
    window.TCGForge.state.setDirty(false);
    if (!document.getElementById('modalRoot').hidden) (await import('/js/ui/dialogs.js')).closeModal();
  });
  const finishFiles = async (target = page) => target.evaluate(async () => {
    const { api } = window.TCGForge;
    const entries = await api.listFolder('.recovery').catch(() => []);
    const out = {};
    for (const entry of entries) {
      const copy = await api.readJSON(entry.path).catch(() => null);
      out[entry.path] = copy?.project?.name ?? null;
    }
    return out;
  });

  // Restoring removed the copy at once, while the restoring tab's own copy
  // was still seconds away (its timer waits for the work to sit still): a
  // crash in between lost the work the restore had just brought back. Read
  // the folder the moment the dialog closes, before that timer can run.
  await finishFresh();
  await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const p = await import('/js/core/project.js');
    const project = await p.serializeProject();
    project.name = 'Brought Back';
    await api.writeJSON('.recovery/smoke-restore-first.json', {
      format: 'tcgforge.recovery', version: 1, savedAt: new Date().toISOString(), path: null, project,
    });
  });
  const restoreFirstPage = await browser.newPage({ viewport: { width: 1600, height: 950 } });
  await restoreFirstPage.goto(BASE, { waitUntil: 'networkidle' });
  await restoreFirstPage.waitForFunction(() => !!window.TCGForge?.state?.project?.templateId, null, { timeout: 15000 }).catch(() => {});
  await restoreFirstPage.waitForFunction(() => !document.getElementById('recoveryNotice')?.hidden, null, { timeout: 5000 }).catch(() => {});
  await restoreFirstPage.focus('#recoveryNotice').catch(() => {});
  await restoreFirstPage.keyboard.press('Enter');
  await restoreFirstPage.waitForSelector('#recoveryRestore_0', { timeout: 3000 }).catch(() => {});
  await restoreFirstPage.click('#recoveryRestore_0', { timeout: 3000 }).catch(() => {});
  await restoreFirstPage.waitForFunction(() => document.getElementById('modalRoot').hidden, null, { timeout: 5000 }).catch(() => {});
  const restoreFirstFiles = await finishFiles(restoreFirstPage);
  const restoreFirstFocus = await restoreFirstPage.evaluate(() => ({
    tag: document.activeElement?.tagName,
    action: document.activeElement?.dataset?.action || null,
    notice: document.getElementById('recoveryNotice').hidden,
    name: window.TCGForge.state.project.name,
  }));
  check('a restored copy is only removed once the restoring tab has kept its own',
    restoreFirstFocus.name === 'Brought Back' &&
      !('.recovery/smoke-restore-first.json' in restoreFirstFiles) &&
      Object.values(restoreFirstFiles).includes('Brought Back'),
    JSON.stringify({ restoreFirstFiles, restoreFirstFocus }));
  check('restoring the last copy leaves the keyboard on Save, not on the page',
    restoreFirstFocus.notice === true && restoreFirstFocus.tag === 'BUTTON' && restoreFirstFocus.action === 'save-project',
    JSON.stringify(restoreFirstFocus));
  await restoreFirstPage.evaluate(() => window.TCGForge.state.setDirty(false));
  for (let i = 0; i < 15; i += 1) {
    if (!Object.keys(await finishFiles(restoreFirstPage)).length) break;
    await page.waitForTimeout(300);
  }
  await restoreFirstPage.close();
  await page.evaluate(async () => window.TCGForge.api.post('/api/forget', { path: '.recovery/smoke-restore-first.json' }).catch(() => {}));

  // The same through Discard: the dialog's *Not now* handed focus back to the
  // status-bar button, which the discard had already hidden.
  await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const p = await import('/js/core/project.js');
    const project = await p.serializeProject();
    project.name = 'Thrown Away';
    await api.writeJSON('.recovery/smoke-discard-focus.json', {
      format: 'tcgforge.recovery', version: 1, savedAt: new Date().toISOString(), path: null, project,
    });
  });
  const discardFocusPage = await browser.newPage({ viewport: { width: 1600, height: 950 } });
  await discardFocusPage.goto(BASE, { waitUntil: 'networkidle' });
  await discardFocusPage.waitForFunction(() => !!window.TCGForge?.state?.project?.templateId, null, { timeout: 15000 }).catch(() => {});
  await discardFocusPage.waitForFunction(() => !document.getElementById('recoveryNotice')?.hidden, null, { timeout: 5000 }).catch(() => {});
  await discardFocusPage.focus('#recoveryNotice').catch(() => {});
  await discardFocusPage.keyboard.press('Enter');
  await discardFocusPage.waitForSelector('#recoveryDiscard_0', { timeout: 3000 }).catch(() => {});
  await discardFocusPage.click('#recoveryDiscard_0', { timeout: 3000 }).catch(() => {});
  await discardFocusPage.click('#recoveryDiscard_0', { timeout: 3000 }).catch(() => {});
  await discardFocusPage.waitForTimeout(500);
  const discardFocus = await discardFocusPage.evaluate(async () => {
    const notNow = [...document.querySelectorAll('#modalFoot button')].find((b) => b.textContent === 'Not now');
    notNow?.click();
    await new Promise((r) => setTimeout(r, 100));
    return {
      closed: document.getElementById('modalRoot').hidden,
      notice: document.getElementById('recoveryNotice').hidden,
      tag: document.activeElement?.tagName,
      action: document.activeElement?.dataset?.action || null,
    };
  });
  await discardFocusPage.close();
  await page.evaluate(async () => window.TCGForge.api.post('/api/forget', { path: '.recovery/smoke-discard-focus.json' }).catch(() => {}));
  check('closing the dialog after discarding the last copy leaves the keyboard on Save',
    discardFocus.closed === true && discardFocus.notice === true && discardFocus.action === 'save-project',
    JSON.stringify(discardFocus));

  // A text box stretched by its corner keeps its scale, and Properties shows
  // the scaled size; typing a width or height set the unscaled one, so the
  // box came out twice what was typed and the box then disagreed with it.
  await finishFresh();
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const title = editor.findBySlot('title')[0];
    title.set({ scaleX: 2, scaleY: 2, tcgAutoFit: true, tcgFitHeight: 50 });
    title.setCoords();
    editor.select([title]);
  });
  await page.fill('#pW', '400');
  await page.fill('#pH', '150');
  const scaledBox = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const title = editor.findBySlot('title')[0];
    return {
      shownW: Math.round(title.getScaledWidth()),
      fitShown: Math.round(title.tcgFitHeight * title.scaleY),
      pW: document.getElementById('pW').value,
    };
  });
  check('a corner-stretched text box takes the width and height typed in Properties',
    Math.abs(scaledBox.shownW - 400) <= 1 && Math.abs(scaledBox.fitShown - 150) <= 1 && scaledBox.pW === '400',
    JSON.stringify(scaledBox));
  await page.$eval('#pH', (n) => n.blur());

  // Print finishes. Three plain blocks over Classic Spell: a foil block, a
  // plain block laid over part of it, and a spot-gloss block elsewhere. The
  // foil block is faded and shadowed on the card; the mask must not care.
  const finishSetup = () => page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const add = (props) => {
      editor.insert('rect');
      const obj = editor.canvas.getActiveObject();
      obj.set({ strokeWidth: 0, angle: 0, scaleX: 1, scaleY: 1, ...props });
      obj.setCoords();
      return obj;
    };
    add({ left: 100, top: 100, width: 200, height: 200, fill: '#00ff00', opacity: 0.2,
      shadow: { color: '#000', blur: 30, offsetX: 60, offsetY: 60 }, tcgFinish: 'foil', tcgName: 'Foil block' });
    add({ left: 200, top: 200, width: 200, height: 200, fill: '#0000ff', tcgName: 'Plain block' });
    add({ left: 450, top: 700, width: 150, height: 150, fill: '#ff0000', tcgFinish: 'gloss', tcgName: 'Gloss block' });
    // Only on cards whose flavour text is filled.
    add({ left: 500, top: 100, width: 150, height: 100, fill: '#ff00ff', tcgFinish: 'foil',
      tcgShowIf: 'flavor', tcgName: 'Flavour foil' });
    editor.canvas.discardActiveObject();
    editor.touch();
  });
  const finishRead = () => page.evaluate(async () => {
    const p = await import('/js/core/project.js');
    const load = (url) => new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = url;
    });
    const masks = await p.renderFinishMasks({ multiplier: 1 });
    const out = {};
    for (const { finish, dataURL } of masks) {
      const img = await load(dataURL);
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const at = (x, y) => {
        const d = ctx.getImageData(x, y, 1, 1).data;
        return d[0] < 40 ? 'B' : d[0] > 215 ? 'W' : '?';
      };
      // foil inside, cut by the plain block, plain only, shadow, flavour foil, gloss, a corner
      out[finish] = { size: `${img.width}x${img.height}`,
        s: [at(150, 150), at(250, 250), at(350, 350), at(330, 180), at(575, 150), at(525, 775), at(375, 1000)].join('') };
    }
    return out;
  });

  await finishFresh();
  await finishSetup();
  await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    t.setFieldText('flavor', '');
  });
  const finishPaint = await finishRead();
  const finishAfter = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const by = (name) => editor.objects().find((o) => o.tcgName === name);
    return {
      opacity: by('Foil block').opacity,
      shadow: !!by('Foil block').shadow,
      composite: by('Plain block').globalCompositeOperation,
      frame: editor.objects().find((o) => o.tcgName === 'Frame')?.visible,
      shown: editor.finishesShown(),
    };
  });
  check('a finish mask is black where the finish shows and cut by what lies over it',
    finishPaint.foil?.size === '750x1050' && finishPaint.foil?.s === 'BWWWWWW' &&
      finishPaint.gloss?.s === 'WWWWWBW' &&
      finishAfter.opacity === 0.2 && finishAfter.shadow === true && finishAfter.composite === 'source-over' &&
      finishAfter.frame === true && finishAfter.shown.join() === 'foil,gloss',
    JSON.stringify({ finishPaint, finishAfter }));

  // A layer hidden by its field leaves the mask; filled, it joins it.
  await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    t.setFieldText('flavor', 'Shown now.');
  });
  const finishShown = await finishRead();
  await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    t.setFieldText('flavor', '');
    const { editor } = window.TCGForge;
    editor.objects().filter((o) => o.tcgName === 'Gloss block' || o.tcgName === 'Foil block')
      .forEach((o) => o.set('tcgFinish', undefined));
  });
  const finishNone = await page.evaluate(async () => {
    const p = await import('/js/core/project.js');
    return (await p.renderFinishMasks({ multiplier: 1 })).map((m) => m.finish);
  });
  check('a finish layer hidden by its field is left out of the mask, and a card with none gets no mask',
    finishShown.foil?.s === 'BWWWBWW' && finishNone.length === 0,
    JSON.stringify({ finishShown, finishNone }));

  // Saved with the layout and back.
  await finishFresh();
  await finishSetup();
  const finishSaved = await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const p = await import('/js/core/project.js');
    await p.saveProject({ path: 'projects/smoke-finish.json' });
    const t = await import('/js/core/templates.js');
    await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    await p.openProjectPath('projects/smoke-finish.json');
    const { editor } = window.TCGForge;
    const out = editor.objects().filter((o) => o.tcgFinish).map((o) => `${o.tcgName}:${o.tcgFinish}`);
    await api.trash('projects/smoke-finish.json').catch(() => {});
    return out;
  });
  check('a layer\'s print finish survives a save and reopen',
    finishSaved.join() === 'Foil block:foil,Gloss block:gloss,Flavour foil:foil', JSON.stringify(finishSaved));

  // Every card: masks beside the folder of cards, not in it (the print and
  // tabletop dialogs take every picture in a folder), named after each card,
  // with bleed mirrored like the card's; a card without a shown finish has
  // no mask of that finish.
  const finishExport = await page.evaluate(async () => {
    try {
      const { api, state } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      state.project.name = 'Smoke Finish';
      t.setFieldText('title', 'Plain One');
      t.setFieldText('flavor', '');
      await cards.addCard();
      t.setFieldText('title', 'Flavoured Two');
      t.setFieldText('flavor', 'Shown on this one.');
      await cards.switchCard(0);
      const run = await cards.exportCards({ multiplier: 1, bleedMm: 3, finishMasks: true });
      const list = async (path) => (await api.listFolder(path).catch(() => [])).map((e) => e.name).sort();
      const out = {
        masks: run.masks,
        cardsFolder: await list('exports/smoke-finish'),
        masksFolder: await list('exports/smoke-finish-masks'),
      };
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error('no mask at exports/smoke-finish-masks/002-flavoured-two-foil.png'));
        i.src = `/files/exports/smoke-finish-masks/002-flavoured-two-foil.png?t=${Date.now()}`;
      });
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const at = (x, y) => (ctx.getImageData(x, y, 1, 1).data[0] < 40 ? 'B' : 'W');
      // 3 mm at 300 dpi is 35 px: card (575,150) is at (610,185).
      out.size = `${img.width}x${img.height}`;
      out.s = [at(185, 185), at(610, 185), at(5, 5)].join('');
      return out;
    } catch (err) {
      return { error: err.message };
    }
  });
  check('exporting every card writes each card\'s finish masks into a folder beside the cards',
    JSON.stringify(finishExport.masksFolder) === JSON.stringify([
      '001-plain-one-foil.png', '001-plain-one-gloss.png',
      '002-flavoured-two-foil.png', '002-flavoured-two-gloss.png']) &&
      finishExport.cardsFolder?.every((name) => !/-(foil|gloss)\.png$/.test(name)) &&
      finishExport.masks?.length === 4 && finishExport.size === '820x1120' && finishExport.s === 'BBW',
    JSON.stringify(finishExport));
  await page.evaluate(async () => {
    const { api } = window.TCGForge;
    await api.trash('exports/smoke-finish').catch(() => {});
    await api.trash('exports/smoke-finish-masks').catch(() => {});
  });

  // The panel: choosing a finish marks the layer in Layers, the export
  // dialog offers masks only while a layer has one, and the preview shows
  // the masks of the card on screen.
  await finishFresh();
  const finishNoOffer = await page.evaluate(async () => {
    (await import('/js/ui/toolbar.js')).openExportDialog();
    const hidden = document.getElementById('exportMasks')?.closest('label')?.hidden;
    (await import('/js/ui/dialogs.js')).closeModal();
    return hidden;
  });
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.select([editor.objects().find((o) => o.tcgName === 'Frame')]);
  });
  await page.selectOption('#pFinish', 'foil');
  await page.waitForTimeout(450);
  const finishUi = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const frame = editor.objects().find((o) => o.tcgName === 'Frame');
    const badges = [...document.querySelectorAll('#layerList .layer-finish')].map((n) => n.textContent);
    (await import('/js/ui/toolbar.js')).openExportDialog();
    const offered = document.getElementById('exportMasks')?.closest('label')?.hidden === false &&
      document.getElementById('exportMasks').checked;
    (await import('/js/ui/dialogs.js')).closeModal();
    return { finish: frame.tcgFinish, badges, offered };
  });
  await page.click('#pFinishPreview');
  await page.waitForSelector('#finishPreviews img', { timeout: 5000 }).catch(() => {});
  const finishPreview = await page.evaluate(() => ({
    shown: [...document.querySelectorAll('#finishPreviews img')].map((n) => n.dataset.finish),
    width: document.querySelector('#finishPreviews img')?.naturalWidth,
    selected: window.TCGForge.editor.canvas.getActiveObject()?.tcgName,
  }));
  await page.screenshot({ path: 'smoke-finish.png' });
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  await page.evaluate(() => window.TCGForge.history.undo());
  await page.waitForTimeout(450);
  const finishUndone = await page.evaluate(() =>
    window.TCGForge.editor.objects().find((o) => o.tcgName === 'Frame')?.tcgFinish ?? null);
  check('Properties sets a print finish: marked in Layers, offered on export, previewed, undone',
    finishNoOffer === true && finishUi.finish === 'foil' && finishUi.badges.join() === 'foil' &&
      finishUi.offered === true && finishPreview.shown.join() === 'foil' && finishPreview.width === 375 &&
      finishPreview.selected === 'Frame' && finishUndone === null,
    JSON.stringify({ finishNoOffer, finishUi, finishPreview, finishUndone }));
  await finishFresh();

  /* ---- 0.31.0: backs follow the deck list, card notes ------------------- */

  /* A folder's deck.json lists cards in the order the run wrote them, while
     a folder of per-card backs comes back in file name order; the backs were
     paired by position, so as soon as the two orders differed every card
     printed another card's back. And an image the list leaves out made the
     back count disagree with the designs, so the backs were not repeated
     with their copies either. Fronts: apollo blue, hermes green (not in the
     list), zeus red; backs: apollo cyan, hermes yellow, zeus magenta; the list
     asks for zeus ×2 then apollo. Each page's centre is read from what the
     dialog writes, with the write itself kept in the page. */
  const deckBacksPaint = await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const swatch = (colour) => {
      const c = document.createElement('canvas');
      c.width = 75; c.height = 105;
      const x = c.getContext('2d');
      x.fillStyle = colour; x.fillRect(0, 0, 75, 105);
      return c.toDataURL('image/png');
    };
    const put = (folder, file, colour) =>
      api.exportImage({ filename: file, dataURL: swatch(colour), folder, overwrite: true });
    await put('smoke-deck-order', 'apollo.png', '#0000ff');
    await put('smoke-deck-order', 'hermes.png', '#00ff00');
    await put('smoke-deck-order', 'zeus.png', '#ff0000');
    await api.writeJSON('exports/smoke-deck-order/deck.json', {
      format: 'tcgforge.deck', cards: [{ file: 'zeus.png', qty: 2 }, { file: 'apollo.png', qty: 1 }],
    });
    await put('smoke-deck-order-backs', 'apollo.png', '#00ffff');
    await put('smoke-deck-order-backs', 'hermes.png', '#ffff00');
    await put('smoke-deck-order-backs', 'zeus.png', '#ff00ff');
    // The same two names and no list: a folder whose own list is still being
    // looked up must not borrow the one before.
    await put('smoke-deck-plain', 'apollo.png', '#0000ff');
    await put('smoke-deck-plain', 'zeus.png', '#ff0000');
    const real = api.exportImage.bind(api);
    window.__smokeDeckPages = [];
    window.__smokeDeckReal = real;
    api.exportImage = async (args) => {
      if (args.folder !== 'print') return real(args);
      window.__smokeDeckPages.push(args.dataURL);
      return { path: `exports/print/${args.filename}` };
    };
  });
  await page.click('[data-action="print-sheet"]');
  await page.waitForFunction(() => document.querySelector('#printFolder option[value="exports/smoke-deck-order"]'),
    null, { timeout: 5000 }).catch(() => {});
  await page.selectOption('#printSource', 'folder', { timeout: 3000 }).catch(() => {});
  await page.selectOption('#printFolder', 'exports/smoke-deck-order', { timeout: 3000 }).catch(() => {});
  await page.selectOption('#printPage', 'card', { timeout: 3000 }).catch(() => {});
  await page.selectOption('#printBackMode', 'duplex', { timeout: 3000 }).catch(() => {});
  await page.selectOption('#printBackFolder', 'exports/smoke-deck-order-backs', { timeout: 3000 }).catch(() => {});
  await page.selectOption('#printBackOrder', 'pairs', { timeout: 3000 }).catch(() => {});
  await page.selectOption('#printFormat', 'png', { timeout: 3000 }).catch(() => {});
  await page.waitForFunction(() => /asks for 3 cards/.test(document.getElementById('printDeckHint')?.textContent || ''),
    null, { timeout: 5000 }).catch(() => {});
  for (const button of await page.$$('#modalFoot .btn')) {
    if ((await button.textContent()) === 'Make sheets') { await button.click(); break; }
  }
  await page.waitForFunction(() => /→|failed/.test(document.getElementById('printStatus')?.textContent || ''),
    null, { timeout: 20000 }).catch(() => {});
  const deckBacks = await page.evaluate(async () => {
    const letter = ([r, g, b]) => ({ '100': 'R', '001': 'B', '010': 'G', '101': 'M', '011': 'C', '110': 'Y' })[
      [r, g, b].map((v) => (v > 128 ? 1 : 0)).join('')] || '?';
    const colours = [];
    for (const url of window.__smokeDeckPages || []) {
      const img = new Image();
      img.src = url;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const x = c.getContext('2d');
      x.drawImage(img, 0, 0);
      colours.push(letter(x.getImageData(img.width >> 1, img.height >> 1, 1, 1).data));
    }
    return { pages: colours.join(''), status: document.getElementById('printStatus')?.textContent || '' };
  });
  check('card pages from a deck list keep each card\'s own back, in the list\'s order and with its copies',
    deckBacks.pages === 'RMRMBC', JSON.stringify(deckBacks));

  /* Picking another folder looks its list up again; a Preview pressed before
     that answer came back used the previous folder's list — its counts,
     printed from the new folder's images. The lookup is slowed, not held: the
     fixed dialog asks for the list itself and must be able to get it. */
  await page.route((url) => url.pathname === '/api/read' && url.search.includes('smoke-deck-plain'), async (route) => {
    await new Promise((done) => setTimeout(done, 1500));
    await route.continue().catch(() => {});
  });
  await page.selectOption('#printBackMode', 'off', { timeout: 3000 }).catch(() => {});
  await page.selectOption('#printFolder', 'exports/smoke-deck-plain', { timeout: 3000 }).catch(() => {});
  for (const button of await page.$$('#modalFoot .btn')) {
    if ((await button.textContent()) === 'Preview') { await button.click(); break; }
  }
  await page.waitForFunction(() => /showing page|failed/.test(document.getElementById('printStatus')?.textContent || ''),
    null, { timeout: 20000 }).catch(() => {});
  const deckLookup = { status: await page.$eval('#printStatus', (node) => node.textContent).catch(() => '') };
  await page.waitForTimeout(1700);
  await page.unroute((url) => url.pathname === '/api/read' && url.search.includes('smoke-deck-plain')).catch(() => {});
  await page.evaluate(async () => {
    const { api } = window.TCGForge;
    if (window.__smokeDeckReal) api.exportImage = window.__smokeDeckReal;
    delete window.__smokeDeckReal;
    delete window.__smokeDeckPages;
    (await import('/js/ui/dialogs.js')).closeModal();
    for (const folder of ['smoke-deck-order', 'smoke-deck-order-backs', 'smoke-deck-plain']) {
      await api.trash(`exports/${folder}`).catch(() => {});
    }
  });
  check('a folder picked while its deck list is still loading does not print the previous folder\'s counts',
    /^2 pages · 2 cards · showing page 1/.test(deckLookup.status), JSON.stringify(deckLookup));

  /* Notes live on the card record: set, kept through a switch, written to
     the project file only where there are some, back on open, copied by
     Duplicate, and blank (spaces only) is none. */
  await pagesFresh();
  const notesCore = await page.evaluate(async () => {
    try {
      const cards = await import('/js/core/cards.js');
      const p = await import('/js/core/project.js');
      await cards.addCard();
      await cards.addCard();
      cards.setCardNotes(1, 'Too strong at 2 — try 3.\nNeeds new art.');
      cards.setCardNotes(2, '   ');
      const dirty = window.TCGForge.state.dirty;
      await cards.switchCard(1);
      await cards.switchCard(0);
      const data = await p.serializeProject({ embed: false });
      const saved = data.cards.map((card) => ('notes' in card ? card.notes : '-'));
      cards.setCardNotes(1, '');
      await p.openProjectData(data);
      const opened = cards.cardList().map(cards.notesOf);
      await cards.switchCard(1);
      await cards.addCard({ copy: true });
      const copied = cards.notesOf(cards.cardList()[2]);
      return { dirty, saved, opened, copied };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('card notes are kept on the card, saved only where written, opened again and copied by Duplicate',
    notesCore.dirty === true && notesCore.saved?.join('|') === '-|Too strong at 2 — try 3.\nNeeds new art.|-' &&
      notesCore.opened?.join('|') === '|Too strong at 2 — try 3.\nNeeds new art.|' &&
      notesCore.copied === 'Too strong at 2 — try 3.\nNeeds new art.',
    JSON.stringify(notesCore));

  /* The real box: what is typed goes onto the card on screen as it is
     typed; when the card changes under a focused box (a switch from
     elsewhere), the box shows the new card's notes and the next keystroke
     goes there — never the old card's words onto the new card. */
  await pagesFresh();
  await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    await cards.addCard();
    await cards.switchCard(0);
    cards.setCardNotes(0, 'First card');
    window.TCGForge.state.setDirty(false);
  });
  await page.evaluate(async () => (await import('/js/core/cards.js')).switchCard(1));
  await page.click('#cardNotes');
  await page.keyboard.type('Swap the cost');
  const notesTyped = await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    return { notes: cards.cardList().map(cards.notesOf), dirty: window.TCGForge.state.dirty };
  });
  await page.evaluate(async () => (await import('/js/core/cards.js')).switchCard(0));
  const notesSwitched = await page.evaluate(() => ({
    shown: document.getElementById('cardNotes').value,
    focused: document.activeElement?.id,
  }));
  await page.keyboard.type('!');
  const notesAfter = await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    return cards.cardList().map(cards.notesOf);
  });
  await page.evaluate(() => document.activeElement?.blur?.());
  check('the Notes box writes to the card on screen and follows a switch while it has focus',
    notesTyped.notes.join('|') === 'First card|Swap the cost' && notesTyped.dirty === true &&
      notesSwitched.shown === 'First card' && notesSwitched.focused === 'cardNotes' &&
      notesAfter.join('|') === 'First card!|Swap the cost',
    JSON.stringify({ notesTyped, notesSwitched, notesAfter }));

  /* The strip and its filter: a marker and a spoken "has notes" on the tile,
     the notes in its tooltip, has:notes, notes:words, and plain words that
     find a card by its notes as well as its fields. */
  const notesStrip = await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    const tiles = () => [...document.querySelectorAll('#cardTiles .card-tile')];
    const marked = tiles().map((n) => (n.querySelector('.tile-notes') ? 'n' : '-')).join('');
    const spoken = tiles()[1]?.getAttribute('aria-label') || '';
    const tip = tiles()[1]?.title || '';
    cards.setCardNotes(0, '');
    const terms = cards.parseFilter('has:notes notes:"the cost" swap', new Set(['title']));
    return {
      marked, spoken, tip, terms,
      has: cards.matchingCards('has:notes'),
      inNotes: cards.matchingCards('notes:cost'),
      plain: cards.matchingCards('swap'),
      fieldNamedNotes: cards.parseFilter('notes:swap', new Set(['notes'])),
    };
  });
  await page.fill('#cardFilter', 'has:notes');
  const notesFiltered = await page.$eval('#cardFilterCount', (node) => node.textContent);
  await page.evaluate(async () => (await import('/js/ui/cardStrip.js')).clearFilter());
  await page.evaluate(() => document.activeElement?.blur?.());
  check('the strip marks cards with notes and the filter finds them by has:notes, notes:words and plain words',
    notesStrip.marked === 'nn' && /, has notes/.test(notesStrip.spoken) && /\nNotes: Swap the cost$/.test(notesStrip.tip) &&
      JSON.stringify(notesStrip.terms) === JSON.stringify([
        { has: 'notes' }, { notes: true, text: 'the cost' }, { slot: null, text: 'swap' }]) &&
      notesStrip.has?.join() === '1' && notesStrip.inNotes?.join() === '1' && notesStrip.plain?.join() === '1' &&
      JSON.stringify(notesStrip.fieldNamedNotes) === JSON.stringify([{ slot: 'notes', text: 'swap' }]) &&
      notesFiltered === '1 of 2 match',
    JSON.stringify({ notesStrip, notesFiltered }));

  /* Save as CSV writes the notes in a `_notes` column and the sheet brings
     them back by `_id`: a cell changes them, a blank cell clears them, and a
     sheet without the column leaves them alone. The batch dialog never
     offers the column as a slot. */
  const notesSheet = await page.evaluate(async () => {
    try {
      const cards = await import('/js/core/cards.js');
      const batch = await import('/js/core/batch.js');
      cards.setCardNotes(0, 'Keep, "quoted", and\nsplit');
      const table = await cards.cardsTable();
      const parsed = batch.parseTable(table.csv);
      const [one, two] = parsed.rows;
      const back = parsed.columns.includes('_notes') ? parsed.rows.map((row) => row._notes) : null;
      await cards.addRows([{ ...one, _notes: 'Changed in the sheet' }, { ...two, _notes: '' }], {}, batch.resolveAsset);
      const updated = cards.cardList().map(cards.notesOf);
      const { _notes: dropped, ...withoutNotes } = one;
      await cards.addRows([withoutNotes, { title: 'New', _notes: 'From a new row' }], {}, batch.resolveAsset);
      const kept = cards.cardList().map(cards.notesOf);
      return { back, updated, kept, last: parsed.columns[parsed.columns.length - 1] };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('Save as CSV carries notes in a _notes column and a sheet brings them back by _id',
    notesSheet.back?.join('|') === 'Keep, "quoted", and\nsplit|Swap the cost' && notesSheet.last === '_notes' &&
      notesSheet.updated?.join('|') === 'Changed in the sheet|' &&
      notesSheet.kept?.join('|') === 'Changed in the sheet||From a new row',
    JSON.stringify(notesSheet));

  await page.evaluate(async () => (await import('/js/core/cards.js')).switchCard(1));
  await page.click('#cardNotes');
  await page.screenshot({ path: 'smoke-notes.png' });
  await page.evaluate(() => document.activeElement?.blur?.());
  await pagesFresh();

  /* ---- 0.32.0: template loads, stale deck lists, set list page --------- */

  /* Loading a template asked about unsaved changes before fetching the file
     and never again, so words typed while it downloaded were wiped without a
     word. The file is slowed, not held: the fix waits for it. */
  const tplSlowRoute = '**/api/read?path=templates%2Fneon-unit.json';
  await pagesFresh();
  await page.route(tplSlowRoute, async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    route.continue().catch(() => {});
  });
  await page.$eval('#templateList [data-path="templates/neon-unit.json"]', (n) => n.click()).catch(() => {});
  await page.waitForTimeout(300);
  await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    t.setFieldText('title', 'Typed while it loaded');
  });
  let tplAsked = false;
  for (let i = 0; i < 40 && !tplAsked; i += 1) {
    await page.waitForTimeout(100);
    tplAsked = await page.evaluate(() => !document.getElementById('modalRoot').hidden);
  }
  for (const button of await page.$$('#modalFoot .btn')) {
    if ((await button.textContent()) === 'Cancel') { await button.click({ timeout: 3000 }).catch(() => {}); break; }
  }
  await page.waitForTimeout(300);
  const tplTyped = await page.evaluate(() => ({
    template: window.TCGForge.state.project.templateId,
    kept: window.TCGForge.editor.objects().some((o) => o.tcgSlot === 'title' && o.text === 'Typed while it loaded'),
  }));
  await page.unroute(tplSlowRoute);
  check('a template still downloading asks before replacing words typed meanwhile',
    tplAsked && tplTyped.template === 'classic-spell' && tplTyped.kept, JSON.stringify({ tplAsked, ...tplTyped }));

  /* Two template clicks in a row: the slower file used to land last and win
     over the one clicked last. */
  await pagesFresh();
  const tplFirstRoute = '**/api/read?path=templates%2Fblank-starter.json';
  await page.route(tplFirstRoute, async (route) => {
    await new Promise((r) => setTimeout(r, 1500));
    route.continue().catch(() => {});
  });
  await page.$eval('#templateList [data-path="templates/blank-starter.json"]', (n) => n.click()).catch(() => {});
  await page.waitForTimeout(150);
  await page.$eval('#templateList [data-path="templates/minimal-modern.json"]', (n) => n.click()).catch(() => {});
  await page.waitForTimeout(2600);
  const tplLast = await page.evaluate(() => ({
    template: window.TCGForge.state.project.templateId,
    asked: !document.getElementById('modalRoot').hidden,
  }));
  await page.evaluate(async () => {
    if (!document.getElementById('modalRoot').hidden) (await import('/js/ui/dialogs.js')).closeModal();
  });
  await page.unroute(tplFirstRoute);
  check('of two template clicks, the one clicked last is the one loaded',
    tplLast.template === 'minimal-modern' && !tplLast.asked, JSON.stringify(tplLast));
  await pagesFresh();

  /* A run without a quantity column wrote no deck list, and left the one from
     an earlier run into the same folder — which then chose what the print
     dialog printed: the old cards, in the old counts. */
  const staleDeck = await page.evaluate(async () => {
    try {
      const { api } = window.TCGForge;
      const b = await import('/js/core/batch.js');
      const opts = { subfolder: 'smoke-stale-deck', pattern: '{title}', multiplier: 0.2 };
      const first = await b.runBatch({
        rows: [{ title: 'Alpha', qty: '4' }, { title: 'Beta', qty: '3' }],
        mapping: { title: 'title' }, options: { ...opts, qtyColumn: 'qty' },
      });
      const second = await b.runBatch({
        rows: [{ title: 'Gamma' }, { title: 'Delta' }], mapping: { title: 'title' }, options: opts,
      });
      const names = (await api.listFolder('exports/smoke-stale-deck')).map((e) => e.name).sort();
      await api.trash('exports/smoke-stale-deck').catch(() => {});
      return { first: first.deckPath, second: second.deckPath, names: names.join(' ') };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a run without quantities leaves no deck list from an earlier run behind',
    staleDeck.first === 'exports/smoke-stale-deck/deck.json' && staleDeck.second === null &&
      staleDeck.names === 'alpha.png beta.png delta.png gamma.png', JSON.stringify(staleDeck));

  /* The set list page: markup kept balanced and everything else as text. */
  const setListCore = await page.evaluate(async () => {
    try {
      const s = await import('/js/core/setList.js');
      const html = s.setListHTML({
        title: 'A & <B>',
        cards: [
          { number: 1, file: 'a b.png', heading: '<b>Bolt', qty: 1, fields: [{ label: 'Rules', text: 'x </i><i>y\nz <script>' }] },
          { number: 2, file: 'c.png', heading: 'Wall', qty: 3, fields: [] },
        ],
      });
      const doc = new DOMParser().parseFromString(html, 'text/html');
      return {
        title: doc.title,
        bold: s.markupHTML('a <B>b'),
        rules: doc.querySelector('dd')?.innerHTML,
        src: doc.querySelector('img')?.getAttribute('src'),
        alt: doc.querySelector('img')?.getAttribute('alt'),
        secondBold: !!doc.querySelectorAll('article')[1]?.querySelector('b'),
        scripts: doc.querySelectorAll('script').length,
        summary: doc.querySelector('header p')?.textContent,
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('the set list page keeps bold and italic balanced and writes every other < as text',
    setListCore.title === 'A & <B>' && setListCore.bold === 'a <b>b</b>' &&
      setListCore.rules === 'x <i>y<br>z &lt;script&gt;</i>' && setListCore.src === 'a%20b.png' &&
      setListCore.alt === 'Bolt' && !setListCore.secondBold && setListCore.scripts === 0 &&
      setListCore.summary === '2 cards · 4 in the deck', JSON.stringify(setListCore));

  /* Every card exported with the page: one entry per card in strip order,
     its picture the image just written, its words as text, copies counted,
     notes left out — and the print dialog's folder source still sees only
     the cards. Without the option nothing is written. */
  const setListExport = await page.evaluate(async () => {
    try {
      const { api, state } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const cards = await import('/js/core/cards.js');
      const print = await import('/js/ui/printPanel.js');
      state.project.name = 'Smoke Set List';
      t.setFieldText('title', 'Ember <i>Wyrm</i>');
      t.setFieldText('rules', 'Flying {gem}');
      cards.setCardNotes(0, 'SECRET NOTE');
      await cards.addCard();
      t.setFieldText('title', 'Stone Wall');
      t.setFieldText('rules', 'Defender');
      cards.setCardQty(1, 3);
      await cards.switchCard(0);
      const plain = await cards.exportCards({ multiplier: 0.25 });
      const before = (await api.listFolder('exports/smoke-set-list')).map((e) => e.name);
      const run = await cards.exportCards({ multiplier: 0.25, setList: true });
      const url = api.fileURL(run.setListPath);
      const html = await (await fetch(url)).text();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const images = [];
      for (const img of doc.querySelectorAll('article img')) {
        const probe = new Image();
        probe.src = new URL(img.getAttribute('src'), new URL(url, location.href)).href;
        await probe.decode().catch(() => {});
        images.push(probe.naturalWidth);
      }
      const printed = await print.listExportImages('exports/smoke-set-list');
      return {
        plain: plain.setListPath, before: before.includes('index.html'), path: run.setListPath,
        headings: [...doc.querySelectorAll('h2')].map((h) => h.textContent.replace(/\s+/g, ' ').trim()),
        italic: doc.querySelector('h2 i')?.textContent,
        rules: [...doc.querySelectorAll('dd')].map((d) => d.textContent),
        images, printed: printed.length, notes: html.includes('SECRET NOTE'),
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('exporting every card with a set list writes a page of the cards beside their images',
    setListExport.plain === null && setListExport.before === false &&
      setListExport.path === 'exports/smoke-set-list/index.html' &&
      setListExport.headings?.join('|') === '#1 Ember Wyrm|#2 Stone Wall ×3' && setListExport.italic === 'Wyrm' &&
      setListExport.rules?.includes('Flying {gem}') && setListExport.rules?.includes('Defender') &&
      setListExport.images?.length === 2 && setListExport.images.every((w) => w > 0) &&
      setListExport.printed === 2 && setListExport.notes === false,
    JSON.stringify(setListExport));

  /* The export dialog: offered beside Every card, usable only with it. */
  await page.evaluate(async () => {
    await window.TCGForge.api.trash('exports/smoke-set-list').catch(() => {});
    document.getElementById('toasts').innerHTML = '';
    window.TCGForge.state.setDirty(false);
  });
  await page.click('#canvasScroll', { position: { x: 5, y: 5 } }).catch(() => {});
  await page.keyboard.press('Control+e');
  await page.waitForSelector('#exportSetList', { timeout: 5000 }).catch(() => {});
  const setListOffer = await page.evaluate(() => {
    const box = document.getElementById('exportSetList');
    return { shown: !!box?.checkVisibility?.(), disabledAlone: box?.disabled };
  });
  await page.$eval('#exportEveryCard', (n) => { n.checked = true; n.dispatchEvent(new Event('change')); }).catch(() => {});
  const setListEnabled = await page.$eval('#exportSetList', (n) => !n.disabled).catch(() => false);
  await page.check('#exportSetList', { timeout: 3000 }).catch(() => {});
  await page.screenshot({ path: 'smoke-set-list-dialog.png' });
  for (const button of await page.$$('#modalFoot .btn')) {
    if ((await button.textContent()) === 'Export') { await button.click({ timeout: 3000 }).catch(() => {}); break; }
  }
  const setListUi = await page.evaluate(async () => {
    const batch = await import('/js/core/batch.js');
    const { api } = window.TCGForge;
    for (let i = 0; i < 100 && !batch.isRendering(); i += 1) await new Promise((r) => setTimeout(r, 20));
    while (batch.isRendering()) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 300));
    const toast = Array.from(document.querySelectorAll('#toasts .toast')).map((n) => n.textContent).join(' / ');
    const names = (await api.listFolder('exports/smoke-set-list').catch(() => [])).map((e) => e.name);
    return { toast, page: names.includes('index.html') };
  });
  await page.evaluate(async () => {
    if (!document.getElementById('modalRoot').hidden) (await import('/js/ui/dialogs.js')).closeModal();
  });
  check('the export dialog offers the set list with Every card and writes it',
    setListOffer.shown && setListOffer.disabledAlone === true && setListEnabled &&
      setListUi.page && setListUi.toast.includes('set list page exports/smoke-set-list/index.html'),
    JSON.stringify({ ...setListOffer, setListEnabled, ...setListUi }));
  const setListShot = await browser.newPage({ viewport: { width: 1000, height: 760 } });
  await setListShot.goto(`${BASE}/files/exports/smoke-set-list/index.html`).catch(() => {});
  await setListShot.waitForTimeout(500);
  await setListShot.screenshot({ path: 'smoke-set-list.png' }).catch(() => {});
  await setListShot.close();
  await page.evaluate(async () => {
    await window.TCGForge.api.trash('exports/smoke-set-list').catch(() => {});
  });
  await pagesFresh();

  /* ---- 0.33.0: slot art keeps its effects, panel fixes, cards from pictures */

  const lookPicture = (name, colour) => page.evaluate(async ([file, fill]) => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="${fill}"/></svg>`;
    const res = await window.TCGForge.api.uploadAsset({
      category: 'art', group: 'smoke-pictures', filename: file, dataURL: `data:image/svg+xml;base64,${btoa(svg)}`,
    });
    return res.path;
  }, [name, colour]);
  const lookPaths = [];
  for (const [name, colour] of [['001-ember-wyrm.svg', '#cc2020'], ['002-storm_caller.svg', '#2040cc'], ['003-Keeper of Glass.svg', '#20aa60']]) {
    lookPaths.push(await lookPicture(name, colour));
  }

  /* The layout's effects on an art slot lived on the picture, and a card
     switch, a batch row and Export -> Every card all replace the picture. */
  await pagesFresh();
  const lookSeen = await page.evaluate(async (paths) => {
    const out = {};
    try {
      const { editor, api } = window.TCGForge;
      const cards = await import('/js/core/cards.js');
      const t = await import('/js/core/templates.js');
      const fx = await import('/js/core/effects.js');
      const place = (path) => cards.placeArt(() => t.setFieldImage('art', api.fileURL(path), { assetPath: path }));
      const read = () => {
        const o = editor.findBySlot('art')[0];
        return [o.type, o.opacity, fx.filterValues(o).invert, !!o.shadow, o.globalCompositeOperation,
          o.tcgFinish || '', o.tcgShowIf || '', o.stroke || ''].join(' ');
      };
      await place(paths[0]);
      const art = editor.findBySlot('art')[0];
      fx.applyFilters(art, { ...fx.filterValues(art), invert: true });
      fx.setShadow(art, { color: 'rgba(0,0,0,0.5)', blur: 6, x: 0, y: 2 });
      art.set({ opacity: 0.4, globalCompositeOperation: 'multiply', tcgFinish: 'foil', tcgShowIf: 'title',
        stroke: '#ffffff', strokeWidth: 4 });
      editor.touch();
      out.styled = read();
      await cards.addCard();
      t.setFieldText('title', 'Second');
      out.blank = read();
      await place(paths[1]);
      out.second = read();
      await cards.switchCard(0);
      out.back = read();
      const pixel = async (url) => {
        const img = new Image();
        img.src = url;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        const g = c.getContext('2d');
        g.drawImage(img, 0, 0);
        return [...g.getImageData(img.width / 2, Math.round(img.height * 0.3), 1, 1).data].join(',');
      };
      // Set again, so this is asked even of art that lost it on the way here.
      editor.findBySlot('art')[0].set({ opacity: 0.4 });
      out.single = await pixel(editor.toDataURL({ multiplier: 1 }));
      out.every = await pixel((await cards.renderCards({ multiplier: 1 }))[0]);
      // A condition taken off the art stays off when the slot is emptied.
      editor.findBySlot('art')[0].set({ tcgShowIf: undefined, tcgFinish: undefined });
      await t.clearFieldImage('art');
      const box = editor.findBySlot('art')[0];
      out.cleared = [box.type, box.tcgShowIf || '', box.tcgFinish || '', box.opacity].join(' ');
    } catch (err) { out.error = err.message; }
    return out;
  }, lookPaths);
  const lookWant = 'image 0.4 true true multiply foil title #ffffff';
  check('effects, condition and finish on slot art stay with the layout through card switches',
    lookSeen.styled === lookWant && lookSeen.blank?.startsWith('rect 1 false false source-over foil title') &&
      lookSeen.second === lookWant && lookSeen.back === lookWant && lookSeen.cleared === 'rect   1',
    JSON.stringify(lookSeen));
  check('every card is drawn with the effects its art shows on screen',
    !!lookSeen.single && lookSeen.single === lookSeen.every && lookSeen.single !== '204,32,32,255', `${lookSeen.single} / ${lookSeen.every}`);

  /* The box that stands in for a picture gone from the workspace keeps them
     for the next picture too. */
  await pagesFresh();
  const lookMissing = await page.evaluate(async (paths) => {
    try {
      const { editor, api } = window.TCGForge;
      const t = await import('/js/core/templates.js');
      const p = await import('/js/core/project.js');
      await t.setFieldImage('art', api.fileURL(paths[0]), { assetPath: paths[0] });
      editor.findBySlot('art')[0].set({ opacity: 0.4, tcgFinish: 'gloss' });
      editor.touch();
      const gone = 'assets/art/smoke-pictures/never-there.svg';
      const data = JSON.parse(JSON.stringify(await p.serializeProject()).split(paths[0]).join(gone));
      await p.openProjectData(data);
      const stood = editor.findBySlot('art')[0].type;
      await t.setFieldImage('art', api.fileURL(paths[1]), { assetPath: paths[1] });
      const o = editor.findBySlot('art')[0];
      return { stood, type: o.type, opacity: o.opacity, finish: o.tcgFinish };
    } catch (err) { return { error: err.message }; }
  }, lookPaths);
  check('slot art effects survive opening a project whose picture is missing',
    lookMissing.stood === 'rect' && lookMissing.opacity === 0.4 && lookMissing.finish === 'gloss', JSON.stringify(lookMissing));

  /* Card clip on and off left placed art with no clip at all. */
  await pagesFresh();
  await page.evaluate(async (paths) => {
    const { editor, api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await t.setFieldImage('art', api.fileURL(paths[0]), { assetPath: paths[0] });
    editor.select(editor.findBySlot('art')[0]);
  }, lookPaths);
  const lookClip = () => page.evaluate(() => {
    const { clipPath: c, tcgArtBox: w } = window.TCGForge.editor.findBySlot('art')[0];
    return { width: c ? Math.round(c.width) : 0, window: Math.round(w.width) };
  });
  const lookSetClip = (on_) => page.$eval('#pClip', (n, v) => { n.checked = v; n.dispatchEvent(new Event('change')); }, on_);
  await lookSetClip(true);
  const lookClipOn = await lookClip();
  await lookSetClip(false);
  const lookClipOff = await lookClip();
  check('placed art gets its window back when Clip to card is unticked',
    lookClipOn.width === 750 && lookClipOff.width === lookClipOff.window, JSON.stringify({ lookClipOn, lookClipOff }));

  /* Numbering, conditions and finishes are only read on top-level layers. */
  await pagesFresh();
  const lookGroups = {};
  for (const prop of ['tcgNumbering', 'tcgShowIf', 'tcgFinish']) {
    await page.evaluate((key) => {
      const { editor } = window.TCGForge;
      const a = editor.insert('text');
      const b = editor.insert('rect');
      a.set(key, { tcgNumbering: '{n}/{total}', tcgShowIf: 'cost', tcgFinish: 'foil' }[key]);
      editor.select([a, b]);
      document.activeElement?.blur?.();
    }, prop);
    await page.keyboard.press('Control+g');
    lookGroups[prop] = await page.evaluate(() => window.TCGForge.editor.objects().some((o) => o.type === 'group'));
    await pagesFresh();
  }
  check('numbered, conditional and foil layers are not frozen inside a group',
    Object.values(lookGroups).every((made) => made === false), JSON.stringify(lookGroups));

  /* A width or line height changed in the panel left auto-fit text unfitted:
     out of its box, and reported as too long at the smallest size. */
  await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    const { editor } = window.TCGForge;
    t.setFieldText('rules', 'When this card enters the battlefield, it deals two damage to any target. '.repeat(3));
    editor.select(editor.findBySlot('rules')[0]);
  });
  const lookFit = () => page.evaluate(async () => {
    const { textHeightOf } = await import('/js/core/arc.js');
    const { editor } = window.TCGForge;
    const o = editor.findBySlot('rules')[0];
    return { size: o.fontSize, fits: textHeightOf(o) <= o.tcgFitHeight + 0.5, over: editor.overflowing().length };
  });
  await page.fill('#pW', '330');
  const lookNarrow = await lookFit();
  await page.fill('#pLineHeight', '2');
  const lookTall = await lookFit();
  const lookDragged = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const o = editor.findBySlot('rules')[0];
    o.set({ lineHeight: 1.16, width: 260 });
    editor.canvas.fire('object:modified', { target: o });
    return editor.overflowing().length;
  });
  check('auto-fit text is fitted again when its width or line height changes',
    lookNarrow.fits && !lookNarrow.over && lookTall.fits && lookTall.size < lookNarrow.size && lookDragged === 0,
    JSON.stringify({ lookNarrow, lookTall, lookDragged }));

  /* The fill panel shows two opaque colours; a fade with a see-through end and
     a middle stop was rebuilt from them at the first touch of the angle. */
  const lookStops = await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    const { editor, api } = window.TCGForge;
    await t.applyTemplate(await api.readJSON('templates/minimal-modern.json'));
    const panel = editor.objects().find((o) => o.fill?.colorStops?.length > 2);
    editor.select(panel);
    document.getElementById('gradAngle').focus();
    return panel.fill.colorStops.map((s) => `${s.offset} ${s.color}`).join(' | ');
  });
  await page.keyboard.press('ArrowRight');
  const lookStopsAfter = await page.evaluate(() => {
    const { fill } = window.TCGForge.editor.active();
    return { stops: fill.colorStops.map((s) => `${s.offset} ${s.color}`).join(' | '), shown: document.getElementById('gradAngle').value };
  });
  await page.$eval('#gradA', (n) => { n.value = '#ff0000'; n.dispatchEvent(new Event('input')); });
  const lookRecoloured = await page.evaluate(() => window.TCGForge.editor.active().fill.colorStops.map((s) => s.color.replace(/\s/g, '')));
  check('changing a gradient keeps its other stops and see-through ends',
    lookStops.includes('rgba') && lookStopsAfter.stops === lookStops && lookRecoloured.length === 3 &&
      lookRecoloured[0] === 'rgba(255,0,0,0)',
    JSON.stringify({ lookStops, lookStopsAfter, lookRecoloured }));

  await pagesFresh();
  const lookSolid = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const o = editor.insert('rect');
    o.set('fill', 'rgba(14,8,6,0.62)');
    editor.select([]);
    editor.select(o);
    document.querySelector('#fillMode [data-mode="solid"]').click();
    return o.fill;
  });
  const lookBaked = await page.evaluate(async () => {
    const fx = await import('/js/core/effects.js');
    const { editor } = window.TCGForge;
    const o = editor.active();
    fx.setGradientFill(o, { angle: 0 });
    o.set('scaleX', 2);
    editor.canvas.fire('object:modified', { target: o });
    return { width: o.width, end: o.fill.coords.x2 };
  });
  check('a see-through fill stays so, and a gradient follows a resized box',
    lookSolid === 'rgba(14,8,6,0.62)' && Math.abs(lookBaked.width - lookBaked.end) < 0.01,
    JSON.stringify({ lookSolid, ...lookBaked }));

  /* One setting changed on several layers took the first one's others along. */
  const lookSeveral = await page.evaluate(async () => {
    const fx = await import('/js/core/effects.js');
    const { editor } = window.TCGForge;
    const [a, b] = [editor.insert('rect'), editor.insert('rect')];
    fx.setStroke(a, { color: '#ff0000', width: 4, style: 'solid' });
    fx.setStroke(b, { color: '#00ff00', width: 4, style: 'dashed' });
    fx.setShadow(a, { color: '#000000', blur: 4, x: 0, y: 0 });
    fx.setShadow(b, { color: 'rgba(0,0,255,0.5)', blur: 4, x: 9, y: 0 });
    editor.select([a, b]);
    const type = (id, value) => {
      const n = document.getElementById(id);
      n.value = value;
      n.dispatchEvent(new Event('input'));
    };
    type('pStrokeWidth', '6');
    type('shadowBlur', '20');
    return [b.stroke, b.strokeWidth, !!b.strokeDashArray, b.shadow.color, b.shadow.blur, b.shadow.offsetX, a.strokeWidth].join(' ');
  });
  check('a width or blur set on several layers leaves their colours and dashes alone',
    lookSeveral === '#00ff00 6 true rgba(0,0,255,0.5) 20 9 6', lookSeveral);

  /* Hidden or renamed from the Layers panel, Properties went on showing the
     layer as it was, and wrote the old name back. Lock ratio forgot a layer's
     shape. */
  await pagesFresh();
  const lookPanel = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const o = editor.insert('ellipse');
    o.set({ scaleX: 1.5, scaleY: 0.75 });
    editor.select([]);
    editor.select(o);
    document.activeElement?.blur?.();
    o.set('tcgName', 'Banner');
    document.querySelector('#layerList .layer-row.active .layer-btn').click();
    const out = {
      hidden: o.visible === false,
      visibleBox: document.getElementById('pVisible').checked,
      name: document.getElementById('pName').value,
    };
    document.getElementById('pLockRatio').click();
    const w = document.getElementById('pW');
    w.value = String(Math.round(o.getScaledWidth() / 2));
    w.dispatchEvent(new Event('input'));
    document.getElementById('pLockRatio').click();
    out.ratio = Math.round((o.scaleX / o.scaleY) * 100) / 100;
    out.height = Number(document.getElementById('pH').value) === Math.round(o.getScaledHeight());
    return out;
  });
  check('Properties follows the Layers panel, and Lock ratio keeps a stretched layer\'s shape',
    lookPanel.hidden && !lookPanel.visibleBox && lookPanel.name === 'Banner' && lookPanel.ratio === 2 && lookPanel.height,
    JSON.stringify(lookPanel));

  /* Copies of a group held layers with the originals' ids, so a change made
     for one card came back on the wrong one. */
  await pagesFresh();
  const lookIds = await page.evaluate(async () => {
    try {
      const { editor } = window.TCGForge;
      const ids = () => {
        const all = [];
        const walk = (list) => list.forEach((o) => { all.push(o.tcgId); if (o.type === 'group') walk(o.getObjects()); });
        walk(editor.objects());
        return { count: all.length, unique: new Set(all).size };
      };
      editor.select([editor.insert('rect'), editor.insert('rect')]);
      editor.toggleGroup();
      await editor.duplicate();
      const copied = ids();
      await editor.copy();
      await editor.paste();
      const pasted = ids();
      const json = editor.toJSON();
      const groups = json.objects.filter((o) => String(o.type).toLowerCase() === 'group');
      groups[1].objects[0].tcgId = groups[0].objects[0].tcgId;
      await editor.loadJSON(json);
      return { copied, pasted, loaded: ids() };
    } catch (err) { return { error: err.message }; }
  });
  check('layers in a copied group have ids of their own',
    ['copied', 'pasted', 'loaded'].every((k) => lookIds[k] && lookIds[k].count === lookIds[k].unique), JSON.stringify(lookIds));

  /* ---- cards from pictures ---- */
  const picsNames = await page.evaluate(async () => {
    const { namesFromFiles } = await import('/js/core/fileNames.js');
    return [
      namesFromFiles(['001-ember-wyrm.png', '002_storm_caller.webp', '10 - Keeper of Glass.JPG']),
      namesFromFiles(['7-samurai.png', 'élan vital.png']),
      namesFromFiles(['42.png']), namesFromFiles(['1-2.png', '3-4.png']),
    ].map((list) => list.join('/')).join(' | ');
  }).catch((err) => err.message);
  check('file names become card names, with numbering dropped only when every file has it',
    picsNames === 'Ember Wyrm/Storm Caller/Keeper of Glass | 7 Samurai/Élan Vital | 42 | 2/4', picsNames);

  await pagesFresh();
  await page.evaluate(async (path) => {
    const { assets } = await import('/js/core/assets.js');
    const { api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await assets.refresh();
    await t.setFieldImage('art', api.fileURL(path), { assetPath: path });
  }, lookPaths[2]);
  await page.click('[data-card-action="pictures"]', { timeout: 3000 }).catch(() => {});
  await page.waitForFunction(() => document.querySelector('#picturesList .picture-used'), null, { timeout: 4000 }).catch(() => {});
  await page.selectOption('#picturesFolder', 'smoke-pictures', { timeout: 3000 }).catch(() => {});
  const picsOpen = await page.evaluate(() => ({
    rows: document.querySelectorAll('#picturesList .picture-row').length,
    used: [...document.querySelectorAll('#picturesList .picture-row')].map((r) => r.querySelector('.picture-used')?.textContent || '-').join(','),
    disabled: document.querySelector('#modalFoot .btn.primary')?.disabled,
  }));
  check('the pictures dialog lists a folder and says which cards already show a picture',
    picsOpen.rows === 3 && picsOpen.used === '-,-,on card 1' && picsOpen.disabled === true, JSON.stringify(picsOpen));

  await page.click(`#picturesList [data-picture="${lookPaths[1]}"]`, { timeout: 3000 }).catch(() => {});
  await page.click(`#picturesList [data-picture="${lookPaths[0]}"]`, { timeout: 3000 }).catch(() => {});
  // A picture straight from the computer is copied into the library and ticked.
  const picsFile = path.join(os.tmpdir(), `smoke-night-owl-${Date.now()}.svg`);
  fs.writeFileSync(picsFile, '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="40"><rect width="60" height="40" fill="#cccc20"/></svg>');
  await page.setInputFiles('#picturesFiles', picsFile, { timeout: 3000 }).catch(() => {});
  await page.waitForFunction(() => /3 cards/.test(document.querySelector('#modalFoot .btn.primary')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
  fs.unlinkSync(picsFile);
  await page.screenshot({ path: 'smoke-pictures-dialog.png' });
  await page.click('#modalFoot .btn.primary', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const picsAdded = await page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    const { editor, state } = window.TCGForge;
    const list = cards.syncActive();
    return {
      titles: list.map((c) => c.values.title),
      art: list.map((c) => c.values.art),
      active: state.project.activeCard,
      shown: editor.findBySlot('art')[0]?.tcgAsset,
      title: editor.findBySlot('title')[0]?.text,
      closed: document.getElementById('modalRoot').hidden,
      dirty: state.dirty,
    };
  });
  const picsNew = picsAdded.art.find((p) => /smoke-night-owl/.test(p || ''));
  check('ticked pictures and added files become named cards, and the first is shown',
    picsAdded.titles.length === 4 && picsAdded.titles.includes('001 Ember Wyrm') && picsAdded.titles.includes('002 Storm Caller') &&
      picsAdded.art.includes(lookPaths[0]) && picsAdded.art.includes(lookPaths[1]) && !!picsNew &&
      picsAdded.active === 1 && picsAdded.shown === picsAdded.art[1] && picsAdded.title === picsAdded.titles[1] &&
      picsAdded.closed && picsAdded.dirty,
    JSON.stringify(picsAdded));
  await page.screenshot({ path: 'smoke-pictures-cards.png' });
  await page.evaluate(async (extra) => {
    const { api } = window.TCGForge;
    if (!document.getElementById('modalRoot').hidden) (await import('/js/ui/dialogs.js')).closeModal();
    if (extra) await api.trash(extra).catch(() => {});
    await api.trash('assets/art/smoke-pictures').catch(() => {});
    await (await import('/js/core/assets.js')).assets.refresh();
  }, picsNew);
  await pagesFresh();

  /* ---- 0.34.0: switches, saves and copies that met in the middle; see-through colours */

  const shownStamp = Date.now();
  /* A picture no page has fetched yet, so a held request really holds it. */
  const shownPicture = (name, colour) => page.evaluate(async ([file, fill]) => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="400"><rect width="900" height="400" fill="${fill}"/></svg>`;
    const res = await window.TCGForge.api.uploadAsset({
      category: 'art', group: 'smoke-shown', filename: file, dataURL: `data:image/svg+xml;base64,${btoa(svg)}`,
    });
    return res.path;
  }, [`${name}-${shownStamp}.svg`, colour]);
  /* Holds every request whose address contains `part` until release(). */
  const shownHold = async (part) => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const held = { seen: 0 };
    const match = (url) => url.href.includes(part);
    const handler = async (route) => {
      held.seen += 1;
      await gate;
      await route.continue().catch(() => {});
    };
    await page.route(match, handler);
    held.until = async () => { for (let i = 0; i < 60 && !held.seen; i += 1) await page.waitForTimeout(50); };
    held.release = async () => { release(); await page.waitForTimeout(700); await page.unroute(match, handler); };
    return held;
  };
  /* Two cards, Alpha (on screen) and Beta, Beta with a picture not yet loaded. */
  const shownCards = async (beta) => {
    await pagesFresh();
    await page.evaluate(async (path) => {
      const cards = await import('/js/core/cards.js');
      const t = await import('/js/core/templates.js');
      t.setFieldText('title', 'Alpha');
      await cards.addCard();
      t.setFieldText('title', 'Beta');
      await cards.switchCard(0);
      cards.cardList()[1].values.art = path;
      document.activeElement?.blur?.();
    }, beta);
  };
  const shownTitles = () => page.evaluate(async () => {
    const cards = await import('/js/core/cards.js');
    return cards.syncActive().map((c) => c.values.title).join(',');
  });

  /* A save and a switch both waiting for a picture woke together: the switch
     moved the pointer and the save read the card being left under it. */
  await shownCards(null);
  const shownLate = await shownPicture('late', '#cc2020');
  let shownHeld = await shownHold(`late-${shownStamp}`);
  await page.evaluate(async (path) => {
    const cards = await import('/js/core/cards.js');
    const t = await import('/js/core/templates.js');
    const p = await import('/js/core/project.js');
    const { api } = window.TCGForge;
    cards.placeArt(() => t.setFieldImage('art', api.fileURL(path), { assetPath: path }));
    cards.switchCard(1);
    // A moment later, as a key press is: both are then waiting for the picture.
    await new Promise((resolve) => setTimeout(resolve, 60));
    window.__shownSave = p.saveProject({ name: 'Smoke Shown', path: 'projects/smoke-shown.json' });
  }, shownLate);
  await shownHeld.until();
  await shownHeld.release();
  const shownSaved = await page.evaluate(async () => {
    try {
      await window.__shownSave;
      const cards = await import('/js/core/cards.js');
      const p = await import('/js/core/project.js');
      const data = await window.TCGForge.api.readJSON('projects/smoke-shown.json');
      const canvas = data.canvas.objects.find((o) => o.tcgSlot === 'title').text;
      await p.openProjectPath('projects/smoke-shown.json');
      await cards.switchCard(data.activeCard ? 0 : 1);
      return { canvas, named: data.cards[data.activeCard].values.title, after: cards.cardList().map((c) => c.values.title).join(',') };
    } catch (err) { return { error: err.message }; }
  });
  check('a save asked for during a card switch holds every card as itself',
    shownHeld.seen > 0 && shownSaved.canvas === shownSaved.named && shownSaved.after === 'Alpha,Beta', JSON.stringify(shownSaved));

  /* New while a save is still writing: the file belongs to the old project. */
  shownHeld = await shownHold('/api/write');
  await page.evaluate(async () => {
    const p = await import('/js/core/project.js');
    const t = await import('/js/core/templates.js');
    t.setFieldText('title', 'Changed');
    window.__shownSave = p.saveProject({});
  });
  await shownHeld.until();
  await page.evaluate(async () => (await import('/js/core/project.js')).newProject({}));
  await shownHeld.release();
  const shownNew = await page.evaluate(async () => {
    await window.__shownSave;
    const { state, api } = window.TCGForge;
    const data = await api.readJSON('projects/smoke-shown.json');
    return { path: state.project.path, name: state.project.name, file: data.name, layers: data.canvas.objects.length > 5 };
  });
  check('a project started while the last one is saving does not take over its file',
    shownHeld.seen > 0 && shownNew.path === null && shownNew.name === 'Untitled Card' && shownNew.file === 'Smoke Shown' && shownNew.layers,
    JSON.stringify(shownNew));

  /* The same while pictures embed, which is where a save takes its time. */
  await shownCards(null);
  await page.evaluate(async (path) => {
    const t = await import('/js/core/templates.js');
    const { api, state } = window.TCGForge;
    await t.setFieldImage('art', api.fileURL(path), { assetPath: path });
    state.project.name = 'Smoke Embed';
  }, shownLate);
  shownHeld = await shownHold(`late-${shownStamp}`);
  await page.evaluate(async () => {
    const p = await import('/js/core/project.js');
    const { state } = window.TCGForge;
    const before = state.settings.embedImages;
    state.settings.embedImages = true;
    window.__shownSave = p.saveProject({ path: 'projects/smoke-shown-embed.json' }).finally(() => { state.settings.embedImages = before; });
  });
  await shownHeld.until();
  await page.evaluate(async () => (await import('/js/core/project.js')).newProject({ width: 400, height: 400 }));
  await shownHeld.release();
  const shownEmbed = await page.evaluate(async () => {
    await window.__shownSave;
    const data = await window.TCGForge.api.readJSON('projects/smoke-shown-embed.json');
    const card = data.cards[0].values.art || '';
    return { name: data.name, width: data.card.width, fields: data.fields.length, art: card.slice(0, 10), path: window.TCGForge.state.project.path };
  });
  check('a project embedding its pictures is written whole after New is pressed',
    shownEmbed.name === 'Smoke Embed' && shownEmbed.width === 750 && shownEmbed.fields > 3 && shownEmbed.art === 'data:image' && shownEmbed.path === null,
    JSON.stringify(shownEmbed));

  /* A layer moved while the next card's picture loads is an edit to save. */
  await page.evaluate(async () => (await import('/js/core/project.js')).newProject({ width: 750, height: 1050 }));
  const shownBeta = await shownPicture('beta', '#2040cc');
  await shownCards(shownBeta);
  await page.evaluate(() => window.TCGForge.state.setDirty(false));
  shownHeld = await shownHold(`beta-${shownStamp}`);
  await page.evaluate(async () => { window.__shownSwitch = (await import('/js/core/cards.js')).switchCard(1); });
  await shownHeld.until();
  const shownCleanMid = await page.evaluate(() => {
    const { editor, state } = window.TCGForge;
    const plate = editor.objects().find((o) => o.type === 'rect' && !o.tcgSlot);
    const clean = !state.dirty;
    editor.select(plate);
    window.__shownLeft = plate.left;
    return clean;
  });
  await page.keyboard.press('Shift+ArrowRight');
  await shownHeld.release();
  const shownMoved = await page.evaluate(async () => {
    await window.__shownSwitch;
    const cards = await import('/js/core/cards.js');
    const { editor, state } = window.TCGForge;
    const plate = editor.objects().find((o) => o.type === 'rect' && !o.tcgSlot);
    const out = { moved: Math.round(plate.left - window.__shownLeft), dirty: state.dirty };
    state.setDirty(false);
    await cards.switchCard(0);
    await cards.switchCard(1);
    out.looking = state.dirty;
    return out;
  });
  check('a layer moved while a card is being shown leaves the project unsaved, and looking does not',
    shownCleanMid && shownMoved.moved === 10 && shownMoved.dirty === true && shownMoved.looking === false, JSON.stringify(shownMoved));

  /* Words or a slot name typed in Properties while a card is being drawn. */
  const shownGamma = await shownPicture('gamma', '#20aa60');
  await shownCards(shownGamma);
  shownHeld = await shownHold(`gamma-${shownStamp}`);
  await page.evaluate(async () => { window.__shownSwitch = (await import('/js/core/cards.js')).switchCard(1); });
  await shownHeld.until();
  await page.evaluate(() => { const { editor } = window.TCGForge; editor.select(editor.findBySlot('title')[0]); });
  await page.click('#pText');
  await page.keyboard.type('Lost');
  const shownTyped = await page.evaluate(() => window.TCGForge.editor.findBySlot('title')[0].text);
  await page.click('#pSlot');
  await page.keyboard.type('x');
  const shownSlot = await page.evaluate(() => !!window.TCGForge.editor.findBySlot('title').length);
  await shownHeld.release();
  await page.evaluate(async () => { await window.__shownSwitch; document.activeElement.blur(); });
  const shownAfter = await shownTitles();
  check('Properties does not take words or a slot name while a card is being drawn',
    shownHeld.seen > 0 && shownTyped === 'Alpha' && shownSlot && shownAfter === 'Alpha,Beta', JSON.stringify({ shownTyped, shownSlot, shownAfter }));

  /* Duplicate pressed while the card's new picture loads. */
  const shownDelta = await shownPicture('delta', '#aa20aa');
  await shownCards(null);
  shownHeld = await shownHold(`delta-${shownStamp}`);
  await page.evaluate(async (path) => {
    const cards = await import('/js/core/cards.js');
    const t = await import('/js/core/templates.js');
    cards.placeArt(() => t.setFieldImage('art', window.TCGForge.api.fileURL(path), { assetPath: path }));
    window.__shownCopy = cards.addCard({ copy: true });
  }, shownDelta);
  await shownHeld.until();
  await shownHeld.release();
  const shownCopied = await page.evaluate(async () => {
    await window.__shownCopy;
    return (await import('/js/core/cards.js')).syncActive().map((c) => c.values.art);
  });
  check('a card duplicated while its picture loads gets that picture',
    shownCopied.length === 3 && shownCopied[0] === shownDelta && shownCopied[1] === shownDelta, JSON.stringify(shownCopied));

  /* Restoring removes this tab's old copy; a slow removal took the new one. */
  await pagesFresh();
  const shownSlowForget = async (route) => { await new Promise((r) => setTimeout(r, 600)); await route.continue().catch(() => {}); };
  await page.route('**/api/forget', shownSlowForget);
  const shownKept = await page.evaluate(async () => {
    try {
      const r = await import('/js/core/recovery.js');
      const p = await import('/js/core/project.js');
      const { api, state } = window.TCGForge;
      const project = await p.serializeProject({ embed: false });
      await api.writeJSON('.recovery/smoke-shown.json', {
        format: r.RECOVERY_FORMAT, version: 1, savedAt: new Date().toISOString(), path: null, project,
      });
      state.setDirty(true);
      const own = await r.keepCopy();
      await r.restoreCopy('.recovery/smoke-shown.json');
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const left = (await api.listFolder('.recovery')).map((e) => e.path);
      return { own: !!own, kept: left.includes(own), other: left.includes('.recovery/smoke-shown.json'), dirty: state.dirty };
    } catch (err) { return { error: err.message }; }
  });
  await page.unroute('**/api/forget', shownSlowForget);
  check('restored work keeps its own copy even when the old one is slow to go',
    shownKept.own && shownKept.kept && !shownKept.other && shownKept.dirty, JSON.stringify(shownKept));

  /* The kept copy is written on a timer, also while layers are being dragged. */
  await pagesFresh();
  const shownDragAt = await page.evaluate(() => {
    const { editor, state } = window.TCGForge;
    window.__shownSnap = state.settings.snap;
    state.settings.snap = false;
    const made = [100, 220].map((left) => {
      const r = editor.insert('rect');
      r.set({ width: 100, height: 100, left, top: 200 });
      r.setCoords();
      return r;
    });
    window.__shownRects = made;
    editor.select(made);
    const b = editor.canvas.upperCanvasEl.getBoundingClientRect();
    return { x: b.left + 150 * editor.zoom, y: b.top + 250 * editor.zoom, zoom: editor.zoom };
  });
  await page.mouse.move(shownDragAt.x, shownDragAt.y);
  await page.mouse.down();
  await page.mouse.move(shownDragAt.x + 40, shownDragAt.y, { steps: 4 });
  await page.waitForTimeout(4200);
  await page.mouse.move(shownDragAt.x + 120, shownDragAt.y, { steps: 6 });
  await page.mouse.up();
  const shownDragged = await page.evaluate(() => {
    window.TCGForge.state.settings.snap = window.__shownSnap;
    return window.__shownRects.map((r) => Math.round(r.getBoundingRect().left));
  });
  const shownDragWant = Math.round(100 + 120 / shownDragAt.zoom);
  check('a long drag of several layers is not let go when the unsaved copy is due',
    Math.abs(shownDragged[0] - shownDragWant) <= 2 && Math.abs(shownDragged[1] - shownDragWant - 120) <= 2,
    `${shownDragged.join(' ')}, want ${shownDragWant}`);

  /* Arrow keys, then Align: the box has to have come along. */
  await pagesFresh();
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const made = [100, 200].map((left) => {
      const r = editor.insert('rect');
      r.set({ width: 60, height: 60, left, top: left });
      r.setCoords();
      return r;
    });
    window.__shownRects = made;
    editor.select(made);
    document.activeElement?.blur?.();
  });
  for (let i = 0; i < 5; i += 1) await page.keyboard.press('Shift+ArrowRight');
  const shownNudged = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.align('left', { to: 'selection' });
    return window.__shownRects.map((r) => Math.round(r.getBoundingRect().left));
  });
  check('aligning after arrow keys lines layers up where they are now', shownNudged.join() === '150,150', shownNudged.join());

  /* Grouping lifted layers over everything; picking the upper one first
     turned the two round inside the group. */
  await pagesFresh();
  const shownStack = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const cards = await import('/js/core/cards.js');
    const made = ['One', 'Two'].map((name, i) => {
      const r = editor.insert('rect');
      r.set('tcgName', name);
      editor.moveToIndex(r, 1 + i);
      return r;
    });
    const order = () => editor.objects().map((o) => (made.includes(o) ? o.tcgName : o.type === 'group' ? 'G' : '.')).join('');
    const out = { before: order() };
    const was = Math.round(made[0].getBoundingRect().left);
    editor.select([made[1], made[0]]);
    editor.toggleGroup();
    const group = editor.active();
    out.grouped = order();
    out.inside = group.getObjects().map((o) => o.tcgName).join();
    // This card moves the group for itself; ungrouping gives the layers back.
    cards.setOverride(group, true);
    editor.nudge(90, 0);
    editor.toggleGroup();
    out.ungrouped = order();
    out.shift = Math.round(made[0].getBoundingRect().left) - was;
    return out;
  });
  check('grouping and ungrouping keep the stacking order, and the layout its place',
    shownStack.before.startsWith('.OneTwo.') && shownStack.grouped.startsWith('.G.') && shownStack.inside === 'One,Two' &&
      shownStack.ungrouped === shownStack.before && shownStack.shift === 0, JSON.stringify(shownStack));

  /* A copy of slot art kept the window's clip, which stays with the window. */
  await pagesFresh();
  const shownCopyArt = await page.evaluate(async (path) => {
    const { editor, api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const bits = [];
    for (const angle of [0, 90]) {
      await t.setFieldImage('art', api.fileURL(path), { assetPath: path });
      const art = editor.findBySlot('art')[0];
      art.set('flipX', true);
      art.rotate(angle);
      art.setCoords();
      const win = art.tcgArtBox;
      editor.select(art);
      await editor.duplicate();
      const copy = editor.active();
      const r = copy.getBoundingRect();
      const off = [r.left - 24 - win.left, r.top - 24 - win.top, r.width - win.width, r.height - win.height];
      copy.set({ left: copy.left, top: copy.top + 500 });
      copy.setCoords();
      editor.objects().forEach((o) => { if (o !== copy) o.visible = false; });
      const img = new Image();
      img.src = editor.toDataURL({ multiplier: 1 });
      await img.decode();
      const c = document.createElement('canvas');
      c.width = 750; c.height = 1050;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const at = copy.getCenterPoint();
      bits.push({
        // Turned a quarter the picture no longer fills the window; the copy is what showed of it.
        fits: angle ? off[2] <= 3 && off[3] <= 3 : off.every((v) => Math.abs(v) <= 3),
        off: off.map(Math.round).join(),
        pixel: [...g.getImageData(Math.round(at.x), Math.min(1040, Math.round(at.y)), 1, 1).data].slice(0, 3).join(),
      });
      await t.applyTemplate(await api.readJSON('templates/classic-spell.json'));
    }
    return bits;
  }, shownLate);
  check('a copy of slot art is the part that showed, and can be moved away',
    shownCopyArt.every((b) => b.fits && b.pixel === '204,32,32'), JSON.stringify(shownCopyArt));

  /* An outline moved the art's middle off its window's. */
  await page.evaluate(async (path) => {
    const { editor, api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    await t.setFieldImage('art', api.fileURL(path), { assetPath: path });
    editor.select(editor.findBySlot('art')[0]);
  }, shownLate);
  await page.fill('#pStrokeWidth', '12');
  const shownOutline = await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    const art = window.TCGForge.editor.findBySlot('art')[0];
    return { width: art.strokeWidth, framing: t.readFraming(art), own: !document.getElementById('cardOwn').hidden };
  });
  check('an outline on slot art does not count as framing it',
    shownOutline.width === 12 && shownOutline.framing === null && !shownOutline.own, JSON.stringify(shownOutline));

  /* Layers clipped to the card kept the old card's outline. */
  const shownClip = await page.evaluate(async () => {
    const { editor, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const r = editor.insert('rect');
    t.setCardClip(r, true);
    const { width, radius } = state.card;
    editor.setCard({ width: 1200, radius: 10 });
    const out = [r.clipPath.width, r.clipPath.rx];
    editor.setCard({ width, radius });
    return [...out, r.clipPath.width].join();
  });
  check('a layer clipped to the card follows a new card size', shownClip === '1200,10,750', shownClip);

  /* File names became card names with their letters knocked out. */
  const shownNames = await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const { namesFromFiles } = await import('/js/core/fileNames.js');
    const dataURL = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>')}`;
    const out = [];
    for (const filename of ["Dragon's Den.svg", 'Éowyn & Co.svg', 'Éowyn.svg', 'ドラゴン.svg', '<a|b>:?.svg', `${'ド'.repeat(130)}.svg`]) {
      const res = await api.uploadAsset({ category: 'art', group: 'smoke-shown', filename, dataURL });
      const file = res.path.split('/').pop();
      const reached = (await fetch(api.fileURL(res.path))).ok && (await fetch(res.url)).ok;
      out.push(`${file.length > 60 ? file.length : namesFromFiles([file])[0]}${reached ? '' : '!'}`);
    }
    return out;
  });
  check('an added file keeps its letters, whatever the alphabet',
    shownNames.slice(0, 4).join('|') === "Dragon's Den|Éowyn & Co|Éowyn|ドラゴン" &&
      !/[<>|:?!]/.test(shownNames[4]) && Number(shownNames[5]) > 60 && Number(shownNames[5]) <= 120, JSON.stringify(shownNames));

  /* ---- see-through colours in Properties ---- */
  await pagesFresh();
  const alphaPick = (how) => page.evaluate((what) => {
    const { editor } = window.TCGForge;
    editor.objects().forEach((o) => { if (!window.__alphaRects?.includes(o)) o.visible = false; });
    if (what === 'make') {
      window.__alphaRects = [100, 400].map((left, i) => {
        const r = editor.insert('rect');
        r.set({ width: 200, height: 200, left, top: 300, fill: i ? '#0000ff' : '#ff0000', tcgName: `Alpha ${i}` });
        r.setCoords();
        return r;
      });
      editor.canvas.backgroundColor = '#ffffff';
    }
    editor.select(what === 'both' ? window.__alphaRects : window.__alphaRects[0]);
  }, how);
  const alphaFills = () => page.evaluate(() => window.__alphaRects.map((r) => r.fill).join(' '));
  const alphaPixel = (x, y) => page.evaluate(async ([px, py]) => {
    const img = new Image();
    img.src = window.TCGForge.editor.toDataURL({ multiplier: 1 });
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    return [...g.getImageData(px, py, 1, 1).data].slice(0, 3);
  }, [x, y]);
  const alphaNear = (got, want) => got.every((v, i) => Math.abs(v - want[i]) <= 3);
  const alphaWell = (id, value) => page.$eval(id, (n, v) => { n.value = v; n.dispatchEvent(new Event('input', { bubbles: true })); }, value);

  await alphaPick('make');
  await page.fill('#pFillAlpha', '40', { timeout: 3000 }).catch(() => {});
  const alphaFirst = await alphaFills();
  const alphaSeen = await alphaPixel(200, 400);
  await alphaPick('one');
  await alphaWell('#pFill', '#00ff00');
  const alphaRecoloured = await alphaFills();
  await alphaPick('both');
  await page.fill('#pFillAlpha', '', { timeout: 3000 }).catch(() => {});
  const alphaBlank = await alphaFills();
  await page.fill('#pFillAlpha', '70', { timeout: 3000 }).catch(() => {});
  const alphaBoth = await alphaFills();
  await page.fill('#pFillAlpha', '100', { timeout: 3000 }).catch(() => {});
  const alphaSolid = await alphaFills();
  check('a fill is made see-through in Properties, and keeps its colour and transparency apart',
    alphaFirst === 'rgba(255,0,0,0.4) #0000ff' && alphaNear(alphaSeen, [255, 153, 153]) &&
      alphaRecoloured === 'rgba(0,255,0,0.4) #0000ff' && alphaBlank === alphaRecoloured &&
      alphaBoth === 'rgba(0,255,0,0.7) rgba(0,0,255,0.7)' && alphaSolid === '#00ff00 #0000ff',
    JSON.stringify({ alphaFirst, alphaSeen, alphaRecoloured, alphaBlank, alphaBoth, alphaSolid }));

  /* A plate turned into a fade, one end at a time, then back. */
  await alphaPick('one');
  await page.fill('#pFillAlpha', '50', { timeout: 3000 }).catch(() => {});
  await page.click('#fillMode [data-mode="linear"]');
  const alphaStops = () => page.evaluate(() => (window.__alphaRects[0].fill.colorStops || []).map((s) => s.color).join(' '));
  const alphaFade = [await alphaStops()];
  await page.fill('#gradAAlpha', '0', { timeout: 3000 }).catch(() => {});
  await page.fill('#gradBAlpha', '80', { timeout: 3000 }).catch(() => {});
  await alphaWell('#gradAngle', '0');
  alphaFade.push(await alphaStops());
  const alphaEnds = [await alphaPixel(103, 400), await alphaPixel(297, 400)];
  await alphaPick('one');
  await page.click('#fillMode [data-mode="solid"]');
  alphaFade.push((await alphaFills()).split(' ')[0]);
  check('each end of a gradient has its own transparency, and a fade turned solid can be seen',
    alphaFade[0] === 'rgba(0,255,0,0.5) rgba(0,0,0,0.5)' && alphaFade[1] === 'rgba(0,255,0,0) rgba(0,0,0,0.8)' &&
      alphaFade[2] === '#00ff00' && alphaNear(alphaEnds[0], [252, 252, 252]) && alphaEnds[1].every((v) => v < 60),
    JSON.stringify({ alphaFade, alphaEnds }));
  await page.locator('[data-sub="fill"]').scrollIntoViewIfNeeded();

  /* Stroke and shadow, and all of it through a save and a card switch. */
  await page.fill('#pFillAlpha', '30', { timeout: 3000 }).catch(() => {});
  await page.fill('#pStrokeWidth', '10');
  await page.fill('#pStrokeAlpha', '60', { timeout: 3000 }).catch(() => {});
  await page.check('#shadowOn');
  await page.fill('#shadowAlpha', '25', { timeout: 3000 }).catch(() => {});
  await alphaWell('#shadowColor', '#102030');
  const alphaKept = await page.evaluate(async () => {
    try {
      const p = await import('/js/core/project.js');
      const cards = await import('/js/core/cards.js');
      const { editor } = window.TCGForge;
      const read = () => {
        const o = editor.objects().find((x) => x.tcgName === 'Alpha 0');
        return `${o.fill} ${o.stroke} ${o.shadow?.color}`;
      };
      const out = { set: read() };
      await p.openProjectData(JSON.parse(JSON.stringify(await p.serializeProject({ embed: false }))));
      await cards.addCard();
      out.reopened = read();
      editor.select(editor.objects().find((x) => x.tcgName === 'Alpha 0'));
      out.panel = ['pFillAlpha', 'pStrokeAlpha', 'shadowAlpha'].map((id) => document.getElementById(id)?.value).join();
      return out;
    } catch (err) { return { error: err.message }; }
  });
  check('see-through strokes and shadows are set, saved and shown again',
    alphaKept.set === 'rgba(0,255,0,0.3) rgba(0,0,0,0.6) rgba(16,32,48,0.25)' && alphaKept.reopened === alphaKept.set && alphaKept.panel === '30,60,25',
    JSON.stringify(alphaKept));

  /* A foil plate at 30 % is still foiled in full, as a layer at 30 % is. */
  const alphaFoil = await page.evaluate(async () => {
    const p = await import('/js/core/project.js');
    const { editor } = window.TCGForge;
    const plate = editor.objects().find((x) => x.tcgName === 'Alpha 0');
    editor.objects().forEach((o) => { o.visible = o === plate; });
    plate.set('tcgFinish', 'foil');
    const before = `${plate.fill} ${plate.stroke}`;
    const [mask] = await p.renderFinishMasks({ multiplier: 1 });
    const img = new Image();
    img.src = mask.dataURL;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height;
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    return { inside: g.getImageData(200, 400, 1, 1).data[0], outside: g.getImageData(600, 900, 1, 1).data[0], back: before === `${plate.fill} ${plate.stroke}` };
  });
  check('a see-through foil layer is foiled in full', alphaFoil.inside === 0 && alphaFoil.outside === 255 && alphaFoil.back, JSON.stringify(alphaFoil));

  await page.evaluate(async () => {
    const { api, state } = window.TCGForge;
    for (const path of ['projects/smoke-shown.json', 'projects/smoke-shown.json.bak', 'projects/smoke-shown-embed.json', 'assets/art/smoke-shown']) {
      await api.trash(path).catch(() => {});
    }
    await (await import('/js/core/assets.js')).assets.refresh();
    state.setDirty(false);
  });
  await pagesFresh();

  /* ---- 0.35.0: pictures matched to cards by name, dialogs, focus, batch columns */

  const keptTemplate = async () => {
    await page.evaluate(async () => {
      const t = await import('/js/core/templates.js');
      const c = await import('/js/core/cards.js');
      const { closeModal } = await import('/js/ui/dialogs.js');
      closeModal();
      const list = await t.listTemplates();
      await t.applyTemplate(await t.loadTemplateFile(list.find((x) => /classic-spell/.test(x.path)).path));
      c.resetCards();
      window.TCGForge.state.setDirty(false);
    });
    await page.waitForTimeout(200);
  };
  const matchFootButton = (words) => page.evaluate((text) => {
    const button = [...document.querySelectorAll('#modalFoot .btn')].find((b) => b.textContent === text);
    button?.click();
    return !!button;
  }, words);
  const trashAll = (paths) => page.evaluate(async (list) => {
    const { api } = await import('/js/core/api.js');
    for (const path of list) await api.trash(path).catch(() => {});
  }, paths);

  await keptTemplate();

  // A project still being read when the dialog is dismissed must not replace
  // what is typed next.
  await page.evaluate(async () => {
    const p = await import('/js/core/project.js');
    const { api } = await import('/js/core/api.js');
    await api.writeJSON('projects/smoke-slow-open.json', { ...(await p.serializeProject()), name: 'Smoke slow open' });
  });
  let releaseOpen;
  const openGate = new Promise((resolve) => { releaseOpen = resolve; });
  let openHeld = false;
  const openRoute = async (route) => {
    openHeld = true;
    await openGate;
    await route.continue().catch(() => {});
  };
  await page.route(/\/api\/read\?path=projects%2Fsmoke-slow-open/, openRoute);
  await page.click('[data-action="open-project"]');
  await page.locator('#modalBody .list-item[aria-label="Open Smoke slow open"]').click({ timeout: 4000 }).catch(() => {});
  for (let i = 0; i < 40 && !openHeld; i += 1) await page.waitForTimeout(50);
  await page.keyboard.press('Escape');
  const openKeptUp = await page.evaluate(() => !document.querySelector('#modalRoot').hidden);
  releaseOpen();
  const openDone = await page.waitForFunction(() => window.TCGForge.state.project.name === 'Smoke slow open' &&
    document.querySelector('#modalRoot').hidden, null, { timeout: 8000 }).then(() => true, () => false);
  await page.unroute(/\/api\/read\?path=projects%2Fsmoke-slow-open/, openRoute);
  await trashAll(['projects/smoke-slow-open.json']);
  check('the Open dialog stays up until the project is open, so nothing can be typed under it',
    openHeld && openKeptUp && openDone, JSON.stringify({ openHeld, openKeptUp, openDone }));

  // A question that comes up late waits for the dialog on screen.
  const lateConfirm = await page.evaluate(async () => {
    const d = await import('/js/ui/dialogs.js');
    const title = () => document.querySelector('#modalTitle').textContent;
    const out = {};
    const closeFirst = d.openModal({ title: 'First', buttons: [] });
    const answer = d.confirmDialog({ title: 'Late question' });
    await new Promise((r) => setTimeout(r, 30));
    out.during = title();
    closeFirst();
    await new Promise((r) => setTimeout(r, 30));
    out.after = title();
    closeFirst();
    out.stillAsking = d.isModalOpen();
    d.dismissModal();
    out.answer = await answer;
    return out;
  });
  check('a late question waits for the open dialog, and a finished dialog closes only itself',
    lateConfirm.during === 'First' && lateConfirm.after === 'Late question' && lateConfirm.stillAsking && lateConfirm.answer === false,
    JSON.stringify(lateConfirm));

  // Pressing on a tile takes the focus from the name box, whose change redraws
  // the strip before the button comes up.
  await keptTemplate();
  await page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    await c.addRows([{ t: 'Smoke two' }, { t: 'Smoke three' }], { t: 'title' }, () => null);
  });
  // Only the first change to a saved project announces it, so it starts saved.
  const matchRenameTo = async (name) => {
    await page.evaluate(() => window.TCGForge.state.setDirty(false));
    await page.click('#projectName');
    await page.fill('#projectName', name);
  };
  await matchRenameTo('Smoke renamed');
  const slowPress = async (selector) => {
    // Scrolled to while the name box still has the focus.
    await page.locator(selector).scrollIntoViewIfNeeded();
    const box = await page.locator(selector).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + 12);
    await page.mouse.down();
    await page.waitForTimeout(80);
    await page.mouse.up();
    await page.waitForTimeout(500);
  };
  await slowPress('#cardTiles .card-tile:nth-child(2)');
  const pressedTile = await page.evaluate(() => [window.TCGForge.state.project.activeCard,
    document.querySelector('#cardTiles .card-tile.active .tile-label').textContent]);
  await matchRenameTo('Smoke renamed again');
  await slowPress('#templateList .list-item:nth-child(2)');
  const pressedTemplate = await page.evaluate(() => !document.querySelector('#modalRoot').hidden);
  await page.keyboard.press('Escape');
  check('a click on a card or a template right after renaming the project counts',
    pressedTile[0] === 1 && /Smoke two/.test(pressedTile[1]) && pressedTemplate,
    JSON.stringify({ pressedTile, pressedTemplate }));

  // Words typed while an undo step is loading its pictures.
  await keptTemplate();
  const undoArt = `assets/art/smoke-undo-${Date.now()}.svg`;
  await page.evaluate(async (path) => {
    const { api } = await import('/js/core/api.js');
    const t = await import('/js/core/templates.js');
    const { history } = await import('/js/core/history.js');
    await api.writeText(path, '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#0a0"/></svg>');
    t.setFieldText('title', 'Undo me');
    await t.setFieldImage('art', api.fileURL(path), { assetPath: path });
    history.flush();
    t.setFieldText('rules', 'A later step');
    history.flush();
  }, undoArt);
  // The step itself is held, not its picture, which the browser may still have.
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    window.__smokeLoad = editor.loadJSON;
    const gate = new Promise((resolve) => { window.__smokeStepGo = resolve; });
    editor.loadJSON = async (...args) => {
      window.__smokeStepHeld = true;
      await gate;
      return window.__smokeLoad.apply(editor, args);
    };
  });
  await page.click('[data-action="undo"]');
  const stepHeld = await page.waitForFunction(() => window.__smokeStepHeld, null, { timeout: 4000 }).then(() => true, () => false);
  await page.click('#ff_title');
  await page.keyboard.press('End');
  await page.keyboard.type(' typed');
  await page.evaluate(async () => {
    window.TCGForge.editor.loadJSON = window.__smokeLoad;
    window.__smokeStepGo();
    await (await import('/js/core/history.js')).history.settled();
  });
  await page.waitForTimeout(200);
  const typedInStep = await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    return { box: document.querySelector('#ff_title').value, card: t.fieldValue('title') };
  });
  check('Card Fields never shows words an undo step has replaced',
    stepHeld && typedInStep.box === typedInStep.card, JSON.stringify({ stepHeld, ...typedInStep }));

  // The Zoom slider follows an undo even while it has the keyboard.
  await page.focus('#ffz_art');
  for (let i = 0; i < 10; i += 1) await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(350);
  const zoomedTo = await page.$eval('#ffz_art', (n) => n.value);
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(500);
  const zoomUndone = await page.$eval('#ffz_art', (n) => n.value);
  await page.keyboard.press('ArrowRight');
  const zoomNext = await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    return t.readFraming(window.TCGForge.editor.findBySlot('art')[0])?.zoom;
  });
  check('the Zoom slider follows an undo while it has the focus',
    zoomedTo === '150' && zoomUndone === '100' && Math.abs(zoomNext - 1.05) < 0.01, `${zoomedTo} → ${zoomUndone} → ${zoomNext}`);
  await trashAll([undoArt]);

  // Line breaks, long words on a slot the template does not list, and labels.
  await keptTemplate();
  await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    t.setFieldText('title', 'Ember\nWyrm');
  });
  await page.click('#ff_title');
  await page.keyboard.press('Control+End');
  await page.keyboard.type('s');
  const brokenTitle = await page.evaluate(async () => (await import('/js/core/templates.js')).fieldValue('title'));
  await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    window.TCGForge.state.project.fields = window.TCGForge.state.project.fields.filter((f) => f.id !== 'title');
    document.activeElement.blur();
    t.setFieldText('title', 'x');
  });
  await page.click('#ff_title');
  await page.keyboard.press('End');
  await page.keyboard.type(`${'a'.repeat(58)}bcdefghij`, { delay: 2 });
  const longTitle = await page.evaluate(async () => ({
    value: (await import('/js/core/templates.js')).fieldValue('title').slice(-9),
    focused: document.activeElement.id,
  }));
  // The long field becomes a text area now, under the caret in another box.
  await page.click('#ff_type');
  await page.keyboard.press('End');
  await page.keyboard.type('xyz');
  const nextBox = await page.evaluate(async () =>
    [document.querySelector('#ff_title').tagName, (await import('/js/core/templates.js')).fieldValue('type').slice(-3)].join());
  check('typing keeps a line break in a one-line field, and the caret past sixty letters',
    brokenTitle === 'Ember\nWyrms' && longTitle.value === 'bcdefghij' && longTitle.focused === 'ff_title' &&
      nextBox === 'TEXTAREA,xyz',
    JSON.stringify({ brokenTitle, longTitle, nextBox }));
  await keptTemplate();
  const labelled = await page.evaluate(async () => {
    const { bus, EVT } = await import('/js/util/bus.js');
    const { state } = window.TCGForge;
    // The same fields under other names, as another project on this layout has.
    state.project.fields = state.project.fields.map((f) => (f.id === 'title' ? { ...f, label: 'Creature name' } : f));
    bus.emit(EVT.PROJECT, state.project);
    return document.querySelector('label[for="ff_title"]').textContent;
  });
  check('Card Fields takes the labels of the project that was opened', labelled === 'Creature name', labelled);

  // Columns and slots are paired once each.
  await keptTemplate();
  await page.evaluate(async () => {
    const { api } = await import('/js/core/api.js');
    await api.writeText('batch/smoke-columns.csv', 'subtitle,title,art credit,art\nLord of Ash,Ember Wyrm,J. Smith,\n');
  });
  await page.click('[data-action="batch"]');
  await page.waitForFunction(() => [...document.querySelectorAll('#batchWorkspaceFile option')].some((o) => /smoke-columns/.test(o.value)), null, { timeout: 4000 }).catch(() => {});
  await page.selectOption('#batchWorkspaceFile', 'batch/smoke-columns.csv').catch(() => {});
  await page.click('#batchOpenFile');
  await page.waitForTimeout(300);
  const columnMap = await page.evaluate(() => Object.fromEntries(['subtitle', 'title', 'art credit', 'art']
    .map((c) => [c, document.querySelector(`select[aria-label="Slot for column ${c}"]`)?.value])));
  await page.selectOption('select[aria-label="Slot for column subtitle"]', 'title').catch(() => {});
  const columnClash = await page.$eval('#batchStatus', (n) => n.textContent);
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  await trashAll(['batch/smoke-columns.csv']);
  check('a column is never guessed into a slot another column is named after, and a doubled slot is said',
    JSON.stringify(columnMap) === '{"subtitle":"-","title":"title","art credit":"-","art":"art"}' && /last one wins/.test(columnClash),
    JSON.stringify({ columnMap, columnClash }));

  // The limit on cards counts repeated ids, and a file is never cut short.
  const cardLimit = await page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    const id = c.cardList()[0].id;
    let refused = '';
    try {
      await c.addRows(Array.from({ length: 1001 }, (_, i) => ({ _id: id, t: `r${i}` })), { t: 'title' }, () => null);
    } catch (err) { refused = err.message; }
    const held = c.cardList().length;
    c.loadCards({ cards: Array.from({ length: 1003 }, (_, i) => ({ id: `s${i}`, values: {} })) });
    const read = c.cardList().length;
    c.resetCards();
    return { refused, held, read };
  });
  check('repeated ids count towards the card limit, and a bigger file is read whole',
    /at most 1000/.test(cardLimit.refused) && cardLimit.held === 1 && cardLimit.read === 1003, JSON.stringify(cardLimit));

  // Importing: what the library cannot show is refused, and one bad file does
  // not hide or stop the others.
  const importDot = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  await page.click('#assetTabs [data-cat="art"]');
  await page.setInputFiles('#assetFileInput', [
    { name: 'smoke-import-a.png', mimeType: 'image/png', buffer: importDot },
    { name: 'smoke-import-b.tiff', mimeType: 'image/tiff', buffer: importDot },
    { name: 'smoke-import-c.png', mimeType: 'image/png', buffer: importDot },
  ]);
  await page.waitForFunction(() => /smoke-import-b/.test(document.querySelector('#toasts').textContent), null, { timeout: 5000 }).catch(() => {});
  const importMixed = await page.evaluate(async () => {
    const { api } = await import('/js/core/api.js');
    const { assets } = await import('/js/core/assets.js');
    const onDisk = (await api.listFolder('assets/art')).map((e) => e.path).filter((p) => /smoke-import/.test(p));
    return {
      toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).find((t) => /smoke-import/.test(t)) || '',
      onDisk,
      listed: assets.list('art').map((i) => i.path).filter((p) => /smoke-import/.test(p)),
    };
  });
  await trashAll(importMixed.onDisk);
  check('an import names the file it could not take and keeps the rest',
    /^Imported 2 files into art\. Could not import smoke-import-b\.tiff/.test(importMixed.toast) &&
      importMixed.onDisk.length === 2 && importMixed.listed.length === 2, JSON.stringify(importMixed));

  // The keyboard stays on a button that has just run out of work.
  await keptTemplate();
  await page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    await c.addRows([{ t: 'Last' }], { t: 'title' }, () => null);
  });
  await page.focus('[data-card-action="prev"]').catch(() => {});
  await page.focus('[data-card-action="next"]');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  const stepButton = () => page.evaluate(() => {
    const b = document.querySelector('[data-card-action="next"]');
    return [document.activeElement === b, b.getAttribute('aria-disabled'), b.disabled].join();
  });
  const stepLast = await stepButton();
  await page.keyboard.press('Shift+Tab');
  const stepLeft = await stepButton();
  check('a button that runs out of work keeps the keyboard until it is left',
    stepLast === 'true,true,false' && stepLeft === 'false,,true', `${stepLast} | ${stepLeft}`);

  // Ctrl+P in a text box, and the panel edges from the keyboard.
  await page.click('#ff_title');
  await page.evaluate(() => {
    window.addEventListener('keydown', (e) => { if (e.key === 'p') window.__smokePrevented = e.defaultPrevented; });
  });
  await page.keyboard.press('Control+p');
  await page.waitForTimeout(150);
  const printKey = await page.evaluate(() => [window.__smokePrevented, !!document.querySelector('#printSource')].join());
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  const dockWidth = () => page.evaluate(() => Math.round(document.querySelector('#splitLeft').getBoundingClientRect().left));
  const dockBefore = await dockWidth();
  await page.focus('#splitLeft');
  await page.keyboard.press('ArrowRight');
  const dockAfter = await dockWidth();
  await page.keyboard.press('ArrowLeft');
  check('Ctrl+P in a text box opens the print sheet, and arrows move a panel edge',
    printKey === 'true,true' && dockAfter - dockBefore === 10, `${printKey} ${dockBefore} → ${dockAfter}`);

  // One export per press of the button, however fast.
  await page.evaluate(async () => {
    const { api } = await import('/js/core/api.js');
    window.__smokeExports = 0;
    window.__smokeExportImage = api.exportImage;
    api.exportImage = async ({ filename }) => {
      window.__smokeExports += 1;
      await new Promise((r) => setTimeout(r, 150));
      return { path: `exports/${filename}` };
    };
  });
  await page.click('[data-action="export"]');
  await matchFootButton('Export');
  await matchFootButton('Export');
  await page.waitForTimeout(1500);
  const exportsMade = await page.evaluate(async () => {
    const { api } = await import('/js/core/api.js');
    api.exportImage = window.__smokeExportImage;
    return window.__smokeExports;
  });
  check('a double click on Export writes one file', exportsMade === 1, String(exportsMade));

  // Deleting while filtering goes on to the next match.
  const filterDelete = await page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    c.resetCards();
    await c.addRows(['Elf one', 'Orc', 'Elf two'].map((t) => ({ t })), { t: 'title' }, () => null);
    await c.switchCard(1);
    const box = document.querySelector('#cardFilter');
    box.value = 'elf';
    box.dispatchEvent(new Event('input'));
    document.querySelector('[data-card-action="delete"]').click();
    await new Promise((r) => setTimeout(r, 100));
    document.querySelector('#modalFoot .btn.danger').click();
    await new Promise((r) => setTimeout(r, 500));
    const on = c.captureValues().title;
    box.value = '';
    box.dispatchEvent(new Event('input'));
    return { on, left: c.cardList().length };
  });
  check('deleting a card while filtering shows the next match', filterDelete.on === 'Elf two' && filterDelete.left === 3, JSON.stringify(filterDelete));

  /* pictures matched to the cards they are named after */

  const fillNames = await page.evaluate(async () => {
    const f = await import('/js/core/fileNames.js');
    const fits = (file, name) => f.fileNameKeys(file).includes(f.nameKey(name));
    return [
      fits('001-ember-wyrm.png', 'Ember Wyrm'), fits('kael_the burned.JPG', 'Kael, the Burned'),
      fits('Eowyn.webp', 'Éowyn'), fits('7-samurai.png', '7 Samurai'), fits('龍の巣.png', '龍の巣'),
      fits('ember.png', 'Ember Wyrm'), fits('---.png', ''),
    ].join();
  });
  check('a file name is matched to a card name past case, accents, punctuation and a number in front',
    fillNames === 'true,true,true,true,true,false,false', fillNames);

  await keptTemplate();
  const fillDir = 'assets/art/smoke-fill';
  const fillSwatch = (colour) => `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300"><rect width="300" height="300" fill="${colour}"/></svg>`;
  await page.evaluate(async ({ dir, files }) => {
    const { api } = await import('/js/core/api.js');
    const c = await import('/js/core/cards.js');
    const t = await import('/js/core/templates.js');
    for (const [name, svg] of files) await api.writeText(`${dir}/${name}`, svg);
    t.setFieldText('title', '<b>Smoke</b> Drake');
    await c.addRows([
      { t: 'Smoke Élan' }, { t: 'Smoke Owned', a: `${dir}/other.svg` }, { t: 'smoke, drake' }, { t: 'Smoke Alone' },
    ], { t: 'title', a: 'art' }, (path) => ({ path }));
  }, {
    dir: fillDir,
    files: [['01-smoke-drake.svg', fillSwatch('#ff0000')], ['02-smoke-elan.svg', fillSwatch('#00ff00')],
      ['03-smoke-owned.svg', fillSwatch('#0000ff')], ['other.svg', fillSwatch('#ffff00')], ['stray.svg', fillSwatch('#00ffff')]],
  });
  await page.click('[data-card-action="pictures"]');
  await page.waitForFunction(() => document.querySelector('[data-picture$="stray.svg"]'), null, { timeout: 5000 }).catch(() => {});
  await page.selectOption('#picturesMode', 'match').catch(() => {});
  const fillState = () => page.evaluate((dir) => ({
    rows: ['01-smoke-drake', '02-smoke-elan', '03-smoke-owned', 'other', 'stray'].map((n) => {
      const row = document.querySelector(`[data-picture="${dir}/${n}.svg"]`)?.closest('.picture-row');
      return `${row?.querySelector('input').checked ? '+' : '-'}${row?.querySelector('.picture-name').textContent}`;
    }).join(' | '),
    button: document.querySelector('#modalFoot .btn.primary')?.textContent,
  }), fillDir);
  const fillFirst = await fillState();
  await page.check('#picturesReplace').catch(() => {});
  await page.check(`[data-picture="${fillDir}/03-smoke-owned.svg"]`).catch(() => {});
  const fillReplace = await fillState();
  await page.screenshot({ path: 'smoke-pictures-match.png' });
  await page.uncheck('#picturesReplace').catch(() => {});
  check('the pictures dialog says which card each picture goes on, and ticks those with one',
    fillFirst.rows === '+→ cards 1, 4 | +→ card 2 | -card 3 has other art | -no card of that name | -no card of that name' &&
      fillFirst.button === 'Place 2 pictures' &&
      fillReplace.rows.includes('+→ card 3') && fillReplace.button === 'Place 3 pictures',
    JSON.stringify({ fillFirst, fillReplace }));

  await page.click('#modalFoot .btn.primary', { timeout: 3000 }).catch(() => {});
  await page.waitForFunction(() => document.querySelector('#modalRoot').hidden, null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(300);
  // Drawn, not only recorded: the middle of the art window on every card.
  const fillDrawn = await page.evaluate(async (dir) => {
    const c = await import('/js/core/cards.js');
    const { editor, state } = window.TCGForge;
    const box = editor.findBySlot('art')[0].tcgArtBox;
    const art = c.syncActive().map((card) => (card.values.art || '-').replace(`${dir}/`, ''));
    const dirty = state.dirty;
    const seen = [];
    for (const url of await c.renderCards({ multiplier: 1 })) {
      const img = new Image();
      img.src = url;
      await img.decode();
      const canvas = Object.assign(document.createElement('canvas'), { width: img.width, height: img.height });
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const [r, g, b] = ctx.getImageData(box.left + box.width / 2, box.top + box.height / 2, 1, 1).data;
      seen.push([r, g, b].map((v) => (v > 200 ? 1 : v < 60 ? 0 : 'x')).join(''));
    }
    return { art: art.join(), dirty, seen: seen.slice(0, 4).join(' ') };
  }, fillDir).catch((err) => ({ error: err.message }));
  check('matched pictures are on their cards, cards with art keep it, and every card is drawn so',
    fillDrawn.art === '01-smoke-drake.svg,02-smoke-elan.svg,other.svg,01-smoke-drake.svg,-' && fillDrawn.dirty &&
      fillDrawn.seen === '100 010 110 100', JSON.stringify(fillDrawn));

  // Replacing art drops the old picture's framing, and leaves other cards alone.
  const fillFraming = await page.evaluate(async (dir) => {
    const c = await import('/js/core/cards.js');
    const cards = c.cardList();
    cards[1].framing = { art: { zoom: 2 } };
    cards[2].framing = { art: { zoom: 2 } };
    const done = await c.placePictures([
      { picture: `${dir}/03-smoke-owned.svg`, file: '03-smoke-owned.svg' },
      { picture: `${dir}/stray.svg`, file: 'smoke owned.svg' },
    ], { artSlot: 'art', nameSlot: 'title', replace: true });
    return { done, art: cards[2].values.art.split('/').pop(), own: cards.map((k) => (k.framing ? 'z' : '-')).join('') };
  }, fillDir).catch((err) => ({ error: err.message }));
  check('a replaced picture starts unframed, and the first of two with one name is used',
    fillFraming.done?.cards === 1 && fillFraming.art === '03-smoke-owned.svg' && fillFraming.own === '-z---',
    JSON.stringify(fillFraming));
  await keptTemplate();
  await trashAll([fillDir]);

  /* ---- recovery between two tabs (0.36.0) ------------------------------ */
  // A copy taken away by another tab's Discard is written again by the tab
  // that still holds the work, and its tooltip stops saying it is kept.
  const twinTab = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  await twinTab.goto(BASE, { waitUntil: 'networkidle' });
  await twinTab.waitForFunction(() => !!window.TCGForge?.state?.project?.templateId, null, { timeout: 15000 });
  await twinTab.waitForTimeout(800);
  const twinKept = await twinTab.evaluate(async () => {
    try {
      const r = await import('/js/core/recovery.js');
      window.TCGForge.state.project.name = 'Smoke twin tab';
      window.TCGForge.state.setDirty(true);
      return { path: await r.keepCopy() };
    } catch (err) {
      return { error: err.message };
    }
  });
  const twinForgot = await page.evaluate(async (path) => {
    const r = await import('/js/core/recovery.js');
    return r.forget(path).then(() => true, (e) => e.message);
  }, twinKept.path || '-');
  let twinBack = null;
  for (let i = 0; i < 24 && twinKept.path; i += 1) {
    await page.waitForTimeout(500);
    twinBack = await twinTab.evaluate(async (path) => {
      const { api } = await import('/js/core/api.js');
      const names = (await api.listFolder('.recovery').catch(() => [])).map((e) => e.path);
      return { there: names.includes(path), title: document.querySelector('#dirtyDot')?.title || '' };
    }, twinKept.path);
    if (twinBack.there) break;
  }
  check('a copy another tab discarded is kept again by the tab that holds the work',
    !!twinKept.path && twinForgot === true && twinBack?.there === true && /copy is kept/.test(twinBack.title),
    JSON.stringify({ twinKept, twinForgot, twinBack }));
  await twinTab.close();
  if (twinKept.path) {
    await page.evaluate(async (path) => (await import('/js/core/recovery.js')).forget(path).catch(() => {}), twinKept.path);
  }

  // The offer is read when a page starts; by the time it is pressed another
  // tab may have saved. The dialog looks again, and a copy that has gone says
  // so instead of failing with "not found".
  const staleCopies = await page.evaluate(async () => {
    const { api } = await import('/js/core/api.js');
    const p = await import('/js/core/project.js');
    const project = await p.serializeProject();
    const paths = ['.recovery/smoke-stale-a.json', '.recovery/smoke-stale-b.json'];
    for (const [i, path] of paths.entries()) {
      await api.writeJSON(path, {
        format: 'tcgforge.recovery', version: 1, savedAt: new Date(Date.now() - i * 1000).toISOString(),
        path: null, project: { ...project, name: `Smoke stale ${i ? 'B' : 'A'}` },
      });
    }
    return paths;
  });
  const staleTab = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  await staleTab.goto(BASE, { waitUntil: 'networkidle' });
  await staleTab.waitForFunction(() => !!window.TCGForge?.state?.project?.templateId, null, { timeout: 15000 });
  await staleTab.waitForTimeout(800);
  const staleNoticeBefore = await staleTab.evaluate(() => !document.querySelector('#recoveryNotice')?.hidden);
  await page.evaluate(async (path) => (await import('/js/core/recovery.js')).forget(path).catch(() => {}), staleCopies[0]);
  await staleTab.click('#recoveryNotice');
  await staleTab.waitForSelector('#recoveryList', { timeout: 5000 }).catch(() => {});
  await staleTab.waitForTimeout(300);
  const staleListed = await staleTab.evaluate(() => [...document.querySelectorAll('#recoveryList strong')].map((n) => n.textContent));
  // B goes while the dialog is up: Restore then finds nothing.
  await page.evaluate(async (path) => (await import('/js/core/recovery.js')).forget(path).catch(() => {}), staleCopies[1]);
  await staleTab.click('#recoveryRestore_0', { timeout: 3000 }).catch(() => {});
  await staleTab.waitForTimeout(800);
  const staleOffer = await staleTab.evaluate(() => ({
    status: document.querySelector('#recoveryStatus')?.textContent || '',
    rows: document.querySelectorAll('.recovery-row').length,
    notice: !document.querySelector('#recoveryNotice')?.hidden,
    name: window.TCGForge.state.project.name,
  }));
  check('the restore offer is read again when opened, and a copy gone meanwhile says so',
    staleNoticeBefore && staleListed.join() === 'Smoke stale B'
      && /no longer there/.test(staleOffer.status) && staleOffer.rows === 0 && !staleOffer.notice
      && staleOffer.name !== 'Smoke stale B',
    JSON.stringify({ staleNoticeBefore, staleListed, staleOffer }));
  await staleTab.close();
  await page.evaluate(async (paths) => {
    const r = await import('/js/core/recovery.js');
    for (const path of paths) await r.forget(path).catch(() => {});
  }, staleCopies);

  /* ---- every card in one table (0.36.0) -------------------------------- */
  const tableSetup = async () => {
    await page.evaluate(async () => {
      const t = await import('/js/core/templates.js');
      const c = await import('/js/core/cards.js');
      const { closeModal } = await import('/js/ui/dialogs.js');
      closeModal();
      const list = await t.listTemplates();
      await t.applyTemplate(await t.loadTemplateFile(list.find((x) => /classic-spell/.test(x.path)).path));
      c.resetCards();
      await c.addRows(
        [['Ember Wyrm', 'Breathes fire.'], ['ash hound', 'Fetches ash.'], ['Coal Imp', 'Small and hot.']]
          .map(([title, rules]) => ({ title, rules })),
        { title: 'title', rules: 'rules' }, () => null);
      await c.removeCard(0);
      await c.switchCard(1);
      window.TCGForge.state.setDirty(false);
      document.querySelector('#cardFilter').value = '';
      document.querySelector('#cardFilter').dispatchEvent(new Event('input'));
    });
    await page.waitForTimeout(300);
  };
  const tableFoot = (words) => page.evaluate((text) => {
    const button = [...document.querySelectorAll('#modalFoot .btn')].find((b) => b.textContent === text);
    button?.click();
    return !!button;
  }, words);
  const tableOpen = async () => {
    await page.click('[data-card-action="table"]');
    await page.waitForSelector('#cardTable', { timeout: 5000 }).catch(() => {});
  };
  const tableRead = () => page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    const { collapseIcons } = await import('/js/core/icons.js');
    c.syncActive();
    return {
      cards: c.cardList().map((card) => ({
        title: card.values.title, rules: collapseIcons(card.values.rules || ''),
        literal: card.values.rules, qty: c.qtyOf(card), notes: card.notes || '',
      })),
      active: c.activeIndex(),
      dirty: window.TCGForge.state.dirty,
      onCanvas: window.TCGForge.editor.objects().find((o) => o.tcgSlot === 'rules')?.text,
      modal: !document.querySelector('#modalRoot').hidden,
    };
  });

  await tableSetup();
  await tableOpen();
  const tableShape = await page.evaluate(() => ({
    rows: document.querySelectorAll('#cardTable tbody tr').length,
    heads: [...document.querySelectorAll('#cardTable thead .ct-sort')].map((b) => b.textContent),
    artBoxes: document.querySelectorAll('#cardTable td.ct-image input, #cardTable td.ct-image textarea').length,
    artCells: document.querySelectorAll('#cardTable td.ct-image').length,
    titles: [...document.querySelectorAll('#cardTable [data-cell="title"]')].map((n) => n.value),
    current: document.querySelector('#cardTable .ct-go.current')?.textContent,
  }));
  check('the card table shows a row per card, a column per field, and pictures read-only',
    tableShape.rows === 3 && tableShape.heads[0] === '# ▲' && tableShape.artCells === 3 && tableShape.heads.includes('Copies') && tableShape.heads.includes('Card name')
      && tableShape.heads.includes('Notes') && tableShape.artBoxes === 0
      && tableShape.titles.join('|') === 'Ember Wyrm|ash hound|Coal Imp' && tableShape.current === '2',
    JSON.stringify(tableShape));

  // Cells on the card on screen and on cards off it; an icon by name.
  await page.fill('#cardTable [data-card="2"][data-cell="title"]', 'Coal Imp Prime');
  await page.fill('#cardTable [data-card="1"][data-cell="rules"]', 'Pay {gem}: fetch.');
  await page.fill('#cardTable [data-card="0"][data-cell="qty"]', '4');
  await page.fill('#cardTable [data-card="0"][data-cell="_notes"]', 'Too strong?');
  const tableWaiting = await page.evaluate(() => ({
    changed: document.querySelectorAll('#cardTable .changed').length,
    status: document.querySelector('#cardTableStatus')?.textContent || '',
  }));
  const tableUntouched = await tableRead();
  await tableFoot('Apply');
  await page.waitForTimeout(500);
  const tableApplied = await tableRead();
  const imp = tableApplied.cards[2];
  const hound = tableApplied.cards[1];
  const wyrm = tableApplied.cards[0];
  check('table edits wait for Apply, then reach every card, the one on screen included',
    tableWaiting.changed === 4 && /4 changes waiting/.test(tableWaiting.status)
      && tableUntouched.cards[2].title === 'Coal Imp' && !tableUntouched.dirty
      && !tableApplied.modal && tableApplied.dirty
      && imp.title === 'Coal Imp Prime' && imp.rules === 'Small and hot.'
      && hound.rules === 'Pay {gem}: fetch.' && hound.literal !== 'Pay {gem}: fetch.'
      && tableApplied.onCanvas === hound.literal && hound.title === 'ash hound'
      && wyrm.qty === 4 && wyrm.notes === 'Too strong?' && wyrm.rules === 'Breathes fire.',
    JSON.stringify({ tableWaiting, before: tableUntouched.cards[2], tableApplied }));

  // Sorting orders the rows, never the cards; a third press goes back.
  await tableOpen();
  const tableOrder = () => page.evaluate(() => [...document.querySelectorAll('#cardTable tbody tr')]
    .map((row) => Number(row.dataset.row) + 1).join(''));
  const tableSorts = [];
  for (let i = 0; i < 3; i += 1) {
    await page.click('#cardTable [data-sort="title"]');
    tableSorts.push(await tableOrder());
  }
  await page.click('#cardTable [data-sort="qty"]');
  tableSorts.push(await tableOrder());
  const tableSortFocus = await page.evaluate(() => document.activeElement?.dataset?.sort || '');
  const tableAfterSort = await tableRead();
  check('sorting the table orders its rows by a field and leaves the cards in place',
    tableSorts.join(' ') === '231 132 123 231'
      && tableSortFocus === 'qty'
      && tableAfterSort.cards.map((c) => c.title).join('|') === 'Ember Wyrm|ash hound|Coal Imp Prime',
    JSON.stringify({ tableSorts, tableSortFocus }));

  // A change not applied is dropped only on a second Close.
  await page.fill('#cardTable [data-card="0"][data-cell="title"]', 'Ember Wyrm Typo');
  await tableFoot('Close');
  await page.waitForTimeout(200);
  const tableStillOpen = await page.evaluate(() => !document.querySelector('#modalRoot').hidden);
  await tableFoot('Close');
  await page.waitForTimeout(300);
  const tableDropped = await tableRead();
  check('closing the table with changes not applied asks once, then drops them',
    tableStillOpen && !tableDropped.modal && tableDropped.cards[0].title === 'Ember Wyrm',
    JSON.stringify({ tableStillOpen, title: tableDropped.cards[0].title }));

  // The strip filter narrows the table; a number goes to that card.
  await page.fill('#cardFilter', 'imp');
  await page.waitForTimeout(200);
  await page.$eval('#cardFilter', (n) => n.blur());
  await tableOpen();
  const tableFiltered = await page.evaluate(() => ({
    rows: [...document.querySelectorAll('#cardTable tbody tr')].map((row) => row.dataset.row).join(),
    status: document.querySelector('#cardTableStatus')?.textContent || '',
  }));
  await page.click('#cardTable .ct-go[data-card="2"]');
  await page.waitForTimeout(600);
  const tableWent = await tableRead();
  await page.fill('#cardFilter', '');
  await page.$eval('#cardFilter', (n) => n.blur());
  check('the table shows only the cards the strip filter matches, and a number goes to its card',
    tableFiltered.rows === '2' && /1 of 3 cards/.test(tableFiltered.status)
      && !tableWent.modal && tableWent.active === 2,
    JSON.stringify({ tableFiltered, active: tableWent.active }));

  // A project saved and opened again keeps what the table wrote.
  const tableSaved = await page.evaluate(async () => {
    try {
      const p = await import('/js/core/project.js');
      const c = await import('/js/core/cards.js');
      const { collapseIcons } = await import('/js/core/icons.js');
      await p.saveProject({ name: 'Smoke table', path: 'projects/smoke-table.json' });
      await p.openProjectPath('projects/smoke-table.json');
      c.syncActive();
      return c.cardList().map((card) => [card.values.title, collapseIcons(card.values.rules || ''), c.qtyOf(card), card.notes || '']);
    } catch (err) {
      return { error: err.message };
    }
  });
  check('what the table wrote survives a save and reopen',
    JSON.stringify(tableSaved) === JSON.stringify([
      ['Ember Wyrm', 'Breathes fire.', 4, 'Too strong?'],
      ['ash hound', 'Pay {gem}: fetch.', 1, ''],
      ['Coal Imp Prime', 'Small and hot.', 1, ''],
    ]), JSON.stringify(tableSaved));
  await page.evaluate(async () => {
    const { api } = await import('/js/core/api.js');
    for (const path of ['projects/smoke-table.json', 'projects/smoke-table.json.bak']) await api.trash(path).catch(() => {});
  });
  await tableSetup();

  /* ---- 0.37.0: reserved columns, repeated ids, a lost folder, odd requests */
  // A field slot named `_id` shared its key with the table's id column, so an
  // edit to that card was looked for under the field's words and dropped.
  const reservedEdit = await page.evaluate(async () => {
    const rules = window.TCGForge.editor.objects().find((o) => o.tcgSlot === 'rules');
    rules.set('tcgSlot', '_id');
    return !!rules;
  });
  await tableOpen();
  await page.fill('#cardTable [data-card="0"][data-cell="title"]', 'Ember Wyrm Reborn');
  await tableFoot('Apply');
  await page.waitForTimeout(600);
  const reservedAfter = await page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    c.syncActive();
    const table = await c.cardsTable();
    return {
      title: c.cardList()[0].values.title,
      ids: table.rows.map((row) => row._id === c.cardList()[table.rows.indexOf(row)].id),
      status: document.querySelector('#cardTableStatus')?.textContent || '',
    };
  });
  await tableFoot('Close');
  await tableFoot('Close');
  check('a field slot named _id does not take the table\'s id column, and an edit reaches its card',
    reservedEdit && reservedAfter.title === 'Ember Wyrm Reborn' && reservedAfter.ids.every(Boolean),
    JSON.stringify(reservedAfter));
  await tableSetup();

  // A project file that repeats a card id: every edit by id landed on the
  // last card with it. Each card now gets an id of its own when read.
  const repeatedIds = await page.evaluate(async () => {
    try {
      const p = await import('/js/core/project.js');
      const c = await import('/js/core/cards.js');
      const data = await p.serializeProject();
      data.cards.forEach((card) => { card.id = 'card_twice'; });
      await p.openProjectData(data, { path: null });
      const ids = c.cardList().map((card) => card.id);
      await c.editCards([{ id: ids[0], values: { title: 'First, renamed' } }]);
      c.syncActive();
      return { ids, titles: c.cardList().map((card) => card.values.title) };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a project that repeats a card id gives each card its own, and the table edits the right one',
    repeatedIds.ids?.length === 3 && new Set(repeatedIds.ids).size === 3 && repeatedIds.ids[0] === 'card_twice'
      && repeatedIds.titles?.join('|') === 'First, renamed|ash hound|Coal Imp',
    JSON.stringify(repeatedIds));
  await tableSetup();

  // The whole .recovery folder taken away: the listing answered 404, the
  // check gave up, and the tab went on saying its copy was kept.
  const lostTab = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  await lostTab.goto(BASE, { waitUntil: 'networkidle' });
  await lostTab.waitForFunction(() => !!window.TCGForge?.state?.project?.templateId, null, { timeout: 15000 });
  await lostTab.waitForTimeout(800);
  const lostKept = await lostTab.evaluate(async () => {
    const r = await import('/js/core/recovery.js');
    window.TCGForge.state.project.name = 'Smoke lost folder';
    window.TCGForge.state.setDirty(true);
    return { path: await r.keepCopy(), workspace: window.TCGForge.api.info?.workspace };
  });
  const keptDir = lostKept.workspace ? path.join(lostKept.workspace, '.recovery') : null;
  const awayDir = keptDir ? `${keptDir}-smoke-away` : null;
  let lostBack = null;
  if (keptDir && lostKept.path && fs.existsSync(keptDir)) {
    fs.renameSync(keptDir, awayDir);
    for (let i = 0; i < 40; i += 1) {
      await lostTab.waitForTimeout(500);
      lostBack = { there: fs.existsSync(path.join(lostKept.workspace, lostKept.path)) };
      if (lostBack.there) break;
    }
  }
  await lostTab.evaluate(async (p) => (await import('/js/core/recovery.js')).forget(p).catch(() => {}), lostKept.path || '-');
  await lostTab.close();
  if (awayDir && fs.existsSync(awayDir)) {
    fs.mkdirSync(keptDir, { recursive: true });
    for (const name of fs.readdirSync(awayDir)) {
      if (name !== path.basename(lostKept.path)) fs.renameSync(path.join(awayDir, name), path.join(keptDir, name));
      else fs.rmSync(path.join(awayDir, name));
    }
    fs.rmdirSync(awayDir);
  }
  check('a tab writes its copy again when the whole .recovery folder was taken away',
    !!lostKept.path && lostBack?.there === true, JSON.stringify({ lostKept, lostBack }));

  // Requests no page of ours sends: a list where a path goes, a number for a
  // file name, a folder named as a file, and a workspace folder to the bin.
  const oddPost = (route, body) => rawRequest({
    method: 'POST', path: `/api/${route}`, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }).then((res) => res.status);
  const odd = {
    writeList: await oddPost('write', { path: ['a'], content: 'x' }),
    trashNumber: await oddPost('trash', { path: 123 }),
    uploadNumber: await oddPost('upload', { category: 'art', filename: 123, data: 'data:image/png;base64,AAAA' }),
    uploadData: await oddPost('upload', { category: 'art', filename: 'a.png', data: 5 }),
    writeSlash: await oddPost('write', { path: 'exports/smoke-slash.txt/', content: 'x' }),
    trashExports: await oddPost('trash', { path: 'exports' }),
    trashBin: await oddPost('trash', { path: '.trash' }),
  };
  const exportsKept = await page.evaluate(async () => {
    const { api } = await import('/js/core/api.js');
    return api.listFolder('exports').then(() => true, () => false);
  });
  check('odd requests are refused with 400, and workspace folders stay out of the bin',
    Object.values(odd).every((status) => status === 400) && exportsKept, JSON.stringify({ odd, exportsKept }));

  /* ---- 0.37.0: copy style, paste style -------------------------------- */
  const styleSetup = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const title = editor.objects().find((o) => o.tcgSlot === 'title');
    const rules = editor.objects().find((o) => o.tcgSlot === 'rules');
    const effects = await import('/js/core/effects.js');
    title.set({ fontFamily: 'serif', fontWeight: 'bold', charSpacing: 80, stroke: '#112233', strokeWidth: 2 });
    effects.setGradientFill(title, { type: 'linear', from: '#ff0000', to: '#0000ff', angle: 0 });
    effects.setShadow(title, { color: '#00ff00', blur: 6, x: 2, y: 3 });
    editor.touch();
    await window.TCGForge.history.settled?.();
    editor.select(title);
    return {
      rules: { left: rules.left, top: rules.top, width: rules.width, text: rules.text, fill: rules.fill, fitSize: rules.tcgFitSize },
      titleSize: title.fontSize,
    };
  });
  await page.waitForTimeout(600);
  await page.click('#pCopyStyle');
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.select(editor.objects().find((o) => o.tcgSlot === 'rules'));
  });
  await page.keyboard.press('Control+Alt+KeyV');
  await page.waitForTimeout(600);
  const pasted = await page.evaluate(() => {
    const rules = window.TCGForge.editor.objects().find((o) => o.tcgSlot === 'rules');
    return {
      font: rules.fontFamily, weight: rules.fontWeight, spacing: rules.charSpacing,
      stroke: rules.stroke, strokeWidth: rules.strokeWidth, shadow: rules.shadow?.color,
      gradient: rules.fill?.type, stops: rules.fill?.colorStops?.map((s) => s.color).join(),
      // A gradient laid across the box it now fills, not the one it came from.
      across: rules.fill?.coords ? Math.round(rules.fill.coords.x2 - rules.fill.coords.x1) : null,
      width: rules.width, fitSize: rules.tcgFitSize, fontSize: rules.fontSize,
      left: rules.left, top: rules.top, text: rules.text,
      hint: document.querySelector('#pStyleHint')?.textContent || '',
    };
  });
  check('paste style gives a layer another\'s fill, outline, shadow and typeface, and leaves its place, size and words',
    pasted.font === 'serif' && pasted.weight === 'bold' && pasted.spacing === 80 && pasted.stroke === '#112233'
      && pasted.strokeWidth === 2 && pasted.shadow === '#00ff00' && pasted.gradient === 'linear'
      && /ff0000/i.test(pasted.stops) && pasted.across === Math.round(pasted.width)
      // Each text box keeps the size it was given for its own words.
      && styleSetup.titleSize !== styleSetup.rules.fitSize
      && pasted.fitSize === styleSetup.rules.fitSize && pasted.fontSize <= pasted.fitSize
      && pasted.left === styleSetup.rules.left && pasted.top === styleSetup.rules.top
      && pasted.text === styleSetup.rules.text && /Holding the style of/.test(pasted.hint),
    JSON.stringify({ pasted, styleSetup }));

  // One paste is one undo step; it takes the whole style back at once.
  const styleUndo = await page.evaluate(async () => {
    const { history, editor } = window.TCGForge;
    await new Promise((r) => setTimeout(r, 700));
    history.undo();
    await history.settled?.();
    await new Promise((r) => setTimeout(r, 400));
    const rules = editor.objects().find((o) => o.tcgSlot === 'rules');
    const title = editor.objects().find((o) => o.tcgSlot === 'title');
    return {
      font: rules.fontFamily, shadow: !!rules.shadow, stroke: rules.stroke || null, fill: rules.fill,
      titleFont: title.fontFamily, titleShadow: title.shadow?.color,
    };
  });
  // Only the paste: the source layer's own styling, the step before, stays.
  check('a paste of a style is undone in one step',
    styleUndo.font !== 'serif' && !styleUndo.shadow && !styleUndo.stroke
      && styleUndo.titleFont === 'serif' && styleUndo.titleShadow === '#00ff00'
      && JSON.stringify(styleUndo.fill) === JSON.stringify(styleSetup.rules.fill),
    JSON.stringify(styleUndo));

  // A shape takes what a shape has from a text's style, and a style is one
  // layer's: two selected cannot be copied from. Ctrl+Alt+C in a text box
  // is AltGr on many keyboards and stays the box's.
  const styleKinds = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const ls = await import('/js/core/layerStyle.js');
    const title = editor.objects().find((o) => o.tcgSlot === 'title');
    const frame = editor.objects().find((o) => o.type === 'rect' && o.tcgSlot !== 'art');
    editor.select([title, frame]);
    const fromTwo = ls.copyStyle();
    const copyDisabled = document.querySelector('#pCopyStyle').disabled
      || document.querySelector('#pCopyStyle').getAttribute('aria-disabled') === 'true';
    editor.select(title);
    ls.copyStyle();
    editor.select(frame);
    const count = ls.pasteStyle();
    return {
      fromTwo, copyDisabled, count,
      frameFont: frame.fontFamily ?? null, frameShadow: frame.shadow?.color, frameGradient: frame.fill?.type,
    };
  });
  await page.evaluate(() => window.TCGForge.editor.select(window.TCGForge.editor.objects().find((o) => o.tcgSlot === 'rules')));
  await page.waitForTimeout(200);
  const heldBefore = await page.evaluate(async () => (await import('/js/core/layerStyle.js')).copiedStyle()?.from);
  await page.focus('#pName');
  await page.keyboard.press('Control+Alt+KeyC');
  const heldAfter = await page.evaluate(async () => (await import('/js/core/layerStyle.js')).copiedStyle()?.from);
  await page.$eval('#pName', (n) => n.blur());
  check('a shape takes a shape\'s share of a text style, and copying needs exactly one layer',
    styleKinds.fromTwo === null && styleKinds.copyDisabled && styleKinds.count === 1
      && styleKinds.frameFont === null && styleKinds.frameShadow === '#00ff00' && styleKinds.frameGradient === 'linear'
      && heldBefore && heldBefore === heldAfter,
    JSON.stringify({ styleKinds, heldBefore, heldAfter }));
  await tableSetup();

  /* ---- 0.38.0: copies typed wrong, art in a selection, a card's gradient */
  // A number box reads '' while it holds a half-typed 'e' or '-'; the table
  // took that as a change and Apply made the card's copies 1.
  await page.evaluate(async () => (await import('/js/core/cards.js')).setCardQty(0, 3));
  await tableOpen();
  await page.click('#cardTable [data-card="0"][data-cell="qty"]');
  await page.keyboard.press('End');
  await page.keyboard.type('e');
  const badQtyStatus = await page.$eval('#cardTableStatus', (n) => n.textContent);
  const badQtyInvalid = await page.$eval('#cardTable [data-card="0"][data-cell="qty"]', (n) => n.getAttribute('aria-invalid'));
  await page.keyboard.press('Control+Enter');
  await page.waitForTimeout(400);
  const badQtyAfter = await page.evaluate(async () => (await import('/js/core/cards.js')).cardList()[0].qty);
  await tableFoot('Close');
  check('a Copies box holding no number is no change, and Apply leaves the card\'s copies alone',
    badQtyAfter === 3 && badQtyInvalid === 'true' && /Nothing changed yet/.test(badQtyStatus) && /not a number/.test(badQtyStatus),
    JSON.stringify({ badQtyAfter, badQtyInvalid, badQtyStatus }));
  await tableSetup();

  // Inside a multi-layer selection a layer's centre point is the card's but
  // its position is the selection's: art put back by one through the other
  // left its window, and Zoom read untouched art as moved and moved it.
  const inSelection = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const c = await import('/js/core/cards.js');
    const ls = await import('/js/core/layerStyle.js');
    const fx = await import('/js/core/effects.js');
    await t.setFieldImage('art', '/files/assets/backgrounds/starfield.svg', { assetPath: 'assets/backgrounds/starfield.svg' });
    await c.settled();
    const art = () => editor.findBySlot('art')[0];
    const title = editor.objects().find((o) => o.tcgSlot === 'title');
    const at = () => {
      editor.canvas.discardActiveObject();
      const p = art().getCenterPoint();
      return `${Math.round(p.x)},${Math.round(p.y)}`;
    };
    const before = at();
    editor.select(editor.objects().find((o) => o.tcgName === 'Cost gem'));
    ls.copyStyle();
    editor.select([art(), title]);
    const framingInSelection = JSON.stringify(t.readFraming(art()));
    ls.pasteStyle();
    const afterPaste = at();
    editor.select([art(), title]);
    fx.setStroke(art(), { width: 5 });
    const afterStroke = at();
    return { before, framingInSelection, afterPaste, afterStroke, art: c.ownChanges().art };
  });
  check('art in a multi-layer selection keeps its window through paste style and outline width, and reads as unframed',
    inSelection.afterPaste === inSelection.before && inSelection.afterStroke === inSelection.before
      && inSelection.framingInSelection === 'null' && inSelection.art === 0,
    JSON.stringify(inSelection));
  await page.keyboard.press('Escape');
  await tableSetup();

  // A card's own layer kept its fill only as a colour string, so a gradient
  // set on it (by the panel or by paste style) went on the next switch.
  const ownGradient = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const fx = await import('/js/core/effects.js');
    const p = await import('/js/core/project.js');
    const plate = () => editor.objects().find((o) => o.tcgName === 'Text panel');
    c.setOverride(plate(), true);
    fx.paintFill(plate(), { type: 'linear', angle: 90, colorStops: [{ offset: 0, color: '#ff0000' }, { offset: 1, color: '#00ff00' }] });
    editor.touch();
    await c.switchCard(0);
    const other = typeof plate().fill === 'string' ? 'solid' : plate().fill?.type;
    await c.switchCard(1);
    const back = plate().fill;
    const saved = (await p.serializeProject()).cards[1].overrides || {};
    const kept = Object.values(saved).map((patch) => patch.fill?.colorStops?.[0]?.color).filter(Boolean);
    return { other, back: back?.type, first: back?.colorStops?.[0]?.color, kept };
  });
  check('a gradient on a card\'s own layer is kept through a switch and in the saved file, and not given to other cards',
    ownGradient.other === 'solid' && ownGradient.back === 'linear' && ownGradient.first === '#ff0000'
      && ownGradient.kept.includes('#ff0000'),
    JSON.stringify(ownGradient));
  await tableSetup();

  // An overwriting export onto a name that is a folder failed half-way: 500.
  const exportOverFolder = await page.evaluate(async () => {
    const post = (body) => fetch('/api/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    await post({ filename: 'x.png', data: 'aGk=', folder: 'smoke-in-the-way' });
    const res = await post({ filename: 'smoke-in-the-way', data: 'aGk=', overwrite: true });
    await fetch('/api/trash', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'exports/smoke-in-the-way' }) });
    return { status: res.status, error: (await res.json()).error || '' };
  });
  check('an export that would overwrite a folder is refused with 400, not a 500',
    exportOverFolder.status === 400 && /folder/.test(exportOverFolder.error), JSON.stringify(exportOverFolder));

  /* ---- 0.38.0: deleted cards come back -------------------------------- */
  // Delete through the strip, then bring the card back through Deleted…: it
  // returns to its old place with its words, copies, notes, own layer
  // changes and id, and the keyboard lands on it.
  const binBefore = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    c.setCardQty(1, 4);
    c.setCardNotes(1, 'too strong at 3');
    c.setOverride(editor.objects().find((o) => o.tcgName === 'Text panel'), true);
    editor.objects().find((o) => o.tcgName === 'Text panel').set('opacity', 0.4);
    editor.touch();
    c.syncActive();
    const card = c.cardList()[1];
    return { id: card.id, binned: c.deletedCards().length, count: c.cardList().length };
  });
  await page.click('[data-card-action="delete"]');
  await page.waitForTimeout(200);
  await tableFoot('Delete card');
  await page.waitForTimeout(600);
  const binShown = await page.evaluate(() => ({
    hidden: document.querySelector('#cardsDeleted').hidden,
    text: document.querySelector('#cardsDeleted').textContent,
    count: window.TCGForge.state.project.cards.length,
  }));
  await page.click('#cardsDeleted');
  await page.waitForTimeout(200);
  const binRows = await page.$$eval('#deletedList .deleted-row', (rows) => rows.map((r) => r.textContent));
  await page.focus('#deletedRestore_0');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(800);
  const binAfter = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const card = c.cardList()[1];
    return {
      active: c.activeIndex(), count: c.cardList().length, id: card.id, title: card.values.title,
      qty: card.qty, notes: c.notesOf(card), own: c.ownChanges(1).layers,
      opacity: editor.objects().find((o) => o.tcgName === 'Text panel').opacity,
      binned: c.deletedCards().length,
      focus: document.activeElement?.classList.contains('card-tile') && document.activeElement.classList.contains('active'),
      dirty: window.TCGForge.state.dirty,
    };
  });
  check('a deleted card comes back from Deleted… in its old place with everything it had, and the keyboard lands on it',
    !binShown.hidden && binShown.text === `Deleted (${binBefore.binned + 1})…` && binShown.count === 2
      && binRows.length === binBefore.binned + 1 && /ash hound/i.test(binRows[0]) && /Was card 2/.test(binRows[0])
      && binAfter.active === 1 && binAfter.count === 3 && binAfter.id === binBefore.id && /ash hound/i.test(binAfter.title)
      && binAfter.qty === 4 && binAfter.notes === 'too strong at 3' && binAfter.own === 1 && binAfter.opacity === 0.4
      && binAfter.binned === binBefore.binned && binAfter.focus && binAfter.dirty,
    JSON.stringify({ binBefore, binShown, binRows, binAfter }));
  await tableSetup();

  // A card brought back before the one on screen moves it along; the card on
  // screen must still be saved into its own record, words typed and all.
  const binBeforeActive = await page.evaluate(async () => {
    const t = await import('/js/core/templates.js');
    const c = await import('/js/core/cards.js');
    await c.switchCard(2);
    await c.removeCard(0);
    t.setFieldText('title', 'Coal Imp, typed');
    const binned = c.deletedCards().length;
    const id = c.deletedCards()[0].id;
    const at = await c.restoreCard(id);
    await c.switchCard(0);
    return { at, titles: c.cardList().map((card) => card.values.title), bin: binned - c.deletedCards().length };
  });
  check('a card restored before the one on screen does not overwrite it',
    binBeforeActive.at === 0 && binBeforeActive.bin === 1
      && JSON.stringify(binBeforeActive.titles) === JSON.stringify(['Ember Wyrm', 'ash hound', 'Coal Imp, typed']),
    JSON.stringify(binBeforeActive));
  await tableSetup();

  // The bin belongs to the project it was filled in: another project opened
  // cannot take a card from it, and the button goes.
  const binOtherProject = await page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    const p = await import('/js/core/project.js');
    await c.removeCard(2);
    const before = c.deletedCards().length;
    const id = c.deletedCards()[0]?.id;
    await p.newProject();
    await c.settled();
    await new Promise((r) => setTimeout(r, 200));
    return { before, after: c.deletedCards().length, restored: await c.restoreCard(id), hidden: document.querySelector('#cardsDeleted').hidden };
  });
  check('deleted cards stay with their project: another one opened has an empty bin and cannot restore them',
    binOtherProject.before >= 1 && binOtherProject.after === 0 && binOtherProject.restored === null && binOtherProject.hidden,
    JSON.stringify(binOtherProject));
  await tableSetup();

  /* ---- 0.39.0: choice fields, replace into a selection, style keys ---- */
  // A picture replaced while the user picked up another layer: its window
  // is in card pixels and its position in the selection's, and the picture
  // landed half a card away.
  await tableSetup();
  await page.route('**/api/upload*', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    await route.continue();
  });
  await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const image = await editor.addImage('/files/assets/backgrounds/abyss.svg', {});
    image.set({ left: 60, top: 80, scaleX: 0.3, scaleY: 0.3 });
    image.setCoords();
    editor.select([image]);
    window.__replaceImage = image;
    window.__replaceBefore = image.getCenterPoint();
  });
  await page.waitForTimeout(200);
  const [replaceChooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null),
    page.click('[data-action="img-replace"]'),
  ]);
  await replaceChooser?.setFiles({
    name: 'smoke-replace-in-selection.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#c03"/></svg>'),
  });
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.select([window.__replaceImage, editor.objects().find((o) => o.tcgSlot === 'title')]);
  });
  await page.waitForTimeout(2500);
  await page.unroute('**/api/upload*');
  const replacedInSelection = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const { api } = await import('/js/core/api.js');
    editor.canvas.discardActiveObject();
    const image = window.__replaceImage;
    const after = image.getCenterPoint();
    const asset = image.tcgAsset;
    if (/smoke-replace-in-selection/.test(asset || '')) await api.trash(asset).catch(() => {});
    editor.remove(image);
    return { asset, moved: Math.round(Math.hypot(after.x - window.__replaceBefore.x, after.y - window.__replaceBefore.y)) };
  });
  check('a picture replaced while another layer joins the selection stays where it was',
    /smoke-replace-in-selection/.test(replacedInSelection.asset || '') && replacedInSelection.moved <= 2,
    JSON.stringify(replacedInSelection));

  // Ctrl+Alt+V is the card's on a tick box or a list, as Ctrl+Z is; only a
  // text box keeps it, for AltGr.
  const styleKeyTargets = {};
  await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const ls = await import('/js/core/layerStyle.js');
    editor.insert('rect');
    const from = editor.objects().at(-1);
    from.set({ opacity: 0.3 });
    editor.select([from]);
    ls.copyStyle();
    editor.insert('rect');
    window.__styleTarget = editor.objects().at(-1);
    editor.select([window.__styleTarget]);
    window.__styleFrom = from;
  });
  await page.waitForTimeout(300);
  for (const id of ['pFlipX', 'pBlend', 'pName']) {
    await page.evaluate((which) => {
      window.__styleTarget.set('opacity', 1);
      document.getElementById(which).focus();
    }, id);
    await page.keyboard.press('Control+Alt+KeyV');
    styleKeyTargets[id] = await page.evaluate(() => window.__styleTarget.opacity);
  }
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    document.activeElement?.blur?.();
    editor.remove(window.__styleTarget);
    editor.remove(window.__styleFrom);
  });
  check('Ctrl+Alt+V pastes a style with the focus on a tick box or a list, but not in a text box',
    styleKeyTargets.pFlipX === 0.3 && styleKeyTargets.pBlend === 0.3 && styleKeyTargets.pName === 1,
    JSON.stringify(styleKeyTargets));
  await tableSetup();

  // Choices typed in Properties make the field a list in Card Fields; words
  // not on the list are kept and marked; a pick is written to the card, the
  // list is saved with the layout and offered on every card.
  await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    t.setFieldText('type', 'Creature — Dragon');
    editor.select(editor.objects().find((o) => o.tcgSlot === 'type'));
  });
  await page.waitForTimeout(200);
  await page.click('#pChoices');
  await page.keyboard.type('Instant\n  Sorcery \n\nInstant\nCreature');
  await page.waitForTimeout(300);
  const choiceTyped = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const list = document.querySelector('#ff_type');
    return {
      stored: editor.objects().find((o) => o.tcgSlot === 'type').tcgChoices,
      box: document.querySelector('#pChoices').value,
      tag: list?.tagName,
      options: [...(list?.options || [])].map((o) => o.textContent),
      shown: list?.value,
      canvas: editor.objects().find((o) => o.tcgSlot === 'type').text,
    };
  });
  await page.selectOption('#ff_type', 'Sorcery');
  await page.waitForTimeout(300);
  const choicePicked = await page.evaluate(async () => {
    const { editor, state } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const p = await import('/js/core/project.js');
    const canvas = editor.objects().find((o) => o.tcgSlot === 'type').text;
    const dirty = state.dirty;
    await c.switchCard(0);
    await c.settled();
    const other = { tag: document.querySelector('#ff_type')?.tagName, shown: document.querySelector('#ff_type')?.value };
    await c.switchCard(1);
    await c.settled();
    const back = document.querySelector('#ff_type')?.value;
    const saved = await p.serializeProject({ embed: false });
    const layer = JSON.stringify(saved).match(/"tcgChoices":\[[^\]]*\]/)?.[0];
    await p.applyProject(saved);
    await c.settled();
    await new Promise((resolve) => setTimeout(resolve, 300));
    return {
      canvas, dirty, other, back, layer,
      reloaded: editor.objects().find((o) => o.tcgSlot === 'type')?.tcgChoices,
      reloadedTag: document.querySelector('#ff_type')?.tagName,
    };
  });
  check('choices typed in Properties turn the field into a list, and words not on it are kept and marked',
    JSON.stringify(choiceTyped.stored) === '["Instant","Sorcery","Creature"]'
      && choiceTyped.box === 'Instant\n  Sorcery \n\nInstant\nCreature'
      && choiceTyped.tag === 'SELECT' && choiceTyped.canvas === 'Creature — Dragon' && choiceTyped.shown === choiceTyped.canvas
      && JSON.stringify(choiceTyped.options) === JSON.stringify(['(empty)', 'Instant', 'Sorcery', 'Creature', `${choiceTyped.canvas} (not in the list)`]),
    JSON.stringify(choiceTyped));
  check('a choice picked in Card Fields is the card\'s words, and the list is saved with the layout for every card',
    choicePicked.canvas === 'Sorcery' && choicePicked.dirty && choicePicked.other.tag === 'SELECT'
      && choicePicked.back === 'Sorcery' && choicePicked.layer === '"tcgChoices":["Instant","Sorcery","Creature"]'
      && JSON.stringify(choicePicked.reloaded) === '["Instant","Sorcery","Creature"]' && choicePicked.reloadedTag === 'SELECT',
    JSON.stringify(choicePicked));

  // The layer draws icons and, when set to, capitals; the record may hold
  // `{gem}`. Both are the same choice, not words off the list.
  const choiceDrawn = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const layer = editor.objects().find((o) => o.tcgSlot === 'type');
    layer.set({ tcgChoices: ['Rare {gem}', 'Common'], tcgUppercase: true });
    t.setFieldText('type', 'Rare {gem}');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const list = document.querySelector('#ff_type');
    const result = {
      text: layer.text, match: t.matchChoice('type', layer.text),
      shown: list?.value, stray: [...(list?.options || [])].some((o) => /not in the list/.test(o.textContent)),
    };
    layer.set({ tcgUppercase: false });
    return result;
  });
  check('a choice drawn in capitals with its icon still reads as that choice',
    choiceDrawn.text !== 'Rare {gem}' && choiceDrawn.match === 'Rare {gem}' && choiceDrawn.shown === 'Rare {gem}' && !choiceDrawn.stray,
    JSON.stringify(choiceDrawn));

  // The table offers the same list, and Apply writes the pick to that card.
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.objects().find((o) => o.tcgSlot === 'type').set({ tcgChoices: ['Instant', 'Sorcery', 'Creature'] });
    editor.touch();
  });
  await page.waitForTimeout(300);
  await tableOpen();
  const tableChoiceTag = await page.$eval('#cardTable [data-card="0"][data-cell="type"]', (n) => n.tagName).catch(() => null);
  await page.selectOption('#cardTable [data-card="0"][data-cell="type"]', 'Instant').catch(() => {});
  await page.focus('#cardTable [data-card="0"][data-cell="type"]').catch(() => {});
  await page.keyboard.press('Control+Enter');
  await page.waitForTimeout(400);
  await tableFoot('Close');
  const tableChoice = await page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    c.syncActive();
    return c.cardList().map((card) => card.values.type);
  });
  check('the card table offers a field\'s choices as a list, and Apply writes the pick',
    tableChoiceTag === 'SELECT' && tableChoice[0] === 'Instant' && tableChoice[1] !== 'Instant',
    JSON.stringify({ tableChoiceTag, tableChoice }));

  // The Choices box follows the selection even while it has the focus (a
  // canvas click moves the selection before the box blurs); the value box
  // of a rule on the field suggests its choices.
  const choicesFollow = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const type = editor.objects().find((o) => o.tcgSlot === 'type');
    const title = editor.objects().find((o) => o.tcgSlot === 'title');
    const gem = editor.objects().find((o) => o.tcgName === 'Cost gem');
    editor.select(type);
    await new Promise((resolve) => setTimeout(resolve, 100));
    document.querySelector('#pChoices').focus();
    editor.select(title);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const box = document.querySelector('#pChoices').value;
    const titleChoices = title.tcgChoices;
    gem.set('tcgShowIf', 'type=Instant');
    editor.select(gem);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const suggested = [...document.querySelectorAll('#pShowIfChoices option')].map((o) => o.value);
    gem.set('tcgShowIf', undefined);
    gem.set('visible', true);
    document.activeElement?.blur?.();
    return { box, titleChoices, suggested };
  });
  check('the Choices box shows the newly selected layer\'s list, and a rule\'s value box suggests the field\'s choices',
    choicesFollow.box === '' && choicesFollow.titleChoices === undefined
      && JSON.stringify(choicesFollow.suggested) === '["Instant","Sorcery","Creature"]',
    JSON.stringify(choicesFollow));
  await tableSetup();

  /* ---- 0.40.0: the bin and New, template fields, layers not printed ---- */
  // A restore, an added card or a delete waiting on a slow picture: a New
  // pressed meanwhile waited on the same settle and ran between the card
  // going into the list and the switch that shows it. The card went nowhere,
  // the bin lost it, and the blank project came up unsaved.
  await tableSetup();
  const binRaces = await page.evaluate(async () => {
    const { state } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const p = await import('/js/core/project.js');
    const slow = () => c.placeArt(() => new Promise((resolve) => setTimeout(resolve, 500)));
    const out = {};
    try {
      await c.removeCard(1);
      const id = c.deletedCards()[0]?.id;
      let placing = slow();
      const restoring = c.restoreCard(id);
      await new Promise((resolve) => setTimeout(resolve, 100));
      let fresh = p.newProject({});
      await placing; out.restored = await restoring; await fresh;
      while (!c.isSettled()) await c.settled();
      out.restoreDirty = state.dirty;
      out.restoreCards = c.cardList().length;

      await p.newProject({});
      placing = slow();
      const adding = c.addCard();
      await new Promise((resolve) => setTimeout(resolve, 100));
      fresh = p.newProject({});
      await placing; await adding; await fresh;
      while (!c.isSettled()) await c.settled();
      out.addDirty = state.dirty;
      out.addCards = c.cardList().length;

      await c.addCard();
      state.setDirty(false);
      placing = slow();
      const removing = c.removeCard(1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      fresh = p.newProject({});
      await placing; out.removed = await removing; await fresh;
      while (!c.isSettled()) await c.settled();
      out.removeDirty = state.dirty;
      out.removeBin = c.deletedCards().length;
    } catch (err) {
      out.error = err.message;
    }
    return out;
  });
  check('a card restored, added or deleted while New waits stays in its own project, and New starts clean',
    !binRaces.error && binRaces.restoreDirty === false && binRaces.restoreCards === 1
      && binRaces.addDirty === false && binRaces.addCards === 1
      && binRaces.removeDirty === false && binRaces.removeBin === 0,
    JSON.stringify(binRaces));
  await tableSetup();

  // Save as template rebuilt every field from the canvas: the labels became
  // the slot names, the order the stacking order, the rules box a one-line
  // field, and the card's words its placeholders.
  const savedFields = await page.evaluate(async () => {
    try {
      const t = await import('/js/core/templates.js');
      t.setFieldText('rules', 'Draw a card.');
      const declared = window.TCGForge.state.project.fields.map((f) => `${f.id}:${f.label}:${f.type}`);
      const built = t.buildTemplate({ name: 'Smoke Fields' });
      return {
        declared,
        saved: built.fields.map((f) => `${f.id}:${f.label}:${f.type}`),
        placeholders: built.fields.map((f) => f.placeholder || '').join(''),
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a layout saved as a template keeps its fields\' labels, kinds and order',
    !savedFields.error && savedFields.declared.length > 4
      && JSON.stringify(savedFields.saved) === JSON.stringify(savedFields.declared)
      && savedFields.saved.includes('rules:Rules text:multiline')
      && !/Draw a card|Ember|ash hound/.test(savedFields.placeholders),
    JSON.stringify(savedFields));

  // A slot renamed in Properties lost its field's label and place: the
  // declared entry still named the old slot.
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.select(editor.objects().find((o) => o.tcgSlot === 'type'));
  });
  await page.waitForTimeout(200);
  const renameLabelBefore = await page.evaluate(() =>
    [...document.querySelectorAll('#fieldForm [id^="ff_"]')].map((n) => n.id).join(' '));
  await page.click('#pSlot', { clickCount: 3 });
  await page.keyboard.type('kind');
  await page.waitForTimeout(500);
  const renamedField = await page.evaluate(() => {
    const ids = [...document.querySelectorAll('#fieldForm [id^="ff_"]')].map((n) => n.id).join(' ');
    const label = document.querySelector('label[for="ff_kind"]')?.textContent;
    return { ids, label };
  });
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(600);
  const renameUndone = await page.evaluate(() => ({
    ids: [...document.querySelectorAll('#fieldForm [id^="ff_"]')].map((n) => n.id).join(' '),
    label: document.querySelector('label[for="ff_type"]')?.textContent,
  }));
  check('a slot renamed in Properties keeps its field\'s label and place, and an undo brings back the old name\'s',
    renamedField.ids === renameLabelBefore.replace('ff_type', 'ff_kind') && /^Type line/.test(renamedField.label || '')
      && renameUndone.ids === renameLabelBefore && /^Type line/.test(renameUndone.label || ''),
    JSON.stringify({ renameLabelBefore, renamedField, renameUndone }));
  await tableSetup();

  // On Windows and macOS "Exports" is the exports folder, and the guard
  // that keeps a workspace folder out of the bin compared names exactly.
  const frameCase = await new Promise((resolve) => {
    const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
    const code = [
      'import ntpath, os, sys',
      'sys.path.insert(0, sys.argv[1])',
      'import launch',
      'launch.WORKSPACE = os.path.join(os.sep, "ws")',
      'os.path.normcase = lambda p: ntpath.normcase(p).replace("\\\\", "/")',
      'f = launch.is_workspace_frame',
      'print([f(os.path.join(launch.WORKSPACE, n)) for n in ("exports", "Exports", "ASSETS/Art", ".Trash/x", "exports/a.png")])',
    ].join('\n');
    import('node:child_process').then(({ spawn }) => {
      const child = spawn(python, ['-c', code, root]);
      let text = '';
      child.stdout.on('data', (d) => { text += d; });
      child.stderr.on('data', (d) => { text += d; });
      child.on('close', () => resolve(text.trim()));
      child.on('error', (err) => resolve(err.message));
    });
  });
  check('on a disk that ignores case, a workspace folder spelt differently is still refused by the bin',
    frameCase === '[True, True, True, True, False]', frameCase);

  // A layer marked Not printed is drawn on screen and left out of every
  // picture of the card: an export, a strip tile, a batch row.
  const pixelAt = (url, x, y) => page.evaluate(async ({ url, x, y }) => {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.width; canvas.height = img.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    return [...ctx.getImageData(Math.round(x * img.width), Math.round(y * img.height), 1, 1).data].slice(0, 3);
  }, { url, x, y });
  const isRed = (rgb) => !!rgb && rgb[0] > 200 && rgb[1] < 40 && rgb[2] < 40;
  await page.evaluate(() => {
    const { editor, state } = window.TCGForge;
    editor.insert('rect');
    const rect = editor.objects().at(-1);
    rect.set({ left: state.card.width * 0.3, top: state.card.height * 0.3, width: state.card.width * 0.4,
      height: state.card.height * 0.4, scaleX: 1, scaleY: 1, fill: '#ff0000', stroke: null, strokeWidth: 0,
      tcgName: 'Smoke overlay' });
    rect.setCoords();
    editor.select([rect]);
    window.__noPrint = rect;
  });
  await page.waitForTimeout(300);
  await page.click('#pNoPrint');
  await page.waitForTimeout(600);
  const noPrintShown = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const rect = window.__noPrint;
    const row = [...document.querySelectorAll('#layerList .layer-row, #layerList [data-id]')]
      .find((r) => /Smoke overlay/.test(r.textContent));
    const ctx = editor.canvas.lowerCanvasEl.getContext('2d');
    const p = rect.getCenterPoint();
    const vpt = editor.canvas.viewportTransform;
    const ratio = editor.canvas.getRetinaScaling();
    const screen = [...ctx.getImageData(Math.round((p.x * vpt[0] + vpt[4]) * ratio), Math.round((p.y * vpt[3] + vpt[5]) * ratio), 1, 1).data].slice(0, 3);
    return { flag: rect.tcgNoPrint, badge: !!row?.querySelector('.layer-noprint'), screen };
  });
  const noPrintExport = await page.evaluate(() => window.TCGForge.editor.toDataURL({ multiplier: 1 }));
  const noPrintThumb = await page.evaluate(() => window.TCGForge.editor.thumbnail(96));
  const noPrintAfter = await page.evaluate(() => ({
    visible: window.__noPrint.visible,
    onCanvas: window.TCGForge.editor.objects().includes(window.__noPrint),
  }));
  const noPrintPixels = {
    screen: noPrintShown.screen,
    exported: await pixelAt(noPrintExport, 0.5, 0.5),
    tile: await pixelAt(noPrintThumb, 0.5, 0.5),
  };
  check('a layer marked Not printed is drawn on screen and badged, and left out of an export and the strip tile',
    noPrintShown.flag === true && noPrintShown.badge && isRed(noPrintPixels.screen)
      && !isRed(noPrintPixels.exported) && !isRed(noPrintPixels.tile)
      && noPrintAfter.visible === true && noPrintAfter.onCanvas,
    JSON.stringify({ ...noPrintShown, ...noPrintPixels, ...noPrintAfter }));

  // Every card, a group made with one, a card switch, a save and reopen,
  // and an undo all keep the mark; the words on one never count as too long.
  const noPrintSet = await page.evaluate(async () => {
    const { editor, state } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const p = await import('/js/core/project.js');
    const { api } = await import('/js/core/api.js');
    const out = {};
    try {
      const rows = await c.renderCards({ multiplier: 1 });
      out.rows = rows.length;
      out.rowsUrls = rows;
      await c.switchCard(0);
      out.afterSwitch = !!editor.objects().find((o) => o.tcgName === 'Smoke overlay')?.tcgNoPrint;
      const saved = await p.saveProject({ name: 'smoke-not-printed' });
      await p.openProjectPath(saved.path);
      const reopened = editor.objects().find((o) => o.tcgName === 'Smoke overlay');
      out.reopened = !!reopened?.tcgNoPrint;
      await api.trash(saved.path).catch(() => {});

      editor.insert('rect');
      const plain = editor.objects().at(-1);
      plain.set({ left: 10, top: 10, width: 60, height: 60, scaleX: 1, scaleY: 1, fill: '#0000ff', strokeWidth: 0 });
      plain.setCoords();
      editor.select([reopened, plain]);
      editor.toggleGroup();
      const group = editor.objects().at(-1);
      out.grouped = group.type;
      out.groupUrl = editor.toDataURL({ multiplier: 1 });
      editor.select([group]);
      editor.toggleGroup();
      const back = editor.objects().find((o) => o.tcgName === 'Smoke overlay');
      out.ungroupedFlag = !!back?.tcgNoPrint;

      const text = new (editor.objects().find((o) => o.tcgSlot === 'rules').constructor)(
        'Words words words words words words words words words words words words words words words.',
        { left: 20, top: 20, width: 80, fontSize: 30, tcgAutoFit: true, tcgFitHeight: 20, tcgFitSize: 30, tcgFitMin: 30, tcgNoPrint: true });
      editor.canvas.add(text);
      editor.autoFitText(text);
      out.overflowing = editor.overflowing().includes(text);
      text.set('tcgNoPrint', undefined);
      out.overflowingPrinted = editor.overflowing().includes(text);
      editor.canvas.remove(text);
      editor.canvas.remove(editor.objects().find((o) => o.fill === '#0000ff'));
      editor.touch();
      editor.select([back]);
    } catch (err) {
      out.error = err.message;
    }
    return out;
  });
  const noPrintRowPixels = [];
  for (const url of noPrintSet.rowsUrls || []) noPrintRowPixels.push(await pixelAt(url, 0.5, 0.5));
  const noPrintGroupPixel = noPrintSet.groupUrl ? await pixelAt(noPrintSet.groupUrl, 0.5, 0.5) : null;
  delete noPrintSet.rowsUrls;
  delete noPrintSet.groupUrl;
  check('a Not printed layer is left out of every card, inside a group too, and keeps its mark through a switch, a save and an ungroup',
    !noPrintSet.error && noPrintSet.rows === 3 && noPrintRowPixels.every((rgb) => !isRed(rgb))
      && noPrintSet.afterSwitch && noPrintSet.reopened && noPrintSet.grouped === 'group'
      && noPrintGroupPixel && !isRed(noPrintGroupPixel) && noPrintSet.ungroupedFlag
      && noPrintSet.overflowing === false && noPrintSet.overflowingPrinted === true,
    JSON.stringify({ ...noPrintSet, noPrintRowPixels, noPrintGroupPixel }));

  // Unticking it in Properties prints it again; an undo puts the mark back.
  await page.waitForTimeout(400);
  await page.click('#pNoPrint');
  await page.waitForTimeout(600);
  const noPrintOff = await page.evaluate(() => {
    const rect = window.TCGForge.editor.objects().find((o) => o.tcgName === 'Smoke overlay');
    return { flag: rect?.tcgNoPrint, url: window.TCGForge.editor.toDataURL({ multiplier: 1 }) };
  });
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(600);
  const noPrintUndone = await page.evaluate(() => {
    const rect = window.TCGForge.editor.objects().find((o) => o.tcgName === 'Smoke overlay');
    window.TCGForge.editor.select([rect]);
    return { flag: rect?.tcgNoPrint };
  });
  await page.waitForTimeout(300);
  const noPrintBox = await page.evaluate(() => document.querySelector('#pNoPrint').checked);
  const noPrintOffPixel = await pixelAt(noPrintOff.url, 0.5, 0.5);
  check('unticking Not printed prints the layer again, and an undo marks it again',
    !noPrintOff.flag && isRed(noPrintOffPixel) && noPrintUndone.flag === true && noPrintBox === true,
    JSON.stringify({ off: noPrintOff.flag, noPrintOffPixel, undone: noPrintUndone.flag, noPrintBox }));

  // An art box marked Not printed hands the mark to the picture placed in
  // it, and gets it back when the picture is cleared.
  await tableSetup();
  const noPrintArt = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const out = {};
    try {
      editor.findBySlot('art')[0].set('tcgNoPrint', true);
      await t.setFieldImage('art', '/files/assets/backgrounds/ember.svg');
      out.placed = !!editor.findBySlot('art')[0]?.tcgNoPrint;
      out.placedImage = editor.findBySlot('art')[0]?.type;
      t.clearFieldImage('art');
      out.cleared = !!editor.findBySlot('art')[0]?.tcgNoPrint;
    } catch (err) {
      out.error = err.message;
    }
    return out;
  });
  check('an art box marked Not printed passes the mark to its picture and keeps it when cleared',
    !noPrintArt.error && noPrintArt.placed && noPrintArt.placedImage === 'image' && noPrintArt.cleared,
    JSON.stringify(noPrintArt));
  await page.screenshot({ path: 'smoke-not-printed.png' });
  await tableSetup();

  /* ---- 0.41.0: pictures that print soft; four fixes ----------------------- */
  // Delete pressed while a restore is still waiting: the delete kept the
  // index it was given, the restore put a card back before it, and the card
  // before the one on screen was deleted instead.
  await tableSetup();
  const removeRace = await page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    const out = {};
    try {
      while (c.cardList().length < 5) await c.addCard();
      ['X', 'A', 'B', 'C', 'D'].forEach((n, i) => c.setCardNotes(i, n));
      const names = () => c.cardList().map((x) => c.notesOf(x)).join(',');
      await c.switchCard(0);
      await c.removeCard(0);
      const id = c.deletedCards()[0].id;
      await c.switchCard(2);
      const binBefore = c.deletedCards().length;
      out.before = names();
      out.shownBefore = c.notesOf(c.cardList()[c.activeIndex()]);
      const restoring = c.restoreCard(id);
      const removing = c.removeCard();
      out.results = await Promise.all([restoring, removing]);
      while (!c.isSettled()) await c.settled();
      out.after = names();
      out.binAdded = c.deletedCards().length - binBefore;
      out.shownAfter = c.notesOf(c.cardList()[c.activeIndex()]);
    } catch (err) {
      out.error = err.message;
    }
    return out;
  });
  check('a card deleted while a restore waits is the card that was asked for',
    !removeRace.error && removeRace.before === 'A,B,C,D' && removeRace.shownBefore === 'C'
      && removeRace.after === 'X,A,B,D' && removeRace.binAdded === 0 && removeRace.shownAfter === 'X',
    JSON.stringify(removeRace));
  await tableSetup();

  // A foil layer marked Not printed still made a foil mask — a blank one,
  // written beside every card — and kept the Masks option showing.
  await pagesFresh();
  const noPrintMask = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const project = await import('/js/core/project.js');
    const out = {};
    let rect;
    try {
      rect = editor.insert('rect');
      rect.set({ tcgFinish: 'foil', tcgNoPrint: true, fill: '#ff0000' });
      out.shown = editor.finishesShown();
      out.asked = editor.hasFinishLayers();
      out.masks = (await project.renderFinishMasks({ multiplier: 0.25 })).length;
      rect.set('tcgNoPrint', false);
      out.printedMasks = (await project.renderFinishMasks({ multiplier: 0.25 })).map((m) => m.finish);
    } catch (err) {
      out.error = err.message;
    } finally {
      if (rect) editor.remove([rect]);
    }
    return out;
  });
  check('a finish layer that is not printed makes no mask and asks for none',
    !noPrintMask.error && noPrintMask.shown.length === 0 && noPrintMask.asked === false
      && noPrintMask.masks === 0 && JSON.stringify(noPrintMask.printedMasks) === '["foil"]',
    JSON.stringify(noPrintMask));

  // Fit to box sized a picture by its pixels alone, so a thick outline ran
  // half its width off the card.
  const outlineFit = await page.evaluate(async () => {
    const { editor, state } = window.TCGForge;
    const out = {};
    try {
      const cv = document.createElement('canvas');
      cv.width = 400; cv.height = 300;
      cv.getContext('2d').fillRect(0, 0, 400, 300);
      const img = await fabric.FabricImage.fromURL(cv.toDataURL());
      img.set({ stroke: '#ff0000', strokeWidth: 20 });
      editor.place(img);
      editor.select(img);
      editor.emitSelection();
      await new Promise((r) => setTimeout(r, 200));
      document.querySelector('[data-action="img-fit"]').click();
      await new Promise((r) => setTimeout(r, 200));
      const bb = img.getBoundingRect();
      out.left = Math.round(bb.left);
      out.right = Math.round(bb.left + bb.width);
      out.width = state.card.width;
      img.set({ strokeUniform: true });
      document.querySelector('[data-action="img-fit"]').click();
      await new Promise((r) => setTimeout(r, 200));
      const ub = img.getBoundingRect();
      out.uniformLeft = Math.round(ub.left);
      out.uniformRight = Math.round(ub.left + ub.width);
      editor.canvas.discardActiveObject();
      editor.remove([img]);
    } catch (err) {
      out.error = err.message;
    }
    return out;
  });
  check('Fit to box keeps a picture\'s outline inside the box',
    !outlineFit.error && outlineFit.left >= 0 && outlineFit.right <= outlineFit.width
      && outlineFit.right - outlineFit.left >= outlineFit.width - 1
      && outlineFit.uniformLeft >= 0 && outlineFit.uniformRight <= outlineFit.width
      && outlineFit.uniformRight - outlineFit.uniformLeft >= outlineFit.width - 1,
    JSON.stringify(outlineFit));
  await pagesFresh();

  // A small picture stretched over the art window prints soft, and nothing
  // on screen showed it: Card Fields names it, Select picks it, Properties
  // says how finely it prints, and a dpi change answers itself.
  const smallPicture = (w, h) => page.evaluate(([width, height]) => {
    const cv = document.createElement('canvas');
    cv.width = width; cv.height = height;
    const g = cv.getContext('2d');
    g.fillStyle = '#2a6f97'; g.fillRect(0, 0, width, height);
    g.fillStyle = '#f4d35e'; g.fillRect(width / 4, height / 4, width / 2, height / 2);
    return cv.toDataURL('image/png');
  }, [w, h]);
  const softPng = await smallPicture(120, 90);
  const softUi = await page.evaluate(async (url) => {
    const { editor } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const out = {};
    try {
      out.before = document.getElementById('cardSoft').hidden;
      await t.setFieldImage('art', url);
      await new Promise((r) => setTimeout(r, 300));
      const art = editor.findBySlot('art').find((o) => o.type === 'image');
      out.res = editor.printResolution(art);
      out.notice = document.getElementById('cardSoft').hidden ? null : document.getElementById('cardSoftText').textContent;
      editor.canvas.discardActiveObject();
      document.getElementById('cardSoftSelect').click();
      await new Promise((r) => setTimeout(r, 300));
      out.selected = editor.canvas.getActiveObject() === art;
      const line = document.getElementById('pImagePpi');
      out.readout = line.hidden ? null : line.textContent;
      out.warn = line.classList.contains('warn');
    } catch (err) {
      out.error = err.message;
    }
    return out;
  }, softPng);
  check('a picture stretched past its pixels is named in Card Fields, selected, and its ppi shown in Properties',
    !softUi.error && softUi.before === true && softUi.res?.soft === true && softUi.res.ppi > 20 && softUi.res.ppi < 120
      && softUi.notice === `Will print soft: Art window (${softUi.res.ppi} ppi)`
      && softUi.selected === true && softUi.warn === true
      && softUi.readout?.startsWith(`Prints at ${softUi.res.ppi} ppi on this 300 dpi card — below 200`),
    JSON.stringify(softUi));
  await page.screenshot({ path: 'smoke-soft-picture.png' });

  // The card's dpi is how big an inch is: a picture stretched by about 1.6
  // is soft at 300 dpi and sharp at 600, and the notice follows a dpi change
  // with no layer moving; an undo brings 300 back and the notice with it.
  const softDpi = await page.evaluate(async (url) => {
    const { editor, state } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const { history } = await import('/js/core/history.js');
    const out = {};
    try {
      await t.setFieldImage('art', url);
      await new Promise((r) => setTimeout(r, 400));
      const art = () => editor.findBySlot('art').find((o) => o.type === 'image');
      out.at300 = editor.printResolution(art());
      out.notice300 = !document.getElementById('cardSoft').hidden;
      editor.select(art());
      editor.setCard({ dpi: 600 });
      await new Promise((r) => setTimeout(r, 400));
      out.at600 = editor.printResolution(art());
      out.notice600 = !document.getElementById('cardSoft').hidden;
      out.readout600 = document.getElementById('pImagePpi').textContent;
      await history.undo();
      await new Promise((r) => setTimeout(r, 400));
      out.dpi = state.card.dpi;
      out.back = !document.getElementById('cardSoft').hidden;
    } catch (err) {
      out.error = err.message;
    }
    return out;
  }, await smallPicture(400, 300));
  check('the card\'s dpi decides whether a picture prints soft, and the notice follows it',
    !softDpi.error && softDpi.at300?.soft === true && softDpi.notice300 === true
      && softDpi.at600?.soft === false && Math.abs(softDpi.at600.ppi - softDpi.at300.ppi * 2) <= 1 && softDpi.notice600 === false
      && softDpi.readout600 === `Prints at ${softDpi.at600.ppi} ppi on this 600 dpi card.`
      && softDpi.dpi === 300 && softDpi.back === true,
    JSON.stringify(softDpi));

  // Not every picture counts: an SVG has no pixels to run out of, a big
  // enough picture is sharp, and a hidden or not-printed one never prints.
  const sharpPng = await smallPicture(1600, 1200);
  const softSkip = await page.evaluate(async (url) => {
    const { editor } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const out = {};
    const count = () => editor.softPictures().length;
    try {
      const art = () => editor.findBySlot('art').find((o) => o.type === 'image');
      out.soft = count();
      art().set('tcgNoPrint', true);
      out.notPrinted = count();
      art().set({ tcgNoPrint: undefined, visible: false });
      out.hidden = count();
      art().set('visible', true);
      await t.setFieldImage('art', '/files/assets/backgrounds/ember.svg');
      await new Promise((r) => setTimeout(r, 300));
      out.svg = editor.printResolution(art());
      out.svgCount = count();
      await t.setFieldImage('art', url);
      await new Promise((r) => setTimeout(r, 300));
      out.sharp = editor.printResolution(art());
      out.sharpCount = count();
      out.notice = document.getElementById('cardSoft').hidden;
    } catch (err) {
      out.error = err.message;
    }
    return out;
  }, sharpPng);
  check('an SVG, a sharp picture, and a hidden or not-printed one are never reported soft',
    !softSkip.error && softSkip.soft === 1 && softSkip.notPrinted === 0 && softSkip.hidden === 0
      && softSkip.svg?.vector === true && softSkip.svgCount === 0
      && softSkip.sharp?.soft === false && softSkip.sharp.ppi >= 200 && softSkip.sharpCount === 0 && softSkip.notice === true,
    JSON.stringify(softSkip));

  // Export → Every card lists the cards with a soft picture by their place in
  // the strip, and the run says which layer and how finely.
  await tableSetup();
  const softExport = await page.evaluate(async (url) => {
    const { api } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const t = await import('/js/core/templates.js');
    const out = {};
    const realExport = api.exportImage;
    const realWrite = api.writeJSON;
    try {
      await c.switchCard(1);
      await t.setFieldImage('art', url);
      await new Promise((r) => setTimeout(r, 300));
      await c.switchCard(0);
      api.exportImage = async ({ filename }) => ({ path: `exports/smoke-soft/${filename}` });
      api.writeJSON = async (path) => ({ path });
      const run = await c.exportCards({ multiplier: 1 });
      out.soft = run.soft.map((s) => [s.index, s.layers.map((l) => l.replace(/\d+ ppi/, 'N ppi'))]);
      out.overflow = run.overflow.length;
    } catch (err) {
      out.error = err.message;
    } finally {
      api.exportImage = realExport;
      api.writeJSON = realWrite;
    }
    return out;
  }, softPng);
  check('exporting every card lists the cards whose pictures will print soft',
    !softExport.error && JSON.stringify(softExport.soft) === '[[1,["Art window (N ppi)"]]]',
    JSON.stringify(softExport));
  await tableSetup();

  /* ---- 0.42.0: words placed in their box; table keeps undo ------------ */
  // Applying the card table with only the card on screen's notes or copies
  // changed redrew the card, which starts its undo history again: a move
  // made just before could no longer be undone.
  await tableSetup();
  const tableUndoMove = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const { history } = await import('/js/core/history.js');
    const title = editor.objects().find((o) => o.tcgSlot === 'title');
    const at = title.left;
    title.set('left', at + 50);
    title.setCoords();
    editor.touch();
    await new Promise((r) => setTimeout(r, 500));
    return { at, moved: title.left };
  });
  await tableOpen();
  await page.fill('#cardTable [data-card="1"][data-cell="_notes"]', 'Check the cost.');
  await page.fill('#cardTable [data-card="1"][data-cell="qty"]', '3');
  await tableFoot('Apply');
  await page.waitForTimeout(400);
  const tableUndo = await page.evaluate(async (move) => {
    const { editor } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const { history } = await import('/js/core/history.js');
    const { closeModal } = await import('/js/ui/dialogs.js');
    const out = {};
    try {
      closeModal();
      const card = c.cardList()[c.activeIndex()];
      out.notes = c.notesOf(card);
      out.qty = c.qtyOf(card);
      out.canUndo = history.status().canUndo;
      await history.undo();
      await new Promise((r) => setTimeout(r, 300));
      out.back = editor.objects().find((o) => o.tcgSlot === 'title').left - move.at;
    } catch (err) {
      out.error = err.message;
    }
    return out;
  }, tableUndoMove);
  check('applying the card table\'s notes or copies keeps the card\'s undo history',
    !tableUndo.error && tableUndo.notes === 'Check the cost.' && tableUndo.qty === 3
      && tableUndo.canUndo === true && Math.abs(tableUndo.back) < 0.5,
    JSON.stringify(tableUndo));
  await tableSetup();

  // Where the words of a text layer are drawn, read from pixels: the first
  // and last rows of pure green ink, from the layer's own top.
  const placeInk = () => page.evaluate(() => {
    const { editor } = window.TCGForge;
    const rules = editor.objects().find((o) => o.tcgSlot === 'rules');
    const zoom = editor.canvas.getZoom();
    const vt = editor.canvas.viewportTransform;
    const cv = editor.canvas.toCanvasElement(1 / zoom);
    const g = cv.getContext('2d', { willReadFrequently: true });
    const shift = { x: vt[4] / zoom, y: vt[5] / zoom };
    const x0 = Math.round(rules.left + shift.x);
    const top = rules.top + shift.y;
    let first = -1;
    let last = -1;
    for (let y = Math.round(top) - 4; y < top + rules.height + 60; y += 1) {
      const d = g.getImageData(x0, y, Math.round(rules.width), 1).data;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i] < 70 && d[i + 1] > 190 && d[i + 2] < 70) {
          if (first < 0) first = y;
          last = y;
          break;
        }
      }
    }
    return { first: Math.round(first - top), last: Math.round(last - top) };
  });

  // Short words sit at the top, the middle or the bottom of the auto-fit
  // box; the layer's top stays put and the box keeps its designed height;
  // words that do not fit start at the top and are still reported.
  await pagesFresh();
  const placeShort = {};
  for (const place of ['top', 'middle', 'bottom']) {
    const box = await page.evaluate(({ place }) => {
      const { editor } = window.TCGForge;
      const rules = editor.objects().find((o) => o.tcgSlot === 'rules');
      rules.set({ text: 'Draw a card.', fill: '#00ff00' });
      editor.setTextPlace(rules, place);
      editor.measureText(rules);
      editor.canvas.discardActiveObject();
      editor.canvas.renderAll();
      return { top: rules.top, height: Math.round(rules.height), fit: rules.tcgFitHeight, place: rules.tcgVAlign ?? 'top' };
    }, { place });
    placeShort[place] = { ...box, ink: await placeInk() };
  }
  const placeLong = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const rules = editor.objects().find((o) => o.tcgSlot === 'rules');
    rules.set({ text: 'Every word of this rules text is long enough to run out of its box. '.repeat(12), tcgFitMin: 20 });
    editor.measureText(rules);
    editor.canvas.discardActiveObject();
    editor.canvas.renderAll();
    return { height: Math.round(rules.height), fit: rules.tcgFitHeight, over: editor.overflowing().length,
      place: rules.tcgVAlign, size: rules.fontSize };
  });
  placeLong.ink = await placeInk();
  // Short words after long ones grow back to the designed size: the room
  // below them is not words, or auto-fit would think the box already full.
  placeLong.after = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const rules = editor.objects().find((o) => o.tcgSlot === 'rules');
    rules.set({ text: 'Draw a card.' });
    editor.measureText(rules);
    return { size: rules.fontSize, designed: rules.tcgFitSize, height: Math.round(rules.height) };
  });
  const placeMid = (s) => (s.ink.first + s.ink.last) / 2;
  check('short words sit at the top, in the middle or at the bottom of their box',
    placeShort.top.ink.first >= 0 && placeShort.top.ink.first < 12 && placeShort.top.height < 60
      && placeShort.middle.height === placeShort.middle.fit && placeShort.bottom.height === placeShort.bottom.fit
      && placeShort.middle.top === placeShort.top.top && placeShort.bottom.top === placeShort.top.top
      && Math.abs(placeMid(placeShort.middle) - placeShort.middle.fit / 2) < 8
      && placeShort.bottom.ink.last > placeShort.bottom.fit - 12 && placeShort.bottom.ink.last <= placeShort.bottom.fit
      && placeShort.bottom.place === 'bottom',
    JSON.stringify(placeShort));
  check('words too long for their box start at the top and are still reported; short words grow back',
    placeLong.place === 'bottom' && placeLong.size === 20 && placeLong.over === 1
      && placeLong.height > placeLong.fit && placeLong.ink.first >= 0 && placeLong.ink.first < 12
      && placeLong.after.size === placeLong.after.designed && placeLong.after.size > 20
      && placeLong.after.height === placeLong.fit,
    JSON.stringify(placeLong));
  await pagesFresh();

  // The place is layout: it survives a save and reopen and an undo, every
  // card's words are placed in the box on screen, and every-card exports
  // draw each card's words placed as well.
  await tableSetup();
  const placeCards = await page.evaluate(async () => {
    const { editor, api } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const project = await import('/js/core/project.js');
    const { history } = await import('/js/core/history.js');
    const out = {};
    const realExport = api.exportImage;
    const realWrite = api.writeJSON;
    const rulesOf = () => editor.objects().find((o) => o.tcgSlot === 'rules');
    const centre = (o) => {
      const room = o._placeRoom || 0;
      const text = o.height - room;
      return Math.round(room / 2 + text / 2);
    };
    try {
      const rules = rulesOf();
      rules.set('fill', '#00ff00');
      out.changed = editor.setTextPlace(rules, 'middle');
      editor.touch();
      await new Promise((r) => setTimeout(r, 450));
      out.same = editor.setTextPlace(rules, 'middle');
      await c.editCards([{ id: c.cardList()[0].id, values: { rules: 'One line.' } },
        { id: c.cardList()[2].id, values: { rules: 'A rules text of a few lines, long enough to wrap twice or more inside the box and still fit it well.' } }]);
      await new Promise((r) => setTimeout(r, 200));
      out.onCards = [];
      for (const i of [0, 2]) {
        await c.switchCard(i);
        const o = rulesOf();
        out.onCards.push({ room: Math.round(o._placeRoom), centre: centre(o), fit: o.tcgFitHeight });
      }
      const saved = await project.serializeProject({ embed: false });
      out.saved = saved.canvas.objects.find((o) => o.tcgSlot === 'rules')?.tcgVAlign;
      await project.openProjectData(JSON.parse(JSON.stringify(saved)), { path: null });
      await new Promise((r) => setTimeout(r, 300));
      out.reopened = rulesOf().tcgVAlign;
      out.reopenedHeight = Math.round(rulesOf().height);
      const shots = [];
      api.exportImage = async ({ filename, dataURL }) => {
        shots.push(dataURL);
        return { path: `exports/smoke-place/${filename}` };
      };
      api.writeJSON = async (path) => ({ path });
      await c.exportCards({ multiplier: 1 });
      const o = rulesOf();
      const read = async (url) => {
        const img = new Image();
        await new Promise((r, j) => { img.onload = r; img.onerror = j; img.src = url; });
        const cv = document.createElement('canvas');
        cv.width = img.width; cv.height = img.height;
        const g = cv.getContext('2d', { willReadFrequently: true });
        g.drawImage(img, 0, 0);
        let first = -1;
        let last = -1;
        for (let y = Math.round(o.top); y < o.top + o.tcgFitHeight + 20; y += 1) {
          const d = g.getImageData(Math.round(o.left), y, Math.round(o.width), 1).data;
          for (let i = 0; i < d.length; i += 4) {
            if (d[i] < 70 && d[i + 1] > 190 && d[i + 2] < 70) { if (first < 0) first = y; last = y; break; }
          }
        }
        return Math.round((first + last) / 2 - o.top);
      };
      out.exported = [];
      for (const url of shots) out.exported.push(await read(url));
      out.fit = o.tcgFitHeight;
      editor.setTextPlace(o, 'top');
      editor.touch();
      await new Promise((r) => setTimeout(r, 450));
      await history.undo();
      await new Promise((r) => setTimeout(r, 300));
      out.undone = rulesOf().tcgVAlign;
    } catch (err) {
      out.error = err.message;
    } finally {
      api.exportImage = realExport;
      api.writeJSON = realWrite;
    }
    return out;
  });
  check('the place in the box is kept by every card, a save, an undo and every-card exports',
    !placeCards.error && placeCards.changed === true && placeCards.same === false
      && placeCards.onCards.length === 2 && placeCards.onCards.every((x) => Math.abs(x.centre - x.fit / 2) < 2)
      && placeCards.onCards[0].room > placeCards.onCards[1].room && placeCards.onCards[1].room > 0
      && placeCards.saved === 'middle' && placeCards.reopened === 'middle' && placeCards.reopenedHeight === placeCards.fit
      && placeCards.exported.length === 3 && placeCards.exported.every((y) => Math.abs(y - placeCards.fit / 2) < 10)
      && placeCards.undone === 'middle',
    JSON.stringify(placeCards));
  await tableSetup();

  // Properties offers the place beside auto-fit: chosen from the list, it
  // moves the words; it is disabled, with the hint, while auto-fit is off
  // or the words are arced; and turning auto-fit off gives the room back.
  await pagesFresh();
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const rules = editor.objects().find((o) => o.tcgSlot === 'rules');
    rules.set({ text: 'Draw a card.', fill: '#00ff00' });
    editor.measureText(rules);
    editor.select(rules);
    editor.emitSelection();
  });
  await page.waitForTimeout(200);
  const placeUiBefore = await page.evaluate(() => ({
    shown: document.getElementById('pVAlign').checkVisibility(),
    disabled: document.getElementById('pVAlign').disabled,
    value: document.getElementById('pVAlign').value,
    options: [...document.getElementById('pVAlign').options].map((o) => o.textContent),
    hint: document.getElementById('pVAlignHint').checkVisibility(),
  }));
  await page.selectOption('#pVAlign', 'bottom');
  await page.waitForTimeout(200);
  const placeUiChosen = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const rules = editor.objects().find((o) => o.tcgSlot === 'rules');
    return { place: rules.tcgVAlign, height: Math.round(rules.height), fit: rules.tcgFitHeight };
  });
  await page.screenshot({ path: 'smoke-words-in-box.png' });
  await page.uncheck('#pAutoFit');
  await page.waitForTimeout(200);
  const placeUiOff = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const rules = editor.objects().find((o) => o.tcgSlot === 'rules');
    const out = {
      disabled: document.getElementById('pVAlign').disabled,
      hint: document.getElementById('pVAlignHint').checkVisibility(),
      height: Math.round(rules.height),
      room: rules._placeRoom,
    };
    rules.set('tcgAutoFit', true);
    editor.setTextArc(rules, 40);
    editor.select(rules);
    editor.emitSelection();
    out.arcDisabled = document.getElementById('pVAlign').disabled;
    out.arcRoom = rules._placeRoom;
    const art = editor.findBySlot('art')[0];
    editor.select(art);
    editor.emitSelection();
    out.onArt = document.getElementById('pVAlign').checkVisibility();
    editor.canvas.discardActiveObject();
    return out;
  });
  check('Properties places the words from a list beside auto-fit, and disables it without a box',
    placeUiBefore.shown && !placeUiBefore.disabled && placeUiBefore.value === 'top' && !placeUiBefore.hint
      && placeUiBefore.options.join('|') === 'At the top|In the middle|At the bottom'
      && placeUiChosen.place === 'bottom' && placeUiChosen.height === placeUiChosen.fit
      && placeUiOff.disabled && placeUiOff.hint && placeUiOff.room === 0 && placeUiOff.height < 60
      && placeUiOff.arcDisabled && placeUiOff.arcRoom === 0 && !placeUiOff.onArt,
    JSON.stringify({ placeUiBefore, placeUiChosen, placeUiOff }));
  await pagesFresh();

  // Editing on the canvas finds the letter under the pointer where the words
  // are drawn, not where they would be at the top of the box: a double-click
  // on the middle of the drawn word selects that word.
  await pagesFresh();
  const placeEditAt = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const rules = editor.objects().find((o) => o.tcgSlot === 'rules');
    rules.set({ text: 'Alpha\nFireball\nOmega', textAlign: 'left' });
    editor.setTextPlace(rules, 'middle');
    editor.canvas.discardActiveObject();
    editor.canvas.renderAll();
    const zoom = editor.canvas.getZoom();
    const vt = editor.canvas.viewportTransform;
    const rect = editor.canvas.upperCanvasEl.getBoundingClientRect();
    const room = rules._placeRoom;
    const y = rules.top + room / 2 + (rules.height - room) / 2;
    const x = rules.left + rules.getLineWidth(1) / 2;
    return { x: rect.left + x * zoom + vt[4], y: rect.top + y * zoom + vt[5], room };
  });
  await page.mouse.click(placeEditAt.x, placeEditAt.y);
  await page.mouse.dblclick(placeEditAt.x, placeEditAt.y);
  await page.waitForTimeout(300);
  const placeEdit = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const obj = editor.canvas.getActiveObject();
    const out = { editing: !!obj?.isEditing, selected: obj?.isEditing ? obj.text.slice(obj.selectionStart, obj.selectionEnd) : null,
      slot: obj?.tcgSlot };
    if (obj?.isEditing) obj.exitEditing();
    editor.canvas.discardActiveObject();
    return out;
  });
  check('editing words placed in the middle of their box finds the word under the pointer',
    placeEditAt.room > 30 && placeEdit.editing && placeEdit.slot === 'rules' && placeEdit.selected === 'Fireball',
    JSON.stringify({ placeEditAt, placeEdit }));
  await pagesFresh();

  /* ---- 0.43.0: texture fills; arcs and heights of placed words -------- */
  // Arcing words placed at the bottom of their box moved them up by half
  // the room: the ends were kept as if the words filled the box.
  await pagesFresh();
  const placeFixEnds = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const rules = editor.objects().find((o) => o.tcgSlot === 'rules');
    rules.set({ text: 'Draw a card.' });
    editor.setTextPlace(rules, 'bottom');
    const flat = { end: rules.top + rules.height, room: rules._placeRoom };
    editor.setTextArc(rules, 40);
    const arced = { end: rules.top + rules.height, room: rules._placeRoom };
    editor.setTextArc(rules, 0);
    const back = { end: rules.top + rules.height, room: rules._placeRoom };
    return { flat, arced, back };
  });
  check('arcing words placed at the bottom of their box keeps their ends where they were',
    placeFixEnds.flat.room > 100 && placeFixEnds.arced.room === 0
      && Math.abs(placeFixEnds.arced.end - placeFixEnds.flat.end) < 1
      && Math.abs(placeFixEnds.back.end - placeFixEnds.flat.end) < 1,
    JSON.stringify(placeFixEnds));

  // On a layer a card changes for itself, the arc moved the card's copy and
  // the layout's by different amounts once the words had room: a card that
  // changed nothing drew its words 90 px from every other card's.
  await tableSetup();
  const placeFixOwn = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const rules = () => editor.objects().find((o) => o.tcgSlot === 'rules');
    const out = {};
    try {
      editor.setTextPlace(rules(), 'middle');
      c.setOverride(rules(), true);
      out.before = rules().top - rules().tcgBase.top;
      editor.setTextArc(rules(), 40);
      out.after = rules().top - rules().tcgBase.top;
      out.ownTop = rules().top;
      await c.switchCard(0);
      out.otherTop = rules().top;
    } catch (err) {
      out.error = err.message;
    }
    return out;
  });
  check('arcing placed words on a card\'s own layer moves the layout with it',
    !placeFixOwn.error && Math.abs(placeFixOwn.before) < 0.5 && Math.abs(placeFixOwn.after) < 0.5
      && Math.abs(placeFixOwn.ownTop - placeFixOwn.otherTop) < 0.5,
    JSON.stringify(placeFixOwn));

  // A height typed in Properties on a card's own text box changed the box
  // on every card: the auto-fit box was the layout's even there.
  await tableSetup();
  const placeFixHeightFit = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const rules = editor.objects().find((o) => o.tcgSlot === 'rules');
    editor.select(rules);
    editor.emitSelection();
    return rules.tcgFitHeight;
  });
  await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    c.setOverride(editor.objects().find((o) => o.tcgSlot === 'rules'), true);
  });
  await page.waitForTimeout(200);
  await page.fill('#pH', '120');
  await page.waitForTimeout(500);
  const placeFixHeight = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const rules = () => editor.objects().find((o) => o.tcgSlot === 'rules');
    const out = {};
    try {
      out.own = rules().tcgFitHeight;
      editor.canvas.discardActiveObject();
      await c.switchCard(0);
      out.other = rules().tcgFitHeight;
      out.record = Object.values(c.cardList()[1].overrides || {})[0]?.tcgFitHeight;
      await c.switchCard(1);
      out.back = rules().tcgFitHeight;
      c.setOverride(rules(), false);
      out.reset = rules().tcgFitHeight;
    } catch (err) {
      out.error = err.message;
    }
    return out;
  });
  check('a height typed for a card\'s own text box is that card\'s alone',
    !placeFixHeight.error && placeFixHeightFit === 210 && placeFixHeight.own === 120
      && placeFixHeight.other === 210 && placeFixHeight.record === 120 && placeFixHeight.back === 120
      && placeFixHeight.reset === 210,
    JSON.stringify({ placeFixHeightFit, placeFixHeight }));
  await pagesFresh();

  // A picture whose colour says where in it a point is: a 20 px tile, red on
  // its left half and blue on its right.
  const texStripes = `assets/textures/smoke-stripes-${Date.now()}.svg`;
  const texFreshPath = `assets/textures/smoke-fresh-${Date.now()}.svg`;
  const texStripeSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20">'
    + '<rect width="10" height="20" fill="#ff0000"/><rect x="10" width="10" height="20" fill="#0000ff"/></svg>';
  await page.evaluate(async ({ a, b, svg }) => {
    const { api } = window.TCGForge;
    await api.writeText(a, svg);
    await api.writeText(b, svg);
  }, { a: texStripes, b: texFreshPath, svg: texStripeSvg });

  // The tile is drawn through a green box on the card, in every picture of
  // the card, at its size; the fill stays green underneath, and comes back
  // when the texture goes.
  const texPaint = await page.evaluate(async (path) => {
    const { editor } = window.TCGForge;
    const o = await import('/js/core/objects.js');
    const tx = await import('/js/core/texture.js');
    const cards = await import('/js/core/cards.js');
    const pixel = async (url, x, y) => {
      const img = new Image();
      img.src = url;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      const d = g.getImageData(x, y, 1, 1).data;
      return d[0] > 180 && d[1] < 80 && d[2] < 80 ? 'red' : d[2] > 180 && d[0] < 80 && d[1] < 80 ? 'blue'
        : d[1] > 180 && d[0] < 80 && d[2] < 80 ? 'green' : `${d[0]},${d[1]},${d[2]}`;
    };
    const read = async () => {
      const [url] = await cards.renderCards({ multiplier: 1 });
      return [await pixel(url, 105, 150), await pixel(url, 115, 150), await pixel(url, 125, 150)].join(' ');
    };
    // Every render puts the canvas back from a copy: find the layer again.
    const box = () => editor.objects().find((x) => x.tcgName === 'Smoke tile');
    const out = {};
    try {
      editor.canvas.add(o.makeRect({ left: 100, top: 100, width: 200, height: 100, fill: '#00ff00', strokeWidth: 0, tcgName: 'Smoke tile' }));
      out.plain = await read();
      out.loaded = !!(await tx.loadTexture({ path }));
      out.set = editor.setTexture(box(), { path, scale: 100 });
      out.tiled = await read();
      editor.setTexture(box(), { path, scale: 200 });
      out.doubled = await read();
      out.fill = box().fill;
      out.saved = JSON.stringify(editor.toJSON().objects.find((x) => x.tcgName === 'Smoke tile').tcgTexture);
      editor.setTexture(box(), null);
      out.gone = await read();
      out.image = editor.setTexture(editor.objects().find((x) => x.type === 'image'), { path });
    } catch (err) {
      out.error = err.message;
    }
    return out;
  }, texStripes);
  check('a texture is tiled through a layer\'s fill in every picture of the card, at its size',
    !texPaint.error && texPaint.plain === 'green green green' && texPaint.loaded && texPaint.set
      && texPaint.tiled === 'red blue red' && texPaint.doubled === 'red red blue' && texPaint.fill === '#00ff00'
      && texPaint.saved === JSON.stringify({ path: texStripes, scale: 200 }) && texPaint.gone === 'green green green'
      && texPaint.image === false,
    JSON.stringify(texPaint));

  // A layout loaded with a texture nothing has drawn yet — an opened project,
  // a batch row, an undo — is drawn with it at once, not with the fill.
  const texFresh = await page.evaluate(async (path) => {
    const { editor } = window.TCGForge;
    const out = {};
    try {
      const json = editor.toJSON();
      const box = json.objects.find((x) => x.tcgName === 'Smoke tile');
      box.tcgTexture = { path, scale: 100 };
      await editor.loadJSON(json);
      const url = editor.toDataURL({ multiplier: 1 });
      const img = new Image();
      img.src = url;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      out.left = Array.from(g.getImageData(105, 150, 1, 1).data.slice(0, 3)).join(',');
      out.right = Array.from(g.getImageData(115, 150, 1, 1).data.slice(0, 3)).join(',');
    } catch (err) {
      out.error = err.message;
    }
    return out;
  }, texFreshPath);
  check('a layout opened with a texture not yet loaded is drawn with it from the first picture',
    !texFresh.error && texFresh.left === '255,0,0' && texFresh.right === '0,0,255', JSON.stringify(texFresh));

  // Saved by path, or with the picture inside when images are embedded; an
  // embedded texture still draws after its file has gone, and a texture with
  // no picture at all opens with the fill and says so.
  const texGone = `assets/textures/smoke-gone-${Date.now()}.svg`;
  const texSaved = await page.evaluate(async ({ path, gone }) => {
    const { editor } = window.TCGForge;
    const p = await import('/js/core/project.js');
    const pixel = () => {
      const zoom = editor.canvas.getZoom();
      const vt = editor.canvas.viewportTransform;
      const g = editor.canvas.toCanvasElement(1 / zoom).getContext('2d');
      return Array.from(g.getImageData(Math.round(105 + vt[4] / zoom), Math.round(150 + vt[5] / zoom), 1, 1).data.slice(0, 3)).join(',');
    };
    const tile = () => editor.objects().find((x) => x.tcgName === 'Smoke tile');
    const out = {};
    try {
      editor.setTexture(tile(), { path, scale: 100 });
      const plain = await p.serializeProject({ embed: false });
      out.plain = plain.canvas.objects.find((x) => x.tcgName === 'Smoke tile').tcgTexture;
      const embedded = await p.serializeProject({ embed: true });
      const texture = embedded.canvas.objects.find((x) => x.tcgName === 'Smoke tile').tcgTexture;
      out.embedded = { path: texture.path, data: String(texture.data).slice(0, 26) };
      texture.path = gone;
      await p.openProjectData(embedded);
      editor.canvas.renderAll();
      out.fromData = pixel();
      const lost = await p.serializeProject({ embed: false });
      lost.canvas.objects.find((x) => x.tcgName === 'Smoke tile').tcgTexture = { path: gone, scale: 100 };
      await p.openProjectData(lost);
      editor.canvas.renderAll();
      out.lost = pixel();
      editor.select(tile());
      editor.emitSelection();
      await new Promise((r) => setTimeout(r, 100));
      out.hint = document.getElementById('pTextureHint').checkVisibility() ? document.getElementById('pTextureHint').textContent : null;
      out.option = document.getElementById('pTexture').selectedOptions[0]?.textContent;
      editor.canvas.discardActiveObject();
    } catch (err) {
      out.error = err.message;
    }
    return out;
  }, { path: texStripes, gone: texGone });
  check('a texture is saved by path, or inside the file with embedded images, and a missing one draws the fill',
    !texSaved.error && JSON.stringify(texSaved.plain) === JSON.stringify({ path: texStripes, scale: 100 })
      && texSaved.embedded.path === texStripes && texSaved.embedded.data === 'data:image/svg+xml;base64,'
      && texSaved.fromData === '255,0,0' && texSaved.lost === '0,255,0'
      && /cannot be loaded/.test(texSaved.hint || '') && /\(missing\)$/.test(texSaved.option || ''),
    JSON.stringify(texSaved));

  // Properties offers the pictures in assets/textures, sets one through the
  // list and its size through the box (each an undo step), copy style takes
  // it along, and a picture layer has no texture row.
  await pagesFresh();
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const title = editor.objects().find((o) => o.tcgSlot === 'title');
    editor.select(title);
    editor.emitSelection();
  });
  await page.waitForTimeout(200);
  const texUiBefore = await page.evaluate(() => ({
    shown: document.getElementById('pTexture').checkVisibility(),
    options: [...document.getElementById('pTexture').options].map((o) => o.value),
    scaleOff: document.getElementById('pTextureScale').disabled,
  }));
  await page.selectOption('#pTexture', 'assets/textures/gold-leaf.svg');
  await page.waitForTimeout(600);
  await page.fill('#pTextureScale', '50');
  await page.waitForTimeout(600);
  const texUiChosen = await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const title = editor.objects().find((o) => o.tcgSlot === 'title');
    return { texture: title.tcgTexture, scaleOn: !document.getElementById('pTextureScale').disabled };
  });
  await page.evaluate(() => window.TCGForge.editor.canvas.discardActiveObject());
  await page.screenshot({ path: 'smoke-texture-fill.png' });
  const texUiAfter = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const { history } = await import('/js/core/history.js');
    const ls = await import('/js/core/layerStyle.js');
    const title = () => editor.objects().find((o) => o.tcgSlot === 'title');
    const out = {};
    try {
      await history.undo();
      out.undoScale = title().tcgTexture?.scale;
      await history.undo();
      out.undoTexture = title().tcgTexture ?? null;
      await history.redo();
      await history.redo();
      out.redone = title().tcgTexture?.scale;
      editor.select(title());
      ls.copyStyle();
      const type = editor.objects().find((o) => o.tcgSlot === 'type');
      editor.select(type);
      ls.pasteStyle();
      out.pasted = editor.objects().find((o) => o.tcgSlot === 'type').tcgTexture;
      editor.select(editor.objects().find((o) => o.type === 'image'));
      editor.emitSelection();
      out.onArt = document.getElementById('pTexture').checkVisibility();
      editor.canvas.discardActiveObject();
    } catch (err) {
      out.error = err.message;
    }
    return out;
  });
  check('Properties tiles a picture from assets/textures through the fill, at a typed size',
    texUiBefore.shown && texUiBefore.scaleOff && texUiBefore.options[0] === ''
      && texUiBefore.options.includes('assets/textures/gold-leaf.svg') && texUiBefore.options.includes('assets/textures/stone.svg')
      && texUiChosen.texture?.path === 'assets/textures/gold-leaf.svg' && texUiChosen.texture?.scale === 50 && texUiChosen.scaleOn
      && !texUiAfter.error && texUiAfter.undoScale === 100 && texUiAfter.undoTexture === null && texUiAfter.redone === 50
      && texUiAfter.pasted?.path === 'assets/textures/gold-leaf.svg' && texUiAfter.onArt === false,
    JSON.stringify({ texUiBefore, texUiChosen, texUiAfter }));
  await page.evaluate(async (paths) => {
    const { api } = window.TCGForge;
    for (const path of paths) await api.trash(path).catch(() => {});
  }, [texStripes, texFreshPath]);
  await pagesFresh();

  /* ---- 0.44.0: part of the set exported; a textured art box put back -- */
  // Art placed on a textured art box keeps the box to put back; after the
  // project was opened again, taking the art out put the box back plain —
  // its texture was never loaded, so it drew the fill on screen and in every
  // export until something else reloaded the canvas. Embedding missed it too.
  await pagesFresh();
  const artTexA = `assets/textures/smoke-art-a-${Date.now()}.svg`;
  const artTexB = `assets/textures/smoke-art-b-${Date.now()}.svg`;
  const solidRed = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#ff0000"/></svg>';
  await page.evaluate(async ({ a, b, svg }) => {
    const { api } = window.TCGForge;
    await api.writeText(a, svg);
    await api.writeText(b, svg);
  }, { a: artTexA, b: artTexB, svg: solidRed });
  const artTexBack = await page.evaluate(async ({ a, b }) => {
    const { editor, api } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const tx = await import('/js/core/texture.js');
    const p = await import('/js/core/project.js');
    const centre = async () => {
      const img = new Image();
      img.src = editor.toDataURL({ multiplier: 1, format: 'png' });
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      return [...g.getImageData(375, 311, 1, 1).data.slice(0, 3)].join(',');
    };
    const out = {};
    try {
      const box = editor.objects().find((o) => o.tcgSlot === 'art');
      await tx.loadTexture({ path: a });
      editor.setTexture(box, { path: a, scale: 100 });
      await t.setFieldImage('art', api.fileURL('assets/backgrounds/ember.svg'), { assetPath: 'assets/backgrounds/ember.svg' });
      const placed = editor.objects().find((o) => o.tcgSlot === 'art');
      // An embedded file carries the box's texture; the live box is left alone.
      const embedded = await p.serializeProject({ embed: true });
      const art = (list) => list.find((o) => o.tcgSlot === 'art');
      out.embedded = String(art(embedded.canvas.objects).tcgPlaceholder?.tcgTexture?.data || '').slice(0, 11);
      out.liveData = 'data' in (placed.tcgPlaceholder?.tcgTexture || {});
      // A plain file, opened as if for the first time: a texture never drawn.
      const plain = await p.serializeProject({ embed: false });
      out.plainData = 'data' in (art(plain.canvas.objects).tcgPlaceholder?.tcgTexture || {});
      art(plain.canvas.objects).tcgPlaceholder.tcgTexture.path = b;
      await p.openProjectData(plain);
      out.cleared = await t.clearFieldImage('art');
      const back = editor.objects().find((o) => o.tcgSlot === 'art');
      out.texture = back.tcgTexture?.path === b;
      out.shown = tx.textureShown(back.tcgTexture);
      out.pixel = await centre();
    } catch (err) {
      out.error = err.message;
    }
    return out;
  }, { a: artTexA, b: artTexB });
  check('a textured art box comes back textured when its art is taken out after reopening',
    !artTexBack.error && artTexBack.cleared === true && artTexBack.texture && artTexBack.shown
      && artTexBack.pixel === '255,0,0' && artTexBack.embedded === 'data:image/'
      && artTexBack.liveData === false && artTexBack.plainData === false,
    JSON.stringify(artTexBack));
  await page.evaluate(async (paths) => {
    const { api } = window.TCGForge;
    for (const path of paths) await api.trash(path).catch(() => {});
  }, [artTexA, artTexB]);

  // Every card, or only some: the cards drawn keep their number and file name
  // in the set, replacing their own images; the rest are not touched; the
  // deck list still names the whole set; no set list page is written.
  await tableSetup();
  const onlyCore = await page.evaluate(async () => {
    const { api, state } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const t = await import('/js/core/templates.js');
    const bytes = async (path) => (await fetch(api.fileURL(path), { cache: 'no-store' })).text().then((x) => x.length + ':' + x.slice(-40));
    const out = {};
    try {
      state.project.name = 'Smoke Only Shown';
      c.setCardQty(1, 2);
      const full = await c.exportCards({ multiplier: 0.2 });
      out.full = full.rendered.map((r) => r.path.split('/').pop());
      const folder = 'exports/smoke-only-shown';
      const before = await bytes(`${folder}/002-ash-hound.png`);
      await api.trash(`${folder}/001-ember-wyrm.png`);
      // Change the card being exported, not on screen.
      await c.switchCard(1);
      t.setFieldText('rules', 'Burns everything it touches, all of it.');
      await c.switchCard(0);
      const ids = c.cardList().map((card) => card.id);
      const part = await c.exportCards({ multiplier: 0.2, setList: true, onlyIds: [ids[1]] });
      out.part = part.rendered.map((r) => r.path.split('/').pop());
      out.wanted = part.wanted;
      out.total = part.total;
      out.setList = part.setListPath;
      out.changed = (await bytes(`${folder}/002-ash-hound.png`)) !== before;
      const names = (await api.listFolder(folder)).map((e) => e.name).sort();
      out.names = names.join(' ');
      const deck = await api.readJSON(`${folder}/deck.json`);
      out.deck = (deck.cards || []).map((x) => `${x.file}×${x.qty}`).join(' ');
      try {
        await c.exportCards({ multiplier: 0.2, onlyIds: ['no-such-card'] });
        out.gone = 'exported';
      } catch (err) {
        out.gone = err.message;
      }
    } catch (err) {
      out.error = err.message;
    }
    return out;
  });
  check('exporting only some cards draws them under their set numbers and leaves the rest alone',
    !onlyCore.error && onlyCore.full?.join(' ') === '001-ember-wyrm.png 002-ash-hound.png 003-coal-imp.png'
      && onlyCore.part?.join(' ') === '002-ash-hound.png' && onlyCore.wanted === 1 && onlyCore.total === 3
      && onlyCore.changed && onlyCore.names === '002-ash-hound.png 003-coal-imp.png deck.json' && onlyCore.setList === null,
    JSON.stringify(onlyCore));
  check('a part of the set keeps the deck list naming the whole set',
    onlyCore.deck === '001-ember-wyrm.png×1 002-ash-hound.png×2 003-coal-imp.png×1', JSON.stringify(onlyCore));
  check('exporting cards that are no longer in the project says so and draws nothing',
    /none of the chosen cards/.test(onlyCore.gone || ''), JSON.stringify(onlyCore));

  // The dialog: offered only while the strip is filtered to part of the set,
  // usable only with Every card, and the set list page goes with it.
  const onlyDialog = async () => {
    await page.click('#canvasScroll', { position: { x: 5, y: 5 } }).catch(() => {});
    await page.keyboard.press('Control+e');
    await page.waitForSelector('#exportEveryCard', { state: 'attached', timeout: 5000 }).catch(() => {});
    return page.evaluate(() => {
      const box = document.getElementById('exportOnlyShown');
      return { shown: !!box?.checkVisibility?.(), disabled: box?.disabled, label: box?.parentElement?.textContent?.trim() };
    });
  };
  const onlyUnfiltered = await onlyDialog();
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  await page.evaluate(() => { document.getElementById('toasts').innerHTML = ''; });
  await page.fill('#cardFilter', 'coal');
  await page.waitForTimeout(300);
  const onlyOffer = await onlyDialog();
  await page.$eval('#exportEveryCard', (n) => { n.checked = true; n.dispatchEvent(new Event('change')); }).catch(() => {});
  await page.$eval('#exportSetList', (n) => { n.checked = true; n.dispatchEvent(new Event('change')); }).catch(() => {});
  await page.check('#exportOnlyShown', { timeout: 3000 }).catch(() => {});
  const onlyTicked = await page.evaluate(() => ({
    setListOff: document.getElementById('exportSetList').disabled && !document.getElementById('exportSetList').checked,
  }));
  await page.screenshot({ path: 'smoke-export-only-shown.png' });
  await page.evaluate(async () => (await import('/js/core/api.js')).api.trash('exports/smoke-only-shown').catch(() => {}));
  for (const button of await page.$$('#modalFoot .btn')) {
    if ((await button.textContent()) === 'Export') { await button.click({ timeout: 3000 }).catch(() => {}); break; }
  }
  const onlyUi = await page.evaluate(async () => {
    const batch = await import('/js/core/batch.js');
    const { api } = window.TCGForge;
    for (let i = 0; i < 100 && !batch.isRendering(); i += 1) await new Promise((r) => setTimeout(r, 20));
    while (batch.isRendering()) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 300));
    const toast = Array.from(document.querySelectorAll('#toasts .toast')).map((n) => n.textContent).join(' / ');
    const names = (await api.listFolder('exports/smoke-only-shown').catch(() => [])).map((e) => e.name).sort();
    return { toast, names: names.join(' ') };
  });
  await page.evaluate(async () => {
    if (!document.getElementById('modalRoot').hidden) (await import('/js/ui/dialogs.js')).closeModal();
    await window.TCGForge.api.trash('exports/smoke-only-shown').catch(() => {});
    document.querySelector('#cardFilter').value = '';
    document.querySelector('#cardFilter').dispatchEvent(new Event('input'));
  });
  check('the export dialog offers the filtered cards only while the strip is filtered, and exports just them',
    onlyUnfiltered.shown === false && onlyOffer.shown && onlyOffer.disabled === true
      && /Only the card the strip filter shows, under its number/.test(onlyOffer.label || '') && onlyTicked.setListOff
      && onlyUi.names === '003-coal-imp.png deck.json' && /Exported 1 of 1 filtered cards \(3 in the set\)/.test(onlyUi.toast),
    JSON.stringify({ onlyUnfiltered, onlyOffer, onlyTicked, onlyUi }));
  await pagesFresh();

  /* ---- 0.45.0: part of the set printed; saves leave the layout alone -- */
  // Serialising hands over a layer's nested objects by reference, so an
  // embedded save rewrote the placeholder picture under placed art on the
  // canvas itself: its src became the file's data URL, and every plain save
  // after that wrote the picture inline again.
  await pagesFresh();
  const embedLive = await page.evaluate(async () => {
    const { editor, api } = window.TCGForge;
    const o = await import('/js/core/objects.js');
    const t = await import('/js/core/templates.js');
    const p = await import('/js/core/project.js');
    const out = {};
    try {
      const url = new URL(api.fileURL('assets/backgrounds/parchment.svg'), location.href).href;
      editor.canvas.add(await o.makeImage(url, { tcgSlot: 'smokepic', tcgName: 'Smoke default picture' }));
      await t.setFieldImage('smokepic', api.fileURL('assets/backgrounds/ember.svg'), { assetPath: 'assets/backgrounds/ember.svg' });
      const live = () => editor.findBySlot('smokepic')[0];
      out.before = live().tcgPlaceholder?.src === url;
      const embedded = await p.serializeProject({ embed: true });
      const inFile = (json) => json.canvas.objects.find((x) => x.tcgSlot === 'smokepic').tcgPlaceholder.src;
      out.embedded = String(inFile(embedded)).slice(0, 5);
      out.after = live().tcgPlaceholder?.src === url;
      out.plain = String(inFile(await p.serializeProject({ embed: false }))).slice(0, 5);
    } catch (err) {
      out.error = err.message;
    }
    return out;
  });
  check('saving with embedded pictures leaves the picture under placed art as it was, for the next plain save',
    !embedLive.error && embedLive.before && embedLive.embedded === 'data:' && embedLive.after
      && embedLive.plain !== 'data:', JSON.stringify(embedLive));
  await pagesFresh();

  // A file written where the bin goes made every later trash fail.
  const trashWrite = await page.evaluate(async () => {
    const post = async (route, body) => {
      const res = await fetch(`/api/${route}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      return res.status;
    };
    const stamp = Date.now();
    const out = {
      bin: await post('write', { path: '.trash', content: 'x' }),
      day: await post('write', { path: `.trash/smoke-${stamp}`, content: 'x' }),
      exportsFile: await post('write', { path: 'exports', content: 'x' }),
      plain: await post('write', { path: `exports/smoke-trash-write-${stamp}.txt`, content: 'x' }),
    };
    out.trashed = await post('trash', { path: `exports/smoke-trash-write-${stamp}.txt` });
    return out;
  });
  check('nothing can be written in place of the bin or a workspace folder, and trashing still works',
    trashWrite.bin === 400 && trashWrite.day === 400 && trashWrite.exportsFile === 400
      && trashWrite.plain === 200 && trashWrite.trashed === 200, JSON.stringify(trashWrite));

  // Only some cards drawn, each as it is in the whole set: the same picture
  // the full run draws for it, its place and copies said for backs to pair by.
  await tableSetup();
  const partDraw = await page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    const out = {};
    try {
      c.setCardQty(2, 2);
      const full = await c.renderCards({ multiplier: 0.2 });
      const ids = c.cardList().map((card) => card.id);
      const part = await c.renderCardsByIds({ onlyIds: [ids[2]], multiplier: 0.2 });
      out.count = part.urls.length;
      out.same = part.urls[0] === full[2];
      out.notFirst = part.urls[0] !== full[0];
      out.picked = part.picked.join();
      out.quantities = part.quantities.join();
      out.total = part.total;
      const every = await c.renderCardsByIds({ onlyIds: null, multiplier: 0.2 });
      out.every = every.urls.length === 3 && every.picked.join() === '0,1,2';
      try {
        await c.renderCardsByIds({ onlyIds: ['no-such-card'], multiplier: 0.2 });
        out.gone = 'drawn';
      } catch (err) {
        out.gone = err.message;
      }
    } catch (err) {
      out.error = err.message;
    }
    return out;
  });
  check('drawing only some cards draws each as the whole set would, with its place and copies',
    !partDraw.error && partDraw.count === 1 && partDraw.same && partDraw.notFirst && partDraw.picked === '2'
      && partDraw.quantities === '2' && partDraw.total === 3 && partDraw.every
      && /none of the chosen cards/.test(partDraw.gone || ''), JSON.stringify(partDraw));

  // The print dialog: offered for the project's cards only while the strip
  // is filtered to part of the set; card pages with one back per card keep
  // the printed card's own back (blue, the third of three) and its copies.
  await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const swatch = (colour) => {
      const c = document.createElement('canvas');
      c.width = 75; c.height = 105;
      const x = c.getContext('2d');
      x.fillStyle = colour; x.fillRect(0, 0, 75, 105);
      return c.toDataURL('image/png');
    };
    for (const [file, colour] of [['a.png', '#ff0000'], ['b.png', '#00ff00'], ['c.png', '#0000ff']]) {
      await api.exportImage({ filename: file, dataURL: swatch(colour), folder: 'smoke-only-print-backs', overwrite: true });
    }
    const real = api.exportImage.bind(api);
    window.__smokeOnlyReal = real;
    window.__smokeOnlyPages = [];
    api.exportImage = async (args) => {
      if (args.folder !== 'print') return real(args);
      window.__smokeOnlyPages.push(args.dataURL);
      return { path: `exports/print/${args.filename}` };
    };
  });
  const printOnlyOpen = async () => {
    await page.click('[data-action="print-sheet"]');
    await page.waitForSelector('#printSource', { timeout: 5000 }).catch(() => {});
    await page.selectOption('#printSource', 'project', { timeout: 3000 }).catch(() => {});
    return page.evaluate(() => {
      const box = document.getElementById('printOnlyShown');
      return { shown: !!box?.checkVisibility?.(), label: box?.parentElement?.textContent?.trim() };
    });
  };
  const printOnlyUnfiltered = await printOnlyOpen();
  await page.evaluate(async () => (await import('/js/ui/dialogs.js')).closeModal());
  await page.fill('#cardFilter', 'coal');
  await page.waitForTimeout(300);
  const printOnlyOffer = await printOnlyOpen();
  await page.waitForFunction(() => document.querySelector('#printBackFolder option[value="exports/smoke-only-print-backs"]'),
    null, { timeout: 5000 }).catch(() => {});
  await page.selectOption('#printPage', 'card', { timeout: 3000 }).catch(() => {});
  await page.selectOption('#printBackMode', 'duplex', { timeout: 3000 }).catch(() => {});
  await page.selectOption('#printBackFolder', 'exports/smoke-only-print-backs', { timeout: 3000 }).catch(() => {});
  await page.selectOption('#printBackOrder', 'pairs', { timeout: 3000 }).catch(() => {});
  await page.selectOption('#printFormat', 'png', { timeout: 3000 }).catch(() => {});
  await page.check('#printOnlyShown', { timeout: 3000 }).catch(() => {});
  const printOnlyHint = await page.$eval('#printDeckHint', (n) => n.textContent).catch(() => '');
  for (const button of await page.$$('#modalFoot .btn')) {
    if ((await button.textContent()) === 'Make sheets') { await button.click(); break; }
  }
  await page.waitForFunction(() => /→|failed/.test(document.getElementById('printStatus')?.textContent || ''),
    null, { timeout: 20000 }).catch(() => {});
  await page.screenshot({ path: 'smoke-print-only-shown.png' });
  const printOnly = await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const letter = ([r, g, b]) => ({ '100': 'R', '001': 'B', '010': 'G' })[
      [r, g, b].map((v) => (v > 128 ? 1 : 0)).join('')] || 'F';
    const colours = [];
    for (const url of window.__smokeOnlyPages || []) {
      const img = new Image();
      img.src = url;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      const x = c.getContext('2d');
      x.drawImage(img, 0, 0);
      colours.push(letter(x.getImageData(img.width >> 1, 4, 1, 1).data));
    }
    const out = { pages: colours.join(''), status: document.getElementById('printStatus')?.textContent || '' };
    api.exportImage = window.__smokeOnlyReal;
    delete window.__smokeOnlyReal;
    delete window.__smokeOnlyPages;
    (await import('/js/ui/dialogs.js')).closeModal();
    await api.trash('exports/smoke-only-print-backs').catch(() => {});
    document.querySelector('#cardFilter').value = '';
    document.querySelector('#cardFilter').dispatchEvent(new Event('input'));
    return out;
  });
  check('the print dialog prints only the filtered cards, each with its own back and copies',
    printOnlyUnfiltered.shown === false && printOnlyOffer.shown && /Only the card the strip filter shows/.test(printOnlyOffer.label || '')
      && /cards shown ask for 2 copies of 1 design\./.test(printOnlyHint)
      && printOnly.pages === 'FBFB' && /1 of the 3 in the set/.test(printOnly.status),
    JSON.stringify({ printOnlyUnfiltered, printOnlyOffer, printOnlyHint, printOnly }));
  await pagesFresh();

  /* ---- 0.46.0: showcase pictures --------------------------------------- */
  // The plan alone: a fan turns symmetrically about its middle card and keeps
  // every turned corner inside the picture; a row spaces its cards evenly and
  // grows by the floor when it reflects; more than the limit are cut.
  const showPlan = await page.evaluate(async () => {
    try {
      const s = await import('/js/core/showcase.js');
      const fan = s.planShowcase({ count: 5, cardWidth: 100, cardHeight: 140, style: 'fan' });
      const degrees = fan.cards.map((c) => Math.round((c.angle * 180) / Math.PI));
      const inside = fan.cards.every((c) => s.cardCorners(c, 100, 140)
        .every(([x, y]) => x > 0 && y > 0 && x < fan.width && y < fan.height));
      const one = s.planShowcase({ count: 1, cardWidth: 100, cardHeight: 140, style: 'fan' });
      const row = s.planShowcase({ count: 3, cardWidth: 100, cardHeight: 140, style: 'row' });
      const flat = s.planShowcase({ count: 3, cardWidth: 100, cardHeight: 140, style: 'row', reflection: false });
      const half = s.planShowcase({ count: 3, cardWidth: 100, cardHeight: 140, style: 'row', scale: 0.5 });
      const many = s.planShowcase({ count: 40, cardWidth: 100, cardHeight: 140, style: 'fan' });
      let bad = 'accepted';
      try { s.planShowcase({ count: 2, cardWidth: 100, cardHeight: 140, style: 'pile' }); } catch (err) { bad = err.message; }
      return {
        degrees: degrees.join(),
        inside,
        oneAngle: one.cards[0].angle,
        rowSteps: [row.cards[1].x - row.cards[0].x, row.cards[2].x - row.cards[1].x].map(Math.round).join(),
        rowLevel: row.cards.every((c) => c.y === row.cards[0].y && c.angle === 0),
        floor: row.height - flat.height,
        halfWidth: half.cardWidth,
        many: many.cards.length,
        manyWidest: Math.round(((many.cards.at(-1).angle - many.cards[0].angle) * 180) / Math.PI),
        bad,
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a showcase fan turns about its middle card inside the picture; a row is even and reflects',
    !showPlan.error && showPlan.degrees === '-18,-9,0,9,18' && showPlan.inside && showPlan.oneAngle === 0
      && showPlan.rowSteps === '108,108' && showPlan.rowLevel && showPlan.floor === 45 && showPlan.halfWidth === 50
      && showPlan.many === 12 && showPlan.manyWidest === 66 && /unknown showcase style/.test(showPlan.bad),
    JSON.stringify(showPlan));

  // Painted: three flat swatches read back as themselves at each card, the
  // gap between row cards stays clear, the floor under a reflecting row holds
  // a faded copy of the card and nothing when it does not, and a fan shows
  // every card's own colour on its visible side.
  const showPaint = await page.evaluate(async () => {
    try {
      const s = await import('/js/core/showcase.js');
      const swatch = (colour) => {
        const c = document.createElement('canvas');
        c.width = 100; c.height = 140;
        const x = c.getContext('2d');
        x.fillStyle = colour; x.fillRect(0, 0, 100, 140);
        return c;
      };
      const cards = ['#ff0000', '#00ff00', '#0000ff'].map(swatch);
      const letter = ([r, g, b, a]) => (a < 8 ? '.' : ({ '100': 'R', '010': 'G', '001': 'B' })[
        [r, g, b].map((v) => (v > 128 ? 1 : 0)).join('')] || '?');
      const read = (canvas, points) => {
        const x = canvas.getContext('2d');
        return points.map(([px, py]) => x.getImageData(Math.round(px), Math.round(py), 1, 1).data);
      };
      const row = s.planShowcase({ count: 3, cardWidth: 100, cardHeight: 140, style: 'row' });
      const painted = s.composeShowcase(cards, row, { shadow: false });
      const centres = read(painted, row.cards.map((c) => [c.x, c.y])).map(letter).join('');
      const gap = read(painted, [[(row.cards[0].x + row.cards[1].x) / 2, row.cards[0].y]])[0][3];
      const [near, far] = read(painted, [[row.cards[0].x, row.cards[0].y + 72], [row.cards[0].x, row.height - 16]]);
      const flatPlan = s.planShowcase({ count: 3, cardWidth: 100, cardHeight: 140, style: 'row', reflection: false });
      const flat = s.composeShowcase(cards, flatPlan, { shadow: false });
      const flatBelow = read(flat, [[flatPlan.cards[0].x, flatPlan.cards[0].y + 74]])[0][3];
      const fan = s.planShowcase({ count: 3, cardWidth: 100, cardHeight: 140, style: 'fan' });
      const fanned = s.composeShowcase(cards, fan, { background: '#ffffff' });
      const sides = read(fanned, fan.cards.map((c) => s.pointOnCard(c, -32, -50))).map(letter).join('');
      const corner = read(fanned, [[1, 1]])[0];
      return {
        centres, gap, near: [...near], far: far[3], flatBelow, sides,
        corner: [...corner].join(), size: [painted.width, painted.height].join('x'),
      };
    } catch (err) {
      return { error: err.message };
    }
  });
  check('a showcase paints each card in its place, a fading reflection only when asked, and its background',
    !showPaint.error && showPaint.centres === 'RGB' && showPaint.gap === 0
      && showPaint.near[0] > 128 && showPaint.near[1] < 64 && showPaint.near[3] > 30 && showPaint.near[3] < 120
      && showPaint.far < 20 && showPaint.flatBelow === 0 && showPaint.sides === 'RGB'
      && showPaint.corner === '255,255,255,255',
    JSON.stringify(showPaint));

  // The dialog: with the strip filtered to one card it offers (and ticks)
  // just that card, draws only it, and saves a picture of it under the
  // project's name; unfiltered it shows the whole (small) set in a fan.
  await tableSetup();
  await page.evaluate(() => {
    const { editor, api } = window.TCGForge;
    const original = editor.toDataURL;
    window.__smokeShowTitles = [];
    editor.toDataURL = function watched(options) {
      window.__smokeShowTitles.push(editor.findBySlot('title')[0]?.text);
      return original.call(editor, options);
    };
    window.__smokeShowStop = () => { editor.toDataURL = original; };
    window.__smokeShowReal = api.exportImage.bind(api);
    window.__smokeShowSaved = [];
    api.exportImage = async (args) => {
      window.__smokeShowSaved.push(args);
      return { path: `exports/${args.filename}` };
    };
  });
  const showFoot = (words) => page.evaluate((text) => {
    const button = [...document.querySelectorAll('#modalFoot .btn')].find((b) => b.textContent === text);
    button?.click();
    return !!button;
  }, words);
  const showDialogOpen = async () => {
    await page.click('[data-action="showcase"]');
    await page.waitForSelector('#showcaseStyle', { timeout: 5000 }).catch(() => {});
    return page.evaluate(() => {
      const box = document.getElementById('showcaseOnlyShown');
      return {
        offered: !!box?.checkVisibility?.(),
        ticked: !!box?.checked,
        label: box?.parentElement?.textContent?.trim(),
        fit: document.getElementById('showcaseFit')?.textContent || '',
      };
    });
  };
  const showWaitStatus = () => page.waitForFunction(
    () => /px|failed/.test(document.getElementById('showcaseStatus')?.textContent || ''), null, { timeout: 20000 }
  ).catch(() => {});
  await page.fill('#cardFilter', 'coal');
  await page.waitForTimeout(300);
  const showFiltered = await showDialogOpen();
  await page.selectOption('#showcaseStyle', 'row', { timeout: 3000 }).catch(() => {});
  await page.evaluate(() => { window.__smokeShowTitles.length = 0; });
  await showFoot('Save picture');
  await showWaitStatus();
  await page.screenshot({ path: 'smoke-showcase.png' });
  const showSaved = await page.evaluate(async () => {
    const saved = window.__smokeShowSaved.slice();
    const out = {
      titles: window.__smokeShowTitles.join('|'),
      status: document.getElementById('showcaseStatus')?.textContent || '',
      files: saved.map((args) => args.filename).join(),
      slug: (await import('/js/util/dom.js')).slugify(window.TCGForge.state.project.name, 'cards'),
    };
    if (saved[0]) {
      const img = new Image();
      img.src = saved[0].dataURL;
      await img.decode();
      out.size = `${img.width}x${img.height}`;
    }
    const s = await import('/js/core/showcase.js');
    const { state } = window.TCGForge;
    const plan = s.planShowcase({ count: 1, cardWidth: state.card.width, cardHeight: state.card.height, style: 'row', scale: 0.5 });
    out.planned = `${plan.width}x${plan.height}`;
    (await import('/js/ui/dialogs.js')).closeModal();
    document.querySelector('#cardFilter').value = '';
    document.querySelector('#cardFilter').dispatchEvent(new Event('input'));
    return out;
  });
  await page.waitForTimeout(300);
  const showWhole = await showDialogOpen();
  await page.selectOption('#showcaseStyle', 'fan', { timeout: 3000 }).catch(() => {});
  await page.evaluate(() => { window.__smokeShowTitles.length = 0; });
  await showFoot('Preview');
  await showWaitStatus();
  const showOut = await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const out = {
      titles: window.__smokeShowTitles.join('|'),
      status: document.getElementById('showcaseStatus')?.textContent || '',
      preview: !!document.querySelector('#modalBody .batch-preview img'),
      writes: window.__smokeShowSaved.length,
    };
    window.__smokeShowStop();
    api.exportImage = window.__smokeShowReal;
    for (const key of ['__smokeShowStop', '__smokeShowReal', '__smokeShowSaved', '__smokeShowTitles']) delete window[key];
    (await import('/js/ui/dialogs.js')).closeModal();
    return out;
  });
  check('the showcase dialog draws only the filtered cards and saves the picture under the project name',
    showFiltered.offered && showFiltered.ticked && /Only the card the strip filter shows/.test(showFiltered.label || '')
      && showFiltered.fit === 'One card.' && showSaved.titles === 'Coal Imp' && showSaved.files === `${showSaved.slug}-showcase.png`
      && showSaved.size === showSaved.planned && /^1 card · .*→ exports\//.test(showSaved.status)
      && showWhole.offered === false && /^3 cards,/.test(showWhole.fit)
      && showOut.titles === 'Ember Wyrm|ash hound|Coal Imp' && /^3 cards · /.test(showOut.status)
      && showOut.preview && showOut.writes === 1,
    JSON.stringify({ showFiltered, showSaved, showWhole, showOut }));
  await pagesFresh();

  /* ---- 0.47.0: rows from an Excel workbook; table and showcase fixes ---- */
  // A workbook written by hand, the way Excel lays one out: relationships, a
  // shared-string table with rich runs and a phonetic guide, an inline string,
  // a boolean, a long-hand float, Excel's `_x000D_` line end, a row and cells
  // without their place, a cell that is only formatted, a formula with no
  // saved result, a target given from the root, and one part stored rather
  // than deflated.
  const crc32 = (buf) => {
    let crc = 0xffffffff;
    for (const byte of buf) {
      let c = (crc ^ byte) & 0xff;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crc = (crc >>> 8) ^ c;
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const zipParts = (parts) => {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const part of parts) {
      const raw = Buffer.from(part.text, 'utf8');
      const data = part.store ? raw : zlib.deflateRawSync(raw);
      const name = Buffer.from(part.name, 'utf8');
      const size = part.declare ?? raw.length;
      const head = Buffer.alloc(30);
      head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6);
      head.writeUInt16LE(part.store ? 0 : 8, 8); head.writeUInt32LE(crc32(raw), 14);
      head.writeUInt32LE(data.length, 18); head.writeUInt32LE(size, 22); head.writeUInt16LE(name.length, 26);
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
      central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(part.store ? 0 : 8, 10); central.writeUInt32LE(crc32(raw), 16);
      central.writeUInt32LE(data.length, 20); central.writeUInt32LE(size, 24); central.writeUInt16LE(name.length, 28);
      central.writeUInt32LE(offset, 42);
      locals.push(head, name, data);
      centrals.push(central, name);
      offset += 30 + name.length + data.length;
    }
    const directory = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(parts.length, 8); end.writeUInt16LE(parts.length, 10);
    end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, directory, end]);
  };
  const XL_MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const XL_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const XL_PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const xlSheet = (rows) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${XL_MAIN}"><sheetData>${rows}</sheetData></worksheet>`;
  const makeBook = (sheets, { declare, stringsPart = 'xl/sharedStrings.xml' } = {}) => zipParts([
    { name: '[Content_Types].xml', text: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    { name: '_rels/.rels', text: `<?xml version="1.0"?><Relationships xmlns="${XL_PKG}"><Relationship Id="rId1" Type="${XL_REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>` },
    { name: 'xl/workbook.xml', text: `<?xml version="1.0"?><workbook xmlns="${XL_MAIN}" xmlns:r="${XL_REL}"><sheets>${
      sheets.map((sheet, i) => `<sheet name="${sheet.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', text: `<?xml version="1.0"?><Relationships xmlns="${XL_PKG}">${
      sheets.map((sheet, i) => `<Relationship Id="rId${i + 1}" Type="${XL_REL}/worksheet" Target="${
        sheet.rooted ? `/xl/worksheets/sheet${i + 1}.xml` : `worksheets/sheet${i + 1}.xml`}"/>`).join('')
    }<Relationship Id="rIdS" Type="${XL_REL}/sharedStrings" Target="sharedStrings.xml"/></Relationships>` },
    { name: stringsPart, text: `<?xml version="1.0"?><sst xmlns="${XL_MAIN}">`
      + '<si><t>title</t></si><si><t>rules</t></si><si><t>cost</t></si>'
      + '<si><r><t xml:space="preserve">Ember </t></r><r><rPr><b/></rPr><t>Wyrm</t></r><rPh sb="0" eb="1"><t>えむ</t></rPh></si>'
      + '<si><t>Breathes_x000D_\nfire.</t></si><si><t>Éowyn</t></si></sst>' },
    ...sheets.map((sheet, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, text: xlSheet(sheet.rows), store: sheet.store, declare })),
  ]);
  const smokeBook = makeBook([
    { name: 'Notes', rows: '<row r="1"><c r="A1" t="inlineStr"><is><t>Just notes</t></is></c></row>' },
    {
      name: 'Cards',
      rows: '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c>'
        + '<c r="D1" t="inlineStr"><is><t>qty</t></is></c></row>'
        + '<row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2" t="s"><v>4</v></c><c r="C2"><v>5</v></c><c r="D2"><v>2</v></c></row>'
        + '<row r="4"><c t="s"><v>5</v></c><c t="inlineStr"><is><t>Plain</t></is></c><c><v>0.10000000000000001</v></c><c t="b"><v>1</v></c></row>'
        + '<row r="5"><c r="A5" t="inlineStr"><is><t>Formula Fox</t></is></c><c r="C5"><f>1+1</f></c></row>'
        + '<row r="6"><c r="Z6" s="1"/></row>',
    },
    { name: 'Promos', rooted: true, store: true, rows: '<row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Promo Pup</t></is></c></row>' },
  ]);
  // A part that says it is small and inflates far past it.
  const bombBook = makeBook([{ name: 'Big', rows: `<row r="1"><c r="A1" t="inlineStr"><is><t>${' '.repeat(200000)}</t></is></c></row>` }], { declare: 1000 });
  const xlsxRead = await page.evaluate(async ({ book, bomb }) => {
    try {
      const { readWorkbook } = await import('/js/core/workbook.js');
      const { tableFromRecords } = await import('/js/core/batch.js');
      const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const { sheets } = await readWorkbook(bytes(book));
      const cards = tableFromRecords(sheets[1].records);
      const refused = async (data) => { try { await readWorkbook(data); return 'read'; } catch (err) { return err.message; } };
      return {
        names: sheets.map((s) => s.name).join('|'),
        notesRows: tableFromRecords(sheets[0].records).rows.length,
        columns: cards.columns.join('|'),
        rows: cards.rows.map((row) => Object.values(row).join('/')).join('|'),
        unsaved: sheets.map((s) => s.unsaved).join(),
        promos: JSON.stringify(tableFromRecords(sheets[2].records)),
        notZip: await refused(new TextEncoder().encode('title,rules\nA,b\n')),
        bomb: await refused(bytes(bomb)),
      };
    } catch (err) {
      return { error: err.message };
    }
  }, { book: smokeBook.toString('base64'), bomb: bombBook.toString('base64') });
  check('an .xlsx workbook reads as rows of cell text, sheet by sheet',
    xlsxRead.names === 'Notes|Cards|Promos' && xlsxRead.notesRows === 0
      && xlsxRead.columns === 'title|rules|cost|qty'
      && xlsxRead.rows === 'Ember Wyrm/Breathes\nfire./5/2|Éowyn/Plain/0.1/TRUE|Formula Fox///'
      && xlsxRead.unsaved === '0,1,0'
      && xlsxRead.promos === '{"columns":["title"],"rows":[{"title":"Promo Pup"}]}'
      && /not an \.xlsx file/.test(xlsxRead.notZip || '') && /too large/.test(xlsxRead.bomb || ''),
    JSON.stringify(xlsxRead));

  // Through the batch dialog: a one-sheet file chosen from disk, then a
  // three-sheet workbook from workspace/batch — the first sheet with rows is
  // read, another can be picked, an empty one is refused, and the rows go in
  // as cards.
  await tableSetup();
  const { workspace: smokeWorkspace } = await (await fetch(`${BASE}/api/status`)).json();
  fs.writeFileSync(path.join(smokeWorkspace, 'batch', 'smoke-book.xlsx'), smokeBook);
  await page.click('[data-action="batch"]');
  await page.waitForSelector('#batchSummary', { timeout: 5000 }).catch(() => {});
  await page.setInputFiles('#modalBody input[type="file"]', {
    name: 'smoke-promos.xlsx', mimeType: 'application/octet-stream',
    buffer: makeBook([{ name: 'Promos', rows: '<row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Promo Pup</t></is></c></row>' }]),
  }).catch(() => {});
  await page.waitForFunction(() => /smoke-promos/.test(document.getElementById('batchSummary')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
  const xlsxUpload = await page.evaluate(() => ({
    summary: document.getElementById('batchSummary')?.textContent || '',
    sheetShown: !!document.getElementById('batchSheet')?.checkVisibility?.(),
  }));
  await page.waitForFunction(() => !!document.querySelector('#batchWorkspaceFile option[value="batch/smoke-book.xlsx"]'), null, { timeout: 5000 }).catch(() => {});
  await page.selectOption('#batchWorkspaceFile', 'batch/smoke-book.xlsx', { timeout: 3000 }).catch(() => {});
  await page.click('#batchOpenFile', { timeout: 3000 }).catch(() => {});
  await page.waitForFunction(() => /smoke-book/.test(document.getElementById('batchSummary')?.textContent || ''), null, { timeout: 5000 }).catch(() => {});
  const xlsxSheet = () => page.evaluate(() => ({
    summary: document.getElementById('batchSummary')?.textContent || '',
    warn: document.getElementById('batchSummary')?.classList.contains('warn'),
    status: document.getElementById('batchStatus')?.textContent || '',
    shown: !!document.getElementById('batchSheet')?.checkVisibility?.(),
    options: [...document.querySelectorAll('#batchSheet option')].map((o) => o.textContent).join('|'),
    value: document.getElementById('batchSheet')?.value,
    titleSlot: document.querySelector('select[aria-label="Slot for column title"]')?.value,
  }));
  const xlsxOpened = await xlsxSheet();
  await page.selectOption('#batchSheet', '0', { timeout: 3000 }).catch(() => {});
  const xlsxEmpty = await xlsxSheet();
  await page.selectOption('#batchSheet', '2', { timeout: 3000 }).catch(() => {});
  const xlsxPromos = await xlsxSheet();
  await page.selectOption('#batchSheet', '1', { timeout: 3000 }).catch(() => {});
  await page.click('#batchAddCards', { timeout: 3000 }).catch(() => {});
  await page.waitForFunction(() => /added/i.test(document.getElementById('batchStatus')?.textContent || ''), null, { timeout: 8000 }).catch(() => {});
  const xlsxCards = await page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    const { api } = window.TCGForge;
    (await import('/js/ui/dialogs.js')).closeModal();
    c.syncActive();
    const added = c.cardList().slice(-3);
    await api.trash('batch/smoke-book.xlsx').catch(() => {});
    return {
      count: c.cardList().length,
      titles: added.map((card) => card.values.title).join('|'),
      rules: added[0]?.values.rules,
      cost: added.map((card) => card.values.cost ?? '').join('|'),
      qty: added.map((card) => c.qtyOf(card)).join(),
    };
  });
  check('the batch dialog reads a workbook, offers its sheets and adds the rows as cards',
    /^1 rows × 1 columns from smoke-promos\.xlsx$/.test(xlsxUpload.summary) && !xlsxUpload.sheetShown
      && /^3 rows × 4 columns from smoke-book\.xlsx, sheet “Cards” · 1 formula has no saved result/.test(xlsxOpened.summary)
      && xlsxOpened.warn && xlsxOpened.shown && xlsxOpened.options === 'Notes|Cards|Promos' && xlsxOpened.value === '1'
      && xlsxOpened.titleSlot === 'title'
      && xlsxEmpty.value === '1' && /“Notes” has no rows below its header/.test(xlsxEmpty.status) && /sheet “Cards”/.test(xlsxEmpty.summary)
      && /^1 rows × 1 columns from smoke-book\.xlsx, sheet “Promos”$/.test(xlsxPromos.summary) && !xlsxPromos.warn
      && xlsxCards.count === 6 && xlsxCards.titles === 'Ember Wyrm|Éowyn|Formula Fox'
      && xlsxCards.rules === 'Breathes\nfire.' && xlsxCards.cost === '5|0.1|' && xlsxCards.qty === '2,1,1',
    JSON.stringify({ xlsxUpload, xlsxOpened, xlsxEmpty, xlsxPromos, xlsxCards }));

  // A field whose slot is called `#` (a collector number) took the table's
  // set-order column: its cells were number buttons and its header sorted by
  // place in the set.
  await tableSetup();
  await page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    const { editor } = window.TCGForge;
    const footer = editor.objects().find((o) => o.tcgSlot === 'footer');
    const rename = c.beginSlotRename(footer);
    footer.set('tcgSlot', '#');
    c.renameSlot(rename, '#');
    c.cardList().forEach((card, i) => { if (i !== c.activeIndex()) card.values = { ...card.values, '#': `00${i + 1}` }; });
    footer.set('text', '002');
    editor.canvas.requestRenderAll();
  });
  await tableOpen();
  const hashHead = await page.evaluate(() => ({
    cells: document.querySelectorAll('#cardTable [data-cell="#"]').length,
    goes: document.querySelectorAll('#cardTable .ct-go').length,
    setOrder: document.querySelectorAll('#cardTable .ct-sort[data-set-order]').length,
  }));
  await page.click('#cardTable .ct-sort[data-sort="#"]', { timeout: 3000 }).catch(() => {});
  const hashSorted = await page.evaluate(() => ({
    field: document.querySelector('#cardTable .ct-sort[data-sort="#"]')?.closest('th')?.getAttribute('aria-sort'),
    order: document.querySelector('#cardTable .ct-sort[data-set-order]')?.closest('th')?.getAttribute('aria-sort'),
    focused: document.activeElement?.dataset?.sort,
  }));
  await page.fill('#cardTable [data-cell="#"][data-card="0"]', '007', { timeout: 3000 }).catch(() => {});
  await tableFoot('Apply');
  await page.waitForTimeout(400);
  const hashApplied = await page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    c.syncActive();
    return c.cardList().map((card) => card.values['#']).join('|');
  });
  check('a field named # gets its own column in the table, not the set order',
    hashHead.cells === 3 && hashHead.goes === 3 && hashHead.setOrder === 1
      && hashSorted.field === 'ascending' && hashSorted.order === 'none' && hashSorted.focused === '#'
      && hashApplied === '007|002|003',
    JSON.stringify({ hashHead, hashSorted, hashApplied }));

  // 2.5 copies was taken without a word and rounded to 3, where a sheet or
  // file reads it as 2.
  await tableSetup();
  await tableOpen();
  await page.fill('#cardTable input[type="number"][data-card="0"]', '2.5', { timeout: 3000 }).catch(() => {});
  const fractionBox = await page.evaluate(() => ({
    invalid: document.querySelector('#cardTable input[type="number"][data-card="0"]')?.getAttribute('aria-invalid'),
    status: document.getElementById('cardTableStatus')?.textContent || '',
  }));
  await tableFoot('Apply');
  await page.waitForTimeout(300);
  const fractionAfter = await page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    (await import('/js/ui/dialogs.js')).closeModal();
    return c.qtyOf(c.cardList()[0]);
  });
  await tableOpen();
  await page.fill('#cardTable input[type="number"][data-card="0"]', '3', { timeout: 3000 }).catch(() => {});
  await tableFoot('Apply');
  await page.waitForTimeout(400);
  const wholeAfter = await page.evaluate(async () => {
    const c = await import('/js/core/cards.js');
    (await import('/js/ui/dialogs.js')).closeModal();
    return c.qtyOf(c.cardList()[0]);
  });
  check('a fraction in the table’s Copies box is refused, not rounded',
    fractionBox.invalid === 'true' && /not a number is left as it was/.test(fractionBox.status)
      && fractionAfter === 1 && wholeAfter === 3,
    JSON.stringify({ fractionBox, fractionAfter, wholeAfter }));

  // Showcase: Save pressed while a Preview draws is done after it, not
  // dropped; the dialog stays up while the picture is written; and the next
  // dialog still works.
  await tableSetup();
  await page.evaluate(() => {
    const { api } = window.TCGForge;
    window.__smokeShowReal = api.exportImage.bind(api);
    window.__smokeShowSaved = [];
    window.__smokeShowSlow = 0;
    api.exportImage = async (args) => {
      window.__smokeShowWriting = true;
      await new Promise((resolve) => setTimeout(resolve, window.__smokeShowSlow));
      window.__smokeShowSaved.push(args.filename);
      window.__smokeShowWriting = false;
      return { path: `exports/${args.filename}` };
    };
  });
  await page.click('[data-action="showcase"]');
  await page.waitForSelector('#showcaseStyle', { timeout: 5000 }).catch(() => {});
  const bothPressed = await page.evaluate(() => {
    const buttons = [...document.querySelectorAll('#modalFoot .btn')];
    buttons.find((b) => b.textContent === 'Preview')?.click();
    buttons.find((b) => b.textContent === 'Save picture')?.click();
    return document.getElementById('showcaseStatus')?.textContent || '';
  });
  await page.waitForFunction(() => /→|failed/.test(document.getElementById('showcaseStatus')?.textContent || ''), null, { timeout: 20000 }).catch(() => {});
  const saveAfter = await page.evaluate(() => ({
    status: document.getElementById('showcaseStatus')?.textContent || '',
    saved: window.__smokeShowSaved.join(),
  }));
  await page.evaluate(() => { window.__smokeShowSlow = 1500; });
  await showFoot('Save picture');
  await page.waitForFunction(() => window.__smokeShowWriting === true, null, { timeout: 20000 }).catch(() => {});
  await showFoot('Close');
  await page.waitForTimeout(200);
  const heldOpen = await page.evaluate(() => document.getElementById('modalRoot')?.hidden === false && !!document.getElementById('showcaseStyle'));
  await page.waitForFunction(() => window.__smokeShowWriting === false, null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(100);
  const savedTwice = await page.evaluate(() => window.__smokeShowSaved.length);
  await showFoot('Close');
  await page.waitForTimeout(200);
  const closedAfter = await page.evaluate(() => document.getElementById('modalRoot')?.hidden === true);
  await page.click('[data-action="showcase"]');
  await page.waitForSelector('#showcaseStyle', { timeout: 5000 }).catch(() => {});
  await showFoot('Preview');
  await page.waitForFunction(() => /px|failed/.test(document.getElementById('showcaseStatus')?.textContent || ''), null, { timeout: 20000 }).catch(() => {});
  const reopened = await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const out = {
      status: document.getElementById('showcaseStatus')?.textContent || '',
      preview: !!document.querySelector('#modalBody .batch-preview img'),
    };
    api.exportImage = window.__smokeShowReal;
    for (const key of ['__smokeShowReal', '__smokeShowSaved', '__smokeShowSlow', '__smokeShowWriting']) delete window[key];
    (await import('/js/ui/dialogs.js')).closeModal();
    return out;
  });
  check('a showcase Save pressed during a Preview is kept, and the dialog waits for the write',
    /^Drawing cards….* — then saved$/.test(bothPressed)
      && /^3 cards · .*→ exports\/.*-showcase\.png$/.test(saveAfter.status) && /-showcase\.png$/.test(saveAfter.saved)
      && heldOpen && savedTwice === 2 && closedAfter
      && /^3 cards · /.test(reopened.status) && reopened.preview,
    JSON.stringify({ bothPressed, saveAfter, heldOpen, savedTwice, closedAfter, reopened }));
  await pagesFresh();

  /* ---- 0.48.0: QR codes from a card's words; batch runs keep their table ---- */
  // The encoder against codes made by an independent implementation (hashes
  // of the module rows), across levels, a multi-byte text and a version big
  // enough to carry version information.
  const qrEncoded = await page.evaluate(async () => {
    const { encodeQR, qrCapacity } = await import('/js/core/qr.js');
    const hash = async (rows) => {
      const bytes = new TextEncoder().encode(rows.join('\n'));
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      return [...digest].slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('');
    };
    const cases = [
      ['Ember Wyrm', 'M'], ['tcgforge.example/cards/ember-wyrm?ref=print', 'Q'],
      ['Éowyn ✦ {gem}', 'H'], ['0123456789'.repeat(30), 'L'],
    ];
    const out = [];
    for (const [text, level] of cases) {
      const code = encodeQR(text, level);
      const rows = Array.from({ length: code.size }, (_, y) => Array.from(code.modules.slice(y * code.size, (y + 1) * code.size)).join(''));
      out.push(`${level}${code.version}m${code.mask}:${await hash(rows)}`);
    }
    let refused = '';
    try { encodeQR('x'.repeat(qrCapacity('H') + 1), 'H'); } catch (err) { refused = err.message; }
    const fits = encodeQR('x'.repeat(qrCapacity('H')), 'H').version;
    return { out, refused, fits, capacity: ['L', 'M', 'Q', 'H'].map(qrCapacity) };
  });
  check('a QR code is the standard code for its words, at every level and size',
    qrEncoded.out.join() === 'M1m2:bc3fb50a8f46aff1,Q4m6:1e1240856b958167,H3m2:664c00ceca75f495,L11m2:8be19a39c1201091'
      && /more than a QR code holds at level H \(1273\)/.test(qrEncoded.refused) && qrEncoded.fits === 40
      && qrEncoded.capacity.join() === '2953,2331,1663,1273',
    JSON.stringify(qrEncoded));

  // A text layer turned into a code from Properties, given a slot: every card
  // draws its own link, module for module, in every render; the layer comes
  // back from a save as a code.
  await tableSetup();
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const o = editor.insert('text');
    o.set({ text: 'placeholder words that are long enough to widen the box', left: 470, top: 780, tcgSlot: 'link', tcgName: 'Link' });
    editor.canvas.setActiveObject(o);
    editor.emitSelection();
    editor.touch();
  });
  await page.waitForTimeout(200);
  await page.selectOption('#pQr', 'M');
  await page.waitForTimeout(200);
  const qrTurnedOn = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const o = editor.findBySlot('link')[0];
    const ids = c.cardList().map((card) => card.id);
    await c.editCards([
      { id: ids[0], values: { link: 'tcgforge.example/ember' } },
      { id: ids[1], values: { link: 'tcgforge.example/ash-hound?ref=print' } },
    ]);
    const row = [...document.querySelectorAll('#layerList .layer-row')].find((r) => /Link/.test(r.textContent));
    return {
      level: o.tcgQr, square: Math.round(o.width) === Math.round(o.height), width: Math.round(o.width),
      light: o.backgroundColor, ink: o.fill, editable: o.editable,
      badge: !!row && [...row.querySelectorAll('.layer-slot')].some((b) => b.textContent === 'qr'),
      lightRow: !document.getElementById('pQrLightRow').hidden,
    };
  });
  const qrRead = () => page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const { encodeQR } = await import('/js/core/qr.js');
    const { QUIET_ZONE } = await import('/js/core/qrLayer.js');
    const { urls } = await c.renderCardsByIds({ onlyIds: c.cardList().map((card) => card.id) });
    const o = editor.findBySlot('link')[0];
    const box = { left: o.aCoords.tl.x, top: o.aCoords.tl.y, side: o.width * o.scaleX };
    const links = c.cardList().map((card) => card.values?.link || '');
    const out = [];
    for (const [i, url] of urls.entries()) {
      const img = new Image();
      img.src = url;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, img.width, img.height).data;
      const dark = (x, y) => {
        const at = (Math.round(y) * img.width + Math.round(x)) * 4;
        return data[at] + data[at + 1] + data[at + 2] < 384;
      };
      if (!links[i]) {
        // No words: the white square and nothing on it.
        const mid = box.side / 2;
        out.push(dark(box.left + mid, box.top + mid) ? 'ink' : 'blank');
        continue;
      }
      const code = encodeQR(links[i], o.tcgQr);
      const unit = box.side / (code.size + QUIET_ZONE * 2);
      let wrong = 0;
      for (let y = 0; y < code.size; y += 1) {
        for (let x = 0; x < code.size; x += 1) {
          const cx = box.left + (QUIET_ZONE + x + 0.5) * unit;
          const cy = box.top + (QUIET_ZONE + y + 0.5) * unit;
          if (dark(cx, cy) !== !!code.modules[y * code.size + x]) wrong += 1;
        }
      }
      const margin = dark(box.left + unit * 1.5, box.top + unit * 1.5);
      out.push(`${code.version}:${wrong}${margin ? '+margin-ink' : ''}`);
    }
    return out;
  });
  const qrCards = await qrRead();
  const qrReopened = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const p = await import('/js/core/project.js');
    const c = await import('/js/core/cards.js');
    const data = JSON.parse(JSON.stringify(await p.serializeProject({ embed: false })));
    await p.openProjectData(data);
    const o = editor.findBySlot('link')[0];
    return { level: o?.tcgQr, square: !!o && Math.round(o.width) === Math.round(o.height), editable: o?.editable };
  });
  const qrCardsAfter = await qrRead();
  check('a text layer drawn as a QR code holds each card\'s own words, module for module, through a save',
    qrTurnedOn.level === 'M' && qrTurnedOn.square && qrTurnedOn.width === 225 && qrTurnedOn.light === '#ffffff'
      && qrTurnedOn.ink === '#000000' && qrTurnedOn.editable === false && qrTurnedOn.badge && qrTurnedOn.lightRow
      && /^2:0,3:0,blank$/.test(qrCards.join()) && qrCardsAfter.join() === qrCards.join()
      && qrReopened.level === 'M' && qrReopened.square && qrReopened.editable === false,
    JSON.stringify({ qrTurnedOn, qrCards, qrReopened, qrCardsAfter }));

  // Words a code cannot hold are reported like text that does not fit, and
  // the layer goes back to words when it is turned off.
  const qrTooLongState = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const o = editor.findBySlot('link')[0];
    const id = c.cardList()[c.activeIndex()].id;
    await c.editCards([{ id, values: { link: 'w'.repeat(2400) } }]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const q = editor.findBySlot('link')[0];
    const out = {
      reported: editor.overflowing().includes(q),
      notice: !document.getElementById('cardOverflow')?.hidden && /Link/.test(document.getElementById('cardOverflow')?.textContent || ''),
    };
    await c.editCards([{ id, values: { link: 'short' } }]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    out.cleared = !editor.overflowing().length;
    return out;
  });
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.canvas.setActiveObject(editor.findBySlot('link')[0]);
    editor.emitSelection();
  });
  await page.waitForTimeout(150);
  await page.selectOption('#pQr', '');
  await page.waitForTimeout(150);
  const qrOff = await page.evaluate(() => {
    const o = window.TCGForge.editor.findBySlot('link')[0];
    return { level: o.tcgQr ?? null, light: o.backgroundColor, editable: o.editable, text: o.text,
      flat: o.height < o.width, hint: document.getElementById('pQrHint').hidden };
  });
  check('words too long for a QR code are reported, and a code turned off is words again',
    qrTooLongState.reported && qrTooLongState.notice && qrTooLongState.cleared
      && qrOff.level === null && qrOff.light === '' && qrOff.editable === true && qrOff.text === 'short' && qrOff.flat && qrOff.hint,
    JSON.stringify({ qrTooLongState, qrOff }));
  await pagesFresh();

  // A run draws the table it started with: a column switched to another slot
  // mid-run does not change the cards still to come, and another table cannot
  // be loaded under it.
  await page.evaluate(() => {
    const { api, editor } = window.TCGForge;
    window.__smokeHeldReal = api.exportImage.bind(api);
    window.__smokeHeldTitles = [];
    api.exportImage = async (args) => {
      window.__smokeHeldTitles.push(editor.findBySlot('title')[0]?.text || '');
      await new Promise((resolve) => setTimeout(resolve, 250));
      return { path: `exports/smoke-batch-held/${args.filename}` };
    };
  });
  await page.click('[data-action="batch"]');
  await page.waitForSelector('#batchSummary', { timeout: 5000 }).catch(() => {});
  const batchHeldInput = await page.$('#modalBody input[type="file"]');
  await batchHeldInput.setInputFiles({ name: 'held.csv', mimeType: 'text/csv',
    buffer: Buffer.from('title,rules\nAlpha One,a\nBeta Two,b\nGamma Three,c\nDelta Four,d\n') });
  await page.waitForTimeout(300);
  await page.fill('input[placeholder="e.g. core-set"]', 'smoke-batch-held');
  await page.click('#modalFoot .btn.primary');
  await page.waitForFunction(() => window.__smokeHeldTitles.length >= 1, null, { timeout: 10000 }).catch(() => {});
  await page.selectOption('[aria-label="Slot for column title"]', '-');
  await batchHeldInput.setInputFiles({ name: 'other.csv', mimeType: 'text/csv', buffer: Buffer.from('title,rules\nOnly,a\n') });
  await page.waitForTimeout(200);
  const batchHeldDuring = await page.evaluate(() => ({
    summary: document.getElementById('batchSummary').textContent,
    toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '),
  }));
  await page.waitForFunction(() => document.querySelector('#modalFoot .btn.primary')?.textContent === 'Render set', null, { timeout: 30000 }).catch(() => {});
  const batchHeldAfter = await page.evaluate(async () => {
    const { api } = window.TCGForge;
    const out = {
      titles: window.__smokeHeldTitles.join('|'),
      readout: document.querySelector('#modalBody .readout')?.textContent || '',
      toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '),
    };
    api.exportImage = window.__smokeHeldReal;
    delete window.__smokeHeldReal;
    delete window.__smokeHeldTitles;
    (await import('/js/ui/dialogs.js')).closeModal();
    await api.trash('exports/smoke-batch-held').catch(() => {});
    return out;
  });
  check('a batch run keeps the rows and mapping it started with',
    batchHeldAfter.titles === 'Alpha One|Beta Two|Gamma Three|Delta Four'
      && /4 rows × 2 columns from held\.csv/.test(batchHeldDuring.summary) && /Wait for the run to finish/.test(batchHeldDuring.toasts)
      && /4 \/ 4/.test(batchHeldAfter.readout) && /Batch complete: 4 of 4 cards from held\.csv/.test(batchHeldAfter.toasts),
    JSON.stringify({ batchHeldDuring, batchHeldAfter }));
  await pagesFresh();

  // A damaged row number is refused at once, not by building billions of rows.
  const hugeBook = makeBook([{ name: 'Cards', rows: '<row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="4294967295"><c r="A4294967295" t="s"><v>1</v></c></row>' }]);
  const hugeRead = await page.evaluate(async (b64) => {
    const { readWorkbook } = await import('/js/core/workbook.js');
    const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    const started = performance.now();
    let error = '';
    try { await readWorkbook(bytes); } catch (err) { error = err.message; }
    return { error, ms: Math.round(performance.now() - started) };
  }, hugeBook.toString('base64'));
  check('a workbook row past the last a spreadsheet can hold is refused at once',
    /damaged.*row 4294967295/.test(hugeRead.error) && hugeRead.ms < 3000, JSON.stringify(hugeRead));
  await pagesFresh();

  /* ---- 0.49.0: colouring a picture; QR codes on own layers, arcs, capitals ---- */
  // A layer this card changes for itself turned into a code: the code is the
  // layout's, so every card draws it at the narrowed width and in dark ink.
  await tableSetup();
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    const o = editor.insert('text');
    o.set({ text: 'placeholder words that are long enough to widen the box', left: 60, top: 760,
      width: 520, fill: '#f5f0e0', tcgSlot: 'link', tcgName: 'Own link' });
    editor.select([o]);
    editor.touch();
  });
  await page.waitForTimeout(200);
  await page.click('#pCardOnly', { timeout: 3000 }).catch(() => {});
  await page.waitForTimeout(150);
  await page.selectOption('#pQr', 'M');
  await page.waitForTimeout(200);
  const qrOwn = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const read = () => {
      const o = editor.findBySlot('link')[0];
      return { qr: o.tcgQr, width: Math.round(o.width), fill: o.fill, own: !!o.tcgBase };
    };
    const here = read();
    const { project } = window.TCGForge.state;
    await c.switchCard((project.activeCard + 1) % c.cardList().length);
    while (!c.isSettled()) await c.settled();
    return { here, there: read() };
  });
  check('a code turned on for a layer this card changes is narrow and dark on every card',
    qrOwn.here.own && qrOwn.here.width === 225 && qrOwn.here.fill === '#000000'
      && qrOwn.there.qr === 'M' && !qrOwn.there.own && qrOwn.there.width === 225 && qrOwn.there.fill === '#000000',
    JSON.stringify(qrOwn));

  // A code has no line to bend: the arc row goes, and a bend set from script
  // neither sticks nor moves the box.
  const qrArc = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const o = editor.findBySlot('link')[0];
    editor.select([o]);
    await new Promise((r) => setTimeout(r, 150));
    const top = Math.round(o.top);
    const changed = editor.setTextArc(o, 180);
    return { changed, arc: o.tcgArc ?? 0, moved: Math.round(o.top) - top,
      rowHidden: document.getElementById('pArcRow').hidden };
  });
  check('a QR code cannot be arced, and trying does not move it',
    qrArc.changed === false && qrArc.arc === 0 && qrArc.moved === 0 && qrArc.rowHidden,
    JSON.stringify(qrArc));

  // Capitals never reach a code: a link's path is case-sensitive.
  const qrCaps = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const c = await import('/js/core/cards.js');
    const { qrText } = await import('/js/core/qrLayer.js');
    const o = editor.findBySlot('link')[0];
    o.set('tcgUppercase', true);
    editor.select([o]);
    await new Promise((r) => setTimeout(r, 150));
    const caps = document.getElementById('tCaps');
    const ids = c.cardList().map((card) => card.id);
    await c.editCards(ids.map((id, i) => ({ id, values: { link: `tcgforge.example/c/EmberWyrm?id=aB${i}x` } })));
    const words = [];
    for (let i = 0; i < ids.length; i += 1) {
      await c.switchCard(i);
      while (!c.isSettled()) await c.settled();
      words.push(qrText(editor.findBySlot('link')[0]));
    }
    return { words, capsOff: caps.disabled && !caps.classList.contains('on') };
  });
  check('a code holds its words as typed, even on a layer set to capitals',
    qrCaps.capsOff && qrCaps.words.length > 1
      && qrCaps.words.every((w, i) => w === `tcgforge.example/c/EmberWyrm?id=aB${i}x`),
    JSON.stringify(qrCaps));
  await page.evaluate(() => {
    const { editor } = window.TCGForge;
    editor.remove(editor.findBySlot('link'));
    window.TCGForge.state.setDirty(false);
  });

  // A workbook whose strings part is named in another case still reads: part
  // names are matched without case, as Excel does.
  const caseBook = makeBook([{ name: 'Cards', rows: '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
    + '<row r="2"><c r="A2" t="s"><v>5</v></c><c r="B2" t="inlineStr"><is><t>Brave.</t></is></c></row>' }],
  { stringsPart: 'xl/SharedStrings.xml' });
  const xlsxCase = await page.evaluate(async (book) => {
    const { readWorkbook } = await import('/js/core/workbook.js');
    const { sheets } = await readWorkbook(Uint8Array.from(atob(book), (c) => c.charCodeAt(0)));
    return sheets[0].records;
  }, caseBook.toString('base64'));
  check('a workbook\u2019s parts are found whatever the case of their names',
    JSON.stringify(xlsxCase) === JSON.stringify([['title', 'rules'], ['Éowyn', 'Brave.']]),
    JSON.stringify(xlsxCase));

  // Colouring a picture from Properties: a dye keeps shading (white takes the
  // colour, black stays), its amount fades towards the picture, paint fills the
  // shape. Sampled from an export, through WebGL and through 2D alike.
  await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const c = document.createElement('canvas');
    c.width = 90; c.height = 30;
    const x = c.getContext('2d');
    x.fillStyle = '#ffffff'; x.fillRect(0, 0, 30, 30);
    x.fillStyle = '#808080'; x.fillRect(30, 0, 30, 30);
    x.fillStyle = '#000000'; x.fillRect(60, 0, 30, 30);
    const img = await editor.addImage(c.toDataURL('image/png'), { tcgName: 'Smoke tint' });
    img.set({ left: 100, top: 100, scaleX: 3, scaleY: 3, originX: 'left', originY: 'top', angle: 0 });
    img.setCoords();
    editor.select([img]);
  });
  await page.waitForTimeout(250);
  const tintSample = () => page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const img = editor.canvas.getObjects().find((o) => o.tcgName === 'Smoke tint');
    const im = new Image();
    im.src = await editor.toDataURL({ multiplier: 1 });
    await im.decode();
    const c = document.createElement('canvas');
    c.width = im.width; c.height = im.height;
    const x = c.getContext('2d');
    x.drawImage(im, 0, 0);
    const at = (px, py) => Array.from(x.getImageData(px, py, 1, 1).data.slice(0, 3)).join(',');
    editor.select([img]);
    return `${at(145, 145)}|${at(235, 145)}|${at(325, 145)}`;
  });
  const tintSet = (id, value) => page.evaluate(([id, value]) => {
    const n = document.getElementById(id);
    n.value = value;
    n.dispatchEvent(new Event('change', { bubbles: true }));
  }, [id, value]);
  const tintBefore = await page.evaluate(() => ({
    colourOff: document.getElementById('fxTintColour').disabled,
    amountOff: document.getElementById('fxTintAmount').disabled,
  }));
  const tint = { plain: await tintSample() };
  await page.selectOption('#fxTint', 'dye');
  await tintSet('fxTintColour', '#ff0000');
  await page.waitForTimeout(150);
  tint.dye = await tintSample();
  await tintSet('fxTintAmount', '50');
  await page.waitForTimeout(150);
  tint.half = await tintSample();
  tint.label = await page.textContent('#fxTintAmountVal');
  await page.selectOption('#fxTint', 'paint');
  await tintSet('fxTintColour', '#2040ff');
  await tintSet('fxTintAmount', '100');
  await page.waitForTimeout(150);
  tint.paint = await tintSample();
  await page.selectOption('#fxTint', 'dye');
  await tintSet('fxTintAmount', '50');
  await page.waitForTimeout(150);
  tint.halfBlue = await tintSample();
  // The same picture through Fabric's 2D filter path, which runs where WebGL
  // is missing or a picture is larger than its textures.
  const tintBackend = (flat) => page.evaluate((flat) => {
    const { editor } = window.TCGForge;
    fabric.setFilterBackend(flat ? new fabric.Canvas2dFilterBackend() : fabric.initFilterBackend());
    editor.canvas.getObjects().find((o) => o.tcgName === 'Smoke tint').applyFilters();
    editor.canvas.requestRenderAll();
  }, flat);
  await tintBackend(true);
  tint.half2d = await tintSample();
  await page.selectOption('#fxTint', 'paint');
  await page.waitForTimeout(150);
  tint.paint2d = await tintSample(); // half an amount, half the way to the colour
  await page.selectOption('#fxTint', 'dye');
  await page.waitForTimeout(150);
  await tintBackend(false);
  const tintNear = (a, b) => a.split(/[|,]/).every((v, i) => Math.abs(Number(v) - Number(b.split(/[|,]/)[i])) <= 1);
  check('a picture is dyed or painted a colour, by an amount, in every render',
    tintBefore.colourOff && tintBefore.amountOff && tint.plain === '255,255,255|128,128,128|0,0,0'
      && tint.dye === '255,0,0|128,0,0|0,0,0' && tint.half === '255,128,128|128,64,64|0,0,0' && tint.label === '50%'
      && tint.paint === '32,64,255|32,64,255|32,64,255' && tintNear(tint.halfBlue, '144,160,255|72,80,128|0,0,0')
      && tintNear(tint.half2d, tint.halfBlue) && tintNear(tint.paint2d, '144,160,255|80,96,192|16,32,128'),
    JSON.stringify({ ...tintBefore, ...tint }));

  // The colour is the picture's own: kept by a save, shown again in the panel,
  // and carried by Copy style to another picture.
  const tintKept = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const p = await import('/js/core/project.js');
    const { filterValues } = await import('/js/core/effects.js');
    const { copyStyle, pasteStyle } = await import('/js/core/layerStyle.js');
    const find = () => editor.canvas.getObjects().find((o) => o.tcgName === 'Smoke tint');
    const data = await p.serializeProject();
    const saved = data.canvas.objects.find((o) => o.tcgName === 'Smoke tint')?.filters;
    await p.openProjectData(JSON.parse(JSON.stringify(data)));
    const img = find();
    editor.select([img]);
    await new Promise((r) => setTimeout(r, 200));
    const panel = [document.getElementById('fxTint').value, document.getElementById('fxTintColour').value,
      document.getElementById('fxTintAmount').value].join('|');
    const reopened = filterValues(img).tint;
    copyStyle();
    const other = await editor.addImage('/files/assets/icons/star.svg', { assetPath: 'assets/icons/star.svg', tcgName: 'Smoke tint 2' });
    editor.select([other]);
    pasteStyle();
    const pasted = filterValues(other).tint;
    editor.remove([img, other]);
    window.TCGForge.state.setDirty(false);
    return { saved, reopened, panel, pasted };
  });
  check('a picture\u2019s colour is saved, shown again and copied with its style',
    JSON.stringify(tintKept.saved) === '[{"type":"Tint","mode":"dye","color":"#2040ff","alpha":0.5}]'
      && JSON.stringify(tintKept.reopened) === '{"mode":"dye","color":"#2040ff","amount":50}'
      && tintKept.panel === 'dye|#2040ff|50' && JSON.stringify(tintKept.pasted) === JSON.stringify(tintKept.reopened),
    JSON.stringify(tintKept));

  // Slot art: the colour is the slot's look, so a card switch's new picture
  // and every other card's picture wear it too.
  await tableSetup();
  const tintArt = await page.evaluate(async () => {
    const { editor } = window.TCGForge;
    const t = await import('/js/core/templates.js');
    const c = await import('/js/core/cards.js');
    const { applyFilters, filterValues } = await import('/js/core/effects.js');
    const art = '/files/assets/backgrounds/ember.svg';
    const settle = async () => { while (!c.isSettled()) await c.settled(); };
    const active = window.TCGForge.state.project.activeCard;
    const other = (active + 1) % c.cardList().length;
    await t.setFieldImage('art', art, { assetPath: 'assets/backgrounds/ember.svg' });
    const placed = editor.findBySlot('art').find((o) => o.type === 'image');
    applyFilters(placed, { tint: { mode: 'dye', color: '#00ff00', amount: 100 } });
    editor.touch();
    await c.switchCard(other);
    await settle();
    await t.setFieldImage('art', art, { assetPath: 'assets/backgrounds/ember.svg' });
    const there = filterValues(editor.findBySlot('art').find((o) => o.type === 'image')).tint;
    await c.switchCard(active);
    await settle();
    const back = filterValues(editor.findBySlot('art').find((o) => o.type === 'image')).tint;
    window.TCGForge.state.setDirty(false);
    return { there, back };
  });
  check('slot art keeps its colour on every card',
    tintArt.there?.color === '#00ff00' && tintArt.back?.color === '#00ff00' && tintArt.there?.mode === 'dye',
    JSON.stringify(tintArt));

  /* ---- graceful degradation ------------------------------------------- */
  const offlinePage = await browser.newPage();
  await offlinePage.goto(BASE, { waitUntil: 'networkidle' });
  await offlinePage.waitForTimeout(1000);
  await offlinePage.route('**/api/**', (route) => route.abort());
  const offline = await offlinePage.evaluate(async () => {
    const { api } = await import('/js/core/api.js');
    const online = await api.connect();
    const p = await import('/js/core/project.js');
    const res = await p.saveProject({ name: 'Offline Card' }).catch((e) => ({ error: e.message }));
    return { online, saved: res?.saved };
  });
  check('degrades to downloads when the backend is gone',
    offline.online === false && offline.saved === 'download', JSON.stringify(offline));
} catch (err) {
  check(`unexpected failure: ${err.message}`, false);
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('failed:', failed.map((f) => f.name).join(', '));
  process.exit(1);
}
