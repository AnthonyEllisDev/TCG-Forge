/*
 * Properties panel — contextual controls for the current selection:
 * transform, fill (solid/gradient), stroke, shadow, typography, image
 * crop and adjustments, plus layer metadata and template slot binding.
 */

import { $, $$, clamp, isHex, on, setDisabled, toHex } from '../util/dom.js';
import { bus, EVT } from '../util/bus.js';
import { editor, formatShowIf, parseShowIf } from '../core/editor.js';
import { state } from '../core/state.js';
import { history } from '../core/history.js';
import { assets } from '../core/assets.js';
import { labelOf } from '../core/objects.js';
import { cleanArc, textHeightOf } from '../core/arc.js';
import { PLACES, cleanPlace } from '../core/textPlace.js';
import { QR_LEVELS } from '../core/qr.js';
import { QR_LIGHT, qrLevel } from '../core/qrLayer.js';
import {
  MAX_TEXTURE_SCALE, MIN_TEXTURE_SCALE, canTexture, cleanTexture, loadTexture, textureShown,
} from '../core/texture.js';
import { choicesOf, collectFields, parseChoices, setCardClip } from '../core/templates.js';
import {
  activeIndex,
  beginSlotRename,
  canOverride,
  cardList,
  isOverridden,
  isSwitching,
  placeArt,
  renameSlot,
  setOverride,
  settled,
} from '../core/cards.js';
import { toast } from './dialogs.js';
import { openFinishPreview } from './finishPreview.js';
import { FINISHES, cleanFinish, finishLabel } from '../core/finish.js';
import { copiedStyle, copyStyle, pasteStyle } from '../core/layerStyle.js';
import { expandTyped } from './iconPalette.js';
import {
  alphaOf,
  applyCrop,
  applyFilters,
  cleanTint,
  cropValues,
  editGradient,
  editShadow,
  editSolidFill,
  fillColors,
  fillMode,
  filterValues,
  fitImage,
  resetCrop,
  setGradientFill,
  setShadow,
  setSolidFill,
  setStroke,
  shadowValues,
  strokeStyleOf,
  withAlpha,
} from '../core/effects.js';

let syncing = false;
let lockRatio = false;
let replaceInput = null;
// The slot rename being typed into the Field slot box (cards.beginSlotRename).
let slotRename = null;

const el = (id) => document.getElementById(id);

export function initProperties() {
  bindTransform();
  bindFill();
  bindTexture();
  bindStroke();
  bindShadow();
  bindText();
  bindImage();
  bindMeta();
  bindStyle();

  bus.on(EVT.SELECTION, sync);
  bus.on(EVT.STYLE, syncStyle);
  bus.on(EVT.OBJECTS, syncTextValues);
  bus.on(EVT.OBJECTS, syncLayerValues);
  bus.on(EVT.FONTS, populateFonts);
  // A picture dropped into assets/textures is offered at once.
  bus.on(EVT.ASSETS, () => syncTexture(selection()));
  bus.on(EVT.CARD, sync);
  populateFonts();
  sync([]);
}

/* ------------------------------------------------------------- plumbing -- */

function selection() {
  return editor.selection();
}

function apply(fn, { render = true } = {}) {
  if (syncing) return;
  const objs = selection();
  if (!objs.length) return;
  objs.forEach((obj) => fn(obj));
  if (render) editor.canvas.requestRenderAll();
  editor.touch();
}

/** Bind an input to a fabric property with an optional value transform. */
function bindInput(id, handler, event = 'input') {
  const node = el(id);
  if (!node) return;
  on(node, event, (e) => handler(node, e));
}

function setVal(id, value) {
  const node = el(id);
  if (node && node.value !== String(value)) node.value = value;
}

function setChecked(id, value) {
  const node = el(id);
  if (node) node.checked = !!value;
}

function setText(id, value) {
  const node = el(id);
  if (node) node.textContent = value;
}

function toggleBtn(id, active) {
  el(id)?.classList.toggle('on', !!active);
}

/* How solid a colour is has a box of its own beside it, in percent; a colour
   well cannot show it. */

/** Show `alpha` (0 to 1) in a percent box. */
const showAlpha = (id, alpha) => setVal(id, Math.round(alpha * 100));

/** A percent box as 0 to 1; null while it is empty, half-way through a retype. */
function readAlpha(id) {
  const value = el(id).value.trim();
  return value === '' || !Number.isFinite(Number(value)) ? null : clamp(Number(value), 0, 100) / 100;
}

/** The colour a well and its percent box describe together. */
const panelColour = (id, alphaId) => withAlpha(el(id).value, readAlpha(alphaId) ?? 1);

function bindAlpha(id, change) {
  bindInput(id, () => {
    const alpha = readAlpha(id);
    if (alpha !== null) change(alpha);
  });
  // What is left in the box when typing ends is what the layer has.
  bindInput(id, (n) => { n.value = String(Math.round((readAlpha(id) ?? 1) * 100)); sync(); }, 'change');
}

/* ------------------------------------------------------------ transform -- */

function bindTransform() {
  bindInput('pX', (n) => apply((o) => { o.set('left', num(n.value)); o.setCoords(); }));
  bindInput('pY', (n) => apply((o) => { o.set('top', num(n.value)); o.setCoords(); }));

  on(el('pKey'), 'change', () => editor.setKeyLayer(selection()[Number(el('pKey').value)]));
  on(el('pAlignTo'), 'change', () => state.set('alignTo', el('pAlignTo').value));
  on(el('pMatchW'), 'click', () => matchSelection('width'));
  on(el('pMatchH'), 'click', () => matchSelection('height'));
  on(el('pMatchBoth'), 'click', () => matchSelection('both'));
  on(el('pGap'), 'input', () => {
    const gap = Number(el('pGap').value);
    if (el('pGap').value !== '' && Number.isFinite(gap)) state.set('spaceGap', gap);
  });
  on(el('pSpaceH'), 'click', () => spaceSelection('horizontal'));
  on(el('pSpaceV'), 'click', () => spaceSelection('vertical'));

  bindInput('pW', (n) => apply((o) => resize(o, num(n.value), null)));
  bindInput('pH', (n) => apply((o) => resize(o, null, num(n.value))));

  on(el('pLockRatio'), 'click', () => {
    lockRatio = !lockRatio;
    toggleBtn('pLockRatio', lockRatio);
  });

  bindInput('pAngle', (n) => {
    setText('pAngleVal', `${n.value}°`);
    apply((o) => { o.rotate(num(n.value)); o.setCoords(); });
  });

  bindInput('pOpacity', (n) => {
    setText('pOpacityVal', `${n.value}%`);
    apply((o) => o.set('opacity', num(n.value) / 100));
  });

  bindInput('pBlend', (n) => apply((o) => o.set('globalCompositeOperation', n.value)), 'change');
  bindInput('pFlipX', (n) => apply((o) => o.set('flipX', n.checked)), 'change');
  bindInput('pFlipY', (n) => apply((o) => o.set('flipY', n.checked)), 'change');
  bindInput('pClip', (n) => apply((o) => setCardClip(o, n.checked)), 'change');
}

