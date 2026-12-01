// Synthetic ledgers of version 1 and 2, and what the migrations make of them. Every id, question and sha is
// invented. Nothing here reads a clock, a file or the machine, so the recorded results hold the same bytes everywhere.

const START = Date.parse('2031-04-05T06:00:00.000Z')
const HEAD = 'a'.repeat(40)
const MERGE_SHA = 'd'.repeat(40)
const QUESTION = 'Which client should the importer call, the old one or the new one?'

// The time `minutes` after the start of the synthetic rollout.
function time(minutes) {
  return new Date(START + minutes * 60_000).toISOString()
}

// The migrations run long after every event below.
const AT = time(600)

function claim(pr) {
  return { pr, claimedSha: HEAD, claimedAt: time(100) }
}

function verification(pr) {
  return { ...claim(pr), verified: { sha: HEAD, patchId: `patch-${pr}`, at: time(120) } }
}

function block(kind, fields = {}) {
  return { kind, question: QUESTION, evidence: 'the brief names both', ...fields }
}

function verdict(action, code, fields = {}) {
  return { action, code, reasons: [`the gate says ${code}`], mergeState: 'BLOCKED', sha: HEAD, at: time(130), ...fields }
}

// A run record as a version 2 driver stored it, beside its name. A run that has not ended has no end and no result.
function runRecord(name, { role, startedAt, endedAt = null, step = null }) {
  const ended = endedAt !== null
  const record = {
    id: name.split('-')[0],
    role,
    step,
    reason: null,
    startedAt,
    endedAt,
    effort: 'high',
    model: ended ? 'sonnet' : null,
    requestedModel: 'sonnet',
    resume: false,
    log: `logs/${name}.jsonl`,
    ok: ended,
    result: ended ? 'done' : null,
    costUsd: ended ? 0.5 : null,
    seconds: ended ? 600 : null,
    awakeSeconds: null,
    denials: ended ? 0 : null,
    stopped: false,
    error: null,
  }

  return [name, record]
}

// Every code a stored verdict of the gate can wait with, and what the verdict keeps beside it.
const WAIT_VERDICTS = [
  ['held', {}],
  ['deps-pending', {}],
  ['ci-pending', {}],
  ['base-red', {}],
  ['base-pending', {}],
  ['mergeable-unknown', {}],
  ['github-merge-state', { mergeState: 'BEHIND' }],
  ['code-scanning', {}],
  ['queued', { after: 12 }],
  ['awaiting-inbox-approval', {}],
  ['awaiting-github-review', {}],
  ['stale-github-review', {}],
  ['changes-requested', {}],
  ['github-blocked', {}],
  ['merge-refused', { reasons: ['GitHub refused the merge: a required review is missing'] }],
]

function waitVerdicts() {
  return WAIT_VERDICTS.map(([code, fields], index) => [
    `F${index + 2}`,
    `verified, with a stored verdict that waits with ${code}`,
    { state: 'verified', ...verification(60 + index), gate: verdict('wait', code, fields) },
  ])
}

