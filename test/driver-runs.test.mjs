import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { briefDrift, createDriver, doneDetail } from '../lib/driver.mjs'
import { endRun, readLedger } from '../lib/ledger.mjs'
import { stateOf } from '../lib/migrations.ts'
import { toFix, toMerged } from '../lib/transitions.ts'
import { readEvents } from '../lib/view.mjs'
import { mirrorPath, previewPath, worktreePath } from '../lib/worktree.mjs'
import { at, samplePrs, waitFor } from './fixtures.mjs'
import {
  agentResult,
  driverFor,
  apply,
  SHA,
  prRoute,
  runsRoute,
  gateFacts,
  tickDriver,
  eventsSince,
  kindsSince,
  GREEN_EVIDENCE,
  gateCheckEvent,
  modelDriver,
  launched,
  NEW_HEAD,
  CLAIMED,
  verifiableDriver,
  gatesWith,
  COMMANDS_GATE,
  commandRun,
  commandSeam,
  preVerified,
} from './driver-helpers.mjs'

function headline(role, output) {
  return doneDetail(role, 'A1-01-run', agentResult({ output })).result
}

test('doneDetail: the headline of each role', () => {
  assert.equal(headline('implement', { status: 'READY' }), 'READY')
  assert.equal(headline('fix', { status: 'BLOCKED' }), 'BLOCKED')
  assert.equal(headline('verify', { verdict: 'PASS' }), 'PASS')
  assert.equal(headline('verify', { verdict: 'FAIL' }), 'FAIL')
  assert.equal(headline('brief', { brief: '# A1', questions: [] }), 'BRIEF')
  assert.equal(headline('brief', { brief: '', questions: ['Which API?'] }), 'QUESTIONS')
  assert.equal(headline('delegate', { decision: 'answer' }), 'ANSWER')
  assert.equal(headline('delegate', { decision: 'escalate' }), 'ESCALATE')
})

test('doneDetail: no headline when not ok, stopped as a boolean, denials as a count', () => {
  const failed = doneDetail(
    'verify',
    'A1-02-verify',
    agentResult({ ok: false, costUsd: 0, seconds: 3, awakeSeconds: 2, denials: [{}, {}], error: 'x'.repeat(300), stopped: undefined }),
  )

  assert.deepEqual(failed, {
    run: 'A1-02-verify',
    model: null,
    ok: false,
    result: null,
    cost: 0,
    seconds: 3,
    awakeSeconds: 2,
    denials: 2,
    stopped: false,
    error: 'x'.repeat(200),
  })

  assert.equal(doneDetail('fix', 'A1-03-fix', { ok: false, stopped: true }).stopped, true)
  assert.equal(doneDetail('fix', 'A1-03-fix', { ok: false }).denials, 0)
  assert.equal(doneDetail('fix', 'A1-03-fix', { ok: false }).error, null)
  assert.equal(doneDetail('fix', 'A1-03-fix', { ok: false }).awakeSeconds, null)
})

test('doneDetail never overwrites the event envelope', () => {
  const detail = doneDetail('implement', 'A1-01-implement', agentResult({ output: { status: 'READY' } }))

  for (const key of ['at', 'id', 'kind']) {
    assert.ok(!(key in detail), key)
  }
})

test('launch never starts an implementer or a fixer without a brief and a GitHub PR', () => {
  const attempts = { implement: 1, fix: 1, verify: 0, brief: 1 }
  const { manifest, driver } = driverFor({ A1: { state: 'interrupted', interruptedRole: 'fix', sessionId: 'session-1', attempts } })
  const pr = manifest.all.find((item) => item.id === 'A1')
  manifest.claudeBin = join(manifest.dir, 'no-such-claude')
  const before = readEvents(manifest).length

  driver.launch(pr, 'fix', { reason: 'r', note: 'n' })
  driver.launch(pr, 'implement')

  const entry = driver.ledger.prs.A1

  assert.equal(driver.running.size, 0)
  assert.deepEqual(entry.attempts, attempts)
  assert.deepEqual(placeOf(entry), ['brief', 'waiting', 'slot'])
  assert.equal(entry.session?.id, 'session-1')
  assert.deepEqual(
    readEvents(manifest)
      .slice(before)
      .map(({ at: _, ...event }) => event),
    [
      { id: 'A1', kind: 'brief-missing', role: 'fix' },
      { id: 'A1', kind: 'brief-missing', role: 'implement' },
    ],
  )
})

test('launch: model.implement runs the first implement attempt and two fixes, the rollout model every run from the third fix on', async () => {
  const setup = modelDriver({ A1: { state: 'pending' } })
  const models = []

  models.push((await launched(setup, 'implement')).model)

  for (let i = 0; i < 4; i++) {
    models.push((await launched(setup, 'fix', { reason: 'r' })).model)
  }

  models.push((await launched(setup, 'implement')).model)

  assert.deepEqual(models, ['sonnet', 'sonnet', 'sonnet', 'opus', 'opus', 'opus'])
  assert.deepEqual(
    setup.calls.map((call) => call.effort),
    ['high', 'high', 'high', 'xhigh', 'max', 'xhigh'],
  )

  assert.equal(setup.entry.modelRaised, true)
  assert.deepEqual(
    eventsSince(setup.manifest)
      .filter((event) => event.kind.endsWith('-start'))
      .map((event) => [event.kind, event.model]),
    [
      ['implement-start', 'sonnet'],
      ['fix-start', 'sonnet'],
      ['fix-start', 'sonnet'],
      ['fix-start', 'opus'],
      ['fix-start', 'opus'],
      ['implement-start', 'opus'],
    ],
  )
})

test('launch: a second implement attempt goes to the rollout model, and the PR stays on it after rollout retry', async () => {
  const setup = modelDriver(
    { A1: { state: 'pending', attempts: { implement: 1, fix: 0, verify: 0, brief: 0 } } },
    { result: () => Promise.resolve(agentResult({ ok: false, costUsd: 0, error: 'error_during_execution' })) },
  )

  assert.equal((await launched(setup, 'implement')).model, 'opus')
  await waitFor(() => !setup.driver.running.has('A1'), 'the run to end')

  apply(setup.manifest, setup.driver, { cmd: 'retry', id: 'A1' })
  setup.entry.backoff.until = null

  assert.equal(setup.entry.attempts.implement, 0)
  assert.equal((await launched(setup, 'implement')).model, 'opus')
  assert.equal((await launched(setup, 'fix', { reason: 'r' })).model, 'opus')
})

test('launch: the verifier and the brief writer run on the rollout model whatever the PR implements on', async () => {
  const setup = modelDriver({ A1: { state: 'pending', pr: 11, claimedSha: SHA } })

  assert.equal((await launched(setup, 'verify', { sha: SHA })).model, 'opus')

  rmSync(setup.pr.brief)

  const writer = await launched(setup, 'brief')

  assert.equal(writer.role, 'brief')
  assert.equal(writer.model, 'opus')
  assert.ok(eventsSince(setup.manifest).some((event) => event.kind === 'brief-start' && event.model === 'opus'))
})

test('launch: one implement run is one record in the ledger, with the model it asked for and the model that ran', async () => {
  const blocked = { kind: 'needs-decision', question: 'Keep the old flag?', evidence: 'cli.mjs:12 reads it.' }
  const report = agentResult({ model: 'claude-sonnet-5-5', output: { status: 'BLOCKED', summary: 'A question.', blocked } })
  const setup = modelDriver({ A1: { state: 'pending' } }, { result: () => Promise.resolve(report) })

  const { logName: run } = await launched(setup, 'implement')
  await waitFor(() => !setup.driver.running.has('A1'), 'the run to end')

  const runs = setup.driver.ledger.data.runs
  const record = runs[run]

  assert.deepEqual(Object.keys(runs), [run])
  assert.ok(Date.parse(record.startedAt) <= Date.parse(record.endedAt), JSON.stringify(record))
  assert.deepEqual(
    [record.id, record.role, record.effort, record.requestedModel, record.model, record.resume, record.log],
    ['A1', 'implement', 'high', 'sonnet', 'claude-sonnet-5-5', false, `logs/${run}.jsonl`],
  )

  assert.deepEqual(
    [record.ok, record.result, record.costUsd, record.seconds, record.denials, record.stopped],
    [true, 'BLOCKED', 1.25, 60, 0, false],
  )

  assert.deepEqual(setup.entry.status.question, {
    kind: blocked.kind,
    text: blocked.question,
    evidence: blocked.evidence,
    run,
    delegate: null,
  })

  assert.deepEqual(readLedger(setup.manifest).runs[run], record, 'the job saves it')
})

test('note: a note applied to a blocked PR goes into the fix run that starts from it', async () => {
  const blocked = { kind: 'needs-decision', question: 'Keep the old flag?', evidence: '' }
  const attempts = { implement: 1, fix: 0, verify: 0, brief: 0 }
  const setup = modelDriver({
    A1: { state: 'blocked', blocked: { ...blocked, run: 'A1-01-implement' }, pr: 11, sessionId: 'session-1', attempts },
  })

  apply(setup.manifest, setup.driver, { cmd: 'note', id: 'A1', text: 'Keep it as an alias.' })

  assert.deepEqual(placeOf(setup.entry), ['implement', 'waiting', 'slot'])
  assert.equal(setup.entry.notes.records.at(-1).run, null)

  const fix = await launched(setup, 'fix', { reason: setup.entry.fix?.text, note: setup.entry.fix?.note })

  assert.equal(fix.logName, 'A1-02-fix')
  assert.deepEqual(
    setup.entry.notes.records.map(({ at: _, ...note }) => note),
    [
      {
        by: 'maintainer',
        channel: 'inbox',
        text: 'Keep it as an alias.',
        answers: { kind: 'needs-decision', question: 'Keep the old flag?' },
        run: 'A1-02-fix',
      },
    ],
  )
})

