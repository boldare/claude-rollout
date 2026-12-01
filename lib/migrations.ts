// Every step that migrates a ledger, and the chain that runs them. A step is frozen: it types the versions it reads and
// writes itself and shares no code with the live writer, so no later change of the driver changes what it writes.

import { basename } from 'node:path'
import { GATE_BLOCK_CODES, QUESTION_KINDS, ROLES } from './state.ts'
import type {
  Actor,
  BudgetRole,
  Channel,
  CommandRecord,
  CommitStamp,
  DeepReadonly,
  Finding,
  FixReason,
  GateBlockCode,
  GitHubLogin,
  HandledFeedback,
  Head,
  Hold,
  IsoTime,
  NeedsYouCode,
  OpenStage,
  Question,
  QuestionKind,
  ReadyReport,
  Review,
  ReviewMemory,
  Role,
  RunningCode,
  RunRecord,
  STAGE_STATUSES,
  Stage,
  StatusKind,
  Subset,
  TraceRecord,
  VerdictRecord,
  WaitingCode,
} from './state.ts'

// What each code of a version 3 status carries beside its kind and its time.
interface VersionThreeRunning {
  'brief-write': { code: 'brief-write' }
  'brief-review': { code: 'brief-review' }
  implement: { code: 'implement' }
  fix: { code: 'fix'; reason: FixReason }
  delegate: { code: 'delegate'; question: QuestionKind }
  commands: { code: 'commands'; sha: string }
  verify: { code: 'verify'; sha: string }
  merge: { code: 'merge'; sha: string }
}

interface VersionThreeWaiting {
  slot: { code: 'slot' }
  backoff: { code: 'backoff'; until: IsoTime; failures: number }
  held: { code: 'held'; scope: 'pr' | 'rollout' }
  dependencies: { code: 'dependencies'; on: string[] }
  'dependencies-merge': { code: 'dependencies-merge'; heads: Head[] }
  'outside-dependency': { code: 'outside-dependency'; on: string[] }
  github: { code: 'github' }
  ci: { code: 'ci'; sha: string; missing: string[]; pending: string[] }
  'code-scanning-pending': { code: 'code-scanning-pending'; sha: string }
  'external-review': { code: 'external-review'; sha: string }
  'base-red': { code: 'base-red'; sha: string; failing: string[] }
  'base-pending': { code: 'base-pending'; sha: string }
  'gate-pending': { code: 'gate-pending' }
  'mergeable-unknown': { code: 'mergeable-unknown' }
  'github-merge-state': { code: 'github-merge-state'; mergeState: string }
  'merge-delay': { code: 'merge-delay'; until: IsoTime }
  queued: { code: 'queued'; after: number }
  'review-in-progress': { code: 'review-in-progress'; lastCommentAt: IsoTime }
}

interface VersionThreeNeedsYou {
  'brief-questions': { code: 'brief-questions'; question: Question }
  decision: { code: 'decision'; question: Question }
  obstacle: { code: 'obstacle'; question: Question }
  dispute: { code: 'dispute'; findings: string[]; text: string }
  'attempts-exhausted': { code: 'attempts-exhausted'; role: BudgetRole; limit: number }
  errors: { code: 'errors'; error: string; count: number }
  closed: { code: 'closed' }
  'code-scanning-alerts': { code: 'code-scanning-alerts'; alerts: string[] }
  approve: { code: 'approve' }
  review: { code: 'review'; stale: boolean }
  'changes-requested': { code: 'changes-requested' }
  'merge-by-hand': { code: 'merge-by-hand'; mergeState: string }
  'github-blocked': { code: 'github-blocked' }
  'merge-refused': { code: 'merge-refused'; error: string }
  'gate-blocked': { code: 'gate-blocked'; gate: GateBlockCode; reasons: string[] }
}

interface Since<Kind extends StatusKind> {
  kind: Kind
  since: IsoTime
}

// The driver's own work. No agent runs under these codes, so they name no run.
type OwnWork = Subset<RunningCode, 'commands' | 'merge'>

type RunningAt<Code extends RunningCode> = Code extends OwnWork
  ? VersionThreeRunning[Code] & Since<'running'>
  : VersionThreeRunning[Code] & Since<'running'> & { run: string }
type WaitingAt<Code extends WaitingCode> = VersionThreeWaiting[Code] & Since<'waiting'>
type NeedsYouAt<Code extends NeedsYouCode> = VersionThreeNeedsYou[Code] & Since<'needs-you'>

type CodesAt<At extends OpenStage, Kind extends StatusKind> = (typeof STAGE_STATUSES)[At][Kind][number]

// A version 3 status on a stage, with the codes STAGE_STATUSES gives the stage.
type VersionThreeStatusAt<At extends OpenStage> =
  RunningAt<CodesAt<At, 'running'>> | WaitingAt<CodesAt<At, 'waiting'>> | NeedsYouAt<CodesAt<At, 'needs-you'>>

type VersionThreeStatus = VersionThreeStatusAt<OpenStage>
type MergeStatus = VersionThreeStatusAt<'merge'>

// A status as a step decides it. The write gives it its time.
type Unstamped<Union> = Union extends unknown ? Omit<Union, 'since'> : never

type Resting = Unstamped<WaitingAt<'backoff' | 'slot'>>

// Member by member, so a status of another stage does not compile.
type Placement<At extends Stage> = At extends OpenStage ? { stage: At; status: VersionThreeStatusAt<At> } : { stage: At; status: null }

interface VersionThreeFix {
  reason: FixReason
  note: string
  since: IsoTime
}

// A block as a report or the driver raises it, with its text in `question`.
// QuestionKind has no closed or gate, because they are statuses.
type Blocked = Pick<Question, 'evidence' | 'run'> & { kind: QuestionKind | 'closed' | 'gate'; question: string }

