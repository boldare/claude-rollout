import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { agentEnv } from '../lib/identity.mjs'
import { loadManifest } from '../lib/manifest.mjs'
import { processStartTime } from '../lib/sandbox.mjs'
import { children, failureReason, failureSignals, runAgent, streamError } from '../lib/spawn.mjs'
import { jsonLines, makeRollout, readEnvFile, sampleTranscript, waitFor, withProcessEnv } from './fixtures.mjs'

// What claude prints for `--resume` of a session that never reached disk.
const RESUME_MISSING = {
  stdout: { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, total_cost_usd: 0 },
  stderr: 'No conversation found with session ID: 00000000-0000-4000-8000-000000000000\n',
}

test('failureSignals: a missing session is read from stderr, not from the subtype', () => {
  assert.deepEqual(failureSignals(RESUME_MISSING.stdout, RESUME_MISSING.stderr), {
    transient: false,
    account: false,
    sessionMissing: true,
  })

  assert.equal(failureSignals(RESUME_MISSING.stdout, '').sessionMissing, false)
})

test('failureSignals: transient and account problems', () => {
  assert.equal(failureSignals({ api_error_status: 529 }, '').transient, true)
  assert.equal(failureSignals({ api_error_status: 429 }, '').transient, true)
  assert.equal(failureSignals({ api_error_status: 400 }, '').transient, false)
  assert.equal(failureSignals(null, 'Error: socket hang up').transient, true)
  assert.equal(failureSignals(null, 'Your credit balance is too low').account, true)
  assert.deepEqual(failureSignals(null, ''), { transient: false, account: false, sessionMissing: false })
})

test('failureSignals: the agent answer never counts, only stderr', () => {
  const result = { subtype: 'success', is_error: true, result: 'No conversation found; rate limit; billing' }

  assert.deepEqual(failureSignals(result, ''), { transient: false, account: false, sessionMissing: false })
})

test('runAgent: a missing claude binary fails the run instead of throwing, and records no process', async () => {
  const manifest = loadManifest(makeRollout())
  const pr = manifest.all[0]
  const recorded = []

  manifest.claudeBin = join(manifest.dir, 'no-such-claude')

  const result = await runAgent(manifest, pr, {
    role: 'implement',
    prompt: 'unused',
    effort: 'high',
    sessionId: '00000000-0000-4000-8000-000000000000',
    resume: false,
    cwd: manifest.repo.path,
    logName: 'A1-01-implement',
    onProcess: (value) => recorded.push(value),
  })

  assert.equal(result.ok, false)
  assert.match(result.error, /ENOENT/)
  assert.deepEqual(recorded, [])
})

test('runAgent: a run whose process never started says so, however long its start took', async () => {
  const manifest = loadManifest(makeRollout())
  const start = Date.parse('2026-01-01T00:00:00Z')
  let readings = 0

  manifest.claudeBin = join(manifest.dir, 'no-such-claude')

  // The start, then 90 seconds later on every reading after it.
  const clock = () => (readings++ === 0 ? start : start + 90_000)
  const result = await run(manifest, 'A1-01-not-started', { clock })

  assert.equal(result.ok, false)
  assert.match(result.error, /ENOENT/)
  assert.equal(result.seconds, 90)
  assert.equal(result.notStarted, true)
})

const TRANSIENT_KINDS = ['rate_limit', 'overloaded', 'server_error']
const ACCOUNT_KINDS = ['billing_error', 'account_on_hold', 'authentication_failed']

function apiErrorLine(kind, extra = {}) {
  return {
    type: 'assistant',
    message: {
      id: 'msg-err',
      model: '<synthetic>',
      role: 'assistant',
      content: [{ type: 'text', text: 'API Error: Credit balance is too low' }],
    },
    parent_tool_use_id: null,
    error: kind,
    is_api_error_message: true,
    api_error_status: 400,
    uuid: 'u-1',
    session_id: 'session-1',
    ...extra,
  }
}