test('note: a note queued while an implement run works waits for the next run, which takes it', async () => {
  let finish
  const old = { at: at(1), by: 'maintainer', kind: null, question: null, text: 'From an older ledger.' }
  const setup = modelDriver(
    { A1: { state: 'pending', noteHistory: [old] } },
    {
      result: () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    },
  )

  const implement = await launched(setup, 'implement')

  apply(setup.manifest, setup.driver, { cmd: 'note', id: 'A1', text: 'Keep the old flag.' })

  assert.equal(setup.entry.notes.queued, 'Keep the old flag.')
  assert.equal(setup.entry.notes.records.at(-1).run, null, 'the run at work never reads it')

  finish(agentResult({ ok: false, error: 'error_during_execution' }))
  await waitFor(() => !setup.driver.running.has('A1'), 'the run to end')

  assert.equal(setup.entry.notes.records.at(-1).run, null)

  const fix = await launched(setup, 'fix', { reason: 'r' })

  assert.notEqual(fix.logName, implement.logName)
  assert.equal(setup.entry.notes.records.at(-1).run, fix.logName)
  assert.equal(setup.entry.notes.records[0].run, implement.logName, 'a record from an older ledger goes to the first run that reads it')
})

test('launch: attempts exhausted after an ended run escalate with the time and that run, and a delegate run does not count', async () => {
  const setup = modelDriver(
    { A1: { state: 'pending' } },
    { result: () => Promise.resolve(agentResult({ ok: false, error: 'error_during_execution' })) },
  )

  const implement = await launched(setup, 'implement')
  await waitFor(() => !setup.driver.running.has('A1'), 'the run to end')

  const later = new Date(Date.now() + 60_000).toISOString()
  endRun(setup.driver.ledger.data, { id: 'A1', role: 'delegate' }, { run: 'A1-01-delegate', ok: true }, later)
  setup.entry.attempts.implement = setup.manifest.policy.attempts.implement

  const before = Date.now()
  setup.driver.launch(setup.pr, 'implement')

  assert.deepEqual(placeOf(setup.entry), ['implement', 'needs-you', 'attempts-exhausted'])
  assert.equal(setup.entry.status.code, 'attempts-exhausted')
  assert.equal(setup.entry.status.run, implement.logName)
  assert.ok(Date.parse(setup.entry.status.since) >= before, setup.entry.status.since)
})

test('doneDetail: the model the run reported', () => {
  assert.equal(doneDetail('implement', 'A1-01-implement', agentResult({ model: 'claude-sonnet-5-5' })).model, 'claude-sonnet-5-5')
})

const TRACE_BLOCK = { kind: 'needs-decision', question: 'Keep the old flag?', evidence: 'cli.mjs:12 reads it.' }

// The record of a run of A1 that ends with `result`. A1 has PR 11, claimed at SHA,
// and a clean worktree at SHA. A verifier started at `sha`.
async function endedRecord(role, result, sha = SHA) {
  const run = `A1-02-${role}`
  const setup = tickDriver(
    { A1: { state: role === 'verify' ? 'verifying' : 'implementing', pr: 11, claimedSha: SHA } },
    {
      rules: [
        { tool: 'git', args: 'status --porcelain', stdout: '' },
        { tool: 'git', args: 'rev-parse HEAD', stdout: SHA },
      ],
      routes: [prRoute()],
    },
  )

  const pr = setup.manifest.prs.find((item) => item.id === 'A1')

  mkdirSync(worktreePath(setup.manifest, pr), { recursive: true })
  await setup.driver.onDone(pr, role, result, { sha, run })

  return setup.driver.ledger.data.runs[run]
}

test('onDone: a run that ends READY records the head of its report, and a verify run the commit its verdict judged', async () => {
  const ready = { status: 'READY', pr: 11, headSha: NEW_HEAD, summary: 'Done.' }
  const verdict = { verdict: 'PASS', sha: NEW_HEAD, summary: 'Every item holds.', blocking: [] }

  assert.equal((await endedRecord('implement', agentResult({ output: ready }))).sha, NEW_HEAD)
  assert.equal((await endedRecord('fix', agentResult({ output: ready }))).sha, NEW_HEAD)
  assert.equal((await endedRecord('verify', agentResult({ output: verdict }), SHA)).sha, NEW_HEAD)
})

test('onDone: a failed run, a BLOCKED report and a report without a head record no commit', async () => {
  const ends = [
    ['implement', agentResult({ ok: false, error: 'error_during_execution' })],
    ['verify', agentResult({ ok: false, error: 'error_during_execution' })],
    ['fix', agentResult({ output: { status: 'BLOCKED', pr: 11, headSha: NEW_HEAD, summary: 'A question.', blocked: TRACE_BLOCK } })],
    ['implement', agentResult({ output: { status: 'READY', pr: 11, summary: 'Done.' } })],
  ]

  for (const [role, result] of ends) {
    const record = await endedRecord(role, result)

    assert.ok(record.endedAt, role)
    assert.equal(record.sha, null, `${role} ${result.output?.status ?? 'failed'}`)
  }
})

test('the end of a brief run and of a delegate run records no commit', async () => {
  const brief = modelDriver(
    { A1: { state: 'pending' } },
    { result: () => Promise.resolve(agentResult({ ok: false, error: 'error_during_execution' })) },
  )

  rmSync(brief.pr.brief)
  await launched(brief, 'brief')
  await waitFor(() => !brief.driver.running.has('A1'), 'the brief to end')

  const delegate = tickDriver({ A1: { state: 'blocked', blocked: TRACE_BLOCK, pr: 11 } }, { policy: { delegate: {} } })
  const pr = delegate.manifest.prs.find((item) => item.id === 'A1')
  const result = agentResult({ output: { decision: 'escalate', answer: '', planRefs: [], reasoning: 'The plan is silent.' } })

  await delegate.driver.onDelegateDone(pr, result, { run: 'A1-01-delegate', question: 'q1', blocked: TRACE_BLOCK })

  for (const record of [brief.driver.ledger.data.runs['A1-01-brief-write'], delegate.driver.ledger.data.runs['A1-01-delegate']]) {
    assert.ok(record.endedAt, record.role)
    assert.equal(record.sha, null, record.role)
  }
})

// A2 depends on A1, which is verified and waits for its merge. Every agent call is
// recorded and never ends, and git answers everything unless `rules` come first.
function aheadDriver({ a1 = { ...samplePrs().A1, held: null }, a2 = { state: 'pending' }, rules = [] } = {}) {
  const calls = []
  const setup = tickDriver(
    { A1: a1, A2: a2 },
    {
      policy: { concurrency: 2 },
      runAgent: (_, pr, options) => {
        calls.push({ id: pr.id, ...options })
        return new Promise(() => {})
      },
    },
  )

  setup.tools.answer([...rules, { tool: 'git', args: '', stdout: '' }])

  return { ...setup, pr: setup.manifest.all.find((item) => item.id === 'A2'), entry: setup.driver.ledger.prs.A2, calls }
}

test('advance: a brief starts once its dependency is verified, in a preview with the verified head merged in', async () => {
  const { manifest, driver, tools, pr, calls } = aheadDriver()

  await driver.advance(pr)
  await waitFor(() => calls.length === 1, 'the brief writer')

  assert.equal(calls[0].role, 'brief')
  assert.equal(calls[0].cwd, previewPath(manifest, pr))
  assert.match(calls[0].prompt, /verified but not merged yet merged into it locally: A1 at `a1a1a1a`/)

  const start = eventsSince(manifest).find((event) => event.kind === 'brief-start')
  assert.deepEqual(start.ahead, ['A1@a1a1a1a'])

  const gitCalls = tools.calls().filter((call) => call.tool === 'git')
  const preview = previewPath(manifest, pr)

  assert.ok(gitCalls.some((call) => call.args.includes('clone') && call.args.includes(mirrorPath(manifest)) && call.args.includes(preview)))
  assert.ok(gitCalls.some((call) => call.args.join(' ') === `-C ${preview} checkout --quiet --detach origin/main`))
  assert.ok(!gitCalls.some((call) => call.args.includes('worktree')))
  assert.ok(gitCalls.some((call) => call.args.includes('merge') && call.args.at(-1) === SHA && call.args.includes('commit.gpgsign=false')))
  assert.ok(!gitCalls.some((call) => call.args.includes(worktreePath(manifest, pr))), 'the PR worktree is not made')
})

test('advance: a held dependency holds the brief, and release lets it start', async () => {
  const { manifest, driver, pr, entry, calls } = aheadDriver({ a1: samplePrs().A1 })

  await driver.advance(pr)
  assert.deepEqual(placeOf(entry), ['brief', 'waiting', 'dependencies'])
  assert.deepEqual(calls, [])

  apply(manifest, driver, { cmd: 'release', id: 'A1' })
  await driver.advance(pr)
  await waitFor(() => calls.length === 1, 'the brief writer')

  assert.equal(calls[0].role, 'brief')
  assert.equal(calls[0].cwd, previewPath(manifest, pr))

  apply(manifest, driver, { cmd: 'hold', id: 'A1' })
  await driver.advance(pr)
  assert.deepEqual(placeOf(entry), ['brief', 'running', 'brief-write'])
  assert.equal(driver.running.get('A2'), 'brief')
})