// Version 2 records no run, and no patch id until pre-verify computed one.
type StoredVerification = CommitStamp & { patchId?: string | null }

// A stored run record, as far as the step from version 2 reads it. A record that endRun
// made with no start has no start time.
type StoredRun = Pick<RunRecord, 'id' | 'role'> & {
  step?: 'write' | 'review' | null
  startedAt?: RunRecord['startedAt'] | null
  endedAt?: RunRecord['endedAt']
}

// The gate's verdict as mergeCandidate stores it in `gate`. A queued one
// names the PR it waits for in `after`.
interface StoredVerdict {
  action: string
  code: string
  reasons: string[]
  mergeState?: string
  sha?: string | null
  at?: IsoTime
  after?: number
}

// Version 2 keeps no channel on an approval from before channels. Older
// records lack `by`, `review` and `reviewError`.
type StoredApproval = CommitStamp & {
  patchId?: string | null
  channel?: Channel
  by?: GitHubLogin | null
  review?: number | null
  reviewError?: string | null
}

// A note as version 2 records it: what it answered is the question's kind and text.
interface StoredNote {
  at: IsoTime
  by: Subset<Actor, 'maintainer' | 'delegate'>
  kind: string | null
  question: string | null
  text: string
  run: string | null
}

interface VersionThreeNotified {
  gateChecks: { claimedAt: IsoTime | null; sha: string | null; seen: string[] } | null
  codeScanningUnavailable: boolean
  codeScanningWait: string | null
  approval: string | null
  githubBlocked: string | null
  ready: string | null
  wouldMerge: string | null
}

// The fields of a version 3 entry beside its stage and status. The optional
// ones are missing from an entry until the driver first sets them.
interface VersionThreeFields {
  fix: VersionThreeFix | null
  hold: Hold | null
  attempts: Record<BudgetRole, number>
  escalationRun: string | null
  fixReason?: string
  fixNote?: string
  verified: StoredVerification | null
  approved: StoredApproval | null
  pendingNote: string | null
  noteHistory?: StoredNote[]
  // `question` is the question the delegate works on. Only a running delegate reads it.
  delegate: { runs: number; lastQuestion: string | null; limitNotified: boolean; answers: unknown[]; question: Question | null }
  refunds?: number
  findings: { at: IsoTime; items: Finding[] } | null
  // The last verdict, and the last 10.
  verdict?: VerdictRecord | null
  verdicts?: VerdictRecord[]
  ready: ReadyReport | null
  // The READY report in `ready` waits to be checked against GitHub.
  reportUnchecked: boolean
  // The no-report fix the PR owes comes from a first implement run, so with no session the next run is implement again.
  implementCutOff: boolean
  pr: number | null
  sessionId: string | null
  // The last cost an agent reported for the session in sessionId. It covers the session from its start.
  sessionCostUsd: number
  costUsd: number
  modelRaised?: boolean
  claimedSha: string | null
  claimedAt: IsoTime | null
  claimPatchId?: string | null
  ciPendingSince?: IsoTime | null
  briefAnswers: { question: string | null; answer: string }[]
  briefScope?: string[]
  briefHeads: Head[]
  // The heads in briefHeads that merged with another patch than the brief saw, as the last implement run read them.
  briefDrift?: { id: string; sha: string }[]
  briefAt?: IsoTime
  previewConflict: string | null
  retryAfter?: IsoTime | null
  failStreak?: number
  tickErrors?: number
  gate?: StoredVerdict | null
  lastError: string | null
  mergeSha?: string
  commands: (CommitStamp & { key: string }) | null
  preVerify?: { sha: string; at: IsoTime; results: CommandRecord[] } | null
  // The head whose commands left a worktree the driver still has to clean up.
  preVerifyCleanup?: string | null
  // The needs-you status a close replaced, which the reopen brings back.
  closedFrom?: VersionThreeStatus | null
  // Missing on a merge an older driver recorded, and on a dependency outside the run.
  merged?: {
    by: Subset<Actor, 'driver' | 'github'>
    at: IsoTime
    sha: string | null
    from: OpenStage | null
    verified: boolean | null
  } | null
  // Missing on an entry no external review was read for.
  review?: Review | null
  // Missing on an entry no candidate ever went to a verifier for.
  reviewMemory?: ReviewMemory | null
  // Missing on an entry whose trace was never written.
  trace?: TraceRecord | null
  author?: GitHubLogin | null
  notified: Partial<VersionThreeNotified>
  stageLabels: string[]
  stageLabelError?: string | null
  patchSinceId?: string | null
  patchSince?: IsoTime | null
  outOfScope?: string[]
  workflowFiles?: string[]
  verifyCriteria: unknown[] | null
  feedbackSeen?: string[]
  feedbackInFix?: { id: string; commentId: number | string | null; body: string }[]
  feedbackHandled?: HandledFeedback[]
  feedbackWaiting?: boolean
}

type VersionThreeEntry = Placement<Stage> & VersionThreeFields

type EntryView = DeepReadonly<VersionThreeEntry>

// The state version 2 stored beside the stage and status.
type VersionTwoState =
  | 'pending'
  | 'briefing'
  | 'implementing'
  | 'ready_claimed'
  | 'verifying'
  | 'verified'
  | 'needs_fix'
  | 'fixing'
  | 'blocked'
  | 'escalated'
  | 'interrupted'
  | 'merged'

// The fields version 3 removed.
interface VersionTwoFields {
  state: VersionTwoState
  held: Partial<Hold> | null
  interruptedRole: BudgetRole | 'report' | null
  blocked?: Partial<Blocked> | null
  escalation: string | null
  escalatedAt: IsoTime | null
}

// An entry while the step from version 2 fills it.
type MigratingEntry = VersionThreeEntry & VersionTwoFields

