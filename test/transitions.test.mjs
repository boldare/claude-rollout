import { test } from 'node:test'
import assert from 'node:assert/strict'
import { freshPr } from '../lib/ledger.mjs'
import { fromVersionThree, fromVersionTwo, stateOf, versionTwoPr } from '../lib/migrations.ts'
import {
  answerBrief,
  approvalBy,
  approvalReviewError,
  approvalReviewed,
  approveInbox,
  attemptTaken,
  authorRead,
  backedOff,
  briefDriftRead,
  briefWaits,
  briefWritten,
  candidatesFixed,
  candidatesRefuted,
  candidatesSent,
  ciPendingSeen,
  ciSettled,
  claimChecked,
  claimMoved,
  claimNewHead,
  commandsCleaned,
  commandsPassed,
  commandsRan,
  commandsStarted,
  criteriaFixed,
  delegateAnswered,
  delegateAsked,
  delegateLimitNotified,
  delegateReturned,
  delegateRunRefunded,
  delegateRunStarted,
  delegateStarted,
  DISPUTE,
  dropVerification,
  escalateDispute,
  escalatedOverDispute,
  escalateErrors,
  escalateExhausted,
  feedbackAnswered,
  feedbackTaken,
  feedbackWaits,
  fixReasonCode,
  freshAttempt,
  gateCheckLogged,
  gateVerdict,
  githubApprovalSeen,
  githubApprovalWithdrawn,
  githubRefusedMerge,
  headMovedSamePatch,
  holdPr,
  implementerModelChosen,
  jobThrew,
  joinFix,
  labelsFailed,
  labelsRead,
  labelsWritten,
  mergeCommitRead,
  mergeStarted,
  noteQueued,
  noteRecorded,
  notesRead,
  noteTaken,
  noteToBrief,
  noticed,
  recordAnswers,
  recordFindings,
  recordVerdict,
  recoverRun,
  refundAttempt,
  releasePr,
  reportCheckFailed,
  reported,
  reportUsed,
  reportWaits,
  mergeStatus,
  resetBudgets,
  retryFix,
  retryMerge,
  reviewRead,
  runCost,
  runErred,
  runFailed,
  runName,
  runStarted,
  runSucceeded,
  sessionCostReported,
  sessionLost,
  sessionStarted,
  setStatus,
  tickFailed,
  tickPassed,
  toBlocked,
  toClaimed,
  toClosed,
  toFix,
  toMergeStatus,
  toMerged,
  toPending,
  toReopened,
  toVerified,
  traceFailed,
  traceWritten,
  unheld,
  verifyAgain,
  waitOnStage,
  wake,
} from '../lib/transitions.ts'

const SHA = 'a'.repeat(40)
const OLD_SHA = 'b'.repeat(40)
const AT = '2001-02-03T04:05:06.000Z'
const EARLIER = '2001-02-03T03:00:00.000Z'
const OPENED = '2001-02-03T02:00:00.000Z'
const LATER = '2001-02-03T05:00:00.000Z'

// An entry as the migrations leave it: the version 2 fields, migrated at OPENED to version 4.
function entryWith(fields = {}, { briefWritten: written = false, runs = {} } = {}) {
  const three = fromVersionTwo({ ...versionTwoPr(), ...fields }, { id: 'P1', briefWritten: written, runs, events: [], at: OPENED })

  return fromVersionThree(three, { id: 'P1', runs })
}

// A version 2 verification, as entryWith takes it.
function verification(sha = SHA) {
  return { sha, patchId: 'patch-1', at: EARLIER }
}

// The version 4 verification entryWith makes of it. No run record proves its verifier.
function verificationFour(sha = SHA) {
  return { sha, at: EARLIER, patchId: 'patch-1', run: null }
}

// The entry without the members a stage it left owned.
function without(entry, ...members) {
  const copy = { ...entry }

  for (const member of members) {
    delete copy[member]
  }

  return copy
}

// A claim of the head with the defaults of the step from version 3.
function claimOf(sha, fields = {}) {
  return {
    sha,
    at: null,
    ciPendingSince: null,
    outOfScope: [],
    workflowFiles: [],
    criteria: null,
    commands: null,
    results: null,
    ...fields,
  }
}

function slot(since = AT) {
  return { kind: 'waiting', code: 'slot', since }
}

function ciAt(sha, since = AT) {
  return { kind: 'waiting', code: 'ci', sha, missing: [], pending: [], since }
}

function noReport(since = AT, firstRun = false) {
  return { reason: 'no-report', text: '', note: '', since, firstRun }
}

function question(kind, text, evidence, run) {
  return { kind, text, evidence, run, delegate: null }
}

const DECISION = { kind: 'needs-decision', question: 'Keep the old flag?', evidence: 'cli.mjs:12', run: 'P1-01-implement' }

test('transitions: escalatedOverDispute is true for a PR escalated over a dispute', () => {
  const entry = entryWith({ state: 'escalated', escalation: DISPUTE })

  assert.equal(escalatedOverDispute(entry), true)
})

test('transitions: escalatedOverDispute is false for another escalation or a dispute left behind', () => {
  assert.equal(escalatedOverDispute(entryWith({ state: 'escalated', escalation: 'repeated errors' })), false)
  assert.equal(escalatedOverDispute(entryWith({ state: 'needs_fix', escalation: DISPUTE })), false)
})

test('transitions: toFix sends the PR to a fix and drops the verification', () => {
  const entry = entryWith({ state: 'verified', pr: 7, claimedSha: SHA, verified: verification() })
  const before = structuredClone(entry)

  toFix(entry, 'merge gate', 'CI is red', { code: 'ci-red', at: AT })

  assert.deepEqual(entry, {
    ...without(before, 'verification'),
    stage: 'implement',
    status: slot(),
    fix: { reason: 'ci-red', text: 'merge gate', note: 'CI is red', since: AT, firstRun: false },
  })
})

test('transitions: toFix in back-off waits it out', () => {
  const entry = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: SHA, retryAfter: LATER, failStreak: 2 })

  toFix(entry, 'CI is red', 'fix it', { code: 'ci-red', at: AT })

  assert.deepEqual(entry.status, { kind: 'waiting', code: 'backoff', until: LATER, failures: 2, since: AT })
  assert.equal(stateOf(entry), 'needs_fix')
})

test('transitions: joinFix adds a note under the note of the fix', () => {
  const entry = entryWith({ state: 'needs_fix', fixReason: 'verifier findings', fixNote: 'first' })
  const before = structuredClone(entry)

  joinFix(entry, 'second')

  assert.deepEqual(entry, { ...before, fix: { ...before.fix, note: 'first\n\nsecond' } })
})

test('transitions: joinFix starts from an empty note when the fix has none', () => {
  const entry = entryWith({ state: 'needs_fix' })
  const before = structuredClone(entry)

  joinFix(entry, 'second')

  assert.deepEqual(entry, { ...before, fix: { ...before.fix, note: '\n\nsecond' } })
})

test('transitions: joinFix changes nothing on a PR that owes no fix', () => {
  const entry = entryWith({ state: 'verifying', pr: 7, claimedSha: SHA })
  const before = structuredClone(entry)

  joinFix(entry, 'second')

  assert.deepEqual(entry, before)
})

test('transitions: answerBrief records the answer and sends the PR back to its brief', () => {
  const blocked = { kind: 'brief-questions', question: 'Which file?', evidence: '', run: 'P1-01-brief-review' }
  const entry = entryWith({
    state: 'blocked',
    blocked,
    attempts: { implement: 0, fix: 0, verify: 0, brief: 2 },
    briefAnswers: [{ question: 'Earlier?', answer: 'yes' }],
  })

  const before = structuredClone(entry)

  answerBrief(entry, 'Which file?', 'lib/a.mjs', AT)

  assert.deepEqual(entry, {
    ...before,
    brief: {
      ...before.brief,
      answers: [
        { question: 'Earlier?', answer: 'yes' },
        { question: 'Which file?', answer: 'lib/a.mjs' },
      ],
    },
    attempts: { ...before.attempts, brief: 1 },
    stage: 'brief',
    status: slot(),
  })
})

test('transitions: answerBrief keeps the brief attempts at 0', () => {
  const entry = entryWith({ state: 'escalated' })
  const before = structuredClone(entry)

  answerBrief(entry, null, 'write it from the plan', AT)

  assert.deepEqual(entry, {
    ...without(before, 'fix'),
    brief: { ...before.brief, answers: [{ question: null, answer: 'write it from the plan' }] },
    stage: 'brief',
    status: slot(),
  })
})

test('transitions: a PR with a number that goes back to brief keeps its number', () => {
  const entry = entryWith({ state: 'fixing', pr: 7, fixReason: 'CI is red', fixNote: 'the test fails' })

  toBlocked(entry, { kind: 'brief-questions', question: 'Which file?', evidence: '', run: 'P1-02-fix' }, { at: AT })

  assert.deepEqual([entry.stage, entry.pr, Object.hasOwn(entry, 'fix')], ['brief', 7, false])
})

test('transitions: toPending sends the PR back to pending', () => {
  const entry = entryWith({ state: 'briefing', attempts: { implement: 0, fix: 0, verify: 0, brief: 1 } })
  const before = structuredClone(entry)

  toPending(entry, AT)

  assert.deepEqual(entry, { ...before, stage: 'brief', status: slot() })
})

test('transitions: briefWaits gives the brief attempt back and remembers the heads', () => {
  const entry = entryWith({ state: 'briefing', attempts: { implement: 0, fix: 0, verify: 0, brief: 1 } })
  const before = structuredClone(entry)
  const heads = [{ id: 'P0', sha: SHA, patchId: 'patch-0' }]

  briefWaits(entry, `P0@${SHA}`, { heads, at: AT })

  assert.deepEqual(entry, {
    ...before,
    attempts: { ...before.attempts, brief: 0 },
    brief: { ...before.brief, previewConflict: `P0@${SHA}` },
    stage: 'brief',
    status: { kind: 'waiting', code: 'dependencies-merge', heads, since: AT },
  })
})

test('transitions: briefWaits keeps the brief attempts at 0', () => {
  const entry = entryWith({ state: 'briefing' })
  const before = structuredClone(entry)

  briefWaits(entry, `P0@${SHA}`, { heads: [], at: AT })

  assert.deepEqual(entry, {
    ...before,
    brief: { ...before.brief, previewConflict: `P0@${SHA}` },
    stage: 'brief',
    status: { kind: 'waiting', code: 'dependencies-merge', heads: [], since: AT },
  })
})

test('transitions: briefWritten records the brief and sends the PR back to pending', () => {
  const entry = entryWith({
    state: 'briefing',
    previewConflict: `P1@${OLD_SHA}`,
    briefAnswers: [{ question: 'Which file?', answer: 'lib/a.mjs' }],
    briefDrift: [{ id: 'P0', sha: OLD_SHA }],
    failStreak: 2,
  })

  const before = structuredClone(entry)
  const heads = [{ id: 'P1', sha: SHA, patchId: 'patch-1' }]

  briefWritten(entry, { scope: ['lib/a.mjs'], heads, at: AT })

  assert.deepEqual(entry, {
    ...before,
    brief: { scope: ['lib/a.mjs'], heads, drift: [{ id: 'P0', sha: OLD_SHA }], answers: [], previewConflict: null },
    backoff: { ...before.backoff, failures: 0 },
    stage: 'implement',
    status: slot(),
    fix: null,
  })
})

test('transitions: runStarted puts the PR in the running status of its role', () => {
  const started = {
    brief: ['brief', { kind: 'running', code: 'brief-write', run: '', since: AT }],
    implement: ['implement', { kind: 'running', code: 'implement', run: '', since: AT }],
    fix: ['implement', { kind: 'running', code: 'fix', reason: 'no-report', run: '', since: AT }],
    verify: ['verify', { kind: 'running', code: 'verify', sha: SHA, run: '', since: AT }],
  }

  for (const [role, [stage, status]] of Object.entries(started)) {
    const entry = entryWith({ state: 'pending' })
    const before = structuredClone(entry)
    const fix = stage === 'implement' ? { fix: null } : {}

    runStarted(entry, role, { at: AT, sha: SHA })

    assert.deepEqual(entry, { ...before, stage, status, ...fix }, role)
  }
})

test('transitions: runStarted for a fix runs under the reason of the fix and keeps it', () => {
  const entry = entryWith({ state: 'needs_fix', pr: 7, fixReason: 'CI is red', fixNote: 'the test fails' })
  const fix = { reason: 'ci-red', text: 'CI is red', note: 'the test fails', since: OPENED, firstRun: false }

  runStarted(entry, 'fix', { at: AT })

  assert.deepEqual(entry.status, { kind: 'running', code: 'fix', reason: 'ci-red', run: '', since: AT })
  assert.deepEqual(entry.fix, fix)
  assert.equal(entry.stage, 'implement')
})

test('transitions: runName names the run of a running status and keeps its time', () => {
  const entry = entryWith({ state: 'pending' })

  runStarted(entry, 'implement', { at: AT })
  runName(entry, 'P1-01-implement')

  assert.deepEqual(entry.status, { kind: 'running', code: 'implement', run: 'P1-01-implement', since: AT })

  const waiting = entryWith({ state: 'needs_fix' })
  const before = structuredClone(waiting)

  runName(waiting, 'P1-02-fix')

  assert.deepEqual(waiting, before)
})

test('transitions: runFailed interrupts the PR with the role of the run', () => {
  const entry = entryWith({ state: 'fixing', pr: 7 })
  const before = structuredClone(entry)

  runFailed(entry, 'fix', AT)

  assert.deepEqual(entry, { ...before, status: slot(), fix: noReport() })
})

test('transitions: runFailed of a first implement run owes a no-report fix that names it', () => {
  const entry = entryWith({ state: 'implementing' })

  runFailed(entry, 'implement', AT)

  assert.deepEqual([entry.stage, entry.fix], ['implement', noReport(AT, true)])
})

test("transitions: runFailed keeps a fix run's fix, its reason and its note, and the PR owes that fix again", () => {
  const entry = entryWith({ state: 'fixing', pr: 7, sessionId: 'session-1', fixReason: 'verifier findings', fixNote: 'F1: the flag.' })
  const before = structuredClone(entry)

  runFailed(entry, 'fix', AT)

  assert.deepEqual(entry, { ...before, status: slot() })
  assert.deepEqual(entry.fix, {
    reason: 'verifier-findings',
    text: 'verifier findings',
    note: 'F1: the flag.',
    since: OPENED,
    firstRun: false,
  })
})