function rateLimitEvent(status) {
  return {
    type: 'rate_limit_event',
    rate_limit_info: { status, rateLimitType: 'five_hour', resetsAt: 1790000000 },
    uuid: 'u-2',
    session_id: 'session-1',
  }
}

const BUDGET_RESULT = {
  type: 'result',
  subtype: 'error_max_budget_usd',
  is_error: true,
  total_cost_usd: 20.4,
  errors: ['Reached maximum budget ($20)'],
  session_id: 'session-1',
}

test('streamError: the kind of a main-agent API error line', () => {
  for (const kind of [...TRANSIENT_KINDS, ...ACCOUNT_KINDS]) {
    assert.equal(streamError(apiErrorLine(kind)), kind)
  }
})

test('streamError: a subagent API error never counts', () => {
  assert.equal(streamError(apiErrorLine('billing_error', { parent_tool_use_id: 'tool-1' })), null)
})

test('streamError: only a rejected rate limit event counts', () => {
  assert.equal(streamError(rateLimitEvent('rejected')), 'rate_limit')
  assert.equal(streamError(rateLimitEvent('allowed')), null)
  assert.equal(streamError(rateLimitEvent('allowed_warning')), null)
})

test('streamError: anything else is null', () => {
  assert.equal(streamError(null), null)
  assert.equal(streamError('API Error: rate limit'), null)

  for (const line of sampleTranscript()) {
    assert.equal(streamError(line), null)
  }
})

test('failureSignals: claude error kinds from the stream', () => {
  for (const kind of TRANSIENT_KINDS) {
    assert.deepEqual(failureSignals(null, '', [kind]), { transient: true, account: false, sessionMissing: false })
  }

  for (const kind of ACCOUNT_KINDS) {
    assert.deepEqual(failureSignals(null, '', [kind]), { transient: false, account: true, sessionMissing: false })
  }

  assert.deepEqual(failureSignals(null, '', ['invalid_request']), { transient: false, account: false, sessionMissing: false })
  assert.deepEqual(failureSignals(null, '', ['unknown']), { transient: false, account: false, sessionMissing: false })
})

test('failureSignals: the run budget cap is neither an outage nor an account limit', () => {
  const result = { type: 'result', subtype: 'error_max_budget_usd', is_error: true, errors: ['Reached maximum budget ($20)'] }

  assert.deepEqual(failureSignals(result, 'Error: budget exceeded', ['rate_limit']), {
    transient: false,
    account: false,
    sessionMissing: false,
  })
})

test('failureReason: the budget cap and claude errors', () => {
  assert.equal(
    failureReason({ result: BUDGET_RESULT, stderr: '', code: 1, signal: null, budgetUsd: 20 }),
    'hit its budget cap ($20): Reached maximum budget ($20)',
  )

  assert.equal(
    failureReason({ result: { subtype: 'error_max_turns', errors: ['Reached maximum number of turns (40)'] }, stderr: '', code: 1 }),
    'error_max_turns: Reached maximum number of turns (40)',
  )
})

test('failureReason: signals, stderr and exit codes', () => {
  assert.equal(failureReason({ result: null, stderr: '', code: null, signal: 'SIGKILL' }), 'killed by SIGKILL')
  assert.equal(failureReason({ result: null, stderr: 'boom\n', code: null, signal: 'SIGKILL' }), 'killed by SIGKILL: boom')
  assert.equal(failureReason({ result: null, stderr: 'boom\n', code: 1, signal: null }), 'boom')
  assert.equal(failureReason({ result: null, stderr: '', code: 3, signal: null }), 'exited with code 3')
  assert.equal(failureReason({ result: { subtype: 'success', is_error: true, result: '' }, stderr: '', code: 0 }), 'exited with code 0')
})

// A fake claude inside the temp rollout. Stream lines go through a file, so the script needs no JSON quoting.
function fakeClaude(manifest, script, lines = null) {
  const bin = join(manifest.dir, 'fake-claude')
  let body = script

  if (lines) {
    const stream = join(manifest.dir, 'fake-stream.jsonl')
    writeFileSync(stream, jsonLines(lines) + '\n')
    body = `cat '${stream}'\n${script}`
  }

  writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  manifest.claudeBin = bin
}