// A version 2 entry as stored: an older driver filled no stage, and wrote none of the fields version 3 added.
type VersionTwoEntry = Omit<VersionThreeFields, 'fix' | 'hold' | 'reportUnchecked' | 'implementCutOff' | 'delegate' | 'sessionCostUsd'> &
  VersionTwoFields & {
    stage?: Stage
    status?: VersionThreeStatus | null
    fix?: VersionThreeFix | null
    hold?: Hold | null
    delegate: Omit<VersionThreeFields['delegate'], 'question'>
    sessionCostUsd?: number
  }

// An entry of any version, as stored. An older ledger lacks the members a later driver added.
type StoredEntry = Partial<Omit<VersionTwoEntry, 'attempts' | 'delegate'>> & {
  attempts?: Partial<VersionTwoEntry['attempts']>
  delegate?: Partial<VersionTwoEntry['delegate']>
}

// A ledger as JSON.parse gives it, of any version. A step passes the members it does not read through as they are.
interface StoredLedger {
  version?: unknown
  prs?: Record<string, StoredEntry>
  runs?: Record<string, StoredRun> | null
  [member: string]: unknown
}

// An event as the guesses read it. tsc reads no .mjs file, so the events come in as plain data.
interface StoredEvent {
  at?: IsoTime
  id?: string
  kind?: string
}

// Every event names its PR, or '-' for the rollout. An event from before run ids names the log on a start and nothing on a done.
interface RunEvent extends StoredEvent {
  id: string
  run?: string
  log?: string
  step?: 'write' | 'review' | null
  effort?: string | null
  model?: string | null
  ok?: boolean
  stopped?: boolean
  seconds?: number | null
  cost?: number | null
  result?: string | null
  error?: string | null
  denials?: number | null
}

// `briefs` holds the ids of the PRs whose brief file exists.
interface StepInput {
  events: readonly RunEvent[]
  briefs: ReadonlySet<string>
  at: IsoTime
}

interface Step {
  from: number
  to: number
  apply(data: StoredLedger, input: StepInput): StoredLedger
}

const DISPUTE = 'disputed finding'

// An escalation: the driver gave up on the PR until the maintainer acts.
const ESCALATION_CODES = ['dispute', 'attempts-exhausted', 'errors'] as const satisfies readonly NeedsYouCode[]

// `satisfies` checks each against state.ts and keeps its literal types, where a cast would hide a mismatch.
const ROLE_STAGES = {
  brief: 'brief',
  implement: 'implement',
  fix: 'implement',
  verify: 'verify',
} as const satisfies Record<BudgetRole, OpenStage>

const BUDGET_ROLES = ROLES.filter((role): role is BudgetRole => role !== 'delegate')
const SLOT = { kind: 'waiting', code: 'slot' } as const satisfies Unstamped<WaitingAt<'slot'>>
const GITHUB = { kind: 'waiting', code: 'github' } as const satisfies Unstamped<WaitingAt<'github'>>
const HELD_PR = { kind: 'waiting', code: 'held', scope: 'pr' } as const satisfies Unstamped<WaitingAt<'held'>>
const GATE_PENDING = { kind: 'waiting', code: 'gate-pending' } as const satisfies Unstamped<WaitingAt<'gate-pending'>>
const OBSTACLE_KINDS = ['environment', 'ci', 'stuck', 'code-scanning'] as const satisfies readonly QuestionKind[]
const RUN_EVENT = /^(brief|implement|fix|verify|delegate)-(start|done)$/

// includes() on an `as const` list refuses a value outside the list, which is the value it is asked about.
function listed(list: readonly string[], value: string | null | undefined): boolean {
  return list.includes(value ?? '')
}

// A fresh PR of version 2. Only the steps use it, so a version 1 entry
// reaches the 2→3 step with no stage.
export function versionTwoPr(): VersionTwoEntry {
  return {
    state: 'pending',
    attempts: { implement: 0, fix: 0, verify: 0, brief: 0 },
    sessionId: null,
    modelRaised: false,
    pr: null,
    claimedSha: null,
    claimedAt: null,
    ready: null,
    verified: null,
    verdict: null,
    approved: null,
    gate: null,
    pendingNote: null,
    briefAnswers: [],
    briefHeads: [],
    briefDrift: [],
    previewConflict: null,
    interruptedRole: null,
    lastError: null,
    retryAfter: null,
    costUsd: 0,
    notified: {},
    held: null,
    verdicts: [],
    feedbackHandled: [],
    delegate: { runs: 0, lastQuestion: null, limitNotified: false, answers: [] },
    noteHistory: [],
    stageLabels: [],
    stageLabelError: null,
    escalation: null,
    escalatedAt: null,
    escalationRun: null,
    findings: null,
    preVerify: null,
    preVerifyCleanup: null,
    commands: null,
    verifyCriteria: null,
    fix: null,
    hold: null,
  }
}

// A hold from before holds had an author is the maintainer's.
function heldWithDefaults(held: Partial<Hold> | null | undefined): Partial<Hold> | null {
  if (!held) {
    return null
  }

  return { ...held, by: held.by ?? 'maintainer', reason: held.reason ?? null }
}

// A version 2 entry on top of a fresh one of version 2. Older ledgers lack the newer fields.
function versionTwoWithDefaults(known: StoredEntry): VersionTwoEntry {
  const fresh = versionTwoPr()

  return {
    ...fresh,
    ...known,
    attempts: { ...fresh.attempts, ...known.attempts },
    delegate: { ...fresh.delegate, ...known.delegate },
    notified: { ...fresh.notified, ...known.notified },
    held: heldWithDefaults(known.held),
  }
}

