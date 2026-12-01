import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { matchKey } from '../lib/review.ts'
import { makeRollout, REVIEW_MANIFEST } from './fixtures.mjs'

// A synthetic version 3 ledger, with one entry for every stage, kind and code of STAGE_STATUSES and the merged
// entries the cases need, and the rollout directory around it. Every id, sha, login, path and text is invented, and
// every time counts from START. Each entry is written out here as a v3 driver stores it, so a later change of the
// live defaults or of the migrations leaves these bytes as they are.

const START = Date.parse('2032-02-03T09:00:00.000Z')

// The time `minutes` after the start of the synthetic rollout.
export function time(minutes) {
  return new Date(START + minutes * 60_000).toISOString()
}

// When the driver opens the ledger, and when a reader looks at it. Both come long after every time in the ledger.
export const AT = time(900)
export const NOW = time(1000)
export const STOPPED_AT = time(950)

export const HEAD = '5ca1ab1e'.repeat(5)
const OLD_HEAD = '0ddba11a'.repeat(5)
const BASE_SHA = 'ba5eba11'.repeat(5)
const DEP_SHA = 'beadfeed'.repeat(5)
const OTHER_DEP_SHA = 'c0debabe'.repeat(5)
const MERGE_SHA = 'c0ffee00'.repeat(5)
const OTHER_MERGE_SHA = 'facade00'.repeat(5)
const OLDER_MERGE_SHA = 'decade00'.repeat(5)

// The patch most verifications and approvals carry, which the gate's facts name too.
export const PATCH = 'patch-5ca1ab1e'
// When the maintainer approved on GitHub, as the gate's facts give it.
export const REVIEW_AT = time(620)
export const MAINTAINER = 'widget-lead'
const AGENT = 'widget-agent'

// The PR whose note an older driver recorded with no run, which a fix run that started later still reads.
export const OLDER_NOTE = 'I02'

// The members of interface VersionThreeFields in lib/migrations.ts, in its order.
export const VERSION_THREE_FIELDS = [
  'fix',
  'hold',
  'attempts',
  'escalationRun',
  'fixReason',
  'fixNote',
  'verified',
  'approved',
  'pendingNote',
  'noteHistory',
  'delegate',
  'refunds',
  'findings',
  'verdict',
  'verdicts',
  'ready',
  'reportUnchecked',
  'implementCutOff',
  'pr',
  'sessionId',
  'sessionCostUsd',
  'costUsd',
  'modelRaised',
  'claimedSha',
  'claimedAt',
  'claimPatchId',
  'ciPendingSince',
  'briefAnswers',
  'briefScope',
  'briefHeads',
  'briefDrift',
  'briefAt',
  'previewConflict',
  'retryAfter',
  'failStreak',
  'tickErrors',
  'gate',
  'lastError',
  'mergeSha',
  'commands',
  'preVerify',
  'preVerifyCleanup',
  'closedFrom',
  'merged',
  'review',
  'reviewMemory',
  'trace',
  'author',
  'notified',
  'stageLabels',
  'stageLabelError',
  'patchSinceId',
  'patchSince',
  'outOfScope',
  'workflowFiles',
  'verifyCriteria',
  'feedbackSeen',
  'feedbackInFix',
  'feedbackHandled',
  'feedbackWaiting',
]

