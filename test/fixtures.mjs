import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { parse, stringify } from 'yaml'
import { freshPr } from '../lib/ledger.mjs'
import { fromVersionThree, fromVersionTwo, versionTwoPr } from '../lib/migrations.ts'
import { matchKey } from '../lib/review.ts'
import { runRecords } from '../lib/runs.mjs'
import { ENTRY_MEMBERS } from './strict-entry.mjs'

// A synthetic rollout directory, in a fresh temp dir unless `dir` names one.
// Every part can be overridden, and null leaves the file out.

export const START = Date.parse('2026-09-01T10:00:00.000Z')

export function at(minutes) {
  return new Date(START + minutes * 60_000).toISOString()
}

const SHA = 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1'
const BASE_SHA = 'b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0'
const QUESTION = {
  kind: 'needs-decision',
  text: 'Keep the old flag?\nThe plan names both.',
  evidence: 'cli.mjs:12 still reads it.',
  run: 'A1-01-implement',
  delegate: null,
}

// The data each status code needs, as lib/state.ts types it, for every code of STAGE_STATUSES.
export const STATUS_SAMPLES = {
  'brief-write': { run: 'A1-01-brief-write' },
  'brief-review': { run: 'A1-01-brief-review' },
  implement: { run: 'A1-02-implement' },
  fix: { reason: 'ci-red', run: 'A1-03-fix' },
  delegate: { question: 'needs-decision', asked: null, run: 'A1-04-delegate' },
  commands: { sha: SHA },
  verify: { sha: SHA, run: 'A1-05-verify' },
  merge: { sha: SHA },
  slot: {},
  backoff: { until: at(30), failures: 2 },
  held: { scope: 'pr' },
  dependencies: { on: ['A2', 'A3'] },
  'dependencies-merge': {
    heads: [
      { id: 'A2', sha: SHA, patchId: null },
      { id: 'A3', sha: SHA, patchId: 'patch-a3' },
    ],
  },
  'outside-dependency': { on: ['B7'] },
  github: {},
  ci: { sha: SHA, missing: ['lint'], pending: ['test'] },
  'code-scanning-pending': { sha: SHA },
  'external-review': { sha: SHA },
  'base-red': { sha: BASE_SHA, failing: ['test', 'lint'] },
  'base-pending': { sha: BASE_SHA },
  'gate-pending': {},
  'mergeable-unknown': {},
  'github-merge-state': { mergeState: 'BEHIND' },
  'merge-delay': { until: at(95) },
  queued: { after: 12 },
  'review-in-progress': { lastCommentAt: at(70) },
  'brief-questions': { question: { ...QUESTION, kind: 'brief-questions', run: 'A1-01-brief-write' } },
  decision: { question: QUESTION },
  obstacle: { question: { ...QUESTION, kind: 'environment' } },
  dispute: { findings: ['F1', 'F2'], text: 'F2 is still open: the flag is not documented.', run: null, note: '' },
  'attempts-exhausted': { role: 'fix', limit: 3, run: null },
  errors: { error: 'gh pr view failed: HTTP 502', count: 5, run: null },
  closed: { from: null },
  'code-scanning-alerts': { alerts: ['js/sql-injection at lib/db.mjs:12'] },
  approve: {},
  review: { stale: false },
  'changes-requested': {},
  'merge-by-hand': { mergeState: 'CLEAN' },
  'github-blocked': {},
  'merge-refused': { error: 'Base branch was modified' },
  'gate-blocked': { gate: 'missing-label', reasons: ['the PR lacks the label rollout:demo'] },
}

export function sampleStatus(kind, code, since = at(60)) {
  return { kind, code, ...structuredClone(STATUS_SAMPLES[code]), since }
}

export function samplePrs() {
  const verdict = {
    verdict: 'PASS',
    sha: SHA,
    summary: 'Every checklist item holds.',
    checklist: [{ item: 'tests pass', status: 'pass', evidence: 'npm test: 12 pass' }],
    blocking: [],
    nonBlocking: [],
    at: at(80),
    run: 'A1-02-verify',
  }

  return {
    A1: {
      state: 'verified',
      attempts: { implement: 1, fix: 0, verify: 0, brief: 0 },
      pr: 11,
      author: 'demo-bot',
      claimedSha: SHA,
      verified: { sha: SHA, patchId: 'patch-a1', at: at(80) },
      approved: { sha: SHA, patchId: 'patch-a1', at: at(81) },
      gate: {
        action: 'wait',
        code: 'held',
        reasons: ['held by maintainer (rollout release A1)'],
        mergeState: 'CLEAN',
        sha: SHA,
        at: at(82),
      },
      verdict,
      verdicts: [verdict],
      held: { at: at(81) },
      costUsd: 6.25,
    },
    A2: {
      state: 'implementing',
      attempts: { implement: 1, fix: 0, verify: 0, brief: 1 },
      costUsd: 1.5,
    },
  }
}

// Sets the external review on, so the view shows a stored review. The check is not one of repo.requiredChecks.
export const REVIEW_MANIFEST = { gates: { verify: { externalFindings: { check: 'agent review' } } } }

function reviewFinding(severity, criterion, file, line, title, status) {
  return {
    severity,
    criterion,
    title,
    file,
    line,
    failureScenario: `When ${file} runs, ${title.toLowerCase()}.`,
    fix: `Change ${file} around line ${line}.`,
    status,
  }
}

// What the driver read of the review workflow's review.json for A1's claimed head, carried from an older commit.
// The findings are stored low, high, medium, so a test sees the view sort them.
export function sampleReview() {
  return {
    sha: SHA,
    at: at(78),
    run: 7,
    reusedFrom: '9f8e7d6c5b4a3928170f6e5d4c3b2a1908f7e6d5',
    skipped: null,
    findings: [
      reviewFinding('low', 'review.naming', 'src/orders/total.ts', 12, 'A flag named tmp', 'open'),
      reviewFinding('high', 'review.correctness', 'src/orders/total.ts', 42, 'The total ignores a refunded line', 'new'),
      reviewFinding('medium', 'review.errors', 'src/orders/load.ts', 7, 'A failed read is retried forever', 'new'),
    ],
    fixed: [reviewFinding('medium', 'review.correctness', 'src/orders/total.ts', 30, 'The discount is applied twice', null)],
    leftOut: 0,
    candidates: [],
  }
}

// sampleReview() as the merge gate read it at at(85), after A1's verification at at(80), so no verifier got it.
export function laterReview() {
  return { ...sampleReview(), at: at(85) }
}

// A1 after a verifier of its head got sampleReview()'s high finding as X1 and its medium one as X2. It confirmed X1, which
// became finding F1, and refuted X2. The fields go into an entry of samplePrs().
export function answeredReview() {
  const review = sampleReview()
  const [, high, medium] = review.findings
  const candidates = [
    { id: 'X1', key: matchKey(high) },
    { id: 'X2', key: matchKey(medium) },
  ]

  const external = [
    { ...high, ...candidates[0], result: 'confirmed', evidence: 'src/orders/total.ts:44 adds every line.' },
    { ...medium, ...candidates[1], result: 'refuted', evidence: 'src/orders/load.ts:9 caps the retries\nat three.' },
  ]

  const text = `External review finding (high, review.correctness) at src/orders/total.ts:42: ${high.title}.`
  const verdict = { ...samplePrs().A1.verdict, verdict: 'FAIL', blocking: [text], external }

  return {
    review: { ...review, candidates },
    verdict,
    verdicts: [verdict],
    findings: { at: at(80), items: [{ id: 'F1', text, answer: null, fromReview: candidates[0].key }] },
  }
}

const TRACE_FIRST = '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b'
const TRACE_HEAD = '4f1c2d3e5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d'

// A run record with the keys the ledger gives one, plus the commit a later driver stores on it.
function traceRun(run, fields) {
  return {
    id: 'A3',
    role: null,
    step: null,
    reason: null,
    startedAt: null,
    endedAt: null,
    effort: null,
    model: 'example-model-1',
    requestedModel: 'example-model-0',
    resume: false,
    log: `logs/${run}.jsonl`,
    ok: true,
    result: null,
    costUsd: null,
    seconds: null,
    awakeSeconds: null,
    denials: null,
    stopped: false,
    error: null,
    ...fields,
  }
}