/** Match size, from the panel's buttons; says what it did, or why nothing changed. */
function matchSelection(dimension) {
  const result = editor.matchSize(dimension);
  if (!result) return;
  const what = dimension === 'both' ? 'size' : dimension;
  const key = labelOf(editor.keyLayer());
  const said = result.changed
    ? [`Matched the ${what} of ${result.changed === 1 ? '1 layer' : `${result.changed} layers`} to ${key}.`]
    : [`Nothing changed — the other layers already have ${key}'s ${what}, or are locked.`];
  if (result.skipped) {
    said.push(result.skipped === 1
      ? 'A text box keeps its height: it follows its words.'
      : `${result.skipped} text boxes keep their height: it follows their words.`);
  }
  toast(said.join(' '), result.changed ? 'ok' : 'warn');
}

/** Space by a typed gap, from the panel's buttons; says what it did, or why nothing moved. */
function spaceSelection(axis) {
  const raw = el('pGap').value.trim();
  const gap = Number(raw);
  if (raw === '' || !Number.isFinite(gap)) {
    toast('Type the gap in pixels first — 0 butts the layers together.', 'warn');
    el('pGap').focus();
    return;
  }
  const limit = Math.max(state.card.width, state.card.height);
  const used = clamp(Math.round(gap * 100) / 100, -limit, limit);
  const key = labelOf(editor.keyLayer());
  if (!editor.distribute(axis, { gap: used })) {
    toast('Select two or more layers to space them by a gap.', 'warn');
    return;
  }
  toast(`Spaced ${used} px apart ${axis === 'vertical' ? 'down' : 'across'} the card, from ${key}.`, 'ok');
}

/** The several-layers block: which one is the key, and whether there is anything to match. */
function syncSeveral(objs) {
  const box = el('pSeveral');
  if (!box) return;
  box.hidden = objs.length < 2;
  if (box.hidden) return;
  const key = editor.keyLayer();
  const seen = new Map();
  const options = objs.map((obj, index) => {
    const name = labelOf(obj);
    const count = (seen.get(name) || 0) + 1;
    seen.set(name, count);
    // Two layers called "Rectangle" must still be told apart in the list.
    return new Option(count > 1 ? `${name} (${count})` : name, String(index));
  });
  el('pKey').replaceChildren(...options);
  el('pKey').value = String(Math.max(0, objs.indexOf(key)));
  setVal('pAlignTo', ['selection', 'key', 'card'].includes(state.settings.alignTo) ? state.settings.alignTo : 'selection');
  const others = objs.some((obj) => obj !== key && obj.selectable !== false);
  ['pMatchW', 'pMatchH', 'pMatchBoth', 'pSpaceH', 'pSpaceV'].forEach((id) => { el(id).disabled = !others; });
  if (document.activeElement !== el('pGap')) {
    const gap = Number(state.settings.spaceGap);
    el('pGap').value = String(Number.isFinite(gap) ? gap : 0);
  }
}

function resize(obj, width, height) {
  if (width !== null) {
    const w = Math.max(1, width);
    // A text box stretched by its corner keeps its scale, and the box shows
    // the scaled size; the width typed is that size, not the unscaled one.
    if (obj.type === 'textbox') {
      const sx = obj.scaleX || 1;
      // Whatever the box shows beyond width × scale is its stroke (as Match).
      const extra = obj.getScaledWidth() - obj.width * sx;
      obj.set('width', Math.max(1, w - extra) / sx);
      refit(obj);
    } else {
      const was = obj.scaleX || 1;
      obj.set('scaleX', editor.scaleToShow(obj, 'x', w));
      // Both sides grow by the same factor; a layer already stretched one way
      // keeps its shape rather than going back to the one it was drawn with.
      if (lockRatio) obj.set('scaleY', (obj.scaleY || 1) * (obj.scaleX / was));
    }
  }
  if (height !== null) {
    const h = Math.max(1, height);
    if (obj.type === 'textbox') {
      // The box shown includes an arc's bend; the fit is for the words.
      obj.set('tcgFitHeight', Math.max(1, h / (obj.scaleY || 1) - (obj._arcSag || 0)));
      if (obj.tcgAutoFit) editor.autoFitText(obj);
    } else {
      const was = obj.scaleY || 1;
      obj.set('scaleY', editor.scaleToShow(obj, 'y', h));
      if (lockRatio) obj.set('scaleX', (obj.scaleX || 1) * (obj.scaleY / was));
    }
  }
  obj.setCoords();
  // The side that followed is shown in the other box.
  if (lockRatio && obj.type !== 'textbox') {
    if (width !== null) setVal('pH', Math.round(obj.getScaledHeight()));
    else setVal('pW', Math.round(obj.getScaledWidth()));
  }
}

/**
 * Fit a text layer's words to its box again after something that changes the
 * room they take. Left alone, they ran out of the box — and were reported as
 * too long at the smallest size — until the next keystroke or card switch.
 */
function refit(obj) {
  if (isText(obj) && obj.tcgAutoFit) editor.autoFitText(obj);
}

/* ----------------------------------------------------------------- fill -- */

const panelGradient = (type) => ({
  type,
  from: panelColour('gradA', 'gradAAlpha'),
  to: panelColour('gradB', 'gradBAlpha'),
  angle: num(el('gradAngle').value),
});

