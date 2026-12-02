// The state of one PR as data: where it is (stage) and what happens there
// (status). Nothing here decides anything. Erasable syntax only, so Node runs
// this file as it is and the lists below are the one place a code is spelled.

export const STAGES = ['brief', 'implement', 'pre-verify', 'verify', 'merge', 'merged'] as const
export type Stage = (typeof STAGES)[number]
export type OpenStage = Exclude<Stage, 'merged'>

export const STATUS_KINDS = ['running', 'waiting', 'needs-you'] as const
export type StatusKind = (typeof STATUS_KINDS)[number]

// A run's role. The delegate has no attempts of its own, only a run count.
export const ROLES = ['brief', 'implement', 'fix', 'verify', 'delegate'] as const
export type Role = (typeof ROLES)[number]
export type BudgetRole = Exclude<Role, 'delegate'>

// Who acted. `github` is whoever acted on GitHub, outside the driver. `agent`
// is any other agent the driver runs: a brief writer, an implementer or a verifier.
export const ACTORS = ['maintainer', 'driver', 'delegate', 'github', 'agent'] as const
export type Actor = (typeof ACTORS)[number]

// Where an approval or a note came in: a command in the rollout's inbox, or GitHub.
export const CHANNELS = ['inbox', 'github'] as const
export type Channel = (typeof CHANNELS)[number]

// An ISO 8601 time in UTC, as toISOString() and GitHub write it. It is a plain
// string, because tsc cannot check the format of a time made at run time or read from JSON.
export type IsoTime = string

export type GitHubLogin = string

// Some members of a union. Unlike Extract, it refuses a member the union does not have.
export type Subset<Union, Members extends Union> = Members

// A value no member of which can be assigned, at any depth. Its arrays are read-only too.
export type DeepReadonly<Value> = Value extends object ? { readonly [Key in keyof Value]: DeepReadonly<Value[Key]> } : Value

// Why the implementer is sent back. A fix in progress keeps its reason when a
// note joins it or its run fails.
export const FIX_REASONS = [
  'verifier-findings',
  'ci-red',
  'ci-stalled',
  'policy',
  'scope',
  'commands',
  'code-scanning',
  'report-mismatch',
  'worktree',
  'rebase-conflict',
  'maintainer-note',
  'maintainer-review',
  'delegate-answer',
  'retry',
  'no-report',
] as const
export type FixReason = (typeof FIX_REASONS)[number]

export interface Fix {
  reason: FixReason
  // The reason in words, as the events and the fix prompt give it. Empty for a no-report fix.
  text: string
  note: string
  since: IsoTime
  // The cut-off run was the first implement run, so with no session the next run is implement again.
  // True only with the reason no-report.
  firstRun: boolean
}

// One brake, in two scopes: on a PR and on the rollout. The driver holds the
// rollout itself on an account limit.
export interface Hold {
  at: IsoTime
  by: Subset<Actor, 'maintainer' | 'driver'>
  reason: string | null
}

export interface Head {
  id: string
  sha: string
  patchId: string | null
}

// What an agent asked, as its READY schema names it, or what the brief's agents asked.
export const QUESTION_KINDS = [
  'brief-questions',
  'needs-decision',
  'brief-contradiction',
  'stuck',
  'ci',
  'environment',
  'code-scanning',
  'unknown',
] as const
export type QuestionKind = (typeof QUESTION_KINDS)[number]

export interface Question {
  kind: QuestionKind
  text: string
  evidence: string
  run: string | null
  // Set once the delegate handed the question back or failed on it.
  delegate: { outcome: 'escalated' | 'failed'; reason: string } | null
}

// The gate's block codes. Each is a fact on GitHub that the driver reads again every tick.
export const GATE_BLOCK_CODES = ['no-pr', 'pr-not-open', 'never-merge', 'draft', 'wrong-base', 'wrong-head', 'missing-label'] as const
export type GateBlockCode = (typeof GATE_BLOCK_CODES)[number]