// One row per case: the id, the case and the entry as a version 2 driver stored it.
function versionTwoRows() {
  return [
    ['A1', 'pending with no brief file', { state: 'pending' }],
    ['A2', 'pending with its brief written', { state: 'pending' }],
    ['B1', 'briefing, whose last brief run was a review', { state: 'briefing' }],
    ['B2', 'briefing, whose last brief run was a write', { state: 'briefing' }],
    ['B3', 'briefing with no run', { state: 'briefing' }],
    ['C1', 'implementing', { state: 'implementing', sessionId: 'session-c1' }],
    ['D1', 'ready_claimed', { state: 'ready_claimed', ...claim(14) }],
    ['D2', 'ready_claimed under a hold with no author', { state: 'ready_claimed', ...claim(15), held: { at: time(110) } }],
    ['E1', 'verifying', { state: 'verifying', ...claim(16) }],
    ['F1', 'verified, with no stored verdict', { state: 'verified', ...verification(17) }],
    ...waitVerdicts(),
    [
      'F17',
      'verified, with a stored held verdict under a hold',
      { state: 'verified', ...verification(80), gate: verdict('wait', 'held'), held: { at: time(125), by: 'maintainer', reason: null } },
    ],
    [
      'F18',
      'verified, with a stored waiting verdict under a hold',
      {
        state: 'verified',
        ...verification(81),
        gate: verdict('wait', 'ci-pending'),
        held: { at: time(125), by: 'driver', reason: 'limit' },
      },
    ],
    ['F19', 'verified, with a stored ready verdict', { state: 'verified', ...verification(82), gate: verdict('ready', 'ready') }],
    [
      'F20',
      'verified, with a stored verdict older than the verification',
      { state: 'verified', ...verification(83), gate: verdict('wait', 'ci-pending', { at: time(90) }) },
    ],
    [
      'F21',
      'verified, with a stored verdict with no status of its own',
      { state: 'verified', ...verification(84), gate: verdict('merge', 'merge') },
    ],
    [
      'G1',
      'needs_fix with a known reason',
      { state: 'needs_fix', pr: 18, fixReason: 'out of scope', fixNote: 'revert the change to the docs' },
    ],
    [
      'G2',
      'needs_fix for the merge gate, beside a stored gate code',
      { state: 'needs_fix', pr: 19, fixReason: 'merge gate', fixNote: 'drop the secret', gate: verdict('fix', 'policy-violations') },
    ],
    ['H1', 'fixing with a reason', { state: 'fixing', pr: 20, fixReason: 'CI is red', fixNote: 'the unit tests fail' }],
    ['H2', 'fixing with no reason', { state: 'fixing', pr: 21 }],
    [
      'K1',
      'blocked on brief questions, with its run',
      { state: 'blocked', blocked: block('brief-questions', { run: 'K1-01-brief-review' }) },
    ],
    ['K2', 'blocked on a decision, with no run', { state: 'blocked', pr: 22, blocked: block('needs-decision') }],
    ['K3', 'blocked as stuck', { state: 'blocked', pr: 23, blocked: block('stuck', { run: 'K3-01-implement' }) }],
    ['K4', 'blocked on CI, with no run and no event', { state: 'blocked', pr: 24, blocked: block('ci') }],
    ['K5', 'blocked on the environment, by the driver', { state: 'blocked', pr: 25, blocked: block('environment', { run: null }) }],
    ['K6', 'blocked on a kind no schema has', { state: 'blocked', pr: 26, blocked: block('missing-secret', { run: null }) }],
    ['K7', 'blocked with no block stored', { state: 'blocked', pr: 27 }],
    [
      'K8',
      'blocked on a closed PR, with a verification',
      { state: 'blocked', ...verification(28), blocked: block('closed', { question: 'PR #28 was closed.', evidence: '', run: null }) },
    ],
    [
      'K9',
      'blocked on a closed PR, with a claim',
      { state: 'blocked', ...claim(29), blocked: block('closed', { question: 'PR #29 was closed.', evidence: '', run: null }) },
    ],
    [
      'K10',
      'blocked on a closed PR, with neither',
      { state: 'blocked', pr: 30, blocked: block('closed', { question: 'PR #30 was closed.', run: null }) },
    ],
    [
      'K11',
      'blocked by the gate, with a stored block code',
      {
        state: 'blocked',
        ...verification(31),
        blocked: block('gate', { question: 'the PR targets develop', evidence: '', run: null }),
        gate: verdict('block', 'wrong-base', { reasons: ['the PR targets develop, not main'] }),
      },
    ],
    [
      'K12',
      'blocked by the gate, with no stored block code',
      {
        state: 'blocked',
        ...verification(32),
        blocked: block('gate', { question: 'no PR found for the branch', evidence: '', run: null }),
        gate: verdict('wait', 'ci-pending'),
      },
    ],
    [
      'K13',
      'blocked on code scanning alerts of the driver, with a verification',
      { state: 'blocked', ...verification(33), blocked: block('code-scanning', { evidence: 'js/sql-injection\n\njs/xss', run: null }) },
    ],
    [
      'K14',
      'blocked on code scanning alerts of the driver, with no verification',
      { state: 'blocked', ...claim(34), blocked: block('code-scanning', { evidence: 'js/path-injection', run: null }) },
    ],
    [
      'K15',
      'blocked on code scanning, by an agent',
      { state: 'blocked', ...claim(35), blocked: block('code-scanning', { evidence: 'js/xss', run: 'K15-01-fix' }) },
    ],
    [
      'K16',
      'blocked on a contradiction in the brief',
      { state: 'blocked', pr: 36, blocked: block('brief-contradiction', { run: 'K16-01-implement' }) },
    ],
    [
      'M1',
      'escalated, brief attempts exhausted',
      { state: 'escalated', escalation: 'brief attempts exhausted', attempts: { implement: 0, fix: 0, verify: 0, brief: 3 } },
    ],
    [
      'M2',
      'escalated, implement attempts exhausted',
      { state: 'escalated', pr: 37, escalation: 'implement attempts exhausted', attempts: { implement: 4, fix: 0, verify: 0, brief: 1 } },
    ],
    [
      'M3',
      'escalated, fix attempts exhausted, for the merge gate beside a stored gate code',
      {
        state: 'escalated',
        pr: 38,
        escalation: 'fix attempts exhausted',
        attempts: { implement: 1, fix: 5, verify: 2, brief: 1 },
        fixReason: 'merge gate',
        fixNote: 'CI stays red on main',
        gate: verdict('fix', 'ci-red'),
      },
    ],
    [
      'M4',
      'escalated, verify attempts exhausted',
      {
        state: 'escalated',
        ...claim(39),
        escalation: 'verify attempts exhausted',
        attempts: { implement: 1, fix: 2, verify: 3, brief: 1 },
      },
    ],
    [
      'M5',
      'escalated over a disputed finding',
      { state: 'escalated', ...claim(40), escalation: 'disputed finding', lastError: 'F2 is no bug' },
    ],
    [
      'M6',
      'escalated for repeated errors, on merge',
      { state: 'escalated', ...verification(41), escalation: 'repeated errors', lastError: 'gh: HTTP 502', tickErrors: 5 },
    ],
    [
      'M7',
      'escalated for repeated errors, on pre-verify with a claim',
      { state: 'escalated', ...claim(42), escalation: 'repeated errors', lastError: 'git fetch failed', tickErrors: 4 },
    ],
    [
      'M8',
      'escalated for repeated errors, on pre-verify with a parked READY report',
      {
        state: 'escalated',
        escalation: 'repeated errors',
        lastError: 'gh: HTTP 503',
        tickErrors: 3,
        interruptedRole: 'report',
        ready: { status: 'READY', summary: 'adds the importer', pr: 43, headSha: HEAD },
      },
    ],
    [
      'M9',
      'escalated for repeated errors, on implement with a PR',
      { state: 'escalated', pr: 44, escalation: 'repeated errors', lastError: 'boom' },
    ],
    [
      'M10',
      'escalated for repeated errors, on implement with a session',
      { state: 'escalated', sessionId: 'session-m10', escalation: 'repeated errors', lastError: 'boom' },
    ],
    ['M11', 'escalated for repeated errors, on implement with its brief written', { state: 'escalated', escalation: 'repeated errors' }],
    ['M12', 'escalated for repeated errors, on brief', { state: 'escalated', escalation: 'repeated errors', lastError: 'no brief' }],
    [
      'M13',
      'escalated, with its own time and run',
      {
        state: 'escalated',
        pr: 45,
        escalation: 'repeated errors',
        lastError: 'boom',
        escalatedAt: time(70),
        escalationRun: 'M13-01-implement',
      },
    ],
    ['N1', 'interrupted verifier, with a claim', { state: 'interrupted', ...claim(46), interruptedRole: 'verify' }],
    ['N2', 'interrupted verifier, with no claim', { state: 'interrupted', pr: 47, interruptedRole: 'verify' }],
    [
      'N3',
      'interrupted with a parked READY report',
      { state: 'interrupted', interruptedRole: 'report', ready: { status: 'READY', summary: 'adds the exporter', pr: 48, headSha: HEAD } },
    ],
    ['N4', 'interrupted implementer', { state: 'interrupted', interruptedRole: 'implement' }],
    ['N5', 'interrupted fix run', { state: 'interrupted', pr: 49, interruptedRole: 'fix', fixReason: 'CI is red' }],
    ['Q1', 'merged', { state: 'merged', pr: 50, mergeSha: MERGE_SHA }],
    [
      'S1',
      'a stored stage, status and fix that agree with the state',
      {
        state: 'needs_fix',
        pr: 51,
        fixReason: 'out of scope',
        fixNote: 'revert',
        stage: 'implement',
        status: { kind: 'waiting', code: 'slot', since: time(50) },
        fix: { reason: 'scope', note: 'revert', since: time(50) },
        hold: null,
      },
    ],
    [
      'S2',
      'a stored stage, status and hold that agree with the state and held',
      {
        state: 'ready_claimed',
        ...claim(52),
        held: { at: time(105), by: 'driver', reason: 'limit' },
        stage: 'pre-verify',
        status: { kind: 'waiting', code: 'held', scope: 'pr', since: time(105) },
        fix: null,
        hold: { at: time(105), by: 'driver', reason: 'limit' },
      },
    ],
    [
      'S3',
      'a stored stage that disagrees with the state',
      {
        state: 'verifying',
        ...claim(53),
        stage: 'pre-verify',
        status: { kind: 'waiting', code: 'ci', sha: HEAD, missing: [], pending: ['test'], since: time(101) },
        fix: null,
        hold: null,
      },
    ],
    [
      'S4',
      'a stored hold that disagrees with held',
      {
        state: 'ready_claimed',
        ...claim(54),
        held: { at: time(106) },
        stage: 'pre-verify',
        status: { kind: 'waiting', code: 'ci', sha: HEAD, missing: [], pending: [], since: time(101) },
        fix: null,
        hold: null,
      },
    ],
    [
      'T1',
      'a running delegate with the question it works on',
      {
        state: 'blocked',
        pr: 55,
        blocked: block('needs-decision', { run: 'T1-01-implement' }),
        stage: 'implement',
        status: { kind: 'running', code: 'delegate', question: 'needs-decision', run: 'T1-02-delegate', since: time(65) },
        fix: null,
        hold: null,
      },
    ],
    [
      'U1',
      'a back-off that lasts past the migration',
      { state: 'needs_fix', pr: 56, fixReason: 'CI is red', fixNote: 'flaky test', retryAfter: time(630), failStreak: 3 },
    ],
    ['U2', 'a back-off that ended before the migration', { state: 'pending', retryAfter: time(570), failStreak: 2 }],
    [
      'V1',
      'a record in the note history',
      {
        state: 'needs_fix',
        pr: 57,
        fixReason: 'answer from the maintainer',
        fixNote: 'use the new client',
        noteHistory: [
          { at: time(90), by: 'maintainer', kind: 'needs-decision', question: QUESTION, text: 'use the new client', run: null },
        ],
      },
    ],
  ]
}