// A ledger without a version is version 1, the shape from before versions.
// The newest version is the one the last step gives.
export function versionOf(data: StoredLedger): number {
  const newest = MIGRATIONS[MIGRATIONS.length - 1].to

  if (data.version === undefined) {
    return 1
  }

  if (typeof data.version !== 'number' || !Number.isInteger(data.version) || data.version < 1) {
    throw new Error(`ledger.json has an invalid version: ${JSON.stringify(data.version)}`)
  }

  if (data.version > newest) {
    throw new Error(
      `ledger.json is version ${data.version}, written by a newer driver than this one (version ${newest}). Update claude-rollout to open it.`,
    )
  }

  return data.version
}

// A run as the events pair it.
interface PairedRun {
  run: string | null
  id: string
  role: Role
  step: 'write' | 'review' | null
  effort: string | null
  model: string | null
  startedAt: IsoTime | null
  endedAt: IsoTime | null
  seconds: number | null
  costUsd: number | null
  ok: boolean | null
  result: string | null
  error: string | null
  denials: number | null
  status: 'ok' | 'interrupted' | 'failed' | null
}

function newRun(event: RunEvent, role: Role, run: string | null): PairedRun {
  return {
    run,
    id: event.id,
    role,
    step: event.step ?? null,
    effort: event.effort ?? null,
    model: event.model ?? null,
    startedAt: event.at ?? null,
    endedAt: null,
    seconds: null,
    costUsd: null,
    ok: null,
    result: null,
    error: null,
    denials: null,
    status: null,
  }
}

function doneStatus(event: RunEvent): 'ok' | 'interrupted' | 'failed' {
  if (event.ok) {
    return 'ok'
  }

  return event.stopped ? 'interrupted' : 'failed'
}

function closeRun(run: PairedRun, event: RunEvent): void {
  run.step = run.step ?? event.step ?? null
  run.endedAt = event.at ?? null
  run.seconds = event.seconds ?? null
  run.costUsd = event.cost ?? 0
  run.ok = event.ok === true
  run.result = event.result ?? null
  run.error = event.error ?? null
  run.denials = event.denials ?? 0
  run.status = doneStatus(event)
}

// Pairs *-start and *-done events into runs. Events written before runs had
// ids carry only the log name on the start and nothing on the done, so those
// pair by PR and role instead. A run with no done was cut off: no run of an
// earlier driver is alive when a driver opens the ledger.
function pairedRuns(events: readonly RunEvent[]): PairedRun[] {
  const runs: PairedRun[] = []
  const open: PairedRun[] = []

  for (const event of events) {
    const match = RUN_EVENT.exec(event.kind ?? '')

    if (!match) {
      continue
    }

    // The pattern names roles only.
    const role = match[1] as Role
    const edge = match[2]

    if (edge === 'start') {
      const run = newRun(event, role, event.run ?? (event.log ? basename(event.log, '.jsonl') : null))
      runs.push(run)
      open.push(run)
      continue
    }

    const index = open.findLastIndex((run) => run.id === event.id && (event.run ? run.run === event.run : run.role === role))
    let run: PairedRun

    if (index === -1) {
      run = { ...newRun(event, role, event.run ?? null), effort: null, startedAt: null }
      runs.push(run)
    } else {
      run = open.splice(index, 1)[0]
    }

    closeRun(run, event)
  }

  for (const run of open) {
    run.status = 'interrupted'
  }

  return runs
}

// The records of the runs in the events, keyed by run name, as a version 2 ledger keeps them.
function versionTwoRuns(events: readonly RunEvent[]): Record<string, RunRecord> {
  const records: Record<string, RunRecord> = {}

  for (const run of pairedRuns(events)) {
    if (!run.run) {
      continue
    }

    // Logs from before reserveRunName could repeat a name. The later run wins, in its own place.
    delete records[run.run]
    records[run.run] = {
      id: run.id,
      role: run.role,
      step: run.step,
      reason: null,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      effort: run.effort,
      model: null,
      requestedModel: run.model,
      resume: null,
      log: `logs/${run.run}.jsonl`,
      ok: run.ok,
      result: run.result,
      costUsd: run.costUsd,
      seconds: run.seconds,
      awakeSeconds: null,
      denials: run.denials,
      stopped: run.status === 'interrupted',
      error: run.error,
    }
  }

  return records
}

// Each step is pure: it returns a new ledger and reads no file.
export const MIGRATIONS: readonly Step[] = [
  {
    from: 1,
    to: 2,
    // Old notes get no stamps, so the view keeps guessing those. The 2→3
    // step makes the guesses for blocks and escalations.
    apply(data, { events }) {
      const copy = structuredClone(data)
      const prs = Object.entries(copy.prs ?? {}).map(([id, entry]): [string, VersionTwoEntry] => [id, versionTwoWithDefaults(entry)])

      return { ...copy, version: 2, prs: Object.fromEntries(prs), runs: versionTwoRuns(events) }
    },
  },
  {
    from: 2,
    to: 3,
    apply(data, { events, briefs, at }) {
      const copy = structuredClone(data)
      const prs = Object.entries(copy.prs ?? {}).map(([id, entry]): [string, VersionThreeEntry] => [
        id,
        fromVersionTwo(versionTwoWithDefaults(entry), { id, briefWritten: briefs.has(id), runs: copy.runs, events, at }),
      ])

      return { ...copy, version: 3, prs: Object.fromEntries(prs) }
    },
  },
]

// The ledger of the version the last step gives. One that already is comes back as it is.
export function migrated(data: StoredLedger, { events, briefs, at }: StepInput): StoredLedger {
  const version = versionOf(data)
  let current = data

  for (const step of MIGRATIONS.filter((candidate) => candidate.from >= version)) {
    current = step.apply(current, { events, briefs, at })
  }

  return current
}