test('advance: a dependency neither merged nor verified holds the brief, and an implementer always waits for the merge', async () => {
  const unverified = aheadDriver({ a1: { state: 'needs_fix', pr: 11 } })

  await unverified.driver.advance(unverified.pr)
  assert.deepEqual(placeOf(unverified.entry), ['brief', 'waiting', 'dependencies'])
  assert.deepEqual(unverified.calls, [])

  const briefed = aheadDriver()
  mkdirSync(dirname(briefed.pr.brief), { recursive: true })
  writeFileSync(briefed.pr.brief, '# A2\n')

  await briefed.driver.advance(briefed.pr)
  assert.deepEqual(placeOf(briefed.entry), ['implement', 'waiting', 'dependencies'])
  assert.deepEqual(briefed.calls, [])
})

test('advance: heads that conflict in the preview give the attempt back and wait for a new verification', async () => {
  const { manifest, driver, pr, entry, calls } = aheadDriver({
    rules: [{ tool: 'git', args: 'merge --quiet --no-ff', code: 1, stderr: 'CONFLICT' }],
  })

  await driver.advance(pr)
  await waitFor(() => entry.stage === 'brief' && entry.status.kind === 'waiting' && !driver.running.has('A2'), 'the brief to wait')

  assert.deepEqual(calls, [])
  assert.equal(entry.attempts.brief, 0)
  assert.equal(entry.brief.previewConflict, `A1@${SHA}`)
  assert.deepEqual(
    eventsSince(manifest)
      .filter((event) => event.kind.startsWith('brief-'))
      .map((event) => [event.kind, event.ok ?? null]),
    [
      ['brief-start', null],
      ['brief-done', false],
      ['brief-waits', null],
    ],
  )

  await driver.advance(pr)
  assert.deepEqual(placeOf(entry), ['brief', 'waiting', 'dependencies-merge'])

  driver.ledger.prs.A1.verification = { sha: 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2', patchId: 'patch-a1-2', at: at(90) }
  await driver.advance(pr)
  assert.deepEqual(placeOf(entry), ['brief', 'running', 'brief-write'])
})

test('briefDrift: a dependency that merged with another patch than the brief saw, or with none known', () => {
  const heads = [
    { id: 'A1', sha: 'a1', patchId: 'p1' },
    { id: 'A3', sha: 'a3', patchId: 'p3' },
    { id: 'A4', sha: 'a4', patchId: null },
  ]

  const entries = {
    A1: { stage: 'merge', verification: { patchId: 'p1' } },
    A3: { stage: 'merged', verification: { patchId: 'p3-fixed' } },
    A4: { stage: 'merge', verification: { patchId: 'p4' } },
  }

  assert.deepEqual(briefDrift(heads, entries), [
    { id: 'A3', sha: 'a3' },
    { id: 'A4', sha: 'a4' },
  ])

  assert.deepEqual(briefDrift(undefined, entries), [])
})

test('launch: the implementer hears of a dependency that changed after its brief', async () => {
  const setup = modelDriver({ A1: { state: 'pending' }, A3: { state: 'merged', verified: { sha: 'c3', patchId: 'patch-a3-fixed' } } })

  setup.entry.brief.heads = [{ id: 'A3', sha: 'c3c3c3c3c3c3', patchId: 'patch-a3' }]

  const call = await launched(setup, 'implement')

  assert.deepEqual(setup.entry.brief.drift, [{ id: 'A3', sha: 'c3c3c3c3c3c3' }])
  assert.match(call.prompt, /## The brief and its dependencies/)
  assert.match(call.prompt, /- A3: the brief saw `c3c3c3c`\./)
})

const CLAIM_PASSES = [
  gateCheckEvent('ci', 'pass', GREEN_EVIDENCE),
  gateCheckEvent('policy', 'pass', 'no violations'),
  gateCheckEvent('code-scanning', 'pass', 'no new alerts at or above medium'),
]

function commandCheckEvent(stage, item, level, result, evidence) {
  return { id: 'A1', kind: 'gate-check', stage, item, level, result, sha: SHA.slice(0, 7), evidence }
}

function placeOf(entry) {
  return [entry.stage, entry.status?.kind ?? null, entry.status?.code ?? null]
}

// Commands that pass leave the PR waiting for a slot for its verifier.
function assertWaitsForVerifier(entry) {
  assert.deepEqual(placeOf(entry), ['verify', 'waiting', 'slot'])
}

// The key of COMMANDS_GATE: its four command lists, without a head.
const COMMANDS_KEY = JSON.stringify({ ready: [[], []], preVerify: [['npm test'], ['npm run lint']] })

function deferred() {
  let resolve
  const promise = new Promise((done) => {
    resolve = done
  })

  return { promise, resolve }
}

test('checkClaim: with pre-verify commands it runs them as a gate job in the PR worktree instead of starting the verifier', async () => {
  const seam = commandSeam({ 'npm test': () => new Promise(() => {}) })
  const { manifest, driver, pr, entry, agentCalls } = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })

  await driver.advance(pr)

  assert.equal(driver.running.get('A1'), 'gate')
  assert.deepEqual(placeOf(entry), ['pre-verify', 'running', 'commands'])
  assert.deepEqual(agentCalls, [])
  assert.deepEqual(seam.calls, [{ id: 'A1', command: 'npm test', cwd: worktreePath(manifest, pr) }])
  assert.deepEqual(eventsSince(manifest), CLAIM_PASSES)
})

test('checkClaim: without ready or pre-verify commands the verifier starts at once and no command runs', async () => {
  const seam = commandSeam()
  const { manifest, driver, pr, entry, agentCalls } = verifiableDriver({ runCommand: seam.runCommand })

  await driver.advance(pr)

  assert.deepEqual(placeOf(entry), ['verify', 'running', 'verify'])
  assert.deepEqual(agentCalls, [{ id: 'A1', role: 'verify' }])
  assert.deepEqual(seam.calls, [])
  assert.equal(entry.claim?.results, null)
  assert.deepEqual(kindsSince(manifest), ['gate-check', 'gate-check', 'gate-check', 'verify-start'])
})

test('pre-verify: a failed required command sends the PR back with its output, and the commands after it never run', async () => {
  const tail = 'not ok 3 - parses an empty list\n# tests 12, fail 1\n'
  const seam = commandSeam({ 'npm test': commandRun({ exitCode: 1, tail }) })
  const gates = gatesWith({ preVerify: { required: ['npm test', 'npm run build'], recommended: ['npm run lint'] } })
  const setup = verifiableDriver({ gates, runCommand: seam.runCommand })
  const { manifest, entry, agentCalls } = setup

  await preVerified(setup)

  assert.deepEqual(seam.commands(), ['npm test'])
  assert.deepEqual(placeOf(entry), ['implement', 'waiting', 'slot'])
  assert.equal(entry.fix?.text, 'pre-verify check')
  assert.deepEqual(agentCalls, [])
  assert.deepEqual(eventsSince(manifest), [
    ...CLAIM_PASSES,
    commandCheckEvent('preVerify', 'npm test', 'required', 'fail', `exit 1: ${tail.trim()}`),
    { id: 'A1', kind: 'needs-fix', reason: 'pre-verify check' },
  ])

  for (const part of [
    'The driver ran the required commands at `a1a1a1a`.',
    '### `npm test`\n\nexit 1\n\n```\nnot ok 3 - parses an empty list\n# tests 12, fail 1\n```',
    '- The driver runs every command again on the new head.',
    '- Never weaken, skip or delete tests or checks to get green.',
  ]) {
    assert.ok(entry.fix?.note.includes(part), part)
  }

  assert.equal(entry.claim?.results.sha, SHA)
  assert.deepEqual(
    entry.claim?.results.results.map((record) => [record.command, record.level, record.result, record.summary, record.tail]),
    [['npm test', 'required', 'fail', 'exit 1', tail]],
  )
})

test('pre-verify: a failed recommended command only informs, and the next advance starts the verifier with it in the prompt', async () => {
  const tail = 'lib/a.mjs\n  3:7  error  Expected blank line before this statement\n'
  const seam = commandSeam({ 'npm run lint': commandRun({ exitCode: 1, tail }) })
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })
  const { manifest, driver, pr, entry, agentCalls, prompts } = setup

  await preVerified(setup)

  assertWaitsForVerifier(entry)
  assert.deepEqual(agentCalls, [])
  assert.deepEqual(eventsSince(manifest), [
    ...CLAIM_PASSES,
    commandCheckEvent('preVerify', 'npm test', 'required', 'pass', 'exit 0'),
    commandCheckEvent('preVerify', 'npm run lint', 'recommended', 'fail', `exit 1: ${tail.trim()}`),
  ])

  const before = readEvents(manifest).length

  await driver.advance(pr)

  assert.deepEqual(placeOf(entry), ['verify', 'running', 'verify'])
  assert.deepEqual(agentCalls, [{ id: 'A1', role: 'verify' }])
  assert.deepEqual(seam.commands(), ['npm test', 'npm run lint'])
  assert.deepEqual(kindsSince(manifest, before), ['verify-start'])
  assert.ok(prompts[0].includes('\n## Recommended commands that failed\n'), prompts[0])
  assert.ok(prompts[0].includes(`### \`npm run lint\`\n\nexit 1\n\n\`\`\`\n${tail.trim()}\n\`\`\``), prompts[0])
})