// The guard hook in the --settings a fake claude was started with.
function guardHook(args) {
  const settings = JSON.parse(args[args.indexOf('--settings') + 1])

  return settings.hooks.PreToolUse.flatMap((entry) => entry.hooks)[0]
}

function run(manifest, logName, seams, signal = null) {
  return runAgent(
    manifest,
    manifest.all[0],
    {
      role: 'implement',
      prompt: 'unused',
      effort: 'high',
      sessionId: '00000000-0000-4000-8000-000000000000',
      resume: false,
      cwd: manifest.repo.path,
      logName,
      signal,
    },
    seams,
  )
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE

// Records the ticker instead of arming it. tick() moves a fake clock and
// fires the ticker, so the test decides how much time passes between checks.
function manualTimers() {
  const intervals = []
  let time = Date.parse('2026-01-01T00:00:00Z')
  const timers = {
    setInterval: (callback, ms) => {
      intervals.push({ callback, ms })

      return intervals.length
    },
    clearInterval: () => {},
  }

  function tick(ms = MINUTE) {
    time += ms
    intervals[0].callback()
  }

  function ticks(count) {
    for (let i = 0; i < count; i += 1) {
      tick()
    }
  }

  return { seams: { timers, clock: () => time }, intervals, tick, ticks }
}

// A fake claude that prints nothing and lives until it is killed.
function silentRun(context, manifest, logName, seams) {
  fakeClaude(manifest, 'exec sleep 30')

  const running = run(manifest, logName, seams)
  const [child] = children

  context.after(() => child.kill('SIGKILL'))

  return { running, child }
}

// Resolves on close too, so a broken fake fails the test instead of hanging it.
function stderrSeen(child, text) {
  return new Promise((resolve) => {
    let seen = ''

    child.stderr.on('data', (chunk) => {
      seen += chunk

      if (seen.includes(text)) {
        resolve()
      }
    })

    child.on('close', resolve)
  })
}

test('runAgent: aborting its signal stops the run as a stop of the driver does', async (context) => {
  const manifest = loadManifest(makeRollout())
  const controller = new AbortController()
  const before = children.size

  fakeClaude(manifest, 'exec sleep 30')

  const running = run(manifest, 'A1-01-abort', undefined, controller.signal)
  const [child] = [...children].slice(before)

  context.after(() => child.kill('SIGKILL'))

  assert.equal(children.size, before + 1)

  controller.abort()

  const result = await running

  assert.equal(result.ok, false)
  assert.equal(result.stopped, true)
  assert.equal(child.stopReason, 'driver-stop')
  assert.equal(children.size, before)
})

test('runAgent: on the host the agent leads a group of its own, and onProcess gets its pid and start time once', async (context) => {
  const manifest = loadManifest(makeRollout())
  const before = children.size
  const recorded = []

  fakeClaude(manifest, 'exec sleep 30')

  const running = runAgent(manifest, manifest.all[0], {
    role: 'implement',
    prompt: 'unused',
    effort: 'high',
    sessionId: '00000000-0000-4000-8000-000000000000',
    resume: false,
    cwd: manifest.repo.path,
    logName: 'A1-01-process',
    onProcess: (value) => recorded.push(value),
  })

  const [child] = [...children].slice(before)

  context.after(() => child.kill('SIGKILL'))

  await waitFor(() => recorded.length > 0, 'the process to be recorded')

  assert.doesNotThrow(() => process.kill(-child.pid, 0))
  assert.deepEqual(recorded, [{ pid: child.pid, startTime: await processStartTime(child.pid) }])

  child.kill('SIGTERM')

  const result = await running

  assert.equal(result.error, 'killed by SIGTERM')
  assert.equal(recorded.length, 1)
})

test('runAgent: a signal aborted before the run starts no process', async () => {
  const manifest = loadManifest(makeRollout())
  const controller = new AbortController()
  const before = children.size

  fakeClaude(manifest, 'exec sleep 30')
  controller.abort()

  const running = run(manifest, 'A1-01-aborted', undefined, controller.signal)

  assert.equal(children.size, before)

  const result = await running

  assert.deepEqual([result.ok, result.stopped, result.costUsd, result.error], [false, true, 0, 'stopped by the driver'])
  assert.equal(children.size, before)
})

test('runAgent: a run killed by a signal names the signal', async () => {
  const manifest = loadManifest(makeRollout())

  fakeClaude(manifest, 'kill -9 $$')

  const result = await run(manifest, 'A1-01-sigkill')

  assert.equal(result.ok, false)
  assert.equal(result.error, 'killed by SIGKILL')
  assert.equal(result.transient, false)
})

test('runAgent: a run that started and was killed by a signal did start', async () => {
  const manifest = loadManifest(makeRollout())

  fakeClaude(manifest, 'kill -9 $$')

  const result = await run(manifest, 'A1-01-started')

  assert.deepEqual([result.ok, result.notStarted], [false, false])
})

test('runAgent: stderr from before a timeout still classifies the run', async (context) => {
  const manifest = loadManifest(makeRollout())
  const { seams, intervals, tick } = manualTimers()

  manifest.policy.timeouts.implement = 1
  // exec, so SIGTERM reaches sleep and the pipes close with it.
  fakeClaude(manifest, "echo 'API Error: 429 rate limit exceeded' >&2\nexec sleep 30")

  const running = run(manifest, 'A1-01-timeout', seams)

  assert.equal(children.size, 1)

  const [child] = children

  context.after(() => child.kill('SIGKILL'))

  await stderrSeen(child, 'rate limit exceeded')

  assert.deepEqual(
    intervals.map((interval) => interval.ms),
    [MINUTE],
  )

  tick()

  const result = await running

  assert.equal(result.ok, false)
  assert.equal(result.error, 'timeout after 1 min')
  assert.equal(result.transient, true)
})

test('runAgent: a 2-hour sleep counts toward the wall clock and not toward the timeout', async (context) => {
  const manifest = loadManifest(makeRollout())
  const { seams, intervals, tick, ticks } = manualTimers()

  manifest.policy.timeouts.implement = 60
  manifest.policy.stallMinutes = 600

  const { running, child } = silentRun(context, manifest, 'A1-01-sleep', seams)

  ticks(30)
  tick(2 * HOUR)
  ticks(20)

  assert.equal(child.killed, false)

  child.kill('SIGTERM')

  const result = await running

  assert.deepEqual(
    intervals.map((interval) => interval.ms),
    [MINUTE],
  )

  assert.equal(result.seconds, 10200)
  assert.equal(result.awakeSeconds, 3060)
  assert.equal(result.error, 'killed by SIGTERM')
})

test('runAgent: the timeout kills a run on its last awake minute', async (context) => {
  const manifest = loadManifest(makeRollout())
  const { seams, intervals, tick, ticks } = manualTimers()

  manifest.policy.timeouts.implement = 60
  manifest.policy.stallMinutes = 600

  const { running, child } = silentRun(context, manifest, 'A1-01-deadline', seams)

  ticks(59)

  assert.equal(child.killed, false)

  tick()

  assert.equal(child.killed, true)

  const result = await running

  assert.deepEqual(
    intervals.map((interval) => interval.ms),
    [MINUTE],
  )

  assert.equal(result.ok, false)
  assert.equal(result.error, 'timeout after 60 min')
  assert.equal(result.transient, false)
})

test('runAgent: the stall watchdog counts quiet awake minutes and skips a sleep', async (context) => {
  const manifest = loadManifest(makeRollout())
  const { seams, intervals, tick, ticks } = manualTimers()
  const { running, child } = silentRun(context, manifest, 'A1-01-stall', seams)

  ticks(5)
  tick(2 * HOUR)
  ticks(5)

  assert.equal(child.killed, false)

  ticks(9)

  assert.equal(child.killed, false)

  tick()

  assert.equal(child.killed, true)

  const result = await running

  assert.deepEqual(
    intervals.map((interval) => interval.ms),
    [MINUTE],
  )

  assert.equal(result.ok, false)
  assert.equal(result.error, 'no output for 20 min')
})

test('runAgent: a billing error in the stream is an account problem', async () => {
  const manifest = loadManifest(makeRollout())
  const failure = { type: 'result', subtype: 'success', is_error: true, total_cost_usd: 0, result: 'API Error: Credit balance is too low' }

  fakeClaude(manifest, 'exit 1', [apiErrorLine('billing_error'), failure])

  const result = await run(manifest, 'A1-01-billing')

  assert.equal(result.ok, false)
  assert.equal(result.account, true)
  assert.equal(result.transient, false)
})

test('runAgent: a run that hits its budget cap fails as a normal attempt', async () => {
  const manifest = loadManifest(makeRollout())

  fakeClaude(manifest, 'exit 1', [BUDGET_RESULT])

  const result = await run(manifest, 'A1-01-budget')

  assert.equal(result.ok, false)
  assert.equal(result.error, 'hit its budget cap ($20): Reached maximum budget ($20)')
  assert.equal(result.costUsd, 20.4)
  assert.equal(result.transient, false)
  assert.equal(result.account, false)
})

const UNICODE_RESULT = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: 0.5,
  session_id: 'session-1',
  structured_output: { status: 'READY', summary: 'Łódź, żółw' },
}