// Today's texts of a fix, as the events and fixReason keep them, to their codes.
const FIX_REASON_CODES: ReadonlyMap<string, FixReason> = new Map([
  ['verifier findings', 'verifier-findings'],
  ['CI is red', 'ci-red'],
  ['CI did not settle', 'ci-stalled'],
  ['rollout policy', 'policy'],
  ['out of scope', 'scope'],
  ['ready check', 'commands'],
  ['pre-verify check', 'commands'],
  ['code scanning', 'code-scanning'],
  ['report does not match GitHub', 'report-mismatch'],
  ['worktree not at the PR head', 'worktree'],
  ['rebase conflict', 'rebase-conflict'],
  ['answer from the maintainer', 'maintainer-note'],
  ['request from the maintainer', 'maintainer-note'],
  ['maintainer review', 'maintainer-review'],
  ['answer from the delegate', 'delegate-answer'],
  ['request from the delegate', 'delegate-answer'],
  ['retry', 'retry'],
])

// An older driver named every fix of the merge gate "merge gate". These name
// the cause by the verdict's code.
const GATE_FIX_REASONS: ReadonlyMap<string, FixReason> = new Map([
  ['policy-violations', 'policy'],
  ['ci-red', 'ci-red'],
])

// Any other text, an older driver's or a fixture's, counts as the verifier's
// findings. The gate code counts only beside "merge gate".
function fixReasonCode(reason: string | null | undefined, gateCode: string | null = null): FixReason {
  if (reason === 'merge gate') {
    return GATE_FIX_REASONS.get(gateCode ?? '') ?? 'verifier-findings'
  }

  return FIX_REASON_CODES.get(reason ?? '') ?? 'verifier-findings'
}

// The question of a needs-you status that asks one.
function statusQuestion(status: DeepReadonly<VersionThreeStatus> | null): DeepReadonly<Question> | null {
  if (status?.kind !== 'needs-you') {
    return null
  }

  if (status.code === 'brief-questions' || status.code === 'decision' || status.code === 'obstacle') {
    return status.question
  }

  return null
}

// A write that keeps the stage, the kind and the code keeps the time the
// status began, and only updates its data.
function writeVersionThree<At extends OpenStage>(
  entry: VersionThreeEntry,
  stage: At,
  status: Unstamped<VersionThreeStatusAt<At>>,
  since: IsoTime,
): void {
  const current = entry.status
  const { kind, code } = status as Unstamped<VersionThreeStatus>
  const kept = entry.stage === stage && current?.kind === kind && current.code === code

  entry.stage = stage
  entry.status = { ...status, since: kept ? current.since : since } as VersionThreeStatus
}

// Only implement owes a fix, and a fix other than no-report replaced or used
// the one a cut-off implement run left.
function placeVersionThree<At extends OpenStage>(
  entry: VersionThreeEntry,
  stage: At,
  status: Unstamped<VersionThreeStatusAt<At>>,
  { since, fix = null }: { since: IsoTime; fix?: VersionThreeFix | null },
): void {
  writeVersionThree(entry, stage, status, since)
  entry.fix = stage === 'implement' ? fix : null

  if (entry.fix?.reason !== 'no-report') {
    entry.implementCutOff = false
  }
}

// A PR with nothing else to wait for on brief, implement and verify waits out
// its back-off, then waits for a slot.
function restingVersionThree(entry: VersionThreeEntry, at: IsoTime): Resting {
  if (entry.retryAfter && Date.parse(entry.retryAfter) > Date.parse(at)) {
    return { kind: 'waiting', code: 'backoff', until: entry.retryAfter, failures: entry.failStreak ?? 0 }
  }

  return SLOT
}

function noReport(at: IsoTime): VersionThreeFix {
  return { reason: 'no-report', note: '', since: at }
}

function claimWait(sha: string | null): Unstamped<WaitingAt<'ci'>> {
  return { kind: 'waiting', code: 'ci', sha: sha ?? '', missing: [], pending: [] }
}

function parkedReport(entry: VersionThreeEntry): boolean {
  return entry.reportUnchecked && Boolean(entry.ready)
}

function questionOf(blocked: Blocked): Question {
  const known = listed(QUESTION_KINDS, blocked.kind)

  return {
    kind: known ? (blocked.kind as QuestionKind) : 'unknown',
    text: blocked.question ?? '',
    evidence: blocked.evidence ?? '',
    run: blocked.run ?? null,
    delegate: null,
  }
}

function gateBlockCode(code: string | null | undefined): GateBlockCode | null {
  return listed(GATE_BLOCK_CODES, code) ? (code as GateBlockCode) : null
}

interface Block {
  since: IsoTime
  fix: VersionThreeFix | null
  closedOn: Exclude<OpenStage, 'brief'>
  gateBlock: Omit<VersionThreeNeedsYou['gate-blocked'], 'code'>
}

function placeBlockVersionThree(entry: VersionThreeEntry, blocked: Blocked, { since, fix, closedOn, gateBlock }: Block): void {
  if (blocked.kind === 'brief-questions') {
    placeVersionThree(entry, 'brief', { kind: 'needs-you', code: 'brief-questions', question: questionOf(blocked) }, { since })
  } else if (blocked.kind === 'closed') {
    placeVersionThree(entry, closedOn, { kind: 'needs-you', code: 'closed' }, { since, fix })
  } else if (blocked.kind === 'gate') {
    placeVersionThree(entry, 'merge', { kind: 'needs-you', code: 'gate-blocked', ...gateBlock }, { since })
  } else if (blocked.kind === 'code-scanning' && !blocked.run) {
    const alerts = (blocked.evidence ?? '').split('\n').filter(Boolean)

    placeVersionThree(
      entry,
      entry.verified ? 'merge' : 'pre-verify',
      { kind: 'needs-you', code: 'code-scanning-alerts', alerts },
      { since },
    )
  } else if (listed(OBSTACLE_KINDS, blocked.kind)) {
    placeVersionThree(entry, 'implement', { kind: 'needs-you', code: 'obstacle', question: questionOf(blocked) }, { since, fix })
  } else {
    placeVersionThree(entry, 'implement', { kind: 'needs-you', code: 'decision', question: questionOf(blocked) }, { since, fix })
  }
}

