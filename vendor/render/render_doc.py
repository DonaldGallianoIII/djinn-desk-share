#!/usr/bin/env python3
r"""
Render a markdown file as a standalone HTML page and hand back a link to it.

Model:  Claude Opus 5.5, 2026-09-24. Vendored into Djinn Desk 2026-11-21.
Status: unreviewed

People read plans and reviews better in a browser than in an editor. This
turns a `.md` into one self-contained `.html` page (no scripts, no network)
and prints the path as a terminal hyperlink. `--open` launches the browser
as well. Djinn Desk's Docs panel runs it with `--out` into its own state
folder and serves the page from there.

Output goes to a cache folder, not next to the source. A rendered twin
committed beside its markdown goes stale the first time someone edits the
markdown and forgets to re-render. Rendering on demand means the page is
always as new as the command that made it.

Covers: headings, paragraphs, bold, italic, inline code, links, fenced code,
pipe tables, bullet and numbered lists (numbering kept, one level of nesting,
an indented paragraph after a blank line stays with its item), blockquotes,
rules, and the Model/Status/Date attribution block under the title. Nothing
is encoded in color alone. Link targets are limited to safe schemes.

Usage:  python3 vendor/render/render_doc.py FILE.md [FILE.md ...] [--open] [--out DIR]

@interacts  reads the markdown files named on the command line; writes one
            .html per file into CONFIG["out_dir"] (or --out); on --open, starts
            the platform's browser launcher (explorer.exe under WSL,
            os.startfile on Windows, open on macOS, xdg-open on Linux)
            without waiting on it. No other module state is read or written.
@deps       Python 3.8+ standard library only (html, re, hashlib, subprocess,
            urllib.parse, pathlib, argparse).
@complexity O(L + C) per file, L = lines in the markdown and C = characters.
            Each line is visited once by `convert`; `inline` runs a fixed
            number of regex passes over each paragraph. Blockquotes recurse
            once per nesting level, q, so worst case O(q * L); in practice
            q <= 2. Largest file in Conventions today: about 200 lines.
@alloc      Per file: the line list, the output fragment list and the final
            page string, all released when `render_file` returns. Nothing is
            retained between files or between runs.
"""
import argparse
import hashlib
import html
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.parse import quote

CONFIG = {
    # Where rendered pages land when --out is not given. A cache folder
    # survives a reboot, which /tmp on WSL does not.
    "out_dir": Path.home() / ".cache" / "render-doc",
    # Characters of the source path's hash appended to the output name, so
    # two README.md files from different repos do not overwrite each other.
    "name_hash_chars": 8,
    # The first block under the title is an attribution block when its first
    # line opens with one of these keys.
    "attribution_keys": (
        "Model", "Status", "Date", "Commit", "Source", "Written for",
        "Written into", "Hit", "Reviewed", "Author", "Reviewer", "Branch",
    ),
    # Inside the attribution block, a line of this shape starts a new fact.
    # Bounded so an ordinary sentence with a colon partway through is not a key.
    "attribution_any_key_pattern": r"^[A-Z][A-Za-z ]{1,20}:\s",
    # Parks a code span while bold and italic are applied around it. NUL
    # cannot appear in markdown, so it never collides with real text.
    "code_placeholder": "\x00{index}\x00",
    # Link targets allowed through. Anything else (javascript:, data:)
    # renders as plain text.
    "safe_link_pattern": r"^(https?://|mailto:|#|\.{0,2}/|[\w.-]+(/|$|#|\.))",
    # Indentation, in spaces, that makes a list line belong to the item above.
    "list_nest_indent": 2,
}

ATTRIBUTION_OPENER = re.compile(
    r"^(" + "|".join(CONFIG["attribution_keys"]) + r")\s*:\s"
)
ATTRIBUTION_LINE = re.compile(CONFIG["attribution_any_key_pattern"])
LIST_ITEM = re.compile(r"^(\s*)([-*]|\d+\.)\s+(.*)$")
HEADING = re.compile(r"^(#{1,6})\s+(.*)$")
BLOCK_START = re.compile(r"^(#{1,6}\s|```|\||>|\s*[-*]\s|\s*\d+\.\s|---$)")
SAFE_LINK = re.compile(CONFIG["safe_link_pattern"])

