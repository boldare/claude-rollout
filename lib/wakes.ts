import { createHash } from 'node:crypto'
import { mergedSentence, statusSentence, wayOut } from './sentences.ts'
import type { Entry, Hold, IsoTime, Ledger, Merged, NeedsYouCode, OpenStage, Status, WaitingCode, WaitingOf } from './state.ts'
import { delegateTakes, MAX_TICK_ERRORS, questionHash } from './driver/loop.ts'
import type { LoopManifest } from './driver/loop.ts'

// What needs a person, as one list. The standing items come from the stored
// statuses and the rollout's own state, the moments from the events. Pure: no
// file, no clock and no process. The caller reads the ledger and the events.

export const WAKES = ['quiet', 'pr', 'rollout'] as const
export type Wake = (typeof WAKES)[number]

// Only a person ends an outside dependency or fixes the base, one item for the rollout. The driver, GitHub, time or another PR
// ends every other code, or a person knows of it already. On merge, `dependencies` can wait on an outside dependency and gives no item.
export const WAITING_WAKES = {
  slot: 'quiet',
  backoff: 'quiet',
  held: 'quiet',
  dependencies: 'quiet',
  'dependencies-merge': 'quiet',
  'outside-dependency': 'pr',
  github: 'quiet',
  ci: 'quiet',
  'code-scanning-pending': 'quiet',
  'external-review': 'quiet',
  'base-red': 'rollout',
  'base-pending': 'quiet',
  'gate-pending': 'quiet',
  'mergeable-unknown': 'quiet',
  'github-merge-state': 'quiet',
  'merge-delay': 'quiet',
  queued: 'quiet',
  'review-in-progress': 'quiet',
} as const satisfies Record<WaitingCode, Wake>

export const MOMENT_KINDS = [
  'merged-outside-driver',
  'base-red',
  'command-rejected',
  'approval-rejected',
  'manifest-rejected',
  'finished',
  'tick-error',
  'fetch-failed',
  'outside-deps-failed',
  'watch-base-failed',
  'outlived-process',
] as const
export type MomentKind = (typeof MOMENT_KINDS)[number]

export interface WakeEvent {
  at: string
  id: string
  kind: string
  [member: string]: unknown
}

export interface PrItem {
  scope: 'pr'
  key: string
  id: string
  stage: OpenStage
  kind: 'waiting' | 'needs-you'
  code: WaitingCode | NeedsYouCode
  since: IsoTime
  sentence: string
  wayOut: string | null
}

export interface RolloutItem {
  scope: 'rollout'
  key: string
  text: string
}

export interface MomentItem {
  scope: 'moment'
  key: string | null
  event: WakeEvent
}

export type WakeItem = PrItem | RolloutItem | MomentItem

export interface Cursor {
  offset: number
  keys: string[]
}

type WakeLedger = Pick<Ledger, 'prs' | 'hold'>
type WakeManifest = Pick<LoopManifest, 'policy'> & { all: readonly { id: string }[]; repo: { base: string } }
type ManifestEntry = { id: string; entry: Entry }

const HASH_DIGITS = 8
const MOMENT_LINE_LIMIT = 300
const CURSOR = /^(0|[1-9]\d*)((?:\.[0-9a-f]{8})*)$/
const ROLLOUT_ID = '-'
const BASE_RED_KEY = 'base-red'

const MERGED_BY: Record<NonNullable<Merged['by']>, string> = {
  driver: ' by the driver',
  github: ' on GitHub',
}

function always(): boolean {
  return true
}

// The driver notifies on the fifth failure in a row, and only then.
function fifthInARow(event: WakeEvent): boolean {
  return event.count === MAX_TICK_ERRORS
}

export const MOMENT_WHEN: Record<MomentKind, (event: WakeEvent) => boolean> = {
  'merged-outside-driver': always,
  'base-red': always,
  'command-rejected': always,
  'approval-rejected': always,
  'manifest-rejected': always,
  finished: always,
  'tick-error': fifthInARow,
  'fetch-failed': fifthInARow,
  'outside-deps-failed': fifthInARow,
  'watch-base-failed': fifthInARow,
  'outlived-process': (event) => event.outcome === 'failed',
}

export function keyHash(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, HASH_DIGITS)
}

// A code a newer driver added has no wake here, and gives nothing.
function wakeOf(code: string): Wake | null {
  return Object.hasOwn(WAITING_WAKES, code) ? WAITING_WAKES[code as WaitingCode] : null
}

function isBaseRed(status: Status | null): status is WaitingOf<'base-red'> {
  return status?.kind === 'waiting' && status.code === 'base-red'
}

function wantsPerson(status: Status, entry: Entry, manifest: WakeManifest): boolean {
  if (status.kind === 'needs-you') {
    return !delegateTakes(manifest, entry, questionHash)
  }

  return status.kind === 'waiting' && wakeOf(status.code) === 'pr'
}

