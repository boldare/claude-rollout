import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { LEDGER_VERSION } from '../lib/ledger.mjs'
import { loadManifest } from '../lib/manifest.mjs'
import { fromVersionThree, MIGRATIONS } from '../lib/migrations.ts'
import { prRows, readEvents, runsOf } from '../lib/view.mjs'
import { at } from './fixtures.mjs'
import { NOW, OLDER_NOTE, VERSION_THREE_FIELDS, versionThreeLedger, versionThreeRollout } from './version-three-ledgers.mjs'

// The step from a stored version 3 entry to version 4. Each rule has a test whose input differs from the fresh
// default, so a step without the rule fails it. Nothing runs the step yet.

const MODULE = new URL('../lib/migrations.ts', import.meta.url)
const GOLDEN = new URL('golden/', import.meta.url)
const SHA = 'a1'.repeat(20)
const OTHER_SHA = 'b2'.repeat(20)

const STATUSES = {
  brief: { kind: 'waiting', code: 'slot', since: at(5) },
  implement: { kind: 'waiting', code: 'slot', since: at(5) },
  'pre-verify': { kind: 'waiting', code: 'slot', since: at(5) },
  verify: { kind: 'waiting', code: 'slot', since: at(5) },
  merge: { kind: 'waiting', code: 'gate-pending', since: at(5) },
  merged: null,
}

const OPEN_STAGES = ['brief', 'implement', 'pre-verify', 'verify', 'merge']
const NUMBERED = ['pre-verify', 'verify', 'merge']

const BASE = [
  'stage',
  'attempts',
  'refunds',
  'backoff',
  'tickErrors',
  'hold',
  'costUsd',
  'lastError',
  'modelRaised',
  'notified',
  'notes',
  'delegate',
  'verdicts',
  'commandsCleanup',
  'brief',
  'author',
  'labels',
  'feedback',
  'review',
  'reviewMemory',
  'trace',
  'session',
  'report',
  'reportUnchecked',
  'findings',
  'patch',
  'approval',
  'gate',
  'claim',
]

const OWN = {
  brief: ['answers', 'previewConflict'],
  implement: ['fix'],
  'pre-verify': [],
  verify: [],
  merge: ['verification'],
  merged: ['verification', 'merged'],
}

const GROUPS = {
  notified: ['gateChecks', 'codeScanningUnavailable', 'codeScanningWait', 'approval', 'githubBlocked', 'ready', 'wouldMerge'],
  backoff: ['failures', 'until'],
  notes: ['queued', 'records'],
  delegate: ['runs', 'lastQuestion', 'limitNotified', 'answers'],
  brief: ['scope', 'heads'],
  labels: ['set', 'error'],
  feedback: ['seen', 'inFix', 'handled', 'waiting'],
  session: ['id', 'costUsd'],
  patch: ['id', 'since'],
  approval: ['sha', 'at', 'patchId', 'channel', 'by', 'review', 'reviewError'],
  gate: ['action', 'code', 'reasons', 'mergeState', 'sha', 'at', 'after'],
  claim: ['sha', 'at', 'ciPendingSince', 'outOfScope', 'workflowFiles', 'criteria', 'commands', 'results'],
  verification: ['sha', 'at', 'patchId', 'run'],
  merged: ['by', 'at', 'sha', 'from', 'verified'],
  fix: ['reason', 'text', 'note', 'since', 'firstRun'],
}

const NOTE_RECORD = ['at', 'by', 'channel', 'text', 'answers', 'run']
const GAINED = { delegate: ['asked'], dispute: ['run', 'note'], 'attempts-exhausted': ['run'], errors: ['run'], closed: ['from'] }

const QUESTION = { kind: 'needs-decision', text: 'Which client?', evidence: 'Both exist.', run: 'A1-01-implement', delegate: null }

// A stored version 3 entry with only its stage, a status of that stage, a PR number from pre-verify on, and `fields`.
function stored(stage, fields = {}) {
  const pr = NUMBERED.includes(stage) ? { pr: 7 } : {}

  return { stage, status: structuredClone(STATUSES[stage]), ...pr, ...fields }
}

function step(entry, { id = 'A1', runs = null } = {}) {
  return fromVersionThree(entry, { id, runs })
}

function runRecord(id, role, startedAt, endedAt = null) {
  return { id, role, step: null, startedAt, endedAt }
}

function needsYou(code, data = {}) {
  return { kind: 'needs-you', code, ...data, since: at(30) }
}

// Every object and array the value holds, itself included.
function objectsOf(value, found = new Set()) {
  if (value === null || typeof value !== 'object' || found.has(value)) {
    return found
  }

  found.add(value)

  for (const member of Object.values(value)) {
    objectsOf(member, found)
  }

  return found
}

function checkGained(status, label) {
  if (!status) {
    return
  }

  for (const member of GAINED[status.code] ?? []) {
    assert.ok(Object.hasOwn(status, member), `${label}: ${status.code} has ${member}`)
  }

  if (status.code === 'closed' && status.from) {
    checkGained(status.from, `${label}, from`)
  }
}

function checkPr(result, label) {
  if (result.stage === 'brief') {
    assert.equal(result.pr, null, label)
  } else if (result.stage === 'verify' || result.stage === 'merge') {
    assert.equal(typeof result.pr, 'number', label)
  } else if (result.stage === 'pre-verify') {
    assert.ok(typeof result.pr === 'number' || (result.pr === null && result.reportUnchecked), label)
  }
}