CSS = """
:root {
  --bg: #f6f4ef; --panel: #ffffff; --ink: #1d1d1b; --muted: #5b5a55;
  --line: #d8d5cc; --code-bg: #ecebe4; --accent: #2b4c7e;
  --sidebar: 260px;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #171716; --panel: #202020; --ink: #ecebe6; --muted: #a8a69e;
    --line: #3a3934; --code-bg: #2a2a28; --accent: #8fb3e6;
  }
}
:root[data-theme="dark"] {
  --bg: #171716; --panel: #202020; --ink: #ecebe6; --muted: #a8a69e;
  --line: #3a3934; --code-bg: #2a2a28; --accent: #8fb3e6;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0; background: var(--bg); color: var(--ink);
  font: 16px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
a { color: var(--accent); text-decoration: underline; }
code, pre { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 0.92em; }
code { background: var(--code-bg); padding: 1px 5px; border-radius: 4px; }
pre { background: var(--code-bg); padding: 12px 14px; border-radius: 6px; overflow-x: auto; }
pre code { background: none; padding: 0; }
table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 0.95em; }
th, td { border: 1px solid var(--line); padding: 6px 10px; text-align: left; vertical-align: top; }
th { background: var(--code-bg); font-weight: 700; }
hr { border: 0; border-top: 1px solid var(--line); margin: 28px 0; }
h1 { font-size: 1.7em; line-height: 1.25; margin: 0 0 12px; }
h2 { font-size: 1.35em; margin: 40px 0 12px; padding-top: 12px; border-top: 2px solid var(--line); }
h3 { font-size: 1.1em; margin: 24px 0 8px; }
blockquote {
  margin: 14px 0; padding: 6px 16px; background: var(--panel);
  border: 1px solid var(--line); border-left: 5px solid var(--muted); border-radius: 4px;
}
li > ul, li > ol { margin: 4px 0; }
li > p { margin: 6px 0; }
.layout { display: grid; grid-template-columns: var(--sidebar) 1fr; min-height: 100vh; }
nav {
  position: sticky; top: 0; height: 100vh; overflow-y: auto; padding: 16px;
  border-right: 1px solid var(--line); background: var(--panel); font-size: 0.9em;
}
nav ul { list-style: none; margin: 8px 0 0; padding: 0; }
nav li { margin: 8px 0; }
p.attribution { color: var(--muted); margin: 0 0 16px; }
main { padding: 24px 40px 80px; max-width: 980px; min-width: 0; }
.top { position: fixed; right: 16px; bottom: 16px; padding: 8px 12px; background: var(--panel);
  border: 1px solid var(--line); border-radius: 6px; }
@media (max-width: 820px) {
  .layout { grid-template-columns: 1fr; }
  nav { position: static; height: auto; max-height: 40vh; border-right: 0; border-bottom: 1px solid var(--line); }
  main { padding: 16px; }
}
"""


def inline(text):
    """Escape, then apply inline code, bold, italic and links.

    Code spans are parked behind a placeholder first, so a `**` pair still
    finds its partner across a code span and nothing inside a span is read
    as a marker.
    """
    codes = []
    pieces = []
    for part in re.split(r"(`[^`]*`)", text):
        if part.startswith("`") and part.endswith("`") and len(part) >= 2:
            codes.append("<code>" + html.escape(part[1:-1]) + "</code>")
            pieces.append(CONFIG["code_placeholder"].format(index=len(codes) - 1))
        else:
            pieces.append(html.escape(part))
    s = "".join(pieces)
    s = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", s)
    s = re.sub(r"(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])", r"<em>\1</em>", s)
    s = re.sub(r"(?<![\w])_(.+?)_(?![\w])", r"<em>\1</em>", s)
    s = re.sub(r"\[([^\]]+)\]\(([^)\s]+)\)", _link, s)
    for index, code in enumerate(codes):
        s = s.replace(CONFIG["code_placeholder"].format(index=index), code)
    return s


def _link(m):
    """One markdown link. An unsafe target keeps its text and loses the link."""
    label, target = m.group(1), m.group(2)
    if not SAFE_LINK.match(html.unescape(target)):
        return label
    return f'<a href="{target}">{label}</a>'


def attribution(raw_lines):
    """The Model/Status/Date block under the title, one fact per line."""
    entries = []
    for raw in raw_lines:
        if ATTRIBUTION_LINE.match(raw) or not entries:
            entries.append(raw.strip())
        else:
            entries[-1] += " " + raw.strip()
    return '<p class="attribution">' + "<br>\n".join(inline(e) for e in entries) + "</p>"


