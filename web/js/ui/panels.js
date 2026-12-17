/* Collapsible panels and draggable dock splitters, with persisted layout. */

import { $, $$, clamp, on } from '../util/dom.js';
import { state } from '../core/state.js';
import { editor } from '../core/editor.js';

export function initPanels() {
  /* --- collapse / expand ------------------------------------------------ */
  for (const panel of $$('.panel')) {
    const key = panel.dataset.panel;
    if (state.settings.collapsed?.[key]) panel.classList.add('collapsed');
    const head = panel.querySelector('.panel-head');
    // The collapsed state is remembered between sessions, so a header that
    // only answers the mouse leaves a keyboard user with panels they can see
    // the names of and never open.
    head.tabIndex = 0;
    head.setAttribute('role', 'button');
    head.setAttribute('aria-expanded', String(!panel.classList.contains('collapsed')));
    const toggle = () => {
      panel.classList.toggle('collapsed');
      const collapsed = panel.classList.contains('collapsed');
      head.setAttribute('aria-expanded', String(!collapsed));
      state.settings.collapsed = { ...state.settings.collapsed, [key]: collapsed };
      state.saveSettings();
    };
    on(head, 'click', toggle);
    on(head, 'keydown', (e) => {
      if (e.target !== head || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      toggle();
    });
  }

  /* --- dock resizing ---------------------------------------------------- */
  applyDockWidths();
  makeSplitter($('#splitLeft'), 'left');
  makeSplitter($('#splitRight'), 'right');
}

function applyDockWidths() {
  document.documentElement.style.setProperty('--dock-w-left', `${state.settings.dockLeft}px`);
  document.documentElement.style.setProperty('--dock-w-right', `${state.settings.dockRight}px`);
}

function makeSplitter(node, side) {
  if (!node) return;
  let dragging = false;
  const key = side === 'left' ? 'dockLeft' : 'dockRight';
  const [min, max] = side === 'left' ? [220, 520] : [240, 560];

  const resize = (width) => {
    state.settings[key] = Math.round(clamp(width, min, max));
    applyDockWidths();
    node.setAttribute('aria-valuenow', String(state.settings[key]));
  };

  node.tabIndex = 0;
  node.setAttribute('role', 'separator');
  node.setAttribute('aria-orientation', 'vertical');
  node.setAttribute('aria-label', side === 'left' ? 'Width of the left panels' : 'Width of the right panels');
  node.setAttribute('aria-valuemin', String(min));
  node.setAttribute('aria-valuemax', String(max));
  node.setAttribute('aria-valuenow', String(state.settings[key]));
  node.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!step) return;
    // Left and right move the bar, not the layer selected on the card.
    e.preventDefault();
    e.stopPropagation();
    resize(state.settings[key] + step * (side === 'left' ? 1 : -1) * (e.shiftKey ? 50 : 10));
    state.saveSettings();
    editor.fitToWindow();
  });

  node.addEventListener('pointerdown', (e) => {
    dragging = true;
    node.classList.add('dragging');
    node.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  node.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    resize(side === 'left' ? e.clientX : window.innerWidth - e.clientX);
  });

  const stop = () => {
    if (!dragging) return;
    dragging = false;
    node.classList.remove('dragging');
    state.saveSettings();
    editor.fitToWindow();
  };
  node.addEventListener('pointerup', stop);
  node.addEventListener('pointercancel', stop);
}
