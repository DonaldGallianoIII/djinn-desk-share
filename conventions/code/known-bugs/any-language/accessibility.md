# Accessibility (any-language)

**The non-color encoding runs out.** A group's mark is picked from a fixed
list of shapes or icons with `?? list.at(-1)` or `% list.length` as the
fallback, and nothing caps the group count at the list length; past it two
groups share a shape and differ by color alone, which breaks the color rule.
Prevention: cap the count in the schema at the list length and say so, or
add a second non-color channel; test marks unique over every group and place
up to the cap. Detection: `?? SHAPES.at(-1)` or `% SHAPES.length` (or ICONS,
GLYPHS, PATTERNS, MARKS).
Tier when hit: MEDIUM. It breaches the color hard rule.