def table(lines):
    """A pipe table. The second line is the separator row and is skipped."""
    rows = [[c.strip() for c in ln.strip().strip("|").split("|")] for ln in lines]
    head, body = rows[0], rows[2:]
    out = "<table><thead><tr>" + "".join(f"<th>{inline(c)}</th>" for c in head) + "</tr></thead><tbody>"
    for r in body:
        out += "<tr>" + "".join(f"<td>{inline(c)}</td>" for c in r) + "</tr>"
    return out + "</tbody></table>"


def slug(s):
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")


def list_block(lines, i):
    """A bullet or numbered list starting at line i. Returns (html, next i).

    Items indented deeper than the first item nest under the item above.
    An indented line continues the current item, or its last nested item.
    An indented paragraph after a blank line is a second paragraph of the
    parent item, which is how a numbered step carries an explanation.
    """
    first = LIST_ITEM.match(lines[i])
    base = len(first.group(1))
    tag = "ol" if first.group(2)[0].isdigit() else "ul"
    start = int(first.group(2)[:-1]) if tag == "ol" else 1
    items = []  # each: {"text", "sub", "subtag", "tail"}
    after_blank = False
    while i < len(lines):
        ln = lines[i]
        m = LIST_ITEM.match(ln)
        if m and len(m.group(1)) <= base:
            items.append({"text": m.group(3), "sub": [], "subtag": "ul", "tail": []})
            after_blank = False
        elif m and items and len(m.group(1)) >= base + CONFIG["list_nest_indent"]:
            items[-1]["sub"].append(m.group(3))
            items[-1]["subtag"] = "ol" if m.group(2)[0].isdigit() else "ul"
            after_blank = False
        elif items and ln.startswith(" " * (base + CONFIG["list_nest_indent"])) and ln.strip() and not ln.strip().startswith("```"):
            item = items[-1]
            if after_blank:
                if not item["tail"] or item["tail"][-1] is None:
                    item["tail"].append(ln.strip())
                else:
                    item["tail"][-1] += " " + ln.strip()
            elif item["sub"]:
                item["sub"][-1] += " " + ln.strip()
            else:
                item["text"] += " " + ln.strip()
        elif ln.strip() == "" and items and i + 1 < len(lines) and (
            lines[i + 1].startswith(" " * (base + CONFIG["list_nest_indent"]))
            or (LIST_ITEM.match(lines[i + 1]) and len(LIST_ITEM.match(lines[i + 1]).group(1)) <= base
                and (LIST_ITEM.match(lines[i + 1]).group(2)[0].isdigit()) == (tag == "ol"))
        ):
            after_blank = True
            items[-1]["tail"].append(None)  # paragraph break marker
        else:
            break
        i += 1
    attr = f' start="{start}"' if tag == "ol" and start != 1 else ""
    out = []
    for item in items:
        sub = ""
        if item["sub"]:
            st = item["subtag"]
            sub = f"<{st}>" + "".join(f"<li>{inline(x)}</li>" for x in item["sub"]) + f"</{st}>"
        tail = "".join(f"<p>{inline(p)}</p>" for p in item["tail"] if p)
        out.append(f"<li>{inline(item['text'])}{sub}{tail}</li>")
    return f"<{tag}{attr}>" + "".join(out) + f"</{tag}>", i


def convert(md):
    """Markdown to (title, body HTML, nav HTML). Nav lists the h2 headings."""
    lines = md.splitlines()
    body, nav = [], []
    title = None
    expecting_attribution = False
    i = 0
    while i < len(lines):
        ln = lines[i]
        if ln.startswith("```"):
            j = i + 1
            while j < len(lines) and not lines[j].startswith("```"):
                j += 1
            body.append("<pre><code>" + html.escape("\n".join(lines[i + 1:j])) + "</code></pre>")
            expecting_attribution = False
            i = j + 1
            continue
        m = HEADING.match(ln)
        if m:
            n, text = len(m.group(1)), m.group(2).strip()
            expecting_attribution = False
            if n == 1 and title is None:
                title = text
                expecting_attribution = True
            sid = slug(text)
            body.append(f'<h{n} id="{sid}">{inline(text)}</h{n}>')
            if n == 2:
                nav.append(f'<li><a href="#{sid}">{inline(text)}</a></li>')
            i += 1
            continue
        if ln.strip() == "---":
            expecting_attribution = False
            body.append("<hr>")
            i += 1
            continue
        if ln.startswith("|"):
            expecting_attribution = False
            j = i
            while j < len(lines) and lines[j].startswith("|"):
                j += 1
            body.append(table(lines[i:j]))
            i = j
            continue
        if ln.startswith(">"):
            expecting_attribution = False
            j = i
            while j < len(lines) and lines[j].startswith(">"):
                j += 1
            inner = "\n".join(re.sub(r"^> ?", "", x) for x in lines[i:j])
            body.append("<blockquote>" + convert(inner)[1] + "</blockquote>")
            i = j
            continue
        if LIST_ITEM.match(ln):
            expecting_attribution = False
            chunk, i = list_block(lines, i)
            body.append(chunk)
            continue
        if ln.strip() == "":
            i += 1
            continue
        # The first line always joins the paragraph. Without that, a line that
        # BLOCK_START recognizes but no branch above handles would leave i
        # where it was and loop forever.
        j = i + 1
        para = [ln]
        while j < len(lines) and lines[j].strip() != "" and not BLOCK_START.match(lines[j]):
            para.append(lines[j])
            j += 1
        if expecting_attribution and ATTRIBUTION_OPENER.match(para[0]):
            body.append(attribution(para))
        else:
            body.append("<p>" + inline(" ".join(x.strip() for x in para)) + "</p>")
        expecting_attribution = False
        i = j
    return title or "Document", "\n".join(body), "\n".join(nav)


