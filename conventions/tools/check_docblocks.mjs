/**
 * Doc block lint. Fails the build when the tags required by the conventions
 * are missing or when an exported function has no doc comment at all.
 *
 * A convention that lives only in a guide gets followed for about two weeks.
 * This is the enforcement half.
 *
 *     node tools/check_docblocks.mjs
 *     node tools/check_docblocks.mjs --list   # show what each file declares
 *     node tools/check_docblocks.mjs --help
 *
 * Rules
 *   Every module             module-level block with @interacts and @deps
 *   Every exported function  a doc comment of its own
 *   Hot-path modules         that doc comment must also carry @complexity
 *
 * Hot path means code that runs per render, per frame, or per interaction,
 * where cost and allocation are worth stating at the function level. Cold-path
 * UI and tooling code is covered by its module block.
 *
 * Limits, stated honestly: this is a regex scanner, not a parser. It finds
 * `export function name(` and `export const name = (args) =>` forms. It does
 * not see functions exported later via an export list, and it cannot tell
 * whether the text of a tag is accurate, only that the tag is present. Keeping
 * tags true is a human job; see "Stale tags are worse than no tags".
 *
 * Model: Claude Opus 5.5. Adapted for the team conventions folder.
 *
 * @interacts  reads every .js and .mjs file under CONFIG.ScanDirs, relative to
 *             the folder above this one. Writes nothing. Exit 0 clean, 1 on any
 *             problem.
 * @deps       Node 18+ built-ins only (node:fs, node:url, node:path).
 * @complexity O(f * s): f files scanned (tens to a few hundred), s source
 *             length of each file.
 * @alloc      one file's source in memory at a time, plus the problem list.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = fileURLToPath(new URL('../', import.meta.url))

// Edit per project.
const CONFIG = {
  ScanDirs: ['src'],
  SkipFiles: new Set(['main.js']), // entry module: has a block, exports nothing
  // Modules whose exported functions must carry @complexity individually.
  HotPathPrefixes: ['src/render/', 'src/lib/dom.js'],
  ModuleTags: ['@interacts', '@deps'],
  Extensions: ['.js', '.mjs'],
}

const HELP = `Usage: node tools/check_docblocks.mjs [--list] [--help]

Checks every module under ${CONFIG.ScanDirs.join(', ')} for a module doc block with
${CONFIG.ModuleTags.join(' and ')}, a doc comment on every exported function, and
@complexity on exported functions under ${CONFIG.HotPathPrefixes.join(', ')}.

  --list   print the tags each module block declares, check nothing
  --help   print this message

Edit the CONFIG block at the top of this file to change what is scanned.
Exit 0 clean, 1 on any problem.`

const RED = '\x1b[31m'
const GREEN = '\x1b[32m'
const GRAY = '\x1b[90m'
const BOLD = '\x1b[1m'
const OFF = '\x1b[0m'

/** @complexity O(n) over files in the tree */
function jsFiles(dir) {
  const out = []
  const full = path.join(ROOT, dir)
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const rel = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...jsFiles(rel))
    else if (CONFIG.Extensions.some((ext) => entry.name.endsWith(ext))) out.push(rel)
  }
  return out
}

const isHotPath = (rel) => CONFIG.HotPathPrefixes.some((p) => rel.replace(/\\/g, '/').startsWith(p))

/**
 * The module block is the first block comment in the file, before any code.
 * @complexity O(1) on the file head
 */
function moduleBlock(source) {
  const match = /^\s*\/\*\*([\s\S]*?)\*\//.exec(source)
  return match ? match[1] : null
}

/**
 * Find exported functions and the doc comment immediately above each.
 * @complexity O(n) over source length
 */
function exportedFunctions(source) {
  const found = []
  const pattern = /export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)|export\s+const\s+([A-Za-z0-9_$]+)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/g

  let match
  while ((match = pattern.exec(source)) !== null) {
    const name = match[1] ?? match[2]
    const before = source.slice(0, match.index)
    const line = before.split('\n').length

    // A doc comment counts only if it sits directly above, with nothing but
    // whitespace between it and the export. The inner pattern forbids `*/` so
    // the match cannot start at an earlier block and swallow the code between,
    // which would silently pass an undocumented export.
    const trailing = /\/\*\*((?:(?!\*\/)[\s\S])*?)\*\/\s*$/.exec(before)
    found.push({ name, line, doc: trailing ? trailing[1] : null })
  }
  return found
}

/**
 * Every problem in one file, as { line, message }.
 * @complexity O(s) over the file's source length
 */
function check(rel) {
  const source = readFileSync(path.join(ROOT, rel), 'utf8')
  const problems = []

  const block = moduleBlock(source)
  if (!block) {
    problems.push({ line: 1, message: 'no module-level doc block' })
  } else {
    for (const tag of CONFIG.ModuleTags) {
      if (!block.includes(tag)) {
        problems.push({ line: 1, message: `module block is missing ${tag}` })
      }
    }
  }

  if (!CONFIG.SkipFiles.has(path.basename(rel))) {
    for (const fn of exportedFunctions(source)) {
      if (!fn.doc) {
        problems.push({ line: fn.line, message: `exported ${fn.name}() has no doc comment` })
        continue
      }
      if (isHotPath(rel) && !fn.doc.includes('@complexity')) {
        problems.push({
          line: fn.line,
          message: `exported ${fn.name}() is on the hot path and is missing @complexity`,
        })
      }
    }
  }

  return problems
}

/** Run the check and print a report. Returns the exit code. */
function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(HELP)
    return 0
  }
  const listOnly = process.argv.includes('--list')
  const files = CONFIG.ScanDirs.flatMap((dir) => {
    try {
      return statSync(path.join(ROOT, dir)).isDirectory() ? jsFiles(dir) : []
    } catch {
      return []
    }
  }).sort()

  let failures = 0
  for (const rel of files) {
    const problems = check(rel)
    if (listOnly) {
      const block = moduleBlock(readFileSync(path.join(ROOT, rel), 'utf8')) ?? ''
      const tags = ['@interacts', '@deps', '@complexity', '@alloc', '@rng']
        .filter((t) => block.includes(t))
        .join(' ')
      console.log(`${rel.padEnd(32)} ${GRAY}${tags || 'no tags'}${OFF}`)
      continue
    }
    if (!problems.length) continue
    failures += problems.length
    console.log(`\n${BOLD}${rel}${OFF}`)
    for (const p of problems) console.log(`  ${RED}fail${OFF} ${p.line}  ${p.message}`)
  }

  if (listOnly) return 0
  console.log()
  if (failures) {
    console.log(`${RED}${failures} doc block problem(s)${OFF} across ${files.length} file(s).`)
    return 1
  }
  console.log(`${GREEN}clean${OFF}: doc blocks present in ${files.length} file(s).`)
  return 0
}

process.exit(main())
