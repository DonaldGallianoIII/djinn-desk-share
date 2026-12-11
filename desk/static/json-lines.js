/**
 * JSON pointer to line number, for validators that name the line of a bad field. Shared by the plan parser
 * (desk/server/plans.mjs) and the decision card model (card-model.js). Plain ES module: no DOM, no node imports,
 * so the page can load it too.
 *
 * Model:  Claude Opus 5.5, 2026-12-10 (moved here unchanged from plans.mjs)
 * Status: tested through tests/plan-format.test.mjs and tests/cards-format.test.mjs
 *
 * @interacts  none; pure.
 * @deps       none.
 * @complexity O(n) in the JSON text's characters.
 * @alloc      one map entry per value.
 */

/**
 * Line numbers for every value in a JSON text, keyed by JSON pointer ("/stages/0/steps/1").
 * A tiny tokenizer, not a parser: JSON.parse still decides validity. Used so every validation
 * error can name the line in the plan file.
 * @complexity O(n) in the block's characters (a plan block is tens of KB at most)
 * @alloc      one map entry per value
 */
export function jsonLines(raw) {
  const at = new Map();
  const frames = [];
  let line = 1;
  const markValue = () => {
    const p = frames.length ? '/' + frames.map((f) => (f.type === 'o' ? f.key : f.idx)).join('/') : '';
    if (!at.has(p)) at.set(p, line);
  };
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '\n') { line++; continue; }
    if (c === ' ' || c === '\t' || c === '\r' || c === ':') continue;
    const top = frames[frames.length - 1];
    if (c === '"') {
      let j = i + 1;
      while (j < raw.length && raw[j] !== '"' && raw[j] !== '\n') j += raw[j] === '\\' ? 2 : 1;
      if (top && top.type === 'o' && top.wantKey) {
        try { top.key = JSON.parse(raw.slice(i, j + 1)); } catch { top.key = raw.slice(i + 1, j); }
        top.wantKey = false;
      } else markValue();
      i = j;
      continue;
    }
    if (c === ',') { if (top && top.type === 'a') top.idx++; else if (top) top.wantKey = true; continue; }
    if (c === '}' || c === ']') { frames.pop(); continue; }
    if (c === '{' || c === '[') { markValue(); frames.push(c === '{' ? { type: 'o', wantKey: true, key: '' } : { type: 'a', idx: 0 }); continue; }
    markValue();
    while (i + 1 < raw.length && !/[\s,\]}]/.test(raw[i + 1])) i++;
  }
  return at;
}