test('transitions: runFailed keeps a fix in back-off while it lasts', () => {
  const entry = entryWith({ state: 'fixing', pr: 7, fixReason: 'CI is red', fixNote: 'test fails', retryAfter: LATER, failStreak: 1 })

  runFailed(entry, 'fix', AT)

  assert.deepEqual(
    [entry.stage, entry.status, entry.fix.reason],
    ['implement', { kind: 'waiting', code: 'backoff', until: LATER, failures: 1, since: AT }, 'ci-red'],
  )
})

test('transitions: runFailed rests a brief and a verify run on their own stage, in back-off while it lasts', () => {
  const brief = entryWith({ state: 'briefing' })

  runFailed(brief, 'brief', AT)

  assert.deepEqual([brief.stage, brief.status, Object.hasOwn(brief, 'fix')], ['brief', slot(), false])

  const verify = entryWith({ state: 'verifying', pr: 7, claimedSha: SHA, retryAfter: LATER, failStreak: 1 })

  runFailed(verify, 'verify', AT)

  assert.deepEqual([verify.stage, verify.status], ['verify', { kind: 'waiting', code: 'backoff', until: LATER, failures: 1, since: AT }])
})

test('transitions: reportWaits parks the READY report for a later tick', () => {
  const entry = entryWith({ state: 'implementing', ready: { status: 'READY', pr: 7, headSha: SHA } })
  const before = structuredClone(entry)

  reportWaits(entry, AT)

  assert.deepEqual(entry, {
    ...without(before, 'fix'),
    reportUnchecked: true,
    stage: 'pre-verify',
    status: { kind: 'waiting', code: 'github', since: AT },
  })
})

test('transitions: reportUsed drops the mark of the parked report and keeps the status', () => {
  const entry = entryWith({ state: 'interrupted', interruptedRole: 'report', ready: { status: 'READY', pr: 7, headSha: SHA } })
  const before = structuredClone(entry)

  reportUsed(entry)

  assert.deepEqual(entry, { ...before, reportUnchecked: false })
})

test('transitions: reportUsed ends the mark of a cut-off first implement run', () => {
  const entry = entryWith({ state: 'implementing' })

  runFailed(entry, 'implement', AT)
  reportUsed(entry)

  assert.deepEqual(entry.fix, noReport(AT, false))
})

test('transitions: toClaimed records the claim of a READY report', () => {
  const entry = entryWith({ state: 'implementing', ciPendingSince: EARLIER, verified: verification(OLD_SHA) })
  const before = structuredClone(entry)

  toClaimed(entry, { pr: 7, sha: SHA, at: AT })

  assert.deepEqual(entry, {
    ...without(before, 'fix'),
    pr: 7,
    claim: claimOf(SHA, { at: AT }),
    stage: 'pre-verify',
    status: ciAt(SHA),
  })
})

test('transitions: toClaimed on a claimed entry keeps the lists of the last head until the claim check writes them', () => {
  const entry = entryWith({
    state: 'ready_claimed',
    pr: 7,
    claimedSha: OLD_SHA,
    claimedAt: EARLIER,
    ciPendingSince: EARLIER,
    outOfScope: ['docs/a.md'],
    workflowFiles: ['.github/workflows/ci.yml'],
  })

  const before = structuredClone(entry)

  toClaimed(entry, { pr: 7, sha: SHA, at: AT })

  assert.deepEqual(entry.claim, { ...before.claim, sha: SHA, at: AT, ciPendingSince: null })
})

test('transitions: claimNewHead claims the new head and drops the verification and the approval', () => {
  const entry = entryWith({
    state: 'verified',
    pr: 7,
    claimedSha: OLD_SHA,
    claimedAt: EARLIER,
    ciPendingSince: EARLIER,
    verified: verification(OLD_SHA),
    approved: { sha: OLD_SHA, patchId: 'patch-1', at: EARLIER },
  })

  const before = structuredClone(entry)

  claimNewHead(entry, { sha: SHA, at: AT })

  assert.deepEqual(entry, {
    ...without(before, 'verification'),
    approval: null,
    claim: { ...before.claim, sha: SHA, at: AT, ciPendingSince: null },
    stage: 'pre-verify',
    status: ciAt(SHA),
  })
})

function reviewOf(sha, fields = {}) {
  return { sha, at: EARLIER, run: 41, reusedFrom: null, skipped: null, findings: [], fixed: [], leftOut: 0, candidates: [], ...fields }
}

test('transitions: claimMoved claims the new head, drops the review of the old one and writes no status', () => {
  const entry = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: OLD_SHA, claimedAt: EARLIER, ciPendingSince: EARLIER })

  entry.review = reviewOf(OLD_SHA)

  const before = structuredClone(entry)

  claimMoved(entry, { sha: SHA, at: AT })

  assert.deepEqual(entry, { ...before, claim: { ...before.claim, sha: SHA, at: AT, ciPendingSince: null }, review: null })
})

test('transitions: claimMoved leaves an entry with no review without one', () => {
  const entry = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: OLD_SHA, claimedAt: EARLIER })
  const before = structuredClone(entry)

  claimMoved(entry, { sha: SHA, at: AT })

  assert.deepEqual(entry, { ...before, claim: { ...before.claim, sha: SHA, at: AT, ciPendingSince: null } })
  assert.equal(entry.review, null)
})

test('transitions: claimMoved on an entry with no claim makes one with the defaults of the step', () => {
  const entry = entryWith({ state: 'implementing' })

  claimMoved(entry, { sha: SHA, at: AT })

  assert.deepEqual(entry.claim, claimOf(SHA, { at: AT }))
})

test('transitions: reviewRead stores the review of the head and changes nothing else', () => {
  const entry = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: SHA })
  const before = structuredClone(entry)
  const review = reviewOf(SHA, { run: null, skipped: 'no review run on the head' })

  reviewRead(entry, review)

  assert.deepEqual(entry, { ...before, review })
})

test('transitions: toClaimed and claimNewHead drop a review of another head, and keep one of the claimed head', () => {
  const claims = {
    toClaimed: (entry) => toClaimed(entry, { pr: 7, sha: SHA, at: AT }),
    claimNewHead: (entry) => claimNewHead(entry, { sha: SHA, at: AT }),
  }

  for (const [name, claim] of Object.entries(claims)) {
    const other = entryWith({ state: 'verified', pr: 7, claimedSha: OLD_SHA, verified: verification(OLD_SHA) })
    const same = entryWith({ state: 'verified', pr: 7, claimedSha: OLD_SHA, verified: verification(OLD_SHA) })

    other.review = reviewOf(OLD_SHA)
    same.review = reviewOf(SHA)
    claim(other)
    claim(same)

    assert.equal(other.review, null, name)
    assert.deepEqual(same.review, reviewOf(SHA), name)
  }
})

const FIXED_CANDIDATES = [
  { id: 'X1', key: 'review.correctness\nsrc/orders/total.ts\nthe total ignores a refunded line' },
  { id: 'X2', key: 'review.errors\nsrc/orders/refund.ts\na refused refund is dropped' },
]

test('transitions: candidatesFixed sets the candidates of the stored review and changes nothing else', () => {
  const entry = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: SHA })

  entry.review = reviewOf(SHA, { candidates: [{ id: 'X1', key: 'an earlier launch' }] })

  const before = structuredClone(entry)

  candidatesFixed(entry, FIXED_CANDIDATES)

  assert.deepEqual(entry, { ...before, review: { ...before.review, candidates: FIXED_CANDIDATES } })

  candidatesFixed(entry, [])

  assert.deepEqual(entry.review.candidates, [])
})

test('transitions: candidatesFixed leaves an entry with no review without one', () => {
  for (const review of [undefined, null]) {
    const entry = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: SHA })

    if (review === null) {
      entry.review = null
    }

    const before = structuredClone(entry)

    candidatesFixed(entry, FIXED_CANDIDATES)

    assert.deepEqual(entry, before, String(review))
  }
})

test('transitions: candidatesSent creates the memory, moves a key sent again to the end and changes nothing else', () => {
  const entry = entryWith({ state: 'verifying', pr: 7, claimedSha: SHA })
  const before = structuredClone(entry)

  candidatesSent(entry, ['first', 'second'])

  assert.deepEqual(entry, { ...before, reviewMemory: { sent: ['first', 'second'], refuted: [] } })

  candidatesSent(entry, ['third', 'first'])

  assert.deepEqual(entry.reviewMemory, { sent: ['second', 'third', 'first'], refuted: [] })
})

test('transitions: candidatesSent keeps the refuted list and the last 500 keys', () => {
  const entry = entryWith({ state: 'verifying', pr: 7, claimedSha: SHA })
  const refuted = [{ key: 'old', blob: null, evidence: 'Gone at a1a1a1a.', run: 'P1-02-verify', at: EARLIER }]
  const keys = Array.from({ length: 499 }, (_, i) => `key ${i + 1}`)

  entry.reviewMemory = { sent: keys, refuted }
  candidatesSent(entry, ['key 1', 'key 500', 'key 501'])

  assert.equal(entry.reviewMemory.sent.length, 500)
  assert.deepEqual(entry.reviewMemory.sent.slice(0, 2), ['key 3', 'key 4'])
  assert.deepEqual(entry.reviewMemory.sent.slice(-3), ['key 1', 'key 500', 'key 501'])
  assert.deepEqual(entry.reviewMemory.refuted, refuted)
})

test('transitions: candidatesSent with no key writes nothing', () => {
  const entry = entryWith({ state: 'verifying', pr: 7, claimedSha: SHA })
  const before = structuredClone(entry)

  candidatesSent(entry, [])

  assert.deepEqual(entry, before)
  assert.equal(entry.reviewMemory, null)

  entry.reviewMemory = { sent: ['first'], refuted: [] }
  candidatesSent(entry, [])

  assert.deepEqual(entry.reviewMemory, { sent: ['first'], refuted: [] })
})

function refutation(key, fields = {}) {
  return {
    key,
    blob: '3b18e512dba79e4c8300dd08aeb37f8e728b8dad',
    evidence: `${key} is refuted at a1a1a1a.`,
    run: 'P1-04-verify',
    at: AT,
    ...fields,
  }
}

test('transitions: candidatesRefuted creates the memory, moves a key refuted again to the end with its new record and changes nothing else', () => {
  const entry = entryWith({ state: 'verifying', pr: 7, claimedSha: SHA })
  const before = structuredClone(entry)
  const first = refutation('first')
  const second = refutation('second', { blob: null })

  candidatesRefuted(entry, [first, second])

  assert.deepEqual(entry, { ...before, reviewMemory: { sent: [], refuted: [first, second] } })

  const again = refutation('first', { evidence: 'Still refuted at b2b2b2b.', run: 'P1-05-verify', at: LATER })
  const third = refutation('third')

  candidatesRefuted(entry, [again, third])

  assert.deepEqual(entry.reviewMemory, { sent: [], refuted: [second, again, third] })

  const last = refutation('second', { evidence: 'The last record of the call.' })

  candidatesRefuted(entry, [refutation('second'), last])

  assert.deepEqual(entry.reviewMemory.refuted, [again, third, last])
})

test('transitions: candidatesRefuted keeps the sent keys and the last 200 records', () => {
  const entry = entryWith({ state: 'verifying', pr: 7, claimedSha: SHA })
  const records = Array.from({ length: 199 }, (_, i) => refutation(`key ${i + 1}`))

  entry.reviewMemory = { sent: ['first', 'second'], refuted: records }
  candidatesRefuted(entry, [refutation('key 1', { at: LATER }), refutation('key 200'), refutation('key 201')])

  const keys = entry.reviewMemory.refuted.map((record) => record.key)

  assert.equal(keys.length, 200)
  assert.deepEqual(keys.slice(0, 2), ['key 3', 'key 4'])
  assert.deepEqual(keys.slice(-3), ['key 1', 'key 200', 'key 201'])
  assert.equal(entry.reviewMemory.refuted.at(-3).at, LATER)
  assert.deepEqual(entry.reviewMemory.sent, ['first', 'second'])
})

test('transitions: candidatesRefuted with no record writes nothing', () => {
  const entry = entryWith({ state: 'verifying', pr: 7, claimedSha: SHA })
  const before = structuredClone(entry)

  candidatesRefuted(entry, [])

  assert.deepEqual(entry, before)
  assert.equal(entry.reviewMemory, null)

  entry.reviewMemory = { sent: ['first'], refuted: [refutation('first')] }
  candidatesRefuted(entry, [])

  assert.deepEqual(entry.reviewMemory, { sent: ['first'], refuted: [refutation('first')] })
})

test('transitions: a claim that moves keeps the review memory, which lives as long as the PR', () => {
  const memory = { sent: ['first', 'second'], refuted: [] }
  const claims = {
    toClaimed: (entry) => toClaimed(entry, { pr: 7, sha: SHA, at: AT }),
    claimNewHead: (entry) => claimNewHead(entry, { sha: SHA, at: AT }),
    claimMoved: (entry) => claimMoved(entry, { sha: SHA, at: AT }),
  }

  for (const [name, claim] of Object.entries(claims)) {
    const entry = entryWith({ state: 'verified', pr: 7, claimedSha: OLD_SHA, verified: verification(OLD_SHA) })

    entry.review = reviewOf(OLD_SHA)
    entry.reviewMemory = structuredClone(memory)
    claim(entry)

    assert.equal(entry.review, null, name)
    assert.deepEqual(entry.reviewMemory, memory, name)
  }
})

test('transitions: verifyAgain sends the PR back to its claim', () => {
  const entry = entryWith({ state: 'verifying', pr: 7, claimedSha: SHA })
  const before = structuredClone(entry)

  verifyAgain(entry, AT)

  assert.deepEqual(entry, { ...before, stage: 'pre-verify', status: ciAt(SHA) })
})

test('transitions: toVerified binds the verification to the patch and the run that passed it, and clears the findings', () => {
  const entry = entryWith({
    state: 'verifying',
    pr: 7,
    claimedSha: SHA,
    patchSinceId: 'patch-2',
    patchSince: EARLIER,
    attempts: { implement: 1, fix: 1, verify: 2, brief: 0 },
    findings: { items: [{ id: 'F1', text: 'a finding' }] },
  })

  const before = structuredClone(entry)

  toVerified(entry, { sha: SHA, at: AT, run: 'P1-03-verify' })

  assert.deepEqual(entry, {
    ...before,
    verification: { sha: SHA, at: AT, patchId: 'patch-2', run: 'P1-03-verify' },
    attempts: { ...before.attempts, verify: 0 },
    findings: null,
    stage: 'merge',
    status: { kind: 'waiting', code: 'gate-pending', since: AT },
  })
})

test('transitions: toVerified with no patch read records a verification with no patch id', () => {
  const entry = entryWith({ state: 'verifying', pr: 7, claimedSha: SHA })

  toVerified(entry, { sha: SHA, at: AT, run: null })

  assert.deepEqual(entry.verification, { sha: SHA, at: AT, patchId: null, run: null })
})