// Every status code with the data its sentence needs. A code is added here
// and nowhere else: the stage unions, the sentences and the tests follow.
export interface RunningDetails {
  'brief-write': { code: 'brief-write' }
  'brief-review': { code: 'brief-review' }
  implement: { code: 'implement' }
  fix: { code: 'fix'; reason: FixReason }
  // `asked` is the question the delegate works on.
  delegate: { code: 'delegate'; question: QuestionKind; asked: Question | null }
  commands: { code: 'commands'; sha: string }
  verify: { code: 'verify'; sha: string }
  merge: { code: 'merge'; sha: string }
}

export interface WaitingDetails {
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

export interface NeedsYouDetails {
  'brief-questions': { code: 'brief-questions'; question: Question }
  decision: { code: 'decision'; question: Question }
  obstacle: { code: 'obstacle'; question: Question }
  // `run` is the run that escalated. `note` is the fix note that waits for the ruling.
  dispute: { code: 'dispute'; findings: string[]; text: string; run: string | null; note: string }
  'attempts-exhausted': { code: 'attempts-exhausted'; role: BudgetRole; limit: number; run: string | null }
  errors: { code: 'errors'; error: string; count: number; run: string | null }
  // `from` is the needs-you status the close replaced, which the reopen brings back.
  closed: { code: 'closed'; from: Status | null }
  'code-scanning-alerts': { code: 'code-scanning-alerts'; alerts: string[] }
  approve: { code: 'approve' }
  review: { code: 'review'; stale: boolean }
  'changes-requested': { code: 'changes-requested' }
  'merge-by-hand': { code: 'merge-by-hand'; mergeState: string }
  'github-blocked': { code: 'github-blocked' }
  'merge-refused': { code: 'merge-refused'; error: string }
  'gate-blocked': { code: 'gate-blocked'; gate: GateBlockCode; reasons: string[] }
}

export type RunningCode = keyof RunningDetails
export type WaitingCode = keyof WaitingDetails
export type NeedsYouCode = keyof NeedsYouDetails

// What every status carries, whatever its kind.
export interface StatusBase<Kind extends StatusKind> {
  kind: Kind
  since: IsoTime
}

// The driver's own work. No agent runs under these codes, so they name no run.
export type OwnWorkCode = Subset<RunningCode, 'commands' | 'merge'>

export type RunningOf<Code extends RunningCode> = Code extends OwnWorkCode
  ? RunningDetails[Code] & StatusBase<'running'>
  : RunningDetails[Code] & StatusBase<'running'> & { run: string }
export type WaitingOf<Code extends WaitingCode> = WaitingDetails[Code] & StatusBase<'waiting'>
export type NeedsYouOf<Code extends NeedsYouCode> = NeedsYouDetails[Code] & StatusBase<'needs-you'>

// What takes a needs-you status away. The CLI and the UI print it beside the status.
export type WayOut = 'note' | 'retry' | 'retry-or-note' | 'approve' | 'github'

export const WAY_OUT: Record<NeedsYouCode, WayOut> = {
  'brief-questions': 'note',
  decision: 'note',
  dispute: 'note',
  obstacle: 'retry-or-note',
  'attempts-exhausted': 'retry-or-note',
  errors: 'retry',
  'merge-refused': 'retry',
  approve: 'approve',
  review: 'github',
  'changes-requested': 'github',
  'merge-by-hand': 'github',
  'github-blocked': 'github',
  'gate-blocked': 'github',
  'code-scanning-alerts': 'github',
  closed: 'github',
}

// The codes each stage can have, as data: the types below, the sentences and
// the parity test all read this one table. A hold turns a waiting status into
// `held`. On a running or needs-you status it shows as a marker from `hold`.
export const STAGE_STATUSES = {
  brief: {
    running: ['brief-write', 'brief-review', 'delegate'],
    waiting: ['dependencies', 'dependencies-merge', 'outside-dependency', 'slot', 'backoff', 'held'],
    'needs-you': ['brief-questions', 'attempts-exhausted', 'errors'],
  },
  implement: {
    running: ['implement', 'fix', 'delegate'],
    waiting: ['dependencies', 'outside-dependency', 'slot', 'backoff', 'held'],
    'needs-you': ['decision', 'obstacle', 'attempts-exhausted', 'errors', 'closed'],
  },
  'pre-verify': {
    running: ['commands'],
    waiting: ['github', 'ci', 'code-scanning-pending', 'external-review', 'slot', 'held'],
    'needs-you': ['code-scanning-alerts', 'errors', 'closed'],
  },
  verify: {
    running: ['verify'],
    waiting: ['slot', 'backoff', 'held'],
    'needs-you': ['dispute', 'attempts-exhausted', 'errors', 'closed'],
  },
  merge: {
    running: ['merge'],
    waiting: [
      'dependencies',
      'ci',
      'base-red',
      'base-pending',
      'gate-pending',
      'mergeable-unknown',
      'github-merge-state',
      'code-scanning-pending',
      'merge-delay',
      'queued',
      'review-in-progress',
      'held',
    ],
    'needs-you': [
      'approve',
      'review',
      'changes-requested',
      'merge-by-hand',
      'github-blocked',
      'merge-refused',
      'gate-blocked',
      'code-scanning-alerts',
      'errors',
      'closed',
    ],
  },
} as const satisfies Record<
  OpenStage,
  { running: readonly RunningCode[]; waiting: readonly WaitingCode[]; 'needs-you': readonly NeedsYouCode[] }
>

type CodesAt<At extends OpenStage, Kind extends StatusKind> = (typeof STAGE_STATUSES)[At][Kind][number]

export type StatusAt<At extends OpenStage> =
  RunningOf<CodesAt<At, 'running'>> | WaitingOf<CodesAt<At, 'waiting'>> | NeedsYouOf<CodesAt<At, 'needs-you'>>

export type BriefStatus = StatusAt<'brief'>
export type ImplementStatus = StatusAt<'implement'>
export type PreVerifyStatus = StatusAt<'pre-verify'>
export type VerifyStatus = StatusAt<'verify'>
export type MergeStatus = StatusAt<'merge'>
export type Status = StatusAt<OpenStage>

// What the view may show in place of a stored status: a dead driver cannot write one.
export type ShownStatus = Status | (StatusBase<'waiting'> & { code: 'driver-stopped' })

// A commit, and when the driver recorded something about it.
export interface CommitStamp {
  sha: string
  at: IsoTime
}

// What the driver knows of the head it checks.
export interface Claim {
  sha: string
  // Null on a claim an older driver recorded.
  at: IsoTime | null
  ciPendingSince: IsoTime | null
  outOfScope: string[]
  workflowFiles: string[]
  // The criteria fixed when the verifier of this head started.
  criteria: VerifyCriterion[] | null
  // The commands' pass, kept so a restart does not run them again. It holds for its own commit and command lists.
  commands: (CommitStamp & { key: string }) | null
  // What the driver's commands gave. It speaks for its own commit only.
  results: (CommitStamp & { results: CommandRecord[] }) | null
}

// A PASS binds the patch, not the head: the same patch on a new head keeps it.
export interface Verification extends CommitStamp {
  // Null on a verification an older driver recorded with none. The gate accepts no such verification.
  patchId: string | null
  // Null when no run record proves which verifier passed it.
  run: string | null
}

export interface Approval extends CommitStamp {
  patchId: string | null
  // Null on an approval from before channels.
  channel: Channel | null
  // The login that approved, a maintainer's on GitHub or the driver's own for
  // rollout approve. Null while the driver does not know it.
  by: GitHubLogin | null
  // The id of the approving review the driver submitted on GitHub for rollout approve.
  review: number | null
  // Why the last try to submit that review failed.
  reviewError: string | null
}

// A merge that an older driver recorded with only its commit has that commit, and null for every other member.
export interface Merged {
  by: Subset<Actor, 'driver' | 'github'> | null
  at: IsoTime | null
  // Null when GitHub did not give the merge commit back.
  sha: string | null
  // Where the PR was when it merged, so a merge before verification stays visible. This and `verified`
  // are null on a merge outside the driver that an older driver recorded.
  from: OpenStage | null
  verified: boolean | null
}

export interface Finding {
  id: string
  text: string
  answer: { outcome: 'fixed' | 'disputed'; action: string } | null
  // The key of the external review's finding a confirmed candidate came from. Missing on every other finding.
  fromReview?: string
}

export const REVIEW_SEVERITIES = ['high', 'medium', 'low'] as const
export type ReviewSeverity = (typeof REVIEW_SEVERITIES)[number]

// One finding of an external review as review.json gives it, with its texts cut to their limits.
export interface ReviewFinding {
  severity: ReviewSeverity
  criterion: string
  title: string
  file: string
  line: number
  failureScenario: string
  fix: string
  // Whether the review's previous run reported it too. Null in the list of fixed ones.
  status: 'new' | 'open' | null
}

// What the driver read for one head. It lives as long as the claim: a new head drops it.
export interface Review extends CommitStamp {
  // The review's check run this result came from, so a new run of the same head is read again.
  run: number | null
  // The commit the review read when its result was carried to this head. Line numbers refer to it.
  reusedFrom: string | null
  // Why there is no result. Null when the file was read.
  skipped: string | null
  findings: ReviewFinding[]
  fixed: ReviewFinding[]
  // How many findings the file had beyond the 50 the driver keeps.
  leftOut: number
  // The candidates fixed at the launch of the last verifier of this head. The prompt and the judgment of the verdict read this list.
  candidates: { id: string; key: string }[]
}

// What the driver remembers of a PR's reviews. It lives as long as the PR.
export interface ReviewMemory {
  // The keys that went to a verifier, whatever it answered. The last 500.
  sent: string[]
  // The last 200. `blob` is the file's blob id at the head the verifier read, null when the file was not there.
  refuted: { key: string; blob: string | null; evidence: string; run: string; at: IsoTime }[]
}

export const CANDIDATE_RESULTS = ['confirmed', 'refuted', 'unverifiable', 'unanswered'] as const
export type CandidateResult = (typeof CANDIDATE_RESULTS)[number]

export type SentCandidate = ReviewFinding & { id: string; key: string }

// A candidate the verifier left out is unanswered, with no evidence.
export type CandidateAnswer = SentCandidate & { result: CandidateResult; evidence: string }

export const VERDICTS = ['PASS', 'FAIL'] as const
export type VerdictValue = (typeof VERDICTS)[number]

export const RECHECK_RESULTS = ['resolved', 'open', 'wrong'] as const
export type RecheckResult = (typeof RECHECK_RESULTS)[number]

export const CRITERION_LEVELS = ['required', 'recommended'] as const
export type CriterionLevel = (typeof CRITERION_LEVELS)[number]

export const CRITERION_RESULTS = ['pass', 'fail', 'unverifiable'] as const
export type CriterionResult = (typeof CRITERION_RESULTS)[number]

export const MERGE_POLICIES = ['human', 'manual', 'auto'] as const
export type MergePolicy = (typeof MERGE_POLICIES)[number]

// The trace of a PR, as schemas/trace.json spells it for a tool that audits merges. Its members are snake_case
// because the contract is read outside this repo. A fact the ledger does not hold is still written, as null, 0 or [].
export interface TracePr {
  id: string
  number: number | null
  base: string | null
  author: GitHubLogin | null
}

export interface TracePolicy {
  merge: MergePolicy
  approval: Channel
}

export interface TracePlace {
  stage: Stage
  status: StatusKind | null
  code: string | null
}

export interface TraceRun {
  run: string
  role: Role
  step: string | null
  effort: string | null
  // The model that ran, null until the run ends.
  model: string | null
  sha: string | null
  started_at: IsoTime | null
  ended_at: IsoTime | null
  seconds: number | null
  cost_usd: number
  ok: boolean | null
  result: string | null
}

export interface TraceCost {
  total_usd: number
  // Only the roles that have a run.
  by_role: Partial<Record<Role, number>>
}

export interface TraceVerified {
  sha: string | null
  patch_id: string | null
  at: IsoTime
}

export interface TraceCriterion {
  id: string
  level: CriterionLevel
  result: CriterionResult
}

export interface TraceRecheck {
  // The F id the verifier answered, null when it is not one.
  finding: string | null
  result: RecheckResult
  // Whether the finding came from the external review. Null when the record does not say.
  from_review: boolean | null
}

export interface TraceVerification {
  run: string | null
  sha: string | null
  at: IsoTime | null
  verdict: VerdictValue
  blocking: number
  criteria: TraceCriterion[]
  rechecks: TraceRecheck[]
}

export interface TraceReview {
  sha: string | null
  run: number | null
  skipped: string | null
  reused_from: string | null
  findings: number
  candidates: number
}

export interface TraceAnswer {
  run: string | null
  sha: string | null
  id: string
  result: CandidateResult
}

export interface TraceFindingRecheck {
  run: string | null
  sha: string | null
  result: RecheckResult
}

export interface TraceReviewFinding {
  criterion: string | null
  file: string | null
  title: string | null
  severity: ReviewSeverity
  answers: TraceAnswer[]
  rechecks: TraceFindingRecheck[]
}

export interface TraceApproval {
  channel: Channel | null
  by: GitHubLogin | null
  sha: string | null
  patch_id: string | null
  at: IsoTime
  github_review: number | null
}

export interface TraceMerged {
  sha: string | null
  at: IsoTime
  by: NonNullable<Merged['by']>
}

// A fact the trace leaves out, once per field. A reader matches on the field.
export interface TraceMissing {
  field: string
  reason: string
}

export interface Trace {
  schema_version: 1
  updated_at: IsoTime
  pr: TracePr
  policy: TracePolicy
  place: TracePlace
  head: string | null
  attempts: Record<BudgetRole, number>
  runs: TraceRun[]
  cost: TraceCost
  verified: TraceVerified | null
  verifications: TraceVerification[]
  review: TraceReview | null
  review_findings: TraceReviewFinding[]
  approval: TraceApproval | null
  merged: TraceMerged | null
  missing: TraceMissing[]
}

// The comment that carries a PR's trace, as an entry is to record it.
export interface TraceRecord {
  // The id of the comment that carries the trace, or null before the first write.
  comment: number | null
  // The digest of the trace written last.
  digest: string | null
  at: IsoTime | null
  // The last write's error, or null once a write went through.
  error: string | null
}

// A READY or BLOCKED report as the agent gave it. A BLOCKED report and an older driver's report lack most members.
export interface ReadyReport {
  status: 'READY' | 'BLOCKED'
  summary: string
  pr?: number
  headSha?: string
  checks?: { name: string; conclusion: string }[]
  localVerification?: { command: string; result: string }[]
  checklist?: { item: string; status: CriterionResult; evidence: string }[]
  expected?: { claim: string; observed: string }[]
  filesChanged?: string[]
  changeset?: string
  deviations?: { file: string; reason: string }[]
  gates?: { command: string; exitCode: number; tail: string }[]
  blocked?: { kind: QuestionKind; question: string; evidence: string }
  addressed?: { id: string; action: string; outcome?: 'fixed' | 'disputed' }[]
}

export interface VerifyCriterion {
  id: string
  level: CriterionLevel
  text: string
}

export interface CommandRecord {
  command: string
  stage: 'ready' | 'preVerify'
  level: CriterionLevel
  result: 'pass' | 'fail'
  summary: string
  tail: string
  changes: string[]
}

// One verdict as recordVerdict keeps it. A record an older driver wrote can lack every member but the verdict and its commit.
export interface VerdictRecord {
  verdict: VerdictValue
  sha: string
  summary?: string
  checklist?: { item: string; status: CriterionResult; evidence: string }[]
  blocking?: string[]
  nonBlocking?: string[]
  // The record keeps each re-checked finding's text, answer and review key, because the next FAIL renumbers.
  recheck?: {
    id: string
    status: RecheckResult
    evidence: string
    finding: string | null
    answer: Finding['answer']
    fromReview: string | null
  }[]
  criteria?: (VerifyCriterion & { result: CriterionResult; evidence: string })[]
  external?: CandidateAnswer[]
  at?: IsoTime
  run?: string
}

export interface DelegateAnswer {
  at: IsoTime
  kind: QuestionKind
  question: string
  decision: DelegateResult
  answer: string
  planRefs: string[]
  reasoning: string
  run: string
}

export interface HandledFeedback {
  id: string
  body: string
  action: string | null
  sha: string
  at: IsoTime
}

// How long the driver waits after runs that failed.
export interface Backoff {
  failures: number
  until: IsoTime | null
}

export interface NoteRecord {
  at: IsoTime
  by: Subset<Actor, 'maintainer' | 'delegate'>
  channel: Channel
  text: string
  // What the note answered: the kind and the text of the question, which the prompts list. Null when nothing was asked.
  answers: { kind: string; question: string | null } | null
  // The run that first read it. Null while it waits.
  run: string | null
}

// The notes of the maintainer and of the delegate.
export interface Notes {
  // The text the next writing agent gets. A note from a review on GitHub is queued with no record.
  queued: string | null
  // The last 20 notes as they came.
  records: NoteRecord[]
}

// What the delegate did for this PR. The question it works on lives in the status `running: delegate`.
export interface DelegateRecord {
  runs: number
  lastQuestion: string | null
  limitNotified: boolean
  // The last 20.
  answers: DelegateAnswer[]
}

// What the driver already said about the PR, so it says each thing once.
export interface Notified {
  gateChecks: { claimedAt: IsoTime | null; sha: string | null; seen: string[] } | null
  codeScanningUnavailable: boolean
  codeScanningWait: string | null
  approval: string | null
  githubBlocked: string | null
  ready: string | null
  wouldMerge: string | null
}

// What belongs to the brief, on every entry. `scope` and `heads` are empty for a brief written by hand.
export interface Brief {
  scope: string[]
  heads: Head[]
  // The dependencies that changed after the brief saw them, as the implement launch found them.
  drift: { id: string; sha: string }[]
  // The maintainer's answers to the brief's questions. Only `briefWritten` empties them.
  answers: { question: string | null; answer: string }[]
  // The heads a preview merge of the dependencies conflicted on. Only `briefWritten` clears it.
  previewConflict: string | null
}

// The driver's own labels on the PR, as GitHub last showed them.
export interface Labels {
  set: string[]
  error: string | null
}

// The maintainer's review comments on the PR.
export interface Feedback {
  seen: string[]
  inFix: { id: string; commentId: number | string | null; body: string }[]
  // The last 50.
  handled: HandledFeedback[]
  waiting: boolean
}

// The implementer's session, and the last cost an agent reported for it. Claude Code reports a resumed
// session's cost from the session's start.
export interface Session {
  id: string
  costUsd: number
}

// The patch the claim check last computed, and when the driver first saw it. It outlives a head:
// a rebase with the same patch keeps both, so an approval on GitHub given before the rebase still counts.
export interface Patch {
  id: string | null
  since: IsoTime
}

// The findings of the last FAIL, with the implementer's answers.
export interface Findings {
  at: IsoTime
  items: Finding[]
}

// The gate's last verdict. One from before the gate named its verdicts has no code.
export interface GateVerdict {
  action: string
  code: string | null
  reasons: string[]
  mergeState: string | null
  sha: string | null
  at: IsoTime | null
  after: number | null
}

// What every entry carries, whatever its stage.
export interface EntryBase<At extends Stage = Stage> {
  stage: At