function prItem({ id, entry }: ManifestEntry, manifest: WakeManifest): PrItem[] {
  const { status } = entry

  if (entry.stage === 'merged' || !status || status.kind === 'running' || !wantsPerson(status, entry, manifest)) {
    return []
  }

  const facts = { id, base: manifest.repo.base, hold: null }

  return [
    {
      scope: 'pr',
      key: `${id} ${entry.stage} ${status.code} ${status.since}`,
      id,
      stage: entry.stage,
      kind: status.kind,
      code: status.code,
      since: status.since,
      sentence: statusSentence(status, facts),
      wayOut: wayOut(status, facts)?.text ?? null,
    },
  ]
}

function holdItems(hold: Hold | null, manifest: WakeManifest): RolloutItem[] {
  if (hold?.by !== 'driver') {
    return []
  }

  const held = { kind: 'waiting', code: 'held', scope: 'rollout', since: hold.at } as const
  const sentence = statusSentence(held, { id: ROLLOUT_ID, base: manifest.repo.base, hold })

  return [{ scope: 'rollout', key: `hold ${hold.at}`, text: `${sentence} (rollout.mjs release --all)` }]
}

function baseRedItems(entries: ManifestEntry[], manifest: WakeManifest): RolloutItem[] {
  const first = entries.find(({ entry }) => isBaseRed(entry.status))

  if (!first || !isBaseRed(first.entry.status)) {
    return []
  }

  const text = statusSentence(first.entry.status, { id: first.id, base: manifest.repo.base, hold: null })

  return [{ scope: 'rollout', key: BASE_RED_KEY, text }]
}

function mergedItems(entries: ManifestEntry[], merged: readonly string[]): RolloutItem[] {
  return entries.flatMap(({ id, entry }): RolloutItem[] => {
    if (!merged.includes(id) || entry.stage !== 'merged') {
      return []
    }

    const by = entry.merged?.by ? MERGED_BY[entry.merged.by] : ''

    return [{ scope: 'rollout', key: `merged ${id}`, text: `${id} ${mergedSentence(entry.merged?.sha ?? null)}${by}` }]
  })
}

// `ledger` is a migrated one. Only the PRs of the manifest count, in its order.
export function standingItems(ledger: WakeLedger, manifest: WakeManifest, merged: readonly string[] = []): WakeItem[] {
  const entries = manifest.all.flatMap((pr) => {
    const entry: Entry | undefined = ledger.prs[pr.id]

    return entry ? [{ id: pr.id, entry }] : []
  })

  return [
    ...holdItems(ledger.hold, manifest),
    ...baseRedItems(entries, manifest),
    ...mergedItems(entries, merged),
    ...entries.flatMap((pair) => prItem(pair, manifest)),
  ]
}

function isMomentKind(kind: string): kind is MomentKind {
  return (MOMENT_KINDS as readonly string[]).includes(kind)
}

export function momentItems(events: readonly WakeEvent[]): MomentItem[] {
  return events
    .filter((event) => isMomentKind(event.kind) && MOMENT_WHEN[event.kind](event))
    .map((event) => ({ scope: 'moment', key: event.kind === 'base-red' ? BASE_RED_KEY : null, event }))
}

// A standing item is new while its key is not in the baseline. One whose key a
// moment of the same call carries is left to that moment, so that call tells it once.
export function appeared(baseline: readonly string[], items: readonly WakeItem[]): { items: WakeItem[]; baseline: string[] } {
  const known = new Set(baseline)
  const momentKeys = new Set(items.flatMap((item) => (item.scope === 'moment' && item.key !== null ? [item.key] : [])))
  const fresh = items.filter((item) => item.scope === 'moment' || (!known.has(keyHash(item.key)) && !momentKeys.has(item.key)))
  const keys = items.flatMap((item) => (item.key === null ? [] : [keyHash(item.key)]))

  return { items: fresh, baseline: [...new Set(keys)].sort() }
}

export function formatCursor({ offset, keys }: Cursor): string {
  return [String(offset), ...[...new Set(keys)].sort()].join('.')
}

export function parseCursor(text: string): Cursor {
  const match = CURSOR.exec(text)
  const offset = match ? Number(match[1]) : Number.NaN

  if (!match || !Number.isSafeInteger(offset)) {
    throw new Error(`--since takes a cursor such as 120 or 120.0b6f2c1e, not ${JSON.stringify(text)}`)
  }

  return { offset, keys: match[2].split('.').slice(1) }
}

function momentLine(event: WakeEvent): string {
  const { at, id, kind, ...detail } = event
  const json = Object.keys(detail).length > 0 ? ` ${JSON.stringify(detail)}` : ''

  return `${id} ${kind}${json}`.slice(0, MOMENT_LINE_LIMIT)
}

function lineOf(item: WakeItem): string {
  if (item.scope === 'pr') {
    const way = item.wayOut ? ` (${item.wayOut})` : ''

    return `${item.id}  ${item.stage} · ${item.kind}: ${item.code}  ${item.sentence}${way}`
  }

  if (item.scope === 'rollout') {
    return `- ${item.text}`
  }

  return momentLine(item.event)
}

export function itemLine(item: WakeItem): string {
  return lineOf(item).replace(/\r\n|[\n\r\t]/g, ' ')
}