// A fake claude that writes `parts` of its stdout with a pause between them,
// so each part reaches the driver as its own read.
function fakeStream(manifest, parts) {
  const files = parts.map((part, index) => {
    const file = join(manifest.dir, `stream-${index + 1}.bin`)
    writeFileSync(file, part)

    return file
  })

  fakeClaude(manifest, files.map((file) => `cat '${file}'`).join('\nsleep 0.2\n'))
}

test('runAgent: a character split between two reads reaches the report whole, and the log holds every byte when the run resolves', async () => {
  const manifest = loadManifest(makeRollout())
  const bytes = Buffer.from(`${JSON.stringify(UNICODE_RESULT)}\n`)
  const cut = bytes.indexOf(Buffer.from('ł')) + 1

  fakeStream(manifest, [bytes.subarray(0, cut), bytes.subarray(cut)])

  const result = await run(manifest, 'A1-01-split')
  const log = readFileSync(join(manifest.dir, 'logs', 'A1-01-split.jsonl'))

  assert.equal(result.ok, true)
  assert.deepEqual(result.output, UNICODE_RESULT.structured_output)
  assert.equal(result.logError, null)
  assert.deepEqual(log, bytes)
})

test('runAgent: a result line that ends the stream without a newline keeps the run and its cost', async () => {
  const manifest = loadManifest(makeRollout())

  fakeStream(manifest, [JSON.stringify(UNICODE_RESULT)])

  const result = await run(manifest, 'A1-01-no-newline')

  assert.equal(result.ok, true)
  assert.equal(result.costUsd, 0.5)
})