test('pre-verify: a command that leaves tracked changes fails, and the worktree goes back to the claimed head', async () => {
  const outcomes = {}
  const seam = commandSeam(outcomes)
  const setup = verifiableDriver({
    gates: gatesWith({ preVerify: { required: ['npm test'] } }),
    runCommand: seam.runCommand,
  })

  const { entry, tools } = setup

  // alignWorktree reads the status first, so the command changes it.
  outcomes['npm test'] = () => {
    tools.answer([
      { tool: 'git', args: 'status --porcelain', stdout: ' M package-lock.json' },
      { tool: 'git', args: 'rev-parse HEAD', stdout: SHA },
      { tool: 'git', args: '', stdout: '' },
    ])

    return Promise.resolve(commandRun({ tail: 'tests 12, pass 12\n' }))
  }

  await preVerified(setup)

  const [record] = entry.claim.results.results
  const gitCalls = tools
    .calls()
    .filter((call) => call.tool === 'git')
    .map((call) => call.args.join(' '))

  assert.deepEqual(placeOf(entry), ['implement', 'waiting', 'slot'])
  assert.equal(record.result, 'fail')
  assert.deepEqual(record.changes, ['M package-lock.json'])
  assert.equal(record.summary, 'exit 0, left tracked changes: M package-lock.json')
  assert.ok(entry.fix?.note.includes('The driver reset the worktree to that head.'), entry.fix?.note)
  assert.ok(
    gitCalls.some((line) => line.endsWith(`reset --quiet --hard ${SHA}`)),
    gitCalls.join('\n'),
  )

  assert.ok(gitCalls.some((line) => line.endsWith('clean -fdq')))
})

test('pre-verify: results are dropped when the status or the claim changed meanwhile, or the job was stopped', async () => {
  const cases = [
    { name: 'status changed', change: (entry) => toFix(entry, 'CI is red', '', { code: 'ci-red', at: at(1) }) },
    { name: 'claim moved', change: (entry) => (entry.claim.sha = NEW_HEAD) },
    { name: 'stopped', outcome: commandRun({ exitCode: null, signal: 'SIGTERM', stopped: true }) },
  ]

  for (const { name, change = () => {}, outcome = commandRun({ exitCode: 1, tail: 'boom' }) } of cases) {
    const job = deferred()
    const seam = commandSeam({ 'npm test': () => job.promise })
    const { manifest, driver, pr, entry } = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })

    await driver.advance(pr)
    change(entry)

    const state = stateOf(entry)

    job.resolve(outcome)
    await waitFor(() => !driver.running.has('A1'), `the job to end (${name})`)

    assert.deepEqual(eventsSince(manifest), CLAIM_PASSES, name)
    assert.equal(entry.claim?.results, null, name)
    assert.equal(stateOf(entry), state, name)
    assert.deepEqual(seam.commands(), ['npm test'], name)
  }
})

test('pre-verify: a PR merged while its commands ran is cleaned up, with no result', async () => {
  const job = deferred()
  const seam = commandSeam({ 'npm test': () => job.promise })
  const { manifest, driver, pr, entry, cleaned } = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })

  await driver.advance(pr)
  toMerged(entry)
  job.resolve(commandRun({ exitCode: 1 }))
  await waitFor(() => !driver.running.has('A1'), 'the job to end')

  assert.deepEqual(cleaned, ['A1'])
  assert.equal(entry.claim?.results, null)
  assert.deepEqual(eventsSince(manifest), CLAIM_PASSES)
})

test('pre-verify: a job that throws logs on-done-error, keeps the PR ready_claimed and backs off', async () => {
  const seam = commandSeam({
    'npm test': () => {
      throw new Error('repo.agentToken agent-token does not exist')
    },
  })

  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })
  const { manifest, driver, pr, entry } = setup

  await preVerified(setup)

  assert.deepEqual(placeOf(entry), ['pre-verify', 'waiting', 'slot'])
  assert.equal(entry.claim?.results, null)
  assert.equal(entry.backoff.failures, 1)
  assert.ok(Date.parse(entry.backoff.until) > Date.now(), entry.backoff.until)
  assert.equal(entry.lastError, 'repo.agentToken agent-token does not exist')
  assert.deepEqual(eventsSince(manifest), [
    ...CLAIM_PASSES,
    { id: 'A1', kind: 'on-done-error', error: 'Error: repo.agentToken agent-token does not exist' },
  ])

  const before = readEvents(manifest).length

  await driver.advance(pr)

  assert.equal(readEvents(manifest).length, before)
  assert.deepEqual(seam.commands(), ['npm test'])
})

// What runCommand resolves with when the shell or the Docker client could not be run.
const NOT_STARTED = commandRun({ exitCode: null, tail: 'spawn sh ENOENT' })
const NOT_STARTED_ERROR = 'npm test did not start: spawn sh ENOENT'

test('pre-verify: a required command that did not start is the driver error, so the PR backs off with no fix and no result', async () => {
  const seam = commandSeam({ 'npm test': NOT_STARTED })
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })
  const { manifest, entry, agentCalls } = setup
  const attempts = { ...entry.attempts }

  await preVerified(setup)

  assert.deepEqual(placeOf(entry), ['pre-verify', 'waiting', 'slot'])
  assert.equal(entry.backoff.failures, 1)
  assert.ok(Date.parse(entry.backoff.until) > Date.now(), entry.backoff.until)
  assert.equal(entry.lastError, NOT_STARTED_ERROR)
  assert.equal(entry.commandsCleanup, SHA)
  assert.equal(entry.fix ?? null, null)
  assert.deepEqual(entry.attempts, attempts)
  assert.deepEqual(agentCalls, [])
  assert.equal(entry.claim?.results, null)
  assert.deepEqual(seam.commands(), ['npm test'])
  assert.deepEqual(eventsSince(manifest), [...CLAIM_PASSES, { id: 'A1', kind: 'on-done-error', error: `Error: ${NOT_STARTED_ERROR}` }])
})

test('pre-verify: a command that did not start after one that passed logs no check and records no result for either', async () => {
  const seam = commandSeam({ 'npm run build': NOT_STARTED })
  const gates = gatesWith({ preVerify: { required: ['npm test', 'npm run build'] } })
  const setup = verifiableDriver({ gates, runCommand: seam.runCommand })
  const { manifest, entry } = setup

  await preVerified(setup)

  assert.deepEqual(seam.commands(), ['npm test', 'npm run build'])
  assert.deepEqual(placeOf(entry), ['pre-verify', 'waiting', 'slot'])
  assert.equal(entry.claim?.results, null)
  assert.deepEqual(eventsSince(manifest), [
    ...CLAIM_PASSES,
    { id: 'A1', kind: 'on-done-error', error: 'Error: npm run build did not start: spawn sh ENOENT' },
  ])
})

test('pre-verify: a recommended command that did not start backs off too, and no verifier starts', async () => {
  const seam = commandSeam({ 'npm run lint': NOT_STARTED })
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })
  const { entry, agentCalls } = setup

  await preVerified(setup)

  assert.deepEqual(seam.commands(), ['npm test', 'npm run lint'])
  assert.deepEqual(placeOf(entry), ['pre-verify', 'waiting', 'slot'])
  assert.equal(entry.backoff.failures, 1)
  assert.equal(entry.lastError, 'npm run lint did not start: spawn sh ENOENT')
  assert.equal(entry.claim?.commands, null)
  assert.deepEqual(agentCalls, [])
})

test('pre-verify: a command with no exit code and no output did not start, and says only that', async () => {
  const seam = commandSeam({ 'npm test': commandRun({ exitCode: null, tail: '  \n' }) })
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })

  await preVerified(setup)

  assert.equal(setup.entry.lastError, 'npm test did not start')
})

test('pre-verify: after the back-off of a command that did not start, the commands run again and a pass moves on to the verifier', async () => {
  const outcomes = { 'npm test': NOT_STARTED }
  const seam = commandSeam(outcomes)
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })
  const { manifest, entry } = setup

  await preVerified(setup)

  assert.deepEqual(placeOf(entry), ['pre-verify', 'waiting', 'slot'])

  outcomes['npm test'] = commandRun()
  entry.backoff.until = null

  await preVerified(setup)

  assert.deepEqual(seam.commands(), ['npm test', 'npm test', 'npm run lint'])
  assertWaitsForVerifier(entry)
  assert.equal(entry.commandsCleanup, null)
  assert.equal(kindsSince(manifest).includes('needs-fix'), false)
})

test('pre-verify: the fifth command in a row that did not start stops the PR on needs-you errors with one notice, until rollout retry', async () => {
  const outcomes = { 'npm test': NOT_STARTED }
  const seam = commandSeam(outcomes)
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })
  const { manifest, driver, pr, entry, notices } = setup

  for (let round = 1; round <= 4; round += 1) {
    await preVerified(setup)

    assert.deepEqual(placeOf(entry), ['pre-verify', 'waiting', 'slot'], `round ${round}`)
    assert.equal(entry.backoff.failures, round, `round ${round}`)
    assert.deepEqual(notices, [], `round ${round}`)

    entry.backoff.until = null
  }

  await preVerified(setup)

  assert.deepEqual(placeOf(entry), ['pre-verify', 'needs-you', 'errors'])
  assert.deepEqual([entry.status.count, entry.status.error], [5, NOT_STARTED_ERROR])
  assert.equal(entry.tickErrors, 0)
  assert.deepEqual(
    eventsSince(manifest).filter((event) => event.kind === 'escalated'),
    [{ id: 'A1', kind: 'escalated', reason: 'repeated errors' }],
  )

  assert.equal(notices.length, 1)
  assert.ok(notices[0].startsWith('A1: repeated errors'), notices[0])
  assert.equal(seam.commands().length, 5)

  entry.backoff.until = null

  await driver.advance(pr)

  assert.deepEqual(placeOf(entry), ['pre-verify', 'needs-you', 'errors'])
  assert.equal(seam.commands().length, 5)
  assert.equal(notices.length, 1)

  outcomes['npm test'] = commandRun()
  apply(manifest, driver, { cmd: 'retry', id: 'A1' })

  await preVerified(setup)

  assert.equal(seam.commands().length, 7)
  assertWaitsForVerifier(entry)
  assert.equal(notices.length, 1)
})

