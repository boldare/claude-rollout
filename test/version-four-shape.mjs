import assert from 'node:assert/strict'

// The members of a version 4 entry, as lib/state.ts types them: what every entry carries, what each stage owns, the
// members of each group, of a note record and of the five status codes that gain members.

export const BASE = [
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

export const OWN = {
  brief: [],
  implement: ['fix'],
  'pre-verify': [],
  verify: [],
  merge: ['verification'],
  merged: ['verification', 'merged'],
}

export const GROUPS = {
  notified: ['gateChecks', 'codeScanningUnavailable', 'codeScanningWait', 'approval', 'githubBlocked', 'ready', 'wouldMerge'],
  backoff: ['failures', 'until'],
  notes: ['queued', 'records'],
  delegate: ['runs', 'lastQuestion', 'limitNotified', 'answers'],
  brief: ['scope', 'heads', 'drift', 'answers', 'previewConflict'],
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

export const NOTE_RECORD = ['at', 'by', 'channel', 'text', 'answers', 'run']
export const GAINED = { delegate: ['asked'], dispute: ['run', 'note'], 'attempts-exhausted': ['run'], errors: ['run'], closed: ['from'] }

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

// A brief entry keeps a stored number. From verify on a PR has one, and pre-verify parks a first report before it.
function checkPr(result, label) {
  if (result.stage === 'brief' || result.stage === 'implement' || result.stage === 'merged') {
    assert.ok(result.pr === null || typeof result.pr === 'number', label)
  } else if (result.stage === 'verify' || result.stage === 'merge') {
    assert.equal(typeof result.pr, 'number', label)
  } else if (result.stage === 'pre-verify') {
    assert.ok(typeof result.pr === 'number' || (result.pr === null && result.reportUnchecked), label)
  }
}

// A save drops a member that is undefined, so the stored entry would lack it.
function checkDefined(value, label) {
  if (value === null || typeof value !== 'object') {
    return
  }

  for (const [key, member] of Object.entries(value)) {
    assert.notEqual(member, undefined, `${label}: ${key} is undefined`)
    checkDefined(member, `${label}.${key}`)
  }
}

// The entry has exactly the members of its stage, and each group, note record and gained status its own, and no
// member is undefined. `ordered` holds the members to the order the step writes them.
export function checkShape(result, label, { ordered = false } = {}) {
  const keys = (value) => (ordered ? Object.keys(value) : Object.keys(value).sort())
  const listed = (members) => (ordered ? members : [...members].sort())

  assert.deepEqual(keys(result), listed([...BASE, 'status', 'pr', ...OWN[result.stage]]), label)

  for (const [group, members] of Object.entries(GROUPS)) {
    if (result[group] !== null && result[group] !== undefined) {
      assert.deepEqual(keys(result[group]), listed(members), `${label}: ${group}`)
    }
  }

  for (const record of result.notes.records) {
    assert.deepEqual(keys(record), listed(NOTE_RECORD), `${label}: a note record`)
  }

  checkGained(result.status, label)
  checkPr(result, label)
  checkDefined(result, label)
}