function versionTwoRuns() {
  const runs = [
    runRecord('B1-01-brief-write', { role: 'brief', startedAt: time(10), endedAt: time(20), step: 'write' }),
    runRecord('B1-01-brief-review', { role: 'brief', startedAt: time(21), step: 'review' }),
    runRecord('B2-01-brief-write', { role: 'brief', startedAt: time(10), endedAt: time(15), step: 'write' }),
    runRecord('B2-01-brief-review', { role: 'brief', startedAt: time(16), endedAt: time(20), step: 'review' }),
    runRecord('B2-02-brief-write', { role: 'brief', startedAt: time(30), step: 'write' }),
    runRecord('C1-02-implement', { role: 'implement', startedAt: time(30) }),
    runRecord('C1-01-implement', { role: 'implement', startedAt: time(10), endedAt: time(20) }),
    runRecord('E1-01-verify', { role: 'verify', startedAt: time(102) }),
    runRecord('H1-01-implement', { role: 'implement', startedAt: time(10), endedAt: time(20) }),
    runRecord('H1-02-fix', { role: 'fix', startedAt: time(30) }),
    runRecord('H2-01-fix', { role: 'fix', startedAt: time(30) }),
    runRecord('K1-01-brief-review', { role: 'brief', startedAt: time(10), endedAt: time(20), step: 'review' }),
    runRecord('K2-01-implement', { role: 'implement', startedAt: time(10), endedAt: time(20) }),
    runRecord('K2-03-verify', { role: 'verify', startedAt: time(21), endedAt: time(24) }),
    runRecord('K2-02-fix', { role: 'fix', startedAt: time(25), endedAt: time(45) }),
    runRecord('K4-01-implement', { role: 'implement', startedAt: time(10), endedAt: time(20) }),
    runRecord('K4-02-fix', { role: 'fix', startedAt: time(30), endedAt: time(40) }),
    runRecord('M1-01-brief-write', { role: 'brief', startedAt: time(10), endedAt: time(20), step: 'write' }),
    runRecord('M1-02-brief-write', { role: 'brief', startedAt: time(30), endedAt: time(50), step: 'write' }),
    runRecord('M2-01-implement', { role: 'implement', startedAt: time(10), endedAt: time(20) }),
    runRecord('M6-01-implement', { role: 'implement', startedAt: time(10), endedAt: time(20) }),
    runRecord('M6-02-verify', { role: 'verify', startedAt: time(21), endedAt: time(30) }),
    runRecord('M6-03-delegate', { role: 'delegate', startedAt: time(31), endedAt: time(32) }),
    runRecord('M13-01-implement', { role: 'implement', startedAt: time(10), endedAt: time(20) }),
    runRecord('M13-02-fix', { role: 'fix', startedAt: time(40), endedAt: time(60) }),
    runRecord('T1-01-implement', { role: 'implement', startedAt: time(10), endedAt: time(20) }),
    runRecord('T1-02-delegate', { role: 'delegate', startedAt: time(65) }),
  ]

  return Object.fromEntries(runs)
}