test('pre-verify: any other error of the job backs off with no stop, also at the fifth in a row', async () => {
  const seam = commandSeam({ 'npm test': () => Promise.reject(new Error('the runner went away')) })
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })
  const { entry, notices } = setup

  entry.backoff.failures = 4

  await preVerified(setup)

  assert.deepEqual(placeOf(entry), ['pre-verify', 'waiting', 'slot'])
  assert.equal(entry.backoff.failures, 5)
  assert.equal(entry.lastError, 'the runner went away')
  assert.deepEqual(notices, [])
})

test('pre-verify: a command that failed, timed out or was killed sends the PR to a fix, and a stopped one is dropped, with no back-off', async () => {
  for (const { name, outcome } of [
    { name: 'exit 1', outcome: commandRun({ exitCode: 1, tail: 'not ok 3 - parses an empty list\n' }) },
    { name: 'timed out', outcome: commandRun({ exitCode: null, timedOut: true }) },
    { name: 'killed', outcome: commandRun({ exitCode: null, signal: 'SIGKILL' }) },
  ]) {
    const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: commandSeam({ 'npm test': outcome }).runCommand })

    await preVerified(setup)

    assert.deepEqual(placeOf(setup.entry), ['implement', 'waiting', 'slot'], name)
    assert.equal(setup.entry.fix.reason, 'commands', name)
    assert.equal(setup.entry.backoff.failures, 0, name)
  }

  const stopped = commandRun({ exitCode: null, stopped: true })
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: commandSeam({ 'npm test': stopped }).runCommand })

  await preVerified(setup)

  assert.deepEqual(placeOf(setup.entry), ['pre-verify', 'waiting', 'slot'])
  assert.equal(setup.entry.backoff.failures, 0)
  assert.equal(setup.entry.claim?.results, null)
  assert.equal(kindsSince(setup.manifest).includes('on-done-error'), false)
})

test('pre-verify: a pass on the ledger holds across a restart, so a new driver runs no command and starts the verifier', async () => {
  const seam = commandSeam()
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })
  const { manifest, gate } = setup
  const roles = []

  await preVerified(setup)

  const stored = readLedger(manifest).prs.A1.claim?.commands

  assert.deepEqual(seam.commands(), ['npm test', 'npm run lint'])
  assert.deepEqual([stored.sha, stored.key], [SHA, COMMANDS_KEY])
  assert.ok(Date.parse(stored.at), stored.at)

  const restarted = createDriver(manifest, {
    notify: () => {},
    cleanup: async () => {},
    collectFacts: async () => ({ ...gateFacts(manifest, gate.pr), ...gate.facts }),
    runAgent: (_, pr, options) => {
      roles.push(options.role)
      return new Promise(() => {})
    },
    runCommand: seam.runCommand,
  })

  // preVerified would wait for the verifier, which never ends.
  await restarted.advance(setup.pr)

  assert.deepEqual(seam.commands(), ['npm test', 'npm run lint'])
  assert.deepEqual(roles, ['verify'])
  assert.deepEqual(placeOf(restarted.ledger.prs.A1), ['verify', 'running', 'verify'])
})

test('pre-verify commands: passed', async () => {
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: commandSeam().runCommand })

  await preVerified(setup)

  assertWaitsForVerifier(setup.entry)
  assert.deepEqual([setup.entry.reportUnchecked, setup.entry.fix?.firstRun ?? false], [false, false])
  assert.deepEqual({ ...setup.entry.claim?.commands, at: null }, { sha: SHA, at: null, key: COMMANDS_KEY })
})

test('pre-verify commands: failed-required', async () => {
  const seam = commandSeam({ 'npm test': commandRun({ exitCode: 1, tail: 'not ok 3 - parses an empty list\n' }) })
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })

  await preVerified(setup)

  assert.deepEqual(placeOf(setup.entry), ['implement', 'waiting', 'slot'])
  assert.equal(setup.entry.fix.reason, 'commands')
  assert.equal(setup.entry.claim?.commands, null)
})

test('pre-verify commands: dropped', async () => {
  const cases = [
    { name: 'stopped', outcome: commandRun({ exitCode: null, signal: 'SIGTERM', stopped: true }) },
    { name: 'claim moved', change: (entry) => (entry.claim.sha = NEW_HEAD) },
  ]

  for (const { name, change = () => {}, outcome = commandRun() } of cases) {
    const job = deferred()
    const seam = commandSeam({ 'npm test': () => job.promise })
    const { driver, pr, entry } = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })

    await driver.advance(pr)
    change(entry)
    job.resolve(outcome)
    await waitFor(() => !driver.running.has('A1'), `the job to end (${name})`)

    assert.deepEqual(placeOf(entry), ['pre-verify', 'waiting', 'slot'], name)
    assert.equal(entry.claim?.commands, null, name)
  }

  // Another stage keeps the status it moved to.
  const job = deferred()
  const seam = commandSeam({ 'npm test': () => job.promise })
  const { driver, pr, entry } = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })

  await driver.advance(pr)
  toFix(entry, 'CI is red', 'The test fails.', { code: 'ci-red', at: new Date().toISOString() })
  job.resolve(commandRun())
  await waitFor(() => !driver.running.has('A1'), 'the job to end (another stage)')

  assert.deepEqual(placeOf(entry), ['implement', 'waiting', 'slot'])
  assert.equal(entry.claim?.commands, null)
})

test('pre-verify: a note queued while the commands run sends the PR to a fix when they pass, with no free slot', async () => {
  const job = deferred()
  const seam = commandSeam({ 'npm test': () => job.promise })
  const { manifest, driver, pr, entry } = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })

  await driver.advance(pr)

  assert.deepEqual(apply(manifest, driver, { cmd: 'note', id: 'A1', text: 'Rename the flag.' }), [
    { id: 'A1', kind: 'note-queued', stage: 'pre-verify', status: 'running', code: 'commands' },
  ])

  manifest.policy.concurrency = 0
  job.resolve(commandRun())
  await waitFor(() => !driver.running.has('A1'), 'the commands to finish')

  assert.deepEqual(placeOf(entry), ['implement', 'waiting', 'slot'])
  assert.deepEqual([entry.fix.reason, entry.fix?.text], ['maintainer-note', 'answer from the maintainer'])
  assert.equal(entry.notes.queued, 'Rename the flag.')
  assert.equal(entry.claim?.commands.sha, SHA)
  assert.equal(kindsSince(manifest).at(-1), 'needs-fix')
})

test('pre-verify: a review comment on a PR whose commands passed becomes a fix after the quiet period, as on a claim', async () => {
  const comment = {
    id: 501,
    user: { login: 'maint' },
    body: 'Please rename the flag.',
    created_at: new Date(Date.now() - 10 * 60_000).toISOString(),
  }

  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: commandSeam().runCommand })
  const { manifest, driver, entry, github } = setup

  await preVerified(setup)
  assertWaitsForVerifier(entry)

  manifest.repo.maintainers = ['maint']
  manifest.policy.concurrency = 0
  github.answer([
    prRoute(),
    runsRoute(SHA),
    { path: 'repos/example/widgets/pulls/11/comments', body: [] },
    { path: 'repos/example/widgets/pulls/11/reviews', body: [] },
    { path: 'repos/example/widgets/issues/11/comments', body: [comment] },
  ])

  await driver.tick()

  assert.ok(kindsSince(manifest).includes('review-feedback'))
  assert.deepEqual(placeOf(entry), ['implement', 'waiting', 'slot'])
  assert.deepEqual([entry.fix.reason, entry.fix?.text], ['maintainer-review', 'maintainer review'])
})

const FINDINGS = 'Blocking findings:\n- F1: cli.mjs:40 swallows the error.'
const FIX_OWED = {
  state: 'needs_fix',
  pr: 11,
  claimedSha: SHA,
  sessionId: 'session-1',
  fixReason: 'verifier findings',
  fixNote: FINDINGS,
  attempts: { implement: 1, fix: 0, verify: 1, brief: 0 },
}

const PREVIOUS_RUN = 'Your previous run for this reason ended without a final report'

// A1 owes a fix for the verifier's findings. Its first fix run, started
// through the driver, ends with `first`. Every later run never ends.
function failedFix(first) {
  return failedFixOf(FIX_OWED, first)
}

// failedFix with A1 as `known` before the run.
async function failedFixOf(known, first) {
  let started = 0
  const setup = modelDriver({ A1: known }, { result: () => (started++ === 0 ? Promise.resolve(first) : new Promise(() => {})) })

  await launched(setup, 'fix', { reason: setup.entry.fix?.text, note: setup.entry.fix?.note })
  await waitFor(() => !setup.driver.running.has('A1'), 'the fix run to end')

  return setup
}

// The prompt of the fix run that follows, kept session or fresh.
async function nextFixPrompt(setup, { fresh }) {
  await setup.driver.advance(setup.pr)
  await waitFor(() => setup.calls.length === 2, 'the next fix run')

  const next = setup.calls[1]

  assert.equal(next.resume, !fresh)
  assert.ok(next.prompt.includes(fresh ? 'Reason you were started: **verifier findings**.' : 'reason: **verifier findings**.'), next.prompt)
  assert.ok(next.prompt.includes(FINDINGS), next.prompt)
  assert.equal(next.prompt.includes('previous run ended without a report'), false)

  return next.prompt
}

test("a failed fix run for the verifier's findings resumes with them, with the session kept and with it lost", async () => {
  const failure = agentResult({ ok: false, error: 'error_during_execution' })

  for (const { name, ending, fresh } of [
    { name: 'session kept', ending: failure, fresh: false },
    { name: 'session lost', ending: { ...failure, sessionMissing: true }, fresh: true },
  ]) {
    const setup = await failedFix(ending)

    assert.deepEqual(placeOf(setup.entry), ['implement', 'waiting', 'backoff'], name)
    assert.deepEqual([setup.entry.fix.reason, setup.entry.fix.note], ['verifier-findings', FINDINGS], name)

    setup.entry.backoff.until = null

    const prompt = await nextFixPrompt(setup, { fresh })

    assert.ok(prompt.includes(`${PREVIOUS_RUN} (error_during_execution).`), name)
  }
})

