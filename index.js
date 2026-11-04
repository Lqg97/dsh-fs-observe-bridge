import { appendFileSync } from 'node:fs'

/**
 * dsh-fs-observe-bridge — record bash file reads in the fs observation ledger.
 *
 * The problem this solves: reading a file has two roads. The `read` tool records
 * an observation, which is what `edit`/`write` check before touching a file. A
 * bash command that prints the same file (`sed -n 88,92p`, `cat`, `head`) records
 * nothing, so the following `edit` fails with "file has not been read" and costs
 * a redundant `read` round trip.
 *
 * This plugin listens on `tools/post-execute`; when a successful bash call
 * actually displayed a file, it emits the same `fs/observed` event the `read`
 * tool emits, which the shipped `fs-observation-policy` already consumes.
 *
 * Deliberate design choices:
 *
 * - **Conservative parsing.** Only a narrow, unambiguous command shape is
 *   bridged: an optional single `cd <dir> &&` prefix, then a pipeline whose
 *   first segment is a known reader. Anything containing `;`, a second `&&`,
 *   command substitution, a heredoc, or an output redirection other than
 *   `/dev/null` is ignored. Missing a read costs nothing (the old failure
 *   remains); bridging a non-read would be the actual bug.
 * - **Content-revealing readers only.** `grep -l`, `ls`, `find`, `wc` and `test`
 *   do not show content and are never bridged.
 * - **The version comes from `ctx.fs.stat`**, the same call the `read` tool makes,
 *   so a bridged observation is indistinguishable from a real one. If the file
 *   changed after the bash call, the recorded version is already stale and the
 *   later edit reports FS_STALE_VERSION — the same outcome as reading then
 *   editing after an external change.
 * - **Every path is fail-open.** A throw inside the listener would convert a
 *   successful bash result into an error, so all of it is wrapped.
 *
 * Known trade-off, stated plainly: a windowed read (`sed -n 88,92p`) reveals only
 * part of a file, yet the ledger records "observed" for the whole target. Set
 * `wholeFileOnly: true` to bridge only whole-file readers (`cat`, `nl`) and keep
 * the strictest reading of the policy.
 *
 * @module dsh-fs-observe-bridge
 */

/** Readers that print file content, with how their file operand is found. */
const READERS = new Map([
  ['cat', 'operands'],
  ['nl', 'operands'],
  ['head', 'operands'],
  ['tail', 'operands'],
  ['sed', 'sed-window'],
  ['awk', 'operands'],
  ['less', 'operands'],
  ['more', 'operands'],
  ['bat', 'operands'],
])

/** Readers that show a whole file, for `wholeFileOnly`. */
const WHOLE_FILE_READERS = new Set(['cat', 'nl', 'bat'])

/** Binary/opaque suffixes never worth bridging, used when config omits them. */
const DEFAULT_EXCLUDE_SUFFIXES = [
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf',
  '.zip', '.gz', '.zst', '.tar', '.bin', '.so', '.dylib', '.a', '.o', '.class',
]

/** Flags that make a reader non-terminating or non-content. */
const UNSAFE_TAIL_FLAGS = new Set(['-f', '-F', '--follow'])

/** Shell metacharacters that make the command shape too complex to trust. */
const COMPLEX_MARKERS = ['$(', '`', '<<', '<<<', '\n', '\r']

/**
 * Split one command line into pipeline segments on `|`, respecting quotes.
 *
 * @param command - the raw shell string.
 * @returns the segments, trimmed; empty when quoting is unbalanced.
 */
function splitPipeline(command) {
  const segments = []
  let current = ''
  let quote = null
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (quote !== null) {
      current += char
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === '|') {
      // `||` is a logical operator, not a pipe.
      if (command[index + 1] === '|') return []
      segments.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  if (quote !== null) return []
  segments.push(current.trim())
  return segments
}

/**
 * Tokenize one segment on whitespace, respecting quotes.
 *
 * @param segment - one pipeline segment.
 * @returns argv tokens without quotes; empty when quoting is unbalanced.
 */
function tokenize(segment) {
  const tokens = []
  let current = ''
  let quote = null
  let started = false
  for (const char of segment) {
    if (quote !== null) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      started = true
      continue
    }
    if (char === ' ' || char === '\t') {
      if (started || current.length > 0) {
        tokens.push(current)
        current = ''
        started = false
      }
      continue
    }
    current += char
    started = true
  }
  if (quote !== null) return []
  if (started || current.length > 0) tokens.push(current)
  return tokens
}

