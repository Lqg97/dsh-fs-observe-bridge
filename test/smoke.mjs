/**
 * Smoke test for dsh-fs-observe-bridge.
 *
 * Exercises the parser and the post-execute listener against a fake context, so
 * the `fs/observed` emission is verified without booting a profile.
 *
 * Usage: node test/smoke.mjs
 */

import { apply, parseReads } from '../index.js'

let failures = 0
const check = (label, condition) => {
  if (condition) console.log(`  ok   ${label}`)
  else {
    console.log(`  FAIL ${label}`)
    failures += 1
  }
}

/** Fake ctx whose fs service answers for a fixed set of files. */
function fakeCtx(files, options = {}) {
  const emitted = []
  const listeners = []
  const ctx = {
    get: (name) => {
      if (name === 'fs') {
        return {
          resolve: async (path, opts) => ({ targetKey: `${opts?.cwd ?? ''}/${path}`, displayPath: path }),
          stat: async (target) => {
            const hit = files[target.displayPath]
            if (hit === undefined) return undefined
            return { type: hit.type ?? 'file', version: hit.version ?? 'v1' }
          },
        }
      }
      if (name === 'workingDirectory') {
        return { ensure: async () => options.workdir ?? '/ws' }
      }
      return undefined
    },
    inject: (_deps, callback) => callback(ctx),
    on: (event, handler) => listeners.push({ event, handler }),
    emit: (event, ...args) => emitted.push({ event, args }),
  }
  return { ctx, emitted, listeners }
}

const accept = () => Promise.resolve({ kind: 'accept' })
const agent = { id: 'a1', session: { id: 's1' } }
const bashExec = (command) => ({ name: 'bash', agent, signal: undefined, arguments: { command } })

console.log('dsh-fs-observe-bridge smoke test')

// --- parser ---------------------------------------------------------------
check('sed window is bridged', parseReads('sed -n 88,92p f.md').files[0] === 'f.md')
check('cat is bridged', parseReads('cat f.go').files[0] === 'f.go')
check('cd prefix is honoured', parseReads('cd /repo && cat a.go').cwd === '/repo')
check('sed -i is never a read', parseReads('sed -i s/a/b/ f.go').files.length === 0)
check('redirect to file is skipped', parseReads('cat a > out.log').files.length === 0)
check('compound && is skipped', parseReads('cat a && cat b').files.length === 0)
check('command substitution is skipped', parseReads('cat $(echo x)').files.length === 0)
check('tail -f is skipped', parseReads('tail -f x.log').files.length === 0)
check('wholeFileOnly rejects sed', parseReads('sed -n 1,5p f.md', { wholeFileOnly: true }).files.length === 0)
check('wholeFileOnly keeps cat', parseReads('cat f.md', { wholeFileOnly: true }).files.length === 1)

// --- emission -------------------------------------------------------------
{
  const { ctx, emitted, listeners } = fakeCtx({ 'f.md': { version: 'v7' } })
  apply(ctx, {})
  const handler = listeners[0].handler
  await handler(bashExec('sed -n 88,92p f.md'), { isError: false, content: [] }, accept)
  check('emits one fs/observed', emitted.length === 1)
  check('event name is fs/observed', emitted[0]?.event === 'fs/observed')
  check('records present with the stat version', emitted[0]?.args[1]?.kind === 'present' && emitted[0]?.args[1]?.version === 'v7')
  check('passes exec as actor', emitted[0]?.args[2] !== undefined && emitted[0].args[2].name === 'bash')
}

// --- no emission for non-reads -------------------------------------------
{
  const { ctx, emitted, listeners } = fakeCtx({ 'f.go': {} })
  apply(ctx, {})
  const handler = listeners[0].handler
  await handler(bashExec('sed -i s/a/b/ f.go'), { isError: false, content: [] }, accept)
  check('no emission for in-place edit', emitted.length === 0)
}
{
  const { ctx, emitted, listeners } = fakeCtx({ 'f.go': {} })
  apply(ctx, {})
  const handler = listeners[0].handler
  await handler(bashExec('cat f.go'), { isError: true, content: [] }, accept)
  check('no emission for a failed bash call', emitted.length === 0)
}
{
  const { ctx, emitted, listeners } = fakeCtx({ 'f.go': {} })
  apply(ctx, {})
  const handler = listeners[0].handler
  await handler({ name: 'read', agent, arguments: { file_path: 'f.go' } }, { isError: false }, accept)
  check('no emission for a non-bash tool', emitted.length === 0)
}

// --- unknown file and excluded suffix ------------------------------------
{
  const { ctx, emitted, listeners } = fakeCtx({})
  apply(ctx, {})
  const handler = listeners[0].handler
  await handler(bashExec('cat missing.go'), { isError: false }, accept)
  check('no emission for an unknown file', emitted.length === 0)
}
{
  const { ctx, emitted, listeners } = fakeCtx({ 'x.png': {} })
  apply(ctx, {})
  const handler = listeners[0].handler
  await handler(bashExec('cat x.png'), { isError: false }, accept)
  check('no emission for an excluded suffix', emitted.length === 0)
}

// --- disabled and fail-open ----------------------------------------------
{
  const { ctx, emitted, listeners } = fakeCtx({ 'f.md': {} })
  apply(ctx, { enabled: false })
  check('disabled registers no listener', listeners.length === 0 && emitted.length === 0)
}
{
  const { ctx, emitted, listeners } = fakeCtx({ 'f.md': {} })
  ctx.get = () => ({
    resolve: async () => {
      throw new Error('resolve boom')
    },
    stat: async () => undefined,
  })
  apply(ctx, {})
  const handler = listeners[0].handler
  let threw = false
  try {
    await handler(bashExec('cat f.md'), { isError: false }, accept)
  } catch {
    threw = true
  }
  check('fs failure does not throw', threw === false && emitted.length === 0)
}

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