  // The whole entry.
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
  // The last 10.
  verdicts: VerdictRecord[]
  // The head whose commands left a worktree the driver still has to clean up.
  commandsCleanup: string | null

  // The brief.
  brief: Brief

  // The PR on GitHub.
  author: GitHubLogin | null
  labels: Labels
  feedback: Feedback
  review: Review | null
  reviewMemory: ReviewMemory | null
  trace: TraceRecord | null

  // The implementer and its patch.
  session: Session | null
  // The implementer's last report, READY or BLOCKED.
  report: ReadyReport | null
  // The READY report in `report` still waits to be checked against GitHub.
  reportUnchecked: boolean
  findings: Findings | null
  patch: Patch | null
  approval: Approval | null
  gate: GateVerdict | null

  // The claim.
  claim: Claim | null
}

// The brief stage owns nothing. No move to brief changes `pr`.
export interface BriefEntry extends EntryBase<'brief'> {
  status: BriefStatus
  pr: number | null
}

export interface ImplementEntry extends EntryBase<'implement'> {
  status: ImplementStatus
  pr: number | null
  // A fix is owed exactly when `fix` is set.
  fix: Fix | null
}

export interface PreVerifyEntry extends EntryBase<'pre-verify'> {
  status: PreVerifyStatus
  // A first READY report parks here before the claim check sets the number.
  pr: number | null
}

export interface VerifyEntry extends EntryBase<'verify'> {
  status: VerifyStatus
  pr: number
}

export interface MergeEntry extends EntryBase<'merge'> {
  status: MergeStatus
  pr: number
  // Null only on an entry an older driver left on merge with none. The writer places no PR on merge without one.
  verification: Verification | null
}

export interface MergedEntry extends EntryBase<'merged'> {
  status: null
  pr: number | null
  // The verification the PR merged with.
  verification: Verification | null
  // Null on a dependency outside the run, which merges with no record and no commit.
  merged: Merged | null
}

// Entry and Ledger are what version 4 stores.
export type Entry = BriefEntry | ImplementEntry | PreVerifyEntry | VerifyEntry | MergeEntry | MergedEntry

export type EntryAt<At extends Stage> = Extract<Entry, { stage: At }>

// What a stage holds on top of what every entry carries.
export type Own<At extends Stage> = Omit<EntryAt<At>, keyof EntryBase>

// What the writer asks for when it places a PR. A PR goes on merge only with a verification.
export type Placed<At extends Stage> = At extends 'merge' ? Own<'merge'> & { verification: Verification } : Own<At>

// How a run ended, by role. Every result has one row in the transition table.
export type RunFailure = 'stopped' | 'transient' | 'account-limit' | 'session-missing' | 'error'
export type BriefResult = 'written' | 'questions' | 'preview-conflict' | 'failed'
export type ImplementResult = 'ready' | 'blocked' | 'failed'
export type ReportCheck = 'claimed' | 'report-mismatch' | 'github-unavailable'
export type CommandsResult = 'passed' | 'failed-required' | 'dropped'
export type VerifyResult = 'pass' | 'fail' | 'dispute' | 'pass-discarded' | 'stale' | 'failed'
export type DelegateResult = 'answer' | 'escalate' | 'failed' | 'dropped'

// One run in the ledger. `process` lets the next driver end a run that outlived the last one.
export interface RunRecord {
  id: string
  role: Role
  step: 'write' | 'review' | null
  reason: string | null
  startedAt: IsoTime | null
  endedAt: IsoTime | null
  effort: string | null
  model: string | null
  requestedModel: string | null
  resume: boolean | null
  log: string
  ok: boolean | null
  result: string | null
  costUsd: number | null
  seconds: number | null
  awakeSeconds: number | null
  denials: number | null
  stopped: boolean
  error: string | null
  // Only endRun writes it.
  sha?: string | null
  // Only a run that has not ended gets one.
  process?: { pid: number; startTime: string } | { container: string } | null
}

export const COMMANDS = ['approve', 'note', 'retry', 'hold', 'release'] as const
export type CommandName = (typeof COMMANDS)[number]

// What a command takes from a PR it sends back to implement.
export type Drop = 'verification' | 'approval'

// What a command would do, computed from the ledger alone. The driver applies
// it, and the CLI and the UI print it before the command is sent.
export type CommandEffect =
  | { applies: true; stage: Stage; status: Status | null; drops: Drop[]; queued: boolean }
  | { applies: false; reason: string; instead: string | null }

export interface Ledger {
  version: 4
  prs: Record<string, Entry>
  runs: Record<string, RunRecord>
  hold: Hold | null
  githubUnavailable: { since: IsoTime; notified: boolean } | null
  lastMerge: (CommitStamp & { id: string; checked?: string }) | null
}
