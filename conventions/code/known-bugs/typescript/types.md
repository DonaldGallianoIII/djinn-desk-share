# Types (typescript)

**Accepted parameter silently ignored.** The function takes `scale` and
never reads it. Correct at the default value, wrong everywhere else.
Prevention: `noUnusedParameters` in tsconfig; prefix intentional ignores
with an underscore. Detection: math helpers whose parameter names do not
appear in the body.
Tier when hit: MEDIUM. Wrong results at every non-default value.

**Duplicate type definitions.** The same shape defined twice under two names
diverges silently; structural typing never complains. The same holds for
any shared definition copied between files, a CSS custom property palette
included. Prevention: one canonical definition, re-export an alias at the
old location. Detection: two interfaces sharing three or more field names;
`--name:` custom properties defined in two CSS files.
Tier when hit: MEDIUM. The two copies diverged silently.

**`as any` where the type is known.** Defeats strict mode. Prevention: a
typed wrapper variable. Detection: `as any` in a file where the value's type
is declared or inferable nearby.
Tier when hit: LOW. A type-strictness defect; code quality caps at LOW.