// What a verdict's status reads beside the verdict: only what the stored verdict kept.
interface VerdictFacts {
  head: string
  depsPending: string[]
  missing: string[]
  pending: string[]
  baseSha: string
  failing: string[]
}

type VerdictStatus = (verdict: StoredVerdict, facts: VerdictFacts) => Unstamped<MergeStatus>

// The verdicts that keep a PR on merge. A merge, a rebase, a fix and a block
// move it on, and merged-on-github waits for the next sync.
const VERDICT_STATUSES: ReadonlyMap<string, VerdictStatus> = new Map<string, VerdictStatus>([
  ['held', () => HELD_PR],
  ['deps-pending', (_, facts) => ({ kind: 'waiting', code: 'dependencies', on: facts.depsPending })],
  ['ci-pending', (_, facts) => ({ kind: 'waiting', code: 'ci', sha: facts.head, missing: facts.missing, pending: facts.pending })],
  ['base-red', (_, facts) => ({ kind: 'waiting', code: 'base-red', sha: facts.baseSha, failing: facts.failing })],
  ['base-pending', (_, facts) => ({ kind: 'waiting', code: 'base-pending', sha: facts.baseSha })],
  ['mergeable-unknown', () => ({ kind: 'waiting', code: 'mergeable-unknown' })],
  ['github-merge-state', (verdict) => ({ kind: 'waiting', code: 'github-merge-state', mergeState: verdict.mergeState ?? '' })],
  ['code-scanning', (_, facts) => ({ kind: 'waiting', code: 'code-scanning-pending', sha: facts.head })],
  ['queued', (verdict) => ({ kind: 'waiting', code: 'queued', after: verdict.after ?? 0 })],
  ['awaiting-inbox-approval', () => ({ kind: 'needs-you', code: 'approve' })],
  ['awaiting-github-review', () => ({ kind: 'needs-you', code: 'review', stale: false })],
  ['stale-github-review', () => ({ kind: 'needs-you', code: 'review', stale: true })],
  ['changes-requested', () => ({ kind: 'needs-you', code: 'changes-requested' })],
  ['github-blocked', () => ({ kind: 'needs-you', code: 'github-blocked' })],
  ['merge-refused', (verdict) => ({ kind: 'needs-you', code: 'merge-refused', error: verdict.reasons?.[0] ?? '' })],
])

// Null for a verdict with no status of its own.
function verdictStatus(verdict: StoredVerdict, facts: VerdictFacts): Unstamped<MergeStatus> | null {
  if (verdict.action === 'ready') {
    return { kind: 'needs-you', code: 'merge-by-hand', mergeState: verdict.mergeState ?? '' }
  }

  const status = verdict.action === 'wait' ? VERDICT_STATUSES.get(verdict.code) : undefined

  return status ? status(verdict, facts) : null
}

// What a stored verdict kept of its facts. It never kept the base's sha or the lists.
function storedFacts(verdict: StoredVerdict): VerdictFacts {
  return { head: verdict.sha ?? '', depsPending: [], missing: [], pending: [], baseSha: '', failing: [] }
}

// Whether the stored verdict speaks for the current verification, as currentGate in judge.mjs decides.
function currentVerdict(entry: VersionThreeEntry): boolean {
  const gate = entry.gate
  const verified = entry.verified

  return Boolean(gate?.at && verified?.at && Date.parse(gate.at) >= Date.parse(verified.at))
}

// Decision 37: on merge, the stored verdict for the current verification
// decides, else the PR waits for the gate. A stored held counts only while
// the PR is held, and a hold turns a waiting result into held.
function storedRuleVersionThree(entry: VersionThreeEntry, at: IsoTime): { status: Unstamped<MergeStatus>; since: IsoTime } {
  const gate = entry.gate
  const counts = gate && currentVerdict(entry) && (gate.code !== 'held' || entry.hold)
  const stored = counts ? verdictStatus(gate, storedFacts(gate)) : null
  const result = stored && gate?.at ? { status: stored, since: gate.at } : { status: GATE_PENDING, since: entry.verified?.at ?? at }

  if (entry.hold && result.status.kind === 'waiting') {
    return { status: HELD_PR, since: result.since }
  }

  return result
}

// The roles whose report can ask a question.
const ASKING_ROLES = ['brief', 'implement', 'fix'] as const satisfies readonly Role[]

interface MigrationContext {
  id: string
  briefWritten: boolean
  runs: Record<string, StoredRun> | null | undefined
  events: readonly (StoredEvent | string)[]
  at: IsoTime
}

const RUNNING_STATES: Record<RunningCode, VersionTwoState> = {
  'brief-write': 'briefing',
  'brief-review': 'briefing',
  implement: 'implementing',
  fix: 'fixing',
  verify: 'verifying',
  commands: 'ready_claimed',
  merge: 'verified',
  delegate: 'blocked',
}

const NEEDS_YOU_STATES: Record<NeedsYouCode, VersionTwoState> = {
  'brief-questions': 'blocked',
  decision: 'blocked',
  obstacle: 'blocked',
  dispute: 'escalated',
  'attempts-exhausted': 'escalated',
  errors: 'escalated',
  closed: 'blocked',
  'code-scanning-alerts': 'blocked',
  approve: 'verified',
  review: 'verified',
  'changes-requested': 'verified',
  'merge-by-hand': 'verified',
  'github-blocked': 'verified',
  'merge-refused': 'verified',
  'gate-blocked': 'blocked',
}