function versionTwoEvents() {
  return [
    { at: time(1), id: '-', kind: 'driver-start' },
    { at: time(15), id: 'K2', kind: 'blocked' },
    { at: time(22), id: 'K1', kind: 'blocked' },
    { at: time(30), id: 'K2', kind: 'blocked' },
    { at: time(32), id: 'M6', kind: 'escalated' },
    { at: time(33), id: 'K16', kind: 'blocked' },
    { at: time(55), id: 'M1', kind: 'escalated' },
    { at: time(60), id: 'K3', kind: 'escalated' },
    { at: time(61), id: 'M7', kind: 'blocked' },
    { at: time(75), id: 'M13', kind: 'escalated' },
    { at: time(76), id: 'K5', kind: 'blocked' },
  ]
}

function versionTwoCase() {
  const prs = Object.fromEntries(versionTwoRows().map(([id, , fields]) => [id, fields]))

  return {
    name: 'migrated-from-version-2',
    ledger: { version: 2, prs, runs: versionTwoRuns(), hold: null, lastMerge: { id: 'Q1', sha: MERGE_SHA, at: time(95) } },
    events: versionTwoEvents(),
    briefs: new Set(['A2', 'M11']),
    at: AT,
  }
}

// The entries of a version 1 ledger keep only what that driver knew.
function versionOnePrs() {
  return {
    W1: { state: 'implementing' },
    W2: { state: 'blocked', pr: 62, blocked: block('needs-decision'), delegate: { runs: 2 } },
    W3: { state: 'ready_claimed', pr: 63, claimedSha: HEAD, claimedAt: time(100), held: { at: time(105) } },
    W4: { state: 'pending' },
    W5: { state: 'briefing' },
    W6: { state: 'escalated', pr: 66, claimedSha: HEAD, escalation: 'verify attempts exhausted', attempts: { verify: 3 } },
    W7: { state: 'verifying', pr: 67, claimedSha: HEAD },
    W8: { state: 'fixing', pr: 68, fixReason: 'rebase conflict' },
    W9: { state: 'merged', pr: 69 },
  }
}

