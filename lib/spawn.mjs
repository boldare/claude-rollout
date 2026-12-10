import { createWriteStream, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { agentSettings, contextArgs, contextEnv, disallowedTools } from './settings.mjs'
import { readOnlyEnv } from './identity.mjs'
import { runtimeFor } from './sandbox.mjs'
import { sleptMs } from './machine.mjs'
import { succeeded } from './transcript.mjs'

const TRANSIENT = /rate.?limit|usage.?limit|overloaded|api_error|ECONNRESET|ETIMEDOUT|socket hang up/i
const ACCOUNT = /spend limit|credit balance|billing|budget.*exceeded/i
const MISSING_SESSION = /no conversation found|session .*not found/i
const TRANSIENT_KINDS = new Set(['rate_limit', 'overloaded', 'server_error'])
const ACCOUNT_KINDS = new Set(['billing_error', 'account_on_hold', 'authentication_failed'])

// The error kind of one parsed stream-json line, or null.
export function streamError(message) {
  if (!message || typeof message !== 'object') {
    return null
  }

  // A subagent's API error reaches the main agent as a tool result, and the main agent can recover from it.
  if (
    message.type === 'assistant' &&
    message.is_api_error_message === true &&
    typeof message.error === 'string' &&
    message.parent_tool_use_id == null
  ) {
    return message.error
  }

  if (message.type === 'rate_limit_event' && message.rate_limit_info?.status === 'rejected') {
    return 'rate_limit'
  }

  return null
}

export function failureSignals(result, stderr, streamErrors = []) {
  // The run's own cap is neither an outage nor an account limit, whatever the budget regex says.
  if (result?.subtype === 'error_max_budget_usd') {
    return { transient: false, account: false, sessionMissing: false }
  }

  const status = Number(result?.api_error_status) || 0

  return {
    transient: status === 429 || status >= 500 || TRANSIENT.test(stderr) || streamErrors.some((kind) => TRANSIENT_KINDS.has(kind)),
    account: ACCOUNT.test(stderr) || streamErrors.some((kind) => ACCOUNT_KINDS.has(kind)),
    sessionMissing: MISSING_SESSION.test(stderr),
  }
}

// The error text of a failed run. The first rule that yields text wins.
export function failureReason({ result, stderr, spawnError, code, signal, budgetUsd }) {
  if (typeof result?.result === 'string' && result.result) {
    return result.result
  }

  if (spawnError?.message) {
    return spawnError.message
  }

  let label = null

  if (result?.subtype === 'error_max_budget_usd') {
    label = `hit its budget cap ($${budgetUsd})`
  } else if (result?.subtype !== 'success') {
    label = result?.subtype
  }

  const errors = Array.isArray(result?.errors) ? result.errors.filter((error) => typeof error === 'string') : []
  const parts = [signal ? `killed by ${signal}` : null, label, ...errors, (stderr ?? '').trim()].filter(Boolean)

  if (parts.length > 0) {
    return parts.join(': ')
  }

  return `exited with code ${code}`
}

// Live agent processes and pre-verify commands (lib/runner.mjs), so the
// driver can stop them when it stops: an orphaned agent would race its own
// resumed session after a restart, and an orphaned command would still run
// in the worktree the next run works in.
export const children = new Set()
let stopped = false

function stopChild(child) {
  child.stopReason = 'driver-stop'
  child.kill('SIGTERM')
  setTimeout(() => child.kill('SIGKILL'), 5_000).unref()
}

export function stopAllAgents() {
  stopped = true

  for (const child of children) {
    stopChild(child)
  }
}

// A run never fails because its process could not be recorded.
async function reportProcess(runtime, child, onProcess) {
  try {
    const recorded = await runtime.processOf(child)

    if (recorded && onProcess) {
      await onProcess(recorded)
    }
  } catch {
    // The next start then finds no process for this run.
  }
}

function schema(manifest, name) {
  return JSON.stringify(JSON.parse(readFileSync(join(manifest.home, 'schemas', `${name}.json`), 'utf8')))
}

// Runs one headless agent: `claude -p` with a JSON-schema report, its own
// settings and guard hook, a stall watchdog and a hard timeout, both in awake
// time. Resolves with { ok, output, costUsd, seconds, awakeSeconds, sessionId,
// denials, error, stopped, transient, account, sessionMissing, notStarted,
// model, logError } and never rejects. Aborting `signal` stops this run alone, as a
// stop of the driver does. Once the child exists, `onProcess` gets what its run
// record holds, so a later driver can end it. Tests pass their own timers and clock.
const SCHEMAS = { implement: 'ready', fix: 'ready', verify: 'verdict', brief: 'brief', delegate: 'delegate' }
const TIMERS = { setInterval, clearInterval }
const TICK_MS = 60_000

export function runAgent(
  manifest,
  pr,
  { role, prompt, effort, model = manifest.model, sessionId, resume, cwd, logName, signal: stopSignal = null, onProcess = null },
  { timers = TIMERS, clock = Date.now } = {},
) {
  const budgetUsd = manifest.policy.budgetUsd[effort]

  // The prompt goes in on stdin: briefs and brief sources get large.
  const args = [
    '-p',
    '--model',
    model,
    '--effort',
    effort,
    '--output-format',
    'stream-json',
    '--verbose',
    '--json-schema',
    schema(manifest, SCHEMAS[role]),
    '--permission-mode',
    'auto',
    '--permission-prompts',
    'none',
    '--settings',
    JSON.stringify(agentSettings(manifest, role, { branch: pr.branch })),
    ...contextArgs(manifest, role),
    '--max-budget-usd',
    String(budgetUsd),
  ]

  const timeoutMinutes = manifest.policy.timeouts[role]

  args.push('--disallowedTools', ...disallowedTools(role))
  args.push(...(resume ? ['--resume', sessionId] : ['--session-id', sessionId]))

  const env = { ...readOnlyEnv(manifest, role), ...contextEnv(role) }

  const stallMs = manifest.policy.stallMinutes * 60_000
  const timeoutMs = timeoutMinutes * 60_000

  return new Promise((resolve) => {
    if (stopped || stopSignal?.aborted) {
      resolve({
        ok: false,
        stopped: true,
        output: null,
        costUsd: 0,
        seconds: 0,
        awakeSeconds: 0,
        sessionId,
        denials: [],
        error: stopped ? 'driver stopping' : 'stopped by the driver',
        transient: false,
        account: false,
        model,
        logError: null,
      })

      return
    }

    const log = createWriteStream(join(manifest.dir, 'logs', `${logName}.jsonl`), { flags: 'a' })
    // Listened to from the start: after an error the stream closes on its own, often before the child does.
    const logClosed = new Promise((done) => log.on('close', done))
    let logError = null

    log.on('error', (error) => {
      logError = logError ?? String(error.message ?? error).slice(0, 300)
    })

    const startedAt = clock()
    const runtime = runtimeFor(manifest)
    // In a group of its own on the host, so every kill reaches what the agent started too.
    const child = runtime.start({ command: runtime.claude, args, cwd, env, role, pr, run: logName, stdin: 'pipe', group: true })
    const stop = () => stopChild(child)

    children.add(child)
    reportProcess(runtime, child, onProcess)
    stopSignal?.addEventListener('abort', stop, { once: true })
    child.stdin.on('error', () => {})
    child.stdin.end(prompt)
    const decoder = new StringDecoder('utf8')
    let buffer = ''
    let stderr = ''
    let result = null
    // The model claude resolved the name to, such as claude-sonnet-5-5 for sonnet.
    let ranModel = null
    let spawnError = null
    let killedFor = null
    let stderrAtKill = ''
    const streamErrors = new Set()
    let lastReading = startedAt
    let awakeMs = 0
    let quietMs = 0

    function kill(reason) {
      if (killedFor) {
        return
      }

      killedFor = reason
      // Output written after SIGTERM is about the kill, not about why the run failed.
      stderrAtKill = stderr
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 10_000).unref()
    }

    // The wall clock, not the timers, tells a sleep: Node may or may not
    // pause its timers while the machine sleeps.
    function count() {
      const reading = clock()
      const gap = Math.max(0, reading - lastReading)
      const awake = gap - sleptMs(gap, TICK_MS)

      lastReading = reading
      awakeMs += awake
      quietMs += awake
    }

    const ticker = timers.setInterval(() => {
      count()

      if (quietMs > stallMs) {
        kill(`no output for ${manifest.policy.stallMinutes} min`)
      } else if (awakeMs >= timeoutMs) {
        kill(`timeout after ${timeoutMinutes} min`)
      }
    }, TICK_MS)

    function parseLine(line) {
      try {
        const message = JSON.parse(line)
        const kind = streamError(message)

        if (kind) {
          streamErrors.add(kind)
        }

        if (message.type === 'result') {
          result = message
        } else if (message.type === 'system' && message.subtype === 'init' && typeof message.model === 'string') {
          ranModel = ranModel ?? message.model
        }
      } catch {
        // The line is partial or not JSON. The log keeps it, unless the log failed.
      }
    }

    child.stdout.on('data', (chunk) => {
      count()
      quietMs = 0

      if (!logError) {
        log.write(chunk)
      }

      buffer += decoder.write(chunk)

      let newline = buffer.indexOf('\n')

      while (newline !== -1) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        parseLine(line)
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-8000)
    })

    // Unhandled, a missing binary (ENOENT) would kill the driver. Node still emits close afterwards.
    child.on('error', (error) => {
      spawnError = error
    })

    child.on('close', (code, signal) => {
      children.delete(child)
      stopSignal?.removeEventListener('abort', stop)
      timers.clearInterval(ticker)
      count()
      buffer += decoder.end()

      if (buffer) {
        parseLine(buffer)
      }

      if (!logError) {
        log.end()
      }

      const costUsd = result?.total_cost_usd ?? 0
      const output = result?.structured_output ?? null
      const failed = !succeeded(result)
      const reason = failureReason({ result, stderr, spawnError, code, signal, budgetUsd })
      const error = failed ? (killedFor ?? reason) : null
      const signals = failureSignals(result, killedFor ? stderrAtKill : stderr, [...streamErrors])

      const ended = {
        ok: !failed,
        output,
        costUsd,
        seconds: Math.round((clock() - startedAt) / 1000),
        awakeSeconds: Math.round(awakeMs / 1000),
        sessionId: result?.session_id ?? sessionId,
        denials: result?.permission_denials ?? [],
        error: error ? String(error).slice(0, 2000) : null,
        stopped: child.stopReason === 'driver-stop',
        transient: failed && signals.transient,
        account: failed && signals.account,
        sessionMissing: failed && signals.sessionMissing,
        // A process that never started has no pid. The host runtime closes it
        // with -2, so the exit code cannot tell. The pid is read at close,
        // because a start that fails late can clear it.
        notStarted: failed && spawnError !== null && !child.pid && signal === null,
        model: ranModel ?? model,
      }

      // Once the log has closed, a log with no error holds every byte the agent wrote.
      logClosed.then(() => resolve({ ...ended, logError }))
    })
  })
}