// A cut-off fix run and an owed fix both wait on implement with a fix. Only the reason tells them apart.
function implementWaiting(entry: EntryView): VersionTwoState {
  if (entry.fix?.reason === 'no-report') {
    return 'interrupted'
  }

  return entry.fix ? 'needs_fix' : 'pending'
}

const WAITING_STATES: Record<OpenStage, (entry: EntryView) => VersionTwoState> = {
  brief: () => 'pending',
  implement: implementWaiting,
  // A parked READY report waits for GitHub, under a hold too.
  'pre-verify': (entry) => (entry.reportUnchecked ? 'interrupted' : 'ready_claimed'),
  verify: () => 'interrupted',
  merge: () => 'verified',
}

// The version 2 state of an entry, from its stage, status and fix.
export function stateOf(entry: EntryView): VersionTwoState {
  const { stage, status } = entry

  if (stage === 'merged') {
    return 'merged'
  }

  if (status?.kind === 'running') {
    return RUNNING_STATES[status.code]
  }

  if (status?.kind === 'needs-you') {
    return NEEDS_YOU_STATES[status.code]
  }

  return WAITING_STATES[stage](entry)
}

// A hold from before holds had an author is the maintainer's.
function holdOf(held: Partial<Hold> | null | undefined): Hold | null {
  if (!held) {
    return null
  }

  return { at: held.at ?? '', by: held.by ?? 'maintainer', reason: held.reason ?? null }
}

function sameHold(hold: Hold | null | undefined, held: Partial<Hold> | null | undefined): boolean {
  const expected = holdOf(held)

  if (!hold || !expected) {
    return !hold && !expected
  }

  return hold.at === expected.at && hold.by === expected.by && hold.reason === expected.reason
}

// The PR's last run of a role, by start.
function lastRun(context: MigrationContext, role: Role): { name: string; record: StoredRun } | null {
  let last: { name: string; record: StoredRun } | null = null

  for (const [name, record] of Object.entries(context.runs ?? {})) {
    const later = !last || (record.startedAt ?? '') >= (last.record.startedAt ?? '')

    if (record.id === context.id && record.role === role && later) {
      last = { name, record }
    }
  }

  return last
}

function lastRunName(context: MigrationContext, role: Role): string {
  return lastRun(context, role)?.name ?? ''
}

// A held PR waits for its release, whatever else it waits for.
function heldOr<Waiting>(entry: VersionThreeEntry, status: Waiting): Waiting | typeof HELD_PR {
  return entry.hold ? HELD_PR : status
}

function waitingIn(entry: VersionThreeEntry, at: IsoTime): Resting | typeof HELD_PR {
  return heldOr(entry, restingVersionThree(entry, at))
}

// The fix a needs_fix or a fix escalation owes. A fix is never owed for a cut-off run.
function owedFix(entry: VersionThreeEntry, at: IsoTime): VersionThreeFix {
  return { reason: fixReasonCode(entry.fixReason, entry.gate?.code), note: entry.fixNote ?? '', since: at }
}

function fillBriefing(entry: MigratingEntry, context: MigrationContext): void {
  const last = lastRun(context, 'brief')
  const code = last?.record.step === 'review' ? 'brief-review' : 'brief-write'

  placeVersionThree(entry, 'brief', { kind: 'running', code, run: last?.name ?? '' }, { since: context.at })
}

function fillFixing(entry: MigratingEntry, context: MigrationContext): void {
  const reason = entry.fixReason ? fixReasonCode(entry.fixReason, entry.gate?.code) : 'no-report'
  const fix = { reason, note: entry.fixNote ?? '', since: context.at }

  placeVersionThree(
    entry,
    'implement',
    { kind: 'running', code: 'fix', reason, run: lastRunName(context, 'fix') },
    { since: context.at, fix },
  )
}

function closedStage(entry: VersionThreeEntry): Exclude<OpenStage, 'brief'> {
  if (entry.verified) {
    return 'merge'
  }

  return entry.claimedSha ? 'pre-verify' : 'implement'
}

function storedBlock(entry: MigratingEntry): Blocked {
  const blocked = entry.blocked ?? {}

  return { kind: blocked.kind ?? 'unknown', question: blocked.question ?? '', evidence: blocked.evidence ?? '', run: blocked.run ?? null }
}

function fillBlocked(entry: MigratingEntry, { at }: MigrationContext): void {
  const blocked = storedBlock(entry)
  const stored = gateBlockCode(entry.gate?.code) ? entry.gate : null

  placeBlockVersionThree(entry, blocked, {
    since: at,
    fix: null,
    closedOn: closedStage(entry),
    gateBlock: { gate: gateBlockCode(stored?.code) ?? 'no-pr', reasons: stored?.reasons ?? [blocked.question] },
  })
}

// Where an escalation for errors waits: as far as the PR got.
function errorStage(entry: VersionThreeEntry, written: boolean): OpenStage {
  if (entry.verified) {
    return 'merge'
  }

  if (entry.claimedSha || parkedReport(entry)) {
    return 'pre-verify'
  }

  return entry.pr || entry.sessionId || written ? 'implement' : 'brief'
}

function fillEscalated(entry: MigratingEntry, context: MigrationContext): void {
  const { at } = context
  // As escalateExhausted spelled it in version 2.
  const role = BUDGET_ROLES.find((name) => entry.escalation === `${name} attempts exhausted`)

  if (role) {
    const limit = entry.attempts?.[role] ?? 0
    const fix = role === 'fix' ? owedFix(entry, at) : null

    placeVersionThree(entry, ROLE_STAGES[role], { kind: 'needs-you', code: 'attempts-exhausted', role, limit }, { since: at, fix })
  } else if (entry.escalation === DISPUTE) {
    placeVersionThree(entry, 'verify', { kind: 'needs-you', code: 'dispute', findings: [], text: entry.lastError ?? '' }, { since: at })
  } else {
    const status = { kind: 'needs-you', code: 'errors', error: entry.lastError ?? '', count: entry.tickErrors ?? 0 } as const

    placeVersionThree(entry, errorStage(entry, context.briefWritten), status, { since: at })
  }
}