test('a stopped fix run gives the attempt back with no backoff and resumes with the same reason and note, with the session kept and with it lost', async () => {
  const stopped = agentResult({ ok: false, error: 'stopped', stopped: true, costUsd: 0, seconds: 0 })

  for (const { name, ending, fresh } of [
    { name: 'session kept', ending: stopped, fresh: false },
    { name: 'session lost', ending: { ...stopped, sessionMissing: true }, fresh: true },
  ]) {
    const setup = await failedFix(ending)
    const { entry } = setup

    assert.deepEqual(placeOf(entry), ['implement', 'waiting', 'slot'], name)
    assert.deepEqual([entry.attempts.fix, entry.refunds], [0, 1], name)
    assert.deepEqual([entry.backoff.until, entry.backoff.failures], [null, 0], name)
    assert.deepEqual([entry.fix.reason, entry.fix.note, entry.fix?.text], ['verifier-findings', FINDINGS, 'verifier findings'], name)

    const prompt = await nextFixPrompt(setup, { fresh })

    assert.ok(prompt.includes(`${PREVIOUS_RUN} (stopped).`), name)
  }
})

test('a fix run whose process never started gives the attempt back however long its start took, within the refunds of a PR', async () => {
  const notStarted = agentResult({ ok: false, error: 'spawn docker ENOENT', costUsd: 0, seconds: 90, notStarted: true })

  for (const { name, known, ending, budget } of [
    { name: 'not started', known: FIX_OWED, ending: notStarted, budget: [0, 1] },
    { name: 'refunds spent', known: { ...FIX_OWED, refunds: 5 }, ending: notStarted, budget: [1, 5] },
    { name: 'started', known: FIX_OWED, ending: { ...notStarted, notStarted: false }, budget: [1, 0] },
  ]) {
    const { entry } = await failedFixOf(known, ending)

    assert.deepEqual([entry.attempts.fix, entry.refunds], budget, name)
    assert.equal(entry.backoff.failures, 1, name)
    assert.deepEqual(placeOf(entry), ['implement', 'waiting', 'backoff'], name)
  }
})

// A1 with a session, whose runs end with the results pushed to `results`.
function sessionCostDriver(known) {
  const results = []
  const setup = modelDriver({ A1: known }, { result: () => Promise.resolve(results.shift()) })

  return { ...setup, results }
}

// Launches a run and waits for it to end with `reported`, the cost Claude
// Code would write in its result line.
async function runsTo(setup, role, reported, options) {
  const before = setup.calls.length

  setup.results.push(agentResult({ ok: false, error: 'error_during_execution', costUsd: reported }))
  setup.driver.launch(setup.pr, role, options)
  await waitFor(() => setup.calls.length > before && !setup.driver.running.has('A1'), `the ${role} run to end`)
  setup.entry.backoff.until = null

  return setup.calls.at(-1)
}

function recordedCosts(setup) {
  return Object.values(setup.driver.ledger.data.runs).map((record) => record.costUsd)
}

const OWED = { reason: 'verifier findings', note: FINDINGS }

test('a resumed fix run records only the cost it added, in its record, its done event and the entry', async () => {
  const setup = sessionCostDriver({ state: 'pending' })
  const { entry } = setup
  const implement = await runsTo(setup, 'implement', 2)

  assert.equal(implement.resume, false)
  assert.equal(entry.session?.costUsd, 2)

  const first = await runsTo(setup, 'fix', 3.5, OWED)

  assert.equal(first.resume, true)
  assert.equal(first.sessionId, implement.sessionId)
  assert.equal(entry.session?.costUsd, 3.5)

  await runsTo(setup, 'fix', 4, OWED)

  assert.deepEqual(recordedCosts(setup), [2, 1.5, 0.5])
  assert.equal(entry.costUsd, 4)
  assert.equal(entry.session?.costUsd, 4)

  const events = eventsSince(setup.manifest)

  assert.deepEqual(
    events.filter((event) => event.kind === 'fix-done').map((event) => [event.cost, event.reportedCost]),
    [
      [1.5, 3.5],
      [0.5, 4],
    ],
  )

  assert.equal(events.find((event) => event.kind === 'implement-done').reportedCost, undefined)
})

test('a fix run that starts a new session after the session was lost records its cost as reported', async () => {
  const setup = sessionCostDriver({ ...FIX_OWED, sessionCostUsd: 3 })
  const { entry } = setup

  setup.results.push(agentResult({ ok: false, error: 'no session', costUsd: 0, sessionMissing: true }))
  setup.driver.launch(setup.pr, 'fix', OWED)
  await waitFor(() => entry.session === null && !setup.driver.running.has('A1'), 'the lost session')

  assert.equal(entry.session, null)
  entry.backoff.until = null

  const fresh = await runsTo(setup, 'fix', 1.75, OWED)

  assert.equal(fresh.resume, false)
  assert.deepEqual(recordedCosts(setup), [0, 1.75])
  assert.equal(entry.costUsd, 1.75)
  assert.equal(entry.session?.costUsd, 1.75)
  assert.deepEqual(
    eventsSince(setup.manifest).filter((event) => event.reportedCost !== undefined),
    [],
  )
})

test('a resumed fix run that reports no cost records 0 and keeps the session cost', async () => {
  const setup = sessionCostDriver({ ...FIX_OWED, sessionCostUsd: 3 })
  const { entry } = setup

  const resumed = await runsTo(setup, 'fix', 0, OWED)

  assert.equal(resumed.resume, true)
  assert.deepEqual(recordedCosts(setup), [0])
  assert.equal(entry.costUsd, 0)
  assert.equal(entry.session?.costUsd, 3)
})

test('a verify run between two fixes changes neither the session cost nor the cost of the next fix', async () => {
  const setup = sessionCostDriver({ ...FIX_OWED, sessionCostUsd: 2, costUsd: 2 })
  const { entry } = setup

  await runsTo(setup, 'fix', 3.5, OWED)
  await runsTo(setup, 'verify', 9, { sha: SHA })

  assert.equal(entry.session?.costUsd, 3.5)

  await runsTo(setup, 'fix', 4, OWED)

  assert.deepEqual(recordedCosts(setup), [1.5, 9, 0.5])
  assert.equal(entry.costUsd, 13)
  assert.equal(entry.session?.costUsd, 4)
})

test('pre-verify: a new head or changed commands run the commands again', async () => {
  const seam = commandSeam()
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })
  const { manifest, entry, gate, tools, github } = setup

  await preVerified(setup)

  manifest.gates = gatesWith({ preVerify: { required: ['npm test', 'npm run build'], recommended: ['npm run lint'] } })

  await preVerified(setup)

  assert.deepEqual(seam.commands(), ['npm test', 'npm run lint', 'npm test', 'npm run build', 'npm run lint'])

  entry.claim.sha = NEW_HEAD
  entry.claim.at = at(5)
  gate.pr = { headRefOid: NEW_HEAD }
  github.answer([prRoute({ head: { sha: NEW_HEAD } }), runsRoute(NEW_HEAD)])
  tools.answer([
    { tool: 'git', args: 'rev-parse HEAD', stdout: NEW_HEAD },
    { tool: 'git', args: '', stdout: '' },
  ])

  await preVerified(setup)

  assert.equal(seam.calls.length, 8)
  assert.equal(entry.claim?.results.sha, NEW_HEAD)
  assertWaitsForVerifier(entry)
})

test('pre-verify: the evidence keeps the whole summary and the end of the output, 300 characters at most', async () => {
  const tail = `${'x'.repeat(1000)}\nthe last line of the output\n`
  const seam = commandSeam({ 'npm test': commandRun({ exitCode: 1, tail }) })
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })

  await preVerified(setup)

  const event = eventsSince(setup.manifest).find((item) => item.item === 'npm test')

  assert.equal(event.evidence.length, 300)
  assert.ok(event.evidence.startsWith('exit 1: xxx'), event.evidence)
  assert.ok(event.evidence.endsWith('x\nthe last line of the output'), event.evidence)
})

const READY_GATE = gatesWith({
  ready: { required: ['npm ci'], recommended: ['npm run docs'] },
  preVerify: { required: ['npm test'], recommended: ['npm run lint'] },
})

test('ready: the ready commands run first, required then recommended, before the pre-verify commands, and each event carries its stage', async () => {
  const seam = commandSeam()
  const setup = verifiableDriver({ gates: READY_GATE, runCommand: seam.runCommand })
  const { manifest, driver, pr, entry, agentCalls } = setup

  await preVerified(setup)

  assert.deepEqual(seam.commands(), ['npm ci', 'npm run docs', 'npm test', 'npm run lint'])
  assert.deepEqual(
    entry.claim?.results.results.map((record) => [record.command, record.stage, record.level]),
    [
      ['npm ci', 'ready', 'required'],
      ['npm run docs', 'ready', 'recommended'],
      ['npm test', 'preVerify', 'required'],
      ['npm run lint', 'preVerify', 'recommended'],
    ],
  )

  assert.deepEqual(eventsSince(manifest), [
    ...CLAIM_PASSES,
    commandCheckEvent('ready', 'npm ci', 'required', 'pass', 'exit 0'),
    commandCheckEvent('ready', 'npm run docs', 'recommended', 'pass', 'exit 0'),
    commandCheckEvent('preVerify', 'npm test', 'required', 'pass', 'exit 0'),
    commandCheckEvent('preVerify', 'npm run lint', 'recommended', 'pass', 'exit 0'),
  ])

  await driver.advance(pr)

  assert.deepEqual(placeOf(entry), ['verify', 'running', 'verify'])
  assert.deepEqual(agentCalls, [{ id: 'A1', role: 'verify' }])
  assert.equal(seam.calls.length, 4)
})