// The records of examples/trace.json, out of time order, and one of another PR.
function traceRuns() {
  return {
    'A3-01-fix': traceRun('A3-01-fix', {
      role: 'fix',
      reason: 'verifier-findings',
      startedAt: '2026-12-01T09:25:00.000Z',
      endedAt: '2026-12-01T09:50:00.000Z',
      effort: 'xhigh',
      resume: true,
      result: 'READY',
      costUsd: 1.9,
      seconds: 1500,
      awakeSeconds: 1500,
      sha: TRACE_HEAD,
    }),
    'A3-01-implement': traceRun('A3-01-implement', {
      role: 'implement',
      startedAt: '2026-12-01T08:07:00.000Z',
      endedAt: '2026-12-01T08:55:00.000Z',
      effort: 'xhigh',
      result: 'READY',
      costUsd: 6.02,
      seconds: 2880,
      awakeSeconds: 2880,
      sha: TRACE_FIRST,
    }),
    'A1-01-implement': traceRun('A1-01-implement', {
      id: 'A1',
      role: 'implement',
      startedAt: '2026-12-01T08:30:00.000Z',
      endedAt: '2026-12-01T09:00:00.000Z',
      effort: 'xhigh',
      result: 'READY',
      costUsd: 3.5,
      seconds: 1800,
      awakeSeconds: 1800,
      sha: 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3',
    }),
    'A3-02-verify': traceRun('A3-02-verify', {
      role: 'verify',
      startedAt: '2026-12-01T10:18:00.000Z',
      endedAt: '2026-12-01T10:30:00.000Z',
      effort: 'high',
      result: 'PASS',
      costUsd: 0.9,
      seconds: 720,
      awakeSeconds: 720,
      sha: TRACE_HEAD,
    }),
    // The driver stores BRIEF as the result of a brief run. The example shows a brief run with no result.
    'A3-01-brief-write': traceRun('A3-01-brief-write', {
      role: 'brief',
      step: 'write',
      startedAt: '2026-12-01T08:00:00.000Z',
      endedAt: '2026-12-01T08:06:10.000Z',
      effort: 'high',
      result: null,
      costUsd: 1.12,
      seconds: 370,
      awakeSeconds: 370,
      sha: null,
    }),
    'A3-01-verify': traceRun('A3-01-verify', {
      role: 'verify',
      startedAt: '2026-12-01T09:10:00.000Z',
      endedAt: '2026-12-01T09:21:30.000Z',
      effort: 'high',
      result: 'FAIL',
      costUsd: 2.4,
      seconds: 690,
      awakeSeconds: 690,
      sha: TRACE_FIRST,
    }),
  }
}

// A3's two verdicts. The first confirmed X1 and refuted X2. The second re-checked X1's finding as F1. The prose in
// them is there so a test can show none of it reaches the trace.
function traceVerdicts() {
  const correctness = reviewFinding('high', 'review.correctness', 'src/orders/total.ts', 42, 'The total ignores a refunded line', 'new')
  const naming = reviewFinding('medium', 'review.naming', 'src/orders/total.ts', 12, 'A flag named tmp', 'new')
  const text = `External review finding (high, review.correctness) at src/orders/total.ts:42: ${correctness.title}.`
  const criterion = { id: 'tests-cover-the-change', level: 'required', text: 'Every changed module has a test that covers the change.' }
  const first = {
    verdict: 'FAIL',
    sha: TRACE_FIRST,
    summary: 'The order total still counts a line the customer got back.',
    checklist: [{ item: 'the total sums the lines of an order', status: 'pass', evidence: 'npm test: 48 pass, 0 fail' }],
    blocking: [text],
    nonBlocking: ['The helper that sums the lines could take them as a list.'],
    criteria: [{ ...criterion, result: 'pass', evidence: 'test/orders.test.mjs fails on the base and passes on this head.' }],
    external: [
      { ...correctness, id: 'X1', key: matchKey(correctness), result: 'confirmed', evidence: 'src/orders/total.ts:44 adds every line.' },
      { ...naming, id: 'X2', key: matchKey(naming), result: 'refuted', evidence: 'src/orders/total.ts:12 names the flag isRefund.' },
    ],
    recheck: [],
    at: '2026-12-01T09:21:30.000Z',
    run: 'A3-01-verify',
  }

  const second = {
    verdict: 'PASS',
    sha: TRACE_HEAD,
    summary: 'Every checklist item holds, and the total leaves out a line given back.',
    checklist: [{ item: 'the total sums the lines of an order', status: 'pass', evidence: 'npm test: 52 pass, 0 fail' }],
    blocking: [],
    nonBlocking: ['A comment above the sum could name the rule it follows.'],
    criteria: [{ ...criterion, result: 'pass', evidence: 'test/orders.test.mjs:30 covers a line given back.' }],
    external: [],
    recheck: [
      {
        id: 'F1',
        status: 'resolved',
        evidence: 'src/orders/total.ts:44 skips a line given back.',
        finding: text,
        answer: { outcome: 'fixed', action: 'Skipped the lines given back and added a test for them.' },
        fromReview: matchKey(correctness),
      },
    ],
    at: '2026-12-01T10:30:00.000Z',
    run: 'A3-02-verify',
  }

  return [first, second]
}

// The inputs of examples/trace.json: A3 waits out the merge delay after an approval from the inbox.
export function traceSample() {
  const [first, second] = traceVerdicts()
  const entry = {
    ...freshPr('merge', '2026-12-01T10:30:00.000Z'),
    status: { kind: 'waiting', code: 'merge-delay', since: '2026-12-01T10:40:00.000Z', until: '2026-12-01T10:45:00.000Z' },
    pr: 42,
    author: 'example-bot',
    claim: {
      sha: TRACE_HEAD,
      at: '2026-12-01T10:00:00.000Z',
      ciPendingSince: null,
      outOfScope: [],
      workflowFiles: [],
      criteria: null,
      commands: null,
      results: null,
    },
    costUsd: 12.34,
    attempts: { implement: 1, fix: 1, verify: 2, brief: 1 },
    verification: { sha: TRACE_HEAD, at: '2026-12-01T10:30:00.000Z', patchId: '9b2d4e1f', run: 'A3-02-verify' },
    verdicts: [first, second],
    // The verifier re-checked the finding as F1, so it was not a candidate again.
    review: {
      sha: TRACE_HEAD,
      at: '2026-12-01T10:05:00.000Z',
      run: 9100200300,
      reusedFrom: null,
      skipped: null,
      findings: [reviewFinding('high', 'review.correctness', 'src/orders/total.ts', 42, 'The total ignores a refunded line', 'open')],
      fixed: [],
      leftOut: 0,
      candidates: [],
    },
    approval: {
      patchId: '9b2d4e1f',
      sha: TRACE_HEAD,
      at: '2026-12-01T10:40:00.000Z',
      channel: 'inbox',
      by: 'octocat',
      review: 7700112233,
      reviewError: null,
    },
  }

  const manifest = {
    repo: { base: 'main', denylist: [] },
    policy: { merge: 'human', approval: 'inbox' },
    gates: { verify: { externalFindings: { check: 'agent review', artifact: 'review-{pr}', minSeverity: 'medium' } } },
  }

  return { manifest, id: 'A3', entry, runs: traceRuns(), now: '2026-12-01T10:42:07.000Z' }
}

export function sampleEvents() {
  return [
    { at: at(0), id: '-', kind: 'driver-start', prs: ['A1', 'A2', 'A3'], dryRun: false, merge: 'human', pid: 1 },
    { at: at(1), id: 'A2', kind: 'brief-start', effort: 'xhigh', log: 'logs/A2-01-brief-write.jsonl' },
    { at: at(20), id: 'A2', kind: 'brief-done', ok: true, cost: 1.5, seconds: 1140 },
    {
      at: at(21),
      id: 'A1',
      kind: 'implement-start',
      run: 'A1-01-implement',
      log: 'logs/A1-01-implement.jsonl',
      effort: 'high',
      resume: false,
    },
    {
      at: at(60),
      id: 'A1',
      kind: 'implement-done',
      run: 'A1-01-implement',
      ok: true,
      result: 'READY',
      cost: 4.25,
      seconds: 2340,
      denials: 1,
      stopped: false,
      error: null,
    },
    { at: at(61), id: 'A1', kind: 'verify-start', run: 'A1-02-verify', log: 'logs/A1-02-verify.jsonl', effort: 'high', resume: false },
    {
      at: at(80),
      id: 'A1',
      kind: 'verify-done',
      run: 'A1-02-verify',
      ok: true,
      result: 'PASS',
      cost: 2,
      seconds: 1140,
      denials: 0,
      stopped: false,
      error: null,
    },
    { at: at(81), id: 'A1', kind: 'held', state: 'verified', running: null },
    {
      at: at(82),
      id: 'A2',
      kind: 'implement-start',
      run: 'A2-01-implement',
      log: 'logs/A2-01-implement.jsonl',
      effort: 'high',
      resume: false,
    },
    // The driver is still appending this line.
    '{"at":"2026-09-01T11:23:00.000Z","id":"A2","ki',
  ]
}