function fillInterrupted(entry: MigratingEntry, { at }: MigrationContext): void {
  if (entry.interruptedRole === 'verify' && entry.claimedSha) {
    placeVersionThree(entry, 'verify', waitingIn(entry, at), { since: at })
  } else if (parkedReport(entry)) {
    placeVersionThree(entry, 'pre-verify', heldOr(entry, GITHUB), { since: at })
  } else {
    placeVersionThree(entry, 'implement', waitingIn(entry, at), { since: at, fix: noReport(at) })
  }
}

function fillMerged(entry: MigratingEntry): void {
  entry.stage = 'merged'
  entry.status = null
  entry.fix = null
}

// Each row gives back its own state through stateOf. A waiting status names
// no more than the ledger knows: the next advance writes what the PR waits for.
const FILLS: Record<VersionTwoState, (entry: MigratingEntry, context: MigrationContext) => void> = {
  pending: (entry, context) =>
    placeVersionThree(entry, context.briefWritten ? 'implement' : 'brief', waitingIn(entry, context.at), { since: context.at }),
  briefing: fillBriefing,
  implementing: (entry, context) =>
    placeVersionThree(
      entry,
      'implement',
      { kind: 'running', code: 'implement', run: lastRunName(context, 'implement') },
      { since: context.at },
    ),
  fixing: fillFixing,
  needs_fix: (entry, { at }) => placeVersionThree(entry, 'implement', waitingIn(entry, at), { since: at, fix: owedFix(entry, at) }),
  ready_claimed: (entry, { at }) => placeVersionThree(entry, 'pre-verify', heldOr(entry, claimWait(entry.claimedSha)), { since: at }),
  verifying: (entry, context) => {
    const status = { kind: 'running', code: 'verify', sha: entry.claimedSha ?? '', run: lastRunName(context, 'verify') } as const

    placeVersionThree(entry, 'verify', status, { since: context.at })
  },
  verified: (entry, { at }) => {
    const { status, since } = storedRuleVersionThree(entry, at)

    placeVersionThree(entry, 'merge', status, { since })
  },
  blocked: fillBlocked,
  escalated: fillEscalated,
  interrupted: fillInterrupted,
  merged: fillMerged,
}

// A version 2 driver of this kind already wrote a stage, a status, a fix
// and a hold. They count while they still agree with its state and held.
function filled(entry: MigratingEntry): boolean {
  return Boolean(entry.stage) && stateOf(entry) === entry.state && sameHold(entry.hold, entry.held)
}

// The last run of the PR, in the order of the records, that ended at or
// before `before`, or at all with no `before`.
function endedRun(context: MigrationContext, roles: (role: Role) => boolean, before: IsoTime | undefined): string | null {
  let found: string | null = null

  for (const [name, record] of Object.entries(context.runs ?? {})) {
    const ended = Boolean(record.endedAt) && (!before || Date.parse(record.endedAt ?? '') <= Date.parse(before))

    if (record.id === context.id && roles(record.role) && ended) {
      found = name
    }
  }

  return found
}

function lastEventAt(context: MigrationContext, kind: VersionTwoState): IsoTime | undefined {
  const events = context.events.filter((event): event is StoredEvent => typeof event === 'object' && event !== null)

  return events.findLast((event) => event.id === context.id && event.kind === kind)?.at
}

// Version 2 stamped no block or escalation of an older driver, so the view
// guessed since when it waits and which run asked. The guesses are made once
// here, from the events and the run records.
function stampAsked(entry: MigratingEntry, context: MigrationContext): void {
  const status = entry.status

  if (status?.kind !== 'needs-you') {
    return
  }

  const question = statusQuestion(status)
  const escalation = listed(ESCALATION_CODES, status.code)

  if (!question && !escalation) {
    return
  }

  const eventAt = lastEventAt(context, question ? 'blocked' : 'escalated')
  const stamped = escalation ? entry.escalatedAt : null
  const since = stamped ?? eventAt ?? status.since

  if (question) {
    const blocked = entry.blocked
    const run =
      blocked && Object.hasOwn(blocked, 'run') ? (blocked.run ?? null) : endedRun(context, (role) => listed(ASKING_ROLES, role), eventAt)

    entry.status = { ...status, since, question: { ...question, run } } as VersionThreeStatus
    return
  }

  entry.status = { ...status, since }

  if (!stamped) {
    entry.escalationRun = endedRun(context, (role) => role !== 'delegate', eventAt)
  }
}

// The entry of a ledger version 2, in place, as version 3 stores it. A stage,
// status, fix and hold that agree with the stored state and held stay.
// Otherwise they are filled from the fields version 3 removed, which then go.
export function fromVersionTwo(stored: VersionTwoEntry, context: MigrationContext): VersionThreeEntry {
  const entry = stored as unknown as MigratingEntry

  entry.reportUnchecked = entry.interruptedRole === 'report'
  entry.implementCutOff = entry.interruptedRole === 'implement'

  if (!filled(entry)) {
    const fill = FILLS[entry.state] ?? FILLS.pending

    entry.hold = holdOf(entry.held)
    fill(entry, context)
  }

  const running = entry.status?.kind === 'running' && entry.status.code === 'delegate'

  entry.delegate = { ...entry.delegate, question: running && entry.blocked ? questionOf(storedBlock(entry)) : null }
  stampAsked(entry, context)

  const removed: Partial<VersionTwoFields> = entry

  delete removed.state
  delete removed.interruptedRole
  delete removed.blocked
  delete removed.escalation
  delete removed.escalatedAt
  delete removed.held

  return entry
}