test('transitions: toBlocked blocks the PR on the record it is given', () => {
  const blocked = { kind: 'needs-decision', question: 'Which API?', evidence: 'two APIs fit', run: 'P1-01-implement' }
  const entry = entryWith({ state: 'implementing' })
  const before = structuredClone(entry)

  toBlocked(entry, blocked, { at: AT })

  assert.deepEqual(entry, {
    ...before,
    status: {
      kind: 'needs-you',
      code: 'decision',
      question: question('needs-decision', 'Which API?', 'two APIs fit', 'P1-01-implement'),
      since: AT,
    },
  })
})

test('transitions: toBlocked puts each kind of question on its stage and code', () => {
  const report = (kind) => ({ kind, question: 'What now?', evidence: 'line one\nline two', run: 'P1-02-fix' })
  const cases = [
    [report('brief-questions'), 'brief', 'brief-questions', 'brief-questions'],
    [report('brief-contradiction'), 'implement', 'decision', 'brief-contradiction'],
    [report('a kind no schema has'), 'implement', 'decision', 'unknown'],
    [report('environment'), 'implement', 'obstacle', 'environment'],
    [report('ci'), 'implement', 'obstacle', 'ci'],
    [report('stuck'), 'implement', 'obstacle', 'stuck'],
    [report('code-scanning'), 'implement', 'obstacle', 'code-scanning'],
  ]

  for (const [blocked, stage, code, kind] of cases) {
    const entry = entryWith({ state: 'fixing', pr: 7, fixReason: 'CI is red' })
    const fix = structuredClone(entry.fix)

    toBlocked(entry, blocked, { at: AT })

    const asked = question(kind, 'What now?', 'line one\nline two', 'P1-02-fix')

    assert.deepEqual(entry.status, { kind: 'needs-you', code, question: asked, since: AT })
    assert.equal(entry.stage, stage, blocked.kind)
    assert.deepEqual(entry.fix, stage === 'implement' ? fix : undefined, blocked.kind)
  }
})

test('transitions: toBlocked puts the driver code scanning block on its alerts, on merge while a verification holds', () => {
  const blocked = { kind: 'code-scanning', question: 'New alerts.', evidence: 'alert one\nalert two', run: null }
  const claimed = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: SHA })

  toBlocked(claimed, blocked, { at: AT })

  assert.equal(claimed.stage, 'pre-verify')
  assert.deepEqual(claimed.status, { kind: 'needs-you', code: 'code-scanning-alerts', alerts: ['alert one', 'alert two'], since: AT })

  const verified = entryWith({ state: 'verified', pr: 7, claimedSha: SHA, verified: verification() })

  toBlocked(verified, blocked, { at: AT })

  assert.equal(verified.stage, 'merge')
  assert.equal(verified.status.code, 'code-scanning-alerts')
  assert.deepEqual(verified.verification, verificationFour())
})

test('transitions: toBlocked keeps a closed PR on its stage, and one still on its brief goes to implement', () => {
  const closed = { kind: 'closed', question: 'PR #7 was closed.', evidence: '', run: null }

  for (const [fields, stage] of [
    [{ state: 'ready_claimed', pr: 7, claimedSha: SHA }, 'pre-verify'],
    [{ state: 'verified', pr: 7, claimedSha: SHA, verified: verification() }, 'merge'],
    [{ state: 'pending', pr: 7 }, 'implement'],
  ]) {
    const entry = entryWith(fields)

    toBlocked(entry, closed, { at: AT })

    assert.deepEqual([entry.stage, entry.status], [stage, { kind: 'needs-you', code: 'closed', from: null, since: AT }], fields.state)
  }
})

test('transitions: a close on merge keeps the verification, and one from brief owes no fix', () => {
  const verified = entryWith({ state: 'verified', pr: 7, claimedSha: SHA, verified: verification() })
  const pending = entryWith({ state: 'pending', pr: 7 })

  toClosed(verified, CLOSE)
  toClosed(pending, CLOSE)

  assert.deepEqual(verified.verification, verificationFour())
  assert.deepEqual([pending.stage, pending.fix], ['implement', null])
})

test('transitions: toBlocked records the code and the reasons of a gate block, and keeps the verification', () => {
  const entry = entryWith({ state: 'verified', pr: 7, claimedSha: SHA, verified: verification() })
  const gate = { action: 'block', code: 'draft', reasons: ['PR is a draft'] }

  toBlocked(entry, { kind: 'gate', question: 'PR is a draft', evidence: '', run: null }, { at: AT, gate })

  assert.equal(entry.stage, 'merge')
  assert.deepEqual(entry.status, { kind: 'needs-you', code: 'gate-blocked', gate: 'draft', reasons: ['PR is a draft'], since: AT })
  assert.deepEqual(entry.verification, verificationFour())
})

test('transitions: escalateExhausted escalates a PR out of fix attempts', () => {
  const entry = entryWith({ state: 'needs_fix', pr: 7, attempts: { implement: 1, fix: 3, verify: 0, brief: 0 } })
  const before = structuredClone(entry)

  escalateExhausted(entry, { role: 'fix', limit: 3, at: AT, run: 'P1-04-fix' })

  assert.deepEqual(entry, {
    ...before,
    lastError: 'fix attempts exhausted (3)',
    status: { kind: 'needs-you', code: 'attempts-exhausted', role: 'fix', limit: 3, run: 'P1-04-fix', since: AT },
  })
})

test('transitions: escalateExhausted escalates a PR out of brief attempts', () => {
  const entry = entryWith({ state: 'pending', attempts: { implement: 0, fix: 0, verify: 0, brief: 2 } })
  const before = structuredClone(entry)

  escalateExhausted(entry, { role: 'brief', limit: 2, at: AT, run: null })

  assert.deepEqual(entry, {
    ...before,
    lastError: 'brief attempts exhausted (2)',
    status: { kind: 'needs-you', code: 'attempts-exhausted', role: 'brief', limit: 2, run: null, since: AT },
  })
})

test('transitions: escalateDispute escalates an upheld dispute and keeps the findings for a fix', () => {
  const entry = entryWith({ state: 'verifying', pr: 7, claimedSha: SHA, verified: verification() })
  const before = structuredClone(entry)

  escalateDispute(entry, {
    note: 'F1: still open',
    text: 'the verifier still finds F1 open',
    at: AT,
    run: 'P1-03-verify',
    findings: ['F1'],
  })

  assert.deepEqual(entry, {
    ...before,
    lastError: 'the verifier still finds F1 open',
    status: {
      kind: 'needs-you',
      code: 'dispute',
      findings: ['F1'],
      text: 'the verifier still finds F1 open',
      run: 'P1-03-verify',
      note: 'F1: still open',
      since: AT,
    },
  })
})

test('transitions: escalateErrors escalates a PR after repeated errors', () => {
  const entry = entryWith({ state: 'ready_claimed', pr: 7, lastError: 'GitHub answered 502 Bad Gateway for PR #7', tickErrors: 5 })
  const before = structuredClone(entry)

  escalateErrors(entry, { at: AT, run: 'P1-02-implement' })

  assert.deepEqual(entry, {
    ...before,
    status: {
      kind: 'needs-you',
      code: 'errors',
      error: 'GitHub answered 502 Bad Gateway for PR #7',
      count: 5,
      run: 'P1-02-implement',
      since: AT,
    },
  })
})

test('transitions: escalateErrors writes the count it is given, and the running commands stop on pre-verify', () => {
  const entry = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: SHA, lastError: 'npm test did not start: spawn sh ENOENT' })

  commandsStarted(entry, { sha: SHA, at: EARLIER })

  const before = structuredClone(entry)

  escalateErrors(entry, { at: AT, run: null, count: 5 })

  assert.equal(before.tickErrors, 0)
  assert.deepEqual(entry, {
    ...before,
    status: {
      kind: 'needs-you',
      code: 'errors',
      error: 'npm test did not start: spawn sh ENOENT',
      count: 5,
      run: null,
      since: AT,
    },
  })
})

test('transitions: escalateErrors on merge keeps the verification', () => {
  const entry = entryWith({ state: 'verified', pr: 7, claimedSha: SHA, verified: verification(), lastError: 'HTTP 502', tickErrors: 5 })

  escalateErrors(entry, { at: AT, run: null })

  assert.deepEqual([entry.stage, entry.status.code, entry.verification], ['merge', 'errors', verificationFour()])
})

const QUESTION_STATUS = {
  kind: 'needs-you',
  code: 'decision',
  question: question('needs-decision', 'Keep the old flag?', 'cli.mjs:12', 'P1-01-implement'),
  since: EARLIER,
}

const CLOSE = { at: AT, text: 'PR #7 was closed on GitHub.' }

test('transitions: toClosed keeps a needs-you status whole in from, and the fix the PR owes', () => {
  const fix = { reason: 'verifier-findings', text: 'verifier findings', note: '<findings>', since: OPENED, firstRun: false }
  const entry = entryWith({ state: 'needs_fix', pr: 7 })

  entry.status = QUESTION_STATUS
  entry.fix = fix

  toClosed(entry, CLOSE)

  assert.deepEqual(
    [entry.stage, entry.status, entry.fix],
    ['implement', { kind: 'needs-you', code: 'closed', from: QUESTION_STATUS, since: AT }, fix],
  )
})

test('transitions: toClosed keeps an escalation with the members it gained', () => {
  const entry = entryWith({ state: 'ready_claimed', pr: 7, lastError: 'HTTP 502', tickErrors: 5 })

  escalateErrors(entry, { at: EARLIER, run: 'P1-02-implement' })

  const escalated = structuredClone(entry.status)

  toClosed(entry, CLOSE)
  toReopened(entry, LATER)

  assert.deepEqual(entry.status, escalated)
  assert.equal(escalated.run, 'P1-02-implement')
})

test('transitions: toClosed keeps nothing from a waiting status, and a PR on its brief closes on implement', () => {
  for (const [fields, stage] of [
    [{ state: 'ready_claimed', pr: 7, claimedSha: SHA }, 'pre-verify'],
    [{ state: 'pending', pr: 7 }, 'implement'],
  ]) {
    const entry = entryWith(fields)

    toClosed(entry, CLOSE)

    assert.deepEqual([entry.stage, entry.status.code, entry.status.from], [stage, 'closed', null], fields.state)
  }
})

test('transitions: toReopened brings the kept status back unchanged, with its time and its question', () => {
  const entry = entryWith({ state: 'needs_fix', pr: 7 })

  entry.status = QUESTION_STATUS
  toClosed(entry, CLOSE)
  toReopened(entry, LATER)

  assert.deepEqual([entry.stage, entry.status], ['implement', QUESTION_STATUS])

  const disputed = entryWith({ state: 'escalated', escalation: DISPUTE, pr: 7, claimedSha: SHA })

  toClosed(disputed, CLOSE)
  toReopened(disputed, LATER)

  assert.deepEqual([disputed.stage, disputed.status.code, disputed.status.since], ['verify', 'dispute', OPENED])
})

test('transitions: toReopened without a kept status waits on the stage, as a retry does', () => {
  const claimed = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: SHA })
  const verified = entryWith({ state: 'verified', pr: 7, claimedSha: SHA, verified: verification() })

  for (const entry of [claimed, verified]) {
    toClosed(entry, CLOSE)
    toReopened(entry, LATER)
  }

  assert.deepEqual([claimed.stage, claimed.status], ['pre-verify', ciAt(SHA, LATER)])
  assert.deepEqual([verified.stage, verified.status.code], ['merge', 'gate-pending'])
})

test('transitions: toMerged with a record writes it, and drops what a close kept and the fix', () => {
  const entry = entryWith({ state: 'needs_fix', pr: 7 })
  const merged = { by: 'github', at: AT, sha: null, from: 'implement', verified: false }

  entry.status = QUESTION_STATUS
  toClosed(entry, CLOSE)
  toMerged(entry, { merged })

  assert.deepEqual([entry.stage, entry.status, entry.merged, entry.verification], ['merged', null, merged, null])
  assert.equal(Object.hasOwn(entry, 'fix'), false)
})

test('transitions: retryMerge drops the stored verdict and waits for the gate', () => {
  const refused = { action: 'wait', code: 'merge-refused', reasons: ['GitHub refused the merge (ruleset)'], sha: SHA, at: LATER }
  const entry = entryWith({ state: 'verified', pr: 7, claimedSha: SHA, verified: verification(), gate: refused })

  assert.equal(entry.status.code, 'merge-refused')

  retryMerge(entry, AT)

  assert.deepEqual([entry.stage, entry.status, entry.gate], ['merge', { kind: 'waiting', code: 'gate-pending', since: AT }, null])
})

test('setStatus, gateVerdict, mergeStatus: a status that replaces closed, gate-blocked or code-scanning-alerts leaves the block', () => {
  const facts = {
    pr: { headRefOid: SHA },
    depsPending: [],
    checks: { missing: [], pending: ['test'] },
    mainChecks: { sha: OLD_SHA, failing: [] },
  }

  const gateBlock = { kind: 'gate', question: 'PR is a draft', evidence: '', run: null }
  const alerts = { kind: 'code-scanning', question: 'New alerts.', evidence: 'alert', run: null }
  const leave = [
    (entry) => setStatus(entry, entry.stage, { kind: 'waiting', code: 'slot' }, LATER),
    (entry) => gateVerdict(entry, { action: 'wait', code: 'ci-pending', reasons: [] }, facts, LATER),
    (entry) => mergeStatus(entry, LATER),
  ]

  for (const [index, write] of leave.entries()) {
    for (const block of [gateBlock, alerts]) {
      const entry = entryWith({ state: 'verified', pr: 7, claimedSha: SHA, verified: verification() })

      toBlocked(entry, block, { at: AT })
      assert.equal(stateOf(entry), 'blocked')

      write(entry)

      assert.equal(stateOf(entry), 'verified', `${index} ${block.kind}`)
    }
  }

  const closed = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: SHA })

  toClosed(closed, CLOSE)
  setStatus(closed, 'pre-verify', { kind: 'waiting', code: 'slot' }, LATER)

  assert.equal(stateOf(closed), 'ready_claimed')
})

test('setStatus: the same block written again keeps the block and its time', () => {
  const entry = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: SHA })

  toBlocked(entry, { kind: 'code-scanning', question: 'New alerts.', evidence: 'alert one', run: null }, { at: AT })
  setStatus(entry, 'pre-verify', { kind: 'needs-you', code: 'code-scanning-alerts', alerts: ['alert two'] }, LATER)

  assert.deepEqual([entry.status.code, entry.status.since, entry.status.alerts], ['code-scanning-alerts', AT, ['alert two']])
})

