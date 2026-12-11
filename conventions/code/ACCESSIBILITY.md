# Accessibility

## The hard rule

**Never encode meaning in color alone.**

Element types, tiers, states, severity, categories, pass and fail, anything
semantic: it gets an icon, a text label, a shape, a position, or a weight as
well as a color.

Some of the people reading your pages, charts, dashboards, and review output
are colorblind. That can include the people you work with, and you will not
always know who. Treat it as a rule for every user, not as an accommodation for one.

**Claude is the color QA.** A colorblind reviewer cannot verify a palette by
looking at it, so the check cannot depend on whoever happens to review it.
Describe colors plainly when asked, and check any palette before it ships.

## Why this is not a nice-to-have

A chart that separates categories by hue alone is unreadable to roughly one in
twelve men and one in two hundred women. In a product, that user silently
cannot do the task and assumes the problem is them. In an internal tool, a
teammate misreads a red "failed" dot as a green "passed" one and ships.

## Redundant channels, in rough order of usefulness

1. **Text label.** The strongest. A legend entry that says "Overdue" is
   readable by everyone, always.
2. **Position.** Rows, columns, and axis order carry meaning for free. A
   status board works partly because "Done" is always the rightmost column.
3. **Shape or glyph.** A check and a cross beat green and red. A filled circle,
   a triangle, and a square beat three hues.
4. **Weight or thickness.** A heavier line reads as different even in
   grayscale. This is a good second channel for line charts.
5. **Value, meaning lightness.** If a palette must be hue-based, order it as a
   lightness ramp so it still reads as a sequence with no hue perception.
6. **Texture or dash pattern.** Useful, but noisy. Reach for it last.

Two channels is the target. Color plus one other.

## How to actually verify

Do not reason about hex values. Look at it.

**Chrome or Edge DevTools**
1. Open DevTools
2. Command palette, `Ctrl+Shift+P`, then "Show Rendering"
3. "Emulate vision deficiencies"
4. Check **Achromatopsia** first. If it reads there, it reads everywhere.
   Then check Deuteranopia, which is the common one.

**Whole screen**, for a native app or a game: use the OS grayscale filter.
Windows is `Win+Ctrl+C` once color filters are enabled in Settings. macOS has
a grayscale option under Accessibility, Display, Color Filters.

**For a static image**, convert to grayscale and look at it. If two things that
mean different things are now the same gray, it fails.

Write the grayscale pass into the manual QA script for any feature with a
palette, so it gets checked every time and not just once.

## Common failures to look for

- Status shown only as a colored dot or a colored border
- Correct and incorrect shown only as green and red
- A chart legend that is swatches with no names
- Required form fields marked only in red
- A diff shown only as red and green with no + and - markers
- Tier or priority shown only by color
- A heat map whose scale is hue-based rather than lightness-based
- A fixed list of shapes that runs out, so two groups share a shape and differ
  by color alone (see `known-bugs/any-language/accessibility.md`)

## The other accessibility rule

**Canvas is invisible to screen readers.** Anything drawn on a canvas ships an
equivalent in text: a data table, a summary, or a description. Add keyboard
controls for anything that responds to mouse. Give the canvas a `role="img"`
and an `aria-label` that states what it shows and where the text equivalent is.

This is a separate concern from the color rule and does not substitute for
it. Both apply.
