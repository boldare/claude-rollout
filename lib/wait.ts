import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { appeared, formatCursor, momentItems, standingItems } from './wakes.ts'
import type { Cursor, MomentItem, WakeEvent, WakeItem } from './wakes.ts'

// Blocks until something needs a person, and gives what. It only reads what the driver stored, and the caller
// prints. The readers come in as options, because a .ts module cannot import the .mjs modules that hold them.

export const POLL_MS = 2_000
// A driver just started takes a moment to take its lock.
export const START_GRACE_MS = 15_000
// The driver appends an event at once and saves the ledger later in its tick.
export const SAVE_GRACE_MS = 15_000
export const STALE_MS = 30 * 60_000
export const STALE_TICKS = 3

const EVENTS_FILE = 'events.jsonl'
const LEDGER_FILE = 'ledger.json'
const HEARTBEAT_FILE = 'heartbeat'
const NEWLINE = 0x0a
const SHELL_SAFE = /^[A-Za-z0-9_./:@%+=,-]+$/

type WaitLedger = Parameters<typeof standingItems>[0]

export type WaitManifest = Parameters<typeof standingItems>[1] & { dir: string; rollout: string; home: string }

export interface WaitReads {
  signature: (manifest: WaitManifest) => string
  ledger: (manifest: WaitManifest, now: number) => WaitLedger | null
  holder: (manifest: WaitManifest) => { pid: number } | null
  sleptMs: (gapMs: number, intervalMs: number) => number
}

export interface WaitOptions {
  manifest: WaitManifest
  merged: readonly string[]
  cursor: Cursor | null
  now: () => number
  sleep: (ms: number) => Promise<void>
  reads: WaitReads
}

export interface WaitResult {
  exit: 0 | 2
  items: WakeItem[]
  cursor: string
  message: string | null
  warning: string | null
}

interface EventLine {
  event: WakeEvent
  offset: number
}

interface EventRead {
  lines: EventLine[]
  // 0 when the file was shorter than the offset asked, because it was replaced.
  from: number
  // The end of the last complete line.
  end: number
}

interface HeldMoment {
  item: MomentItem
  offset: number
  seenAt: number
}

interface WaitState {
  options: WaitOptions
  baseline: string[]
  readOffset: number
  held: HeldMoment[]
  // The end of the lines already searched for a driver-start.
  scanned: number
  skill: string | null
  warning: string | null
}

interface Followed {
  pid: number
  signature: string
  heartbeat: string
  lastPoll: number
  awake: number
}

function isEvent(value: unknown): value is WakeEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }

  const { at, id, kind } = value as Record<string, unknown>

  return typeof at === 'string' && typeof id === 'string' && typeof kind === 'string'
}

function parsedEvent(text: string): WakeEvent | null {
  try {
    const value: unknown = JSON.parse(text)

    return isEvent(value) ? value : null
  } catch {
    return null
  }
}

function bytesOf(file: string, from: number, size: number): Buffer {
  const buffer = Buffer.alloc(size - from)
  const handle = openSync(file, 'r')
  let filled = 0

  try {
    while (filled < buffer.length) {
      const count = readSync(handle, buffer, filled, buffer.length - filled, from + filled)

      if (count === 0) {
        break
      }

      filled += count
    }
  } finally {
    closeSync(handle)
  }

  return buffer.subarray(0, filled)
}

// Offsets count bytes, never characters, because events carry non-ASCII text.
function eventLines(bytes: Buffer, from: number): EventLine[] {
  const lines: EventLine[] = []
  let start = 0

  for (let end = bytes.indexOf(NEWLINE); end !== -1; end = bytes.indexOf(NEWLINE, start)) {
    const event = parsedEvent(bytes.subarray(start, end).toString('utf8'))

    if (event) {
      lines.push({ event, offset: from + start })
    }

    start = end + 1
  }

  return lines
}

// Complete lines only: a partial last line is still being appended, and a later read takes it.
function readEvents(dir: string, offset: number): EventRead {
  const file = join(dir, EVENTS_FILE)
  const stat = statSync(file, { throwIfNoEntry: false })

  if (!stat) {
    return { lines: [], from: 0, end: 0 }
  }

  const from = stat.size < offset ? 0 : offset
  const bytes = bytesOf(file, from, stat.size)
  const complete = bytes.lastIndexOf(NEWLINE) + 1

  return { lines: eventLines(bytes.subarray(0, complete), from), from, end: from + complete }
}

function changeOf(dir: string, name: string): string {
  const stat = statSync(join(dir, name), { throwIfNoEntry: false })

  return stat ? `${stat.mtimeMs}:${stat.size}` : '-'
}

