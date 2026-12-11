/**
 * The Cards tab: decision cards the agents sent, one box per question in the owner's format. Each box: the question
 * as a title with an OPEN or ANSWERED pill, the topic and date, a labeled grid (What, Example, Why it matters, My
 * suggestion), the options as full-width rows with "suggested" in words, Something else, a note box, and a status
 * line. Every change saves at once (drafts.js autosave); Save and send under each card mails the answers.
 *
 * Model:  Claude Opus 5.5, 2026-12-10
 * Status: pick logic tested by tests/card-model.test.mjs; the page driven by qa/bot/cards-screens.mjs (Playwright,
 *         Chromium) on Linux
 *
 * Meaning never rides on color: states are badges with a shape and a word (dom.js STATES), the suggested option says
 * "suggested", a pick that differs from the suggestion carries the words CHANGED FROM SUGGESTED and a double border.
 *
 * @interacts  GET /api/cards, PUT /api/cards/draft, POST /api/cards/send and /api/cards/dismiss with the page token
 *             (through `api`); shows a confirm dialog before Dismiss; builds
 *             DOM under the main element it is given; calls `onCount` with the open question count after each load;
 *             reads and sets the focused note box across a redraw (drafts.js captureField, restoreField).
 * @deps       ./dom.js, ./drafts.js, ./card-model.js.
 * @complexity a draw is O(C * Q * O) over cards, questions and options shown (tens of cards, 40 questions at most
 *             each); a pick or a keystroke updates one question box and its card's bar, O(Q).
 * @alloc      the last queue, a DOM id per card key seen (page life), the keys being sent, one draft per card being answered (with at most one save timer and one PUT in flight,
 *             drafts.js), and one small record of node references per question shown, replaced on each draw.
 */
import { h, clear, badge } from './dom.js';
import { createSaver, captureField, restoreField } from './drafts.js';
import { OWN, OWN_LABEL, NOTE_HINT, QUESTION_LABELS, questionState, cardCounts, takeSuggestions, pickOption, typeNote } from './card-model.js';

const FILTERS = [['open', 'Open'], ['all', 'All']];
const DATE_CHARS = 10;   // "2026-12-10" out of an ISO time
/** How a sent card went out, in words (cards.mjs records via; older records have none). */
const VIA_WORDS = { page: ', from the Desk page', api: ', by a script (API)' };

const labelOf = (q, choice) => (choice === OWN ? 'Something else' : (q.options.find((o) => o.key === choice) || {}).label || choice);

/**
 * The Cards view. Keeps the filter and the drafts while other tabs are open.
 * @param {{ api: Function, onCount: (openQuestions: number) => void }} deps
 */
