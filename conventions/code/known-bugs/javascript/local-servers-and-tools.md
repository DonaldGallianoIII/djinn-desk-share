# Local servers and tools (javascript)

**Loopback dev server serves the whole root.** A local server maps GET
paths onto a folder and refuses only paths that leave it, while its Host
and Origin checks guard the write route alone. `/.env` and `/.git/` are
readable, and a DNS rebinding page reads a paid API key same-origin while
the server is up. Prevention: check Host on every request before routing;
refuse any path segment that starts with a dot; prefer an allowlist of
served folders. Detection: the `headers.host` check sits above the route
switch, not inside the POST branch; a static resolver with no dot-segment
refusal serves dotfiles. See also "Wildcard CORS on a loopback server".
Tier when hit: HIGH. Secret exposure: a paid API key was readable by any
page while the server ran.
