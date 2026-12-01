import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, watch } from 'node:fs'
import { join, resolve } from 'node:path'
import { errorCount } from './kinds.mjs'
import { readLedger, writtenBriefs } from './ledger.mjs'
import { migrated } from './migrations.ts'
import { loadManifest } from './manifest.mjs'
import { planSources, prPlan, prPlans, prSourceTitles } from './plan.mjs'
import { estimateCost } from './prices.mjs'
import { expandHome } from './sh.mjs'
import { isRunName, parseTranscript, transcriptParser } from './transcript.mjs'
import { costs, liveness, parseEvents, prDetail, readEvents, rolloutView, rowDriver, runsOf } from './view.mjs'

// The read side of a root that holds many rollout directories, for the UI
// server. Like lib/view.mjs it only reads files.
const ROLLOUT_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/
const WATCHED_FILES = ['manifest.yaml', 'ledger.json', 'events.jsonl', 'heartbeat', 'driver.lock']
const TEXT_LIMIT = 10_000
const SUMMARY_LIMIT = 200
const SUMMARY_FIELDS = ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt']
const ESTIMATED_STATUSES = ['interrupted', 'failed']
// Keyed by log path. A snapshot then costs one stat per qualifying run, and
// a log that changed is parsed again.
const estimates = new Map()
// Keyed by events path, the same way: the list refreshes every few seconds and
// reads an event log only when it changed.
const errorCounts = new Map()
// Parsed agent logs, keyed by path, the most recently read last. An agent only
// appends to its log, so a log that grew is read from where the last read
// stopped, and following a run costs its new lines only. A few logs at a time
// keep the memory bounded: an open board follows one run per open row.
const parsedLogs = new Map()
const MAX_PARSED_LOGS = 6
// Parsed event logs, keyed by path, the most recently read last. The driver
// rewrites the heartbeat and the ledger at every tick, and each change pushes
// a snapshot, so an event log is parsed again only when it changed. A few logs
// at a time keep the memory bounded: a page follows one rollout.
const parsedEvents = new Map()
const MAX_PARSED_EVENTS = 4
const NEWLINE = 0x0a

// Names come from URLs, so they must stay one directory below the root.
function validName(name) {
  return typeof name === 'string' && ROLLOUT_NAME.test(name) && !name.includes('..')
}

// An empty ROLLOUT_ROOT counts as unset.
export function rolloutRoot(flag, env = process.env) {
  return resolve(expandHome(flag ?? (env.ROLLOUT_ROOT || '~/.rollouts')))
}

function hasManifest(root, name) {
  return existsSync(join(root, name, 'manifest.yaml'))
}

function entriesOf(root) {
  try {
    return readdirSync(root)
  } catch (error) {
    if (error.code === 'ENOENT') {
      return []
    }

    throw error
  }
}

// The UI module counts them for the header too, so the list and the header agree.
function errorsOf(manifest) {
  const file = join(manifest.dir, 'events.jsonl')
  const stat = statSync(file, { throwIfNoEntry: false })

  if (!stat) {
    return 0
  }

  const signature = `${stat.mtimeMs}:${stat.size}`
  const cached = errorCounts.get(file)

  if (cached?.signature === signature) {
    return cached.errors
  }

  const errors = errorCount(readEvents(manifest))

  errorCounts.set(file, { signature, errors })

  return errors
}

// Callers share the array, so nothing may change it.
export function rolloutEvents(manifest) {
  const file = join(manifest.dir, 'events.jsonl')
  const stat = statSync(file, { throwIfNoEntry: false })

  if (!stat) {
    parsedEvents.delete(file)
    return []
  }

  // The signature comes from the stat before the read, so a write in between costs one more parse, never a stale answer.
  const signature = `${stat.mtimeMs}:${stat.size}`
  const cached = parsedEvents.get(file)
  const events = cached?.signature === signature ? cached.events : readEvents(manifest)

  parsedEvents.delete(file)
  parsedEvents.set(file, { signature, events })

  if (parsedEvents.size > MAX_PARSED_EVENTS) {
    parsedEvents.delete(parsedEvents.keys().next().value)
  }

  return events
}