test('runAgent: a log that cannot be written ends neither the run nor the process, and the result carries its error', async (context) => {
  const manifest = loadManifest(makeRollout())
  const exceptions = []
  const record = (error) => exceptions.push(error)

  process.on('uncaughtException', record)
  context.after(() => process.off('uncaughtException', record))
  // A directory fails the write for root too, unlike a file without write permission.
  mkdirSync(join(manifest.dir, 'logs', 'A1-01-unwritable.jsonl'))
  fakeStream(manifest, [`${JSON.stringify(UNICODE_RESULT)}\n`])

  const result = await run(manifest, 'A1-01-unwritable')

  assert.equal(result.ok, true)
  assert.deepEqual(result.output, UNICODE_RESULT.structured_output)
  assert.match(result.logError, /EISDIR/)
  assert.deepEqual(exceptions, [])
})

test('runAgent: the delegate runs read-only, with no branch on its guard and its own schema', async () => {
  const manifest = loadManifest(makeRollout())
  const argsFile = join(manifest.dir, 'args.bin')

  fakeClaude(manifest, `printf '%s\\0' "$@" > '${argsFile}'\nexit 1`)

  const result = await runAgent(manifest, manifest.all[0], {
    role: 'delegate',
    prompt: 'unused',
    effort: 'high',
    sessionId: '00000000-0000-4000-8000-000000000000',
    resume: false,
    cwd: manifest.repo.path,
    logName: 'A1-01-delegate',
  })

  const args = readFileSync(argsFile, 'utf8').split('\0').slice(0, -1)
  const disallowed = args.indexOf('--disallowedTools')
  const schema = JSON.parse(readFileSync(new URL('../schemas/delegate.json', import.meta.url), 'utf8'))

  assert.equal(result.ok, false)
  assert.deepEqual(args.slice(disallowed, disallowed + 10), [
    '--disallowedTools',
    'Edit',
    'Write',
    'NotebookEdit',
    'ScheduleWakeup',
    'CronCreate',
    'CronDelete',
    'CronList',
    'RemoteTrigger',
    'Monitor',
  ])

  assert.match(guardHook(args).command, / verifier --dir=.* --branch='' \|\| exit 2$/)
  assert.deepEqual(JSON.parse(args[args.indexOf('--json-schema') + 1]), schema)
})