function bindFill() {
  for (const btn of $$('#fillMode .seg-btn')) {
    on(btn, 'click', () => {
      const mode = btn.dataset.mode;
      $$('#fillMode .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      el('fillSolid').hidden = mode !== 'solid';
      el('fillGradient').hidden = mode !== 'linear' && mode !== 'radial';
      // A fade that starts clear would leave a plain fill nobody can see.
      if (mode === 'solid' && readAlpha('pFillAlpha') === 0) setVal('pFillAlpha', 100);
      apply((o) => {
        // Already filled this way; several layers may each have their own.
        if (fillMode(o) === mode) return;
        if (mode === 'none') setSolidFill(o, '');
        else if (mode === 'solid') setSolidFill(o, panelColour('pFill', 'pFillAlpha'));
        else if (!editGradient(o, { type: mode })) setGradientFill(o, panelGradient(mode));
      });
    });
  }

  bindInput('pFill', (n) => {
    setVal('pFillHex', n.value);
    apply((o) => editSolidFill(o, { color: n.value }));
  });
  bindInput('pFillHex', (n) => {
    if (!isHex(n.value)) return;
    setVal('pFill', toHex(n.value));
    apply((o) => editSolidFill(o, { color: toHex(n.value) }));
  });
  bindAlpha('pFillAlpha', (alpha) => apply((o) => editSolidFill(o, { alpha })));

  // Only what was touched is sent: the panel shows the two ends and an angle,
  // and the gradient may hold more than that.
  const gradientUpdate = (change) => {
    const mode = $('#fillMode .seg-btn.active')?.dataset.mode || 'linear';
    if (mode !== 'linear' && mode !== 'radial') return;
    setText('gradAngleVal', `${el('gradAngle').value}°`);
    apply((o) => {
      if (!editGradient(o, change)) setGradientFill(o, panelGradient(mode));
    });
  };
  bindInput('gradA', (n) => gradientUpdate({ from: n.value }));
  bindInput('gradB', (n) => gradientUpdate({ to: n.value }));
  bindAlpha('gradAAlpha', (fromAlpha) => gradientUpdate({ fromAlpha }));
  bindAlpha('gradBAlpha', (toAlpha) => gradientUpdate({ toAlpha }));
  bindInput('gradAngle', (n) => gradientUpdate({ angle: num(n.value) }));
}

/* -------------------------------------------------------------- texture -- */

/** The selected layers a texture can go on. */
const texturable = () => selection().filter((obj) => canTexture(obj));

function bindTexture() {
  bindInput('pTexture', async (n) => {
    const path = n.value;
    const layers = texturable();
    if (!layers.length) return;
    if (!path) {
      apply((o) => editor.setTexture(o, null));
      syncTexture(selection());
      return;
    }
    const scale = textureScale();
    // Loaded before it is set, so the layer is never drawn waiting for it.
    const picture = await loadTexture({ path });
    if (!picture) {
      toast(`Could not load ${path} as a picture.`, 'err');
      syncTexture(selection());
      return;
    }
    // The selection may have changed while the picture loaded; only the
    // layers it was chosen for take it.
    const now = texturable();
    if (now.length !== layers.length || now.some((obj, i) => obj !== layers[i])) return;
    apply((o) => editor.setTexture(o, { path, scale: cleanTexture(o.tcgTexture)?.scale ?? scale }));
    syncTexture(selection());
  }, 'change');
  bindInput('pTextureScale', (n) => {
    if (n.validity.badInput || n.value === '') return;
    apply((o) => {
      const texture = cleanTexture(o.tcgTexture);
      if (texture) editor.setTexture(o, { ...texture, scale: Number(n.value) });
    });
  });
  on(el('pTextureScale'), 'change', () => syncTexture(selection()));
}

/** The size typed in the box, or 100. */
function textureScale() {
  const node = el('pTextureScale');
  const value = Number(node.value);
  if (node.value === '' || !Number.isFinite(value)) return 100;
  return clamp(Math.round(value), MIN_TEXTURE_SCALE, MAX_TEXTURE_SCALE);
}

/**
 * Offer every picture in assets/textures, and keep a texture the layer names
 * that is not there (moved, renamed, embedded in the file) in the list as it
 * is, so choosing nothing new never drops it.
 */
function syncTexture(objs) {
  const row = el('textureRow');
  const select = el('pTexture');
  const hint = el('pTextureHint');
  if (!row || !select) return;
  const layers = (objs || []).filter((obj) => canTexture(obj));
  row.hidden = !layers.length;
  if (!layers.length) {
    hint.hidden = true;
    return;
  }
  const texture = cleanTexture(layers[0].tcgTexture);
  const listed = (assets.index.textures || []).map((item) => ({ path: item.path, name: item.name }));
  const options = [new Option('None', '')];
  for (const item of listed) options.push(new Option(item.name, item.path));
  const current = texture ? texture.path || '' : '';
  if (texture && !listed.some((item) => item.path === current)) {
    const name = current ? current.split('/').pop() : 'embedded picture';
    options.push(new Option(textureShown(texture) ? name : `${name} (missing)`, current));
  }
  const key = options.map((o) => `${o.value}=${o.text}`).join('|');
  if (select.dataset.options !== key) {
    select.replaceChildren(...options);
    select.dataset.options = key;
  }
  select.value = current;
  const scale = el('pTextureScale');
  scale.disabled = !texture;
  if (document.activeElement !== scale) setVal('pTextureScale', texture ? texture.scale : 100);
  if (texture && !textureShown(texture)) {
    hint.textContent = `${current || 'The embedded texture'} cannot be loaded, so the fill is drawn instead.`;
    hint.hidden = false;
  } else if (!listed.length && !texture) {
    hint.textContent = 'Put pictures in workspace/assets/textures to tile them through the fill.';
    hint.hidden = false;
  } else {
    hint.hidden = true;
  }
}

/* --------------------------------------------------------------- stroke -- */

function bindStroke() {
  // Only what was touched, or several layers would all take the first one's
  // colour and dashes along with a new width. A layer with no outline yet
  // needs the colour too, to have one at all.
  const update = (change) =>
    apply((o) => setStroke(o, o.stroke
      ? change
      : { color: el('pStroke').value, alpha: readAlpha('pStrokeAlpha') ?? 1, ...change }));

  bindInput('pStroke', (n) => {
    setVal('pStrokeHex', n.value);
    update({ color: n.value });
  });
  bindInput('pStrokeHex', (n) => {
    if (!isHex(n.value)) return;
    setVal('pStroke', toHex(n.value));
    update({ color: toHex(n.value) });
  });
  bindAlpha('pStrokeAlpha', (alpha) => update({ alpha }));
  bindInput('pStrokeWidth', (n) => update({ width: num(n.value) }));
  bindInput('pStrokeStyle', (n) => update({ style: n.value }), 'change');
  bindInput('pPaintFirst', (n) => apply((o) => o.set('paintFirst', n.checked ? 'stroke' : 'fill')), 'change');
  bindInput('pRadius', (n) =>
    apply((o) => {
      if (o.type !== 'rect') return;
      o.set({ rx: num(n.value), ry: num(n.value) });
    })
  );
}

/* --------------------------------------------------------------- shadow -- */

function bindShadow() {
  // As with the outline: a layer that has a shadow changes only what was
  // touched; one without gets the shadow the panel describes.
  const update = (change = {}) => {
    const on_ = el('shadowOn').checked;
    el('shadowControls').hidden = !on_;
    apply((o) => {
      if (on_ && editShadow(o, change)) return;
      setShadow(o, {
        on: on_,
        color: panelColour('shadowColor', 'shadowAlpha'),
        blur: num(el('shadowBlur').value),
        x: num(el('shadowX').value),
        y: num(el('shadowY').value),
      });
    });
  };

  bindInput('shadowOn', () => update(), 'change');
  bindInput('shadowColor', (n) => {
    setVal('shadowHex', n.value);
    update({ color: n.value });
  });
  bindInput('shadowHex', (n) => {
    if (!isHex(n.value)) return;
    setVal('shadowColor', toHex(n.value));
    update({ color: toHex(n.value) });
  });
  bindAlpha('shadowAlpha', (alpha) => update({ alpha }));
  bindInput('shadowBlur', (n) => {
    setText('shadowBlurVal', n.value);
    update({ blur: num(n.value) });
  });
  bindInput('shadowX', (n) => update({ x: num(n.value) }));
  bindInput('shadowY', (n) => update({ y: num(n.value) }));

  on(el('shadowGlowPreset'), 'click', () => {
    const obj = selection()[0];
    const colour = typeof obj?.fill === 'string' ? toHex(obj.fill, '#5b7cfa') : '#5b7cfa';
    setChecked('shadowOn', true);
    setVal('shadowColor', colour);
    setVal('shadowHex', colour);
    setVal('shadowAlpha', 100);
    setVal('shadowBlur', 34);
    setVal('shadowX', 0);
    setVal('shadowY', 0);
    setText('shadowBlurVal', '34');
    el('shadowControls').hidden = false;
    apply((o) => setShadow(o, { on: true, color: colour, blur: 34, x: 0, y: 0 }));
  });
}

/* ----------------------------------------------------------------- text -- */

/*
 * A card switch is about to write the words of every field, and a slot's name
 * is what the other cards' words are kept under. Typed while the incoming card
 * is being drawn, words landed on neither card and a new name left the others
 * behind; so for that moment the box refuses, as Card Fields does. An undo
 * step still loading is about to replace the layer itself.
 */
function refuseMidSwitch(id, held) {
  on(el(id), 'beforeinput', (e) => {
    if ((!isSwitching() && !history.locked) || !held(selection()[0])) return;
    e.preventDefault();
    history.settled().then(settled).then(sync);
  });
}

function bindText() {
  refuseMidSwitch('pText', (obj) => !!obj?.tcgSlot);
  refuseMidSwitch('pSlot', () => true);
  refuseMidSwitch('pChoices', () => true);
  bindInput('pText', (n, e) => {
    expandTyped(n, e);
    apply((o) => {
      if (!isText(o)) return;
      o.set('text', o.tcgUppercase && !qrLevel(o) ? n.value.toUpperCase() : n.value);
      if (o.tcgAutoFit) editor.autoFitText(o);
    });
  });

  bindInput('pFontFamily', (n) => apply((o) => { o.set('fontFamily', n.value); refit(o); }), 'change');
  bindInput('pFontSize', (n) =>
    apply((o) => {
      const size = clamp(num(n.value), 4, 400);
      o.set('fontSize', size);
      // Auto-fit never grows text past tcgFitSize, so a size typed here that
      // did not move the cap was taken back by the next keystroke in the text.
      // The size asked for here is the new design size; fit to it at once.
      if (isText(o) && o.tcgAutoFit) {
        o.set('tcgFitSize', size);
        editor.autoFitText(o);
      }
    })
  );
  bindInput('pLineHeight', (n) => apply((o) => { o.set('lineHeight', num(n.value) || 1.16); refit(o); }));
  bindInput('pCharSpacing', (n) => apply((o) => { o.set('charSpacing', num(n.value)); refit(o); }));

  on(el('tBold'), 'click', () => toggleText('fontWeight', 'bold', 'normal', 'tBold'));
  on(el('tItalic'), 'click', () => toggleText('fontStyle', 'italic', 'normal', 'tItalic'));
  on(el('tUnderline'), 'click', () => toggleFlag('underline', 'tUnderline'));
  on(el('tStrike'), 'click', () => toggleFlag('linethrough', 'tStrike'));

  on(el('tCaps'), 'click', () => {
    const first = selection()[0];
    const next = !first?.tcgUppercase;
    toggleBtn('tCaps', next);
    apply((o) => {
      // A code holds its words exactly (a link's path is case-sensitive).
      if (!isText(o) || qrLevel(o)) return;
      o.set('tcgUppercase', next);
      o.set('text', next ? String(o.text).toUpperCase() : String(o.text));
      refit(o);
    });
  });

  for (const btn of $$('[data-textalign]')) {
    on(btn, 'click', () => {
      const value = btn.dataset.textalign;
      $$('[data-textalign]').forEach((b) => b.classList.toggle('on', b === btn));
      apply((o) => o.set('textAlign', value));
    });
  }

  // The arc commits as the slider moves, like the other sliders here; history
  // waits for the changes to settle, so a quick sweep is one undo step.
  bindInput('pArc', (n) => {
    if (syncing) return;
    const obj = selection()[0];
    if (selection().length !== 1 || !editor.setTextArc(obj, num(n.value))) return;
    syncArc(obj);
    syncPlace(obj);
  });
  on(el('pArcFlat'), 'click', () => {
    const obj = selection()[0];
    if (selection().length !== 1 || !editor.setTextArc(obj, 0)) return;
    syncArc(obj);
    syncPlace(obj);
    // The button disables itself; keep the keyboard where it was working.
    el('pArc')?.focus();
  });

  bindInput('pAutoFit', (n) =>
    apply((o) => {
      if (!isText(o)) return;
      o.set('tcgAutoFit', n.checked);
      el('pFitMin').disabled = !n.checked;
      if (n.checked) {
        o.set('tcgFitHeight', o.tcgFitHeight || textHeightOf(o));
        o.set('tcgFitSize', o.tcgFitSize || o.fontSize);
      }
      // Off, the box goes and so does the room kept around the words in it.
      editor.measureText(o);
      syncPlace(o);
    }),
    'change'
  );

  // Committed on every keystroke like the other boxes here: a click on the
  // canvas changes the selection before the box would report a change.
  bindInput('pFitMin', (n) =>
    apply((o) => {
      if (!isText(o)) return;
      const size = Math.round(Number(n.value));
      o.set('tcgFitMin', n.value.trim() && size >= 1 ? Math.min(size, 400) : undefined);
      editor.autoFitText(o);
    })
  );

  el('pVAlign')?.replaceChildren(
    ...PLACES.map((place) => new Option(PLACE_LABELS[place], place))
  );
  bindInput('pVAlign', (n) => apply((o) => editor.setTextPlace(o, n.value)), 'change');

  el('pQr')?.replaceChildren(
    new Option('Words', ''),
    ...QR_LEVELS.map((level) => new Option(QR_LABELS[level], level))
  );
  bindInput('pQr', (n) => {
    apply((o) => editor.setQrCode(o, n.value));
    // A code has no capitals and no bend; the words get both back.
    const obj = selection()[0];
    syncQr(obj);
    syncArc(obj);
    syncCaps(obj);
  }, 'change');
  bindInput('pQrLight', (n) =>
    apply((o) => {
      if (!qrLevel(o)) return;
      o.set('backgroundColor', n.checked ? QR_LIGHT : '');
      o.dirty = true;
    }), 'change');

  bindInput('pSlot', (n) => {
    // Renaming one layer's slot carries every card's words to the new name
    // (several layers at once would each need their own; those are renamed
    // as they always were).
    const objs = selection();
    if (!syncing && objs.length === 1) {
      if (slotRename?.obj !== objs[0] || !renameSlot(slotRename, n.value)) {
        slotRename = beginSlotRename(objs[0]);
        renameSlot(slotRename, n.value);
      }
    }
    apply((o) => o.set('tcgSlot', n.value.trim() || undefined), { render: false });
    syncNumberingLocks(selection()[0]);
  });
  // The next time the box is typed in is a new rename, worked out from the
  // cards as they are then.
  on(el('pSlot'), 'blur', () => { slotRename = null; });

  // Kept as each key is typed, like the slot; Card Fields redraws its list
  // from the layer, so a blank line typed on the way to the next word is
  // dropped there and stays in this box.
  bindInput('pChoices', (n) => {
    apply((o) => {
      if (isText(o)) o.set('tcgChoices', parseChoices(n.value));
    }, { render: false });
    choicesShownFor = selection()[0] || null;
  });

  bindInput('pNumbering', (n) => {
    apply((o) => {
      if (isText(o)) o.set('tcgNumbering', n.value.trim() || undefined);
    });
    syncNumberingLocks(selection()[0]);
  });
}

/**
 * Whether the layer is the card on screen's own. Artwork slots and
 * multi-layer selections cannot be, and the hint says why rather than leaving
 * a dead box.
 */
function syncCardOnly(obj, multi) {
  const box = el('pCardOnly');
  if (!box) return;
  const allowed = !multi && canOverride(obj);
  box.checked = !multi && isOverridden(obj);
  box.disabled = !allowed;
  let hint = 'Move, resize, turn, fade or recolour this layer on the card on screen without changing the rest of the set.';
  if (multi) hint = 'Pick a single layer to change it on this card alone.';
  else if (!allowed) hint = 'Artwork already changes with every card, so its layer cannot be changed for one card alone.';
  else if (box.checked) hint = 'Where this layer sits, its size, turn, opacity and colour now belong to this card. Untick to put it back as the rest of the set has it.';
  setText('pCardOnlyHint', hint);
}

/**
 * A numbered layer's text is written by its pattern and a slot's by the card,
 * so a layer is one or the other: each box is disabled while the other is set,
 * and the Text box is disabled while a pattern is.
 */
function syncNumberingLocks(obj) {
  if (!obj) return;
  const numbered = !!String(obj.tcgNumbering ?? '').trim();
  const slotted = !!obj.tcgSlot;
  el('pText').disabled = numbered && !slotted;
  el('pSlot').disabled = numbered && !slotted;
  el('pNumbering').disabled = slotted;
  // A list belongs to a field; without a slot there is nothing to offer it in.
  el('pChoices').disabled = !slotted;
}

/** The layer whose list the Choices box last showed. */
let choicesShownFor = null;

/**
 * Show a layer's choices, one per line. Not while the box is being typed in
 * for this same layer (the blank line just typed would vanish under the
 * caret) — but a canvas click moves the selection before the box blurs, and
 * then it must show the new layer's list, or the next key writes the old
 * one onto it.
 */
function syncChoices(obj) {
  const box = el('pChoices');
  if (!box) return;
  if (document.activeElement !== box || choicesShownFor !== obj) {
    const lines = Array.isArray(obj.tcgChoices) ? obj.tcgChoices.join('\n') : '';
    if (box.value !== lines) box.value = lines;
  }
  choicesShownFor = obj;
}

function toggleText(prop, onValue, offValue, buttonId) {
  const first = selection()[0];
  const next = first?.[prop] === onValue ? offValue : onValue;
  toggleBtn(buttonId, next === onValue);
  apply((o) => { o.set(prop, next); refit(o); });
}

function toggleFlag(prop, buttonId) {
  const first = selection()[0];
  const next = !first?.[prop];
  toggleBtn(buttonId, next);
  apply((o) => o.set(prop, next));
}

const isText = (o) => o && (o.type === 'textbox' || o.type === 'i-text' || o.type === 'text');

/* ---------------------------------------------------------------- image -- */

function bindImage() {
  const cropUpdate = () => {
    setText('cropWVal', `${el('cropW').value}%`);
    setText('cropHVal', `${el('cropH').value}%`);
    setText('panXVal', `${el('panX').value}%`);
    setText('panYVal', `${el('panY').value}%`);
    apply((o) => {
      if (o.type !== 'image') return;
      applyCrop(o, {
        w: num(el('cropW').value),
        h: num(el('cropH').value),
        x: num(el('panX').value),
        y: num(el('panY').value),
      });
    });
  };
  ['cropW', 'cropH', 'panX', 'panY'].forEach((id) => bindInput(id, cropUpdate));

  const fxUpdate = () => {
    setText('fxBrightVal', el('fxBright').value);
    setText('fxContrastVal', el('fxContrast').value);
    setText('fxSatVal', el('fxSat').value);
    setText('fxBlurVal', el('fxBlur').value);
    const tint = readTint();
    syncTintRow(tint);
    apply((o) => {
      if (o.type !== 'image') return;
      applyFilters(o, {
        brightness: num(el('fxBright').value),
        contrast: num(el('fxContrast').value),
        saturation: num(el('fxSat').value),
        blur: num(el('fxBlur').value),
        grayscale: el('fxGray').checked,
        sepia: el('fxSepia').checked,
        invert: el('fxInvert').checked,
        tint,
      });
    });
  };
  ['fxBright', 'fxContrast', 'fxSat', 'fxBlur'].forEach((id) => bindInput(id, fxUpdate, 'change'));
  ['fxGray', 'fxSepia', 'fxInvert', 'fxTint', 'fxTintColour', 'fxTintAmount'].forEach((id) =>
    bindInput(id, fxUpdate, 'change'));

  on(document, 'click', (e) => {
    const action = e.target.closest('[data-action]')?.dataset.action;
    if (!action) return;
    const img = selection()[0];
    if (!img || img.type !== 'image') return;

    if (action === 'img-fit' || action === 'img-fill') {
      const box = img.tcgArtBox || {
        left: 0,
        top: 0,
        width: state.card.width,
        height: state.card.height,
      };
      fitImage(img, box, action === 'img-fill' ? 'cover' : 'contain');
      editor.canvas.requestRenderAll();
      editor.touch();
    } else if (action === 'img-reset') {
      resetCrop(img);
      editor.canvas.requestRenderAll();
      editor.touch();
      sync();
    } else if (action === 'img-replace') {
      openReplaceDialog(img);
    }
  });
}

function openReplaceDialog(img) {
  if (!replaceInput) {
    replaceInput = document.createElement('input');
    replaceInput.type = 'file';
    replaceInput.accept = 'image/*';
    replaceInput.hidden = true;
    document.body.append(replaceInput);
  }
  if (isSwitching()) {
    toast('The card is still changing — try again in a moment.', 'err');
    return;
  }
  // The card the picture was chosen on. Uploading takes a moment, and a card
  // switch meanwhile carried the replacement onto the incoming card (when
  // both show the same file, the layer is kept across the switch) or onto a
  // layer no longer on the canvas.
  const card = cardList()[activeIndex()]?.id;
  replaceInput.onchange = async () => {
    const file = replaceInput.files?.[0];
    if (!file) return;
    const target = img;
    try {
      await placeArt(() => replaceImage(target, file, card));
    } catch (err) {
      toast(`Could not replace the image: ${err.message}`, 'err');
    } finally {
      replaceInput.value = '';
    }
  };
  replaceInput.click();
}

/*
 * Run as a placement, so a card switch waits for it and the picture lands on
 * the card it was chosen on.
 */
async function replaceImage(picked, file, card) {
  if (cardList()[activeIndex()]?.id !== card || !picked.canvas) {
    throw new Error('the card changed before the picture arrived');
  }
  // The picked file has to become something the project can find again,
  // so it goes through the library rather than onto the canvas as a
  // short-lived blob: URL.
  const source = await assets.sourceForFile(file, 'art');
  const element = await loadImageElement(source.url);
  // An undo during the upload reloads the canvas, and the layer picked is no
  // longer the one on screen; the replacement goes to the layer that now
  // stands in its place, or is refused out loud rather than set on nothing.
  await history.settled();
  const target = picked.canvas ? picked : editor.objects().find((o) => o.tcgId && o.tcgId === picked.tcgId && o.type === 'image');
  if (!target || cardList()[activeIndex()]?.id !== card) {
    throw new Error('the card changed before the picture arrived');
  }
  // A layer picked up into a selection during the upload has its position
  // in the selection's plane, while the footprint below is in card pixels;
  // fitting across the two threw the picture half a card away. Let go of
  // the selection so the picture sits on the card again first.
  if (target.group && editor.canvas.getActiveObject() === target.group) {
    editor.canvas.discardActiveObject();
  }
  // Art that did not come in through a slot has no window of its own; the
  // room it takes on the card now is the window. Keeping the old scale
  // instead made a 3000 px picture's replacement land at a tenth of the size.
  const centre = target.getCenterPoint();
  const footprint = target.tcgArtBox || {
    left: centre.x - target.getScaledWidth() / 2,
    top: centre.y - target.getScaledHeight() / 2,
    width: target.getScaledWidth(),
    height: target.getScaledHeight(),
  };
  target.setElement(element);
  target.set({
    _baseWidth: element.naturalWidth,
    _baseHeight: element.naturalHeight,
    width: element.naturalWidth,
    height: element.naturalHeight,
    cropX: 0,
    cropY: 0,
    tcgAsset: source.path,
  });
  fitImage(target, footprint, target.tcgArtBox ? 'cover' : 'contain');
  target.setCoords();
  editor.canvas.requestRenderAll();
  editor.touch();
}

function loadImageElement(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('the file could not be decoded as an image'));
    image.src = url;
  });
}

