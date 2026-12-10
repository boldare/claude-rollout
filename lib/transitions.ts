import { GATE_BLOCK_CODES, QUESTION_KINDS, STAGE_STATUSES } from './state.ts'
import type {
  Approval,
  BudgetRole,
  Claim,
  CommandRecord,
  CommitStamp,
  DeepReadonly,
  DelegateAnswer,
  Entry,
  EntryAt,
  Fix,
  FixReason,
  GateBlockCode,
  GateVerdict,
  GitHubLogin,
  HandledFeedback,
  Head,
  Hold,
  IsoTime,
  Merged,
  MergeStatus,
  NoteRecord,
  Notified,
  NeedsYouCode,
  NeedsYouDetails,
  OpenStage,
  Placed,
  Question,
  QuestionKind,
  ReadyReport,
  Review,
  ReviewMemory,
  RunRecord,
  RunningCode,
  Stage,
  Status,
  StatusAt,
  VerdictRecord,
  Verification,
  VerifyCriterion,
  WaitingDetails,
  WaitingOf,
} from './state.ts'

// A block as a report or the driver raises it, with its text in `question`.
// QuestionKind has no closed or gate, because they are statuses.
type Blocked = Pick<Question, 'evidence' | 'run'> & { kind: QuestionKind | 'closed' | 'gate'; question: string }

// A stored run record, as far as lib/driver/loop.ts reads it. A record that
// endRun made with no start has no start time.
export type StoredRun = Pick<RunRecord, 'id' | 'role'> & {
  step?: 'write' | 'review' | null
  startedAt?: RunRecord['startedAt'] | null
  endedAt?: RunRecord['endedAt']
}

// The gate's verdict as judge.mjs gives it, which lacks the members its code has no use for. A queued one names
// the PR it waits for in `after`. The codes live in judge.mjs, which tsc does not read.
interface JudgedVerdict {
  action: string
  code: string
  reasons: string[]
  mergeState?: string | null
  sha?: string | null
  at?: IsoTime | null
  after?: number | null
}

// What the gate read, as collectFacts in github.mjs returns it.
interface GateFacts {
  pr: { headRefOid: string } | null
  depsPending: string[]
  checks: { missing: string[]; pending: string[] }
  mainChecks: { sha?: string | null; failing: string[] }
}

// An entry as every module but this one gets it: an assignment to any of its members does not compile.
export type EntryView = DeepReadonly<Entry>

// A status as a transition decides it. The write gives it its time.
type Unstamped<Union> = Union extends unknown ? Omit<Union, 'since'> : never

// What a transition gives place for an open stage: what the stage owns, with a status the write stamps.
type Placing<At extends OpenStage> = Omit<Placed<At>, 'status'> & { status: Unstamped<StatusAt<At>> }

// The members a stage owns beside its status and its PR number.
type OwnMember = 'fix' | 'verification' | 'merged'

type Resting = Unstamped<WaitingOf<'backoff' | 'slot'>>

export type RestingStage = (typeof RESTING_STAGES)[number]

// What verifiedOnMerge reads, so a view row's stage and status can be asked too.
interface StageAndStatus {
  stage: string
  status: { kind: string | null; code: string | null } | null
}

export const DISPUTE = 'disputed finding'

// A block waits for the maintainer, or for GitHub to lift it.
export const BLOCK_CODES = [
  'brief-questions',
  'decision',
  'obstacle',
  'closed',
  'code-scanning-alerts',
  'gate-blocked',
] as const satisfies readonly NeedsYouCode[]

// An escalation: the driver gave up on the PR until the maintainer acts.
export const ESCALATION_CODES = ['dispute', 'attempts-exhausted', 'errors'] as const satisfies readonly NeedsYouCode[]

// `satisfies` checks each against state.ts and keeps its literal types, where a cast would hide a mismatch.
const ROLE_STAGES = {
  brief: 'brief',
  implement: 'implement',
  fix: 'implement',
  verify: 'verify',
} as const satisfies Record<BudgetRole, OpenStage>

const OWN_MEMBERS = {
  brief: [],
  implement: ['fix'],
  'pre-verify': [],
  verify: [],
  merge: ['verification'],
  merged: ['verification', 'merged'],
} as const satisfies Record<Stage, readonly OwnMember[]>

const RESTING_STAGES = ['brief', 'implement', 'verify'] as const satisfies readonly OpenStage[]
const SLOT = { kind: 'waiting', code: 'slot' } as const satisfies Unstamped<WaitingOf<'slot'>>
const GITHUB = { kind: 'waiting', code: 'github' } as const satisfies Unstamped<WaitingOf<'github'>>
const HELD_PR = { kind: 'waiting', code: 'held', scope: 'pr' } as const satisfies Unstamped<WaitingOf<'held'>>
const GATE_PENDING = { kind: 'waiting', code: 'gate-pending' } as const satisfies Unstamped<WaitingOf<'gate-pending'>>
const OBSTACLE_KINDS = ['environment', 'ci', 'stuck', 'code-scanning'] as const satisfies readonly QuestionKind[]
// How many times a PR gets back the attempt of a run that did no work.
const MAX_REFUNDS = 5
const MAX_SENT_KEYS = 500
const MAX_REFUTED = 200
const NOTES_KEPT = 20

// includes() on an `as const` list refuses a value outside the list, which is the value it is asked about.
function listed(list: readonly string[], value: string | null | undefined): boolean {
  return list.includes(value ?? '')
}

// The roles of the agents whose run a restart cuts off.
const RECOVERED: Partial<Record<RunningCode, BudgetRole>> = {
  'brief-write': 'brief',
  'brief-review': 'brief',
  implement: 'implement',
  fix: 'fix',
  verify: 'verify',
}

