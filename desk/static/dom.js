/**
 * The DOM builder. Every node on the Desk page is made here; nothing uses innerHTML.
 *
 * @interacts  creates DOM nodes; no other state.
 * @deps       the browser DOM.
 * @complexity O(n) in the children given.
 * @alloc      the nodes it returns.
 */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

/** A state badge: shape, word, and a class for color. Color is never the only signal. */
export const STATES = {
  accept: ['✓', 'ACCEPTED'], deny: ['✕', 'DENIED'], pending: ['○', 'PENDING'], note: ['✎', 'NOTE'],
  overlap: ['▲', 'EX-OVERLAP'], conflict: ['◆', 'EX-CONFLICT'], 'int-overlap': ['⇄', 'INT-OVERLAP'], 'int-conflict': ['⊠', 'INT-CONFLICT'], running: ['●', 'RUNNING'], waiting: ['‖', 'WAITING'],
  stopped: ['■', 'STOPPED'], live: ['◉', 'LIVE'], offline: ['◌', 'NOT LISTENING'], editing: ['✎', 'EDITING NOW'],
  edited: ['·', 'EDITED'], unread: ['●', 'UNREAD'], read: ['○', 'READ'], stale: ['↻', 'NEW ROUND'], parallel: ['⇉', 'PARALLEL'], series: ['→', 'SERIES'], sent: ['➤', 'SENT'], done: ['■', 'DONE'], error: ['!', 'ERROR'],
  // Decision cards (cards.js)
  'q-open': ['○', 'OPEN'], 'q-answered': ['●', 'ANSWERED'], blocks: ['■', 'BLOCKS AGENT'], replaces: ['↻', 'REPLACES'], changed: ['⇄', 'CHANGED FROM SUGGESTED'], dismissed: ['✕', 'DISMISSED'],
};
export function badge(state, extra = '') {
  const [shape, word] = STATES[state] || ['?', state.toUpperCase()];
  return h('span', { class: `badge s-${state}`, title: word }, h('span', { class: 'shape', 'aria-hidden': 'true' }, shape), ` ${word}${extra ? ' ' + extra : ''}`);
}