// Every member a fresh version 3 entry has, in the order a v3 driver writes them.
function freshEntry(stage, entryStatus) {
  return {
    stage,
    status: entryStatus,
    attempts: { implement: 0, fix: 0, verify: 0, brief: 0 },
    sessionId: null,
    sessionCostUsd: 0,
    modelRaised: false,
    pr: null,
    claimedSha: null,
    claimedAt: null,
    ready: null,
    reportUnchecked: false,
    verified: null,
    verdict: null,
    approved: null,
    gate: null,
    pendingNote: null,
    briefAnswers: [],
    briefHeads: [],
    briefDrift: [],
    previewConflict: null,
    implementCutOff: false,
    lastError: null,
    retryAfter: null,
    costUsd: 0,
    notified: {},
    verdicts: [],
    feedbackHandled: [],
    delegate: { runs: 0, lastQuestion: null, limitNotified: false, answers: [], question: null },
    noteHistory: [],
    stageLabels: [],
    stageLabelError: null,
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

function status(kind, code, since, data = {}) {
  return { kind, code, ...data, since }
}

function attempts(counts) {
  return { implement: 0, fix: 0, verify: 0, brief: 0, ...counts }
}

function question(kind, text, run) {
  return { kind, text, evidence: 'The plan names both, and the code reads neither yet.', run, delegate: null }
}

function report(pr, fields = {}) {
  return {
    status: 'READY',
    summary: `PR #${pr} is ready for verification.`,
    pr,
    headSha: HEAD,
    checks: [{ name: 'test', conclusion: 'success' }],
    filesChanged: ['src/widgets/importer.mjs', 'test/importer.test.mjs'],
    ...fields,
  }
}

// What the claim check of a claimed head keeps.
function claimed(pr, minute) {
  return { pr, author: AGENT, claimedSha: HEAD, claimedAt: time(minute), ready: report(pr) }
}

function passVerdict(id, minute) {
  return {
    verdict: 'PASS',
    sha: HEAD,
    summary: 'Every checklist item holds.',
    checklist: [{ item: 'the importer reads both formats', status: 'pass', evidence: 'npm test: 42 pass' }],
    blocking: [],
    nonBlocking: [],
    at: time(minute),
    run: `${id}-02-verify`,
  }
}

// A merge entry's claim and verification, with the PASS that gave it.
function verifiedClaim(id, pr, minute) {
  const verdict = passVerdict(id, minute)

  return { ...claimed(pr, minute - 30), verified: { sha: HEAD, patchId: PATCH, at: time(minute) }, verdict, verdicts: [verdict] }
}

function gate(action, code, reasons, minute, fields = {}) {
  return { action, code, reasons, mergeState: 'CLEAN', sha: HEAD, at: time(minute), ...fields }
}

function verifiedReview(id) {
  const findings = [
    reviewFinding('high', 'review.correctness', 'src/widgets/importer.mjs', 42, 'A refunded line counts twice', 'new'),
    reviewFinding('medium', 'review.errors', 'src/widgets/load.mjs', 7, 'A failed read is retried forever', 'open'),
    reviewFinding('low', 'review.naming', 'src/widgets/importer.mjs', 12, 'A helper named tmp', 'open'),
  ]

  const [high, medium] = findings

  return {
    review: {
      sha: HEAD,
      at: time(470),
      run: 77,
      reusedFrom: OLD_HEAD,
      skipped: null,
      findings,
      fixed: [reviewFinding('medium', 'review.correctness', 'src/widgets/total.mjs', 30, 'A discount applied twice', null)],
      leftOut: 0,
      candidates: [
        { id: 'X1', key: matchKey(high) },
        { id: 'X2', key: matchKey(medium) },
      ],
    },
    reviewMemory: {
      sent: [matchKey(medium)],
      refuted: [
        {
          key: matchKey(medium),
          blob: 'b10b'.repeat(10),
          evidence: 'src/widgets/load.mjs:9 caps the retries at three.',
          run: `${id}-02-verify`,
          at: time(445),
        },
      ],
    },
  }
}

function reviewFinding(severity, criterion, file, line, title, findingStatus) {
  return {
    severity,
    criterion,
    title,
    file,
    line,
    failureScenario: `When ${file} runs, ${title.toLowerCase()}.`,
    fix: `Change ${file} around line ${line}.`,
    status: findingStatus,
  }
}

// What the commands of a claimed head left: a required one that passed and a recommended one that failed.
function commandResults(minute) {
  return {
    commands: { sha: HEAD, at: time(minute), key: 'npm test|npm run lint' },
    preVerify: {
      sha: HEAD,
      at: time(minute),
      results: [
        { command: 'npm test', stage: 'preVerify', level: 'required', result: 'pass', summary: 'exit 0', tail: '42 pass', changes: [] },
        {
          command: 'npm run lint',
          stage: 'preVerify',
          level: 'recommended',
          result: 'fail',
          summary: 'exit 1',
          tail: 'src/widgets/importer.mjs\n  12:7  error  tmp is never read',
          changes: [],
        },
      ],
    },
    verifyCriteria: [
      { id: 'C1', level: 'required', text: 'Every new export has a test.' },
      { id: 'C2', level: 'recommended', text: 'The README names the new flag.' },
    ],
    outOfScope: ['docs/notes.md'],
    workflowFiles: ['.github/workflows/ci.yml'],
  }
}

const FINDING = 'F1: the importer drops the last line of a file without a newline.'

// A FAIL whose finding the implementer answered in its READY report, then a verifier at work on the new head.
function afterFail(id, pr) {
  const verdict = {
    verdict: 'FAIL',
    sha: OLD_HEAD,
    summary: 'One blocking finding.',
    checklist: [{ item: 'the importer reads both formats', status: 'fail', evidence: 'the last line is lost' }],
    blocking: [FINDING],
    nonBlocking: ['The helper name tmp says nothing.'],
    at: time(440),
    run: `${id}-02-verify`,
  }

  return {
    verdict,
    verdicts: [verdict],
    findings: {
      at: time(440),
      items: [
        {
          id: 'F1',
          text: FINDING,
          answer: { outcome: 'fixed', action: 'src/widgets/importer.mjs:88 reads the last line, test/importer.test.mjs:30' },
        },
      ],
    },
    ready: report(pr, { addressed: [{ id: 'F1', action: 'src/widgets/importer.mjs:88 reads the last line', outcome: 'fixed' }] }),
  }
}

// One row per entry: its id, its title and the entry as a v3 driver stores it.
function briefRows() {
  return [
    [
      'B01',
      'writes its brief',
      freshWith('brief', status('running', 'brief-write', time(100), { run: 'B01-01-brief-write' }), { attempts: attempts({ brief: 1 }) }),
    ],
    [
      'B02',
      'reviews its brief',
      freshWith('brief', status('running', 'brief-review', time(112), { run: 'B02-01-brief-review' }), {
        attempts: attempts({ brief: 1 }),
      }),
    ],
    [
      'B03',
      'has a delegate at work on a brief question',
      freshWith('brief', status('running', 'delegate', time(130), { question: 'brief-questions', run: 'B03-02-delegate' }), {
        attempts: attempts({ brief: 1 }),
        delegate: {
          runs: 1,
          lastQuestion: 'a1'.repeat(32),
          limitNotified: false,
          answers: [],
          question: question('brief-questions', 'Should the export keep the old column order?', 'B03-01-brief-review'),
        },
      }),
    ],
    ['B04', 'waits for its dependencies', freshWith('brief', status('waiting', 'dependencies', time(5), { on: ['I01', 'V01'] }))],
    [
      'B05',
      'waits for its dependencies to merge, after a preview conflict',
      freshWith(
        'brief',
        status('waiting', 'dependencies-merge', time(140), {
          heads: [
            { id: 'M01', sha: HEAD, patchId: PATCH },
            { id: 'M02', sha: HEAD, patchId: PATCH },
          ],
        }),
        { previewConflict: `M01@${HEAD},M02@${HEAD}` },
      ),
    ],
    [
      'B06',
      'waits for a dependency outside the run',
      freshWith('brief', status('waiting', 'outside-dependency', time(6), { on: ['P03'] })),
    ],
    [
      'B07',
      'waits for a slot, with the answers to its earlier drafts',
      freshWith('brief', status('waiting', 'slot', time(150)), {
        attempts: attempts({ brief: 1 }),
        briefAnswers: [
          { question: 'Which date format does the export write?', answer: 'ISO 8601, in UTC.' },
          { question: null, answer: 'Leave the old export as it is.' },
        ],
      }),
    ],
    [
      'B08',
      'backs off after failed runs',
      freshWith('brief', status('waiting', 'backoff', time(155), { until: time(1200), failures: 2 }), {
        attempts: attempts({ brief: 2 }),
        retryAfter: time(1200),
        failStreak: 2,
        lastError: 'claude exited with code 1',
      }),
    ],
    [
      'B09',
      'is held by the maintainer',
      freshWith('brief', status('waiting', 'held', time(160), { scope: 'pr' }), {
        hold: { at: time(160), by: 'maintainer', reason: 'the plan for this PR changes' },
      }),
    ],
    [
      'B10',
      'asks brief questions',
      freshWith(
        'brief',
        status('needs-you', 'brief-questions', time(170), {
          question: question('brief-questions', 'Does the export include archived widgets?', 'B10-01-brief-review'),
        }),
        { attempts: attempts({ brief: 1 }) },
      ),
    ],
    [
      'B11',
      'ran out of brief attempts',
      freshWith('brief', status('needs-you', 'attempts-exhausted', time(180), { role: 'brief', limit: 2 }), {
        attempts: attempts({ brief: 2 }),
        escalationRun: 'B11-02-brief-write',
        lastError: 'brief attempts exhausted (2)',
      }),
    ],
    [
      'B12',
      'stopped on repeated errors',
      freshWith('brief', status('needs-you', 'errors', time(185), { error: 'git fetch failed: could not resolve host', count: 5 }), {
        escalationRun: 'B12-01-brief-write',
        tickErrors: 5,
        lastError: 'git fetch failed: could not resolve host',
      }),
    ],
  ]
}

const FIX_NOTE = 'Keep the v1 endpoint behind a flag.'
const CI_NOTE = `Failing checks on ${HEAD}:\n- test\n\nStart from \`gh run view <run-id> --log-failed\`.`
const FINDINGS_NOTE = `An independent verifier rejected the PR. Blocking findings:\n- ${FINDING}`

function implementRows() {
  return [
    [
      'I01',
      'implements a brief written ahead of its dependencies',
      freshWith('implement', status('running', 'implement', time(200), { run: 'I01-01-implement' }), {
        attempts: attempts({ implement: 1, brief: 1 }),
        sessionId: 'session-i01',
        briefScope: ['src/widgets/importer/**', 'test/importer/**'],
        briefHeads: [
          { id: 'D01', sha: DEP_SHA, patchId: 'patch-d01' },
          { id: 'D02', sha: OTHER_DEP_SHA, patchId: 'patch-d02' },
        ],
        briefDrift: [{ id: 'D02', sha: OTHER_DEP_SHA }],
        briefAt: time(190),
      }),
    ],
    [
      'I02',
      'fixes after an answer that an older driver recorded',
      freshWith('implement', status('running', 'fix', time(260), { reason: 'maintainer-note', run: 'I02-02-fix' }), {
        attempts: attempts({ implement: 1, fix: 1 }),
        pr: 102,
        author: AGENT,
        sessionId: 'session-i02',
        sessionCostUsd: 1.5,
        costUsd: 1.5,
        fixReason: 'answer from the maintainer',
        fixNote: FIX_NOTE,
        fix: { reason: 'maintainer-note', note: FIX_NOTE, since: time(255) },
        noteHistory: [{ at: time(250), by: 'maintainer', kind: 'needs-decision', question: 'Keep the v1 endpoint?', text: FIX_NOTE }],
      }),
    ],
    [
      'I03',
      'has a delegate at work on a decision',
      freshWith('implement', status('running', 'delegate', time(275), { question: 'needs-decision', run: 'I03-02-delegate' }), {
        attempts: attempts({ implement: 1 }),
        pr: 103,
        author: AGENT,
        sessionId: 'session-i03',
        delegate: {
          runs: 1,
          lastQuestion: 'b2'.repeat(32),
          limitNotified: false,
          answers: [],
          question: question('needs-decision', 'Should the importer skip a row it cannot parse?', 'I03-01-implement'),
        },
      }),
    ],
    ['I04', 'waits for its dependencies', freshWith('implement', status('waiting', 'dependencies', time(7), { on: ['P06'] }))],
    [
      'I05',
      'waits for a dependency outside the run',
      freshWith('implement', status('waiting', 'outside-dependency', time(8), { on: ['V03'] })),
    ],
    [
      'I06',
      'owes a fix for red CI, with a queued note, a session and review comments',
      freshWith('implement', status('waiting', 'slot', time(320)), {
        attempts: attempts({ implement: 1, fix: 1, verify: 1 }),
        ...claimed(106, 300),
        sessionId: 'session-i06',
        sessionCostUsd: 3.25,
        costUsd: 4.75,
        fixReason: 'CI is red',
        fixNote: CI_NOTE,
        fix: { reason: 'ci-red', note: CI_NOTE, since: time(320) },
        pendingNote: 'Also keep the old flag working.',
        noteHistory: [{ at: time(315), by: 'maintainer', kind: null, question: null, text: 'Also keep the old flag working.', run: null }],
        feedbackSeen: ['c-501', 'c-502'],
        feedbackInFix: [{ id: 'c-502', commentId: 502, body: 'Rename the helper tmp.' }],
        feedbackHandled: [
          { id: 'c-501', body: 'Add a test for an empty file.', action: 'added test/importer.test.mjs:12', sha: OLD_HEAD, at: time(290) },
        ],
        feedbackWaiting: true,
      }),
    ],
    [
      'I07',
      'backs off after its first implement run was cut off',
      freshWith('implement', status('waiting', 'backoff', time(330), { until: time(1100), failures: 1 }), {
        attempts: attempts({ implement: 1 }),
        fix: { reason: 'no-report', note: '', since: time(330) },
        implementCutOff: true,
        retryAfter: time(1100),
        failStreak: 1,
        lastError: 'the run ended without a final report',
      }),
    ],
    [
      'I08',
      'is held',
      freshWith('implement', status('waiting', 'held', time(340), { scope: 'pr' }), {
        pr: 108,
        author: AGENT,
        hold: { at: time(340), by: 'maintainer', reason: null },
      }),
    ],
    [
      'I09',
      'asks for a decision the delegate passed on',
      freshWith(
        'implement',
        status('needs-you', 'decision', time(352), {
          question: {
            ...question('needs-decision', 'Should the importer call the old client or the new one?', 'I09-01-implement'),
            delegate: { outcome: 'escalated', reason: 'The plan does not choose a client.' },
          },
        }),
        {
          attempts: attempts({ implement: 1 }),
          pr: 109,
          author: AGENT,
          sessionId: 'session-i09',
          delegate: {
            runs: 1,
            lastQuestion: 'c3'.repeat(32),
            limitNotified: false,
            answers: [
              {
                at: time(351),
                kind: 'needs-decision',
                question: 'Should the importer call the old client or the new one?',
                decision: 'escalate',
                answer: '',
                planRefs: ['plan.md#importer'],
                reasoning: 'The plan does not choose a client.',
                run: 'I09-02-delegate',
              },
            ],
            question: null,
          },
        },
      ),
    ],
    [
      'I10',
      'reports an obstacle',
      freshWith(
        'implement',
        status('needs-you', 'obstacle', time(360), {
          question: question('environment', 'The sandbox cannot reach the package registry.', 'I10-01-implement'),
        }),
        { attempts: attempts({ implement: 1 }), pr: 110, author: AGENT, sessionId: 'session-i10' },
      ),
    ],
    [
      'I11',
      'ran out of fix attempts on a FAIL',
      freshWith('implement', status('needs-you', 'attempts-exhausted', time(370), { role: 'fix', limit: 4 }), {
        attempts: attempts({ implement: 1, fix: 4, verify: 1 }),
        ...claimed(111, 300),
        sessionId: 'session-i11',
        fixReason: 'verifier findings',
        fixNote: FINDINGS_NOTE,
        fix: { reason: 'verifier-findings', note: FINDINGS_NOTE, since: time(310) },
        escalationRun: 'I11-05-fix',
        lastError: 'fix attempts exhausted (4)',
      }),
    ],
    [
      'I12',
      'stopped on repeated errors before it opened a PR',
      freshWith('implement', status('needs-you', 'errors', time(375), { error: 'gh pr create failed: HTTP 502', count: 5 }), {
        attempts: attempts({ implement: 1 }),
        sessionId: 'session-i12',
        escalationRun: 'I12-01-implement',
        tickErrors: 5,
        lastError: 'gh pr create failed: HTTP 502',
      }),
    ],
    [
      'I13',
      'was closed over a decision',
      freshWith('implement', status('needs-you', 'closed', time(385)), {
        attempts: attempts({ implement: 1 }),
        pr: 113,
        author: AGENT,
        sessionId: 'session-i13',
        closedFrom: status('needs-you', 'decision', time(380), {
          question: question('needs-decision', 'Should the export drop the legacy columns?', 'I13-01-implement'),
        }),
      }),
    ],
  ]
}

function preVerifyRows() {
  return [
    [
      'P01',
      'runs its commands',
      freshWith('pre-verify', status('running', 'commands', time(410), { sha: HEAD }), {
        attempts: attempts({ implement: 1 }),
        ...claimed(201, 400),
      }),
    ],
    [
      'P02',
      'parked its first READY report while GitHub was down',
      freshWith('pre-verify', status('waiting', 'github', time(405)), {
        attempts: attempts({ implement: 1 }),
        sessionId: 'session-p02',
        ready: report(202),
        reportUnchecked: true,
      }),
    ],
    [
      'P03',
      'waits for CI again after its commands ran at the claimed head',
      freshWith('pre-verify', status('waiting', 'ci', time(430), { sha: HEAD, missing: ['lint'], pending: ['test'] }), {
        attempts: attempts({ implement: 1, verify: 1 }),
        ...claimed(203, 400),
        ...commandResults(415),
        ciPendingSince: time(430),
      }),
    ],
    [
      'P04',
      'waits for code scanning',
      freshWith('pre-verify', status('waiting', 'code-scanning-pending', time(420), { sha: HEAD }), claimed(204, 400)),
    ],
    [
      'P05',
      'waits for the external review',
      freshWith('pre-verify', status('waiting', 'external-review', time(421), { sha: HEAD }), claimed(205, 400)),
    ],
    ['P06', 'waits for a slot', freshWith('pre-verify', status('waiting', 'slot', time(422)), claimed(206, 400))],
    [
      'P07',
      'is held by the driver',
      freshWith('pre-verify', status('waiting', 'held', time(423), { scope: 'pr' }), {
        ...claimed(207, 400),
        hold: { at: time(423), by: 'driver', reason: 'cost over budget' },
      }),
    ],
    [
      'P08',
      'has new code scanning alerts',
      freshWith(
        'pre-verify',
        status('needs-you', 'code-scanning-alerts', time(424), { alerts: ['CodeQL js/sql-injection (high) src/widgets/db.mjs:12'] }),
        claimed(208, 400),
      ),
    ],
    [
      'P09',
      'stopped on repeated errors',
      freshWith('pre-verify', status('needs-you', 'errors', time(425), { error: 'git worktree add failed', count: 4 }), {
        ...claimed(209, 400),
        escalationRun: 'P09-01-implement',
        tickErrors: 4,
        lastError: 'git worktree add failed',
      }),
    ],
    [
      'P10',
      'was closed over repeated errors',
      freshWith('pre-verify', status('needs-you', 'closed', time(427)), {
        ...claimed(210, 400),
        escalationRun: 'P10-01-implement',
        tickErrors: 3,
        lastError: 'gh pr view failed: HTTP 502',
        closedFrom: status('needs-you', 'errors', time(426), { error: 'gh pr view failed: HTTP 502', count: 3 }),
      }),
    ],
  ]
}

const DISPUTE = 'F2 is still open: a failed read is retried forever.'

function disputed(id, pr) {
  const verdict = {
    verdict: 'FAIL',
    sha: HEAD,
    summary: 'A disputed finding is still open.',
    blocking: ['F2: a failed read is retried forever.'],
    at: time(452),
    run: `${id}-04-verify`,
  }

  return {
    attempts: attempts({ implement: 1, fix: 1, verify: 2 }),
    ...claimed(pr, 430),
    verdict,
    verdicts: [verdict],
    escalationRun: `${id}-04-verify`,
    fixReason: 'verifier findings',
    fixNote: FINDINGS_NOTE,
    lastError: DISPUTE,
  }
}

function verifyRows() {
  return [
    [
      'V01',
      'is verified again after a FAIL, with candidates from an external review',
      freshWith('verify', status('running', 'verify', time(460), { sha: HEAD, run: 'V01-04-verify' }), {
        attempts: attempts({ implement: 1, fix: 1, verify: 2 }),
        ...claimed(301, 455),
        ...afterFail('V01', 301),
        ...verifiedReview('V01'),
        claimPatchId: PATCH,
        patchSinceId: PATCH,
        patchSince: time(455),
        sessionId: 'session-v01',
        costUsd: 6.5,
      }),
    ],
    [
      'V02',
      'waits for a slot, with the project criteria and a failing recommended command',
      freshWith('verify', status('waiting', 'slot', time(445)), {
        attempts: attempts({ implement: 1, verify: 1 }),
        ...claimed(302, 430),
        ...commandResults(440),
      }),
    ],
    [
      'V03',
      'backs off after failed verifier runs',
      freshWith('verify', status('waiting', 'backoff', time(446), { until: time(1150), failures: 2 }), {
        attempts: attempts({ implement: 1, verify: 2 }),
        ...claimed(303, 430),
        retryAfter: time(1150),
        failStreak: 2,
        lastError: 'the verifier ended without a verdict',
      }),
    ],
    [
      'V04',
      'is held',
      freshWith('verify', status('waiting', 'held', time(447), { scope: 'pr' }), {
        ...claimed(304, 430),
        hold: { at: time(447), by: 'maintainer', reason: 'waiting for the design review' },
      }),
    ],
    [
      'V05',
      'disputes a finding',
      freshWith('verify', status('needs-you', 'dispute', time(453), { findings: ['F2'], text: DISPUTE }), disputed('V05', 305)),
    ],
    [
      'V06',
      'ran out of verify attempts',
      freshWith('verify', status('needs-you', 'attempts-exhausted', time(454), { role: 'verify', limit: 3 }), {
        attempts: attempts({ implement: 1, verify: 3 }),
        ...claimed(306, 430),
        escalationRun: 'V06-03-verify',
        lastError: 'verify attempts exhausted (3)',
      }),
    ],
    [
      'V07',
      'stopped on repeated errors',
      freshWith('verify', status('needs-you', 'errors', time(455), { error: 'the worktree is not at the claimed head', count: 5 }), {
        ...claimed(307, 430),
        escalationRun: 'V07-02-verify',
        tickErrors: 5,
        lastError: 'the worktree is not at the claimed head',
      }),
    ],
    [
      'V08',
      'was closed over a dispute',
      freshWith('verify', status('needs-you', 'closed', time(458)), {
        ...disputed('V08', 308),
        closedFrom: status('needs-you', 'dispute', time(453), { findings: ['F2'], text: DISPUTE }),
      }),
    ],
  ]
}

function onMerge(id, pr, code, kind, data, fields = {}) {
  return freshWith('merge', status(kind, code, time(560), data), {
    attempts: attempts({ implement: 1, verify: 1 }),
    ...verifiedClaim(id, pr, 520),
    ...fields,
  })
}

function mergeRows() {
  return [
    [
      'M01',
      'is merged by the driver, approved before approvals had a channel',
      onMerge(
        'M01',
        401,
        'merge',
        'running',
        { sha: HEAD },
        {
          approved: { sha: HEAD, patchId: PATCH, at: time(530) },
          gate: gate('merge', 'merge', [], 559),
          trace: {
            comment: 9002,
            digest: 'e'.repeat(64),
            at: time(540),
            error: 'POST repos/example/widgets/issues/401/comments: HTTP 422: Validation Failed',
          },
        },
      ),
    ],
    [
      'M02',
      'waits for a dependency',
      onMerge(
        'M02',
        402,
        'dependencies',
        'waiting',
        { on: ['M13'] },
        { gate: gate('wait', 'deps-pending', ['dependencies not merged: M13'], 559) },
      ),
    ],
    [
      'M03',
      'waits for CI, by a verdict that kept no merge state, commit or time',
      onMerge(
        'M03',
        403,
        'ci',
        'waiting',
        { sha: HEAD, missing: [], pending: ['test'] },
        { gate: { action: 'wait', code: 'ci-pending', reasons: ['CI pending (missing: -; running: test)'] } },
      ),
    ],
    [
      'M04',
      'waits for a red base, by a verdict that kept no time',
      onMerge(
        'M04',
        404,
        'base-red',
        'waiting',
        { sha: BASE_SHA, failing: ['test'] },
        {
          gate: { action: 'wait', code: 'base-red', reasons: ['main is red: test'], mergeState: 'CLEAN', sha: HEAD },
        },
      ),
    ],
    ['M05', 'waits for a pending base', onMerge('M05', 405, 'base-pending', 'waiting', { sha: BASE_SHA })],
    [
      'M06',
      'waits for the gate, with a run left from an escalation it was retried from, and a label error',
      onMerge(
        'M06',
        406,
        'gate-pending',
        'waiting',
        {},
        {
          escalationRun: 'M06-01-implement',
          stageLabels: ['rollout:demo', 'rollout:merge'],
          stageLabelError: 'HTTP 403: Resource not accessible by integration',
        },
      ),
    ],
    [
      'M07',
      'waits for GitHub to compute mergeability, with a verification an older driver recorded with no patch',
      onMerge('M07', 407, 'mergeable-unknown', 'waiting', {}, { verified: { sha: HEAD, at: time(520) } }),
    ],
    [
      'M08',
      'waits on the merge state, with a verdict and no verdict list',
      onMerge(
        'M08',
        408,
        'github-merge-state',
        'waiting',
        { mergeState: 'BEHIND' },
        { verdicts: [], gate: gate('wait', 'github-merge-state', ['GitHub merge state is BEHIND'], 559, { mergeState: 'BEHIND' }) },
      ),
    ],
    ['M09', 'waits for code scanning', onMerge('M09', 409, 'code-scanning-pending', 'waiting', { sha: HEAD })],
    [
      'M10',
      'waits out the merge delay after an approval from the inbox that GitHub shows too',
      onMerge(
        'M10',
        410,
        'merge-delay',
        'waiting',
        { until: time(1010) },
        {
          author: MAINTAINER,
          approved: { sha: HEAD, at: time(555), patchId: PATCH, channel: 'inbox', by: MAINTAINER, review: 4242, reviewError: null },
        },
      ),
    ],
    [
      'M11',
      'is queued after another PR',
      onMerge('M11', 411, 'queued', 'waiting', { after: 401 }, { gate: gate('wait', 'queued', ['after PR #401'], 559, { after: 401 }) }),
    ],
    ['M12', 'waits while a review is in progress', onMerge('M12', 412, 'review-in-progress', 'waiting', { lastCommentAt: time(545) })],
    [
      'M13',
      'is held',
      onMerge(
        'M13',
        413,
        'held',
        'waiting',
        { scope: 'pr' },
        {
          hold: { at: time(550), by: 'maintainer', reason: 'release after the demo' },
          gate: gate('wait', 'held', ['held by maintainer: release after the demo (rollout release M13)'], 559),
        },
      ),
    ],
    [
      'M14',
      'needs an approval, with a patch first seen after the GitHub review',
      onMerge(
        'M14',
        414,
        'approve',
        'needs-you',
        {},
        {
          claimPatchId: PATCH,
          patchSinceId: PATCH,
          patchSince: time(640),
          notified: { approval: HEAD, gateChecks: { claimedAt: time(490), sha: HEAD, seen: ['ci', 'scope'] } },
        },
      ),
    ],
    [
      'M15',
      'waits for a GitHub review, with a patch first seen before it',
      onMerge(
        'M15',
        415,
        'review',
        'needs-you',
        { stale: false },
        {
          claimPatchId: PATCH,
          patchSinceId: PATCH,
          patchSince: time(480),
          approved: {
            sha: HEAD,
            at: time(530),
            patchId: PATCH,
            channel: 'inbox',
            by: MAINTAINER,
            review: null,
            reviewError: 'HTTP 422: cannot approve your own pull request',
          },
        },
      ),
    ],
    ['M16', 'has changes requested', onMerge('M16', 416, 'changes-requested', 'needs-you', {})],
    [
      'M17',
      'is ready to merge by hand',
      onMerge('M17', 417, 'merge-by-hand', 'needs-you', { mergeState: 'CLEAN' }, { gate: gate('ready', 'merge', [], 559) }),
    ],
    [
      'M18',
      'is blocked by GitHub',
      onMerge(
        'M18',
        418,
        'github-blocked',
        'needs-you',
        {},
        { gate: gate('wait', 'github-blocked', ['GitHub still blocks the merge'], 559, { mergeState: 'BLOCKED' }) },
      ),
    ],
    [
      'M19',
      'had its merge refused',
      onMerge(
        'M19',
        419,
        'merge-refused',
        'needs-you',
        { error: 'Base branch was modified' },
        { gate: gate('wait', 'merge-refused', ['Base branch was modified'], 559) },
      ),
    ],
    [
      'M20',
      'is blocked by the gate',
      onMerge(
        'M20',
        420,
        'gate-blocked',
        'needs-you',
        { gate: 'missing-label', reasons: ['PR lacks label rollout:demo'] },
        {
          gate: gate('block', 'missing-label', ['PR lacks label rollout:demo'], 559),
        },
      ),
    ],
    [
      'M21',
      'has new code scanning alerts',
      onMerge('M21', 421, 'code-scanning-alerts', 'needs-you', { alerts: ['CodeQL js/xss (medium) src/widgets/view.mjs:30'] }),
    ],
    [
      'M22',
      'stopped on repeated errors',
      onMerge(
        'M22',
        422,
        'errors',
        'needs-you',
        { error: 'gh: HTTP 502', count: 5 },
        { escalationRun: 'M22-02-verify', tickErrors: 5, lastError: 'gh: HTTP 502' },
      ),
    ],
    [
      'M23',
      'was closed while it waited for a stale review',
      onMerge('M23', 423, 'closed', 'needs-you', {}, { closedFrom: status('needs-you', 'review', time(555), { stale: true }) }),
    ],
  ]
}

function mergedRows() {
  return [
    [
      'D01',
      'was merged by the driver',
      freshWith('merged', null, {
        attempts: attempts({ implement: 1, verify: 1 }),
        pr: 501,
        author: AGENT,
        claimedSha: DEP_SHA,
        claimedAt: time(40),
        verified: { sha: DEP_SHA, patchId: 'patch-d01', at: time(60) },
        approved: { sha: DEP_SHA, at: time(62), patchId: 'patch-d01', channel: 'inbox', by: MAINTAINER, review: 4101, reviewError: null },
        gate: { action: 'merge', code: 'merge', reasons: [], mergeState: 'CLEAN', sha: DEP_SHA, at: time(70) },
        mergeSha: MERGE_SHA,
        merged: { by: 'driver', at: time(72), sha: MERGE_SHA, from: 'merge', verified: true },
        trace: { comment: 9001, digest: 'd'.repeat(64), at: time(73), error: null },
        costUsd: 3,
      }),
    ],
    [
      'D02',
      'was merged on GitHub while it was verified',
      freshWith('merged', null, {
        attempts: attempts({ implement: 1, verify: 1 }),
        pr: 502,
        author: AGENT,
        claimedSha: OTHER_DEP_SHA,
        claimedAt: time(45),
        mergeSha: OTHER_MERGE_SHA,
        merged: { by: 'github', at: time(80), sha: OTHER_MERGE_SHA, from: 'verify', verified: false },
      }),
    ],
    ['D03', 'was merged before merges had a record', freshWith('merged', null, { pr: 503, mergeSha: OLDER_MERGE_SHA })],
    ['D04', 'was merged with neither a record nor a merge commit', freshWith('merged', null, { pr: 504 })],
  ]
}

function freshWith(stage, entryStatus, fields = {}) {
  return { ...freshEntry(stage, entryStatus), ...fields }
}

// A run record as startRun and endRun write it. A run that has not ended has no end and no result.
function runRecord(name, { role, startedAt, endedAt = null, step = null, result = 'done', sha = HEAD }) {
  const record = {
    id: name.split('-')[0],
    role,
    step,
    reason: null,
    startedAt: time(startedAt),
    endedAt: null,
    effort: 'high',
    model: null,
    requestedModel: 'opus',
    resume: false,
    log: `logs/${name}.jsonl`,
    ok: null,
    result: null,
    costUsd: null,
    seconds: null,
    awakeSeconds: null,
    denials: null,
    stopped: false,
    error: null,
  }

  if (endedAt === null) {
    return [name, record]
  }

  const seconds = (endedAt - startedAt) * 60
  const ended = {
    endedAt: time(endedAt),
    ok: true,
    result,
    model: 'claude-opus',
    costUsd: 0.75,
    seconds,
    awakeSeconds: seconds,
    denials: 0,
    sha,
  }

  return [name, { ...record, ...ended }]
}

function mergeRuns(id) {
  return [
    runRecord(`${id}-01-implement`, { role: 'implement', startedAt: 470, endedAt: 488, result: 'READY' }),
    runRecord(`${id}-02-verify`, { role: 'verify', startedAt: 500, endedAt: id === 'M01' ? 520 : 515, result: 'PASS' }),
  ]
}

function ledgerRuns(mergeIds) {
  const runs = [
    runRecord('B01-01-brief-write', { role: 'brief', startedAt: 100, step: 'write' }),
    runRecord('B02-01-brief-write', { role: 'brief', startedAt: 100, endedAt: 110, step: 'write', result: 'written' }),
    runRecord('B02-01-brief-review', { role: 'brief', startedAt: 112, step: 'review' }),
    runRecord('B03-01-brief-write', { role: 'brief', startedAt: 100, endedAt: 110, step: 'write', result: 'written' }),
    runRecord('B03-01-brief-review', { role: 'brief', startedAt: 111, endedAt: 125, step: 'review', result: 'questions' }),
    runRecord('B03-02-delegate', { role: 'delegate', startedAt: 130 }),
    runRecord('B10-01-brief-write', { role: 'brief', startedAt: 150, endedAt: 160, step: 'write', result: 'written' }),
    runRecord('B10-01-brief-review', { role: 'brief', startedAt: 161, endedAt: 169, step: 'review', result: 'questions' }),
    runRecord('B11-01-brief-write', { role: 'brief', startedAt: 150, endedAt: 160, step: 'write', result: null }),
    runRecord('B11-02-brief-write', { role: 'brief', startedAt: 165, endedAt: 179, step: 'write', result: null }),
    runRecord('B12-01-brief-write', { role: 'brief', startedAt: 150, endedAt: 160, step: 'write', result: null }),
    runRecord('I01-01-implement', { role: 'implement', startedAt: 200 }),
    runRecord('I02-01-implement', { role: 'implement', startedAt: 200, endedAt: 240, result: 'BLOCKED' }),
    runRecord('I02-02-fix', { role: 'fix', startedAt: 260 }),
    runRecord('I03-01-implement', { role: 'implement', startedAt: 200, endedAt: 270, result: 'BLOCKED' }),
    runRecord('I03-02-delegate', { role: 'delegate', startedAt: 275 }),
    runRecord('I06-01-implement', { role: 'implement', startedAt: 200, endedAt: 280, result: 'READY' }),
    runRecord('I09-01-implement', { role: 'implement', startedAt: 300, endedAt: 340, result: 'BLOCKED' }),
    runRecord('I09-02-delegate', { role: 'delegate', startedAt: 342, endedAt: 351, result: 'escalate' }),
    runRecord('I10-01-implement', { role: 'implement', startedAt: 300, endedAt: 359, result: 'BLOCKED' }),
    runRecord('I11-05-fix', { role: 'fix', startedAt: 340, endedAt: 368, result: 'READY' }),
    runRecord('I12-01-implement', { role: 'implement', startedAt: 300, endedAt: 330, result: null }),
    runRecord('I13-01-implement', { role: 'implement', startedAt: 300, endedAt: 379, result: 'BLOCKED' }),
    runRecord('P09-01-implement', { role: 'implement', startedAt: 300, endedAt: 380, result: 'READY' }),
    runRecord('P10-01-implement', { role: 'implement', startedAt: 300, endedAt: 380, result: 'READY' }),
    runRecord('V01-01-implement', { role: 'implement', startedAt: 380, endedAt: 420, result: 'READY', sha: OLD_HEAD }),
    runRecord('V01-02-verify', { role: 'verify', startedAt: 425, endedAt: 440, result: 'FAIL', sha: OLD_HEAD }),
    runRecord('V01-03-fix', { role: 'fix', startedAt: 441, endedAt: 454, result: 'READY' }),
    runRecord('V01-04-verify', { role: 'verify', startedAt: 460 }),
    runRecord('V05-04-verify', { role: 'verify', startedAt: 440, endedAt: 452, result: 'FAIL' }),
    runRecord('V06-03-verify', { role: 'verify', startedAt: 440, endedAt: 453, result: null }),
    runRecord('V07-02-verify', { role: 'verify', startedAt: 440, endedAt: 450, result: null }),
    runRecord('V08-04-verify', { role: 'verify', startedAt: 440, endedAt: 452, result: 'FAIL' }),
    ...mergeIds.flatMap(mergeRuns),
    runRecord('D01-01-implement', { role: 'implement', startedAt: 10, endedAt: 35, result: 'READY', sha: DEP_SHA }),
    runRecord('D01-02-verify', { role: 'verify', startedAt: 45, endedAt: 58, result: 'PASS', sha: DEP_SHA }),
  ]

  return Object.fromEntries(runs)
}

// A start and a done event for every run, at the times the run records name, after the driver's start.
function runEvents(runs) {
  const events = [{ at: time(1), id: '-', kind: 'driver-start' }]

  for (const [run, record] of Object.entries(runs)) {
    events.push({
      at: record.startedAt,
      id: record.id,
      kind: `${record.role}-start`,
      run,
      log: record.log,
      step: record.step,
      effort: record.effort,
    })

    if (record.endedAt) {
      const done = {
        ok: record.ok,
        result: record.result,
        cost: record.costUsd,
        seconds: record.seconds,
        denials: record.denials,
        stopped: false,
        error: null,
      }

      events.push({ at: record.endedAt, id: record.id, kind: `${record.role}-done`, run, ...done })
    }
  }

  return events.sort((left, right) => Date.parse(left.at) - Date.parse(right.at))
}

// The rows' dependencies, so the rows show a dependency's stage.
const DEPS = { B04: ['I01', 'V01'], B05: ['M01', 'M02'], B06: ['P03'], I01: ['D01', 'D02'], I04: ['P06'], I05: ['V03'], M02: ['M13'] }

function manifestPr([id, title]) {
  const pr = {
    id,
    branch: `feat/${id.toLowerCase()}`,
    title: `feat: ${id} ${title}`,
    brief: `briefs/${id}.md`,
    effort: { implement: 'high', verify: 'high' },
    changeset: 'none',
  }

  return DEPS[id] ? { ...pr, deps: DEPS[id] } : pr
}

function briefText([id, title]) {
  return `# ${id}\n\nThe PR ${title}. Change only the widgets importer and its tests.\n`
}

export function versionThreeRows() {
  return [...briefRows(), ...implementRows(), ...preVerifyRows(), ...verifyRows(), ...mergeRows(), ...mergedRows()]
}

export function versionThreeLedger() {
  const rows = versionThreeRows()
  const mergeIds = rows.filter(([, , entry]) => entry.stage === 'merge').map(([id]) => id)

  return {
    version: 3,
    prs: Object.fromEntries(rows.map(([id, , entry]) => [id, entry])),
    runs: ledgerRuns(mergeIds),
    hold: null,
    githubUnavailable: null,
    lastMerge: { id: 'D01', sha: MERGE_SHA, at: time(72) },
  }
}

// The rollout directory, in a fresh temp dir. Its lock names this process, so the card sees a running driver.
export function versionThreeRollout() {
  const dir = mkdtempSync(join(tmpdir(), 'version-three-'))
  const rows = versionThreeRows()
  const ledger = versionThreeLedger()
  const manifest = {
    repo: {
      path: join(dir, 'repo'),
      github: 'example/widgets',
      requiredChecks: ['test'],
      maintainers: [MAINTAINER],
      agentToken: join(dir, 'agent-token'),
    },
    policy: { merge: 'human', approval: 'github', trace: 'comment', delegate: { maxPerPr: 2 } },
    gates: REVIEW_MANIFEST.gates,
    prs: rows.map(manifestPr),
  }

  makeRollout({ dir, prs: null, events: runEvents(ledger.runs), logs: null, heartbeat: null, manifest })
  mkdirSync(join(dir, 'briefs'))

  for (const row of rows) {
    if (row[2].stage !== 'brief') {
      writeFileSync(join(dir, 'briefs', `${row[0]}.md`), briefText(row))
    }
  }

  writeFileSync(join(dir, 'ledger.json'), `${JSON.stringify(ledger, null, 2)}\n`)

  return { dir, ledger }
}