test('transitions: toMerged with no field marks the PR merged with the verification it had on merge and no record', () => {
  const entry = entryWith({ state: 'verified', pr: 7, verified: verification() })
  const before = structuredClone(entry)

  toMerged(entry)

  assert.deepEqual(entry, { ...before, stage: 'merged', status: null, verification: verificationFour(), merged: null })
})

test('transitions: toMerged from a stage other than merge has no verification', () => {
  const entry = entryWith({ state: 'verifying', pr: 7, claimedSha: SHA })
  const merged = { by: 'github', at: AT, sha: SHA, from: 'verify', verified: false }

  toMerged(entry, { merged })

  assert.deepEqual([entry.stage, entry.verification, entry.merged], ['merged', null, merged])
})

test('transitions: toMerged keeps the stored record of an entry already merged when it gets none', () => {
  const entry = entryWith({ state: 'verified', pr: 7, verified: verification() })
  const merged = { by: 'driver', at: AT, sha: SHA, from: 'merge', verified: true }

  toMerged(entry, { merged })
  toMerged(entry, { pr: 7 })

  assert.deepEqual([entry.merged, entry.verification], [merged, verificationFour()])
})

test('transitions: toMerged records the PR number of a merge outside the run', () => {
  const entry = entryWith({ state: 'pending' })
  const before = structuredClone(entry)

  toMerged(entry, { pr: 12 })

  assert.deepEqual(entry, { ...before, pr: 12, stage: 'merged', status: null, verification: null, merged: null })
})

const TRACE_DIGEST = 'd'.repeat(64)

test('transitions: traceWritten records the comment, the digest and the time, with no error', () => {
  const entry = entryWith({ state: 'verified', pr: 7, verified: verification() })

  traceFailed(entry, 'HTTP 502: Bad Gateway')
  traceWritten(entry, { comment: 501, digest: TRACE_DIGEST, at: AT })

  assert.deepEqual(entry.trace, { comment: 501, digest: TRACE_DIGEST, at: AT, error: null })
})

test('transitions: traceFailed keeps the last write that went through, and gives nulls with none', () => {
  const written = entryWith({ state: 'verified', pr: 7, verified: verification() })

  traceWritten(written, { comment: 501, digest: TRACE_DIGEST, at: AT })
  traceFailed(written, 'HTTP 502: Bad Gateway')

  assert.deepEqual(written.trace, { comment: 501, digest: TRACE_DIGEST, at: AT, error: 'HTTP 502: Bad Gateway' })

  const fresh = entryWith({ state: 'verified', pr: 7, verified: verification() })

  traceFailed(fresh, 'HTTP 502: Bad Gateway')

  assert.deepEqual(fresh.trace, { comment: null, digest: null, at: null, error: 'HTTP 502: Bad Gateway' })
})

test('transitions: toClaimed and toMerged drop the trace record of another PR number, and keep the one of the same number', () => {
  const record = { comment: 501, digest: TRACE_DIGEST, at: AT, error: null }
  const traced = (state) => ({ ...entryWith({ state, pr: 7, claimedSha: OLD_SHA }), trace: structuredClone(record) })

  const claimedAgain = traced('ready_claimed')
  const claimedElsewhere = traced('ready_claimed')
  const mergedAgain = traced('verified')
  const mergedElsewhere = traced('verified')

  toClaimed(claimedAgain, { pr: 7, sha: SHA, at: AT })
  toClaimed(claimedElsewhere, { pr: 8, sha: SHA, at: AT })
  toMerged(mergedAgain, { pr: 7 })
  toMerged(mergedElsewhere, { pr: 8 })

  assert.deepEqual(claimedAgain.trace, record)
  assert.equal(claimedElsewhere.trace, null)
  assert.deepEqual(mergedAgain.trace, record)
  assert.equal(mergedElsewhere.trace, null)

  const untraced = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: OLD_SHA })

  toClaimed(untraced, { pr: 8, sha: SHA, at: AT })
  toMerged(untraced, { pr: 9 })

  assert.equal(untraced.trace, null)
})

test('transitions: recoverRun sends a briefing back to pending without a refund', () => {
  const entry = entryWith({ state: 'briefing', attempts: { implement: 0, fix: 0, verify: 0, brief: 1 } })
  const before = structuredClone(entry)

  assert.equal(recoverRun(entry, { refund: false, at: AT }), 'brief')
  assert.deepEqual(entry, { ...before, status: slot() })
})

test('transitions: recoverRun sends a briefing back to pending with its attempt refunded', () => {
  const entry = entryWith({ state: 'briefing', attempts: { implement: 0, fix: 0, verify: 0, brief: 1 } })
  const before = structuredClone(entry)

  assert.equal(recoverRun(entry, { refund: true, at: AT }), 'brief')
  assert.deepEqual(entry, { ...before, attempts: { ...before.attempts, brief: 0 }, refunds: 1, status: slot() })
})

test('transitions: recoverRun interrupts a run state with its role and no refund', () => {
  const entry = entryWith({ state: 'fixing', pr: 7, attempts: { implement: 1, fix: 2, verify: 0, brief: 0 } })
  const before = structuredClone(entry)

  assert.equal(recoverRun(entry, { refund: false, at: AT }), 'fix')
  assert.deepEqual(entry, { ...before, status: slot(), fix: noReport() })
})

test('transitions: recoverRun interrupts a run state with its attempt refunded', () => {
  const entry = entryWith({ state: 'verifying', pr: 7, claimedSha: SHA, attempts: { implement: 1, fix: 0, verify: 1, brief: 0 } })
  const before = structuredClone(entry)

  assert.equal(recoverRun(entry, { refund: true, at: AT }), 'verify')
  assert.deepEqual(entry, {
    ...before,
    attempts: { ...before.attempts, verify: 0 },
    refunds: 1,
    status: slot(),
  })
})

test('transitions: recoverRun keeps a refunded attempt at 0', () => {
  const entry = entryWith({ state: 'implementing' })
  const before = structuredClone(entry)

  assert.equal(recoverRun(entry, { refund: true, at: AT }), 'implement')
  assert.deepEqual(entry, { ...before, status: slot(), fix: noReport(AT, true) })
})

test('transitions: recoverRun leaves a PR in no run state untouched', () => {
  const entry = entryWith({ state: 'needs_fix', pr: 7, attempts: { implement: 1, fix: 1, verify: 0, brief: 0 } })
  const before = structuredClone(entry)

  assert.equal(recoverRun(entry, { refund: true, at: AT }), null)
  assert.deepEqual(entry, before)
})

test('recoverRun: commands a dead driver ran leave the claim waiting for a slot, with no refund and no role', () => {
  const entry = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: SHA, attempts: { implement: 1, fix: 0, verify: 0, brief: 0 } })

  setStatus(entry, 'pre-verify', { kind: 'running', code: 'commands', sha: SHA }, EARLIER)

  const before = structuredClone(entry)

  assert.equal(recoverRun(entry, { refund: true, at: AT }), null)
  assert.deepEqual(entry, { ...before, status: slot() })
})

test('recoverRun: a delegate whose run is gone hands its question back and gives its run back, with no role', () => {
  const entry = entryWith({
    state: 'blocked',
    pr: 7,
    blocked: DECISION,
    delegate: { runs: 1, lastQuestion: null, limitNotified: false, answers: [] },
  })

  delegateStarted(entry, { run: 'P1-01-delegate', at: EARLIER })

  const before = structuredClone(entry)

  assert.equal(recoverRun(entry, { refund: true, at: AT }), null)
  assert.deepEqual(entry, {
    ...before,
    delegate: { ...before.delegate, runs: 0 },
    status: {
      kind: 'needs-you',
      code: 'decision',
      question: question('needs-decision', 'Keep the old flag?', 'cli.mjs:12', 'P1-01-implement'),
      since: AT,
    },
  })
})

test('recoverRun: the driver own merge keeps its status', () => {
  const entry = entryWith({ state: 'verified', pr: 7, claimedSha: SHA, verified: verification() })

  setStatus(entry, 'merge', { kind: 'running', code: 'merge', sha: SHA }, EARLIER)

  const before = structuredClone(entry)

  assert.equal(recoverRun(entry, { refund: true, at: AT }), null)
  assert.deepEqual(entry, before)
})

test('refundAttempt: gives one attempt back and counts it under five refunds, none at five, never below 0', () => {
  const attempts = { implement: 0, fix: 2, verify: 0, brief: 0 }
  const first = entryWith({ attempts: { ...attempts } })
  const fifth = entryWith({ attempts: { ...attempts }, refunds: 4 })
  const spent = entryWith({ attempts: { ...attempts }, refunds: 5 })
  const unused = entryWith({ attempts: { ...attempts }, refunds: 1 })

  refundAttempt(first, 'fix')
  refundAttempt(fifth, 'fix')
  refundAttempt(spent, 'fix')
  refundAttempt(unused, 'verify')

  assert.deepEqual([first.attempts, first.refunds], [{ ...attempts, fix: 1 }, 1])
  assert.deepEqual([fifth.attempts, fifth.refunds], [{ ...attempts, fix: 1 }, 5])
  assert.deepEqual([spent.attempts, spent.refunds], [attempts, 5])
  assert.deepEqual([unused.attempts, unused.refunds], [attempts, 1])
})

test('recoverRun: a cut-off fix run keeps the fix it ran for, with its reason and note, as a stopped one does', () => {
  const fields = {
    state: 'fixing',
    pr: 7,
    sessionId: 'session-1',
    fixReason: 'verifier findings',
    fixNote: 'F1: the flag.',
    attempts: { implement: 1, fix: 1, verify: 1, brief: 0 },
  }

  const cut = entryWith(structuredClone(fields))
  const stopped = entryWith(structuredClone(fields))
  const before = structuredClone(cut)

  assert.equal(recoverRun(cut, { refund: true, at: AT }), 'fix')

  refundAttempt(stopped, 'fix')
  runFailed(stopped, 'fix', AT)

  assert.deepEqual(cut, stopped)
  assert.deepEqual(cut, {
    ...before,
    attempts: { ...before.attempts, fix: 0 },
    refunds: 1,
    status: slot(),
  })

  assert.deepEqual(cut.fix, {
    reason: 'verifier-findings',
    text: 'verifier findings',
    note: 'F1: the flag.',
    since: OPENED,
    firstRun: false,
  })
})

test('recoverRun: a refund at start counts against the five of a PR, and none is given at five', () => {
  const attempts = { implement: 1, fix: 0, verify: 0, brief: 1 }
  const fifth = entryWith({ state: 'implementing', attempts: { ...attempts }, refunds: 4 })
  const spent = entryWith({ state: 'implementing', attempts: { ...attempts }, refunds: 5 })
  const briefing = entryWith({ state: 'briefing', attempts: { ...attempts }, refunds: 5 })
  const unrefunded = entryWith({ state: 'implementing', attempts: { ...attempts }, refunds: 4 })

  recoverRun(fifth, { refund: true, at: AT })
  recoverRun(spent, { refund: true, at: AT })
  recoverRun(briefing, { refund: true, at: AT })
  recoverRun(unrefunded, { refund: false, at: AT })

  assert.deepEqual([fifth.attempts, fifth.refunds], [{ ...attempts, implement: 0 }, 5])
  assert.deepEqual([spent.attempts, spent.refunds], [attempts, 5])
  assert.deepEqual([briefing.attempts, briefing.refunds], [attempts, 5])
  assert.deepEqual([unrefunded.attempts, unrefunded.refunds], [attempts, 4])
})

test('recoverRun: at start a cut-off delegate run gives its run back, as a stopped one does', () => {
  const fields = { state: 'blocked', pr: 7, blocked: DECISION, refunds: 2 }
  const delegated = (runs) => {
    const entry = entryWith({ ...fields, delegate: { runs, lastQuestion: null, limitNotified: false, answers: [] } })

    delegateStarted(entry, { run: 'P1-02-delegate', at: EARLIER })

    return entry
  }

  const cut = delegated(2)
  const stopped = delegated(2)
  const kept = delegated(2)
  const none = delegated(0)

  recoverRun(cut, { refund: true, at: AT })
  recoverRun(kept, { refund: false, at: AT })
  recoverRun(none, { refund: true, at: AT })

  stopped.delegate.runs -= 1
  delegateReturned(stopped, { outcome: null, reason: '', at: AT })

  assert.deepEqual(cut, stopped)
  assert.deepEqual([cut.delegate.runs, cut.refunds], [1, 2])
  assert.equal(cut.status.code, 'decision')
  assert.equal(kept.delegate.runs, 2)
  assert.equal(none.delegate.runs, 0)
})

test('resetBudgets: the attempts, the refunds, the failure streak, the errors, the backoff and the delegate runs go back', () => {
  const entry = entryWith({
    state: 'escalated',
    attempts: { implement: 2, fix: 4, verify: 3, brief: 2 },
    refunds: 5,
    failStreak: 3,
    tickErrors: 5,
    retryAfter: LATER,
    delegate: { runs: 2, lastQuestion: 'abc', limitNotified: true, answers: [] },
  })

  const before = structuredClone(entry)

  resetBudgets(entry)

  assert.deepEqual(entry, {
    ...before,
    attempts: { implement: 0, fix: 0, verify: 0, brief: 0 },
    refunds: 0,
    backoff: { failures: 0, until: null },
    tickErrors: 0,
    delegate: { runs: 0, lastQuestion: 'abc', limitNotified: false, answers: [] },
  })
})

test('freshAttempt: a role at its limit gets one attempt back, and a role below it keeps its count', () => {
  const entry = entryWith({ state: 'escalated', attempts: { implement: 2, fix: 1, verify: 0, brief: 0 } })

  freshAttempt(entry, 'implement', 2)
  freshAttempt(entry, 'fix', 4)

  assert.deepEqual(entry.attempts, { implement: 1, fix: 1, verify: 0, brief: 0 })
})

test('wake: a PR waits on its stage with its fix, and on verify', () => {
  const fix = { reason: 'verifier-findings', note: 'F1', since: EARLIER }
  const implement = entryWith({ state: 'escalated', escalation: 'fix attempts exhausted', fixReason: 'verifier findings', fixNote: 'F1' })

  implement.fix = fix
  wake(implement, 'implement', AT)

  assert.deepEqual([implement.stage, implement.status, implement.fix], ['implement', slot(), fix])

  const verify = entryWith({ state: 'escalated', escalation: 'verify attempts exhausted', pr: 7, claimedSha: SHA })

  wake(verify, 'verify', AT)

  assert.deepEqual([verify.stage, verify.status], ['verify', slot()])
})

test('wake: a back-off still ahead stays', () => {
  const entry = entryWith({ state: 'escalated', retryAfter: LATER, failStreak: 2 })

  wake(entry, 'brief', AT)

  assert.deepEqual(entry.status, { kind: 'waiting', code: 'backoff', until: LATER, failures: 2, since: AT })
})