function checkMembers(input, result, label) {
  assert.equal(result.stage, input.stage, label)
  assert.equal(result.status?.kind ?? null, input.status?.kind ?? null, label)
  assert.equal(result.status?.code ?? null, input.status?.code ?? null, label)
  assert.deepEqual(Object.keys(result), [...BASE, 'status', 'pr', ...OWN[input.stage]], label)

  for (const [group, members] of Object.entries(GROUPS)) {
    if (result[group] !== null && result[group] !== undefined) {
      assert.deepEqual(Object.keys(result[group]), members, `${label}: ${group}`)
    }
  }

  for (const record of result.notes.records) {
    assert.deepEqual(Object.keys(record), NOTE_RECORD, `${label}: a note record`)
  }

  checkGained(result.status, label)
  checkPr(result, label)
}

function ledgers() {
  const recorded = ['migrated-from-version-1', 'migrated-from-version-2'].map((name) => [
    name,
    JSON.parse(readFileSync(new URL(`${name}.json`, GOLDEN), 'utf8')),
  ])

  return [['synthetic', versionThreeLedger()], ...recorded]
}

// The member names of interface VersionThreeFields, as lib/migrations.ts spells them.
function versionThreeFieldNames() {
  const text = readFileSync(MODULE, 'utf8')
  const start = text.indexOf('interface VersionThreeFields {')
  const body = text.slice(start, text.indexOf('\n}\n', start))

  return [...body.matchAll(/^ {2}(\w+)\??:/gm)].map((match) => match[1])
}

test('fromVersionThree: stage is the stored stage', () => {
  for (const stage of [...OPEN_STAGES, 'merged']) {
    assert.equal(step(stored(stage)).stage, stage)
  }
})

test('fromVersionThree: status keeps the stored status with its data and its time, and a merged entry has none', () => {
  const backoff = { kind: 'waiting', code: 'backoff', until: at(90), failures: 2, since: at(40) }
  const ci = { kind: 'waiting', code: 'ci', sha: SHA, missing: ['lint'], pending: ['test'], since: at(41) }

  assert.deepEqual(step(stored('implement', { status: backoff })).status, backoff)
  assert.deepEqual(step(stored('merge', { status: ci })).status, ci)
  assert.equal(step(stored('merged')).status, null)
})

test('fromVersionThree: pr takes the stored number, and null when it is missing', () => {
  assert.equal(step(stored('implement', { pr: 12 })).pr, 12)
  assert.equal(step(stored('merged', { pr: 13 })).pr, 13)
  assert.equal(step(stored('verify', { pr: 14 })).pr, 14)
  assert.equal(step(stored('implement')).pr, null)
  assert.equal(step(stored('implement', { pr: null })).pr, null)
  assert.equal(step(stored('brief')).pr, null)
})

// A first READY report parked while GitHub was down waits on pre-verify before the claim check sets the number.
test('fromVersionThree: pr stays null on pre-verify beside a parked READY report', () => {
  const parked = stored('pre-verify', { pr: null, reportUnchecked: true, ready: { status: 'READY', summary: 'done', pr: 9 } })
  const result = step(parked)

  assert.deepEqual([result.pr, result.reportUnchecked, result.report.pr], [null, true, 9])
})

test('fromVersionThree: attempts takes each role, and 0 for a role that is missing', () => {
  assert.deepEqual(step(stored('implement', { attempts: { fix: 3, verify: 1 } })).attempts, { implement: 0, fix: 3, verify: 1, brief: 0 })
  assert.deepEqual(step(stored('implement', { attempts: { implement: 2, fix: 1, verify: 4, brief: 5 } })).attempts, {
    implement: 2,
    fix: 1,
    verify: 4,
    brief: 5,
  })

  assert.deepEqual(step(stored('implement')).attempts, { implement: 0, fix: 0, verify: 0, brief: 0 })
})

test('fromVersionThree: refunds takes refunds, and 0 when it is missing', () => {
  assert.equal(step(stored('implement', { refunds: 2 })).refunds, 2)
  assert.equal(step(stored('implement')).refunds, 0)
})

test('fromVersionThree: backoff takes failStreak and retryAfter', () => {
  assert.deepEqual(step(stored('implement', { failStreak: 3, retryAfter: at(90) })).backoff, { failures: 3, until: at(90) })
  assert.deepEqual(step(stored('implement', { failStreak: null, retryAfter: null })).backoff, { failures: 0, until: null })
  assert.deepEqual(step(stored('implement')).backoff, { failures: 0, until: null })
})

test('fromVersionThree: tickErrors takes tickErrors, and 0 when it is missing', () => {
  assert.equal(step(stored('merge', { tickErrors: 4 })).tickErrors, 4)
  assert.equal(step(stored('merge')).tickErrors, 0)
})

test('fromVersionThree: hold takes hold, and null when it is missing', () => {
  const hold = { at: at(20), by: 'driver', reason: 'account limit' }

  assert.deepEqual(step(stored('verify', { hold })).hold, hold)
  assert.equal(step(stored('verify')).hold, null)
})

test('fromVersionThree: costUsd takes costUsd, and 0 when it is missing', () => {
  assert.equal(step(stored('implement', { costUsd: 2.5 })).costUsd, 2.5)
  assert.equal(step(stored('implement')).costUsd, 0)
})

test('fromVersionThree: lastError takes lastError, and null when it is missing', () => {
  assert.equal(step(stored('implement', { lastError: 'gh: HTTP 502' })).lastError, 'gh: HTTP 502')
  assert.equal(step(stored('implement')).lastError, null)
})