// An older ledger is migrated in memory and never written.
function summary(manifest, name, started) {
  const ledger = readLedger(manifest)
  const driver = { ...liveness(manifest), hold: ledger?.hold ?? null }
  const at = new Date().toISOString()
  const current = ledger ? migrated(ledger, { events: rolloutEvents(manifest), briefs: writtenBriefs(manifest), at }) : null

  return {
    name,
    rollout: manifest.rollout,
    started,
    driver,
    merge: manifest.policy.merge,
    merged: manifest.all.filter((pr) => current?.prs?.[pr.id]?.stage === 'merged').length,
    total: manifest.all.length,
    costUsd: ledger ? costs(manifest, ledger, []).totalUsd : 0,
    errors: errorsOf(manifest),
    error: null,
  }
}

function listed(root, name) {
  const started = existsSync(join(root, name, 'ledger.json'))

  try {
    return summary(loadManifest(join(root, name)), name, started)
  } catch (error) {
    return { name, rollout: null, started, driver: null, merge: null, merged: 0, total: 0, costUsd: 0, errors: 0, error: error.message }
  }
}

export function listRollouts(root) {
  return entriesOf(root)
    .filter((name) => validName(name) && hasManifest(root, name))
    .sort()
    .map((name) => listed(root, name))
}

export function findRollout(root, name) {
  if (!validName(name) || !hasManifest(root, name)) {
    return null
  }

  return loadManifest(join(root, name))
}

export function rolloutSnapshot(manifest, name, now = Date.now()) {
  const at = new Date(now).toISOString()
  const view = rolloutView(manifest, now, rolloutEvents)

  if (!view) {
    return { state: { name, at, view: null }, events: rolloutEvents(manifest) }
  }

  const { events, ...rest } = view
  const runs = withEstimates(manifest, rest.runs)
  const estimated = runs.map((run) => run.estimateUsd).filter((usd) => usd !== null)
  const estimatedUsd = Number(estimated.reduce((sum, usd) => sum + usd, 0).toFixed(4))
  const viewCosts = { ...rest.costs, estimatedUsd, estimatedRuns: estimated.length }

  const plans = planSummaries(manifest)
  const rows = rest.rows.map((row) => ({ ...row, plan: plans.get(row.id) ?? [] }))

  return { state: { name, at, view: { ...rest, rows, runs, costs: viewCosts, eventCount: events.length } }, events }
}

function prOf(manifest, id) {
  return manifest.all.find((pr) => pr.id === id)
}

// The board gets only the heading and the first line of each slice. The PR page gets the whole text.
// The plan only labels the rows, so a plan that cannot be read never takes the board down.
function planSummaries(manifest) {
  try {
    const summaries = [...prPlans(manifest)].map(([id, slices]) => [
      id,
      slices.map((slice) => ({ source: slice.source, heading: slice.heading, excerpt: slice.excerpt })),
    ])

    return new Map(summaries)
  } catch {
    return new Map()
  }
}

// Built from the manifest alone, so the plan shows before the first run too.
export function rolloutPlan(manifest) {
  const plans = planSummaries(manifest)
  const prs = manifest.all.map((pr) => ({ id: pr.id, title: pr.title, plan: plans.get(pr.id) ?? [] }))

  return { prs, sources: planSources(manifest) }
}

// A client that holds more events than the file has saw a file that was
// replaced, so it starts over.
export function eventsSince(events, from) {
  if (from > events.length) {
    return { from: 0, events }
  }

  return { from, events: events.slice(from) }
}

function readText(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null
    }

    throw error
  }
}