test('waitOnStage: each stage waits for what it waits for once nothing stops it', () => {
  const brief = entryWith({ state: 'escalated' })

  waitOnStage(brief, 'brief', AT)
  assert.deepEqual([brief.stage, brief.status], ['brief', slot()])

  const claimed = entryWith({ state: 'escalated', pr: 7, claimedSha: SHA })

  waitOnStage(claimed, 'pre-verify', AT)
  assert.deepEqual([claimed.stage, claimed.status], ['pre-verify', ciAt(SHA)])

  const parked = entryWith({ state: 'escalated', sessionId: 'session-1', interruptedRole: 'report', ready: { status: 'READY' } })

  waitOnStage(parked, 'pre-verify', AT)
  assert.deepEqual([parked.reportUnchecked, parked.status], [true, { kind: 'waiting', code: 'github', since: AT }])

  const verified = entryWith({ state: 'escalated', pr: 7, claimedSha: SHA, verified: verification() })

  waitOnStage(verified, 'merge', AT)
  assert.deepEqual([verified.stage, verified.status], ['merge', { kind: 'waiting', code: 'gate-pending', since: EARLIER }])
})

test('waitOnStage: work on implement with no fix owed resumes as a cut-off fix run, and an owed fix stays', () => {
  const session = entryWith({ state: 'escalated', sessionId: 'session-1', interruptedRole: 'verify' })

  waitOnStage(session, 'implement', AT)
  assert.deepEqual([session.status, session.fix], [slot(), noReport()])

  const owed = entryWith({ state: 'needs_fix', pr: 7, fixReason: 'CI is red', fixNote: 'red' })
  const fix = owed.fix

  waitOnStage(owed, 'implement', AT)
  assert.deepEqual([owed.stage, owed.fix], ['implement', fix])

  const fresh = entryWith({ state: 'escalated' })

  waitOnStage(fresh, 'implement', AT)
  assert.deepEqual([fresh.stage, fresh.fix], ['implement', null])
})

test('retryFix: the obstacle, its evidence and the note of an owed fix make the fix retry', () => {
  const blocked = { kind: 'environment', question: 'The runner has no Docker.', evidence: 'docker: not found', run: 'P1-02-fix' }
  const entry = entryWith({ state: 'blocked', blocked, pr: 7, fixReason: 'CI is red', fixNote: 'red' })

  entry.fix = { reason: 'ci-red', text: 'CI is red', note: 'red', since: EARLIER, firstRun: false }
  retryFix(entry, AT)

  const note = 'The runner has no Docker.\n\nEvidence: docker: not found\n\nred'

  assert.deepEqual([entry.stage, entry.status], ['implement', slot()])
  assert.deepEqual(entry.fix, { reason: 'retry', text: 'retry', note, since: AT, firstRun: false })
  assert.equal(fixReasonCode(entry.fix.text), 'retry')

  const bare = entryWith({ state: 'blocked', blocked: { ...blocked, evidence: '' } })

  retryFix(bare, AT)
  assert.equal(bare.fix.note, 'The runner has no Docker.')
})

test('dropVerification: the verification and the approval go', () => {
  const entry = entryWith({
    state: 'verified',
    pr: 7,
    claimedSha: SHA,
    verified: verification(),
    approved: { ...verification(), channel: 'inbox' },
  })

  dropVerification(entry)

  assert.deepEqual([entry.verification, entry.approval], [null, null])
})

test('approveInbox: the approval, and the merge delay from it', () => {
  const entry = entryWith({ state: 'escalated', tickErrors: 5, pr: 7, claimedSha: SHA, verified: verification() })
  const approval = { sha: SHA, at: AT, patchId: 'patch-1', channel: 'inbox', by: null, review: null, reviewError: null }

  approveInbox(entry, approval, { until: LATER, at: AT })

  assert.deepEqual(entry.approval, approval)
  assert.deepEqual(entry.verification, verificationFour())
  assert.deepEqual([entry.stage, entry.status], ['merge', { kind: 'waiting', code: 'merge-delay', until: LATER, since: AT }])
})

function inboxApproved(fields = {}) {
  const approved = { sha: SHA, patchId: 'patch-1', at: AT, channel: 'inbox', by: null, review: null, reviewError: null, ...fields }

  return entryWith({ state: 'verified', pr: 7, claimedSha: SHA, verified: verification(), approved })
}

test('approvalBy, approvalReviewed, approvalReviewError: nothing without an approval', () => {
  const entry = entryWith({ state: 'verified', pr: 7, claimedSha: SHA, verified: verification(), approved: null })

  approvalBy(entry, 'demo-maintainer')
  approvalReviewed(entry, 7700112233)
  approvalReviewError(entry, 'POST repos/example/widgets/pulls/7/reviews: HTTP 422: Unprocessable Entity')

  assert.equal(entry.approval, null)
})

test('approvalBy: the login goes on an approval with none, and a login already there stays', () => {
  const entry = inboxApproved()
  const kept = entry.approval

  approvalBy(entry, 'demo-maintainer')

  assert.notEqual(entry.approval, kept)
  assert.deepEqual(entry.approval, { ...kept, by: 'demo-maintainer' })

  const known = inboxApproved({ by: 'octocat' })

  approvalBy(known, 'demo-maintainer')
  assert.equal(known.approval.by, 'octocat')
})

test('approvalReviewed: the review id goes on the approval, and an earlier failure goes', () => {
  const entry = inboxApproved({ by: 'demo-maintainer', reviewError: 'GET user: HTTP 500: Server Error' })
  const before = entry.approval

  approvalReviewed(entry, 7700112233)

  assert.notEqual(entry.approval, before)
  assert.deepEqual(entry.approval, { ...before, review: 7700112233, reviewError: null })
})

test('approvalReviewError: a failure is set, and null clears it', () => {
  const entry = inboxApproved({ by: 'demo-maintainer' })
  const before = entry.approval
  const failure = 'POST repos/example/widgets/pulls/7/reviews: HTTP 422: Unprocessable Entity'

  approvalReviewError(entry, failure)

  assert.notEqual(entry.approval, before)
  assert.deepEqual(entry.approval, { ...before, reviewError: failure })

  approvalReviewError(entry, null)

  assert.deepEqual(entry.approval, before)
})

test('toMergeStatus: a PR out of a needs-you status follows the stored rule', () => {
  const entry = entryWith({
    state: 'blocked',
    blocked: { kind: 'gate', question: 'draft', evidence: '' },
    pr: 7,
    claimedSha: SHA,
    verified: verification(),
  })

  assert.equal(entry.status.code, 'gate-blocked')

  toMergeStatus(entry, AT)

  assert.deepEqual([entry.stage, entry.status], ['merge', { kind: 'waiting', code: 'gate-pending', since: EARLIER }])
})

// stateOf reads only the stage, the status, the fix and the mark of a parked report.
function derived(stage, status, { fix = null, reportUnchecked = false } = {}) {
  return stateOf({ stage, status: status && { since: AT, ...status }, fix, reportUnchecked })
}

test('stateOf: a merged PR is merged', () => {
  assert.equal(derived('merged', null), 'merged')
})

test('stateOf: a brief run is briefing, the writer and the reviewer alike', () => {
  for (const code of ['brief-write', 'brief-review']) {
    assert.equal(derived('brief', { kind: 'running', code, run: 'P1-01-brief' }), 'briefing', code)
  }
})

test('stateOf: an implement, a fix and a verify run have their run states', () => {
  assert.equal(derived('implement', { kind: 'running', code: 'implement', run: 'P1-01-implement' }), 'implementing')
  assert.equal(derived('implement', { kind: 'running', code: 'fix', reason: 'ci-red', run: 'P1-02-fix' }, { fix: noReport() }), 'fixing')
  assert.equal(derived('verify', { kind: 'running', code: 'verify', sha: SHA, run: 'P1-03-verify' }), 'verifying')
})

test('stateOf: the commands keep the claim', () => {
  assert.equal(derived('pre-verify', { kind: 'running', code: 'commands', sha: SHA }), 'ready_claimed')
})

test('stateOf: the merge keeps the verification', () => {
  assert.equal(derived('merge', { kind: 'running', code: 'merge', sha: SHA }), 'verified')
})

test('stateOf: a delegate at work keeps the PR blocked', () => {
  assert.equal(derived('implement', { kind: 'running', code: 'delegate', question: 'needs-decision', run: 'P1-01-delegate' }), 'blocked')
})

test('stateOf: exhausted attempts, a dispute and repeated errors are escalated', () => {
  assert.equal(derived('implement', { kind: 'needs-you', code: 'attempts-exhausted', role: 'fix', limit: 3 }), 'escalated')
  assert.equal(derived('verify', { kind: 'needs-you', code: 'dispute', findings: ['F1'], text: 'still open' }), 'escalated')
  assert.equal(derived('pre-verify', { kind: 'needs-you', code: 'errors', error: 'boom', count: 5 }), 'escalated')
})

test('stateOf: what the maintainer does on a verified PR keeps it verified', () => {
  const statuses = [
    { code: 'approve' },
    { code: 'review', stale: false },
    { code: 'changes-requested' },
    { code: 'merge-by-hand', mergeState: 'CLEAN' },
    { code: 'github-blocked' },
    { code: 'merge-refused', error: 'refused' },
  ]

  for (const status of statuses) {
    assert.equal(derived('merge', { kind: 'needs-you', ...status }), 'verified', status.code)
  }
})

test('stateOf: every other needs-you code is blocked', () => {
  const asked = question('needs-decision', 'Which?', '', null)
  const cases = [
    ['brief', { code: 'brief-questions', question: asked }],
    ['implement', { code: 'decision', question: asked }],
    ['implement', { code: 'obstacle', question: asked }],
    ['implement', { code: 'closed' }],
    ['pre-verify', { code: 'code-scanning-alerts', alerts: ['alert'] }],
    ['merge', { code: 'gate-blocked', gate: 'draft', reasons: ['PR is a draft'] }],
  ]

  for (const [stage, status] of cases) {
    assert.equal(derived(stage, { kind: 'needs-you', ...status }), 'blocked', status.code)
  }
})

test('stateOf: a PR waiting on its brief is pending', () => {
  assert.equal(derived('brief', { kind: 'waiting', code: 'dependencies', on: ['P0'] }), 'pending')
})

test('stateOf: on implement a cut-off run is interrupted, an owed fix is needs_fix, and no fix is pending', () => {
  const waiting = { kind: 'waiting', code: 'slot' }

  assert.equal(derived('implement', waiting, { fix: noReport() }), 'interrupted')
  assert.equal(derived('implement', waiting, { fix: { reason: 'ci-red', note: '', since: AT } }), 'needs_fix')
  assert.equal(derived('implement', waiting), 'pending')
})

test('stateOf: on pre-verify a parked READY report is interrupted, under a hold too, and a claim is ready_claimed', () => {
  assert.equal(derived('pre-verify', { kind: 'waiting', code: 'github' }, { reportUnchecked: true }), 'interrupted')
  assert.equal(derived('pre-verify', { kind: 'waiting', code: 'held', scope: 'pr' }, { reportUnchecked: true }), 'interrupted')
  assert.equal(derived('pre-verify', { kind: 'waiting', code: 'ci', sha: SHA, missing: [], pending: [] }), 'ready_claimed')
})

test('stateOf: a verify run waiting to run again is interrupted', () => {
  assert.equal(derived('verify', { kind: 'waiting', code: 'slot' }), 'interrupted')
})

test('stateOf: a PR waiting on merge is verified', () => {
  assert.equal(derived('merge', { kind: 'waiting', code: 'gate-pending' }), 'verified')
})

test('fixReasonCode: today texts map to their codes, the gate by its verdict, and any other text to the verifier findings', () => {
  assert.equal(fixReasonCode('CI did not settle'), 'ci-stalled')
  assert.equal(fixReasonCode('pre-verify check'), 'commands')
  assert.equal(fixReasonCode('request from the delegate'), 'delegate-answer')
  assert.equal(fixReasonCode('merge gate', 'policy-violations'), 'policy')
  assert.equal(fixReasonCode('merge gate', 'ci-red'), 'ci-red')
  assert.equal(fixReasonCode('previous run ended without a report'), 'verifier-findings')
  assert.equal(fixReasonCode('constructor'), 'verifier-findings')
  assert.equal(fixReasonCode(undefined), 'verifier-findings')
})

test('holdPr: the hold goes into hold, and a waiting status shows it from the time of the hold', () => {
  const entry = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: SHA })
  const hold = { at: AT, by: 'maintainer', reason: null }
  const before = structuredClone(entry)

  holdPr(entry, hold)

  assert.deepEqual(entry, { ...before, hold, status: { kind: 'waiting', code: 'held', scope: 'pr', since: AT } })
})

test('holdPr: a running or needs-you status stays as it is', () => {
  const hold = { at: AT, by: 'maintainer', reason: null }

  for (const fields of [{ state: 'implementing' }, { state: 'blocked' }, { state: 'escalated', escalation: DISPUTE }]) {
    const entry = entryWith(fields)
    const before = structuredClone(entry)

    holdPr(entry, hold)

    assert.deepEqual(entry, { ...before, hold }, fields.state)
  }
})

test('releasePr: the hold goes, and the status waits for the next step', () => {
  const hold = { at: AT, by: 'maintainer', reason: null }
  const entry = entryWith({ state: 'needs_fix', pr: 7, held: hold })
  const before = structuredClone(entry)

  releasePr(entry)

  assert.deepEqual(entry, { ...before, hold: null })
  assert.equal(entry.status.code, 'held')
})

test('unheld: a held status no hold covers goes back to slot, a parked report to github, and a verified PR to the stored rule', () => {
  const held = { at: EARLIER, by: 'maintainer', reason: null }
  const cases = [
    [
      { state: 'needs_fix', pr: 7 },
      { kind: 'waiting', code: 'slot', since: AT },
    ],
    [
      { state: 'interrupted', interruptedRole: 'report', ready: { status: 'READY' } },
      { kind: 'waiting', code: 'github', since: AT },
    ],
    [
      { state: 'verified', pr: 7, claimedSha: SHA, verified: verification() },
      { kind: 'waiting', code: 'gate-pending', since: EARLIER },
    ],
  ]

  for (const [fields, status] of cases) {
    const entry = entryWith({ ...fields, held })

    assert.equal(entry.status.code, 'held', fields.state)
    releasePr(entry)
    unheld(entry, AT)

    assert.deepEqual(entry.status, status, fields.state)
    assert.equal(stateOf(entry), fields.state)
  }
})

test('unheld: leaves a status that is not held alone', () => {
  const entry = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: SHA })
  const before = structuredClone(entry)

  unheld(entry, AT)

  assert.deepEqual(entry, before)
})