test('fromVersionThree: modelRaised takes modelRaised, and false when it is missing', () => {
  assert.equal(step(stored('implement', { modelRaised: true })).modelRaised, true)
  assert.equal(step(stored('implement')).modelRaised, false)
})

test('fromVersionThree: notified has exactly its 7 keys, null or false for a missing one, and drops any other', () => {
  const gateChecks = { claimedAt: at(10), sha: SHA, seen: ['ci'] }
  const notified = { gateChecks, codeScanningUnavailable: true, approval: SHA, planted: 'not a key of notified' }

  assert.deepEqual(step(stored('merge', { notified })).notified, {
    gateChecks,
    codeScanningUnavailable: true,
    codeScanningWait: null,
    approval: SHA,
    githubBlocked: null,
    ready: null,
    wouldMerge: null,
  })

  const full = {
    gateChecks,
    codeScanningUnavailable: true,
    codeScanningWait: SHA,
    approval: SHA,
    githubBlocked: SHA,
    ready: SHA,
    wouldMerge: SHA,
  }

  assert.deepEqual(step(stored('merge', { notified: full })).notified, full)
  assert.deepEqual(step(stored('merge')).notified, {
    gateChecks: null,
    codeScanningUnavailable: false,
    codeScanningWait: null,
    approval: null,
    githubBlocked: null,
    ready: null,
    wouldMerge: null,
  })
})

test('fromVersionThree: notes.queued takes pendingNote, and null when it is missing', () => {
  assert.equal(step(stored('implement', { pendingNote: 'Also keep the flag.' })).notes.queued, 'Also keep the flag.')
  assert.equal(step(stored('implement')).notes.queued, null)
})

test('fromVersionThree: notes.records takes noteHistory, each record with its time, author, the inbox channel, text, answers and run', () => {
  const noteHistory = [
    { at: at(10), by: 'maintainer', kind: 'needs-decision', question: 'Which client?', text: 'The new one.', run: 'A1-02-fix' },
    { at: at(20), by: 'delegate', kind: 'brief-questions', question: 'Which order?', text: 'The old one.', run: null },
  ]

  assert.deepEqual(step(stored('implement', { noteHistory })).notes.records, [
    {
      at: at(10),
      by: 'maintainer',
      channel: 'inbox',
      text: 'The new one.',
      answers: { kind: 'needs-decision', question: 'Which client?' },
      run: 'A1-02-fix',
    },
    {
      at: at(20),
      by: 'delegate',
      channel: 'inbox',
      text: 'The old one.',
      answers: { kind: 'brief-questions', question: 'Which order?' },
      run: null,
    },
  ])

  assert.deepEqual(step(stored('implement')).notes.records, [])
})

test('fromVersionThree: notes.records answers nothing for a kind that is null, empty or missing, and has a null question when it is missing', () => {
  const note = { at: at(10), by: 'maintainer', text: 'A note.', run: null }
  const answers = (fields) => step(stored('implement', { noteHistory: [{ ...note, ...fields }] })).notes.records[0].answers

  assert.equal(answers({ kind: null, question: null }), null)
  assert.equal(answers({ kind: '', question: 'Which client?' }), null)
  assert.equal(answers({}), null)
  assert.deepEqual(answers({ kind: 'stuck' }), { kind: 'stuck', question: null })
  assert.deepEqual(answers({ kind: 'stuck', question: null }), { kind: 'stuck', question: null })
})

test('fromVersionThree: notes.records keeps the run a record has, null included, over the run the view would guess', () => {
  const runs = { 'A1-02-fix': runRecord('A1', 'fix', at(15), at(25)) }
  const record = (run) =>
    step(stored('implement', { noteHistory: [{ at: at(10), by: 'maintainer', kind: null, question: null, text: 'x', run }] }), { runs })

  assert.equal(record('A1-09-implement').notes.records[0].run, 'A1-09-implement')
  assert.equal(record(null).notes.records[0].run, null)
})

test('fromVersionThree: notes.records gives a record with no run the first brief, implement or fix run of the PR that started at or after it', () => {
  const note = { at: at(10), by: 'maintainer', kind: 'needs-decision', question: 'Which client?', text: 'The new one.' }
  const runs = {
    'A1-01-implement': runRecord('A1', 'implement', at(1), at(9)),
    'A2-01-fix': runRecord('A2', 'fix', at(11)),
    'A1-02-verify': runRecord('A1', 'verify', at(12), at(13)),
    'A1-03-delegate': runRecord('A1', 'delegate', at(14), at(15)),
    'A1-04-fix': { id: 'A1', role: 'fix', step: null, endedAt: at(30) },
    'A1-06-fix': runRecord('A1', 'fix', at(40)),
    'A1-05-brief-write': runRecord('A1', 'brief', at(10)),
  }

  const guessed = (records) => step(stored('implement', { noteHistory: [note] }), { runs: records }).notes.records[0].run

  assert.equal(guessed(runs), 'A1-06-fix')
  assert.equal(guessed({ 'A1-05-brief-write': runRecord('A1', 'brief', at(10)), ...runs }), 'A1-05-brief-write')
  assert.equal(guessed({ 'A1-01-implement': runs['A1-01-implement'] }), null)
  assert.equal(guessed(null), null)
})