// One stream-json agent log, as `claude -p --output-format stream-json` writes it.
export function sampleTranscript() {
  return [
    { type: 'system', subtype: 'init', model: 'opus', session_id: 'session-1' },
    {
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'Plan the work.' },
          { type: 'text', text: 'Reading the brief.' },
          { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'npm test' } },
        ],
      },
    },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'tests 12, pass 12' }] } },
    {
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 'tool-2', name: 'Bash', input: { command: 'gh pr merge 11' } },
          { type: 'tool_use', id: 'tool-3', name: 'Read', input: { file_path: 'README.md' } },
        ],
      },
    },
    {
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tool-2', is_error: true, content: 'rollout guard: the driver merges PRs' }],
      },
    },
    {
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tool-3',
            content: [
              { type: 'text', text: 'line one' },
              { type: 'image', source: { type: 'base64', data: '' } },
              { type: 'text', text: 'line two' },
            ],
          },
        ],
      },
    },
    { type: 'user', message: { content: 'a prompt as plain text' } },
    { type: 'rate_limit_event', status: 'allowed' },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      total_cost_usd: 4.25,
      duration_ms: 2_340_400,
      num_turns: 31,
      permission_denials: [{ tool_name: 'Bash' }],
      structured_output: { status: 'READY', pr: 11, headSha: SHA },
      result: 'Done.',
    },
  ]
}

// The log of a run killed before its result line. Its token usage is
// estimated at $2.67: $2.60 of Opus 5.5 and $0.07 of the Haiku subagent.
export function interruptedTranscript() {
  const usage = {
    input_tokens: 100000,
    cache_read_input_tokens: 1000000,
    cache_creation_input_tokens: 200000,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 200000 },
    output_tokens: 3,
  }

  const opus = (content) => ({ type: 'assistant', message: { id: 'msg-1', model: 'claude-opus-5-5', content, usage } })

  return [
    { type: 'system', subtype: 'init', model: 'claude-opus-5-5', session_id: 'session-2' },
    opus([{ type: 'text', text: 'a'.repeat(3978) }]),
    opus([{ type: 'tool_use', id: 'tool-9', name: 'Bash', input: { command: 'npm test' } }]),
    { type: 'system', subtype: 'thinking_tokens', estimated_tokens_delta: 9000 },
    { type: 'system', subtype: 'thinking_tokens', estimated_tokens_delta: 10000 },
    {
      type: 'assistant',
      parent_tool_use_id: 'tool-9',
      message: {
        id: 'msg-2',
        model: 'claude-haiku-4-5-20251001',
        content: [{ type: 'text', text: 'b'.repeat(400) }],
        usage: { input_tokens: 10000, cache_creation_input_tokens: 40000, output_tokens: 2000 },
      },
    },
    {
      type: 'assistant',
      message: {
        id: 'msg-3',
        model: '<synthetic>',
        content: [{ type: 'text', text: 'No response requested.' }],
        usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
      },
    },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-9', content: 'tests 3, pass 3' }] } },
    '{"type":"assistant","message":{"id":"msg-4"',
  ]
}

export function jsonLines(lines) {
  return lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n')
}

function sampleManifest(dir, policy) {
  const effort = { implement: 'high', verify: 'high' }
  const pr = (id, extra = {}) => ({
    id,
    branch: `feat/${id.toLowerCase()}`,
    title: `feat: ${id}`,
    brief: `briefs/${id}.md`,
    effort,
    changeset: 'none',
    ...extra,
  })

  return {
    rollout: 'demo',
    repo: { path: join(dir, 'repo'), github: 'example/widgets', requiredChecks: ['test'] },
    policy,
    briefing: { sources: [{ title: 'Plan', path: join(dir, 'plan.md'), kind: 'markdown' }] },
    prs: [pr('A1'), pr('A2', { deps: ['A1'] }), pr('A3')],
  }
}

// A legacy ledger is one a driver from before ledger versions wrote, with
// every entry over the version 2 defaults. Any other records the runs of the
// events, as the driver that holds the lock would, unless `runs` gives them.
// An entry with a stage is a version 4 entry over the fresh one of its stage.
// Any other names a version 2 state, and the steps from version 2 and 3 do the
// rest, as they would for an older ledger.
// An entry with a stage is a version 4 entry, so a version 3 or 2 name in it is a mistake of the test.
function versionFour(id, fields) {
  const unknown = Object.keys(fields).filter((member) => !ENTRY_MEMBERS.includes(member))

  if (unknown.length > 0) {
    throw new Error(`${id} has a stage, so it is a version 4 entry, and it holds ${unknown.join(', ')}`)
  }

  return { ...freshPr(fields.stage), ...fields }
}

function ledgerOf(options, entries) {
  if (options.legacy) {
    const prs = Object.entries(entries).map(([id, fields]) => [id, { ...versionTwoPr(), ...fields }])

    return { prs: Object.fromEntries(prs), paused: false }
  }

  const events = (options.events ?? []).filter((event) => typeof event !== 'string')
  const runs = options.runs ?? runRecords(events, { driverRunning: true })
  const migratedAt = new Date().toISOString()
  const context = (id) => ({ id, briefWritten: false, runs, events, at: migratedAt })
  const prs = Object.entries(entries).map(([id, fields]) => [
    id,
    fields.stage ? versionFour(id, fields) : fromVersionThree(fromVersionTwo({ ...versionTwoPr(), ...fields }, context(id)), { id, runs }),
  ])

  return { version: 4, prs: Object.fromEntries(prs), runs, hold: options.hold }
}