test('setStatus: a write that keeps the stage, the kind and the code keeps the time and updates the data', () => {
  const entry = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: SHA })

  setStatus(entry, 'pre-verify', { kind: 'waiting', code: 'ci', sha: SHA, missing: ['test'], pending: [] }, AT)

  assert.deepEqual(entry.status, { kind: 'waiting', code: 'ci', sha: SHA, missing: ['test'], pending: [], since: OPENED })

  setStatus(entry, 'pre-verify', { kind: 'waiting', code: 'slot' }, AT)

  assert.deepEqual(entry.status, slot())
  assert.equal(stateOf(entry), 'ready_claimed')
})

test('delegateStarted: the delegate runs on the stage of the question, which it keeps, and the fix owed stays', () => {
  const fix = { reason: 'verifier-findings', text: 'verifier findings', note: 'F1', since: EARLIER, firstRun: false }
  const implement = entryWith({ state: 'blocked', pr: 7, blocked: DECISION })
  const brief = entryWith({ state: 'blocked', blocked: { kind: 'brief-questions', question: 'Which API?', evidence: '', run: null } })
  const asked = question('needs-decision', 'Keep the old flag?', 'cli.mjs:12', 'P1-01-implement')

  implement.fix = fix
  delegateStarted(implement, { run: 'P1-01-delegate', at: AT })
  delegateStarted(brief, { run: 'P1-02-delegate', at: AT })

  assert.deepEqual(
    [implement.stage, implement.status, implement.fix],
    ['implement', { kind: 'running', code: 'delegate', question: 'needs-decision', asked, run: 'P1-01-delegate', since: AT }, fix],
  )

  assert.deepEqual(
    [brief.stage, brief.status],
    [
      'brief',
      {
        kind: 'running',
        code: 'delegate',
        question: 'brief-questions',
        asked: question('brief-questions', 'Which API?', '', null),
        run: 'P1-02-delegate',
        since: AT,
      },
    ],
  )
})

test('delegateStarted: a block of an unknown kind runs as unknown', () => {
  const entry = entryWith({ state: 'blocked', pr: 7, blocked: { ...DECISION, kind: 'gate' } })

  delegateStarted(entry, { run: 'P1-01-delegate', at: AT })

  assert.deepEqual([entry.stage, entry.status.question], ['implement', 'unknown'])
})

test('delegateReturned: the question waits for you again with what the delegate did, the fix owed kept', () => {
  const fix = { reason: 'ci-red', text: 'CI is red', note: 'test fails', since: EARLIER, firstRun: false }
  const cases = [
    { blocked: DECISION, outcome: 'escalated', reason: 'The plan is silent.', code: 'decision' },
    { blocked: { ...DECISION, kind: 'stuck' }, outcome: 'failed', reason: 'killed by SIGKILL', code: 'obstacle' },
    { blocked: { ...DECISION, kind: 'brief-questions' }, outcome: null, reason: '', code: 'brief-questions' },
  ]

  for (const { blocked, outcome, reason, code } of cases) {
    const entry = entryWith({ state: 'blocked', pr: 7, blocked })
    const stage = code === 'brief-questions' ? 'brief' : 'implement'

    if (stage === 'implement') {
      entry.fix = fix
    }

    delegateStarted(entry, { run: 'P1-01-delegate', at: EARLIER })
    delegateReturned(entry, { outcome, reason, at: AT })

    const asked = question(blocked.kind, blocked.question, blocked.evidence, blocked.run)

    assert.deepEqual(
      [entry.stage, entry.status],
      [stage, { kind: 'needs-you', code, question: { ...asked, delegate: outcome ? { outcome, reason } : null }, since: AT }],
      code,
    )

    assert.equal(entry.fix, stage === 'implement' ? fix : undefined, code)
  }
})

test('delegateReturned: an entry with no question kept takes the kind its status names, with an empty question', () => {
  const entry = entryWith({ state: 'blocked', pr: 7, blocked: { ...DECISION, kind: 'environment' } })

  delegateStarted(entry, { run: 'P1-01-delegate', at: EARLIER })
  entry.status.asked = null
  delegateReturned(entry, { outcome: 'escalated', reason: '', at: AT })

  assert.deepEqual(entry.status, {
    kind: 'needs-you',
    code: 'obstacle',
    question: { kind: 'environment', text: '', evidence: '', run: null, delegate: { outcome: 'escalated', reason: '' } },
    since: AT,
  })

  const bare = entryWith({ state: 'pending' })

  delegateReturned(bare, { outcome: null, reason: '', at: AT })

  assert.deepEqual([bare.stage, bare.status.code, bare.status.question.kind], ['brief', 'brief-questions', 'unknown'])
})

test('commandsPassed: the pass is written to the entry and the PR waits on verify for a slot, as a cut-off verifier does', () => {
  const entry = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: SHA })

  setStatus(entry, 'pre-verify', { kind: 'running', code: 'commands', sha: SHA }, EARLIER)
  commandsPassed(entry, { sha: SHA, key: '{"ready":[[],[]]}', at: AT })

  assert.deepEqual(entry.claim.commands, { sha: SHA, at: AT, key: '{"ready":[[],[]]}' })
  assert.deepEqual([entry.stage, entry.status, entry.reportUnchecked], ['verify', slot(), false])
})

// The stored ledger keeps the order in which each key is first written, so the entries are compared as JSON.
function sameStored(actual, expected, message) {
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), message)
}

function claimedEntry() {
  const entry = entryWith({ state: 'ready_claimed', pr: 7, claimedSha: SHA })

  entry.claim.at = AT

  return entry
}

function mergeEntry() {
  return entryWith({ state: 'verified', pr: 7, claimedSha: SHA, verified: verification() })
}

function gateCheckByHand(entry, key) {
  const expected = structuredClone(entry)
  const claimedAt = expected.claim?.at ?? null
  const sha = expected.claim?.sha ?? null
  const current = expected.notified.gateChecks
  const marker = current?.claimedAt === claimedAt && current?.sha === sha ? current : { claimedAt, sha, seen: [] }

  expected.notified.gateChecks = marker

  if (!marker.seen.includes(key)) {
    marker.seen.push(key)
  }

  return expected
}

test('gateCheckLogged: another claim time or head starts a new marker, keys in the order claimedAt, sha, seen', () => {
  const others = [
    { claimedAt: EARLIER, sha: SHA, seen: ['preVerify:required:ci:pass'] },
    { claimedAt: AT, sha: OLD_SHA, seen: ['preVerify:required:ci:pass'] },
    null,
  ]

  for (const other of others) {
    const entry = claimedEntry()

    entry.notified.gateChecks = other

    const expected = gateCheckByHand(entry, 'preVerify:required:ci:pass')

    assert.equal(gateCheckLogged(entry, 'preVerify:required:ci:pass'), true)
    sameStored(entry, expected)
    assert.equal(
      JSON.stringify(entry.notified.gateChecks),
      JSON.stringify({ claimedAt: AT, sha: SHA, seen: ['preVerify:required:ci:pass'] }),
    )
  }
})

test('gateCheckLogged: the same claim and head keep the marker and add a new key', () => {
  const entry = claimedEntry()
  const marker = { claimedAt: AT, sha: SHA, seen: ['preVerify:required:ci:pass'] }

  entry.notified.gateChecks = marker

  const expected = gateCheckByHand(entry, 'preVerify:required:policy:pass')

  assert.equal(gateCheckLogged(entry, 'preVerify:required:policy:pass'), true)
  sameStored(entry, expected)
  assert.equal(entry.notified.gateChecks, marker)
  assert.deepEqual(marker.seen, ['preVerify:required:ci:pass', 'preVerify:required:policy:pass'])
})

test('gateCheckLogged: a key already seen returns false and adds nothing', () => {
  const entry = claimedEntry()

  entry.notified.gateChecks = { claimedAt: AT, sha: SHA, seen: ['preVerify:required:ci:pass'] }

  const expected = gateCheckByHand(entry, 'preVerify:required:ci:pass')

  assert.equal(gateCheckLogged(entry, 'preVerify:required:ci:pass'), false)
  sameStored(entry, expected)
  assert.deepEqual(entry.notified.gateChecks.seen, ['preVerify:required:ci:pass'])
})

test('noticed: writes one member and leaves the others', () => {
  const entry = mergeEntry()

  entry.notified = { approval: 'patch-1', ready: `${SHA}:CLEAN` }

  const expected = structuredClone(entry)

  expected.notified.ready = null
  noticed(entry, 'ready', null)
  sameStored(entry, expected)

  expected.notified.wouldMerge = SHA
  noticed(entry, 'wouldMerge', SHA)
  sameStored(entry, expected)
  assert.deepEqual(entry.notified, { approval: 'patch-1', ready: null, wouldMerge: SHA })
})

test('authorRead: the author GitHub shows, or null', () => {
  const entry = claimedEntry()
  const expected = structuredClone(entry)

  expected.author = 'octocat'
  authorRead(entry, 'octocat')
  sameStored(entry, expected)

  expected.author = null
  authorRead(entry, null)
  sameStored(entry, expected)
})

test('labelsRead: the stage labels GitHub shows', () => {
  const entry = mergeEntry()
  const expected = structuredClone(entry)

  expected.labels.set = ['rollout:merge']
  labelsRead(entry, ['rollout:merge'])
  sameStored(entry, expected)
})

test('ciSettled: the time CI went pending goes, and an entry with no claim stays as it is', () => {
  const entry = claimedEntry()

  entry.claim.ciPendingSince = EARLIER

  const expected = structuredClone(entry)

  expected.claim.ciPendingSince = null
  ciSettled(entry)
  sameStored(entry, expected)

  const unclaimed = entryWith({ state: 'implementing' })
  const before = structuredClone(unclaimed)

  ciSettled(unclaimed)
  assert.deepEqual(unclaimed, before)
})

test('ciPendingSeen: keeps an earlier time, and sets one when there is none', () => {
  for (const since of [EARLIER, null]) {
    const entry = claimedEntry()

    entry.claim.ciPendingSince = since

    const expected = structuredClone(entry)

    expected.claim.ciPendingSince = since ?? AT
    ciPendingSeen(entry, AT)
    sameStored(entry, expected, String(since))
    assert.equal(entry.claim.ciPendingSince, since ?? AT)
  }

  const unclaimed = entryWith({ state: 'implementing' })

  ciPendingSeen(unclaimed, AT)
  assert.equal(unclaimed.claim, null)
})

function claimCheckByHand(entry, { patchId, at, outOfScope, workflowFiles }) {
  const expected = structuredClone(entry)

  if (expected.patch?.id !== patchId || !expected.patch) {
    expected.patch = { id: patchId, since: at }
  }

  expected.claim.outOfScope = outOfScope
  expected.claim.workflowFiles = workflowFiles

  return expected
}

test('claimChecked: a same patch keeps its time, a new patch sets both, and the rest is always written', () => {
  const read = { at: AT, outOfScope: ['docs/notes.md'], workflowFiles: ['.github/workflows/ci.yml'] }
  const cases = [
    { name: 'same patch', patchId: 'patch-1', sinceId: 'patch-1', kept: true },
    { name: 'new patch', patchId: 'patch-2', sinceId: 'patch-1', kept: false },
    { name: 'no id read', patchId: null, sinceId: 'patch-1', kept: false },
  ]

  for (const { name, patchId, sinceId, kept } of cases) {
    const entry = claimedEntry()

    entry.patch = { id: sinceId, since: EARLIER }

    const expected = claimCheckByHand(entry, { patchId, ...read })

    claimChecked(entry, { patchId, ...read })

    sameStored(entry, expected, name)
    assert.deepEqual(entry.patch, kept ? { id: sinceId, since: EARLIER } : { id: patchId, since: AT }, name)
    assert.deepEqual([entry.claim.outOfScope, entry.claim.workflowFiles], [read.outOfScope, read.workflowFiles], name)
  }
})

test('claimChecked: no patch with a null patch id sets both, and an entry with no claim keeps none', () => {
  const entry = claimedEntry()
  const read = { patchId: null, at: AT, outOfScope: [], workflowFiles: [] }
  const expected = claimCheckByHand(entry, read)

  claimChecked(entry, read)

  sameStored(entry, expected)
  assert.deepEqual(entry.patch, { id: null, since: AT })

  const unclaimed = entryWith({ state: 'implementing' })

  claimChecked(unclaimed, { ...read, outOfScope: ['docs/a.md'] })
  assert.deepEqual([unclaimed.claim, unclaimed.patch], [null, { id: null, since: AT }])
})

test('criteriaFixed: the criteria the verifier gets', () => {
  const entry = claimedEntry()
  const criteria = [{ id: 'no-new-deps', level: 'required' }]
  const expected = structuredClone(entry)

  expected.claim.criteria = criteria
  criteriaFixed(entry, criteria)
  sameStored(entry, expected)
  assert.equal(entry.claim.criteria, criteria)
})

test('githubApprovalWithdrawn: the GitHub approval goes', () => {
  const entry = mergeEntry()

  entry.approval = { sha: SHA, at: EARLIER, patchId: 'patch-1', channel: 'github', by: 'octocat', review: null, reviewError: null }

  const expected = structuredClone(entry)

  expected.approval = null
  githubApprovalWithdrawn(entry)
  sameStored(entry, expected)
})

test('githubApprovalSeen: the approval with all its members, and no review the driver keeps an id of', () => {
  const entry = mergeEntry()
  const expected = structuredClone(entry)

  expected.approval = { sha: SHA, at: AT, patchId: 'patch-1', channel: 'github', by: 'octocat', review: null, reviewError: null }
  githubApprovalSeen(entry, { by: 'octocat', at: AT, sha: SHA, patchId: 'patch-1' })

  sameStored(entry, expected)
})

test('gateVerdict: stores the verdict it gets with null for each member it lacks, then writes its status', () => {
  const entry = mergeEntry()
  const facts = {
    pr: { headRefOid: SHA },
    depsPending: [],
    checks: { missing: [], pending: ['test'] },
    mainChecks: { sha: OLD_SHA, failing: [] },
  }

  const verdict = { action: 'wait', code: 'ci-pending', reasons: ['test is running'], mergeState: 'BLOCKED', sha: SHA, at: AT }
  const expected = structuredClone(entry)

  expected.gate = { ...verdict, after: null }
  setStatus(expected, 'merge', { kind: 'waiting', code: 'ci', sha: SHA, missing: [], pending: ['test'] }, AT)
  gateVerdict(entry, verdict, facts, AT)

  sameStored(entry, expected)

  const merging = mergeEntry()
  const merge = { action: 'merge', code: 'approved', reasons: [] }
  const kept = structuredClone(merging)

  kept.gate = { action: 'merge', code: 'approved', reasons: [], mergeState: null, sha: null, at: null, after: null }
  gateVerdict(merging, merge, facts, AT)

  sameStored(merging, kept)
  assert.deepEqual(merging.verification, verificationFour())
})