function ledgerSavedAt(dir: string): number | null {
  return statSync(join(dir, LEDGER_FILE), { throwIfNoEntry: false })?.mtimeMs ?? null
}

function shellWord(text: string): string {
  return SHELL_SAFE.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`
}

export function nextCommand(dir: string, merged: readonly string[], cursor: string): string {
  const mergedFlag = merged.length > 0 ? ` --merged ${shellWord(merged.join(','))}` : ''

  return `rollout.mjs wait --dir ${shellWord(dir)}${mergedFlag} --since ${cursor}`
}

function noteSkill(state: WaitState, event: WakeEvent): void {
  const { manifest } = state.options

  state.skill = typeof event.skill === 'string' ? event.skill : null

  if (state.skill !== null && state.skill !== manifest.home && state.warning === null) {
    state.warning = `the driver of ${manifest.rollout} runs from ${state.skill}, and this wait from ${manifest.home}`
  }
}

function noteDriverStarts(state: WaitState, read: EventRead): void {
  for (const { event, offset } of read.lines) {
    if (event.kind === 'driver-start' && offset >= state.scanned) {
      noteSkill(state, event)
    }
  }

  state.scanned = Math.max(state.scanned, read.end)
}

function readNewEvents(state: WaitState): void {
  const read = readEvents(state.options.manifest.dir, state.readOffset)
  const seenAt = state.options.now()

  if (read.from < state.readOffset) {
    state.scanned = read.from
  }

  noteDriverStarts(state, read)
  state.readOffset = read.end

  for (const { event, offset } of read.lines) {
    state.held.push(...momentItems([event]).map((item) => ({ item, offset, seenAt })))
  }
}

function result(state: WaitState, exit: 0 | 2, cursor: Cursor, fields: Pick<WaitResult, 'items' | 'message'>): WaitResult {
  return { exit, ...fields, cursor: formatCursor(cursor), warning: state.warning }
}

function wake(state: WaitState, items: WakeItem[], keys: string[]): WaitResult {
  return result(state, 0, { offset: state.readOffset, keys }, { items, message: null })
}

// The offset never passes a moment not yet reported, so the next wait reads it again.
function stop(state: WaitState, message: string): WaitResult {
  const offset = state.held.length > 0 ? Math.min(...state.held.map((moment) => moment.offset)) : state.readOffset

  return result(state, 2, { offset, keys: state.baseline }, { items: [], message })
}

function unreadable(state: WaitState, error: unknown): WaitResult {
  const message = error instanceof Error ? error.message : String(error)
  const where = state.skill === null ? '' : ` The driver of ${state.options.manifest.rollout} runs from ${state.skill}.`

  return stop(state, `${message}${where}`)
}

function heldItems(state: WaitState): MomentItem[] {
  return state.held.map((moment) => moment.item)
}

function holdExpired(state: WaitState): boolean {
  if (state.held.length === 0) {
    return false
  }

  const { manifest, now } = state.options
  const oldest = Math.min(...state.held.map((moment) => moment.seenAt))

  return now() - oldest >= manifest.policy.tickSeconds * 1000 + SAVE_GRACE_MS
}

// A moment comes with the standing items of the save after it, so the two tell one story.
function momentsReady(state: WaitState, savedAt: number | null): boolean {
  if (holdExpired(state)) {
    return true
  }

  return savedAt !== null && state.held.every((moment) => savedAt >= Date.parse(moment.item.event.at))
}

function standingOf(state: WaitState, ledger: WaitLedger | null): WakeItem[] {
  const { manifest, merged } = state.options

  return ledger ? standingItems(ledger, manifest, merged) : []
}

// The driver appends its events before it releases the lock, so every moment is ready by then.
function finalRead(state: WaitState, ledger: WaitLedger | null): WaitResult {
  if (state.held.length === 0) {
    return stop(state, `the driver of ${state.options.manifest.rollout} stopped`)
  }

  const found = appeared(state.baseline, [...standingOf(state, ledger), ...heldItems(state)])

  return wake(state, found.items, found.baseline)
}

// Null while there is nothing to report yet.
function fullRead(state: WaitState, final: boolean): WaitResult | null {
  const { manifest, now, reads } = state.options
  // Taken before the read, so a ready moment never comes with a ledger older than its save.
  const savedAt = ledgerSavedAt(manifest.dir)
  let ledger: WaitLedger | null

  try {
    ledger = reads.ledger(manifest, now())
  } catch (error) {
    return unreadable(state, error)
  }

  readNewEvents(state)

  if (final) {
    return finalRead(state, ledger)
  }

  if (state.held.length > 0 && !momentsReady(state, savedAt)) {
    return null
  }

  const found = appeared(state.baseline, [...standingOf(state, ledger), ...heldItems(state)])

  if (found.items.length > 0) {
    return wake(state, found.items, found.baseline)
  }

  state.baseline = found.baseline

  return null
}

function staleLimit(manifest: WaitManifest): number {
  return Math.max(STALE_MS, STALE_TICKS * manifest.policy.tickSeconds * 1000)
}

function staleHeartbeat(state: WaitState, driver: Followed): WaitResult | null {
  const { manifest } = state.options
  const heartbeat = changeOf(manifest.dir, HEARTBEAT_FILE)

  if (heartbeat !== driver.heartbeat) {
    driver.heartbeat = heartbeat
    driver.awake = 0
  }

  if (driver.awake < staleLimit(manifest)) {
    return null
  }

  const minutes = Math.floor(driver.awake / 60_000)

  return stop(
    state,
    `the driver of ${manifest.rollout} (pid ${driver.pid}) has not written its heartbeat for ${minutes} minutes of awake time`,
  )
}

// The time the machine slept never counts toward a stale heartbeat.
function poll(state: WaitState, driver: Followed): WaitResult | null {
  const { manifest, now, reads } = state.options
  const gap = now() - driver.lastPoll

  driver.awake += gap - reads.sleptMs(gap, POLL_MS)
  driver.lastPoll = now()

  // One driver at a time: a lock that went, or that another driver took, ends the wait.
  if (reads.holder(manifest)?.pid !== driver.pid) {
    return fullRead(state, true)
  }

  const stale = staleHeartbeat(state, driver)

  if (stale) {
    return stale
  }

  const signature = reads.signature(manifest)

  if (signature === driver.signature && !holdExpired(state)) {
    return null
  }

  driver.signature = signature

  return fullRead(state, false)
}

async function follow(state: WaitState, pid: number): Promise<WaitResult> {
  const { manifest, now, sleep, reads } = state.options
  const driver = { pid, signature: reads.signature(manifest), heartbeat: changeOf(manifest.dir, HEARTBEAT_FILE), lastPoll: now(), awake: 0 }
  let found = fullRead(state, false)

  while (!found) {
    await sleep(POLL_MS)
    found = poll(state, driver)
  }

  return found
}

async function holderWithin(state: WaitState, graceMs: number): Promise<number | null> {
  const { manifest, now, sleep, reads } = state.options
  const started = now()

  while (now() - started < graceMs) {
    await sleep(POLL_MS)

    const holder = reads.holder(manifest)

    if (holder) {
      return holder.pid
    }
  }

  return null
}

function allMerged(ledger: WaitLedger, manifest: WaitManifest): boolean {
  return manifest.all.every((pr) => ledger.prs[pr.id]?.stage === 'merged')
}

function finished(state: WaitState, ledger: WaitLedger, whole: EventRead): WaitResult {
  const { now } = state.options
  const last = whole.lines.findLast((line) => line.event.kind === 'finished')
  const event = last?.event ?? { at: new Date(now()).toISOString(), id: '-', kind: 'finished' }
  const found = appeared(state.baseline, [...standingOf(state, ledger), ...momentItems([event])])

  state.readOffset = whole.end

  return wake(state, found.items, found.baseline)
}

async function withoutHolder(state: WaitState, whole: EventRead): Promise<WaitResult> {
  const { manifest, now, reads } = state.options
  let ledger: WaitLedger | null

  try {
    ledger = reads.ledger(manifest, now())
  } catch (error) {
    return unreadable(state, error)
  }

  if (ledger && allMerged(ledger, manifest)) {
    return finished(state, ledger, whole)
  }

  const pid = await holderWithin(state, START_GRACE_MS)

  if (pid === null) {
    const start = `rollout.mjs run --dir ${shellWord(manifest.dir)}`

    return stop(state, `no driver runs for ${manifest.rollout} and it has not finished (start it with: ${start})`)
  }

  return follow(state, pid)
}

// Without a cursor, every standing item present is new and no past moment is.
export async function waitForItems(options: WaitOptions): Promise<WaitResult> {
  const whole = readEvents(options.manifest.dir, 0)
  const state: WaitState = {
    options,
    baseline: [...(options.cursor?.keys ?? [])],
    readOffset: options.cursor?.offset ?? whole.end,
    held: [],
    scanned: 0,
    skill: null,
    warning: null,
  }

  const lastStart = whole.lines.findLast((line) => line.event.kind === 'driver-start')

  if (lastStart) {
    noteSkill(state, lastStart.event)
  }

  state.scanned = whole.end

  const holder = options.reads.holder(options.manifest)

  return holder ? follow(state, holder.pid) : withoutHolder(state, whole)
}
