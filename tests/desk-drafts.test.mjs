/**
 * The Desk page's drafts (desk/static/drafts.js): the plan review autosave sends one PUT at a time and never loses
 * the reviewer's last text, and a typed Mailbox message survives a live redraw.
 * P2 MEDIUM-2 (2026-11-28): a second autosave sent while the first was in flight carried the old revision and got a
 * 409; Approve and Send then skipped the flush, mailed the review on disk, and deleted the draft with the newest text.
 * P2 MEDIUM-8 (2026-11-28): every live event redrew the Mailbox tab and wiped the message being typed.
 *
 * @interacts  drives createSaver with fake timers and a fake PUT the test answers by hand, and captureField and
 *             restoreField with plain objects standing in for form fields. No server, no DOM.
 * @deps       node:test, node:assert, ../desk/static/drafts.js.
 * @complexity a few fake saves per test.
 * @alloc      none past the test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSaver, captureField, restoreField } from '../desk/static/drafts.js';

/** Ticks to let queued promise callbacks run before the test looks. */
const SETTLE_TICKS = 5;
const settle = async () => { for (let i = 0; i < SETTLE_TICKS; i++) await new Promise((r) => setImmediate(r)); };
const DEBOUNCE_MS = 600;
const STATUS_CONFLICT = 409;

/** Timers the test fires by hand. */
function fakeTimers() {
  const live = new Map();
  let next = 1;
  return {
    setTimer: (fn) => { const id = next++; live.set(id, fn); return id; },
    clearTimer: (id) => { live.delete(id); },
    fireAll: () => { const fns = [...live.values()]; live.clear(); for (const fn of fns) fn(); },
    count: () => live.size,
  };
}
/** A PUT the test answers by hand; each call records the revision and the text it carried. */
function fakePut() {
  const calls = [];
  const put = (d) => new Promise((resolve, reject) => calls.push({ revision: d.revision, text: d.review.comment, resolve, reject }));
  return { calls, put };
}
const draft = (text = '') => ({ key: 'k', review: { comment: text }, revision: 0, timer: null });

function setup() {
  const timers = fakeTimers();
  const { calls, put } = fakePut();
  const errors = [];
  const saver = createSaver({ put, delayMs: () => DEBOUNCE_MS, setTimer: timers.setTimer, clearTimer: timers.clearTimer, onError: (e) => errors.push(e) });
  return { timers, calls, saver, errors };
}

test('an edit while a PUT is in flight waits, then goes in one follow-up PUT with the new revision', async () => {
  const { timers, calls, saver, errors } = setup();
  const d = draft('a');
  saver.schedule(d);
  timers.fireAll();
  await settle();
  assert.equal(calls.length, 1);
  d.review.comment = 'ab';
  saver.schedule(d);
  timers.fireAll();
  d.review.comment = 'abc';
  saver.schedule(d);
  timers.fireAll();
  await settle();
  assert.equal(calls.length, 1, 'no second PUT while the first is in flight');
  calls[0].resolve({ revision: 1 });
  await settle();
  assert.equal(calls.length, 2, 'one follow-up for both edits');
  assert.deepEqual([calls[1].revision, calls[1].text], [1, 'abc'], 'latest text, new revision');
  calls[1].resolve({ revision: 2 });
  await settle();
  assert.equal(calls.length, 2);
  assert.equal(d.revision, 2);
  assert.deepEqual(errors, []);
  assert.equal(saver.busy(d), false);
});

test('flush before a mail waits for the PUT in flight and sends the text typed since', async () => {
  const { timers, calls, saver } = setup();
  const d = draft('first');
  saver.schedule(d);
  timers.fireAll();
  await settle();
  d.review.comment = 'first and the last words';
  saver.schedule(d);
  let done = null;
  saver.flush(d).then((ok) => { done = ok; });
  await settle();
  assert.equal(timers.count(), 0, 'the debounce was cancelled');
  assert.equal(done, null, 'flush waits for the PUT in flight');
  calls[0].resolve({ revision: 1 });
  await settle();
  assert.equal(calls.length, 2);
  assert.deepEqual([calls[1].revision, calls[1].text], [1, 'first and the last words']);
  calls[1].resolve({ revision: 2 });
  await settle();
  assert.equal(done, true, 'the latest text is on the server, so the mail may go');
});

test('flush with only a debounce waiting sends it at once', async () => {
  const { timers, calls, saver } = setup();
  const d = draft('typed');
  saver.schedule(d);
  const p = saver.flush(d);
  await settle();
  assert.equal(timers.count(), 0);
  assert.equal(calls.length, 1);
  calls[0].resolve({ revision: 1 });
  assert.equal(await p, true);
});

test('a 409 keeps the text, refuses the flush, and the next edit saves over the other change', async () => {
  const { timers, calls, saver, errors } = setup();
  const d = draft('my words');
  saver.schedule(d);
  timers.fireAll();
  await settle();
  calls[0].reject(Object.assign(new Error('changed'), { status: STATUS_CONFLICT, data: { current: { revision: 7 } } }));
  await settle();
  assert.equal(errors.length, 1);
  assert.equal(d.review.comment, 'my words', 'the text is not dropped');
  assert.equal(saver.busy(d), true, 'the page must not replace this draft with the server copy');
  assert.equal(await saver.flush(d), false, 'Approve and Send must not mail without the latest text');
  assert.equal(calls.length, 1, 'flush does not overwrite the other change on its own');
  d.review.comment = 'my words, again';
  saver.schedule(d);
  timers.fireAll();
  await settle();
  assert.deepEqual([calls[1].revision, calls[1].text], [7, 'my words, again'], 'the edit saves at the revision on disk');
  calls[1].resolve({ revision: 8 });
  await settle();
  assert.equal(saver.busy(d), false);
});

/** A stand-in for an input or textarea: value, selection, and a log of focus and selection calls. */
function fakeField(value = '', start = null, end = null) {
  const log = [];
  return { value, selectionStart: start, selectionEnd: end, log, focus() { log.push('focus'); }, setSelectionRange(a, b) { log.push(`select ${a} ${b}`); } };
}

test('a message being typed, with its caret, moves into the redrawn field', () => {
  const old = fakeField('half a sente', 7, 7);
  const kept = captureField(old, old);
  assert.deepEqual(kept, { value: 'half a sente', start: 7, end: 7, focused: true });
  const fresh = fakeField('');
  restoreField(fresh, kept);
  assert.equal(fresh.value, 'half a sente');
  assert.deepEqual(fresh.log, ['focus', 'select 7 7'], 'focus first, then the caret where it was');
});

test('a field that did not have focus gets its text back and does not take focus', () => {
  const other = fakeField('');
  const old = fakeField('to w2', 5, 5);
  const kept = captureField(old, other);
  assert.equal(kept.focused, false);
  const fresh = fakeField('');
  restoreField(fresh, kept);
  assert.equal(fresh.value, 'to w2');
  assert.deepEqual(fresh.log, []);
});

test('no field yet captures as empty, and restoring nothing leaves the field alone', () => {
  assert.deepEqual(captureField(null, null), { value: '', start: null, end: null, focused: false });
  const fresh = fakeField('w1');
  restoreField(fresh, null);
  assert.equal(fresh.value, 'w1');
});