// Runs in every way the events can pair them: with run ids, from before ids, with a done and no start, across a
// restart, with no done, with a name used twice and with no name.
function versionOneEvents() {
  return [
    { at: time(1), id: '-', kind: 'driver-start' },
    { at: time(2), id: 'W5', kind: 'brief-start', run: 'W5-01-brief', step: 'write', effort: 'high', model: 'opus' },
    { at: time(8), id: 'W5', kind: 'brief-done', run: 'W5-01-brief', ok: true, result: 'written', cost: 0.8, seconds: 360, denials: 0 },
    { at: time(9), id: 'W5', kind: 'brief-start', run: 'W5-01-brief-review', step: 'review', effort: 'medium', model: 'sonnet' },
    { at: time(10), id: 'W1', kind: 'implement-start', run: 'W1-01-implement', effort: 'high', model: 'sonnet' },
    {
      at: time(20),
      id: 'W1',
      kind: 'implement-done',
      run: 'W1-01-implement',
      ok: false,
      error: 'the session ended',
      cost: 1.25,
      seconds: 600,
    },
    { at: time(25), id: 'W1', kind: 'implement-start', run: 'W1-02-implement', effort: 'high', model: 'opus' },
    { at: time(30), id: 'W8', kind: 'implement-start', log: 'logs/W8-01-implement.jsonl' },
    { at: time(40), id: 'W8', kind: 'implement-done', ok: true, result: 'ready', cost: 2 },
    { at: time(45), id: 'W8', kind: 'fix-start', log: 'logs/W8-02-fix.jsonl' },
    { at: time(50), id: 'W6', kind: 'verify-done', run: 'W6-01-verify', ok: false, error: 'the verifier crashed', cost: 0.3 },
    { at: time(51), id: 'W6', kind: 'verify-done', ok: false },
    { at: time(52), id: 'W6', kind: 'escalated' },
    { at: time(55), id: 'W7', kind: 'verify-start', run: 'W7-01-verify', effort: 'high' },
    { at: time(56), id: '-', kind: 'driver-start' },
    { at: time(57), id: 'W7', kind: 'verify-done', run: 'W7-01-verify', ok: false, stopped: true, seconds: 120 },
    { at: time(60), id: 'W7', kind: 'verify-start', run: 'W7-02-verify', effort: 'high' },
    { at: time(61), id: '-', kind: 'driver-start' },
    { at: time(62), id: 'W2', kind: 'implement-start', log: 'logs/W2-01-implement.jsonl' },
    { at: time(64), id: 'W2', kind: 'implement-done', ok: false, error: 'rate limited' },
    { at: time(66), id: 'W2', kind: 'implement-start', log: 'logs/W2-01-implement.jsonl' },
    { at: time(68), id: 'W2', kind: 'implement-done', ok: true, result: 'blocked', denials: 2 },
    { at: time(69), id: 'W2', kind: 'blocked' },
    { at: time(70), id: 'W3', kind: 'implement-start' },
    { at: time(72), id: 'W3', kind: 'implement-done', ok: true, result: 'ready' },
    { at: time(74), id: 'W2', kind: 'delegate-start', run: 'W2-02-delegate' },
    { at: time(76), id: 'W2', kind: 'delegate-done', run: 'W2-02-delegate', ok: true, result: 'escalate' },
    { at: time(80), id: 'W9', kind: 'merged', sha: MERGE_SHA },
  ]
}

function versionOneCase() {
  return {
    name: 'migrated-from-version-1',
    ledger: {
      prs: versionOnePrs(),
      paused: true,
      halted: 'main is red: the build failed',
      lastMerge: { id: 'W9', sha: MERGE_SHA, at: time(80) },
    },
    events: versionOneEvents(),
    briefs: new Set(['W4']),
    at: AT,
  }
}

// Fresh objects on every call, so a test can change one and keep the others.
export function migrationCases() {
  return [versionOneCase(), versionTwoCase()]
}

// What the steps up to version 3 make of a case's ledger, as `migrated` applies them. A step to a later version
// stays out, so the recorded results stay true once there is one.
export function toVersionThree(steps, { ledger, events, briefs, at }) {
  const version = ledger.version ?? 1
  let current = ledger

  for (const step of steps) {
    if (step.from >= version && step.to <= 3) {
      current = step.apply(current, { events, briefs, at })
    }
  }

  return current
}
