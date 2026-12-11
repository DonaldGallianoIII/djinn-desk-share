/**
 * Drafts the Desk page keeps while the server or a live redraw moves under them: the plan review autosave queue,
 * and a typed form field (value, caret, focus) carried across a redraw. No DOM building here, so Node tests can
 * drive it with fake timers, a fake PUT and plain objects standing in for fields.
 *
 * Model:  Claude Opus 5.5, 2026-11-28
 * Status: tests written (tests/desk-drafts.test.mjs), not yet run; the page wiring in app.js is untested
 *
 * @interacts  createSaver calls the `put` it is given (the page passes PUT /api/review, and PUT /api/cards/draft from
 *             cards.js) and the timer functions;
 *             captureField and restoreField read and set a field's value, selection and focus.
 * @deps       none.
 * @complexity O(1) per call; a save loop sends one PUT per burst of edits made during the PUT before it.
 * @alloc      createSaver: one closure; per draft, at most one timer and one in-flight promise, released when the
 *             save lands. captureField: one small object per field.
 */

/** HTTP status the server sends when the review on disk moved past the revision the page sent. */
const STATUS_CONFLICT = 409;

/**
 * Autosave for plan review drafts, one PUT in flight per draft (P2 MEDIUM-2: a second PUT sent while the first
 * was in flight carried the old revision, got a 409, and Approve or Send then mailed the review without the
 * reviewer's last text and deleted the draft).
 *
 * A draft is the page's object: { review, revision, timer, saving, pending, failed, conflict }. `put(d)` must send
 * d.review with d.revision and resolve { revision }. An edit while a PUT is in flight marks the draft pending; when
 * the PUT lands, one follow-up PUT goes with the latest text and the new revision. A 409 keeps the text and marks
 * the draft in conflict: nothing overwrites it, and the next edit saves over the other change on purpose.
 *
 * @param {{ put: (d: object) => Promise<{revision: number}>, delayMs: () => number, onSaved?: Function,
 *           onError?: Function, setTimer?: Function, clearTimer?: Function }} opts
 * @returns {{ schedule: (d: object) => void, flush: (d: object) => Promise<boolean>, busy: (d: object) => boolean }}
 */
export function createSaver({ put, delayMs, onSaved = () => {}, onError = () => {}, setTimer = setTimeout, clearTimer = clearTimeout }) {
  function run(d) {
    if (d.saving) { d.pending = true; return d.saving; }
    // Assigned before the body runs, so a put that throws at once still clears d.saving.
    d.saving = Promise.resolve().then(async () => {
      try {
        do {
          d.pending = false;
          const r = await put(d);
          d.revision = r.revision;
          d.failed = false;
          onSaved(r);
        } while (d.pending);
      } catch (e) {
        d.pending = false;
        if (e && e.status === STATUS_CONFLICT) {
          const cur = e.data && e.data.current;
          d.conflict = { revision: cur && Number.isFinite(cur.revision) ? cur.revision : d.revision };
        } else d.failed = true;
        onError(e);
      } finally { d.saving = null; }
    });
    return d.saving;
  }
  /** Save after the debounce. An edit after a 409 is the reviewer choosing to save over the other change. */
  function schedule(d) {
    if (d.conflict) { d.revision = d.conflict.revision; d.conflict = null; }
    clearTimer(d.timer);
    d.timer = setTimer(() => { d.timer = null; run(d); }, delayMs());
  }
  /**
   * Save everything typed so far before a mail goes out: cancel the debounce, wait for the PUT in flight, send what
   * is still unsaved. Resolves true when the server holds the latest text, false when it does not (a 409, or the
   * PUT failed twice); the caller must not mail or drop the draft on false.
   */
  async function flush(d) {
    if (d.timer) { clearTimer(d.timer); d.timer = null; d.pending = true; }
    if (d.saving) await d.saving;
    if (d.conflict) return false;
    if (d.pending || d.failed) await run(d);
    return !d.failed && !d.conflict;
  }
  /** True while the draft holds text the server may not have: a debounce waiting, a PUT in flight, or a 409 kept. */
  function busy(d) { return !!(d.timer || d.saving || d.pending || d.conflict); }
  return { schedule, flush, busy };
}


/**
 * What a person has typed in a field, to carry across a redraw that replaces the field (P2 MEDIUM-8: a live event
 * redrew the Mailbox tab and wiped a message being typed).
 * `active` is document.activeElement.
 * @returns {{ value: string, start: number|null, end: number|null, focused: boolean }}
 */
export function captureField(el, active) {
  if (!el) return { value: '', start: null, end: null, focused: false };
  return { value: el.value, start: el.selectionStart ?? null, end: el.selectionEnd ?? null, focused: el === active };
}

/** Put a captured field back into its new copy: the text always, the focus and caret when it had them. */
export function restoreField(el, saved) {
  if (!el || !saved) return;
  el.value = saved.value;
  if (!saved.focused) return;
  el.focus();
  if (saved.start != null && saved.end != null && typeof el.setSelectionRange === 'function') el.setSelectionRange(saved.start, saved.end);
}