test('ready: a failed required ready command sends the PR back as a ready check, and no pre-verify command or verifier runs', async () => {
  const tail = 'npm error code ERESOLVE\n'
  const seam = commandSeam({ 'npm ci': commandRun({ exitCode: 1, tail }) })
  const setup = verifiableDriver({ gates: READY_GATE, runCommand: seam.runCommand })
  const { manifest, entry, agentCalls } = setup

  entry.report = { status: 'READY', headSha: SHA, gates: [] }

  await preVerified(setup)

  assert.deepEqual(seam.commands(), ['npm ci'])
  assert.deepEqual(placeOf(entry), ['implement', 'waiting', 'slot'])
  assert.equal(entry.fix?.text, 'ready check')
  assert.deepEqual(agentCalls, [])
  assert.deepEqual(eventsSince(manifest), [
    ...CLAIM_PASSES,
    commandCheckEvent('ready', 'npm ci', 'required', 'fail', `exit 1: ${tail.trim()}`),
    { id: 'A1', kind: 'needs-fix', reason: 'ready check' },
  ])

  for (const part of [
    'The driver ran the required commands at `a1a1a1a`. These failed:',
    '### `npm ci`\n\nexit 1\n\n```\nnpm error code ERESOLVE\n```',
    'This is a ready command of your self-check (step 7). Your READY report does not list it in `gates`.',
  ]) {
    assert.ok(entry.fix?.note.includes(part), part)
  }
})

test('ready: a failed recommended ready command lets the pre-verify commands run, and the verifier sees it', async () => {
  const tail = 'docs/a.html: broken link #gates\n'
  const seam = commandSeam({ 'npm run docs': commandRun({ exitCode: 1, tail }) })
  const setup = verifiableDriver({ gates: READY_GATE, runCommand: seam.runCommand })
  const { manifest, driver, pr, entry, agentCalls, prompts } = setup

  await preVerified(setup)

  assert.deepEqual(seam.commands(), ['npm ci', 'npm run docs', 'npm test', 'npm run lint'])
  assertWaitsForVerifier(entry)
  assert.deepEqual(agentCalls, [])
  assert.deepEqual(eventsSince(manifest).slice(CLAIM_PASSES.length + 1, CLAIM_PASSES.length + 2), [
    commandCheckEvent('ready', 'npm run docs', 'recommended', 'fail', `exit 1: ${tail.trim()}`),
  ])

  await driver.advance(pr)

  assert.deepEqual(placeOf(entry), ['verify', 'running', 'verify'])
  assert.deepEqual(agentCalls, [{ id: 'A1', role: 'verify' }])

  const section = prompts[0].indexOf('\n## Recommended commands that failed\n')

  assert.ok(section > -1, prompts[0])
  assert.ok(prompts[0].indexOf(`### \`npm run docs\`\n\nexit 1\n\n\`\`\`\n${tail.trim()}\n\`\`\``, section) > section, prompts[0])
})

test('ready: with ready commands only, the job runs, and the note says the READY report claimed exit 0 for a command that failed', async () => {
  const seam = commandSeam({ 'npm test': commandRun({ exitCode: 1, tail: 'not ok 3 - parses an empty list\n' }) })
  const gates = gatesWith({ ready: { required: ['npm test'] } })
  const setup = verifiableDriver({ gates, runCommand: seam.runCommand })
  const { entry } = setup

  entry.report = { status: 'READY', headSha: SHA, gates: [{ command: 'npm test', exitCode: 0, tail: 'tests 12, pass 12' }] }

  await preVerified(setup)

  assert.equal(entry.report.headSha, entry.claim?.sha)
  assert.deepEqual(seam.commands(), ['npm test'])
  assert.deepEqual(placeOf(entry), ['implement', 'waiting', 'slot'])
  assert.equal(entry.fix?.text, 'ready check')
  assert.ok(entry.fix?.note.includes('Your READY report says it exited 0 at this head.'), entry.fix?.note)
  assert.ok(entry.fix?.note.includes("The driver's run decides."), entry.fix?.note)
})

test('ready: a command in both gates.ready.required and gates.preVerify.required runs twice and logs two events', async () => {
  const seam = commandSeam()
  const gates = gatesWith({ ready: { required: ['npm test'] }, preVerify: { required: ['npm test'] } })
  const setup = verifiableDriver({ gates, runCommand: seam.runCommand })

  await preVerified(setup)

  assert.deepEqual(seam.commands(), ['npm test', 'npm test'])
  assert.deepEqual(eventsSince(setup.manifest), [
    ...CLAIM_PASSES,
    commandCheckEvent('ready', 'npm test', 'required', 'pass', 'exit 0'),
    commandCheckEvent('preVerify', 'npm test', 'required', 'pass', 'exit 0'),
  ])
})

test('ready: a change to gates.ready alone runs the commands again on the same head', async () => {
  const seam = commandSeam()
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })
  const { manifest, driver, pr, entry, agentCalls } = setup

  await preVerified(setup)

  manifest.gates = gatesWith({ ready: { recommended: ['npm run docs'] }, preVerify: COMMANDS_GATE.preVerify })

  await preVerified(setup)

  assert.deepEqual(seam.commands(), ['npm test', 'npm run lint', 'npm run docs', 'npm test', 'npm run lint'])
  assert.equal(entry.claim?.sha, SHA)
  assertWaitsForVerifier(entry)
  assert.deepEqual(agentCalls, [])

  await driver.advance(pr)

  assert.equal(seam.calls.length, 5)
  assert.deepEqual(placeOf(entry), ['verify', 'running', 'verify'])
})

// verifiableDriver's fake git once a command left `leftover` in the
// worktree. git reports it until a reset, and the reset cleans the tree.
function leftoverRules(leftover) {
  const clean = [
    { tool: 'git', args: 'rev-parse HEAD', stdout: SHA },
    { tool: 'git', args: '', stdout: '' },
  ]

  return [
    { tool: 'git', args: 'status --porcelain', stdout: leftover },
    { tool: 'git', args: 'reset --quiet --hard', stdout: '', next: clean },
    ...clean,
  ]
}

function gitLines(tools) {
  return tools
    .calls()
    .filter((call) => call.tool === 'git')
    .map((call) => call.args.join(' '))
}

test('pre-verify: a job that starts saves the cleanup it owes, and a job that ends clears it', async () => {
  const job = deferred()
  const seam = commandSeam({ 'npm test': () => job.promise })
  const { manifest, driver, pr, entry } = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })

  await driver.advance(pr)

  assert.equal(entry.commandsCleanup, SHA)
  assert.equal(readLedger(manifest).prs.A1.commandsCleanup, SHA)

  job.resolve(commandRun())
  await waitFor(() => !driver.running.has('A1'), 'the job to end')

  assert.equal(entry.commandsCleanup, null)
  assert.equal(readLedger(manifest).prs.A1.commandsCleanup, null)
})

test('pre-verify: what a stopped job left in the worktree is cleaned before the next driver runs the commands again', async () => {
  const outcomes = {}
  const seam = commandSeam(outcomes)
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })
  const { manifest, tools, gate } = setup

  // The first run writes a file and is stopped. The run after it passes.
  outcomes['npm test'] = () => {
    outcomes['npm test'] = commandRun()
    tools.answer(leftoverRules('?? test-output.log'))

    return Promise.resolve(commandRun({ exitCode: null, signal: 'SIGTERM', stopped: true }))
  }

  await preVerified(setup)

  assert.equal(readLedger(manifest).prs.A1.commandsCleanup, SHA)

  const restarted = createDriver(manifest, {
    notify: () => {},
    cleanup: async () => {},
    collectFacts: async () => ({ ...gateFacts(manifest, gate.pr), ...gate.facts }),
    runAgent: () => new Promise(() => {}),
    runCommand: seam.runCommand,
  })

  await preVerified(setup, restarted)

  const entry = restarted.ledger.prs.A1

  assert.ok(gitLines(tools).some((line) => line.endsWith(`reset --quiet --hard ${SHA}`)))
  assert.ok(gitLines(tools).some((line) => line.endsWith('clean -fdq')))
  assertWaitsForVerifier(entry)
  assert.equal(entry.commandsCleanup, null)
  assert.deepEqual(seam.commands(), ['npm test', 'npm test', 'npm run lint'])
  assert.equal(kindsSince(manifest).includes('needs-fix'), false)
  assert.deepEqual(
    entry.claim?.results.results.map((record) => [record.command, record.result]),
    [
      ['npm test', 'pass'],
      ['npm run lint', 'pass'],
    ],
  )
})

test('pre-verify: what a job that threw after a command left is cleaned before the commands run again', async () => {
  const outcomes = {}
  const seam = commandSeam(outcomes)
  const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })
  const { manifest, entry, tools } = setup
  const leftover = leftoverRules('?? test-output.log')

  // The command writes a file, and git fails once when the driver reads the worktree after it.
  outcomes['npm test'] = () => {
    outcomes['npm test'] = commandRun()
    tools.answer([{ tool: 'git', args: 'status --porcelain', code: 128, stderr: 'fatal: index file corrupt', next: leftover }])

    return Promise.resolve(commandRun())
  }

  await preVerified(setup)

  assert.equal(kindsSince(manifest).at(-1), 'on-done-error')
  assert.deepEqual(placeOf(entry), ['pre-verify', 'waiting', 'slot'])
  assert.equal(entry.commandsCleanup, SHA)

  entry.backoff.until = null

  await preVerified(setup)

  assert.ok(gitLines(tools).some((line) => line.endsWith(`reset --quiet --hard ${SHA}`)))
  assertWaitsForVerifier(entry)
  assert.equal(entry.commandsCleanup, null)
  assert.deepEqual(seam.commands(), ['npm test', 'npm test', 'npm run lint'])
  assert.equal(kindsSince(manifest).includes('needs-fix'), false)
})