/* ----------------------------------------------------------------- meta -- */

function bindMeta() {
  bindInput('pShowIf', (n) => {
    const rule = showIfRule();
    apply((o) => {
      o.set('tcgShowIf', rule || undefined);
      // The condition was holding the layer out of sight; without one it is
      // simply a layer again, and a layer nobody hid should be seen.
      if (!rule) o.set('visible', true);
    });
    // The Visible box changes hands with the condition, and the value box
    // shows only for an "is" rule, so redraw the panel.
    sync();
    if (wantsValue(n.value)) el('pShowIfValue')?.focus();
  }, 'change');
  // Committed on every keystroke, like the name box, so a click on another
  // layer cannot carry the typing away with the selection.
  bindInput('pShowIfValue', () => {
    if (!wantsValue(el('pShowIf')?.value)) return;
    const rule = showIfRule();
    apply((o) => o.set('tcgShowIf', rule || undefined));
  });
  // On every keystroke, not on `change`: clicking another layer on the canvas
  // changes the selection on mousedown, before the box loses focus, so the
  // resync wrote the new layer's name over the typing and `change` never came.
  bindInput('pName', (n) => apply((o) => o.set('tcgName', n.value.trim() || undefined), { render: false }));
  bindInput('pVisible', (n) => apply((o) => o.set('visible', n.checked)), 'change');
  bindInput('pNoPrint', (n) => apply((o) => o.set('tcgNoPrint', n.checked || undefined), { render: false }), 'change');
  el('pFinish')?.replaceChildren(
    new Option('None', ''),
    ...FINISHES.map((finish) => new Option(finishLabel(finish), finish))
  );
  bindInput('pFinish', (n) => apply((o) => o.set('tcgFinish', cleanFinish(n.value)), { render: false }), 'change');
  bindInput('pFinishPreview', () => openFinishPreview(), 'click');
  bindInput('pCardOnly', (n) => {
    if (syncing) return;
    const objs = selection();
    if (objs.length === 1) setOverride(objs[0], n.checked);
    syncCardOnly(objs[0], objs.length > 1);
  }, 'change');
  bindInput('pLocked', (n) =>
    apply((o) => {
      const locked = n.checked;
      o.set({
        selectable: !locked,
        evented: !locked,
        hasControls: !locked,
        lockMovementX: locked,
        lockMovementY: locked,
        lockRotation: locked,
        lockScalingX: locked,
        lockScalingY: locked,
      });
    }),
    'change'
  );
}