test('mergeStarted: the gate action turns to merge in place and keeps every other member, and the merge runs', () => {
  const entry = mergeEntry()
  const gate = { action: 'ready', code: 'ready', reasons: ['ready'], mergeState: 'CLEAN', sha: SHA, at: EARLIER, after: 3 }

  entry.gate = gate

  const expected = structuredClone(entry)

  expected.gate.action = 'merge'
  setStatus(expected, 'merge', { kind: 'running', code: 'merge', sha: SHA }, AT)
  mergeStarted(entry, { sha: SHA, at: AT })

  sameStored(entry, expected)
  assert.equal(entry.gate, gate)
  assert.deepEqual(gate, { action: 'merge', code: 'ready', reasons: ['ready'], mergeState: 'CLEAN', sha: SHA, at: EARLIER, after: 3 })

  const bare = mergeEntry()
  const status = structuredClone(bare)

  setStatus(status, 'merge', { kind: 'running', code: 'merge', sha: SHA }, AT)
  mergeStarted(bare, { sha: SHA, at: AT })

  sameStored(bare, status)
  assert.equal(bare.gate, null)
})

test('githubRefusedMerge: the refused verdict with its own time, and the PR waits for you', () => {
  const entry = mergeEntry()

  entry.gate = { action: 'merge', code: 'approved', reasons: [], mergeState: 'CLEAN', sha: SHA, at: EARLIER, after: null }

  const gate = {
    action: 'wait',
    code: 'merge-refused',
    reasons: ['GitHub refused the merge (ruleset)'],
    mergeState: 'CLEAN',
    sha: SHA,
    at: AT,
  }

  const expected = structuredClone(entry)

  expected.gate = { ...gate, after: null }
  setStatus(expected, 'merge', { kind: 'needs-you', code: 'merge-refused', error: 'Error: refused' }, LATER)
  githubRefusedMerge(entry, { gate, error: 'Error: refused', at: LATER })

  sameStored(entry, expected)
  assert.deepEqual(entry.status, { kind: 'needs-you', code: 'merge-refused', error: 'Error: refused', since: LATER })
})

test('mergeCommitRead: the merge commit goes on the merge record in place, and an entry with none gets a record of only the commit', () => {
  const entry = mergeEntry()
  const record = { by: 'github', at: AT, sha: null, from: 'merge', verified: true }

  toMerged(entry, { merged: record })

  const expected = structuredClone(entry)

  expected.merged.sha = SHA
  mergeCommitRead(entry, SHA)

  sameStored(entry, expected)
  assert.equal(entry.merged, record)
  assert.equal(record.sha, SHA)

  const bare = mergeEntry()

  toMerged(bare)

  const shaOnly = structuredClone(bare)

  shaOnly.merged = { by: null, at: null, sha: SHA, from: null, verified: null }
  mergeCommitRead(bare, SHA)

  sameStored(bare, shaOnly)

  const open = mergeEntry()
  const unchanged = structuredClone(open)

  mergeCommitRead(open, SHA)
  assert.deepEqual(open, unchanged)
})

test('noteTaken: the queued note goes', () => {
  const entry = entryWith({ state: 'blocked', pr: 7, blocked: { kind: 'closed', question: 'closed', evidence: '', run: null } })

  entry.notes.queued = 'Use the new flag.'

  const expected = structuredClone(entry)

  expected.notes.queued = null
  noteTaken(entry)
  sameStored(entry, expected)
})

test('headMovedSamePatch: the verification and the claim move, and the approval only when its patch id matches', () => {
  for (const patchId of ['patch-1', 'patch-0']) {
    const entry = entryWith({ state: 'verified', pr: 7, claimedSha: OLD_SHA, verified: verification(OLD_SHA) })
    const verified = entry.verification

    entry.approval = { sha: OLD_SHA, at: EARLIER, patchId, channel: 'inbox', by: null, review: null, reviewError: null }

    const approved = entry.approval
    const expected = structuredClone(entry)

    expected.verification.sha = SHA
    expected.claim.sha = SHA

    if (expected.approval.patchId === 'patch-1') {
      expected.approval.sha = SHA
    }

    headMovedSamePatch(entry, { sha: SHA, patchId: 'patch-1' })

    sameStored(entry, expected, patchId)
    assert.equal(entry.verification, verified, patchId)
    assert.equal(entry.approval, approved, patchId)
    assert.equal(entry.approval.sha, patchId === 'patch-1' ? SHA : OLD_SHA, patchId)
  }

  const unverified = claimedEntry()
  const unchanged = structuredClone(unverified)

  headMovedSamePatch(unverified, { sha: OLD_SHA, patchId: 'patch-1' })
  sameStored(unverified, unchanged)
})

test('headMovedSamePatch: a verified entry with no claim gets one of the new head', () => {
  const entry = entryWith({ state: 'verified', pr: 7, verified: verification(OLD_SHA) })

  headMovedSamePatch(entry, { sha: SHA, patchId: 'patch-1' })

  assert.deepEqual([entry.verification.sha, entry.claim], [SHA, claimOf(SHA)])
})

test('feedbackWaits: whether comments wait for the maintainer to be quiet', () => {
  const entry = mergeEntry()
  const expected = structuredClone(entry)

  expected.feedback.waiting = true
  feedbackWaits(entry, true)
  sameStored(entry, expected)

  expected.feedback.waiting = false
  feedbackWaits(entry, false)
  sameStored(entry, expected)
})

function feedbackByHand(entry, seen, fresh) {
  const expected = structuredClone(entry)

  expected.feedback.seen = [...seen, ...fresh.map((item) => item.id)]
  expected.feedback.inFix = [
    ...expected.feedback.inFix,
    ...fresh.map((item) => ({ id: item.id, commentId: item.commentId ?? null, body: item.body.slice(0, 200) })),
  ]

  expected.feedback.waiting = false

  return expected
}

test('feedbackTaken: the comments are seen and go into the fix, after the earlier ones, a body cut at 200 characters', () => {
  const entry = mergeEntry()
  const fresh = [
    { id: 'c2', commentId: 22, at: AT, body: 'x'.repeat(250), path: 'lib/a.ts', line: 3, hunk: '+a' },
    { id: 'c3', at: AT, body: 'Rename it.' },
  ]

  entry.feedback.seen = ['c1']
  entry.feedback.inFix = [{ id: 'c1', commentId: 11, body: 'Add a test.' }]
  entry.feedback.waiting = true

  const expected = feedbackByHand(entry, ['c1'], fresh)

  feedbackTaken(entry, { seen: ['c1'], comments: fresh })

  sameStored(entry, expected)
  assert.deepEqual(entry.feedback.seen, ['c1', 'c2', 'c3'])
  assert.deepEqual(entry.feedback.inFix, [
    { id: 'c1', commentId: 11, body: 'Add a test.' },
    { id: 'c2', commentId: 22, body: 'x'.repeat(200) },
    { id: 'c3', commentId: null, body: 'Rename it.' },
  ])

  assert.equal(entry.feedback.waiting, false)
})

test('feedbackTaken: on an entry with no feedback yet, the group keeps its members in their order', () => {
  const entry = mergeEntry()
  const fresh = [{ id: 'c1', commentId: 11, at: AT, body: 'Add a test.' }]
  const expected = feedbackByHand(entry, [], fresh)

  feedbackTaken(entry, { seen: [], comments: fresh })

  sameStored(entry, expected)
  assert.deepEqual(Object.keys(entry.feedback), ['seen', 'inFix', 'handled', 'waiting'])
})

test('recordVerdict keeps the last 10 verdicts and writes no lone verdict', () => {
  const entry = freshPr()

  for (let i = 1; i <= 12; i += 1) {
    recordVerdict(entry, { verdict: 'PASS', run: `A1-${i}-verify` })
  }

  assert.equal(entry.verdicts.length, 10)
  assert.equal(entry.verdicts[0].run, 'A1-3-verify')
  assert.deepEqual(entry.verdicts.at(-1), { verdict: 'PASS', run: 'A1-12-verify' })
  assert.equal(Object.hasOwn(entry, 'verdict'), false)
})

const FAILED_AT = '2026-09-01T10:00:00.000Z'

test('recordFindings numbers the findings from F1 in order and replaces the earlier ones', () => {
  const entry = freshPr()

  recordFindings(entry, ['cli.mjs:40 swallows the error.', 'No test covers an empty list.'], FAILED_AT)
  recordAnswers(entry, [{ id: 'F1', action: 'It is logged at cli.mjs:42.', outcome: 'fixed' }])
  recordFindings(
    entry,
    ['README.md:3 still names the old flag.', 'The retry flag is not documented.', 'a.mjs:9 is unused.'],
    '2026-09-01T11:00:00.000Z',
  )

  assert.deepEqual(entry.findings, {
    at: '2026-09-01T11:00:00.000Z',
    items: [
      { id: 'F1', text: 'README.md:3 still names the old flag.', answer: null },
      { id: 'F2', text: 'The retry flag is not documented.', answer: null },
      { id: 'F3', text: 'a.mjs:9 is unused.', answer: null },
    ],
  })

  recordFindings(entry, [], FAILED_AT)

  assert.deepEqual(entry.findings, { at: FAILED_AT, items: [] })
})

test('recordFindings: an item gets fromReview only for a string lined up with it', () => {
  const entry = freshPr()
  const key = 'review.correctness\nsrc/orders/total.ts\nthe total ignores a refunded line'

  recordFindings(entry, ['own', 'criterion', 'confirmed', 'past the keys'], FAILED_AT, [null, undefined, key])

  assert.deepEqual(entry.findings.items, [
    { id: 'F1', text: 'own', answer: null },
    { id: 'F2', text: 'criterion', answer: null },
    { id: 'F3', text: 'confirmed', answer: null, fromReview: key },
    { id: 'F4', text: 'past the keys', answer: null },
  ])

  recordAnswers(entry, [{ id: 'F3', action: 'Skipped a refunded line.', outcome: 'fixed' }])

  assert.deepEqual(entry.findings.items[2], {
    id: 'F3',
    text: 'confirmed',
    answer: { outcome: 'fixed', action: 'Skipped a refunded line.' },
    fromReview: key,
  })

  recordFindings(entry, ['own'], FAILED_AT, [])

  assert.deepEqual(entry.findings.items, [{ id: 'F1', text: 'own', answer: null }])
})

test('recordAnswers: a later answer wins, an answer without a known outcome counts as fixed, unknown ids are ignored', () => {
  const entry = freshPr()

  recordFindings(entry, ['first', 'second', 'third'], FAILED_AT)
  recordAnswers(entry, [
    { id: 'F1', action: 'Not a defect, the brief allows it.', outcome: 'disputed' },
    { id: 'F2', action: 'Added the test.' },
    { id: 'F9', action: 'No such finding.', outcome: 'fixed' },
    { id: 'inline-7', action: 'Renamed it.' },
    { id: 'F3', action: 'Kept it.', outcome: 'disputed' },
    { id: 'F3', action: 'Removed it after all.', outcome: 'maybe' },
  ])

  recordAnswers(entry, [{ id: 'F1', action: 'Fixed in a.mjs:3 after all.', outcome: 'fixed' }])
  recordAnswers(entry, [])

  assert.deepEqual(entry.findings.items, [
    { id: 'F1', text: 'first', answer: { outcome: 'fixed', action: 'Fixed in a.mjs:3 after all.' } },
    { id: 'F2', text: 'second', answer: { outcome: 'fixed', action: 'Added the test.' } },
    { id: 'F3', text: 'third', answer: { outcome: 'fixed', action: 'Removed it after all.' } },
  ])
})

test('recordAnswers does nothing without findings', () => {
  const entry = freshPr()

  recordAnswers(entry, [{ id: 'F1', action: 'Fixed.', outcome: 'fixed' }])

  assert.equal(entry.findings, null)
})

const RUN = 'P1-02-implement'

function noteRecord(text, run) {
  return { at: EARLIER, by: 'maintainer', channel: 'inbox', text, answers: null, run }
}

test('feedbackAnswered: the answered comments go last, the last 50 are kept, and the fix carries none', () => {
  const entry = mergeEntry()
  const handled = [
    { id: 'c50', body: 'Rename it.', action: 'Renamed it.', sha: SHA, at: AT },
    { id: 'c51', body: 'Add a test.', action: null, sha: SHA, at: AT },
  ]

  entry.feedback.handled = Array.from({ length: 49 }, (_, i) => ({ id: `c${i}`, body: 'Old.', action: null, sha: OLD_SHA, at: EARLIER }))
  entry.feedback.inFix = [
    { id: 'c50', commentId: 50, body: 'Rename it.' },
    { id: 'c51', commentId: null, body: 'Add a test.' },
  ]

  const expected = structuredClone(entry)

  expected.feedback.handled = [...expected.feedback.handled, ...handled].slice(-50)
  expected.feedback.inFix = []
  feedbackAnswered(entry, handled)

  sameStored(entry, expected)
  assert.deepEqual(
    entry.feedback.handled.map((item) => item.id),
    [...Array.from({ length: 48 }, (_, i) => `c${i + 1}`), 'c50', 'c51'],
  )
})

test('noteQueued: a note joins the one that waits after a blank line, and stands alone with none waiting', () => {
  for (const waiting of [null, '', 'Use the new flag.']) {
    const entry = freshPr('implement', AT)

    entry.notes.queued = waiting

    const expected = structuredClone(entry)

    expected.notes.queued = [expected.notes.queued, 'Keep the old name.'].filter(Boolean).join('\n\n')
    noteQueued(entry, 'Keep the old name.')
    sameStored(entry, expected, String(waiting))
  }

  const joined = freshPr('implement', AT)

  joined.notes.queued = 'Use the new flag.'
  noteQueued(joined, 'Keep the old name.')
  assert.equal(joined.notes.queued, 'Use the new flag.\n\nKeep the old name.')
})

test('noteRecorded: the note goes last and only the last 20 are kept', () => {
  for (const earlier of [0, 3, 20]) {
    const entry = freshPr('implement', AT)
    const record = noteRecord('Keep the old name.', null)

    entry.notes.records = Array.from({ length: earlier }, (_, i) => noteRecord(`note ${i}`, 'P1-01-implement'))

    const expected = structuredClone(entry)

    expected.notes.records = [...expected.notes.records, record].slice(-20)
    noteRecorded(entry, record)
    sameStored(entry, expected, String(earlier))
    assert.equal(entry.notes.records.length, Math.min(earlier + 1, 20), String(earlier))
    assert.equal(entry.notes.records.at(-1), record, String(earlier))
  }
})