export function makeRollout(overrides = {}) {
  const options = {
    prs: samplePrs(),
    hold: null,
    legacy: false,
    runs: null,
    events: sampleEvents(),
    heartbeat: 'tick',
    lock: true,
    logs: { 'A1-01-implement': [...sampleTranscript(), '{"type":"assis'], 'A1-02-verify': sampleTranscript().slice(0, 1) },
    policy: {},
    manifest: {},
    dir: null,
    ...overrides,
  }

  const dir = options.dir ?? mkdtempSync(join(tmpdir(), 'rollout-'))

  mkdirSync(dir, { recursive: true })
  mkdirSync(join(dir, 'repo'))
  mkdirSync(join(dir, 'logs'))
  writeFileSync(join(dir, 'plan.md'), '# Plan\n')
  writeFileSync(join(dir, 'manifest.yaml'), stringify({ ...sampleManifest(dir, options.policy), ...options.manifest }))

  if (options.prs) {
    writeFileSync(join(dir, 'ledger.json'), JSON.stringify(ledgerOf(options, options.prs), null, 2))
  }

  if (options.events) {
    writeFileSync(join(dir, 'events.jsonl'), jsonLines(options.events))
  }

  if (options.heartbeat !== null) {
    writeFileSync(join(dir, 'heartbeat'), `${new Date().toISOString()} ${options.heartbeat}`.trim())
  }

  if (options.lock) {
    writeFileSync(join(dir, 'driver.lock'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
  }

  for (const [name, lines] of Object.entries(options.logs ?? {})) {
    writeFileSync(join(dir, 'logs', `${name}.jsonl`), jsonLines(lines))
  }

  return dir
}

// The raw manifest entry of the example service in docs/manifest.html and examples/manifest.yaml.
export function postgresService() {
  return {
    image: 'postgres:17-alpine',
    env: { POSTGRES_USER: 'app', POSTGRES_PASSWORD: 'app', POSTGRES_DB: 'app' },
    health: { command: 'pg_isready -h localhost -U app', intervalSeconds: 1, timeoutSeconds: 2, retries: 30 },
    startSeconds: 60,
    memory: '1g',
    cpus: 1,
    pidsLimit: 256,
  }
}

// A rollout under the Docker runtime with these services. ANTHROPIC_API_KEY in passEnv lets it load with no
// token file, and the pinned image keeps a test from asking the machine's claude for a version. `rollout`
// changes what makeRollout writes.
export function servicesRollout(services = { postgres: postgresService() }, sandbox = {}, rollout = {}) {
  const dir = makeRollout(rollout)
  const file = join(dir, 'manifest.yaml')
  const raw = parse(readFileSync(file, 'utf8'))
  const repo = { ...raw.repo, agentToken: join(dir, 'agent-token') }

  writeFileSync(
    file,
    stringify({
      ...raw,
      repo,
      sandbox: { runtime: 'docker', image: 'rollout-agent:test', passEnv: ['ANTHROPIC_API_KEY'], services, ...sandbox },
    }),
  )

  return dir
}

// The script never reads stdin: sh() leaves it open when it has no input,
// so a read would hang.
function fakeTool(tool) {
  return `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const tool = ${JSON.stringify(tool)}
const args = process.argv.slice(2)
const line = args.join(' ')
appendFileSync(join(__dirname, 'calls.jsonl'), JSON.stringify({ tool, args }) + '\\n')

const rules = JSON.parse(readFileSync(join(__dirname, 'rules.json'), 'utf8'))
const rule = rules.find((item) => item.tool === tool && line.includes(item.args ?? ''))

if (!rule) {
  process.stderr.write('fake ' + tool + ': no rule for ' + line + '\\n')
  process.exitCode = 1
} else {
  if (rule.stdout !== undefined) {
    process.stdout.write(typeof rule.stdout === 'string' ? rule.stdout : JSON.stringify(rule.stdout))
  }

  if (rule.stderr !== undefined) {
    process.stderr.write(rule.stderr)
  }

  if (rule.next !== undefined) {
    writeFileSync(join(__dirname, 'rules.json'), JSON.stringify(rule.next))
  }

  process.exitCode = rule.code ?? 0
}
`
}

function readCalls(bin) {
  const log = join(bin, 'calls.jsonl')

  if (!existsSync(log)) {
    return []
  }

  return readFileSync(log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

// A fake gh and git for a rollout made by makeRollout, first on the PATH of
// every manifest load, so a test never reaches the real tools or GitHub.
// Call it before loadManifest. A rule is { tool, args, stdout, stderr, code, next }:
// the first whose args the call's arguments contain answers it, and a call
// no rule matches fails. A rule with `next` puts those rules in place once it
// answers, so a call can change what later calls see, as a reset cleans the tree.
export function fakeTools(dir, rules = []) {
  const bin = join(dir, 'fake-bin')
  const file = join(dir, 'manifest.yaml')
  const manifest = parse(readFileSync(file, 'utf8'))

  mkdirSync(bin, { recursive: true })

  for (const tool of ['gh', 'git']) {
    writeFileSync(join(bin, tool), fakeTool(tool), { mode: 0o755 })
  }

  writeFileSync(file, stringify({ ...manifest, repo: { ...manifest.repo, pathPrepend: [bin] } }))

  function answer(next) {
    writeFileSync(join(bin, 'rules.json'), JSON.stringify(next))
  }

  answer(rules)

  return { answer, calls: () => readCalls(bin) }
}

// The docker client of the Docker runtime, without a daemon. run starts the
// argv after the image as a local process in its own group, in the -w
// directory and with the environment the entrypoint would give it. With
// --entrypoint X the argv is X and the words after the image. A run with
// -e ROLLOUT_HOLD=n holds its argv, as the entrypoint does, until exec touches
// the services' marker, and exits 70 after n seconds without it. exec test -e
// finds the marker of its hold once the container runs, or after the checks
// that holdingAfter names. run --detach
// records a service's container and starts nothing. stop, kill and rm --force
// signal the group of a run with --name. rm prints each name it removed, or
// says there is no such container and exits 0, as Docker 20.10 to 29.0 do.
// A service that stays survives rm, which writes Docker's error for it and
// exits 1 once it has removed the other names. inspect answers by --format:
// {{json .State}} with the state, which alone counts an inspection, {{.Id}}
// with the hex sha256 of the name, {{json .HostConfig.NetworkMode}} with a
// JSON string, container:<id> of the --network a service shares by default,
// and {{json .Mounts}} with a service's mounts, [] by default. image inspect
// answers {{.Id}}, {{json .Config.Labels}} and {{json .Config.Volumes}}.
// The answers come from docker.json: the server version, null for a daemon
// that does not answer, the images that exist with their labels and volumes,
// how each service behaves, keyed by its rollout.service label, and how a
// held run ends. With no daemon, every answer but a run without --detach,
// stop, kill, build and the id of an image fails.
// What the fake writes itself is one file per container under containers/:
// <name>.pid of a running process, <name>.ready of its marker, <name>.checks
// of how often its hold was checked, and <name>.json of a service or a seeded
// container, with its labels and how often it was inspected. Every call is
// recorded like a fakeTools call.
const FAKE_DOCKER = `#!/usr/bin/env node
const { spawn } = require('node:child_process')
const { createHash } = require('node:crypto')
const { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { constants } = require('node:os')
const { join } = require('node:path')

const VALUE_FLAGS = [
  '--name',
  '-v',
  '-e',
  '-w',
  '--memory',
  '--cpus',
  '--pids-limit',
  '--cap-add',
  '--cap-drop',
  '--security-opt',
  '--pull',
  '--entrypoint',
  '--network',
  '--label',
  '--health-cmd',
  '--health-interval',
  '--health-timeout',
  '--health-retries',
]

const MARKER = '/run/rollout/services-ready'
const HOLD_MARKER = '/run/rollout/holding'

// The entrypoint's hold, run as sh -c HOLD hold <marker> <seconds> <argv>. It execs the argv, so the pid stays the group's.
const HOLD =
  'ready=$1 seconds=$2; shift 2; deadline=$(($(date +%s) + seconds)); while [ ! -e "$ready" ]; do if [ "$(date +%s)" -gt "$deadline" ]; then echo "entrypoint: the services were not ready after $seconds s" >&2; exit 70; fi; sleep 0.1; done; exec "$@"'

const containers = join(__dirname, 'containers')
const state = JSON.parse(readFileSync(join(__dirname, 'docker.json'), 'utf8'))
const [command, ...rest] = process.argv.slice(2)

appendFileSync(join(__dirname, 'calls.jsonl'), JSON.stringify({ tool: 'docker', args: process.argv.slice(2) }) + '\\n')

function pidFile(name) {
  return join(containers, name + '.pid')
}

function readyFile(name) {
  return join(containers, name + '.ready')
}

function checksFile(name) {
  return join(containers, name + '.checks')
}

function recordFile(name) {
  return join(containers, name + '.json')
}

function readRecord(name) {
  return JSON.parse(readFileSync(recordFile(name), 'utf8'))
}

function known(name) {
  return existsSync(pidFile(name)) || existsSync(recordFile(name))
}

function noSuchContainer(name) {
  process.stderr.write('Error response from daemon: No such container: ' + name + '\\n')
}

// Writes the error of a daemon that does not answer, if it does not.
function daemonDown() {
  if (state.server !== null) {
    return false
  }

  process.stderr.write('Cannot connect to the Docker daemon\\n')
  process.exitCode = 1

  return true
}

function serviceOf(labels) {
  return state.services[labels['rollout.service']] ?? {}
}

function containerPid(name) {
  if (!existsSync(pidFile(name))) {
    process.stderr.write('fake docker: no container ' + name + '\\n')
    process.exit(1)
  }

  return Number(readFileSync(pidFile(name), 'utf8'))
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal)

    return true
  } catch {
    return false
  }
}

function parseRun(words) {
  const container = { name: null, entrypoint: null, volumes: [], env: [], labels: {}, network: null, detach: false, workdir: process.cwd() }
  let i = 0

  while (i < words.length && words[i].startsWith('-')) {
    const flag = words[i]

    if (!VALUE_FLAGS.includes(flag)) {
      container.detach = container.detach || flag === '--detach'
      i += 1
      continue
    }

    const value = words[i + 1]

    if (flag === '--name') {
      container.name = value
    } else if (flag === '--entrypoint') {
      container.entrypoint = value
    } else if (flag === '-v') {
      container.volumes.push(value)
    } else if (flag === '-e') {
      container.env.push(value)
    } else if (flag === '-w') {
      container.workdir = value
    } else if (flag === '--label') {
      container.labels[value.slice(0, value.indexOf('='))] = value.slice(value.indexOf('=') + 1)
    } else if (flag === '--network') {
      container.network = value
    }

    i += 2
  }

  const argv = words.slice(i + 1)

  return { ...container, image: words[i], argv: container.entrypoint ? [container.entrypoint, ...argv] : argv }
}

// Only the names ROLLOUT_ENV lists, as the entrypoint passes them on, plus HOME and a PATH without node.
function childEnv(container) {
  const given = new Map()

  for (const entry of container.env) {
    const equals = entry.indexOf('=')

    if (equals !== -1) {
      given.set(entry.slice(0, equals), entry.slice(equals + 1))
    } else if (process.env[entry] !== undefined) {
      given.set(entry, process.env[entry])
    }
  }

  const env = {}

  for (const name of (given.get('ROLLOUT_ENV') ?? '').split(' ').filter(Boolean)) {
    if (given.has(name)) {
      env[name] = given.get(name)
    }
  }

  const home = container.volumes.map((volume) => volume.split(':')).find((parts) => parts[1] === '/home/agent')

  env.HOME = home ? home[0] : ''
  env.PATH = __dirname + ':/usr/bin:/bin'

  return env
}

// The seconds of -e ROLLOUT_HOLD=n, or null.
function holdOf(container) {
  const entry = container.env.find((item) => item.startsWith('ROLLOUT_HOLD='))

  return entry === undefined ? null : entry.slice('ROLLOUT_HOLD='.length)
}

function argvOf(container) {
  const hold = holdOf(container)

  if (hold === null) {
    return container.argv
  }

  return ['sh', '-c', HOLD, 'hold', readyFile(container.name), hold, ...container.argv]
}

function runProcess(container) {
  // As docker run does when it cannot create the container: nothing starts.
  if (holdOf(container) !== null && state.held) {
    process.stderr.write(state.held.stderr ?? '')
    process.exitCode = state.held.code

    return
  }

  const [program, ...args] = argvOf(container)
  const child = spawn(program, args, { cwd: container.workdir, env: childEnv(container), stdio: 'inherit', detached: true })

  mkdirSync(containers, { recursive: true })

  if (child.pid && container.name) {
    writeFileSync(pidFile(container.name), String(child.pid))
  }

  child.on('error', (error) => {
    process.stderr.write('fake docker: ' + error.message + '\\n')
    process.exit(127)
  })

  // The container ends with its first process, and everything it started goes with it.
  child.on('exit', (code, signal) => {
    signalGroup(child.pid, 'SIGKILL')

    if (container.name) {
      rmSync(pidFile(container.name), { force: true })
      rmSync(readyFile(container.name), { force: true })
      rmSync(checksFile(container.name), { force: true })
    }

    process.exit(code ?? 128 + constants.signals[signal])
  })
}

// A service's container runs nothing. inspect, logs and rm answer for it from its record.
function runService(container) {
  const service = serviceOf(container.labels)

  if (daemonDown()) {
    return
  }

  if (service.run) {
    process.stderr.write(service.run.stderr ?? '')
    process.exitCode = service.run.code

    return
  }

  const record = { name: container.name, labels: container.labels, network: container.network, inspections: 0 }

  mkdirSync(containers, { recursive: true })
  writeFileSync(recordFile(container.name), JSON.stringify(record))
  process.stdout.write(container.name + '\\n')
}

function run() {
  const container = parseRun(rest)

  if (container.detach) {
    runService(container)
  } else {
    runProcess(container)
  }
}

function healthOf(service, inspections) {
  if (service.healthyAfter === undefined) {
    return service.health ?? 'healthy'
  }

  return inspections > service.healthyAfter ? 'healthy' : 'starting'
}

// Each inspect of a service counts, so it can get healthy after a number of them.
function stateOf(name) {
  if (existsSync(pidFile(name))) {
    return { Status: 'running', Running: true, ExitCode: 0 }
  }

  const record = readRecord(name)
  const service = serviceOf(record.labels)

  record.inspections += 1
  writeFileSync(recordFile(name), JSON.stringify(record))

  if (service.exitCode !== undefined) {
    return { Status: 'exited', Running: false, ExitCode: service.exitCode }
  }

  return { Status: 'running', Running: true, ExitCode: 0, Health: { Status: healthOf(service, record.inspections) } }
}

function idOf(name) {
  return createHash('sha256').update(name).digest('hex')
}

function behaviourOf(name) {
  return existsSync(recordFile(name)) ? serviceOf(readRecord(name).labels) : {}
}

// Docker shows the container whose network a service shares by its id.
function networkModeOf(name) {
  const { networkMode } = behaviourOf(name)

  if (typeof networkMode === 'string') {
    return networkMode
  }

  const network = (existsSync(recordFile(name)) ? readRecord(name).network : null) ?? 'default'

  return network.startsWith('container:') ? 'container:' + idOf(network.slice('container:'.length)) : network
}

const INSPECT_FORMATS = {
  '{{json .State}}': (name) => JSON.stringify(stateOf(name)),
  '{{.Id}}': idOf,
  '{{json .HostConfig.NetworkMode}}': (name) => JSON.stringify(networkModeOf(name)),
  '{{json .Mounts}}': (name) => JSON.stringify(behaviourOf(name).mounts ?? []),
}

function inspect() {
  const name = rest[rest.length - 1]
  const format = rest[rest.indexOf('--format') + 1]

  if (daemonDown()) {
    return
  }

  if (!known(name)) {
    process.stderr.write('Error: No such object: ' + name + '\\n')
    process.exitCode = 1
  } else if (Object.hasOwn(INSPECT_FORMATS, format)) {
    process.stdout.write(INSPECT_FORMATS[format](name) + '\\n')
  } else {
    process.stderr.write('fake docker: no fake for inspect --format ' + format + '\\n')
    process.exitCode = 1
  }
}

// The entrypoint creates the marker of its hold once the firewall is set. Each check of a running container
// counts, so the marker can appear after a number of them.
function holding(name) {
  const checks = existsSync(checksFile(name)) ? Number(readFileSync(checksFile(name), 'utf8')) + 1 : 1

  writeFileSync(checksFile(name), String(checks))

  return checks > state.holdingAfter
}

function exec() {
  const [name, ...words] = rest
  const asked = words.join(' ')

  if (daemonDown()) {
    return
  }

  if (asked !== 'touch ' + MARKER && asked !== 'test -e ' + HOLD_MARKER) {
    process.stderr.write('fake docker: no fake for exec ' + asked + '\\n')
    process.exitCode = 1
  } else if (!existsSync(pidFile(name))) {
    noSuchContainer(name)
    process.exitCode = 1
  } else if (asked === 'touch ' + MARKER) {
    writeFileSync(readyFile(name), '')
  } else if (!holding(name)) {
    process.exitCode = 1
  }
}

function logs() {
  const name = rest[rest.length - 1]

  if (daemonDown()) {
    return
  }

  if (existsSync(recordFile(name))) {
    process.stdout.write(serviceOf(readRecord(name).labels).log ?? '')
  } else {
    noSuchContainer(name)
    process.exitCode = 1
  }
}

// Only a label filter, and names where Docker prints ids.
function ps() {
  const [, key, value] = rest[rest.indexOf('--filter') + 1].match(/^label=([^=]+)=(.*)$/)

  if (daemonDown()) {
    return
  }

  const records = existsSync(containers) ? readdirSync(containers).filter((file) => file.endsWith('.json')) : []
  const names = records.map((file) => file.slice(0, -'.json'.length)).sort()

  for (const name of names.filter((item) => readRecord(item).labels[key] === value)) {
    process.stdout.write(name + '\\n')
  }
}

function stop() {
  const seconds = rest[0] === '-t' ? Number(rest[1]) : 10
  const pid = containerPid(rest[rest.length - 1])
  const deadline = Date.now() + seconds * 1000

  signalGroup(pid, 'SIGTERM')

  const timer = setInterval(() => {
    if (!signalGroup(pid, 0)) {
      clearInterval(timer)
    } else if (Date.now() > deadline) {
      signalGroup(pid, 'SIGKILL')
    }
  }, 25)
}

function kill() {
  const named = rest.indexOf('--signal')

  signalGroup(containerPid(rest[rest.length - 1]), named === -1 ? 'SIGKILL' : rest[named + 1])
}

function version() {
  if (!daemonDown()) {
    process.stdout.write(state.server + '\\n')
  }
}

function remove() {
  if (daemonDown()) {
    return
  }

  for (const name of rest.filter((word) => !word.startsWith('-'))) {
    if (existsSync(pidFile(name))) {
      signalGroup(Number(readFileSync(pidFile(name), 'utf8')), 'SIGKILL')
      rmSync(pidFile(name), { force: true })
      rmSync(readyFile(name), { force: true })
      rmSync(checksFile(name), { force: true })
      process.stdout.write(name + '\\n')
    } else if (existsSync(recordFile(name)) && behaviourOf(name).stays) {
      process.stderr.write('Error response from daemon: cannot remove container "/' + name + '": could not kill container: permission denied\\n')
      process.exitCode = 1
    } else if (existsSync(recordFile(name))) {
      rmSync(recordFile(name), { force: true })
      process.stdout.write(name + '\\n')
    } else {
      noSuchContainer(name)
    }
  }
}

// Label values are strings in Docker, and an image without labels has null.
function labelsOf(tag) {
  const labels = state.labels[tag]

  return labels ? Object.fromEntries(Object.entries(labels).map(([key, value]) => [key, String(value)])) : null
}

function inspectImage() {
  const tag = rest[rest.length - 1]
  const labels = rest.includes('{{json .Config.Labels}}')
  const volumes = rest.includes('{{json .Config.Volumes}}')

  if ((labels || volumes) && daemonDown()) {
    return
  }

  if (!state.images.includes(tag)) {
    process.stderr.write('Error: No such image: ' + tag + '\\n')
    process.exitCode = 1
  } else if (labels) {
    process.stdout.write(JSON.stringify(labelsOf(tag)) + '\\n')
  } else if (volumes) {
    process.stdout.write(JSON.stringify(state.volumes[tag] ?? null) + '\\n')
  } else {
    process.stdout.write('sha256:' + '0'.repeat(64) + '\\n')
  }
}

if (command === 'run') {
  run()
} else if (command === 'version') {
  version()
} else if (command === 'image' && rest[0] === 'inspect') {
  inspectImage()
} else if (command === 'inspect') {
  inspect()
} else if (command === 'exec') {
  exec()
} else if (command === 'logs') {
  logs()
} else if (command === 'ps') {
  ps()
} else if (command === 'stop') {
  stop()
} else if (command === 'kill') {
  kill()
} else if (command === 'rm' && rest[0] === '--force') {
  remove()
} else if (command !== 'build') {
  process.stderr.write('fake docker: no fake for ' + command + '\\n')
  process.exitCode = 1
}
`

// A fake docker for the Docker runtime, in <dir>/fake-bin. With a
// manifest.yaml in dir, the bin goes first on repo.pathPrepend. A fake claude
// or command that runs inside must be a #!/bin/sh script in the bin, because
// node is not on the PATH a container gets. `state` and setState are the
// daemon's answers, { server, images, labels, volumes, services, held, holdingAfter }:
// - labels maps an image to its labels, which image inspect prints as strings.
// - volumes maps an image to its .Config.Volumes, null by default.
// - services maps a service name to how its container behaves. health is
//   healthy (the default), starting or unhealthy. healthyAfter k reads
//   starting for the first k inspections, then healthy. exitCode n reads as
//   ended with n. log is what docker logs prints. run { code, stderr } fails
//   its docker run --detach. networkMode, a string, replaces the network mode
//   inspect shows. mounts is what inspect shows as its .Mounts. stays: true
//   keeps it through rm.
// - held { code, stderr } ends every held run before its marker, as docker run
//   does when it cannot create the container.
// - holdingAfter k: the first k checks of a running container find no marker
//   of its hold, as while its entrypoint still sets the firewall. 0 by default.
// seed adds a container with labels, as a run of an earlier driver left it,
// and containers lists the names of every container the fake knows.
export function fakeDocker(dir, state = {}) {
  const bin = join(dir, 'fake-bin')
  const file = join(dir, 'manifest.yaml')
  const records = join(bin, 'containers')

  function setState(next) {
    const answers = { server: '27.3.1', images: [], labels: {}, volumes: {}, services: {}, held: null, holdingAfter: 0, ...next }

    writeFileSync(join(bin, 'docker.json'), JSON.stringify(answers))
  }

  function seed(name, labels) {
    mkdirSync(records, { recursive: true })
    writeFileSync(join(records, `${name}.json`), JSON.stringify({ name, labels, network: null, inspections: 0 }))
  }

  // A marker alone is no container.
  function containers() {
    const files = existsSync(records) ? readdirSync(records) : []
    const names = files.filter((name) => /\.(pid|json)$/.test(name)).map((name) => name.replace(/\.(pid|json)$/, ''))

    return [...new Set(names)].sort()
  }

  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 })
  setState(state)

  if (existsSync(file)) {
    prependBin(file, bin)
  }

  return { bin, calls: () => readCalls(bin), setState, seed, containers }
}

// Puts bin first on repo.pathPrepend of the manifest file, once, and returns
// the manifest as it was read.
function prependBin(file, bin) {
  const manifest = parse(readFileSync(file, 'utf8'))
  const pathPrepend = manifest.repo.pathPrepend ?? []

  if (!pathPrepend.includes(bin)) {
    writeFileSync(file, stringify({ ...manifest, repo: { ...manifest.repo, pathPrepend: [bin, ...pathPrepend] } }))
  }

  return manifest
}

const NULL_BODY_STATUSES = [204, 205, 304]

// A string body is text, a Uint8Array (a Buffer included) a zip archive's
// bytes, anything else JSON. Route headers win.
function respond(status, body, headers) {
  if (body === undefined || NULL_BODY_STATUSES.includes(status)) {
    return new Response(null, { status, headers })
  }

  if (body instanceof Uint8Array) {
    return new Response(body, { status, headers: { 'content-type': 'application/zip', ...headers } })
  }

  if (typeof body === 'string') {
    return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } })
  }

  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } })
}