test('runAgent: an implementer may edit files but gets no tool that waits for a later turn', async () => {
  const manifest = loadManifest(makeRollout())
  const argsFile = join(manifest.dir, 'args.bin')

  fakeClaude(manifest, `printf '%s\\0' "$@" > '${argsFile}'\nexit 1`)

  await runAgent(manifest, manifest.all[0], {
    role: 'implement',
    prompt: 'unused',
    effort: 'high',
    sessionId: '00000000-0000-4000-8000-000000000000',
    resume: false,
    cwd: manifest.repo.path,
    logName: 'A1-01-implement',
  })

  const args = readFileSync(argsFile, 'utf8').split('\0').slice(0, -1)
  const disallowed = args.indexOf('--disallowedTools')

  assert.deepEqual(args.slice(disallowed, disallowed + 8), [
    '--disallowedTools',
    'ScheduleWakeup',
    'CronCreate',
    'CronDelete',
    'CronList',
    'RemoteTrigger',
    'Monitor',
    '--session-id',
  ])
})

test('runAgent: a verifier starts without MCP servers, skills or file tools, with the 5-minute cache and no auto-memory', async () => {
  const manifest = loadManifest(makeRollout())
  const argsFile = join(manifest.dir, 'args.bin')
  const envFile = join(manifest.dir, 'env.txt')

  manifest.mcpConfig = join(manifest.dir, 'mcp.json')
  fakeClaude(
    manifest,
    `printf '%s\\0' "$@" > '${argsFile}'\nprintf '%s|%s' "\${CLAUDE_CODE_DISABLE_AUTO_MEMORY-unset}" "\${CLAUDE_CODE_PROMPT_CACHE_TTL-unset}" > '${envFile}'\nexit 1`,
  )

  await runAgent(manifest, manifest.all[0], {
    role: 'verify',
    prompt: 'unused',
    effort: 'high',
    sessionId: '00000000-0000-4000-8000-000000000000',
    resume: false,
    cwd: manifest.repo.path,
    logName: 'A1-01-verify',
  })

  const args = readFileSync(argsFile, 'utf8').split('\0').slice(0, -1)
  const tools = args.indexOf('--tools')

  assert.ok(args.includes('--strict-mcp-config'))
  assert.ok(args.includes('--disable-slash-commands'))
  assert.ok(!args.includes('--mcp-config'))
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'project')
  assert.deepEqual(args.slice(tools, tools + 7), ['--tools', 'Bash', 'Read', 'WebFetch', 'WebSearch', 'TaskStop', '--max-budget-usd'])
  assert.equal(readFileSync(envFile, 'utf8'), '1|5m')
})