test('notesRead: each waiting note gets the run, and a note already read stays as it is', () => {
  const entry = freshPr('implement', AT)

  entry.notes.records = [noteRecord('Read before.', 'P1-01-brief'), noteRecord('Keep the old name.', null)]

  const expected = structuredClone(entry)

  expected.notes.records[1].run = RUN
  notesRead(entry, RUN)

  sameStored(entry, expected)
  assert.deepEqual(
    entry.notes.records.map((record) => record.run),
    ['P1-01-brief', RUN],
  )
})

test('noteToBrief: the queued note goes last into the brief answers, as an answer to no question', () => {
  const entry = freshPr('brief', AT)

  entry.brief.answers = [{ question: 'Which flag?', answer: 'The new one.' }]
  entry.notes.queued = 'Keep the old name.'

  const expected = structuredClone(entry)

  expected.brief.answers = [...expected.brief.answers, { question: null, answer: 'Keep the old name.' }]
  expected.notes.queued = null
  noteToBrief(entry)

  sameStored(entry, expected)
  assert.deepEqual(entry.brief.answers.at(-1), { question: null, answer: 'Keep the old name.' })
})

test('noteToBrief: with no note queued, nothing changes', () => {
  for (const waiting of [null, '']) {
    const entry = freshPr('brief', AT)

    entry.notes.queued = waiting

    const unchanged = structuredClone(entry)

    noteToBrief(entry)
    sameStored(entry, unchanged, String(waiting))
  }
})

test('attemptTaken: one more attempt of the role, and the other roles keep theirs', () => {
  for (const role of ['brief', 'implement', 'fix', 'verify']) {
    const entry = freshPr('implement', AT)

    entry.attempts = { implement: 1, fix: 2, verify: 0, brief: 1 }

    const expected = structuredClone(entry)

    expected.attempts[role] += 1
    attemptTaken(entry, role)
    sameStored(entry, expected, role)
  }
})

test('sessionStarted: the new session, which has cost nothing yet', () => {
  const entry = freshPr('implement', AT)

  entry.session = { id: 'session-1', costUsd: 1.5 }

  const expected = structuredClone(entry)

  expected.session = { id: 'session-2', costUsd: 0 }
  sessionStarted(entry, 'session-2')
  sameStored(entry, expected)
})

test('sessionLost: no session', () => {
  const entry = freshPr('implement', AT)

  entry.session = { id: 'session-1', costUsd: 1.5 }

  const expected = structuredClone(entry)

  expected.session = null
  sessionLost(entry)
  sameStored(entry, expected)
})

test('sessionCostReported: the cost the agent reported for the whole session, and nothing with no session', () => {
  const entry = freshPr('implement', AT)

  entry.session = { id: 'session-1', costUsd: 1.5 }

  const expected = structuredClone(entry)

  expected.session.costUsd = 2.25
  sessionCostReported(entry, 2.25)
  sameStored(entry, expected)

  const none = freshPr('implement', AT)
  const unchanged = structuredClone(none)

  sessionCostReported(none, 2.25)
  sameStored(none, unchanged)
})

test('runCost: the cost of the run adds to the PR, rounded to four places', () => {
  const entry = freshPr('implement', AT)

  entry.costUsd = 0.1

  const expected = structuredClone(entry)

  expected.costUsd = Number((expected.costUsd + 0.2).toFixed(4))
  runCost(entry, 0.2)

  sameStored(entry, expected)
  assert.equal(entry.costUsd, 0.3)
})

test('implementerModelChosen: a raised model stays raised, and the flag is written every time', () => {
  const cases = [
    { before: false, raised: false, after: false },
    { before: false, raised: true, after: true },
    { before: true, raised: false, after: true },
  ]

  for (const { before, raised, after } of cases) {
    const entry = freshPr('implement', AT)

    entry.modelRaised = before

    const expected = structuredClone(entry)

    expected.modelRaised = expected.modelRaised || raised
    implementerModelChosen(entry, raised)
    sameStored(entry, expected, `${before} ${raised}`)
    assert.equal(entry.modelRaised, after, `${before} ${raised}`)
  }
})

test('briefDriftRead: the heads that merged with another patch than the brief saw', () => {
  const entry = freshPr('implement', AT)
  const drift = [{ id: 'P0', sha: OLD_SHA }]

  entry.brief.drift = [{ id: 'P9', sha: SHA }]

  const expected = structuredClone(entry)

  expected.brief.drift = drift
  briefDriftRead(entry, drift)

  sameStored(entry, expected)
  assert.equal(entry.brief.drift, drift)
})

test('reported: the last report of the implementer, READY or BLOCKED', () => {
  const entry = freshPr('implement', AT)
  const report = { status: 'READY', summary: 'Done.', pr: 7, headSha: SHA }
  const expected = structuredClone(entry)

  expected.report = report
  reported(entry, report)

  sameStored(entry, expected)
  assert.equal(entry.report, report)
})

test('runSucceeded: no failures in a row, and the back-off keeps its time', () => {
  const entry = freshPr('implement', AT)

  entry.backoff = { failures: 3, until: LATER }

  const expected = structuredClone(entry)

  expected.backoff.failures = 0
  runSucceeded(entry)
  sameStored(entry, expected)
})

test('runErred: the error of the run, or null when it named none', () => {
  for (const error of ['Error: the session ended', null]) {
    const entry = freshPr('implement', AT)

    entry.lastError = 'earlier'

    const expected = structuredClone(entry)

    expected.lastError = error
    runErred(entry, error)
    sameStored(entry, expected, String(error))
  }
})

test('jobThrew: the error the end of the job threw', () => {
  const entry = freshPr('implement', AT)

  entry.lastError = 'earlier'

  const expected = structuredClone(entry)

  expected.lastError = 'TypeError: x is undefined'
  jobThrew(entry, 'TypeError: x is undefined')
  sameStored(entry, expected)
})

test('reportCheckFailed: why GitHub could not be read to check the report', () => {
  const entry = claimedEntry()
  const expected = structuredClone(entry)

  expected.lastError = 'gh: 502 Bad Gateway'
  reportCheckFailed(entry, 'gh: 502 Bad Gateway')
  sameStored(entry, expected)
})

test('backedOff: one more failure in a row, and the wait doubles up to 30 minutes', () => {
  for (const failures of [0, 2, 4, 9]) {
    const entry = freshPr('implement', AT)

    entry.backoff.failures = failures

    const expected = structuredClone(entry)

    expected.backoff.failures += 1
    expected.backoff.until = new Date(Date.parse(AT) + Math.min(2 ** expected.backoff.failures, 30) * 60_000).toISOString()
    backedOff(entry, AT)
    sameStored(entry, expected, String(failures))
  }

  const first = freshPr('implement', AT)
  const long = freshPr('implement', AT)

  long.backoff.failures = 9
  backedOff(first, AT)
  backedOff(long, AT)

  assert.deepEqual(first.backoff, { failures: 1, until: '2001-02-03T04:07:06.000Z' })
  assert.deepEqual(long.backoff, { failures: 10, until: '2001-02-03T04:35:06.000Z' })
})

test('commandsStarted: the cleanup is owed for the head, then the commands run', () => {
  const entry = claimedEntry()
  const expected = structuredClone(entry)

  expected.commandsCleanup = SHA
  setStatus(expected, 'pre-verify', { kind: 'running', code: 'commands', sha: SHA }, LATER)
  commandsStarted(entry, { sha: SHA, at: LATER })

  sameStored(entry, expected)
  assert.deepEqual(entry.status, { kind: 'running', code: 'commands', sha: SHA, since: LATER })
})

test('commandsCleaned: no cleanup is owed', () => {
  const entry = claimedEntry()

  entry.commandsCleanup = SHA

  const expected = structuredClone(entry)

  expected.commandsCleanup = null
  commandsCleaned(entry)
  sameStored(entry, expected)
})

test('commandsRan: the results of the commands on the claim, and nothing with no claim', () => {
  const entry = claimedEntry()
  const results = [{ command: 'npm test', stage: 'ready', level: 'required', result: 'pass', summary: 'exit 0', tail: '', changes: [] }]
  const expected = structuredClone(entry)

  expected.claim.results = { sha: SHA, at: AT, results }
  commandsRan(entry, { results, at: AT, sha: SHA })

  sameStored(entry, expected)
  assert.deepEqual(Object.keys(entry.claim.results), ['sha', 'at', 'results'])

  const unclaimed = entryWith({ state: 'implementing' })

  commandsRan(unclaimed, { results, at: AT, sha: SHA })
  commandsPassed(unclaimed, { sha: SHA, key: '{}', at: AT })
  assert.equal(unclaimed.claim, null)
})

test('delegateRunStarted: one more delegate run', () => {
  const entry = freshPr('implement', AT)

  entry.delegate.runs = 1

  const expected = structuredClone(entry)

  expected.delegate.runs += 1
  delegateRunStarted(entry)
  sameStored(entry, expected)
})

test('delegateRunRefunded: a stopped delegate gives its run back, never below 0', () => {
  for (const runs of [2, 0]) {
    const entry = freshPr('implement', AT)

    entry.delegate.runs = runs

    const expected = structuredClone(entry)

    expected.delegate.runs = Math.max(0, expected.delegate.runs - 1)
    delegateRunRefunded(entry)
    sameStored(entry, expected, String(runs))
  }
})

test('delegateAsked: the question the delegate took last', () => {
  const entry = freshPr('implement', AT)
  const expected = structuredClone(entry)

  expected.delegate.lastQuestion = 'question-hash'
  delegateAsked(entry, 'question-hash')
  sameStored(entry, expected)
})

test('delegateAnswered: the answer goes last and only the last 20 are kept', () => {
  const entry = freshPr('implement', AT)
  const answer = {
    at: AT,
    kind: 'needs-decision',
    question: 'Keep the old flag?',
    decision: 'answer',
    answer: 'Yes.',
    planRefs: [],
    reasoning: '',
    run: 'P1-21-delegate',
  }

  entry.delegate.answers = Array.from({ length: 20 }, (_, i) => ({ run: `P1-${i}-delegate` }))

  const expected = structuredClone(entry)

  expected.delegate.answers = [...expected.delegate.answers, answer].slice(-20)
  delegateAnswered(entry, answer)

  sameStored(entry, expected)
  assert.equal(entry.delegate.answers.length, 20)
  assert.equal(entry.delegate.answers[0].run, 'P1-1-delegate')
  assert.equal(entry.delegate.answers.at(-1), answer)
})

test('delegateLimitNotified: the limit of the delegate is said once', () => {
  const entry = freshPr('implement', AT)
  const expected = structuredClone(entry)

  expected.delegate.limitNotified = true
  delegateLimitNotified(entry)
  sameStored(entry, expected)
})

test('tickFailed: the first error of a tick counts, and every error replaces the last one', () => {
  const cases = [
    { name: 'first error ever', errors: 0, first: true },
    { name: 'first error of this tick', errors: 2, first: true },
    { name: 'another error of the same tick', errors: 3, first: false },
  ]

  for (const { name, errors, first } of cases) {
    const entry = freshPr('implement', AT)

    entry.lastError = 'earlier'
    entry.tickErrors = errors

    const expected = structuredClone(entry)

    if (first) {
      expected.tickErrors += 1
    }

    expected.lastError = 'Error: boom'
    tickFailed(entry, { error: 'Error: boom', first })
    sameStored(entry, expected, name)
  }
})

test('tickPassed: the count of errors goes back to 0', () => {
  const entry = freshPr('implement', AT)

  entry.tickErrors = 4

  const expected = structuredClone(entry)

  expected.tickErrors = 0
  tickPassed(entry)
  sameStored(entry, expected)
})

test('labelsWritten: the labels GitHub took, and no error', () => {
  const entry = mergeEntry()
  const labels = ['rollout:merge']

  entry.labels.error = 'gh: 502 Bad Gateway'

  const expected = structuredClone(entry)

  expected.labels = { set: labels, error: null }
  labelsWritten(entry, labels)

  sameStored(entry, expected)
  assert.equal(entry.labels.set, labels)
})

test('labelsFailed: why GitHub did not take the labels, and the labels it shows stay', () => {
  const entry = mergeEntry()

  entry.labels.set = ['rollout:verify']

  const expected = structuredClone(entry)

  expected.labels.error = 'gh: 502 Bad Gateway'
  labelsFailed(entry, 'gh: 502 Bad Gateway')
  sameStored(entry, expected)
})

test('place: a move off implement drops the fix, and a move off merge drops the verification', () => {
  const owed = entryWith({ state: 'needs_fix', pr: 7, claimedSha: SHA, fixReason: 'CI is red', fixNote: 'red' })

  verifyAgain(owed, AT)

  assert.deepEqual([owed.stage, Object.hasOwn(owed, 'fix')], ['pre-verify', false])

  const verified = mergeEntry()

  toFix(verified, 'CI is red', 'red', { code: 'ci-red', at: AT })

  assert.deepEqual([verified.stage, Object.hasOwn(verified, 'verification')], ['implement', false])
})

test('place: the entry stays the same object, so a run that holds it across an await sees the move', () => {
  const ledger = { P1: entryWith({ state: 'verified', pr: 7, claimedSha: SHA, verified: verification() }) }
  const held = ledger.P1

  toFix(held, 'CI is red', 'red', { code: 'ci-red', at: AT })
  toMerged(held, { pr: 7 })

  assert.equal(ledger.P1, held)
  assert.equal(ledger.P1.stage, 'merged')
})

test('setStatus: a status write from brief to implement keeps the brief answers and the preview conflict, and owes no fix', () => {
  const entry = entryWith({
    state: 'pending',
    briefAnswers: [{ question: 'Which file?', answer: 'lib/a.mjs' }],
    previewConflict: `P0@${SHA}`,
  })

  const before = structuredClone(entry)

  setStatus(entry, 'implement', { kind: 'waiting', code: 'slot' }, AT)

  assert.deepEqual(entry, { ...before, stage: 'implement', status: slot(), fix: null })
  assert.deepEqual(entry.brief.answers, [{ question: 'Which file?', answer: 'lib/a.mjs' }])
  assert.equal(entry.brief.previewConflict, `P0@${SHA}`)

  setStatus(entry, 'brief', { kind: 'waiting', code: 'slot' }, LATER)

  assert.deepEqual(entry, { ...before, status: slot(LATER) })
})

test('waitOnStage: a retry with a written brief on a PR still on brief owes the no-report fix on implement', () => {
  const entry = entryWith({ state: 'pending', pr: 7 })

  waitOnStage(entry, 'implement', AT)

  assert.deepEqual([entry.stage, entry.fix], ['implement', noReport()])
})