/**
 * Decide whether an output redirection in this segment is harmless.
 *
 * `2>&1`, `>/dev/null`, `2>/dev/null` and `>&-` do not write a file. A real
 * `> out.log` does, and a segment that writes is not a pure read.
 *
 * @param segment - one pipeline segment.
 * @returns true when the segment has no file-writing redirection.
 */
function hasOnlyHarmlessRedirects(segment) {
  const stripped = segment
    .replace(/\d?>&\d/g, '')
    .replace(/\d?>&-/g, '')
    .replace(/\d?>>?\s*\/dev\/null/g, '')
  return !/[<>]/.test(stripped)
}

/**
 * Remove harmless redirections so they are never mistaken for file operands.
 *
 * @param segment - one pipeline segment.
 * @returns the segment with `2>&1`-style redirections and `/dev/null` targets removed.
 */
function stripHarmlessRedirects(segment) {
  return segment
    .replace(/\d?>&\d/g, '')
    .replace(/\d?>&-/g, '')
    .replace(/\d?>>?\s*\/dev\/null/g, '')
}

/**
 * Extract candidate file operands from a reader's argv.
 *
 * @param reader - the reader command name.
 * @param argv - its arguments.
 * @returns the operands that look like paths.
 */
function operandsOf(reader, argv) {
  if (reader === 'sed' || reader === 'awk') {
    // Both take a program as their first non-flag operand; only the operands
    // after it are files. In-place editing is a write, never a read.
    if (reader === 'sed' && argv.some((token) => token === '-i' || token.startsWith('-i') || token === '--in-place')) {
      return []
    }
    const withoutFlags = []
    for (let index = 0; index < argv.length; index += 1) {
      const token = argv[index]
      if (token === '-e' || token === '--expression' || token === '-f' || token === '--file') {
        index += 1
        continue
      }
      if (token === '-n' || token === '--quiet' || token === '--silent') continue
      if (token.startsWith('-')) continue
      withoutFlags.push(token)
    }
    // Drop the program operand; everything after it is a file.
    return withoutFlags.slice(1)
  }
  const files = []
  let sawTerminator = false
  for (const token of argv) {
    if (token === '--') {
      sawTerminator = true
      continue
    }
    if (!sawTerminator && token.startsWith('-')) {
      // `head -n 20` / `head -20`: the count is not a file.
      continue
    }
    if (/^\d+$/.test(token)) continue
    files.push(token)
  }
  return files
}

/**
 * Parse one bash command into the files it displayed.
 *
 * @param command - the raw shell string.
 * @param options - resolved plugin config.
 * @returns `{ files, cwd }` where `cwd` is the effective `cd` target or undefined.
 */
export function parseReads(command, options = {}) {
  const wholeFileOnly = options.wholeFileOnly === true
  if (typeof command !== 'string' || command.trim().length === 0) return { files: [] }
  for (const marker of COMPLEX_MARKERS) {
    if (command.includes(marker)) return { files: [] }
  }

  // Accept exactly one leading `cd <dir> &&`; anything else compound is ignored.
  let rest = command.trim()
  let cwd
  const cdMatch = /^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*&&\s*([\s\S]+)$/.exec(rest)
  if (cdMatch !== null) {
    cwd = cdMatch[1] ?? cdMatch[2] ?? cdMatch[3]
    rest = cdMatch[4]
  }
  if (rest.includes('&&') || rest.includes(';')) return { files: [] }

  const segments = splitPipeline(rest)
  if (segments.length === 0) return { files: [] }
  for (const segment of segments) {
    if (!hasOnlyHarmlessRedirects(segment)) return { files: [] }
  }

  const first = stripHarmlessRedirects(segments[0])
  const argv = tokenize(first)
  if (argv.length === 0) return { files: [] }
  const reader = argv[0].split('/').pop()
  if (!READERS.has(reader)) return { files: [] }
  if (wholeFileOnly && !WHOLE_FILE_READERS.has(reader)) return { files: [] }
  if (reader === 'tail' && argv.some((token) => UNSAFE_TAIL_FLAGS.has(token))) return { files: [] }

  const operands = operandsOf(reader, argv.slice(1))
  const files = operands.filter((operand) => operand.length > 0 && !operand.startsWith('-'))
  return { files, cwd }
}