// Today's texts of a fix, as the events and fix.text keep them, to their codes.
export const FIX_REASON_CODES: ReadonlyMap<string, FixReason> = new Map([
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
// the cause by the verdict's code. The migration in lib/migrations.ts has its own copy.
const GATE_FIX_REASONS: ReadonlyMap<string, FixReason> = new Map([
  ['policy-violations', 'policy'],
  ['ci-red', 'ci-red'],
])

// Any other text, an older driver's or a fixture's, counts as the verifier's
// findings. A cut-off run gets no-report from the transition itself. The gate
// code counts only beside "merge gate". The live driver passes none.
export function fixReasonCode(reason: string | null | undefined, gateCode: string | null = null): FixReason {
  if (reason === 'merge gate') {
    return GATE_FIX_REASONS.get(gateCode ?? '') ?? 'verifier-findings'
  }

  return FIX_REASON_CODES.get(reason ?? '') ?? 'verifier-findings'
}

// The detail of a status event. Its status kind is `status`, because a `kind`
// would replace the event's own. A merged PR has neither status nor code.
export function statusDetail(entry: EntryView) {
  return { stage: entry.stage ?? null, status: entry.status?.kind ?? null, code: entry.status?.code ?? null }
}

// The one place a view turns into an entry that can be written. Every transition
// that writes calls it first, so no other module can change an entry.
function writes(entry: EntryView): asserts entry is Entry {
  void entry
}

// The question of a needs-you status that asks one.
export function statusQuestion(status: Status | null): Question | null
export function statusQuestion(status: DeepReadonly<Status> | null): DeepReadonly<Question> | null
export function statusQuestion(status: DeepReadonly<Status> | null): DeepReadonly<Question> | null {
  if (status?.kind !== 'needs-you') {
    return null
  }

  if (status.code === 'brief-questions' || status.code === 'decision' || status.code === 'obstacle') {
    return status.question
  }

  return null
}

// A block waits for an answer or for GitHub, or the delegate works on its question.
export function waitsOnBlock(entry: Pick<EntryView, 'status'>): boolean {
  const status = entry.status

  if (status?.kind === 'running') {
    return status.code === 'delegate'
  }

  return status?.kind === 'needs-you' && listed(BLOCK_CODES, status.code)
}

export function waitsOnEscalation(entry: Pick<EntryView, 'status'>): boolean {
  return entry.status?.kind === 'needs-you' && listed(ESCALATION_CODES, entry.status.code)
}

// A claim waiting for its check: its commands run, or it waits with its report checked.
export function claimWaits(entry: EntryView): boolean {
  const status = entry.status

  if (entry.stage !== 'pre-verify' || !status) {
    return false
  }

  if (status.kind === 'running') {
    return status.code === 'commands'
  }

  return status.kind === 'waiting' && !entry.reportUnchecked
}

// A verified PR on merge. One that a block or an escalation stops there is not.
export function verifiedOnMerge({ stage, status }: StageAndStatus): boolean {
  if (stage !== 'merge') {
    return false
  }

  return status?.kind !== 'needs-you' || !(listed(BLOCK_CODES, status.code) || listed(ESCALATION_CODES, status.code))
}

// What a block for new code scanning alerts asks. A note records it as the
// question it answered, and the agents' prompts list it from there.
export function codeScanningQuestion(pr: number | null): string {
  return `PR #${pr} has new code scanning alerts. Dismiss a false positive on GitHub and the driver reads them again on the next tick, or send instructions with rollout note.`
}

// A write that keeps the stage, the kind and the code keeps the time the
// status began, and only updates its data.
function stamped(entry: Entry, stage: Stage, status: Unstamped<Status>, since: IsoTime): Status {
  const current = entry.status
  const kept = entry.stage === stage && current?.kind === status.kind && current.code === status.code

  return { ...status, since: kept ? current.since : since } as Status
}

// The entry leaves its stage for `stage`. A member the stage it leaves owned and `stage` does not goes, and one
// that `stage` owns and the entry lacks starts null. The driver holds an entry across an await, so the entry
// stays the same object.
function moveOwn(entry: Entry, stage: Stage): void {
  const members: { stage: Stage } & Partial<Record<OwnMember, unknown>> = entry
  const kept: readonly OwnMember[] = OWN_MEMBERS[stage]

  for (const member of OWN_MEMBERS[entry.stage]) {
    if (!kept.includes(member)) {
      delete members[member]
    }
  }

  for (const member of kept) {
    members[member] ??= null
  }
}

// Sets the status and keeps what the stage owns. A status of another stage moves the entry with what moveOwn keeps:
// pendingStatus moves it between brief and implement, never while a fix is owed, and a close moves it from brief to implement.
function write<At extends OpenStage>(entry: Entry, stage: At, status: Unstamped<StatusAt<At>>, since: IsoTime): void {
  const next = stamped(entry, stage, status as Unstamped<Status>, since)

  moveOwn(entry, stage)
  Object.assign(entry, { stage, status: next })
}

// Every transition that moves a PR ends here. It sets the stage, the status, the PR number and what the stage owns,
// and drops what the stage it left owned.
function place<At extends OpenStage>(entry: Entry, stage: At, own: Placing<At>, since: IsoTime): asserts entry is EntryAt<At>
function place(entry: Entry, stage: 'merged', own: Placed<'merged'>): asserts entry is EntryAt<'merged'>

function place(entry: Entry, stage: Stage, own: Placing<OpenStage> | Placed<'merged'>, since?: IsoTime): void {
  const status = own.status && since ? stamped(entry, stage, own.status, since) : null

  moveOwn(entry, stage)
  Object.assign(entry, own, { stage, status })
}

// The fix the PR owes. Only implement owes one.
function owedFix(entry: Entry): Fix | null {
  return entry.stage === 'implement' ? entry.fix : null
}

// The verification of a PR on merge or merged, and null on any other stage.
export function verificationOf(entry: Entry): Verification | null
export function verificationOf(entry: EntryView): DeepReadonly<Verification> | null
export function verificationOf(entry: EntryView): DeepReadonly<Verification> | null {
  return entry.stage === 'merge' || entry.stage === 'merged' ? entry.verification : null
}

// From verify on, the claim check has set the PR number, which the stored data cannot prove to tsc.
function claimedPr(entry: Entry): number {
  return entry.pr as number
}

// The cut-off run's report or wake ends it, so the next run need not be implement again.
function cutOffEnded(entry: Entry): void {
  if (entry.stage === 'implement' && entry.fix) {
    entry.fix.firstRun = false
  }
}

// A PR with nothing else to wait for on brief, implement and verify waits out
// its back-off, then waits for a slot.
function resting(entry: Entry, at: IsoTime): Resting {
  const { until, failures } = entry.backoff

  if (until && Date.parse(until) > Date.parse(at)) {
    return { kind: 'waiting', code: 'backoff', until, failures }
  }

  return SLOT
}

// `firstRun` is true only for the fix a cut-off first implement run leaves.
function noReport(at: IsoTime, firstRun: boolean): Fix {
  return { reason: 'no-report', text: '', note: '', since: at, firstRun }
}

export function restsOn(stage: Stage): stage is RestingStage {
  return listed(RESTING_STAGES, stage)
}

// A merged entry has no status. A change on one, which no path makes, lands on merge.
function openStage(entry: Entry): OpenStage {
  return entry.stage === 'merged' ? 'merge' : entry.stage
}

// The verifier still finds open what the implementer disputed. A note sends
// the PR to a fix run with the findings.
export function escalatedOverDispute(entry: EntryView): boolean {
  return entry.status?.kind === 'needs-you' && entry.status.code === 'dispute'
}

// A PR sent to a fix run is no longer verified, so a retry can never send
// the unchanged patch back to the gate and drop the fix it was sent for.
export function toFix(entry: EntryView, reason: string, note: string, { code, at }: { code: FixReason; at: IsoTime }): void {
  writes(entry)

  const fix = { reason: code, text: reason, note, since: at, firstRun: false }

  place(entry, 'implement', { status: resting(entry, at), pr: entry.pr, fix }, at)
}

export function joinFix(entry: EntryView, note: string): void {
  writes(entry)

  if (entry.stage === 'implement' && entry.fix) {
    entry.fix = { ...entry.fix, note: `${entry.fix.note}\n\n${note}` }
  }
}

export function answerBrief(entry: EntryView, question: string | null, text: string, at: IsoTime): void {
  writes(entry)
  entry.brief.answers = [...entry.brief.answers, { question, answer: text }]
  entry.attempts.brief = Math.max(0, entry.attempts.brief - 1)
  place(entry, 'brief', { status: resting(entry, at), pr: entry.pr }, at)
}

export function toPending(entry: EntryView, at: IsoTime): void {
  writes(entry)
  place(entry, 'brief', { status: resting(entry, at), pr: entry.pr }, at)
}

export function briefWaits(entry: EntryView, key: string, { heads, at }: { heads: Head[]; at: IsoTime }): void {
  writes(entry)
  entry.attempts.brief = Math.max(0, entry.attempts.brief - 1)
  entry.brief.previewConflict = key
  place(entry, 'brief', { status: { kind: 'waiting', code: 'dependencies-merge', heads }, pr: entry.pr }, at)
}

export function briefWritten(entry: EntryView, { scope, heads, at }: { scope: string[]; heads: Head[]; at: IsoTime }): void {
  writes(entry)
  entry.brief.scope = scope
  entry.brief.heads = heads
  entry.brief.previewConflict = null
  entry.brief.answers = []
  entry.backoff.failures = 0
  place(entry, 'implement', { status: resting(entry, at), pr: entry.pr, fix: null }, at)
}

// The run's name follows once the driver reserved it, see runName.
export function runStarted(entry: EntryView, role: BudgetRole, { at, sha = '' }: { at: IsoTime; sha?: string }): void {
  writes(entry)

  if (role === 'brief') {
    place(entry, 'brief', { status: { kind: 'running', code: 'brief-write', run: '' }, pr: entry.pr }, at)
  } else if (role === 'implement') {
    place(entry, 'implement', { status: { kind: 'running', code: 'implement', run: '' }, pr: entry.pr, fix: null }, at)
  } else if (role === 'fix') {
    const fix = owedFix(entry)
    const status = { kind: 'running', code: 'fix', reason: fix?.reason ?? 'no-report', run: '' } as const

    place(entry, 'implement', { status, pr: entry.pr, fix }, at)
  } else {
    place(entry, 'verify', { status: { kind: 'running', code: 'verify', sha, run: '' }, pr: claimedPr(entry) }, at)
  }
}

// A run that did no work (a stop, an outage, a quota wall, a crash) gives
// its attempt back, MAX_REFUNDS times in a PR at most.
export function refundAttempt(entry: EntryView, role: BudgetRole): void {
  writes(entry)

  if (entry.attempts[role] <= 0 || entry.refunds >= MAX_REFUNDS) {
    return
  }

  entry.attempts[role] -= 1
  entry.refunds += 1
}

// A fix run that fails keeps the fix it ran for, so the next run still has
// its reason and note. Any other run on implement owes a no-report fix.
export function runFailed(entry: EntryView, role: BudgetRole, at: IsoTime): void {
  writes(entry)

  const fix = owedFix(entry)

  entry.reportUnchecked = false

  if (role === 'fix' && fix && fix.reason !== 'no-report') {
    rest(entry, role, { at, fix })
    return
  }

  rest(entry, role, { at, fix: noReport(at, role === 'implement') })
}

// A run that ended without a report rests on the stage of its role. On
// implement it owes `fix`.
function rest(entry: Entry, role: BudgetRole, { at, fix }: { at: IsoTime; fix: Fix }): void {
  if (role === 'brief') {
    place(entry, 'brief', { status: resting(entry, at), pr: entry.pr }, at)
  } else if (role === 'verify') {
    place(entry, 'verify', { status: resting(entry, at), pr: claimedPr(entry) }, at)
  } else {
    place(entry, 'implement', { status: resting(entry, at), pr: entry.pr, fix }, at)
  }
}

export function reportWaits(entry: EntryView, at: IsoTime): void {
  writes(entry)
  entry.reportUnchecked = true
  cutOffEnded(entry)
  place(entry, 'pre-verify', { status: GITHUB, pr: entry.pr }, at)
}

export function reportUsed(entry: EntryView): void {
  writes(entry)
  entry.reportUnchecked = false
  cutOffEnded(entry)
}

function claimWait(sha: string | null): Unstamped<WaitingOf<'ci'>> {
  return { kind: 'waiting', code: 'ci', sha: sha ?? '', missing: [], pending: [] }
}

// A review speaks for its head only. An entry with none, or with one of this head, stays as it is.
function dropOtherReview(entry: Entry, sha: string): void {
  if (entry.review && entry.review.sha !== sha) {
    entry.review = null
  }
}

// A trace record names a comment on one PR. Without it, the next write posts on the new PR and leaves the old one's comment alone.
function dropOtherTrace(entry: Entry, pr: number): void {
  if (entry.trace && entry.pr !== pr) {
    entry.trace = null
  }
}

// A new head keeps the last head's lists, criteria and command results until the claim check writes its own. An
// entry with no claim gets one with the defaults of claimOf in lib/migrations.ts.
function claimHead(entry: Entry, sha: string, at: IsoTime | null): Claim {
  if (!entry.claim) {
    entry.claim = { sha, at, ciPendingSince: null, outOfScope: [], workflowFiles: [], criteria: null, commands: null, results: null }
  }

  entry.claim.sha = sha
  return entry.claim
}

// A head the claim check reads from the start: its CI wait counts from now.
function claimNow(entry: Entry, { sha, at }: CommitStamp): void {
  const claim = claimHead(entry, sha, at)

  claim.at = at
  claim.ciPendingSince = null
}

export function toClaimed(entry: EntryView, { pr, sha, at }: CommitStamp & { pr: number }): void {
  writes(entry)
  dropOtherTrace(entry, pr)
  claimNow(entry, { sha, at })
  dropOtherReview(entry, sha)
  place(entry, 'pre-verify', { status: claimWait(sha), pr }, at)
}

// Another patch is verified and approved again from the start.
export function claimNewHead(entry: EntryView, { sha, at }: CommitStamp): void {
  writes(entry)
  entry.approval = null
  claimNow(entry, { sha, at })
  dropOtherReview(entry, sha)
  place(entry, 'pre-verify', { status: claimWait(sha), pr: entry.pr }, at)
}

// The claim check found the PR on another head. The status is the claim check's to write.
export function claimMoved(entry: EntryView, { sha, at }: CommitStamp): void {
  writes(entry)
  claimNow(entry, { sha, at })
  dropOtherReview(entry, sha)
}

// True when the key is new for the claim and head, so the check is logged once.
export function gateCheckLogged(entry: EntryView, key: string): boolean {
  writes(entry)

  const claimedAt = entry.claim?.at ?? null
  const sha = entry.claim?.sha ?? null
  const current = entry.notified.gateChecks
  const marker = current?.claimedAt === claimedAt && current?.sha === sha ? current : { claimedAt, sha, seen: [] }

  entry.notified.gateChecks = marker

  if (marker.seen.includes(key)) {
    return false
  }

  marker.seen.push(key)
  return true
}

export function noticed<Key extends keyof Notified>(entry: EntryView, key: Key, value: Notified[Key]): void {
  writes(entry)
  entry.notified[key] = value
}

export function authorRead(entry: EntryView, author: GitHubLogin | null): void {
  writes(entry)
  entry.author = author
}

export function labelsRead(entry: EntryView, labels: string[]): void {
  writes(entry)
  entry.labels.set = labels
}

export function ciSettled(entry: EntryView): void {
  writes(entry)

  if (entry.claim) {
    entry.claim.ciPendingSince = null
  }
}

// The stall counts from the first read that found CI pending.
export function ciPendingSeen(entry: EntryView, at: IsoTime): void {
  writes(entry)

  if (entry.claim) {
    entry.claim.ciPendingSince = entry.claim.ciPendingSince ?? at
  }
}

// A GitHub approval counts from patch.since, so the same patch on a new head keeps its time.
export function claimChecked(
  entry: EntryView,
  { patchId, at, outOfScope, workflowFiles }: { patchId: string | null; at: IsoTime; outOfScope: string[]; workflowFiles: string[] },
): void {
  writes(entry)

  if (!entry.patch || entry.patch.id !== patchId) {
    entry.patch = { id: patchId, since: at }
  }

  if (entry.claim) {
    entry.claim.outOfScope = outOfScope
    entry.claim.workflowFiles = workflowFiles
  }
}

export function headMovedSamePatch(entry: EntryView, { sha, patchId }: { sha: string; patchId: string | null }): void {
  writes(entry)

  const verification = verificationOf(entry)

  if (!verification) {
    return
  }

  verification.sha = sha
  claimHead(entry, sha, null)

  if (entry.approval?.patchId === patchId) {
    entry.approval.sha = sha
  }
}

// The result of the external review of the claimed head, or the reason there is none.
export function reviewRead(entry: EntryView, review: Review): void {
  writes(entry)
  entry.review = review
}

export function criteriaFixed(entry: EntryView, criteria: VerifyCriterion[]): void {
  writes(entry)

  if (entry.claim) {
    entry.claim.criteria = criteria
  }
}

// An entry with no review has no candidate to fix.
export function candidatesFixed(entry: EntryView, candidates: Review['candidates']): void {
  writes(entry)

  if (entry.review) {
    entry.review.candidates = candidates
  }
}

// No claim transition touches the memory, because it lives as long as the PR. A key sent again moves to the end.
export function candidatesSent(entry: EntryView, keys: string[]): void {
  writes(entry)

  if (keys.length === 0) {
    return
  }

  const memory = entry.reviewMemory ?? { sent: [], refuted: [] }
  const earlier = memory.sent.filter((key) => !keys.includes(key))

  entry.reviewMemory = { ...memory, sent: [...new Set([...earlier, ...keys])].slice(-MAX_SENT_KEYS) }
}

// A key refuted again replaces its earlier record and moves to the end, so the last 200 are the latest ones.
export function candidatesRefuted(entry: EntryView, refuted: ReviewMemory['refuted']): void {
  writes(entry)

  if (refuted.length === 0) {
    return
  }

  const memory = entry.reviewMemory ?? { sent: [], refuted: [] }
  const latest = new Map<string, ReviewMemory['refuted'][number]>()

  for (const record of [...memory.refuted, ...refuted]) {
    latest.delete(record.key)
    latest.set(record.key, record)
  }

  entry.reviewMemory = { ...memory, refuted: [...latest.values()].slice(-MAX_REFUTED) }
}

export function verifyAgain(entry: EntryView, at: IsoTime): void {
  writes(entry)
  place(entry, 'pre-verify', { status: claimWait(entry.claim?.sha ?? null), pr: entry.pr }, at)
}

// The gate has not judged this verification yet (decision 37). `run` is the verifier that passed it.
export function toVerified(entry: EntryView, { sha, at, run }: CommitStamp & { run: string | null }): void {
  writes(entry)
  entry.attempts.verify = 0
  entry.findings = null

  const verification = { sha, at, patchId: entry.patch?.id ?? null, run }

  place(entry, 'merge', { status: GATE_PENDING, pr: claimedPr(entry), verification }, at)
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

// The question waits in the status `running: delegate` while the delegate
// works on it, and so does the fix the PR owes.
export function delegateStarted(entry: EntryView, { run, at }: { run: string; at: IsoTime }): void {
  writes(entry)

  const asked = statusQuestion(entry.status)
  const question = asked?.kind ?? 'unknown'
  const status = { kind: 'running', code: 'delegate', question, asked, run } as const

  if (question === 'brief-questions') {
    place(entry, 'brief', { status, pr: entry.pr }, at)
  } else {
    place(entry, 'implement', { status, pr: entry.pr, fix: owedFix(entry) }, at)
  }
}

// The kind a running delegate names, for an entry with no question kept.
function delegatedKind(status: Status | null): QuestionKind {
  return status?.kind === 'running' && status.code === 'delegate' ? status.question : 'unknown'
}

// The question a running delegate works on.
function delegatedQuestion(status: Status | null): Question | null {
  return status?.kind === 'running' && status.code === 'delegate' ? status.asked : null
}

// The question goes back to the maintainer with what the delegate did about
// it. A null outcome hands it back as it was: a note came, or the run is gone.
export function delegateReturned(
  entry: EntryView,
  { outcome, reason, at }: { outcome: 'escalated' | 'failed' | null; reason: string; at: IsoTime },
): void {
  writes(entry)

  const asked = delegatedQuestion(entry.status) ?? { kind: delegatedKind(entry.status), text: '', evidence: '', run: null }
  const question = { ...asked, delegate: outcome ? { outcome, reason } : null }

  if (entry.stage === 'brief') {
    place(entry, 'brief', { status: { kind: 'needs-you', code: 'brief-questions', question }, pr: entry.pr }, at)
  } else if (listed(OBSTACLE_KINDS, question.kind)) {
    place(entry, 'implement', { status: { kind: 'needs-you', code: 'obstacle', question }, pr: entry.pr, fix: owedFix(entry) }, at)
  } else {
    place(entry, 'implement', { status: { kind: 'needs-you', code: 'decision', question }, pr: entry.pr, fix: owedFix(entry) }, at)
  }
}

function gateBlockCode(code: string | null | undefined): GateBlockCode | null {
  return listed(GATE_BLOCK_CODES, code) ? (code as GateBlockCode) : null
}

interface Block {
  since: IsoTime
  closedOn: Exclude<OpenStage, 'brief'>
  gateBlock: Omit<NeedsYouDetails['gate-blocked'], 'code'>
}

// A needs-you status the close replaces is kept whole in `from`, with the
// members it gained, so the reopen brings back the same question, findings
// or error, and its time. Closing keeps what the stage owns.
function close(entry: Entry, stage: Block['closedOn'], since: IsoTime): void {
  const status = entry.status
  const from = status?.kind === 'needs-you' && status.code !== 'closed' ? status : null

  write(entry, stage, { kind: 'needs-you', code: 'closed', from }, since)
}

// A gate block and a code scanning block on a verified PR stay on merge and keep its verification.
function placeBlock(entry: Entry, blocked: Blocked, { since, closedOn, gateBlock }: Block): void {
  const fix = owedFix(entry)

  if (blocked.kind === 'brief-questions') {
    place(entry, 'brief', { status: { kind: 'needs-you', code: 'brief-questions', question: questionOf(blocked) }, pr: entry.pr }, since)
  } else if (blocked.kind === 'closed') {
    close(entry, closedOn, since)
  } else if (blocked.kind === 'gate') {
    write(entry, 'merge', { kind: 'needs-you', code: 'gate-blocked', ...gateBlock }, since)
  } else if (blocked.kind === 'code-scanning' && !blocked.run) {
    const alerts = (blocked.evidence ?? '').split('\n').filter(Boolean)
    const status = { kind: 'needs-you', code: 'code-scanning-alerts', alerts } as const

    if (verificationOf(entry)) {
      write(entry, 'merge', status, since)
    } else {
      place(entry, 'pre-verify', { status, pr: entry.pr }, since)
    }
  } else if (listed(OBSTACLE_KINDS, blocked.kind)) {
    place(entry, 'implement', { status: { kind: 'needs-you', code: 'obstacle', question: questionOf(blocked) }, pr: entry.pr, fix }, since)
  } else {
    place(entry, 'implement', { status: { kind: 'needs-you', code: 'decision', question: questionOf(blocked) }, pr: entry.pr, fix }, since)
  }
}

// A block of the gate carries the verdict's code and reasons. A code
// scanning block of the driver's has no run, an agent's has its run.
export function toBlocked(
  entry: EntryView,
  blocked: Blocked,
  { at, gate = null }: { at: IsoTime; gate?: Pick<GateVerdict, 'code' | 'reasons'> | null },
): void {
  writes(entry)

  const stage = openStage(entry)

  placeBlock(entry, blocked, {
    since: at,
    closedOn: stage === 'brief' ? 'implement' : stage,
    gateBlock: { gate: gateBlockCode(gate?.code) ?? 'no-pr', reasons: gate?.reasons ?? [blocked.question] },
  })
}

export function toClosed(entry: EntryView, { at, text }: { at: IsoTime; text: string }): void {
  writes(entry)
  toBlocked(entry, { kind: 'closed', question: text, evidence: '', run: null }, { at })
}

// What the close replaced comes back unchanged. With nothing kept, or a status
// its stage does not have, the PR waits on its stage, and the next tick
// computes the rest.
export function toReopened(entry: EntryView, at: IsoTime): void {
  writes(entry)

  const status = entry.status
  const kept = status?.kind === 'needs-you' && status.code === 'closed' ? status.from : null
  const stage = openStage(entry)

  if (!kept || !listed(STAGE_STATUSES[stage][kept.kind], kept.code)) {
    waitOnStage(entry, stage, at)
    return
  }

  Object.assign(entry, { status: kept })
}

export function escalateExhausted(
  entry: EntryView,
  { role, limit, at, run }: { role: BudgetRole; limit: number; at: IsoTime; run: string | null },
): void {
  writes(entry)
  entry.lastError = `${role} attempts exhausted (${limit})`

  const status = { kind: 'needs-you', code: 'attempts-exhausted', role, limit, run } as const
  const stage = ROLE_STAGES[role]

  if (stage === 'brief') {
    place(entry, 'brief', { status, pr: entry.pr }, at)
  } else if (stage === 'implement') {
    place(entry, 'implement', { status, pr: entry.pr, fix: owedFix(entry) }, at)
  } else {
    place(entry, 'verify', { status, pr: claimedPr(entry) }, at)
  }
}

// `note` is the fix note that waits for the ruling.
export function escalateDispute(
  entry: EntryView,
  { note, text, at, run, findings }: { note: string; text: string; at: IsoTime; run: string | null; findings: string[] },
): void {
  writes(entry)
  entry.lastError = text
  place(entry, 'verify', { status: { kind: 'needs-you', code: 'dispute', findings, text, run, note }, pr: claimedPr(entry) }, at)
}

// The PR stays on its stage and keeps what the stage owns. `count` is the
// errors in a row, the tick errors unless the caller counted others.
export function escalateErrors(
  entry: EntryView,
  { at, run, count = entry.tickErrors }: { at: IsoTime; run: string | null; count?: number },
): void {
  writes(entry)

  const status = { kind: 'needs-you', code: 'errors', error: entry.lastError ?? '', count, run } as const

  write(entry, openStage(entry), status, at)
}

// A dependency outside the run merges with no record. The verification is the one the PR had on merge.
export function toMerged(entry: EntryView, { pr, merged }: { pr?: number; merged?: Merged } = {}): void {
  writes(entry)

  if (pr !== undefined) {
    dropOtherTrace(entry, pr)
  }

  const stored = entry.stage === 'merged' ? entry.merged : null

  place(entry, 'merged', { status: null, pr: pr ?? entry.pr, verification: verificationOf(entry), merged: merged ?? stored ?? null })
}

// A merge an older driver recorded with only its commit has null for every other member.
export function mergeCommitRead(entry: EntryView, sha: string): void {
  writes(entry)

  if (entry.stage !== 'merged') {
    return
  }

  if (entry.merged) {
    entry.merged.sha = sha
  } else {
    entry.merged = { by: null, at: null, sha, from: null, verified: null }
  }
}

// For a running status whose run is gone: the driver restarted, or its
// onDone threw. An agent run ends as a stopped one does, so a fix run keeps
// its fix, and `refund` gives back what a stop gives back. Commands a dead
// driver ran are its own work, so they cost no attempt and are run again.
export function recoverRun(entry: EntryView, { refund, at }: { refund: boolean; at: IsoTime }): BudgetRole | null {
  writes(entry)

  const status = entry.status

  if (status?.kind !== 'running') {
    return null
  }

  if (status.code === 'commands') {
    write(entry, 'pre-verify', SLOT, at)
    return null
  }

  // The question waits for its answer again, and the delegate may take it again.
  if (status.code === 'delegate') {
    if (refund) {
      entry.delegate.runs = Math.max(0, entry.delegate.runs - 1)
    }

    delegateReturned(entry, { outcome: null, reason: '', at })
    return null
  }

  const role = RECOVERED[status.code]

  if (!role) {
    return null
  }

  if (refund) {
    refundAttempt(entry, role)
  }

  if (role === 'brief') {
    rest(entry, role, { at, fix: noReport(at, false) })
  } else {
    runFailed(entry, role, at)
  }

  return role
}

// What a verdict's status reads beside the verdict: the gate's facts when it
// runs, else only what the stored verdict kept.
interface VerdictFacts {
  head: string
  depsPending: string[]
  missing: string[]
  pending: string[]
  baseSha: string
  failing: string[]
}

type VerdictStatus = (verdict: GateVerdict, facts: VerdictFacts) => Unstamped<MergeStatus>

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
function verdictStatus(verdict: GateVerdict, facts: VerdictFacts): Unstamped<MergeStatus> | null {
  if (verdict.action === 'ready') {
    return { kind: 'needs-you', code: 'merge-by-hand', mergeState: verdict.mergeState ?? '' }
  }

  const status = verdict.action === 'wait' && verdict.code !== null ? VERDICT_STATUSES.get(verdict.code) : undefined

  return status ? status(verdict, facts) : null
}

// What a stored verdict kept of its facts. It never kept the base's sha or the lists.
function storedFacts(verdict: GateVerdict): VerdictFacts {
  return { head: verdict.sha ?? '', depsPending: [], missing: [], pending: [], baseSha: '', failing: [] }
}

// The verdict as the gate stores it, with null for each member the verdict lacks, as the step from version 3 fills them.
function gateVerdictOf(verdict: JudgedVerdict): GateVerdict {
  return {
    action: verdict.action,
    code: verdict.code,
    reasons: verdict.reasons ?? [],
    mergeState: verdict.mergeState ?? null,
    sha: verdict.sha ?? null,
    at: verdict.at ?? null,
    after: verdict.after ?? null,
  }
}

// Whether the stored verdict speaks for the current verification, as currentGate in judge.mjs decides.
function currentVerdict(entry: Entry): boolean {
  const gate = entry.gate
  const verification = verificationOf(entry)

  return Boolean(gate?.at && verification?.at && Date.parse(gate.at) >= Date.parse(verification.at))
}

// Decision 37: on merge with no verdict of this tick, the stored verdict for
// the current verification decides, else the PR waits for the gate. A stored
// held counts only while the PR is held, and a hold turns a waiting result into held.
function storedRule(entry: Entry, at: IsoTime): { status: Unstamped<MergeStatus>; since: IsoTime } {
  const gate = entry.gate
  const counts = gate && currentVerdict(entry) && (gate.code !== 'held' || entry.hold)
  const stored = counts ? verdictStatus(gate, storedFacts(gate)) : null
  const result = stored && gate?.at ? { status: stored, since: gate.at } : { status: GATE_PENDING, since: verificationOf(entry)?.at ?? at }

  if (entry.hold && result.status.kind === 'waiting') {
    return { status: HELD_PR, since: result.since }
  }

  return result
}

// The PR waits on merge as the stored rule decides. It keeps its stored verification, a null one included.
export function toMergeStatus(entry: EntryView, at: IsoTime): void {
  writes(entry)

  const { status, since } = storedRule(entry, at)

  write(entry, 'merge', status, since)
}

// The counts that stop a PR, as rollout retry gives them back.
export function resetBudgets(entry: EntryView): void {
  writes(entry)
  entry.attempts = { implement: 0, fix: 0, verify: 0, brief: 0 }
  entry.refunds = 0
  entry.backoff = { failures: 0, until: null }
  entry.tickErrors = 0
  entry.delegate = { ...entry.delegate, runs: 0, limitNotified: false }
}

// One more attempt of a role whose attempts ran out, never more.
export function freshAttempt(entry: EntryView, role: BudgetRole, limit: number): void {
  writes(entry)
  entry.attempts[role] = Math.min(entry.attempts[role], limit - 1)
}

// On verify, the stage alone tells the next advance to verify again, so no
// earlier mark of a parked report or a cut-off implement run stays.
export function wake(entry: EntryView, stage: RestingStage, at: IsoTime): void {
  writes(entry)

  if (stage === 'verify') {
    entry.reportUnchecked = false
    cutOffEnded(entry)
  }

  const status = resting(entry, at)

  if (stage === 'brief') {
    place(entry, 'brief', { status, pr: entry.pr }, at)
  } else if (stage === 'implement') {
    place(entry, 'implement', { status, pr: entry.pr, fix: owedFix(entry) }, at)
  } else {
    place(entry, 'verify', { status, pr: claimedPr(entry) }, at)
  }
}

// What a stage waits for once nothing stops it. A PR with a GitHub PR or a
// session and no fix owed resumes as a cut-off fix run would, so no fresh
// implement run replaces that work. A retry with a written brief owes that
// fix while the PR is still on brief.
export function waitOnStage(entry: EntryView, stage: OpenStage, at: IsoTime): void {
  writes(entry)

  if (stage === 'merge') {
    toMergeStatus(entry, at)
  } else if (stage === 'pre-verify') {
    const status = parkedReport(entry) ? GITHUB : claimWait(entry.claim?.sha ?? null)

    place(entry, 'pre-verify', { status, pr: entry.pr }, at)
  } else if (stage === 'implement' && !owedFix(entry) && (entry.pr || entry.session?.id)) {
    entry.reportUnchecked = false
    place(entry, 'implement', { status: resting(entry, at), pr: entry.pr, fix: noReport(at, false) }, at)
  } else {
    wake(entry, stage, at)
  }
}

// rollout retry on an obstacle: the maintainer removed its cause. The fix
// carries the obstacle and any fix the PR owed, so a lost session still has both.
export function retryFix(entry: EntryView, at: IsoTime): void {
  writes(entry)

  const status = entry.status
  const question = status?.kind === 'needs-you' && status.code === 'obstacle' ? status.question : null
  const evidence = question?.evidence ? `Evidence: ${question.evidence}` : ''
  const note = [question?.text, evidence, owedFix(entry)?.note].filter(Boolean).join('\n\n')

  toFix(entry, 'retry', note, { code: 'retry', at })
}

// rollout retry on a refused merge. With no stored verdict, the stored rule
// does not bring merge-refused back, and the gate judges the PR again.
export function retryMerge(entry: EntryView, at: IsoTime): void {
  writes(entry)
  entry.gate = null
  write(entry, 'merge', GATE_PENDING, at)
}

// A PR sent back to implement is no longer verified or approved.
export function dropVerification(entry: EntryView): void {
  writes(entry)
  entry.approval = null

  if (entry.stage === 'merge' || entry.stage === 'merged') {
    entry.verification = null
  }
}

// The merge delay counts from the approval.
export function approveInbox(entry: EntryView, approval: Approval, { until, at }: { until: IsoTime; at: IsoTime }): void {
  writes(entry)
  entry.approval = approval
  write(entry, 'merge', { kind: 'waiting', code: 'merge-delay', until }, at)
}

// The driver may learn its login only after rollout approve. A login already recorded stays.
export function approvalBy(entry: EntryView, login: GitHubLogin): void {
  writes(entry)

  if (!entry.approval || entry.approval.by !== null) {
    return
  }

  entry.approval = { ...entry.approval, by: login }
}

// The approving review the driver submitted on GitHub. Its id ends any earlier failure.
export function approvalReviewed(entry: EntryView, review: number): void {
  writes(entry)

  if (!entry.approval) {
    return
  }

  entry.approval = { ...entry.approval, review, reviewError: null }
}

// Why the approving review could not be submitted, or null once that no longer applies.
export function approvalReviewError(entry: EntryView, error: string | null): void {
  writes(entry)

  if (!entry.approval) {
    return
  }

  entry.approval = { ...entry.approval, reviewError: error }
}

export function githubApprovalWithdrawn(entry: EntryView): void {
  writes(entry)
  entry.approval = null
}

// The driver keeps no id of a review it read on GitHub.
export function githubApprovalSeen(
  entry: EntryView,
  { patchId, sha, at, by }: CommitStamp & { patchId: string | null; by: GitHubLogin | null },
): void {
  writes(entry)
  entry.approval = { sha, at, patchId, channel: 'github', by, review: null, reviewError: null }
}

export function noteTaken(entry: EntryView): void {
  writes(entry)
  entry.notes.queued = null
}

export function feedbackWaits(entry: EntryView, waiting: boolean): void {
  writes(entry)
  entry.feedback.waiting = waiting
}

export function feedbackTaken(
  entry: EntryView,
  { seen, comments }: { seen: string[]; comments: { id: string; commentId?: number | string | null; body: string }[] },
): void {
  writes(entry)
  entry.feedback.seen = [...seen, ...comments.map((comment) => comment.id)]
  entry.feedback.inFix = [
    ...entry.feedback.inFix,
    ...comments.map((comment) => ({ id: comment.id, commentId: comment.commentId ?? null, body: comment.body.slice(0, 200) })),
  ]

  entry.feedback.waiting = false
}

// The fix answered every comment it carried. The last 50 answered comments are kept.
export function feedbackAnswered(entry: EntryView, handled: HandledFeedback[]): void {
  writes(entry)
  entry.feedback.handled = [...entry.feedback.handled, ...handled].slice(-50)
  entry.feedback.inFix = []
}

// A note queued while another one waits joins it, so the next writing agent gets both.
export function noteQueued(entry: EntryView, text: string): void {
  writes(entry)
  entry.notes.queued = [entry.notes.queued, text].filter(Boolean).join('\n\n')
}

export function noteRecorded(entry: EntryView, record: NoteRecord): void {
  writes(entry)
  entry.notes.records = [...entry.notes.records, record].slice(-NOTES_KEPT)
}

// Every note reaches an agent through the next brief, implement or fix run:
// as the queued note, the fix note or a brief answer. An agent at work never
// reads one, so the run that reads a note is the first of those to start after it.
export function notesRead(entry: EntryView, run: string): void {
  writes(entry)

  for (const record of entry.notes.records) {
    if (record.run === null) {
      record.run = run
    }
  }
}

// A note queued for a brief run reaches its writer as an answer to no question.
export function noteToBrief(entry: EntryView): void {
  writes(entry)

  if (!entry.notes.queued) {
    return
  }

  entry.brief.answers = [...entry.brief.answers, { question: null, answer: entry.notes.queued }]
  entry.notes.queued = null
}

// What the runs and the pre-verify commands record beside the status: attempts, the session and its cost,
// reports, verdicts, findings, failures and the commands' results.

export function attemptTaken(entry: EntryView, role: BudgetRole): void {
  writes(entry)
  entry.attempts[role] += 1
}

// A session that just started has cost nothing yet.
export function sessionStarted(entry: EntryView, id: string): void {
  writes(entry)
  entry.session = { id, costUsd: 0 }
}

// Claude Code no longer has the session, so the next run starts a new one.
export function sessionLost(entry: EntryView): void {
  writes(entry)
  entry.session = null
}

// Only implement and fix runs report a cost, and each starts or resumes a session first.
export function sessionCostReported(entry: EntryView, cost: number): void {
  writes(entry)

  if (entry.session) {
    entry.session.costUsd = cost
  }
}

export function runCost(entry: EntryView, cost: number): void {
  writes(entry)
  entry.costUsd = Number((entry.costUsd + cost).toFixed(4))
}

// Once a run went to the rollout's model, every later run of the PR does too.
export function implementerModelChosen(entry: EntryView, raised: boolean): void {
  writes(entry)
  entry.modelRaised = entry.modelRaised || raised
}

// implementPrompt reads it to name the dependencies the brief did not see.
export function briefDriftRead(entry: EntryView, drift: { id: string; sha: string }[]): void {
  writes(entry)
  entry.brief.drift = drift
}

export function reported(entry: EntryView, report: ReadyReport): void {
  writes(entry)
  entry.report = report
}

export function runSucceeded(entry: EntryView): void {
  writes(entry)
  entry.backoff.failures = 0
}

// An agent run that ended with an error, or with none it could name.
export function runErred(entry: EntryView, error: string | null): void {
  writes(entry)
  entry.lastError = error
}

// The end of a job threw, outside any tick.
export function jobThrew(entry: EntryView, error: string): void {
  writes(entry)
  entry.lastError = error
}

// GitHub could not be read to check the READY report, which waits for a later tick.
export function reportCheckFailed(entry: EntryView, error: string): void {
  writes(entry)
  entry.lastError = error
}

// The wait doubles with each failure in a row, up to 30 minutes.
export function backedOff(entry: EntryView, at: IsoTime): void {
  writes(entry)

  const failures = entry.backoff.failures + 1

  entry.backoff = { failures, until: new Date(Date.parse(at) + Math.min(2 ** failures, 30) * 60_000).toISOString() }
}

export function recordVerdict(entry: EntryView, verdict: VerdictRecord): void {
  writes(entry)
  entry.verdicts = [...entry.verdicts, verdict].slice(-10)
}

// The fix note, the implementer's answers and the next verifier name a
// finding by its id. Every FAIL numbers its own findings from F1.
// `fromReview` lines up with `blocking`: the key of the external review's
// finding a confirmed candidate came from, anything else for every other one.
export function recordFindings(
  entry: EntryView,
  blocking: readonly string[],
  at: IsoTime,
  fromReview: readonly (string | null)[] = [],
): void {
  writes(entry)
  entry.findings = {
    at,
    items: blocking.map((text, index) => {
      const item = { id: `F${index + 1}`, text, answer: null }
      const key = fromReview[index]

      return typeof key === 'string' ? { ...item, fromReview: key } : item
    }),
  }
}

// Every READY report until the next verdict may answer, so one that answers
// nothing keeps the earlier answers. A finding not disputed counts as fixed.
export function recordAnswers(entry: EntryView, addressed: readonly { id: string; action: string; outcome?: string }[]): void {
  writes(entry)

  if (!entry.findings) {
    return
  }

  for (const item of addressed) {
    const finding = entry.findings.items.find((candidate) => candidate.id === item.id)

    if (finding) {
      finding.answer = { outcome: item.outcome === 'disputed' ? 'disputed' : 'fixed', action: item.action }
    }
  }
}

// The cleanup is owed before the first command runs. If the job is cut short,
// the ledger alone tells the next advance that the worktree is the driver's to clean.
export function commandsStarted(entry: EntryView, { sha, at }: CommitStamp): void {
  writes(entry)
  entry.commandsCleanup = sha
  write(entry, 'pre-verify', { kind: 'running', code: 'commands', sha }, at)
}

export function commandsCleaned(entry: EntryView): void {
  writes(entry)
  entry.commandsCleanup = null
}

export function commandsRan(entry: EntryView, { sha, at, results }: CommitStamp & { results: CommandRecord[] }): void {
  writes(entry)

  if (entry.claim) {
    entry.claim.results = { sha, at, results }
  }
}

// What the delegate records beside its status.

export function delegateRunStarted(entry: EntryView): void {
  writes(entry)
  entry.delegate.runs += 1
}

// A stopped delegate gives its run back.
export function delegateRunRefunded(entry: EntryView): void {
  writes(entry)
  entry.delegate.runs = Math.max(0, entry.delegate.runs - 1)
}

// The hash of the question the delegate took last. It takes each question once.
export function delegateAsked(entry: EntryView, question: string): void {
  writes(entry)
  entry.delegate.lastQuestion = question
}

// The last 20 answers are kept.
export function delegateAnswered(entry: EntryView, answer: DelegateAnswer): void {
  writes(entry)
  entry.delegate.answers = [...entry.delegate.answers, answer].slice(-20)
}

export function delegateLimitNotified(entry: EntryView): void {
  writes(entry)
  entry.delegate.limitNotified = true
}

// What a tick records of a PR: its errors and the labels GitHub took.

// A PR counts one error per tick, and the last error of all is kept.
export function tickFailed(entry: EntryView, { error, first }: { error: string; first: boolean }): void {
  writes(entry)

  if (first) {
    entry.tickErrors += 1
  }

  entry.lastError = error
}

export function tickPassed(entry: EntryView): void {
  writes(entry)
  entry.tickErrors = 0
}

export function labelsWritten(entry: EntryView, labels: string[]): void {
  writes(entry)
  entry.labels = { set: labels, error: null }
}

export function labelsFailed(entry: EntryView, error: string): void {
  writes(entry)
  entry.labels.error = error
}

// The status setters below write the stage and the status, never what the stage owns.
// gateVerdict, mergeStarted and githubRefusedMerge write `gate` too.

export function setStatus<At extends OpenStage>(entry: EntryView, stage: At, status: Unstamped<StatusAt<At>>, at: IsoTime): void {
  writes(entry)
  write(entry, stage, status, at)
}

// The driver reserves a run's name after the run started.
export function runName(entry: EntryView, run: string): void {
  writes(entry)

  const status = entry.status

  if (status?.kind === 'running' && 'run' in status) {
    Object.assign(entry, { status: { ...status, run } })
  }
}

// The reviewer takes over only while the writer's run is still the PR's.
export function reviewStarted(entry: EntryView, { run, at }: { run: string; at: IsoTime }): void {
  writes(entry)

  if (entry.status?.kind === 'running' && entry.status.code === 'brief-write') {
    write(entry, 'brief', { kind: 'running', code: 'brief-review', run }, at)
  }
}

// The pass holds for its head and its command lists, across a restart too.
// The verifier then starts as a cut-off one would, once a slot is free and
// the claim is read again.
export function commandsPassed(entry: EntryView, { sha, key, at }: CommitStamp & { key: string }): void {
  writes(entry)

  if (entry.claim) {
    entry.claim.commands = { sha, at, key }
  }

  wake(entry, 'verify', at)
}

// Commands that neither passed nor sent the PR to a fix leave the claim waiting for a slot, to run again.
export function commandsEnded(entry: EntryView, at: IsoTime): void {
  writes(entry)

  if (entry.status?.kind === 'running' && entry.status.code === 'commands') {
    write(entry, 'pre-verify', SLOT, at)
  }
}

// The gate's verdict of this tick, live from its facts.
export function gateVerdict(entry: EntryView, verdict: JudgedVerdict, facts: GateFacts, at: IsoTime): void {
  writes(entry)

  const gate = gateVerdictOf(verdict)

  entry.gate = gate

  const status = verdictStatus(gate, {
    head: facts.pr?.headRefOid ?? '',
    depsPending: facts.depsPending ?? [],
    missing: facts.checks?.missing ?? [],
    pending: facts.checks?.pending ?? [],
    baseSha: facts.mainChecks?.sha ?? '',
    failing: facts.mainChecks?.failing ?? [],
  })

  if (status) {
    write(entry, 'merge', status, at)
  }
}

export function mergeStarted(entry: EntryView, { sha, at }: CommitStamp): void {
  writes(entry)

  if (entry.gate) {
    entry.gate.action = 'merge'
  }

  write(entry, 'merge', { kind: 'running', code: 'merge', sha }, at)
}

export function githubRefusedMerge(entry: EntryView, { gate, error, at }: { gate: JudgedVerdict; error: string; at: IsoTime }): void {
  writes(entry)
  entry.gate = gateVerdictOf(gate)
  write(entry, 'merge', { kind: 'needs-you', code: 'merge-refused', error }, at)
}

// The stored rule of decision 37, for a PR on merge that no gate run decides.
export function mergeStatus(entry: EntryView, at: IsoTime): void {
  writes(entry)

  const { status, since } = storedRule(entry, at)

  write(entry, 'merge', status, since)
}

// A PR in back-off waits it out, on the stages that have one.
export function backOffStatus(entry: EntryView, at: IsoTime): void {
  writes(entry)

  if (entry.status?.kind === 'waiting' && restsOn(entry.stage)) {
    write(entry, entry.stage, resting(entry, at), at)
  }
}

// A hold turns a waiting status into held. A running or needs-you status stays as it is.
export function heldStatus(entry: EntryView, scope: WaitingDetails['held']['scope'], at: IsoTime): void {
  writes(entry)

  if (entry.status?.kind === 'waiting') {
    write(entry, openStage(entry), { kind: 'waiting', code: 'held', scope }, at)
  }
}

export function holdPr(entry: EntryView, hold: Hold): void {
  writes(entry)
  entry.hold = hold
  heldStatus(entry, 'pr', hold.at)
}

export function releasePr(entry: EntryView): void {
  writes(entry)
  entry.hold = null
}

function parkedReport(entry: Entry): boolean {
  return entry.reportUnchecked && Boolean(entry.report)
}

// A held status that no hold covers any more goes back to what its stage
// waits for without a decision. The next step that decides writes the rest.
export function unheld(entry: EntryView, at: IsoTime): void {
  writes(entry)

  if (entry.status?.kind !== 'waiting' || entry.status.code !== 'held') {
    return
  }

  if (entry.stage === 'merge') {
    mergeStatus(entry, at)
  } else if (entry.stage === 'pre-verify' && parkedReport(entry)) {
    write(entry, 'pre-verify', GITHUB, at)
  } else {
    write(entry, openStage(entry), SLOT, at)
  }
}

export function traceWritten(entry: EntryView, { comment, digest, at }: { comment: number; digest: string; at: IsoTime }): void {
  writes(entry)
  entry.trace = { comment, digest, at, error: null }
}

// The record keeps the last write that went through, so the next write edits its comment.
export function traceFailed(entry: EntryView, error: string): void {
  writes(entry)

  const last = entry.trace

  entry.trace = { comment: last?.comment ?? null, digest: last?.digest ?? null, at: last?.at ?? null, error }
}