/* ---------------------------------------------------------------- style -- */

function bindStyle() {
  on(el('pCopyStyle'), 'click', copyLayerStyle);
  on(el('pPasteStyle'), 'click', pasteLayerStyle);
}

/** Copy the selected layer's style, saying what was kept. Also Ctrl+Alt+C. */
export function copyLayerStyle() {
  const style = copyStyle();
  if (!style) {
    toast('Pick one layer to copy its style.', 'warn');
    return;
  }
  toast(`Copied the style of ${style.from} — select layers and paste it.`, 'ok');
}

/** Paste the copied style onto the selection, saying how it went. Also Ctrl+Alt+V. */
export function pasteLayerStyle() {
  if (!copiedStyle()) {
    toast('Copy a layer\'s style first.', 'warn');
    return;
  }
  const count = pasteStyle();
  if (count === null) toast('The card is still changing — paste again in a moment.', 'warn');
  else if (!count) toast('Select the layers to give the style to.', 'warn');
  else toast(`Pasted the style of ${copiedStyle().from} onto ${count === 1 ? 'one layer' : `${count} layers`}.`, 'ok');
}

function syncStyle() {
  const objs = selection();
  const held = copiedStyle();
  setDisabled(el('pCopyStyle'), objs.length !== 1);
  setDisabled(el('pPasteStyle'), !held || !objs.length);
  setText('pStyleHint', held
    ? `Holding the style of ${held.from}. Paste gives the selected layers its fill, outline, shadow and typeface — position, size and words stay.`
    : 'Copy one layer\'s fill, outline, shadow and typeface, then paste them onto others. Position, size and words stay as they are.');
}