// The slice of a list answer that the request's page and per_page ask for,
// with GitHub's default of 30 per page.
function servedPage(route, url) {
  const list = Array.isArray(route.body) ? route.body : route.body?.[route.items]

  if (!Array.isArray(list) || (!Array.isArray(route.body) && !route.items)) {
    return { body: route.body, link: null }
  }

  const perPage = Number(url.searchParams.get('per_page') ?? 30)
  const page = Number(url.searchParams.get('page') ?? 1)
  const items = list.slice((page - 1) * perPage, page * perPage)
  const next = new URL(url)

  next.searchParams.set('page', String(page + 1))

  return {
    body: Array.isArray(route.body) ? items : { ...route.body, [route.items]: items },
    link: list.length > page * perPage ? `<${next.href}>; rel="next"` : null,
  }
}

function etagOf(body) {
  const content = typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body ?? null)

  return `"${createHash('sha256').update(content).digest('hex').slice(0, 32)}"`
}

// How undici's fetch rejects when the connection fails.
function connectionError(code) {
  const cause = new Error(`read ${code}`)
  cause.code = code

  return new TypeError('fetch failed', { cause })
}

function hanging(signal) {
  return new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
}

function routeMatches(route, method, path, query) {
  const entries = Object.entries(route.query ?? {})

  return (route.method ?? 'GET') === method && route.path === path && entries.every(([name, value]) => query[name] === String(value))
}