/**
 * Install the bridge.
 *
 * @param ctx - plugin context; registrations are scoped to it.
 * @param config - validated bundle config.
 */
/**
 * Append one line to the shared boot log.
 *
 * Plugin load failures are swallowed by the harness, so without a marker there is
 * no way to tell "the bundle never loaded" from "apply ran but did nothing".
 * This writes only at load/apply time, never per tool call.
 *
 * @param plugin - plugin name for the log line.
 * @param stage - what just happened.
 * @param detail - optional extra context.
 */
function bootMark(plugin, stage, detail) {
  try {
    const line = `${new Date().toISOString()} ${plugin} ${stage}${detail === undefined ? '' : ` ${detail}`}\n`
    appendFileSync(`${process.env.HOME}/.dsh/plugin-boot.log`, line)
  } catch {
    // Diagnostics must never break loading.
  }
}

/**
 * Declared service dependencies.
 *
 * Without this, cordis does not wait for the services before running `apply`,
 * so `ctx.get(name)` returns undefined at apply time and the plugin silently
 * does nothing. The fiber stays inactive until every name here is available.
 */
export const inject = ['fs', 'workingDirectory']

export function apply(ctx, config = {}) {
  bootMark('dsh-fs-observe-bridge', 'APPLY-ENTER')
  if (config.enabled === false) return
  const options = {
    wholeFileOnly: config.wholeFileOnly === true,
    // Self-defaulting: a mount without config must not bridge binaries.
    excludeSuffixes: Array.isArray(config.excludeSuffixes) ? config.excludeSuffixes : DEFAULT_EXCLUDE_SUFFIXES,
  }

  // Services are resolved per call, not at apply time: `ctx.get` then is immune
  // to bundle load order, and needs no nested plugin (which `ctx.inject` creates).
  // With `inject` declared, cordis exposes each service as a property AND via
  // `ctx.get`; read the property first and keep `get` as a fallback.
  const service = (name) => ctx[name] ?? (typeof ctx.get === 'function' ? ctx.get(name) : undefined)

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next()
    try {
      if (result === undefined || result === null || result.isError === true) return downstream
      if (exec === undefined || exec.name !== 'bash' || exec.agent === undefined) return downstream
      const fs = service('fs')
      if (fs === undefined) return downstream
      const parsed = parseReads(exec.arguments?.command, options)
      if (parsed.files.length === 0) return downstream

      let base = parsed.cwd
      if (base === undefined) {
        const workingDirectory = service('workingDirectory')
        if (workingDirectory !== undefined && typeof workingDirectory.ensure === 'function') {
          base = await workingDirectory.ensure(exec.agent, exec.signal)
        }
      }
      if (typeof base !== 'string' || base.length === 0) return downstream

      let bridged = 0
      for (const file of parsed.files) {
        const lower = file.toLowerCase()
        if (options.excludeSuffixes.some((suffix) => lower.endsWith(String(suffix).toLowerCase()))) continue
        const target = await fs.resolve(file, { cwd: base, signal: exec.signal })
        const info = await fs.stat(target, exec.signal)
        if (info === undefined || info.type !== 'file') continue
        ctx.emit('fs/observed', target, { kind: 'present', version: info.version }, exec)
        bridged += 1
      }
      if (bridged > 0) bootMark('dsh-fs-observe-bridge', 'BRIDGED', `${bridged} file(s)`)
    } catch (error) {
      // Fail open: a bridging attempt must never turn a good bash result into an error.
      bootMark('dsh-fs-observe-bridge', 'BRIDGE-ERROR', String(error).slice(0, 200))
    }
    return downstream
  })
  bootMark('dsh-fs-observe-bridge', 'LISTENER-INSTALLED')
}

// Reached only when the bundle module is imported by the loader.
bootMark('dsh-fs-observe-bridge', 'MODULE-LOADED')