test('runAgent: an implementer keeps the default cache lifetime and gets the manifest mcpConfig', async () => {
  const manifest = loadManifest(makeRollout())
  const argsFile = join(manifest.dir, 'args.bin')
  const envFile = join(manifest.dir, 'env.txt')

  manifest.mcpConfig = join(manifest.dir, 'mcp.json')
  fakeClaude(
    manifest,
    `printf '%s\\0' "$@" > '${argsFile}'\nprintf '%s|%s' "\${CLAUDE_CODE_DISABLE_AUTO_MEMORY-unset}" "\${CLAUDE_CODE_PROMPT_CACHE_TTL-unset}" > '${envFile}'\nexit 1`,
  )

  // A lifetime the maintainer exports reaches the implementer as it is, so the shell's own is set aside here.
  const exported = process.env.CLAUDE_CODE_PROMPT_CACHE_TTL
  delete process.env.CLAUDE_CODE_PROMPT_CACHE_TTL

  try {
    await runAgent(manifest, manifest.all[0], {
      role: 'implement',
      prompt: 'unused',
      effort: 'high',
      sessionId: '00000000-0000-4000-8000-000000000000',
      resume: false,
      cwd: manifest.repo.path,
      logName: 'A1-01-implement',
    })
  } finally {
    if (exported !== undefined) {
      process.env.CLAUDE_CODE_PROMPT_CACHE_TTL = exported
    }
  }

  const args = readFileSync(argsFile, 'utf8').split('\0').slice(0, -1)
  const mcp = args.indexOf('--mcp-config')

  assert.deepEqual(args.slice(mcp - 1, mcp + 2), ['--strict-mcp-config', '--mcp-config', manifest.mcpConfig])
  assert.deepEqual(args.slice(args.indexOf('--tools') + 1, args.indexOf('--max-budget-usd')), [
    'Bash',
    'Read',
    'Edit',
    'Write',
    'WebFetch',
    'WebSearch',
    'TaskStop',
  ])

  assert.equal(readFileSync(envFile, 'utf8'), '1|unset')
})

test('runAgent: the model option is the --model, and the result names the model the init line reports', async () => {
  const manifest = loadManifest(makeRollout())
  const argsFile = join(manifest.dir, 'args.bin')
  const init = { type: 'system', subtype: 'init', session_id: 'session-1', model: 'claude-sonnet-5-5' }
  const result = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    total_cost_usd: 0.5,
    session_id: 'session-1',
    structured_output: { status: 'READY' },
  }

  const options = {
    role: 'implement',
    prompt: 'unused',
    effort: 'high',
    sessionId: '00000000-0000-4000-8000-000000000000',
    resume: false,
    cwd: manifest.repo.path,
    logName: 'A1-01-implement',
  }

  fakeClaude(manifest, `printf '%s\\0' "$@" > '${argsFile}'`, [init, result])

  const ran = await runAgent(manifest, manifest.all[0], { ...options, model: 'sonnet' })
  const args = readFileSync(argsFile, 'utf8').split('\0').slice(0, -1)

  assert.equal(args[args.indexOf('--model') + 1], 'sonnet')
  assert.equal(ran.ok, true)
  assert.equal(ran.model, 'claude-sonnet-5-5')

  fakeClaude(manifest, `printf '%s\\0' "$@" > '${argsFile}'\nexit 1`)

  const failed = await runAgent(manifest, manifest.all[0], options)

  assert.equal(readFileSync(argsFile, 'utf8').split('\0')[2], 'opus')
  assert.equal(failed.model, 'opus')
})

// What a maintainer's shell may export. With GH_HOST set, gh reads the keyring login.
const SHELL_GITHUB_ENV = {
  GH_HOST: 'ghe.example.com',
  GH_ENTERPRISE_TOKEN: 'synthetic-enterprise-token',
  GITHUB_ENTERPRISE_TOKEN: 'synthetic-enterprise-token',
}

