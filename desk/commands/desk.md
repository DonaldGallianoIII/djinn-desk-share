---
name: desk
description: Open Djinn Desk in the browser, starting its local server if it is not running, and add this repo to the repos it watches. Usage - /desk, or /desk stop, /desk status.
allowed-tools: Bash
---

# Djinn Desk

Run exactly one command from the current folder:

```
node ${CLAUDE_PLUGIN_ROOT}/bin/djinn-desk.mjs $ARGUMENTS
```

With no arguments the script runs `open`. Show its output lines as
they are, and nothing else. `open` starts the server in the background if
needed, adds this repo, opens the browser, and prints the page's link with
its token. Give that link to the person as is: it only works on this
machine.

If it prints `Djinn Desk did not start`, show the line and suggest
`djinn-desk doctor`. Do not try to fix the server yourself.