test('fromVersionThree: notes.records gives the older note of the synthetic ledger the run prRows shows as the one that answered', () => {
  const { dir, ledger } = versionThreeRollout()

  try {
    const manifest = loadManifest(dir)
    const events = readEvents(manifest)
    const runs = runsOf(ledger, events, { driverRunning: true })
    const row = prRows(manifest, ledger, events, runs, { running: true, stoppedAt: null, now: Date.parse(NOW) }).find(
      (item) => item.id === OLDER_NOTE,
    )

    const note = ledger.prs[OLDER_NOTE].noteHistory.at(-1)
    const result = step(ledger.prs[OLDER_NOTE], { id: OLDER_NOTE, runs: ledger.runs })

    assert.equal(Object.hasOwn(note, 'run'), false)
    assert.equal(typeof row.answered.run, 'string')
    assert.equal(result.notes.records.at(-1).run, row.answered.run)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fromVersionThree: delegate takes runs, lastQuestion, limitNotified and answers, without the question', () => {
  const answer = {
    at: at(10),
    kind: 'needs-decision',
    question: 'Which client?',
    decision: 'answer',
    answer: 'The new one.',
    planRefs: [],
    reasoning: 'The plan says so.',
    run: 'A1-02-delegate',
  }

  const delegate = { runs: 2, lastQuestion: 'c3'.repeat(32), limitNotified: true, answers: [answer], question: QUESTION }

  assert.deepEqual(step(stored('implement', { delegate })).delegate, {
    runs: 2,
    lastQuestion: 'c3'.repeat(32),
    limitNotified: true,
    answers: [answer],
  })

  assert.deepEqual(step(stored('implement', { delegate: { runs: 1 } })).delegate, {
    runs: 1,
    lastQuestion: null,
    limitNotified: false,
    answers: [],
  })

  assert.deepEqual(step(stored('implement')).delegate, { runs: 0, lastQuestion: null, limitNotified: false, answers: [] })
})

test('fromVersionThree: verdicts takes verdicts when it is not empty, else the lone verdict', () => {
  const fail = { verdict: 'FAIL', sha: OTHER_SHA, at: at(10) }
  const pass = { verdict: 'PASS', sha: SHA, at: at(20) }

  assert.deepEqual(step(stored('merge', { verdict: pass, verdicts: [fail, pass] })).verdicts, [fail, pass])
  assert.deepEqual(step(stored('merge', { verdict: pass, verdicts: [] })).verdicts, [pass])
  assert.deepEqual(step(stored('merge', { verdict: pass })).verdicts, [pass])
  assert.deepEqual(step(stored('merge', { verdict: null, verdicts: [] })).verdicts, [])
  assert.deepEqual(step(stored('merge')).verdicts, [])
})

test('fromVersionThree: commandsCleanup takes preVerifyCleanup, and null when it is missing', () => {
  assert.equal(step(stored('pre-verify', { preVerifyCleanup: SHA })).commandsCleanup, SHA)
  assert.equal(step(stored('pre-verify')).commandsCleanup, null)
})

test('fromVersionThree: brief takes briefScope and briefHeads', () => {
  const heads = [{ id: 'A0', sha: SHA, patchId: 'patch-a0' }]

  assert.deepEqual(step(stored('implement', { briefScope: ['src/**'], briefHeads: heads })).brief, { scope: ['src/**'], heads })
  assert.deepEqual(step(stored('implement')).brief, { scope: [], heads: [] })
})

test('fromVersionThree: author takes author, and null when it is missing', () => {
  assert.equal(step(stored('verify', { author: 'widget-agent' })).author, 'widget-agent')
  assert.equal(step(stored('verify')).author, null)
})

test('fromVersionThree: labels takes stageLabels and stageLabelError', () => {
  assert.deepEqual(step(stored('merge', { stageLabels: ['rollout:demo'], stageLabelError: 'HTTP 403' })).labels, {
    set: ['rollout:demo'],
    error: 'HTTP 403',
  })

  assert.deepEqual(step(stored('merge')).labels, { set: [], error: null })
})

test('fromVersionThree: feedback takes feedbackSeen, feedbackInFix, feedbackHandled and feedbackWaiting', () => {
  const inFix = [{ id: 'c-2', commentId: 2, body: 'Rename it.' }]
  const handled = [{ id: 'c-1', body: 'Add a test.', action: 'added', sha: SHA, at: at(10) }]
  const fields = { feedbackSeen: ['c-1', 'c-2'], feedbackInFix: inFix, feedbackHandled: handled, feedbackWaiting: true }

  assert.deepEqual(step(stored('implement', fields)).feedback, { seen: ['c-1', 'c-2'], inFix, handled, waiting: true })
  assert.deepEqual(step(stored('implement')).feedback, { seen: [], inFix: [], handled: [], waiting: false })
})

test('fromVersionThree: review, reviewMemory and trace keep their names, and null when they are missing', () => {
  const review = {
    sha: SHA,
    at: at(10),
    run: 7,
    reusedFrom: null,
    skipped: 'no review.json',
    findings: [],
    fixed: [],
    leftOut: 0,
    candidates: [],
  }

  const reviewMemory = { sent: ['key-1'], refuted: [{ key: 'key-1', blob: null, evidence: 'not a bug', run: 'A1-02-verify', at: at(11) }] }
  const trace = { comment: 901, digest: 'd'.repeat(64), at: at(12), error: null }
  const result = step(stored('verify', { review, reviewMemory, trace }))
  const empty = step(stored('verify'))

  assert.deepEqual([result.review, result.reviewMemory, result.trace], [review, reviewMemory, trace])
  assert.deepEqual([empty.review, empty.reviewMemory, empty.trace], [null, null, null])
})

test('fromVersionThree: session takes sessionId and sessionCostUsd, and is null without a session', () => {
  assert.deepEqual(step(stored('implement', { sessionId: 'session-1', sessionCostUsd: 3.25 })).session, { id: 'session-1', costUsd: 3.25 })
  assert.deepEqual(step(stored('implement', { sessionId: 'session-1' })).session, { id: 'session-1', costUsd: 0 })
  assert.equal(step(stored('implement', { sessionId: null, sessionCostUsd: 3.25 })).session, null)
  assert.equal(step(stored('implement')).session, null)
})

test('fromVersionThree: report takes ready, and null when it is missing', () => {
  const ready = { status: 'READY', summary: 'done', pr: 7, headSha: SHA }

  assert.deepEqual(step(stored('verify', { ready })).report, ready)
  assert.equal(step(stored('verify')).report, null)
})

test('fromVersionThree: reportUnchecked takes reportUnchecked, and false when it is missing', () => {
  assert.equal(step(stored('pre-verify', { reportUnchecked: true })).reportUnchecked, true)
  assert.equal(step(stored('pre-verify')).reportUnchecked, false)
})

test('fromVersionThree: findings takes findings, and null when they are missing', () => {
  const findings = {
    at: at(10),
    items: [{ id: 'F1', text: 'The total is wrong.', answer: { outcome: 'fixed', action: 'src/total.mjs:3' } }],
  }

  assert.deepEqual(step(stored('verify', { findings })).findings, findings)
  assert.equal(step(stored('verify')).findings, null)
})

test('fromVersionThree: patch takes patchSinceId and patchSince, and never claimPatchId', () => {
  assert.deepEqual(step(stored('merge', { patchSinceId: 'patch-1', patchSince: at(10), claimPatchId: 'patch-2' })).patch, {
    id: 'patch-1',
    since: at(10),
  })

  assert.deepEqual(step(stored('merge', { patchSince: at(10), claimPatchId: 'patch-2' })).patch, { id: null, since: at(10) })
  assert.equal(step(stored('merge', { patchSinceId: 'patch-1', claimPatchId: 'patch-2' })).patch, null)
  assert.equal(step(stored('merge')).patch, null)
})

test('fromVersionThree: approval takes approved with its 7 members, each null when it is missing', () => {
  const approved = { sha: SHA, at: at(10), patchId: 'patch-1', channel: 'inbox', by: 'widget-lead', review: 4242, reviewError: null }
  const refused = { ...approved, review: null, reviewError: 'HTTP 422: cannot approve your own pull request' }

  assert.deepEqual(step(stored('merge', { approved })).approval, approved)
  assert.deepEqual(step(stored('merge', { approved: refused })).approval, refused)
  assert.deepEqual(step(stored('merge', { approved: { sha: SHA, patchId: 'patch-1', at: at(10) } })).approval, {
    sha: SHA,
    at: at(10),
    patchId: 'patch-1',
    channel: null,
    by: null,
    review: null,
    reviewError: null,
  })

  assert.equal(step(stored('merge')).approval, null)
})

test('fromVersionThree: gate takes gate with its 7 members, each null when it is missing and no reasons', () => {
  const queued = { action: 'wait', code: 'queued', reasons: ['after PR #4'], mergeState: 'CLEAN', sha: SHA, at: at(10), after: 4 }

  assert.deepEqual(step(stored('merge', { gate: queued })).gate, queued)
  assert.deepEqual(step(stored('merge', { gate: { action: 'wait', code: 'ci-pending', reasons: ['CI pending'] } })).gate, {
    action: 'wait',
    code: 'ci-pending',
    reasons: ['CI pending'],
    mergeState: null,
    sha: null,
    at: null,
    after: null,
  })

  assert.deepEqual(step(stored('merge', { gate: { action: 'wait', code: 'held' } })).gate.reasons, [])
  assert.equal(step(stored('merge')).gate, null)
})

test('fromVersionThree: claim takes the claimed head and what the claim check kept of it', () => {
  const commands = { sha: SHA, at: at(12), key: 'npm test' }
  const results = { sha: SHA, at: at(12), results: [] }
  const criteria = [{ id: 'C1', level: 'required', text: 'Every export has a test.' }]
  const fields = {
    claimedSha: SHA,
    claimedAt: at(10),
    ciPendingSince: at(11),
    outOfScope: ['docs/a.md'],
    workflowFiles: ['.github/workflows/ci.yml'],
    verifyCriteria: criteria,
    commands,
    preVerify: results,
  }

  assert.deepEqual(step(stored('verify', fields)).claim, {
    sha: SHA,
    at: at(10),
    ciPendingSince: at(11),
    outOfScope: ['docs/a.md'],
    workflowFiles: ['.github/workflows/ci.yml'],
    criteria,
    commands,
    results,
  })

  assert.deepEqual(step(stored('verify', { claimedSha: SHA })).claim, {
    sha: SHA,
    at: null,
    ciPendingSince: null,
    outOfScope: [],
    workflowFiles: [],
    criteria: null,
    commands: null,
    results: null,
  })

  assert.equal(step(stored('verify')).claim, null)
})

test('fromVersionThree: answers on brief takes briefAnswers, and nothing when they are missing', () => {
  const briefAnswers = [{ question: 'Which order?', answer: 'The old one.' }]

  assert.deepEqual(step(stored('brief', { briefAnswers })).answers, briefAnswers)
  assert.deepEqual(step(stored('brief')).answers, [])
})

test('fromVersionThree: previewConflict on brief takes previewConflict, and null when it is missing', () => {
  assert.equal(step(stored('brief', { previewConflict: `A0@${SHA}` })).previewConflict, `A0@${SHA}`)
  assert.equal(step(stored('brief')).previewConflict, null)
})

test('fromVersionThree: fix on implement is null without a stored fix', () => {
  assert.equal(step(stored('implement', { fixReason: 'CI is red', fixNote: 'test fails', implementCutOff: true })).fix, null)
})

test('fromVersionThree: fix.text is the words of fixReason, and empty for a no-report fix or with no fixReason', () => {
  const fix = (reason, fields = {}) => step(stored('implement', { fix: { reason, note: '', since: at(10) }, ...fields })).fix.text

  assert.equal(fix('ci-red', { fixReason: 'CI is red' }), 'CI is red')
  assert.equal(fix('no-report', { fixReason: 'CI is red' }), '')
  assert.equal(fix('ci-red'), '')
})

// A no-report fix starts with an empty note while fixNote may still hold an older fix's note, which nothing reads.
test('fromVersionThree: fix.note is the stored fix note, never fixNote', () => {
  const owed = step(
    stored('implement', { fix: { reason: 'ci-red', note: 'test fails', since: at(10) }, fixReason: 'CI is red', fixNote: 'test fails' }),
  )

  const noReport = step(stored('implement', { fix: { reason: 'no-report', note: '', since: at(11) }, fixNote: 'an older fix note' }))

  assert.deepEqual(owed.fix, { reason: 'ci-red', text: 'CI is red', note: 'test fails', since: at(10), firstRun: false })
  assert.deepEqual(noReport.fix, { reason: 'no-report', text: '', note: '', since: at(11), firstRun: false })
})

test('fromVersionThree: fix.firstRun takes implementCutOff, and false when it is missing', () => {
  const fix = { reason: 'no-report', note: '', since: at(10) }

  assert.equal(step(stored('implement', { fix, implementCutOff: true })).fix.firstRun, true)
  assert.equal(step(stored('implement', { fix, implementCutOff: false })).fix.firstRun, false)
  assert.equal(step(stored('implement', { fix })).fix.firstRun, false)
})

// endRun writes a verifier's end before toVerified writes the verification.
function verificationCases(stage) {
  const verified = { sha: SHA, patchId: 'patch-1', at: at(20) }
  const runs = {
    'A1-03-verify': runRecord('A1', 'verify', at(10), at(15)),
    'A1-02-verify': runRecord('A1', 'verify', at(16), at(20)),
    'A1-04-verify': runRecord('A1', 'verify', at(21), at(25)),
    'A2-05-verify': runRecord('A2', 'verify', at(16), at(19)),
    'A1-05-fix': runRecord('A1', 'fix', at(17), at(18)),
    'A1-06-verify': runRecord('A1', 'verify', at(19)),
  }

  assert.deepEqual(step(stored(stage, { verified }), { runs }).verification, {
    sha: SHA,
    at: at(20),
    patchId: 'patch-1',
    run: 'A1-02-verify',
  })

  const reordered = { 'A1-02-verify': runs['A1-02-verify'], 'A1-03-verify': runs['A1-03-verify'] }

  assert.equal(step(stored(stage, { verified }), { runs: reordered }).verification.run, 'A1-03-verify')
  assert.deepEqual(step(stored(stage, { verified: { sha: SHA, at: at(20) } })).verification, {
    sha: SHA,
    at: at(20),
    patchId: null,
    run: null,
  })

  assert.equal(step(stored(stage, { verified }), { runs: { 'A1-04-verify': runs['A1-04-verify'] } }).verification.run, null)
  assert.equal(step(stored(stage)).verification, null)
}

test('fromVersionThree: verification on merge takes verified, with the last verify run that ended by then', () => {
  verificationCases('merge')
})

test('fromVersionThree: verification on merged takes verified, as on merge', () => {
  verificationCases('merged')
})

test('fromVersionThree: merged takes the stored record, its commit from mergeSha when it has none, and reads no event', () => {
  const byDriver = { by: 'driver', at: at(30), sha: SHA, from: 'merge', verified: true }

  assert.deepEqual(step(stored('merged', { merged: byDriver, mergeSha: SHA })).merged, byDriver)
  assert.deepEqual(step(stored('merged', { merged: byDriver })).merged, byDriver)
  assert.deepEqual(step(stored('merged', { merged: { ...byDriver, sha: null }, mergeSha: OTHER_SHA })).merged, {
    ...byDriver,
    sha: OTHER_SHA,
  })

  assert.deepEqual(step(stored('merged', { merged: { by: 'github', at: at(31) } })).merged, {
    by: 'github',
    at: at(31),
    sha: null,
    from: null,
    verified: null,
  })

  assert.deepEqual(step(stored('merged', { mergeSha: SHA })).merged, { by: null, at: null, sha: SHA, from: null, verified: null })
  assert.equal(step(stored('merged')).merged, null)
})

test('fromVersionThree: a dispute takes its run from escalationRun and its note from fixNote', () => {
  const dispute = needsYou('dispute', { findings: ['F2'], text: 'F2 is open.' })

  assert.deepEqual(
    step(stored('verify', { status: dispute, escalationRun: 'A1-04-verify', fixNote: 'the findings', fixReason: 'verifier findings' }))
      .status,
    {
      ...dispute,
      run: 'A1-04-verify',
      note: 'the findings',
    },
  )

  assert.deepEqual(step(stored('verify', { status: dispute })).status, { ...dispute, run: null, note: '' })
})

test('fromVersionThree: attempts-exhausted and errors take their run from escalationRun', () => {
  const exhausted = needsYou('attempts-exhausted', { role: 'fix', limit: 4 })
  const errors = needsYou('errors', { error: 'gh: HTTP 502', count: 5 })

  for (const stage of ['brief', 'implement', 'verify']) {
    assert.deepEqual(
      step(stored(stage, { status: exhausted, escalationRun: 'A1-05-fix' })).status,
      { ...exhausted, run: 'A1-05-fix' },
      stage,
    )
  }

  for (const stage of OPEN_STAGES) {
    assert.deepEqual(
      step(stored(stage, { status: errors, escalationRun: 'A1-01-implement' })).status,
      { ...errors, run: 'A1-01-implement' },
      stage,
    )

    assert.deepEqual(step(stored(stage, { status: errors })).status, { ...errors, run: null }, stage)
  }
})

test('fromVersionThree: closed takes from the status the close replaced, converted by the same rules', () => {
  const closed = needsYou('closed')
  const dispute = needsYou('dispute', { findings: ['F2'], text: 'F2 is open.' })
  const errors = needsYou('errors', { error: 'boom', count: 3 })
  const decision = needsYou('decision', { question: QUESTION })
  const fields = { escalationRun: 'A1-04-verify', fixNote: 'the findings' }

  assert.deepEqual(step(stored('verify', { status: closed, closedFrom: dispute, ...fields })).status, {
    ...closed,
    from: { ...dispute, run: 'A1-04-verify', note: 'the findings' },
  })

  assert.deepEqual(step(stored('pre-verify', { status: closed, closedFrom: errors, ...fields })).status, {
    ...closed,
    from: { ...errors, run: 'A1-04-verify' },
  })

  assert.deepEqual(step(stored('implement', { status: closed, closedFrom: decision })).status, { ...closed, from: decision })
  assert.deepEqual(step(stored('merge', { status: closed, closedFrom: needsYou('closed') })).status, {
    ...closed,
    from: { ...closed, from: null },
  })

  assert.deepEqual(step(stored('merge', { status: closed })).status, { ...closed, from: null })
})

test('fromVersionThree: a running delegate takes asked from delegate.question', () => {
  const running = { kind: 'running', code: 'delegate', question: 'needs-decision', run: 'A1-02-delegate', since: at(30) }
  const delegate = { runs: 1, lastQuestion: null, limitNotified: false, answers: [], question: QUESTION }

  assert.deepEqual(step(stored('implement', { status: running, delegate })).status, { ...running, asked: QUESTION })
  assert.deepEqual(step(stored('brief', { status: { ...running, question: 'brief-questions' } })).status, {
    ...running,
    question: 'brief-questions',
    asked: null,
  })
})

function textOf(result) {
  return JSON.stringify(result)
}

test('fromVersionThree: drops verdict once verdicts holds the history, and briefAt, briefDrift and claimPatchId', () => {
  const fields = {
    verdict: { verdict: 'PASS', sha: SHA, summary: 'planted-verdict' },
    verdicts: [{ verdict: 'FAIL', sha: OTHER_SHA }],
    briefAt: '2031-01-01T00:00:00.000Z',
    briefDrift: [{ id: 'planted-drift', sha: SHA }],
    claimedSha: SHA,
    claimPatchId: 'planted-patch',
  }

  for (const stage of [...OPEN_STAGES, 'merged']) {
    const text = textOf(step(stored(stage, fields)))

    for (const planted of ['planted-verdict', '2031-01-01', 'planted-drift', 'planted-patch']) {
      assert.equal(text.includes(planted), false, `${stage}: ${planted}`)
    }
  }
})

test('fromVersionThree: drops verified off merge and merged', () => {
  for (const stage of ['brief', 'implement', 'pre-verify', 'verify']) {
    const result = step(stored(stage, { claimedSha: SHA, verified: { sha: SHA, patchId: 'planted-verified', at: at(20) } }))

    assert.equal(Object.hasOwn(result, 'verification'), false, stage)
    assert.equal(textOf(result).includes('planted-verified'), false, stage)
  }
})

test('fromVersionThree: drops every claim member on an entry without a claimed head', () => {
  const fields = {
    claimedAt: '2031-01-01T00:00:00.000Z',
    ciPendingSince: '2031-01-02T00:00:00.000Z',
    outOfScope: ['planted-scope'],
    workflowFiles: ['planted-workflow'],
    verifyCriteria: [{ id: 'planted-criterion', level: 'required', text: 'x' }],
    commands: { sha: OTHER_SHA, at: at(1), key: 'planted-key' },
    preVerify: { sha: OTHER_SHA, at: at(1), results: [] },
  }

  for (const stage of ['implement', 'pre-verify']) {
    const result = step(stored(stage, { claimedSha: null, ...fields }))
    const text = textOf(result)

    assert.equal(result.claim, null, stage)

    for (const planted of [
      '2031-01-01',
      '2031-01-02',
      'planted-scope',
      'planted-workflow',
      'planted-criterion',
      'planted-key',
      OTHER_SHA,
    ]) {
      assert.equal(text.includes(planted), false, `${stage}: ${planted}`)
    }
  }
})

test('fromVersionThree: drops escalationRun, fixReason, fixNote, implementCutOff, closedFrom, delegate.question and mergeSha outside their places, and briefAnswers and previewConflict off brief', () => {
  const fields = {
    escalationRun: 'planted-run',
    fixReason: 'planted-reason',
    fixNote: 'planted-note',
    implementCutOff: true,
    closedFrom: needsYou('decision', { question: { ...QUESTION, text: 'planted-closed' } }),
    delegate: { runs: 0, lastQuestion: null, limitNotified: false, answers: [], question: { ...QUESTION, text: 'planted-question' } },
    mergeSha: 'planted-merge',
    briefAnswers: [{ question: null, answer: 'planted-answer' }],
    previewConflict: 'planted-conflict',
  }

  const outside = ['planted-run', 'planted-reason', 'planted-note', 'planted-closed', 'planted-question', 'planted-merge']

  for (const stage of OPEN_STAGES) {
    const result = step(stored(stage, fields))
    const text = textOf(result)
    const offBrief = stage === 'brief' ? [] : ['planted-answer', 'planted-conflict']

    for (const planted of [...outside, ...offBrief]) {
      assert.equal(text.includes(planted), false, `${stage}: ${planted}`)
    }

    assert.equal(text.includes('firstRun'), false, stage)
  }
})

test('fromVersionThree: an unknown member, such as one version 3 removed or one planted, is not in the result', () => {
  const fields = { interruptedRole: 'implement', state: 'needs_fix', planted: 'planted-member', escalation: 'repeated errors' }

  for (const stage of [...OPEN_STAGES, 'merged']) {
    const result = step(stored(stage, fields))

    for (const member of Object.keys(fields)) {
      assert.equal(Object.hasOwn(result, member), false, `${stage}: ${member}`)
    }

    assert.equal(textOf(result).includes('planted-member'), false, stage)
  }
})

test('fromVersionThree: every entry of the synthetic ledger and of the recorded version 3 ledgers keeps its place and has exactly the members of its stage', () => {
  for (const [name, ledger] of ledgers()) {
    for (const [id, entry] of Object.entries(ledger.prs)) {
      checkMembers(entry, step(entry, { id, runs: ledger.runs }), `${name} ${id}`)
    }
  }
})

test('VersionThreeFields lists the 60 version 3 field names, and the synthetic ledger holds no other member', () => {
  assert.equal(VERSION_THREE_FIELDS.length, 60)
  assert.equal(new Set(VERSION_THREE_FIELDS).size, 60)
  assert.deepEqual(versionThreeFieldNames(), VERSION_THREE_FIELDS)

  const known = new Set(['stage', 'status', ...VERSION_THREE_FIELDS])

  for (const [id, entry] of Object.entries(versionThreeLedger().prs)) {
    assert.deepEqual(
      Object.keys(entry).filter((member) => !known.has(member)),
      [],
      id,
    )
  }
})

// The fresh version 4 entry, member by member, as the step gives it for an entry with no other member.
function freshFour(stage, status, pr) {
  return {
    stage,
    attempts: { implement: 0, fix: 0, verify: 0, brief: 0 },
    refunds: 0,
    backoff: { failures: 0, until: null },
    tickErrors: 0,
    hold: null,
    costUsd: 0,
    lastError: null,
    modelRaised: false,
    notified: {
      gateChecks: null,
      codeScanningUnavailable: false,
      codeScanningWait: null,
      approval: null,
      githubBlocked: null,
      ready: null,
      wouldMerge: null,
    },
    notes: { queued: null, records: [] },
    delegate: { runs: 0, lastQuestion: null, limitNotified: false, answers: [] },
    verdicts: [],
    commandsCleanup: null,
    brief: { scope: [], heads: [] },
    author: null,
    labels: { set: [], error: null },
    feedback: { seen: [], inFix: [], handled: [], waiting: false },
    review: null,
    reviewMemory: null,
    trace: null,
    session: null,
    report: null,
    reportUnchecked: false,
    findings: null,
    patch: null,
    approval: null,
    gate: null,
    claim: null,
    status,
    pr,
  }
}

test('fromVersionThree: an entry with only its stage, its status and its PR number gives the fresh version 4 entry of its stage', () => {
  const slot = { kind: 'waiting', code: 'slot', since: at(5) }
  const gatePending = { kind: 'waiting', code: 'gate-pending', since: at(5) }
  const expected = {
    brief: { ...freshFour('brief', slot, null), answers: [], previewConflict: null },
    implement: { ...freshFour('implement', slot, null), fix: null },
    'pre-verify': freshFour('pre-verify', slot, 7),
    verify: freshFour('verify', slot, 7),
    merge: { ...freshFour('merge', gatePending, 7), verification: null },
    merged: { ...freshFour('merged', null, null), verification: null, merged: null },
  }

  for (const [stage, entry] of Object.entries(expected)) {
    const result = step(stored(stage))

    assert.deepEqual(result, entry, stage)
    assert.deepEqual(Object.keys(result), Object.keys(entry), stage)
  }
})

test('fromVersionThree: changes nothing it reads, and its result shares no object with its input', () => {
  const ledger = versionThreeLedger()

  for (const [id, entry] of Object.entries(ledger.prs)) {
    const before = structuredClone(entry)
    const runsBefore = structuredClone(ledger.runs)
    const result = step(entry, { id, runs: ledger.runs })
    const read = objectsOf(entry)

    assert.deepEqual(entry, before, id)
    assert.deepEqual(ledger.runs, runsBefore, id)
    assert.equal([...objectsOf(result)].filter((value) => read.has(value)).length, 0, id)

    for (const value of objectsOf(result)) {
      if (Array.isArray(value)) {
        value.push('changed')
      } else {
        value.changed = true
      }
    }

    assert.deepEqual(entry, before, id)
  }
})

test('MIGRATIONS has no step from version 3, and LEDGER_VERSION is still 3', () => {
  assert.equal(
    MIGRATIONS.some((migration) => migration.from === 3),
    false,
  )

  assert.equal(LEDGER_VERSION, 3)
})
