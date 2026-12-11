# Web-specific rules

## No innerHTML

Never. Not for convenience, not for "it's just a template string".

Two reasons. It is an injection vector the moment any part of the string comes
from data, and it destroys the listeners on everything it replaces, which
produces bugs that look like state corruption.

Use `document.createElement`, `textContent`, and DOM methods.

## The DOM builder pattern

Hand-rolling `createElement` is verbose enough that people give up and reach
for `innerHTML`. So give the project one small builder and the temptation goes
away. Keep it in one file (for example `src/lib/dom.js`) and import it
everywhere.

```javascript
el('div', { class: 'card', dataset: { id }, on: { click: handleClick } },
  el('h3', { text: title }),
  el('p', { text: description }),
)
```

The important property: **string children become text nodes**, so content from
a file is escaped by construction rather than by remembering to escape it. Pass
a `<script>` tag as a string child and you get a visible `<script>` tag, not a
script.

Make the builder throw on an `html` prop. That closes the back door.

## When markup does come from a string

Rendered Markdown is the usual case. Do not reach back for `innerHTML`. Parse it
inert and rebuild it through an allowlist:

```javascript
const parsed = new DOMParser().parseFromString(html, 'text/html')
// then walk it, re-creating only allowlisted tags and attributes
```

`DOMParser` builds a document that never runs scripts and never touches the live
tree. Rebuilding through an allowlist means unknown tags, `on*` handlers, and
`javascript:` URLs cannot survive even if a source file is compromised.

Document this as the single exception, and write injection tests for it. Untested
sanitizers are worse than no sanitizer, because they are trusted.

## Styling

- **Design tokens in CSS custom properties.** One place per palette.
- **Semantic colors stay semantic.** If a token means "overdue", it is never used
  decoratively. Anything that reads a category color reads it from the token.
- **Support both themes.** `@media (prefers-color-scheme: dark)` as the signal,
  plus `:root[data-theme="dark"]` and `:root[data-theme="light"]` overrides so
  an explicit toggle wins in both directions.
- **Wide content scrolls inside its own container.** Tables, diagrams, and code
  blocks get `overflow-x: auto`. The page body never scrolls sideways.
- **Respect `prefers-reduced-motion`.**

## Paths

Relative, always. `./assets/thing.png`, never `/assets/thing.png`, so the build
works when it is not served from a domain root.