export function createCardsView({ api, onCount }) {
  let data = null;
  let filter = 'open';
  let root = null;
  const drafts = new Map();     // card key -> { key, picks, revision, timer, saving, pending, failed, conflict }
  const results = new Map();    // card key -> the last Save and send result line
  let refs = new Map();         // card key -> { bar, questions: Map(qid -> { box, pill, status, flag }) }
  let lastSent = '';            // "<title>: sent to <mailbox>." after a Save and send; the card itself leaves the Open list
  const sendingKeys = new Set(); // cards with a Save and send in flight: their button stays disabled across redraws
  // DOM ids: one serial per card key for the page's life, so two keys can never map to one id (a.b and a_b did).
  const serials = new Map();
  const cardDomId = (key) => { if (!serials.has(key)) serials.set(key, `card${serials.size + 1}`); return serials.get(key); };

  const saver = createSaver({
    put: (d) => api('PUT', '/api/cards/draft', { key: d.key, revision: d.revision, picks: d.picks }),
    delayMs: () => (data ? data.autosaveDebounceMs : 0),
    // drafts.js clears the in-flight mark after these callbacks return, so repaint one microtask later to read "Saved."
    onSaved: () => { Promise.resolve().then(updateAllStatus); },
    onError: () => { Promise.resolve().then(updateAllStatus); },
  });

  /** The draft for an open card, made from the server's copy the first time. */
  function draftOf(c) {
    if (!drafts.has(c.key)) drafts.set(c.key, { key: c.key, picks: { ...c.picks }, revision: c.draftRevision });
    return drafts.get(c.key);
  }

  /** Take the server's queue; a draft with unsaved text keeps the page's picks. */
  function adopt(next) {
    for (const c of next.open) {
      const d = drafts.get(c.key);
      if (d && !saver.busy(d)) { d.picks = { ...c.picks }; d.revision = c.draftRevision; }
    }
    const live = new Set(next.open.map((c) => c.key));
    for (const k of [...drafts.keys()]) if (!live.has(k) && !saver.busy(drafts.get(k))) drafts.delete(k);
    data = next;
    onCount(next.openQuestions);
  }

  /** Fetch the queue and draw it, keeping a note being typed (its text, caret and focus). */
  async function load() {
    try { adopt(await api('GET', '/api/cards')); } catch (e) {
      if (root) clear(root).append(h('div', { class: 'error-box' }, badge('error'), ` ${e.message}`));
      return;
    }
    if (root && root.isConnected) render();
  }

  /** Draw into `main`: what is known at once, then the fresh queue. */
  function draw(main) {
    root = main;
    if (data) render();
    else clear(main).append(h('h1', { text: 'Cards' }), h('p', { class: 'muted', text: 'Loading…' }));
    load();
  }

  /** Only the count, for the rail and the tab title, without drawing. */
  async function count() { try { adopt(await api('GET', '/api/cards')); } catch { /* the next refresh tries again */ } }

  function render() {
    const active = document.activeElement;
    // Keep keyboard focus across the redraw: a note box keeps its text and caret, an option or button its focus.
    const kept = active && active.id && root.contains(active) ? { id: active.id, field: active.tagName === 'TEXTAREA' ? captureField(active, active) : null } : null;
    refs = new Map();
    const sentQuestions = data.sent.reduce((n, s) => n + s.card.questions.length, 0);
    const counts = { open: data.openQuestions, all: data.openQuestions + sentQuestions };
    clear(root).append(
      h('h1', { text: 'Cards: your agents ask' }),
      h('p', { class: 'muted', text: 'Pick an option or write your own. Every change saves at once. Save and send mails your answers to the agent that asked.' }),
      h('div', { class: 'card-filters', role: 'group', 'aria-label': 'Show' }, FILTERS.map(([id, label]) =>
        h('button', { type: 'button', class: 'btn pill', 'aria-pressed': String(filter === id), onclick: () => { filter = id; render(); } }, `${label} (${counts[id]})`))),
    );
    if (lastSent) root.append(h('p', { class: 'card-result', role: 'status' }, badge('sent'), ` ${lastSent} It is under All.`));
    if (!data.open.length) root.append(h('p', { class: 'empty', text: 'No open cards. When an agent sends one, it shows here.' }));
    for (const c of data.open) root.append(cardSection(c, false));
    if (filter === 'all') {
      if (data.sent.length) root.append(h('h2', { class: 'card-list-head', text: 'Sent' }));
      for (const s of data.sent) root.append(cardSection(s, true));
    }
    if (data.errors.length) {
      root.append(h('h2', { class: 'card-list-head', text: 'Cards that could not be shown' }),
        ...data.errors.map((e) => h('div', { class: 'error-box card-error' }, badge('error'), ` ${e.file} from ${e.from}: ${e.mailed ? 'the sender was mailed this list.' : e.folder !== 'unread' ? 'the sender was not mailed (the card mail was already read).' : 'the sender has not been mailed yet.'}`,
          h('ul', {}, e.errors.map((x) => h('li', { class: 'mono', text: x }))))));
    }
    if (kept) {
      // Take every suggestion removes its own button: focus then goes to that card's Save and send.
      const el = document.getElementById(kept.id) || document.getElementById(kept.id.replace(/-take$/, '-send'));
      if (el && kept.field) restoreField(el, kept.field);
      else if (el) el.focus();
    }
  }

  /** One decision card: its header, a box per question, and the Save and send bar (or what was sent). */
  function cardSection(c, sent) {
    const card = c.card;
    const picks = sent ? c.picks : draftOf(c).picks;
    const r = { questions: new Map(), bar: null };
    if (!sent) refs.set(c.key, r);
    const date = sent ? c.sentAt : c.at;
    const sec = h('section', { class: `card-group${sent ? ' sent' : ''}`, 'aria-label': `Card: ${card.title}` },
      h('header', { class: 'card-head' },
        h('h2', {}, sent ? badge(c.dismissed ? 'dismissed' : 'sent') : null, sent ? ' ' : null, card.title),
        h('div', { class: 'card-meta' },
          card.blocks_agent && !sent ? badge('blocks') : null,
          !sent && c.replaces.length ? badge('replaces', `revision ${c.replaces.join(', ')}`) : null,
          h('span', { class: 'muted', text: sent ? `${c.dismissed ? 'Dismissed, told' : 'Sent to'} ${c.to}, ${String(date || '').slice(0, DATE_CHARS)}${VIA_WORDS[c.via] || ''}` : `${c.from} asks${card.repo ? `, ${card.repo}` : ''}${card.branch ? ` (${card.branch})` : ''}` }),
          !sent && c.carried ? h('span', { class: 'muted', text: 'Your picks from the last revision carried over where the question still fits.' }) : null),
        card.intro ? h('p', { class: 'card-intro', text: card.intro }) : null),
      card.questions.map((q, i) => questionBox(c, q, i, picks[q.id], sent, r)));
    if (sent) {
      sec.append(h('p', { class: 'card-bar-line', text: c.dismissed ? 'Closed without an answer; the agent was told not to ask again.' : sentLine(c.counts) }));
    } else {
      r.bar = h('div', { class: 'card-bar' });
      sec.append(r.bar);
      drawBar(c);
    }
    return sec;
  }

  function sentLine(n) {
    return `${n.answered} of ${n.total} answered, ${n.changed} changed from the suggestion${n.later ? `, ${n.later} sent as later` : ''}.`;
  }

  /** One question box, in the owner's layout. */
  function questionBox(c, q, i, pick, sent, r) {
    const id = `${cardDomId(c.key)}-q${i}`;
    const date = String(c.at || c.sentAt || '').slice(0, DATE_CHARS);
    const pill = h('span', { class: 'q-pill' });
    const status = h('p', { class: 'q-status', id: `${id}-status`, 'aria-live': 'polite' });
    const flag = h('p', { class: 'q-flag' }, badge('changed'));
    const optRow = (value, label, what, suggested) => h('label', { class: 'q-option' },
      h('input', { type: 'radio', name: id, id: `${id}-opt-${value}`, value, checked: pick && pick.choice === value, disabled: sent,
        onchange: () => edit(c, q, (p) => pickOption(p, value)) }),
      h('span', { class: 'q-option-text' }, h('span', { class: 'q-option-label', text: label }),
        suggested ? h('span', { class: 'q-suggested', text: 'suggested' }) : null,
        what ? h('span', { class: 'q-option-what', text: what }) : null));
    const box = h('article', { class: 'qcard', 'aria-labelledby': `${id}-title` },
      h('div', { class: 'q-head' }, h('h3', { id: `${id}-title` }, h('span', { class: 'q-num', text: `Q${i + 1}` }), ` ${q.question}`), pill),
      h('p', { class: 'q-sub muted', text: [q.topic, date].filter(Boolean).join(', ') }),
      h('dl', { class: 'q-grid' }, QUESTION_LABELS.map(([k, label]) => [h('dt', { text: label }), h('dd', { text: q[k] })])),
      h('fieldset', { class: 'q-options', 'aria-describedby': `${id}-status` },
        h('legend', { class: 'sr-only', text: `Q${i + 1} options` }),
        q.options.map((o) => optRow(o.key, o.label, o.what, o.key === q.suggested)),
        optRow(OWN, OWN_LABEL, '', false)),
      flag,
      h('textarea', { id: `${id}-note`, class: 'q-note', rows: '3', placeholder: q.hint || NOTE_HINT, 'aria-label': `Q${i + 1}: ${NOTE_HINT}`,
        value: (pick && pick.note) || '', readonly: sent, oninput: (e) => edit(c, q, (p) => typeNote(p, e.target.value)) }),
      status);
    const qr = { box, pill, status, flag, q };
    if (!sent) r.questions.set(q.id, qr);
    paintQuestion(qr, pick, sent ? (c.dismissed ? 'dismissed' : 'sent') : null);
    return box;
  }

  /** Pill, changed flag and status line of one question, from its pick. */
  function paintQuestion(qr, pick, save) {
    const s = questionState(qr.q, pick);
    qr.pill.replaceChildren(badge(save === 'dismissed' ? 'dismissed' : s.state === 'open' ? 'q-open' : 'q-answered'));
    qr.box.classList.toggle('changed', s.changed);
    qr.box.classList.toggle('answered', s.state === 'answered');
    qr.flag.hidden = !s.changed;
    let text;
    if (pick && pick.choice === OWN && s.state === 'open') text = 'Write your answer in the box below.';
    else if (s.state === 'open') text = 'Not answered yet.';
    else text = `Answered: ${labelOf(qr.q, s.choice)}${pick && pick.note && s.choice !== OWN ? ', with a note' : ''}.`;
    if (save === 'dismissed') text = 'Dismissed: closed without an answer.';
    else if (save === 'sent') text = s.state === 'open' ? 'Not answered: sent as later.' : text.replace(/\.$/, '. Sent.');
    else if (save && s.state === 'answered') text += ` ${save}`;
    qr.status.textContent = text;
  }

  /** Save state words for a card's draft: never a color alone. */
  function saveWords(d) {
    if (!d) return '';
    if (d.conflict) return '! NOT SAVED: the card changed in another tab, or is being sent. Your next change saves over it.';
    if (d.failed) return '! NOT SAVED: the server did not take the change. It retries on your next change.';
    if (saver.busy(d)) return 'Saving…';
    return 'Saved.';
  }

  /** Apply one change to a question's pick, repaint that question and its card's bar, and schedule the save. */
  function edit(c, q, change) {
    const d = draftOf(c);
    d.picks = { ...d.picks, [q.id]: change(d.picks[q.id]) };
    const r = refs.get(c.key);
    const qr = r && r.questions.get(q.id);
    // Typing with nothing picked picks Something else: show it checked.
    if (qr && d.picks[q.id].choice) { const radio = qr.box.querySelector(`input[value="${CSS.escape(d.picks[q.id].choice)}"]`); if (radio) radio.checked = true; }
    results.delete(c.key);
    saver.schedule(d);
    if (qr) paintQuestion(qr, d.picks[q.id], saveWords(d));
    drawBar(c);
  }

  function updateAllStatus() {
    if (!data) return;
    for (const c of data.open) {
      const r = refs.get(c.key);
      const d = drafts.get(c.key);
      if (!r || !d) continue;
      for (const qr of r.questions.values()) paintQuestion(qr, d.picks[qr.q.id], saveWords(d));
      drawBar(c);
    }
  }

  /** The bar under a card: counts, Take every suggestion, Save and send, and the last result. */
  function drawBar(c) {
    const r = refs.get(c.key);
    if (!r || !r.bar) return;
    const d = draftOf(c);
    const n = cardCounts(c.card, d.picks);
    const sendLabel = n.later ? `Save and send (${n.later} not answered ${n.later === 1 ? 'goes' : 'go'} back as later)` : 'Save and send';
    // The bar is rebuilt on every change and every landed save; keep focus on its button if it had it.
    const focused = r.bar.contains(document.activeElement) ? document.activeElement.id : null;
    const base = cardDomId(c.key);
    // replaceChildren prints null as text, so the optional result line is filtered out, not passed as null.
    r.bar.replaceChildren(...[
      h('p', { class: 'card-bar-line', 'aria-live': 'polite', text: `${n.answered} of ${n.total} answered. ${n.changed} changed from the suggestion. ${saveWords(d)}` }),
      h('div', { class: 'card-bar-buttons' },
        n.later ? h('button', { type: 'button', class: 'btn', id: `${base}-take`, disabled: sendingKeys.has(c.key), onclick: () => takeAll(c) }, 'Take every suggestion') : null,
        h('button', { type: 'button', class: 'btn ghost', id: `${base}-dismiss`, disabled: sendingKeys.has(c.key), onclick: () => dismissCard(c) }, 'Dismiss'),
        h('button', { type: 'button', class: 'btn primary send', id: `${base}-send`, disabled: sendingKeys.has(c.key), onclick: () => sendCard(c) },
          sendingKeys.has(c.key) ? 'Sending…' : sendLabel)),
      results.has(c.key) ? h('p', { class: 'card-result', role: 'status', text: results.get(c.key) }) : null].filter(Boolean));
    if (focused) { const el = document.getElementById(focused) || document.getElementById(`${base}-send`); if (el) el.focus(); }
  }

  /** Fill every unanswered question with its suggestion; answered ones and notes stay. */
  function takeAll(c) {
    const d = draftOf(c);
    d.picks = takeSuggestions(c.card, d.picks);
    saver.schedule(d);
    render();
  }

  /**
   * Save what is typed, then mail the answers. A failed save or mail says so and the card stays open. While the send
   * is in flight the card's buttons stay disabled, even if a redraw rebuilds them (the server refuses a second send).
   */
  async function sendCard(c) {
    if (sendingKeys.has(c.key)) return;
    const d = draftOf(c);
    sendingKeys.add(c.key);
    drawBar(c);
    try {
      const saved = await saver.flush(d);
      if (!saved) {
        results.set(c.key, '! NOT SENT: your last change did not save, so nothing was mailed. Try again.');
        return;
      }
      try {
        const r = await api('POST', '/api/cards/send', { key: c.key });
        drafts.delete(c.key);
        results.delete(c.key);
        lastSent = `${c.card.title}: sent to ${r.to}.${r.warnings && r.warnings.length ? ` ${r.warnings.join(' ')}` : ''}`;
      } catch (e) {
        results.set(c.key, `! NOT SENT: ${e.message}. Your answers are saved.`);
      }
    } finally {
      sendingKeys.delete(c.key);
    }
    await load();
  }

  /**
   * Close a card without answering, after a confirm: the agent is mailed that it was dismissed and should not ask
   * again. The picks are not sent. Shares the in-flight guard with Save and send.
   */
  async function dismissCard(c) {
    if (sendingKeys.has(c.key)) return;
    if (!window.confirm(`Dismiss "${c.card.title}"? ${c.replyTo} is told it was closed without an answer and should not ask again. Your picks are not sent.`)) return;
    sendingKeys.add(c.key);
    drawBar(c);
    try {
      const r = await api('POST', '/api/cards/dismiss', { key: c.key });
      drafts.delete(c.key);
      results.delete(c.key);
      lastSent = `${c.card.title}: dismissed; ${r.to} was told.${r.warnings && r.warnings.length ? ` ${r.warnings.join(' ')}` : ''}`;
    } catch (e) {
      results.set(c.key, `! NOT DISMISSED: ${e.message}. The card is still open.`);
    } finally {
      sendingKeys.delete(c.key);
    }
    await load();
  }

  return { draw, load, count };
}