test('pre-verify: a cleanup owed for a worktree that is gone only clears', async () => {
  const { manifest, driver, tools, github } = tickDriver({
    A1: { ...CLAIMED, state: 'needs_fix', fixReason: 'pre-verify check', preVerifyCleanup: SHA },
  })

  const entry = driver.ledger.prs.A1

  await driver.advance(manifest.prs.find((item) => item.id === 'A1'))

  assert.equal(entry.commandsCleanup, null)
  assert.deepEqual(tools.calls(), [])
  assert.deepEqual(github.requests(), [])
})

test('log-failed: a run whose transcript could not be written says so once, right after its done event', async () => {
  const result = agentResult({ ok: false, error: 'error_during_execution', logError: 'EISDIR: illegal operation on a directory' })
  const setup = modelDriver({ A1: { state: 'pending' } }, { result: () => Promise.resolve(result) })

  const { logName: run } = await launched(setup, 'implement')
  await waitFor(() => setup.driver.running.size === 0, 'the run to end')

  assert.equal(run, 'A1-01-implement-2')
  assert.deepEqual(kindsSince(setup.manifest), ['implement-start', 'implement-done', 'log-failed'])
  assert.deepEqual(eventsSince(setup.manifest).at(-1), { id: 'A1', kind: 'log-failed', run, error: result.logError })
})

const ACCOUNT_ERROR = 'synthetic usage limit reached, it resets in five hours'
const ACCOUNT_NOTICE = '-: account limit reached, the rollout is held (rollout release --all)'

// An implement run of A1 that ends on the account limit. `hold` is the rollout's hold before it.
async function accountFailure({ error = ACCOUNT_ERROR, hold = null } = {}) {
  const result = agentResult({ ok: false, account: true, error })
  const setup = modelDriver({ A1: { state: 'pending' } }, { result: () => Promise.resolve(result) })

  setup.driver.ledger.data.hold = structuredClone(hold)
  await launched(setup, 'implement')
  await waitFor(() => setup.driver.running.size === 0, 'the run to end')

  return { ...setup, held: eventsSince(setup.manifest).filter((event) => event.kind === 'held') }
}

test('account limit: a run that hits it holds the rollout by the driver, with its error as the reason, and notifies', async () => {
  const { driver, held, notices } = await accountFailure()
  const { hold } = driver.ledger.data

  assert.ok(Date.parse(hold?.at), JSON.stringify(hold))
  assert.deepEqual(hold, { at: hold.at, by: 'driver', reason: ACCOUNT_ERROR })
  assert.deepEqual(held, [{ id: '-', kind: 'held', scope: 'rollout', by: 'driver', reason: ACCOUNT_ERROR }])
  assert.deepEqual(notices, [ACCOUNT_NOTICE])
})

test('account limit: the reason is the error cut to 200 characters, or account limit when the run gave none', async () => {
  const long = await accountFailure({ error: 'x'.repeat(300) })
  const none = await accountFailure({ error: null })

  assert.equal(long.driver.ledger.data.hold.reason, 'x'.repeat(200))
  assert.equal(none.driver.ledger.data.hold.reason, 'account limit')
})

test('account limit: a maintainer hold already in place stays, no held is logged, and the notice still goes out', async () => {
  const hold = { at: at(5), by: 'maintainer', reason: null }
  const { driver, held, notices } = await accountFailure({ hold })

  assert.deepEqual(driver.ledger.data.hold, hold)
  assert.deepEqual(held, [])
  assert.deepEqual(notices, [ACCOUNT_NOTICE])
})

test('account limit: release --all lifts the hold of the driver', async () => {
  const { manifest, driver } = await accountFailure()

  assert.deepEqual(apply(manifest, driver, { cmd: 'release', all: true }), [{ id: '-', kind: 'released', scope: 'rollout', stillHeld: [] }])
  assert.equal(driver.ledger.data.hold, null)
})

// What reaches process.on(name) until the test ends.
function recorded(context, name) {
  const seen = []
  const record = (reason) => seen.push(reason)

  process.on(name, record)
  context.after(() => process.off(name, record))

  return seen
}

const FAILED_RUN = agentResult({ ok: false, error: 'error_during_execution' })

// `start` starts a job and returns its driver and a `finish` that ends it.
// The job ends while a directory blocks the ledger's temp file. Returns the
// ledger as stored once the directory is gone and a tick saved it.
async function endWithSaveBlocked(context, start) {
  const rejections = recorded(context, 'unhandledRejection')
  const { manifest, driver, finish } = await start()
  const blocker = join(manifest.dir, 'ledger.json.' + process.pid + '.tmp')

  mkdirSync(blocker)
  finish()
  await waitFor(() => driver.running.size === 0, 'the job to end')
  await new Promise((resolve) => setImmediate(resolve))

  assert.deepEqual(rejections, [])
  assert.equal(driver.running.size, 0)

  // The fixture has other PRs and free slots.
  driver.ledger.data.hold = { at: at(1), by: 'maintainer', reason: null }

  const before = readEvents(manifest).length
  await driver.runTick()
  const tickErrors = eventsSince(manifest, before).filter((event) => event.kind === 'tick-error')

  assert.equal(tickErrors.length, 1)
  assert.equal(tickErrors[0].count, 1)
  assert.match(tickErrors[0].error, /EISDIR/)

  rmSync(blocker, { recursive: true })
  await driver.runTick()

  return readLedger(manifest)
}

test('job end: a ledger save that fails after an implement run is printed, the driver goes on, and the next tick counts one failed tick', async (context) => {
  const job = deferred()

  const stored = await endWithSaveBlocked(context, async () => {
    const setup = modelDriver({ A1: { state: 'pending' } }, { result: () => job.promise })

    await launched(setup, 'implement')

    return { ...setup, finish: () => job.resolve(FAILED_RUN) }
  })

  assert.deepEqual(placeOf(stored.prs.A1), ['implement', 'waiting', 'held'])
})

test('job end: a ledger save that fails after a brief is printed, the driver goes on, and the next tick counts one failed tick', async (context) => {
  const job = deferred()

  const stored = await endWithSaveBlocked(context, async () => {
    const setup = modelDriver({ A1: { state: 'pending' } }, { result: () => job.promise })

    rmSync(setup.pr.brief)
    await launched(setup, 'brief')

    return { ...setup, finish: () => job.resolve(FAILED_RUN) }
  })

  assert.ok(stored.runs['A1-01-brief-write'].endedAt, JSON.stringify(stored.runs))
})

test('job end: a ledger save that fails after a delegate is printed, the driver goes on, and the next tick counts one failed tick', async (context) => {
  const job = deferred()
  const calls = []

  const stored = await endWithSaveBlocked(context, async () => {
    const runAgent = (_, pr, options) => {
      calls.push(options)

      return job.promise
    }

    const setup = tickDriver(
      { A1: { state: 'blocked', blocked: { kind: 'needs-decision', question: 'Keep the old flag?', evidence: '' }, pr: 11 } },
      { policy: { concurrency: 5, delegate: {} }, runAgent },
    )

    const pr = setup.manifest.all.find((item) => item.id === 'A1')

    mkdirSync(worktreePath(setup.manifest, pr), { recursive: true })
    mkdirSync(dirname(pr.brief), { recursive: true })
    writeFileSync(pr.brief, '# A1\n')
    setup.tools.answer([{ tool: 'git', args: '', stdout: '' }])
    await setup.driver.advance(pr)
    await waitFor(() => calls.length > 0, 'the delegate run')

    return { ...setup, finish: () => job.resolve(FAILED_RUN) }
  })

  assert.ok(stored.runs['A1-01-delegate'].endedAt, JSON.stringify(stored.runs))
})

test('job end: a ledger save that fails after a pre-verify job is printed, the driver goes on, and the next tick counts one failed tick', async (context) => {
  const job = deferred()

  const stored = await endWithSaveBlocked(context, async () => {
    const seam = commandSeam({ 'npm test': () => job.promise })
    const setup = verifiableDriver({ gates: COMMANDS_GATE, runCommand: seam.runCommand })

    await setup.driver.advance(setup.pr)
    await waitFor(() => seam.calls.length > 0, 'the command')

    return { ...setup, finish: () => job.resolve(commandRun({ exitCode: 1 })) }
  })

  assert.deepEqual(placeOf(stored.prs.A1), ['implement', 'waiting', 'held'])
})

test('job end: an error handler that throws when the event log fails is printed, and the job still leaves running and saves the ledger', async (context) => {
  const rejections = recorded(context, 'unhandledRejection')
  const job = deferred()
  const setup = modelDriver({ A1: { state: 'pending' } }, { result: () => job.promise })
  const events = join(setup.manifest.dir, 'events.jsonl')

  await launched(setup, 'implement')
  rmSync(events)
  mkdirSync(events)
  job.resolve(FAILED_RUN)
  await waitFor(() => setup.driver.running.size === 0, 'the job to end')
  await new Promise((resolve) => setImmediate(resolve))

  assert.deepEqual(rejections, [])
  assert.equal(setup.driver.running.size, 0)
  // onDone threw on its first event, before it moved the status on.
  assert.deepEqual(placeOf(readLedger(setup.manifest).prs.A1), ['implement', 'running', 'implement'])
})