// A GitHub for setFetch in lib/github.mjs, so a test never reaches the real
// one. A route is { method, path, query, status, body, headers, items,
// error, hang }, and the first whose method and path equal the request's,
// and whose query entries all equal the request's, answers. An array body,
// or the array under `items` of an object body, comes in pages with a Link
// header. Every 200 GET carries an ETag and answers 304 when it comes back
// in If-None-Match. `error: 'ECONNRESET'` rejects the way undici does, and
// `hang` answers never and rejects on the request's abort. A request no route
// matches gets a 400, which means nothing to the driver, so a test's mistake
// never passes for an unknown PR, a missing code scanning or an outage.
export function fakeGitHub(routes = []) {
  let current = routes
  const log = []

  function answer(next) {
    current = next
  }

  function requests() {
    return log
  }

  async function fetch(input, init = {}) {
    const url = new URL(String(input))
    const method = init.method ?? 'GET'
    const path = url.pathname.slice(1)
    const query = Object.fromEntries(url.searchParams)
    const headers = Object.fromEntries(new Headers(init.headers))
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null
    const record = { method, url: url.href, path, query, headers, body, status: null }
    const route = current.find((candidate) => routeMatches(candidate, method, path, query))

    log.push(record)

    if (!route) {
      record.status = 400

      return respond(400, { message: `fake GitHub: no route for ${method} ${path}` })
    }

    if (route.error) {
      throw connectionError(route.error)
    }

    if (route.hang) {
      return hanging(init.signal)
    }

    const status = route.status ?? 200
    const served = servedPage(route, url)
    const answerHeaders = { ...route.headers }

    if (served.link) {
      answerHeaders.link = served.link
    }

    if (method === 'GET' && status === 200) {
      answerHeaders.etag = etagOf(served.body)

      if (headers['if-none-match'] === answerHeaders.etag) {
        record.status = 304

        return new Response(null, { status: 304 })
      }
    }

    record.status = status

    return respond(status, served.body, answerHeaders)
  }

  return { fetch, answer, requests }
}

const ZIP_METHODS = { stored: 0, deflated: 8 }
const STREAMED_FLAG = 0x08

function zipHeader(fields) {
  const header = Buffer.alloc(fields.reduce((length, [, , size]) => length + size, 0))
  let offset = 0

  for (const [, value, size] of fields) {
    if (size === 2) {
      header.writeUInt16LE(value, offset)
    } else {
      header.writeUInt32LE(value, offset)
    }

    offset += size
  }

  return header
}