export function rolloutPr(manifest, id) {
  const ledger = readLedger(manifest) ?? { prs: {} }
  const events = rolloutEvents(manifest)
  const driver = rowDriver(manifest)
  const runs = runsOf(ledger, events, { driverRunning: driver.running })
  const detail = prDetail(manifest, ledger, events, runs, id, driver)

  if (!detail) {
    return null
  }

  const pr = prOf(manifest, id)

  return {
    ...detail,
    runs: withEstimates(manifest, detail.runs),
    briefText: readText(detail.brief.path),
    notesText: readText(detail.brief.notesPath),
    plan: prPlan(manifest, pr),
    planSources: prSourceTitles(manifest, pr),
  }
}

function logFile(manifest, run) {
  return join(manifest.dir, 'logs', `${run}.jsonl`)
}

function cutText(value) {
  if (typeof value !== 'string' || value.length <= TEXT_LIMIT) {
    return { text: value, cut: 0 }
  }

  return { text: value.slice(0, TEXT_LIMIT), cut: value.length - TEXT_LIMIT }
}

function toolSummary(input) {
  const value = SUMMARY_FIELDS.map((key) => input?.[key]).find((field) => typeof field === 'string')

  return value ? value.slice(0, SUMMARY_LIMIT) : ''
}

function toolItem(item, index) {
  const command = cutText(item.command)
  const input = cutText(JSON.stringify(item.input ?? {}, null, 2))

  return {
    index,
    kind: item.kind,
    id: item.id,
    name: item.name,
    command: command.text,
    summary: toolSummary(item.input),
    inputText: input.text,
    cut: command.cut + input.cut,
  }
}

function resultItem(item, index, toolNames) {
  const { text, cut } = cutText(item.text ?? '')

  return {
    index,
    kind: item.kind,
    toolUseId: item.toolUseId,
    name: toolNames.get(item.toolUseId) ?? null,
    text,
    isError: item.isError,
    refused: item.refused,
    cut,
  }
}

function pageItem(item, index, toolNames) {
  if (item.kind === 'init') {
    return { index, kind: item.kind, model: item.model, sessionId: item.sessionId }
  }

  if (item.kind === 'tool') {
    return toolItem(item, index)
  }

  if (item.kind === 'tool-result') {
    return resultItem(item, index, toolNames)
  }

  const { text, cut } = cutText(item.text ?? '')

  return { index, kind: item.kind, text, cut }
}

function toolNamesOf(items) {
  return new Map(items.filter((item) => item.kind === 'tool').map((item) => [item.id, item.name]))
}

function freshLog(stat) {
  return { ino: stat.ino, mtimeMs: stat.mtimeMs, read: 0, rest: Buffer.alloc(0), parser: transcriptParser() }
}

function bytesFrom(file, position, length) {
  const chunk = Buffer.alloc(length)
  const handle = openSync(file, 'r')

  try {
    const got = readSync(handle, chunk, 0, length, position)

    return chunk.subarray(0, got)
  } finally {
    closeSync(handle)
  }
}

// Whole lines go to the parser. The rest waits for its newline, unless it
// already parses: a log may end on its last line without one.
function feedLog(entry, bytes) {
  const data = Buffer.concat([entry.rest, bytes])
  const end = data.lastIndexOf(NEWLINE)
  const rest = end === -1 ? data : data.subarray(end + 1)

  for (const line of parseEvents(data.subarray(0, end + 1).toString('utf8'))) {
    entry.parser.push(line)
  }

  const last = parseEvents(rest.toString('utf8'))

  for (const line of last) {
    entry.parser.push(line)
  }

  entry.rest = last.length > 0 ? Buffer.alloc(0) : Buffer.from(rest)
}