/* ----------------------------------------------------------------- sync -- */

function populateFonts() {
  const select = el('pFontFamily');
  if (!select) return;
  const current = select.value;
  select.innerHTML = '';
  for (const family of assets.fontFamilies()) {
    const option = document.createElement('option');
    option.value = family;
    option.textContent = family;
    option.style.fontFamily = family;
    select.append(option);
  }
  if (current) select.value = current;
}

export function sync() {
  const objs = selection();
  const root = el('propsRoot');
  const empty = el('noSelection');
  const label = $('#selectionLabel');

  if (!objs.length) {
    root.hidden = true;
    empty.hidden = false;
    if (label) {
      label.textContent = 'no selection';
      label.classList.add('muted');
    }
    return;
  }

  root.hidden = false;
  empty.hidden = true;

  const obj = objs[0];
  const multi = objs.length > 1;
  syncSeveral(objs);
  syncStyle();
  if (label) {
    label.textContent = multi ? `${objs.length} layers selected` : labelOf(obj);
    label.classList.remove('muted');
  }

  syncing = true;
  try {
    const bb = obj.getBoundingRect();
    setVal('pX', Math.round(multi ? bb.left : obj.left));
    setVal('pY', Math.round(multi ? bb.top : obj.top));
    setVal('pW', Math.round(obj.getScaledWidth?.() ?? obj.width));
    setVal('pH', Math.round(obj.getScaledHeight?.() ?? obj.height));
    ['pX', 'pY', 'pW', 'pH'].forEach((id) => {
      const node = el(id);
      if (node) node.disabled = multi;
    });

    setVal('pAngle', Math.round(obj.angle || 0));
    setText('pAngleVal', `${Math.round(obj.angle || 0)}°`);
    setVal('pOpacity', Math.round((obj.opacity ?? 1) * 100));
    setText('pOpacityVal', `${Math.round((obj.opacity ?? 1) * 100)}%`);
    setVal('pBlend', obj.globalCompositeOperation || 'source-over');
    setChecked('pFlipX', obj.flipX);
    setChecked('pFlipY', obj.flipY);
    setChecked('pClip', !!obj.tcgClip);

    /* fill */
    const mode = fillMode(obj);
    $$('#fillMode .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    el('fillSolid').hidden = mode !== 'solid';
    el('fillGradient').hidden = mode !== 'linear' && mode !== 'radial';
    const colors = fillColors(obj);
    setVal('pFill', colors.a);
    setVal('pFillHex', colors.a);
    showAlpha('pFillAlpha', colors.alphaA);
    setVal('gradA', colors.a);
    setVal('gradB', colors.b);
    showAlpha('gradAAlpha', colors.alphaA);
    showAlpha('gradBAlpha', colors.alphaB);
    setVal('gradAngle', colors.angle);
    setText('gradAngleVal', `${colors.angle}°`);
    syncTexture(objs);

    /* stroke */
    setVal('pStroke', toHex(obj.stroke, '#000000'));
    setVal('pStrokeHex', toHex(obj.stroke, '#000000'));
    showAlpha('pStrokeAlpha', alphaOf(obj.stroke));
    setVal('pStrokeWidth', obj.strokeWidth ?? 0);
    setVal('pStrokeStyle', strokeStyleOf(obj));
    setChecked('pPaintFirst', obj.paintFirst === 'stroke');
    const radiusField = el('radiusField');
    if (radiusField) radiusField.hidden = obj.type !== 'rect';
    setVal('pRadius', obj.rx ?? 0);

    /* shadow */
    const shadow = shadowValues(obj);
    setChecked('shadowOn', shadow.on);
    el('shadowControls').hidden = !shadow.on;
    setVal('shadowColor', shadow.color);
    setVal('shadowHex', shadow.color);
    showAlpha('shadowAlpha', shadow.alpha);
    setVal('shadowBlur', shadow.blur);
    setText('shadowBlurVal', String(Math.round(shadow.blur)));
    setVal('shadowX', shadow.x);
    setVal('shadowY', shadow.y);

    /* text */
    const textGroup = $('[data-sub="text"]');
    const textish = isText(obj) && !multi;
    textGroup.hidden = !textish;
    if (textish) {
      setVal('pText', obj.text || '');
      setVal('pFontFamily', obj.fontFamily || 'Georgia');
      setVal('pFontSize', Math.round(obj.fontSize || 24));
      setVal('pLineHeight', obj.lineHeight ?? 1.16);
      setVal('pCharSpacing', obj.charSpacing ?? 0);
      toggleBtn('tBold', obj.fontWeight === 'bold' || obj.fontWeight >= 600);
      toggleBtn('tItalic', obj.fontStyle === 'italic');
      toggleBtn('tUnderline', !!obj.underline);
      toggleBtn('tStrike', !!obj.linethrough);
      syncCaps(obj);
      $$('[data-textalign]').forEach((b) =>
        b.classList.toggle('on', b.dataset.textalign === (obj.textAlign || 'left'))
      );
      setChecked('pAutoFit', !!obj.tcgAutoFit);
      setVal('pFitMin', obj.tcgFitMin || '');
      el('pFitMin').disabled = !obj.tcgAutoFit;
      syncArc(obj);
      syncPlace(obj);
      syncQr(obj);
      setVal('pSlot', obj.tcgSlot || '');
      syncChoices(obj);
      setVal('pNumbering', obj.tcgNumbering || '');
      syncNumberingLocks(obj);
    }

    /* image */
    const imageGroup = $('[data-sub="image"]');
    const isImage = obj.type === 'image' && !multi;
    imageGroup.hidden = !isImage;
    if (isImage) {
      const crop = cropValues(obj);
      setVal('cropW', crop.w);
      setVal('cropH', crop.h);
      setVal('panX', crop.x);
      setVal('panY', crop.y);
      setText('cropWVal', `${crop.w}%`);
      setText('cropHVal', `${crop.h}%`);
      setText('panXVal', `${crop.x}%`);
      setText('panYVal', `${crop.y}%`);
      syncResolution(obj);

      const fx = filterValues(obj);
      setVal('fxBright', fx.brightness);
      setVal('fxContrast', fx.contrast);
      setVal('fxSat', fx.saturation);
      setVal('fxBlur', fx.blur);
      setText('fxBrightVal', fx.brightness);
      setText('fxContrastVal', fx.contrast);
      setText('fxSatVal', fx.saturation);
      setText('fxBlurVal', fx.blur);
      setChecked('fxGray', fx.grayscale);
      setChecked('fxSepia', fx.sepia);
      setChecked('fxInvert', fx.invert);
      // A picture with no colour keeps the box's last colour and amount, so
      // turning colouring back on starts where it was left.
      setVal('fxTint', fx.tint?.mode || '');
      if (fx.tint) {
        setVal('fxTintColour', fx.tint.color);
        setVal('fxTintAmount', fx.tint.amount);
      }
      syncTintRow(fx.tint);
    }

    /* meta */
    setVal('pName', obj.tcgName || labelOf(obj));
    setChecked('pVisible', obj.visible !== false);
    syncShowIf(obj);
    syncCardOnly(obj, multi);
    setChecked('pLocked', obj.selectable === false);
    setVal('pFinish', cleanFinish(obj.tcgFinish) || '');
    setChecked('pNoPrint', !!obj.tcgNoPrint);
  } finally {
    syncing = false;
  }
}

/**
 * The text of a selected layer changes without the selection changing: typed
 * on the canvas, typed into Card Fields, written by auto-fit or numbering. A
 * stale Text box here wrote its old contents back over those edits on the next
 * keystroke, so it follows every change — except in the box being typed into.
 */
function syncTextValues() {
  const objs = selection();
  if (objs.length !== 1 || !isText(objs[0])) return;
  const obj = objs[0];
  const focused = document.activeElement;
  syncing = true;
  try {
    if (focused !== el('pText')) setVal('pText', obj.text || '');
    if (focused !== el('pFontSize')) setVal('pFontSize', Math.round(obj.fontSize || 24));
  } finally {
    syncing = false;
  }
}

/**
 * The Layers panel shows, hides, locks and renames a layer without the
 * selection changing. A stale box here took the first click for nothing, or
 * wrote the old name back over the new one.
 */
function syncLayerValues() {
  const obj = selection()[0];
  if (!obj) return;
  setChecked('pVisible', obj.visible !== false);
  setChecked('pLocked', obj.selectable === false);
  if (document.activeElement !== el('pName')) setVal('pName', labelOf(obj));
  if (obj.type === 'image' && selection().length === 1) syncResolution(obj);
}

/**
 * How finely the picture will print, read again after every resize: on
 * screen a stretched picture looks as sharp as the zoom allows, so this is
 * the only place its real resolution is seen before it is printed.
 */
function syncResolution(obj) {
  const line = el('pImagePpi');
  if (!line) return;
  const res = editor.printResolution(obj);
  line.hidden = !res;
  line.classList.toggle('warn', !!res?.soft);
  if (!res) return;
  if (res.vector) line.textContent = 'Drawn from an SVG, so it prints sharp at any size.';
  else if (res.soft) line.textContent = `Prints at ${res.ppi} ppi on this ${res.dpi} dpi card — below ${res.floor}, so it will look soft. Make it smaller or use a bigger picture.`;
  else line.textContent = `Prints at ${res.ppi} ppi on this ${res.dpi} dpi card.`;
}

/** The arc row: only text boxes bend, so other text layers do not show it. */
/** The tint the Colour boxes describe, or null for none. */
function readTint() {
  return cleanTint({
    mode: el('fxTint').value,
    color: el('fxTintColour').value,
    amount: num(el('fxTintAmount').value),
  });
}

/** Colour and amount mean nothing until a way of colouring is chosen. */
function syncTintRow(tint) {
  el('fxTintColour').disabled = !tint;
  el('fxTintAmount').disabled = !tint;
  setText('fxTintAmountVal', `${el('fxTintAmount').value}%`);
}

/** Capitals never reach a code: its words are encoded exactly as typed. */
function syncCaps(obj) {
  toggleBtn('tCaps', !!obj?.tcgUppercase && !qrLevel(obj));
  el('tCaps').disabled = !!qrLevel(obj);
}

function syncArc(obj) {
  const row = el('pArcRow');
  if (!row) return;
  // A code is drawn square; it has no line to bend.
  const shown = obj?.type === 'textbox' && !qrLevel(obj);
  row.hidden = !shown;
  el('pArcHint').hidden = !shown;
  if (!shown) return;
  const arc = cleanArc(obj.tcgArc);
  if (document.activeElement !== el('pArc')) setVal('pArc', arc);
  setText('pArcVal', `${arc}°`);
  el('pArcFlat').disabled = !arc;
}

const QR_LABELS = {
  L: 'QR code — low correction (7%)',
  M: 'QR code — medium correction (15%)',
  Q: 'QR code — high correction (25%)',
  H: 'QR code — highest correction (30%)',
};

/**
 * Words or a QR code. The background tick only means something for a code,
 * and only one text box at a time can be judged by its picture.
 */
function syncQr(obj) {
  const select = el('pQr');
  if (!select) return;
  const shown = obj?.type === 'textbox';
  select.closest('label').hidden = !shown;
  const level = shown ? qrLevel(obj) : undefined;
  el('pQrLightRow').hidden = !level;
  el('pQrHint').hidden = !level;
  if (!shown) return;
  setVal('pQr', level || '');
  setChecked('pQrLight', !!obj.backgroundColor);
}

const PLACE_LABELS = { top: 'At the top', middle: 'In the middle', bottom: 'At the bottom' };

/**
 * Where a text box's words sit in its auto-fit box. Without the box, or bent
 * into an arc, there is nowhere to place them, so the list is disabled and
 * the hint says why.
 */
function syncPlace(obj) {
  const select = el('pVAlign');
  if (!select) return;
  const shown = obj?.type === 'textbox';
  select.closest('label').hidden = !shown;
  const off = !shown || !obj.tcgAutoFit || !!cleanArc(obj.tcgArc);
  select.disabled = off;
  el('pVAlignHint').hidden = !shown || !off;
  if (shown) setVal('pVAlign', cleanPlace(obj.tcgVAlign) || 'top');
}

/**
 * Offer every slot on the card, both ways round. A condition naming a slot the
 * card no longer has is kept in the list rather than silently dropped, so it
 * can be seen and cleared.
 */
function syncShowIf(obj) {
  const select = el('pShowIf');
  if (!select) return;
  const rule = parseShowIf(obj.tcgShowIf);
  // A value rule is chosen in the list without its value, which has a box.
  const current = rule ? formatShowIf({ ...rule, value: rule.value === undefined ? undefined : '' }) : '';
  // A rule cannot name a slot that starts with "!": "!foil" reads back as
  // "foil is empty", so every entry offered for it would mean another slot.
  const fields = collectFields().filter((f) => f.id !== obj.tcgSlot && !f.id.startsWith('!'));
  const slots = fields.map((f) => f.id);
  const values = [''];
  for (const field of fields) {
    values.push(field.id, `!${field.id}`);
    // Pictures are filled or empty; only words can be compared with a value.
    // A name with "=" in it would read back as a value rule on another slot.
    if (field.type !== 'image' && !field.id.includes('=')) values.push(`${field.id}=`, `!${field.id}=`);
  }
  if (current && !values.includes(current)) values.push(current);

  select.innerHTML = '';
  for (const value of values) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = showIfLabel(value);
    select.append(option);
  }
  select.value = current;
  select.disabled = !slots.length && !current;

  const valueBox = el('pShowIfValue');
  const asksValue = rule?.value !== undefined;
  el('pShowIfValueRow').hidden = !asksValue;
  // Skip the box while it is being typed in for this layer — but not when
  // the selection moved under the caret (a canvas click changes it before
  // the box blurs), and never leave old words in a hidden box.
  if (valueBox && (!asksValue || document.activeElement !== valueBox || valueShownFor !== obj)) {
    valueBox.value = asksValue ? rule.value : '';
  }
  valueShownFor = obj;
  // The words the compared field offers, as suggestions: a rule spelt as the
  // list spells it is one that matches.
  const suggestions = el('pShowIfChoices');
  if (suggestions) {
    const offered = asksValue ? choicesOf(rule.slot) : [];
    suggestions.replaceChildren(...offered.map((choice) => {
      const option = document.createElement('option');
      option.value = choice;
      return option;
    }));
  }

  // Visibility is the condition's to decide, so a Visible box that the next
  // keystroke would overrule is not offered.
  const visible = el('pVisible');
  if (visible) visible.disabled = !!current;
  setText(
    'pShowIfHint',
    asksValue
      ? 'Shown by what the field says: case, spacing and <b>/<i> tags are ignored. Every card decides for itself.'
      : current
        ? 'Shown and hidden by its field. Every card in a batch run decides for itself.'
        : slots.length
          ? 'Tie an ornament to a field: a cost gem that only appears when the card has a cost.'
        : 'Give a text layer a field slot first; then other layers can follow it.'
  );
}

function showIfLabel(value) {
  const rule = parseShowIf(value);
  if (!rule) return 'Always';
  if (rule.value !== undefined) {
    return `Only when “${rule.slot}” ${rule.negate ? 'is not' : 'is'}…`;
  }
  return rule.negate
    ? `Only when “${rule.slot}” is empty`
    : `Only when “${rule.slot}” is filled`;
}

/** The layer whose rule the value box last showed. */
let valueShownFor = null;

/** Whether a choice in the list is a value rule, which needs the value box. */
const wantsValue = (choice) => parseShowIf(choice)?.value !== undefined;

/** The rule the list and the value box describe together. */
function showIfRule() {
  const choice = el('pShowIf')?.value || '';
  if (!wantsValue(choice)) return choice;
  return formatShowIf({ ...parseShowIf(choice), value: el('pShowIfValue')?.value ?? '' });
}

function num(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}