// A zip archive for lib/zip.ts. An entry is { name, data, method = 'deflated',
// size, crc }, where data is a string or bytes and a number for method is
// written as it is, with the data stored. size and crc override the
// uncompressed size and the CRC-32 the headers give, to build a header that
// lies. Streamed, as a zip written as a stream is, each local header sets
// flag bit 3 with zero sizes and CRC-32, and a data descriptor follows the data.
export function zipArchive(entries, { streamed = true } = {}) {
  const parts = []
  const directory = []
  let offset = 0

  for (const { name, data, method = 'deflated', size, crc } of entries) {
    const nameBytes = Buffer.from(name)
    const content = Buffer.from(data)
    const body = method === 'deflated' ? deflateRawSync(content) : content
    const code = typeof method === 'number' ? method : ZIP_METHODS[method]
    const declared = { crc: crc ?? crc32(content), compressed: body.length, size: size ?? content.length }
    const flags = streamed ? STREAMED_FLAG : 0
    const inLocal = streamed ? { crc: 0, compressed: 0, size: 0 } : declared

    const local = zipHeader([
      ['signature', 0x04034b50, 4],
      ['version', 20, 2],
      ['flags', flags, 2],
      ['method', code, 2],
      ['time', 0, 2],
      ['date', 0, 2],
      ['crc', inLocal.crc, 4],
      ['compressed', inLocal.compressed, 4],
      ['size', inLocal.size, 4],
      ['name length', nameBytes.length, 2],
      ['extra length', 0, 2],
    ])

    const descriptor = streamed
      ? zipHeader([
          ['signature', 0x08074b50, 4],
          ['crc', declared.crc, 4],
          ['compressed', declared.compressed, 4],
          ['size', declared.size, 4],
        ])
      : Buffer.alloc(0)

    const central = zipHeader([
      ['signature', 0x02014b50, 4],
      ['made by', 20, 2],
      ['version', 20, 2],
      ['flags', flags, 2],
      ['method', code, 2],
      ['time', 0, 2],
      ['date', 0, 2],
      ['crc', declared.crc, 4],
      ['compressed', declared.compressed, 4],
      ['size', declared.size, 4],
      ['name length', nameBytes.length, 2],
      ['extra length', 0, 2],
      ['comment length', 0, 2],
      ['disk', 0, 2],
      ['internal attributes', 0, 2],
      ['external attributes', 0, 4],
      ['local offset', offset, 4],
    ])

    parts.push(local, nameBytes, body, descriptor)
    directory.push(central, nameBytes)
    offset += local.length + nameBytes.length + body.length + descriptor.length
  }

  const centralDirectory = Buffer.concat(directory)

  const end = zipHeader([
    ['signature', 0x06054b50, 4],
    ['disk', 0, 2],
    ['directory disk', 0, 2],
    ['entries on disk', entries.length, 2],
    ['entries', entries.length, 2],
    ['directory size', centralDirectory.length, 4],
    ['directory offset', offset, 4],
    ['comment length', 0, 2],
  ])

  return Buffer.concat([...parts, centralDirectory, end])
}

// The gh of fakeGitHubRepo, for `pr merge` alone. It squashes the PR head onto
// the base of the bare origin that github.json names, and fails for a PR that
// is not open, a head that moved or a head without the base tip. Every call is
// recorded like a fakeTools call.
const FAKE_GH = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process')
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const IDENTITY = {
  GIT_AUTHOR_NAME: 'Fake GitHub',
  GIT_AUTHOR_EMAIL: 'merge@example.com',
  GIT_COMMITTER_NAME: 'Fake GitHub',
  GIT_COMMITTER_EMAIL: 'merge@example.com',
}

const VALUE_FLAGS = ['--match-head-commit', '--subject', '--body']
const args = process.argv.slice(2)
const file = join(__dirname, 'github.json')

appendFileSync(join(__dirname, 'calls.jsonl'), JSON.stringify({ tool: 'gh', args }) + '\\n')

function fail(message) {
  process.stderr.write(message + '\\n')
  process.exit(1)
}

function git(state, words) {
  return execFileSync('git', ['-C', state.origin, ...words], { encoding: 'utf8', env: { ...process.env, ...IDENTITY } }).trim()
}

function succeeds(state, words) {
  try {
    git(state, words)

    return true
  } catch {
    return false
  }
}

function refSha(state, ref) {
  try {
    return git(state, ['rev-parse', '--verify', '--quiet', ref])
  } catch {
    return null
  }
}

// --squash and a value for each of VALUE_FLAGS, or null for anything else.
function mergeOptions(words) {
  const options = { squash: false }

  for (let i = 0; i < words.length; i += 1) {
    if (words[i] === '--squash') {
      options.squash = true
    } else if (VALUE_FLAGS.includes(words[i]) && i + 1 < words.length) {
      options[words[i].slice(2)] = words[i + 1]
      i += 1
    } else {
      return null
    }
  }

  const complete = options.squash && VALUE_FLAGS.every((flag) => options[flag.slice(2)] !== undefined)

  return complete ? options : null
}

function merge(number, options) {
  const state = JSON.parse(readFileSync(file, 'utf8'))
  const pr = state.prs.find((item) => item.number === number)

  if (!pr || pr.merged) {
    fail('fake gh: pull request #' + number + ' is not open')
  }

  const head = refSha(state, 'refs/heads/' + pr.branch)

  if (head !== options['match-head-commit']) {
    fail('GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)')
  }

  const tip = refSha(state, 'refs/heads/' + state.base)

  // The head's tree on a base it does not contain would drop the base's newer changes.
  if (!succeeds(state, ['merge-base', '--is-ancestor', tip, head])) {
    fail('Pull request is not mergeable')
  }

  const sha = git(state, ['commit-tree', head + '^{tree}', '-p', tip, '-m', options.subject])

  git(state, ['update-ref', 'refs/heads/' + state.base, sha, tip])
  pr.merged = { sha, head, at: new Date().toISOString() }
  writeFileSync(file, JSON.stringify(state, null, 2))
}

const [group, command, prNumber, ...rest] = args
const requested = group === 'pr' && command === 'merge' && /^[0-9]+$/.test(prNumber ?? '') ? mergeOptions(rest) : null

if (requested) {
  merge(Number(prNumber), requested)
} else {
  fail('fake gh: no fake for ' + args.join(' '))
}
`

const GREEN_RUN = { id: 1, name: 'test', status: 'completed', conclusion: 'success' }
const PAGING = ['per_page', 'page']

// The login of the maintainer's token on the GitHub of fakeGitHubRepo.
export const REPO_LOGIN = 'demo-maintainer'

function originRef(origin, ref) {
  try {
    return execFileSync('git', ['-C', origin, 'rev-parse', '--verify', '--quiet', ref], { encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

function pullOf(state, number) {
  return state.prs.find((pr) => pr.number === Number(number)) ?? null
}

function labelObjects(pr) {
  return pr.labels.map((name) => ({ name }))
}

// The REST shape of a PR, with the fields prFacts reads. An open PR's head is
// its branch in the origin at the time of the request.
function restPull(state, pr) {
  const fields = {
    number: pr.number,
    draft: false,
    title: pr.title,
    body: '',
    labels: labelObjects(pr),
    user: { login: pr.author },
    html_url: `https://github.com/${state.repo}/pull/${pr.number}`,
    base: { ref: state.base },
  }

  if (pr.merged) {
    const head = { ref: pr.branch, sha: pr.merged.head }
    const merged = { merged_at: pr.merged.at, merge_commit_sha: pr.merged.sha }

    return { ...fields, state: 'closed', head, mergeable: null, mergeable_state: 'unknown', ...merged }
  }

  const branchHead = originRef(state.origin, `refs/heads/${pr.branch}`)

  return {
    ...fields,
    state: 'open',
    head: { ref: pr.branch, sha: branchHead },
    mergeable: true,
    mergeable_state: 'clean',
    merged_at: null,
    merge_commit_sha: null,
  }
}

function openPulls(state, request) {
  const filters = Object.keys(request.query).filter((name) => !PAGING.includes(name))

  if (filters.length !== 1 || request.query.state !== 'open') {
    return null
  }

  return { status: 200, body: state.prs.filter((pr) => !pr.merged).map((pr) => restPull(state, pr)) }
}

function onePull(state, _, number) {
  const pr = pullOf(state, number)

  return pr ? { status: 200, body: restPull(state, pr) } : null
}

function reviews(state, _, number) {
  const pr = pullOf(state, number)

  return pr ? { status: 200, body: pr.reviews ?? [] } : null
}