// A log that shrank, was replaced or changed without growing is read again from the start.
function parsedLog(file) {
  const stat = statSync(file, { throwIfNoEntry: false })

  if (!stat) {
    return null
  }

  const known = parsedLogs.get(file)
  const stale = !known || stat.ino !== known.ino || stat.size < known.read || (stat.size === known.read && stat.mtimeMs !== known.mtimeMs)
  const entry = stale ? freshLog(stat) : known

  if (stat.size > entry.read) {
    const bytes = bytesFrom(file, entry.read, stat.size - entry.read)

    feedLog(entry, bytes)
    entry.read += bytes.length
  }

  entry.mtimeMs = stat.mtimeMs
  parsedLogs.delete(file)
  parsedLogs.set(file, entry)

  if (parsedLogs.size > MAX_PARSED_LOGS) {
    parsedLogs.delete(parsedLogs.keys().next().value)
  }

  return { bytes: entry.read, ...entry.parser.result() }
}

export function transcriptPage(manifest, run, { from = 0, limit = 200 } = {}) {
  if (!isRunName(run)) {
    return null
  }

  const log = parsedLog(logFile(manifest, run))

  if (!log) {
    return null
  }

  const { items, final, model, usage } = log
  const start = from === 'end' ? Math.max(0, items.length - limit) : from
  const toolNames = toolNamesOf(items)
  const page = items.slice(start, start + limit).map((item, offset) => pageItem(item, start + offset, toolNames))

  return {
    run,
    bytes: log.bytes,
    total: items.length,
    from: start,
    items: page,
    final,
    model,
    usage,
    estimateUsd: final ? null : estimateCost(usage),
  }
}

function qualifies(run) {
  return ESTIMATED_STATUSES.includes(run.status) && isRunName(run.run) && (run.costUsd === 0 || run.costUsd === null)
}

function estimateOf(manifest, run) {
  if (!qualifies(run)) {
    return null
  }

  const file = logFile(manifest, run.run)
  const stat = statSync(file, { throwIfNoEntry: false })

  if (!stat) {
    return null
  }

  const signature = `${stat.mtimeMs}:${stat.size}`
  const cached = estimates.get(file)

  if (cached?.signature === signature) {
    return cached.estimateUsd
  }

  const { final, usage } = parseTranscript(readFileSync(file, 'utf8'))
  const estimateUsd = final ? null : estimateCost(usage)

  estimates.set(file, { signature, estimateUsd })

  return estimateUsd
}

// Runs killed by a stop, the stall watchdog or the timeout report no cost.
// The estimate is shown beside the reported costs and never added to them.
export function withEstimates(manifest, runs) {
  return runs.map((run) => ({ ...run, estimateUsd: estimateOf(manifest, run) }))
}

// Liveness is part of it because a driver killed hard leaves its lock
// behind and changes no file.
export function changeSignature(manifest) {
  const files = WATCHED_FILES.map((file) => {
    const stat = statSync(join(manifest.dir, file), { throwIfNoEntry: false })

    return stat ? `${stat.mtimeMs}:${stat.size}` : '-'
  })

  const { running, pid } = liveness(manifest)

  return [...files, running, pid].join('|')
}

// The driver renames ledger.json over the old one, which a watcher on the
// file itself stops following, so this watches the directory. The poll
// catches what no watcher sees: a dead driver pid, or a watcher that failed.
// Never throws.
export function watchRollout(dir, onChange, { debounceMs = 250, pollMs = 5000 } = {}) {
  let watcher = null
  let debounce = null
  let closed = false

  function fire() {
    if (closed) {
      return
    }

    try {
      onChange()
    } catch {
      // Swallowed: a throw in a timer or watcher callback would kill the server.
    }
  }

  function schedule() {
    clearTimeout(debounce)
    debounce = setTimeout(() => {
      debounce = null
      fire()
    }, debounceMs)
  }

  function unwatch() {
    try {
      watcher?.close()
    } catch {
      // Already closed.
    }

    watcher = null
  }

  try {
    watcher = watch(dir, { persistent: false }, schedule)
    watcher.on('error', unwatch)
  } catch {
    unwatch()
  }

  const poll = setInterval(fire, pollMs)
  poll.unref()

  function close() {
    closed = true
    unwatch()
    clearTimeout(debounce)
    clearInterval(poll)
  }

  return { close }
}
