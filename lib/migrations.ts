// Every step that migrates a ledger, and the chain that runs them. A step is frozen: it types the versions it reads and
// writes itself and shares no code with the live writer, so no later change of the driver changes what it writes.

import { basename } from 'node:path'
import { GATE_BLOCK_CODES, QUESTION_KINDS, ROLES } from './state.ts'
import type {
  Actor,
  Approval,
  Backoff,
  Brief,
  BudgetRole,
  Channel,
  Claim,
  CommandRecord,
  CommitStamp,
  DeepReadonly,
  DelegateAnswer,
  DelegateRecord,
  Feedback,
  Finding,
  Findings,
  FixReason,
  GateBlockCode,
  GateVerdict,
  GitHubLogin,
  HandledFeedback,
  Head,
  Hold,
  IsoTime,
  Labels,
  NeedsYouCode,
  NoteRecord,
  Notes,
  Notified,
  OpenStage,
  Patch,
  Question,
  QuestionKind,
  ReadyReport,
  Review,
  ReviewMemory,
  Role,
  RunningCode,
  RunRecord,
  STAGE_STATUSES,
  Session,
  Stage,
  StatusKind,
  Subset,
  TraceRecord,
  VerdictRecord,
  Verification,
  VerifyCriterion,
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
  // A verdict from before the gate named its verdicts has none.
  code?: string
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

// A ledger as JSON.parse gives it, of any version. A step passes the members it does not read through as they are,
// and types the entries of the version it reads.
interface StoredLedger {
  version?: unknown
  prs?: Record<string, unknown>
  runs?: Record<string, StoredRun> | null
  [member: string]: unknown
}

// The entries of a ledger of version 1 or 2.
function storedPrs(data: StoredLedger): Record<string, StoredEntry> {
  return (data.prs ?? {}) as Record<string, StoredEntry>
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
    // Old notes get no stamps here: the 3→4 step guesses their runs. The 2→3
    // step makes the guesses for blocks and escalations.
    apply(data, { events }) {
      const copy = structuredClone(data)
      const prs = Object.entries(storedPrs(copy)).map(([id, entry]): [string, VersionTwoEntry] => [id, versionTwoWithDefaults(entry)])

      return { ...copy, version: 2, prs: Object.fromEntries(prs), runs: versionTwoRuns(events) }
    },
  },
  {
    from: 2,
    to: 3,
    apply(data, { events, briefs, at }) {
      const copy = structuredClone(data)
      const prs = Object.entries(storedPrs(copy)).map(([id, entry]): [string, VersionThreeEntry] => [
        id,
        fromVersionTwo(versionTwoWithDefaults(entry), { id, briefWritten: briefs.has(id), runs: copy.runs, events, at }),
      ])

      return { ...copy, version: 3, prs: Object.fromEntries(prs) }
    },
  },
  {
    from: 3,
    to: 4,
    apply(data) {
      const copy = structuredClone(data)
      const prs = Object.entries(versionThreePrs(copy)).map(([id, entry]): [string, VersionFourEntry] => [
        id,
        fromVersionThree(entry, { id, runs: copy.runs }),
      ])

      return { ...copy, version: 4, prs: Object.fromEntries(prs) }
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

  const status = verdict.action === 'wait' && verdict.code !== undefined ? VERDICT_STATUSES.get(verdict.code) : undefined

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

// What a guess of a run reads: the PR's id and the ledger's run records.
type RunContext = Pick<MigrationContext, 'id' | 'runs'>

// The last run of the PR, in the order of the records, that ended at or
// before `before`, or at all with no `before`.
function endedRun(context: RunContext, roles: (role: Role) => boolean, before: IsoTime | undefined): string | null {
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

// What version 4 adds to the running delegate: `asked` is the question it works on.
interface VersionFourRunning extends VersionThreeRunning {
  delegate: { code: 'delegate'; question: QuestionKind; asked: Question | null }
}

// What version 4 adds to four needs-you codes. `run` is the run that escalated, `note` the fix note that waits for
// the ruling, and `from` the needs-you status a close replaced, which the reopen brings back.
interface VersionFourNeedsYou extends VersionThreeNeedsYou {
  dispute: { code: 'dispute'; findings: string[]; text: string; run: string | null; note: string }
  'attempts-exhausted': { code: 'attempts-exhausted'; role: BudgetRole; limit: number; run: string | null }
  errors: { code: 'errors'; error: string; count: number; run: string | null }
  closed: { code: 'closed'; from: VersionFourStatus | null }
}

type RunningFour<Code extends RunningCode> = Code extends OwnWork
  ? VersionFourRunning[Code] & Since<'running'>
  : VersionFourRunning[Code] & Since<'running'> & { run: string }
type NeedsYouFour<Code extends NeedsYouCode> = VersionFourNeedsYou[Code] & Since<'needs-you'>

type VersionFourStatusAt<At extends OpenStage> =
  RunningFour<CodesAt<At, 'running'>> | WaitingAt<CodesAt<At, 'waiting'>> | NeedsYouFour<CodesAt<At, 'needs-you'>>

type VersionFourStatus = VersionFourStatusAt<OpenStage>

interface VersionFourFix {
  reason: FixReason
  // The reason in words, as the fix prompt gives it. Empty for a no-report fix.
  text: string
  note: string
  since: IsoTime
  // The cut-off run was the first implement run, so with no session the next run is implement again.
  firstRun: boolean
}

// `by` and `at` are null on a merge an older driver recorded with only its commit.
interface VersionFourMerged {
  by: Subset<Actor, 'driver' | 'github'> | null
  at: IsoTime | null
  sha: string | null
  from: OpenStage | null
  verified: boolean | null
}

// What every version 4 entry carries, in the order the step writes it.
interface VersionFourBase<At extends Stage> {
  stage: At
  attempts: Record<BudgetRole, number>
  refunds: number
  backoff: Backoff
  tickErrors: number
  hold: Hold | null
  costUsd: number
  lastError: string | null
  modelRaised: boolean
  notified: Notified
  notes: Notes
  delegate: DelegateRecord
  verdicts: VerdictRecord[]
  commandsCleanup: string | null
  brief: Brief
  author: GitHubLogin | null
  labels: Labels
  feedback: Feedback
  review: Review | null
  reviewMemory: ReviewMemory | null
  trace: TraceRecord | null
  session: Session | null
  report: ReadyReport | null
  reportUnchecked: boolean
  findings: Findings | null
  patch: Patch | null
  approval: Approval | null
  gate: GateVerdict | null
  claim: Claim | null
}

// The brief stage owns nothing. A v3 driver sends a PR that has a number back to brief on a BLOCKED report of kind
// brief-questions, so the number stays.
interface VersionFourBriefEntry extends VersionFourBase<'brief'> {
  status: VersionFourStatusAt<'brief'>
  pr: number | null
}

interface VersionFourImplementEntry extends VersionFourBase<'implement'> {
  status: VersionFourStatusAt<'implement'>
  pr: number | null
  fix: VersionFourFix | null
}

// A v3 driver parks a first READY report while GitHub is down, before the claim check sets the PR number.
interface VersionFourPreVerifyEntry extends VersionFourBase<'pre-verify'> {
  status: VersionFourStatusAt<'pre-verify'>
  pr: number | null
}

interface VersionFourVerifyEntry extends VersionFourBase<'verify'> {
  status: VersionFourStatusAt<'verify'>
  pr: number
}

interface VersionFourMergeEntry extends VersionFourBase<'merge'> {
  status: VersionFourStatusAt<'merge'>
  pr: number
  verification: Verification | null
}

interface VersionFourMergedEntry extends VersionFourBase<'merged'> {
  status: null
  pr: number | null
  verification: Verification | null
  merged: VersionFourMerged | null
}

type VersionFourEntry =
  | VersionFourBriefEntry
  | VersionFourImplementEntry
  | VersionFourPreVerifyEntry
  | VersionFourVerifyEntry
  | VersionFourMergeEntry
  | VersionFourMergedEntry

// A version 3 entry as stored. Any member beside the stage and the status may be missing, and so may each member
// of attempts and delegate.
type StoredVersionThree = Placement<Stage> &
  Partial<Omit<VersionThreeFields, 'attempts' | 'delegate'>> & {
    attempts?: Partial<VersionThreeFields['attempts']>
    delegate?: Partial<VersionThreeFields['delegate']>
  }

// What the five codes that gain members take from the rest of the entry.
interface StatusSources {
  run: string | null
  note: string
  from: VersionThreeStatus | null
  asked: Question | null
}

// The roles whose run reads the notes: each starts or resumes a writing session.
const NOTE_READERS = ['brief', 'implement', 'fix'] as const satisfies readonly Role[]

function askedStatus(status: RunningAt<'delegate'>, sources: StatusSources): RunningFour<'delegate'> {
  return { ...status, asked: sources.asked }
}

function disputeStatus(status: NeedsYouAt<'dispute'>, sources: StatusSources): NeedsYouFour<'dispute'> {
  return { ...status, run: sources.run, note: sources.note }
}

// Generic, so a stage with errors and no attempts-exhausted gets back the code it gave.
function escalatedStatus<Escalation extends NeedsYouAt<'attempts-exhausted' | 'errors'>>(
  status: Escalation,
  sources: StatusSources,
): Escalation & { run: string | null } {
  return { ...status, run: sources.run }
}

// The status a close replaced comes back on the reopen, so it gains its members as any other status does.
function closedStatus(status: NeedsYouAt<'closed'>, sources: StatusSources): NeedsYouFour<'closed'> {
  return { ...status, from: sources.from ? anyStatusFour(sources.from, { ...sources, from: null }) : null }
}

function anyStatusFour(status: VersionThreeStatus, sources: StatusSources): VersionFourStatus {
  switch (status.code) {
    case 'delegate':
      return askedStatus(status, sources)
    case 'dispute':
      return disputeStatus(status, sources)
    case 'attempts-exhausted':
    case 'errors':
      return escalatedStatus(status, sources)
    case 'closed':
      return closedStatus(status, sources)
    default:
      return status
  }
}

// One function per stage, so tsc checks that each status stays one of its stage's codes.
function briefStatusFour(status: VersionThreeStatusAt<'brief'>, sources: StatusSources): VersionFourStatusAt<'brief'> {
  switch (status.code) {
    case 'delegate':
      return askedStatus(status, sources)
    case 'attempts-exhausted':
    case 'errors':
      return escalatedStatus(status, sources)
    default:
      return status
  }
}

function implementStatusFour(status: VersionThreeStatusAt<'implement'>, sources: StatusSources): VersionFourStatusAt<'implement'> {
  switch (status.code) {
    case 'delegate':
      return askedStatus(status, sources)
    case 'attempts-exhausted':
    case 'errors':
      return escalatedStatus(status, sources)
    case 'closed':
      return closedStatus(status, sources)
    default:
      return status
  }
}

function preVerifyStatusFour(status: VersionThreeStatusAt<'pre-verify'>, sources: StatusSources): VersionFourStatusAt<'pre-verify'> {
  switch (status.code) {
    case 'errors':
      return escalatedStatus(status, sources)
    case 'closed':
      return closedStatus(status, sources)
    default:
      return status
  }
}

function verifyStatusFour(status: VersionThreeStatusAt<'verify'>, sources: StatusSources): VersionFourStatusAt<'verify'> {
  switch (status.code) {
    case 'dispute':
      return disputeStatus(status, sources)
    case 'attempts-exhausted':
    case 'errors':
      return escalatedStatus(status, sources)
    case 'closed':
      return closedStatus(status, sources)
    default:
      return status
  }
}

function mergeStatusFour(status: VersionThreeStatusAt<'merge'>, sources: StatusSources): VersionFourStatusAt<'merge'> {
  switch (status.code) {
    case 'errors':
      return escalatedStatus(status, sources)
    case 'closed':
      return closedStatus(status, sources)
    default:
      return status
  }
}

function sourcesOf(entry: StoredVersionThree): StatusSources {
  return {
    run: entry.escalationRun ?? null,
    note: entry.fixNote ?? '',
    from: entry.closedFrom ?? null,
    asked: entry.delegate?.question ?? null,
  }
}

// No v3 driver leaves a PR without a number from verify on, so the stored value already is the one the stage's type names.
function storedPr(pr: number | null | undefined): number {
  return (pr ?? null) as number
}

function attemptsOf(entry: StoredVersionThree): Record<BudgetRole, number> {
  const attempts = entry.attempts ?? {}

  return { implement: attempts.implement ?? 0, fix: attempts.fix ?? 0, verify: attempts.verify ?? 0, brief: attempts.brief ?? 0 }
}

function notifiedOf(entry: StoredVersionThree): Notified {
  const notified = entry.notified ?? {}

  return {
    gateChecks: notified.gateChecks ?? null,
    codeScanningUnavailable: notified.codeScanningUnavailable ?? false,
    codeScanningWait: notified.codeScanningWait ?? null,
    approval: notified.approval ?? null,
    githubBlocked: notified.githubBlocked ?? null,
    ready: notified.ready ?? null,
    wouldMerge: notified.wouldMerge ?? null,
  }
}

// Before version 4 the view guessed the run that read a note an older driver recorded with no run: the PR's first
// brief, implement or fix run that started at or after the note. The board showed that run, so the step keeps the same one.
function guessedRun(note: StoredNote, context: RunContext): string | null {
  const noted = Date.parse(note.at)

  for (const [name, record] of Object.entries(context.runs ?? {})) {
    const reader = record.id === context.id && listed(NOTE_READERS, record.role)

    if (reader && record.startedAt && Date.parse(record.startedAt) >= noted) {
      return name
    }
  }

  return null
}

// Only the note command records a note, so every record came in through the inbox.
function noteRecord(note: StoredNote, context: RunContext): NoteRecord {
  return {
    at: note.at,
    by: note.by,
    channel: 'inbox',
    text: note.text,
    answers: note.kind ? { kind: note.kind, question: note.question ?? null } : null,
    run: Object.hasOwn(note, 'run') ? (note.run ?? null) : guessedRun(note, context),
  }
}

function delegateOf(entry: StoredVersionThree): DelegateRecord {
  const delegate = entry.delegate ?? {}

  return {
    runs: delegate.runs ?? 0,
    lastQuestion: delegate.lastQuestion ?? null,
    limitNotified: delegate.limitNotified ?? false,
    // Only a delegate run writes an answer, in the shape state.ts gives it.
    answers: (delegate.answers ?? []) as DelegateAnswer[],
  }
}

// Ledgers from before the verdict history hold only the latest verdict.
function verdictsOf(entry: StoredVersionThree): VerdictRecord[] {
  if (entry.verdicts && entry.verdicts.length > 0) {
    return entry.verdicts
  }

  return entry.verdict ? [entry.verdict] : []
}

function sessionOf(entry: StoredVersionThree): Session | null {
  if (entry.sessionId == null) {
    return null
  }

  return { id: entry.sessionId, costUsd: entry.sessionCostUsd ?? 0 }
}

function patchOf(entry: StoredVersionThree): Patch | null {
  if (entry.patchSince == null) {
    return null
  }

  return { id: entry.patchSinceId ?? null, since: entry.patchSince }
}

function approvalOf(entry: StoredVersionThree): Approval | null {
  const approved = entry.approved

  if (!approved) {
    return null
  }

  return {
    sha: approved.sha,
    at: approved.at,
    patchId: approved.patchId ?? null,
    channel: approved.channel ?? null,
    by: approved.by ?? null,
    review: approved.review ?? null,
    reviewError: approved.reviewError ?? null,
  }
}

function gateOf(entry: StoredVersionThree): GateVerdict | null {
  const gate = entry.gate

  if (!gate) {
    return null
  }

  return {
    action: gate.action,
    code: gate.code ?? null,
    reasons: gate.reasons ?? [],
    mergeState: gate.mergeState ?? null,
    sha: gate.sha ?? null,
    at: gate.at ?? null,
    after: gate.after ?? null,
  }
}

// Only the claim check of a claimed head writes the claim's members, so without a claimed head they say nothing.
function claimOf(entry: StoredVersionThree): Claim | null {
  if (entry.claimedSha == null) {
    return null
  }

  return {
    sha: entry.claimedSha,
    at: entry.claimedAt ?? null,
    ciPendingSince: entry.ciPendingSince ?? null,
    outOfScope: entry.outOfScope ?? [],
    workflowFiles: entry.workflowFiles ?? [],
    // The claim check stores the criteria of the manifest and of the catalog, as state.ts types them.
    criteria: (entry.verifyCriteria ?? null) as VerifyCriterion[] | null,
    commands: entry.commands ?? null,
    results: entry.preVerify ?? null,
  }
}

function baseOf<At extends Stage>(stage: At, entry: StoredVersionThree, context: RunContext): VersionFourBase<At> {
  return {
    stage,
    attempts: attemptsOf(entry),
    refunds: entry.refunds ?? 0,
    backoff: { failures: entry.failStreak ?? 0, until: entry.retryAfter ?? null },
    tickErrors: entry.tickErrors ?? 0,
    hold: entry.hold ?? null,
    costUsd: entry.costUsd ?? 0,
    lastError: entry.lastError ?? null,
    modelRaised: entry.modelRaised ?? false,
    notified: notifiedOf(entry),
    notes: { queued: entry.pendingNote ?? null, records: (entry.noteHistory ?? []).map((note) => noteRecord(note, context)) },
    delegate: delegateOf(entry),
    verdicts: verdictsOf(entry),
    commandsCleanup: entry.preVerifyCleanup ?? null,
    brief: {
      scope: entry.briefScope ?? [],
      heads: entry.briefHeads ?? [],
      drift: entry.briefDrift ?? [],
      answers: entry.briefAnswers ?? [],
      previewConflict: entry.previewConflict ?? null,
    },
    author: entry.author ?? null,
    labels: { set: entry.stageLabels ?? [], error: entry.stageLabelError ?? null },
    feedback: {
      seen: entry.feedbackSeen ?? [],
      inFix: entry.feedbackInFix ?? [],
      handled: entry.feedbackHandled ?? [],
      waiting: entry.feedbackWaiting ?? false,
    },
    review: entry.review ?? null,
    reviewMemory: entry.reviewMemory ?? null,
    trace: entry.trace ?? null,
    session: sessionOf(entry),
    report: entry.ready ?? null,
    reportUnchecked: entry.reportUnchecked ?? false,
    findings: entry.findings ?? null,
    patch: patchOf(entry),
    approval: approvalOf(entry),
    gate: gateOf(entry),
    claim: claimOf(entry),
  }
}

// A no-report fix starts with an empty note, while fixNote can still hold an older fix's note that nothing reads.
// On every other fix both hold the same text, and the UI and a retry read the fix's own.
function fixOf(entry: StoredVersionThree): VersionFourFix | null {
  const fix = entry.fix

  if (!fix) {
    return null
  }

  return {
    reason: fix.reason,
    text: fix.reason === 'no-report' ? '' : (entry.fixReason ?? ''),
    note: fix.note,
    since: fix.since,
    firstRun: entry.implementCutOff ?? false,
  }
}

// endRun writes a verifier's end before toVerified writes its verification, so the last verify run that ended by
// then is the one that passed it.
function verificationOf(entry: StoredVersionThree, context: RunContext): Verification | null {
  const verified = entry.verified

  if (!verified) {
    return null
  }

  return {
    sha: verified.sha,
    at: verified.at,
    patchId: verified.patchId ?? null,
    run: endedRun(context, (role) => role === 'verify', verified.at),
  }
}

// toMerged and mergeCommitRead write the record's commit and mergeSha together. An older driver kept only mergeSha.
function mergedOf(entry: StoredVersionThree): VersionFourMerged | null {
  const record = entry.merged

  if (record) {
    return {
      by: record.by ?? null,
      at: record.at ?? null,
      sha: record.sha ?? entry.mergeSha ?? null,
      from: record.from ?? null,
      verified: record.verified ?? null,
    }
  }

  if (entry.mergeSha == null) {
    return null
  }

  return { by: null, at: null, sha: entry.mergeSha, from: null, verified: null }
}

// The 2→3 step gives every entry a stage and a status of that stage, and a v3 driver keeps them so.
function versionThreePrs(data: StoredLedger): Record<string, StoredVersionThree> {
  return (data.prs ?? {}) as Record<string, StoredVersionThree>
}

// One stored version 3 entry as version 4 stores it. `runs` is the ledger's run records. The step reads no event,
// no file and no clock, and changes nothing it reads. It builds every member itself, so a member it does not know
// stays behind.
export function fromVersionThree(
  stored: StoredVersionThree,
  { id, runs }: { id: string; runs?: Record<string, StoredRun> | null },
): VersionFourEntry {
  const entry = structuredClone(stored)
  const context = { id, runs }
  const sources = sourcesOf(entry)

  switch (entry.stage) {
    case 'brief':
      return {
        ...baseOf('brief', entry, context),
        status: briefStatusFour(entry.status, sources),
        pr: entry.pr ?? null,
      }
    case 'implement':
      return {
        ...baseOf('implement', entry, context),
        status: implementStatusFour(entry.status, sources),
        pr: entry.pr ?? null,
        fix: fixOf(entry),
      }
    case 'pre-verify':
      return { ...baseOf('pre-verify', entry, context), status: preVerifyStatusFour(entry.status, sources), pr: entry.pr ?? null }
    case 'verify':
      return { ...baseOf('verify', entry, context), status: verifyStatusFour(entry.status, sources), pr: storedPr(entry.pr) }
    case 'merge':
      return {
        ...baseOf('merge', entry, context),
        status: mergeStatusFour(entry.status, sources),
        pr: storedPr(entry.pr),
        verification: verificationOf(entry, context),
      }
    case 'merged':
      return {
        ...baseOf('merged', entry, context),
        status: null,
        pr: entry.pr ?? null,
        verification: verificationOf(entry, context),
        merged: mergedOf(entry),
      }
  }
}
