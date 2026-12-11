/**
 * The review mail's lines about files two steps of one plan write at the same time (the owner, 2026-11-26).
 * Each agent learns which of its files are shared, with whom, and through which mailbox; an
 * INT-CONFLICT line tells it to wait for the revised plan.
 *
 * Model:  Claude Opus 5.5, 2026-11-26
 * Status: tested on Linux (tests/inplan-mail.test.mjs)
 *
 * @interacts  none: pure, reads a parsed plan block only.
 * @deps       ./plans.mjs (inPlanMarks).
 * @complexity O(S * F) over S steps (tens) and F files each (tens), plus inPlanMarks.
 * @alloc      the returned list of lines.
 */
import { inPlanMarks } from './plans.mjs';

export const MAIL_WORDS = {
  heading: 'Files shared inside this plan:',
  overlap: (s, path, o) => `${s} ${path}: INT-OVERLAP with ${o.step} (${o.agent}). Coordinate via ${o.via}: ${o.how}`,
  uncoordinated: (s, path, o) => `${s} ${path}: INT-CONFLICT with ${o.step} (${o.agent}), not coordinated. Wait for the revised plan before touching it.`,
  destructive: (s, path, o) => `${s} ${path}: INT-CONFLICT with ${o.step} (${o.agent}), one of you deletes or renames it. Wait for the revised plan before touching it.`,
};

/**
 * Lines for every in-plan mark of a block, in step order, or [] when nothing is shared.
 * @complexity O(S * F) plus inPlanMarks
 * @alloc      the returned list
 */
export function sharedLines(block) {
  const marks = inPlanMarks(block);
  const lines = [];
  for (const s of (block && block.steps) || []) {
    for (const f of s.files || []) {
      for (const o of marks[`${s.id}|${f.path}`] || []) {
        lines.push(o.kind === 'overlap' ? MAIL_WORDS.overlap(s.id, f.path, o) : MAIL_WORDS[o.reason](s.id, f.path, o));
      }
    }
  }
  return lines.length ? [MAIL_WORDS.heading, ...lines] : [];
}