def page(title, body, nav):
    """Wrap body and nav in the page shell. No script, no external requests."""
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{html.escape(title)}</title>
<style>{CSS}</style>
</head>
<body>
<span id="top"></span>
<div class="layout">
<nav>
<strong>Contents</strong>
<ul>
{nav}
</ul>
</nav>
<main>
{body}
</main>
</div>
<a class="top" href="#top">Top</a>
</body>
</html>
"""


def out_path(src, out_dir):
    """Output file for a source: its stem plus a short hash of its full path."""
    digest = hashlib.sha256(str(src.resolve()).encode("utf-8")).hexdigest()
    return out_dir / f"{src.stem}-{digest[:CONFIG['name_hash_chars']]}.html"


def file_url(path, env=None):
    """A URL a browser on this machine can open.

    Under WSL the browser is a Windows program, so the URL goes through the
    wsl.localhost share. Elsewhere it is a plain file:// URL.
    """
    env = os.environ if env is None else env
    posix = str(path.resolve())
    distro = env.get("WSL_DISTRO_NAME")
    if distro:
        return f"file://wsl.localhost/{quote(distro)}{quote(posix)}"
    return path.resolve().as_uri()


def hyperlink(url, label):
    """OSC 8 terminal hyperlink. Terminals without support show the label."""
    return f"\033]8;;{url}\033\\{label}\033]8;;\033\\"


def open_in_browser(path, env=None):
    """Start the browser on path without waiting. Returns False if no launcher."""
    env = os.environ if env is None else env
    if env.get("WSL_DISTRO_NAME") and shutil.which("explorer.exe"):
        win = subprocess.run(["wslpath", "-w", str(path)], capture_output=True, text=True).stdout.strip()
        cmd = ["explorer.exe", win]
    elif sys.platform == "win32":
        os.startfile(str(path))  # Windows-only call; returns without waiting
        return True
    elif sys.platform == "darwin":
        cmd = ["open", str(path)]
    elif shutil.which("xdg-open"):
        cmd = ["xdg-open", str(path)]
    else:
        return False
    subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return True


def render_file(src, out_dir):
    """Render one markdown file. Returns the output path."""
    title, body, nav = convert(src.read_text(encoding="utf-8"))
    out = out_path(src, out_dir)
    out.write_text(page(title, body, nav), encoding="utf-8")
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description="Render markdown to a browser page and print a link to it.")
    ap.add_argument("files", nargs="+", type=Path, help="markdown files to render")
    ap.add_argument("--open", action="store_true", help="also open each page in the browser")
    ap.add_argument("--out", type=Path, default=CONFIG["out_dir"], help=f"output folder (default {CONFIG['out_dir']})")
    args = ap.parse_args(argv)

    args.out.mkdir(parents=True, exist_ok=True)
    tty = sys.stdout.isatty()
    failed = 0
    for src in args.files:
        if not src.is_file():
            print(f"not a file: {src}", file=sys.stderr)
            failed += 1
            continue
        out = render_file(src, args.out)
        url = file_url(out)
        label = f"{src.name} -> {out}"
        print(hyperlink(url, label) if tty else label)
        print(f"  {url}")
        if args.open and not open_in_browser(out):
            print("  no browser launcher found; open the link above", file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