// As GitHub, an approval of one's own PR is refused.
function submitReview(state, request, number) {
  const pr = pullOf(state, number)

  if (!pr || request.body?.event !== 'APPROVE') {
    return null
  }

  if (pr.author === REPO_LOGIN) {
    return { status: 422, body: { message: 'Unprocessable Entity' } }
  }

  const review = {
    id: 7700112233 + state.prs.flatMap((item) => item.reviews ?? []).length,
    user: { login: REPO_LOGIN },
    state: 'APPROVED',
    commit_id: request.body.commit_id,
    body: request.body.body,
    submitted_at: new Date().toISOString(),
  }

  pr.reviews = [...(pr.reviews ?? []), review]

  return { status: 200, body: review }
}

function addLabels(state, request, number) {
  const pr = pullOf(state, number)

  if (!pr || !Array.isArray(request.body?.labels)) {
    return null
  }

  pr.labels = [...new Set([...pr.labels, ...request.body.labels])]

  return { status: 200, body: labelObjects(pr) }
}

function removeLabel(state, _, number, encoded) {
  const pr = pullOf(state, number)
  const name = decodeURIComponent(encoded)

  if (!pr) {
    return null
  }

  if (!pr.labels.includes(name)) {
    return { status: 404, body: { message: 'Label does not exist' } }
  }

  pr.labels = pr.labels.filter((label) => label !== name)

  return { status: 200, body: labelObjects(pr) }
}

function deleteBranch(state, _, encoded) {
  const ref = `refs/heads/${encoded.split('/').map(decodeURIComponent).join('/')}`

  if (!originRef(state.origin, ref)) {
    return { status: 422, body: { message: 'Reference does not exist' } }
  }

  execFileSync('git', ['-C', state.origin, 'update-ref', '-d', ref])

  return { status: 204 }
}

// Paths under repos/<repo>/, whatever the paging. An answer is { status, body },
// and null means no fake.
const REPO_ROUTES = [
  { method: 'GET', path: /^pulls$/, answer: openPulls },
  { method: 'GET', path: /^pulls\/(\d+)$/, answer: onePull },
  { method: 'GET', path: /^pulls\/(\d+)\/reviews$/, answer: reviews },
  { method: 'POST', path: /^pulls\/(\d+)\/reviews$/, answer: submitReview },
  { method: 'GET', path: /^code-scanning\/alerts$/, answer: () => ({ status: 200, body: [] }) },
  {
    method: 'GET',
    path: /^commits\/[0-9a-f]{40}\/check-runs$/,
    answer: () => ({ status: 200, body: { total_count: 1, check_runs: [GREEN_RUN] } }),
  },
  { method: 'POST', path: /^labels$/, answer: (_, request) => ({ status: 201, body: request.body }) },
  { method: 'POST', path: /^issues\/(\d+)\/labels$/, answer: addLabels },
  { method: 'DELETE', path: /^issues\/(\d+)\/labels\/([^/]+)$/, answer: removeLabel },
  { method: 'DELETE', path: /^git\/refs\/heads\/(.+)$/, answer: deleteBranch },
]

function repoAnswer(state, request, path) {
  for (const route of REPO_ROUTES) {
    const match = route.method === request.method ? path.match(route.path) : null

    if (match) {
      return route.answer(state, request, ...match.slice(1))
    }
  }

  return null
}

// A GitHub that keeps state for the repository of the manifest in dir, for
// setFetch, and a fake gh first on its repo.pathPrepend. Call it before
// loadManifest. git stays real: an open PR's head is its branch in the bare
// `origin` at each request, and `gh pr merge` squashes into the origin's base.
// The state is a file because the fake gh is another process. A request with
// no fake gets a 400, as in fakeGitHub.
export function fakeGitHubRepo(dir, { origin, base = 'main' }) {
  const bin = join(dir, 'fake-bin')
  const file = join(bin, 'github.json')
  const manifest = prependBin(join(dir, 'manifest.yaml'), bin)
  const prefix = `repos/${manifest.repo.github}/`
  const log = []

  const readState = () => JSON.parse(readFileSync(file, 'utf8'))
  const writeState = (state) => writeFileSync(file, JSON.stringify(state, null, 2))

  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'gh'), FAKE_GH, { mode: 0o755 })
  writeState({ repo: manifest.repo.github, origin, base, prs: [] })

  // As gh pr create: the number of the branch's open PR, or of a new one. A PR
  // is { number, branch, title, labels, author, merged, reviews }, merged is
  // null or { sha, head, at }, and reviews is missing until one is submitted.
  function openPr({ branch, title, labels = [] }) {
    const state = readState()
    const open = state.prs.find((pr) => pr.branch === branch && !pr.merged)

    if (open) {
      return open.number
    }

    const number = state.prs.length + 1

    state.prs.push({ number, branch, title, labels, author: 'demo-bot', merged: null })
    writeState(state)

    return number
  }

  // The approving reviews submitted on the PR, as GitHub keeps them.
  function reviewsOf(number) {
    return pullOf(readState(), number)?.reviews ?? []
  }

  function answerOf(state, record, path) {
    if (record.method === 'GET' && path === 'user') {
      return { status: 200, body: { login: REPO_LOGIN } }
    }

    return path.startsWith(prefix) ? repoAnswer(state, record, path.slice(prefix.length)) : null
  }

  async function fetch(input, init = {}) {
    const url = new URL(String(input))
    const method = init.method ?? 'GET'
    const path = url.pathname.slice(1)
    const headers = Object.fromEntries(new Headers(init.headers))
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null
    const record = { method, path, query: Object.fromEntries(url.searchParams), body, status: null }
    const state = readState()
    const answer = answerOf(state, record, path)

    log.push(record)

    if (!answer) {
      record.status = 400

      return respond(400, { message: `fake GitHub: no route for ${method} ${path}` })
    }

    if (method !== 'GET') {
      writeState(state)
    }

    record.status = answer.status

    if (method !== 'GET' || answer.status !== 200) {
      return respond(answer.status, answer.body)
    }

    const etag = etagOf(answer.body)

    if (headers['if-none-match'] === etag) {
      record.status = 304

      return new Response(null, { status: 304 })
    }

    return respond(200, answer.body, { etag })
  }

  return { fetch, openPr, reviews: reviewsOf, requests: () => log, ghCalls: () => readCalls(bin).map((call) => call.args) }
}

// A root like ~/.rollouts: demo with a ledger and a brief, fresh without a
// ledger or a driver, broken with an invalid manifest, and the worktrees
// directory of demo, which holds no manifest.
export function makeRolloutRoot() {
  const root = mkdtempSync(join(tmpdir(), 'rollout-root-'))

  makeRollout({ dir: join(root, 'demo') })
  mkdirSync(join(root, 'demo', 'briefs'))
  writeFileSync(join(root, 'demo', 'briefs', 'A1.md'), '# A1\n')
  makeRollout({ dir: join(root, 'fresh'), prs: null, events: null, heartbeat: null, lock: false, logs: null })
  mkdirSync(join(root, 'broken'))
  writeFileSync(join(root, 'broken', 'manifest.yaml'), 'rollout: broken\n')
  mkdirSync(join(root, 'demo.worktrees', 'A1'), { recursive: true })

  return root
}

export function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// A shell that leads a process group of its own. After the test its group
// gets SIGKILL, unless the shell ended, since its pid may then name another
// process. Its stdout is a pipe, so a script can say it is ready.
export function groupChild(context, script = 'exec sleep 30') {
  const child = spawn('sh', ['-c', script], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })

  context.after(() => {
    if (child.exitCode !== null || child.signalCode !== null) {
      return
    }

    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      // The group ended between the check and the kill.
    }
  })

  return child
}

// The pid of a process that ended and was reaped.
export async function gonePid() {
  const child = spawn('sh', ['-c', 'exit 0'], { stdio: 'ignore' })

  await once(child, 'close')

  return child.pid
}

// Polls, so a check on a detached process or a file another process writes
// fails the test after timeoutMs instead of hanging it.
export async function waitFor(check, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs

  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`)
    }

    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

// Sets process.env for one callback and restores it after, so a child sees
// synthetic parent values.
export async function withProcessEnv(values, callback) {
  const saved = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]))

  Object.assign(process.env, values)

  try {
    return await callback()
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
  }
}

// The variables in a file a child wrote with `env`.
export function readEnvFile(file) {
  const lines = readFileSync(file, 'utf8').split('\n')

  return Object.fromEntries(
    lines.filter((line) => line.includes('=')).map((line) => [line.split('=')[0], line.slice(line.indexOf('=') + 1)]),
  )
}