function withAgentToken(manifest) {
  manifest.repo.agentToken = join(manifest.dir, 'agent-token')
  writeFileSync(manifest.repo.agentToken, 'synthetic-agent-token\n')
}

// What a driver may inherit from the maintainer's shell, or from an agent it runs inside.
const PARENT_ROLLOUT_ENV = {
  ROLLOUT_DIR: '/home/u/.rollouts/other',
  ROLLOUT_HOME: '/home/u/skill',
  ROLLOUT_NAME: 'other',
  ROLLOUT_REPO: 'other/x',
  ROLLOUT_ID: 'Z9',
  ROLLOUT_BRANCH: 'main',
}

test('runAgent: agents get GH_REPO and ROLLOUT_ROLE, never GH_HOST or another ROLLOUT_* variable, and the guard gets the branch', async () => {
  const manifest = loadManifest(makeRollout())
  const envFile = join(manifest.dir, 'agent-env.txt')
  const argsFile = join(manifest.dir, 'args.bin')
  const npmTokens = { NPM_TOKEN: 'synthetic-npm-token', NODE_AUTH_TOKEN: 'synthetic-node-auth-token' }

  withAgentToken(manifest)
  fakeClaude(manifest, `env > '${envFile}'\nprintf '%s\\0' "$@" > '${argsFile}'\nexit 1`)

  const parent = { ...SHELL_GITHUB_ENV, ...npmTokens, ...PARENT_ROLLOUT_ENV }
  const result = await withProcessEnv(parent, () => run(manifest, 'A1-01-env'))
  const env = readEnvFile(envFile)
  const args = readFileSync(argsFile, 'utf8').split('\0').slice(0, -1)

  assert.equal(result.ok, false)
  assert.equal(env.GH_REPO, 'github.com/example/widgets')
  assert.equal(env.GH_TOKEN, 'synthetic-agent-token')
  assert.equal(env.GH_CONFIG_DIR, join(manifest.dir, '.gh-agents'))
  assert.equal(env.NPM_TOKEN, '')
  assert.equal(env.NODE_AUTH_TOKEN, '')
  assert.equal(env.NPM_CONFIG_USERCONFIG, join(manifest.dir, '.npmrc-agents'))
  assert.equal(env.ROLLOUT_ROLE, 'implement')
  assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1')

  for (const name of [...Object.keys(SHELL_GITHUB_ENV), ...Object.keys(PARENT_ROLLOUT_ENV)]) {
    assert.equal(name in env, false, name)
  }

  assert.ok(
    guardHook(args).command.endsWith(
      ` worker --dir='${manifest.dir}' --home='${manifest.home}' --name='demo' --repo='example/widgets' --branch='feat/a1' || exit 2`,
    ),
  )
})

test('agentEnv: extra never brings back GH_HOST or moves GH_REPO', () => {
  const manifest = loadManifest(makeRollout())

  withAgentToken(manifest)

  const env = agentEnv(manifest, {
    ...SHELL_GITHUB_ENV,
    GH_REPO: 'other/x',
    GH_TOKEN: 'another-token',
    GH_CONFIG_DIR: '/tmp/gh',
    ROLLOUT_ROLE: 'implement',
  })

  assert.equal(env.GH_REPO, 'github.com/example/widgets')
  assert.equal(env.GH_TOKEN, 'synthetic-agent-token')
  assert.equal(env.GH_CONFIG_DIR, join(manifest.dir, '.gh-agents'))
  assert.equal(env.ROLLOUT_ROLE, 'implement')

  for (const name of Object.keys(SHELL_GITHUB_ENV)) {
    assert.equal(name in env, false, name)
  }

  manifest.repo.agentToken = null

  const unpinned = agentEnv(manifest, { GH_HOST: 'github.com' })

  assert.equal(unpinned.GH_REPO, 'github.com/example/widgets')
  assert.equal('GH_HOST' in unpinned, false)
})
