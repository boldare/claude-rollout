import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { freshPr } from '../lib/ledger.mjs'
import { ENTRY_MEMBERS, strictEntry } from './strict-entry.mjs'
import { VERSION_THREE_FIELDS } from './version-three-ledgers.mjs'

// A version 4 entry no longer has the version 3 names at its top level. tsc catches a stale read in a .ts module
// that types the entry, but reads no .mjs or .js file, so this test reads every reader line by line instead.
// lib/migrations.ts reads version 3 on purpose: its step is what turns those names into version 4.

const ROOT = new URL('../', import.meta.url)

// The version 3 names a version 4 entry does not have.
const GONE = VERSION_THREE_FIELDS.filter((name) => !ENTRY_MEMBERS.includes(name))
const NAMES = GONE.join('|')

// The word entry, or prs[...] or prs?.[...] with any receiver, then `.name` or `?.name` as a whole word.
const READ = new RegExp(String.raw`(?:(?<![\w$])entry|(?<![\w$])prs(?:\?\.)?\[[^\]]*\])\??\.(?:${NAMES})(?![\w$])`)
// The members a destructuring takes from the word entry: `const { a, b: c, d = 1 } = entry`.
const DESTRUCTURING = /\{([^{}]*)\}\s*=\s*(?<![\w$])entry(?![\w$])/

function isComment(line) {
  const start = line.trim()

  return start.startsWith('//') || start.startsWith('/*') || start.startsWith('*')
}

function destructured(line) {
  const match = DESTRUCTURING.exec(line)

  if (!match) {
    return []
  }

  return match[1].split(',').map((part) =>
    part
      .split(/[:=]/)[0]
      .trim()
      .replace(/^\.\.\./, ''),
  )
}

function readsVersionThree(line) {
  return !isComment(line) && (READ.test(line) || destructured(line).some((name) => GONE.includes(name)))
}

// Every .mjs and .ts module of lib and its subfolders but the migrations, every file of bin and every .js file of ui.
function sources() {
  const lib = readdirSync(new URL('lib/', ROOT), { recursive: true })
    .filter((name) => name.endsWith('.mjs') || name.endsWith('.ts'))
    .map((name) => `lib/${name}`)
    .filter((file) => file !== 'lib/migrations.ts')

  const bin = readdirSync(new URL('bin/', ROOT), { withFileTypes: true })
    .filter((item) => item.isFile())
    .map((item) => `bin/${item.name}`)

  const ui = readdirSync(new URL('ui/', ROOT), { recursive: true })
    .filter((name) => name.endsWith('.js'))
    .map((name) => `ui/${name}`)

  return [...lib, ...bin, ...ui].sort().map((file) => ({ file, lines: readFileSync(new URL(file, ROOT), 'utf8').split('\n') }))
}

test('entry reads: the 40 version 3 names a version 4 entry no longer has', () => {
  assert.equal(GONE.length, 40)
  assert.deepEqual(
    [...GONE].sort(),
    [
      'escalationRun',
      'fixReason',
      'fixNote',
      'verified',
      'approved',
      'pendingNote',
      'noteHistory',
      'verdict',
      'ready',
      'implementCutOff',
      'sessionId',
      'sessionCostUsd',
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
      'mergeSha',
      'commands',
      'preVerify',
      'preVerifyCleanup',
      'closedFrom',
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
    ].sort(),
  )
})

test('entry reads: a read of a version 3 name on an entry, through prs[...] or a destructuring, is a read', () => {
  const lines = [
    'const sha = entry.claimedSha',
    'if (entry?.verified) {',
    'return prs[id].approved',
    'const run = ledger.prs?.[pr.id]?.escalationRun ?? null',
    'context.ledger.prs[head.id].verified',
    'const { claimedAt, claimedSha: sha } = entry',
    'const { verified } = entry',
    'say(id, { run: setup.entry.fixNote })',
    'entry.commands?.sha === job.sha',
  ]

  for (const line of lines) {
    assert.equal(readsVersionThree(line), true, line)
  }
})

test('entry reads: a version 4 path, a longer name, another receiver or a comment is no read', () => {
  const lines = [
    'entry.commandsCleanup',
    'entry.claim.commands',
    'entry.claim?.sha',
    'entry.verification?.sha',
    'detail.verified',
    'row.approved',
    'manifest.gates.preVerify',
    'entryOf(pr).ready',
    'const { verification, approval } = entry',
    'const { claimedSha } = stored',
    '// entry.claimedSha was the version 3 name',
    ' * entry.verified held it',
  ]

  for (const line of lines) {
    assert.equal(readsVersionThree(line), false, line)
  }
})

test('entry reads: no file of lib, bin or ui reads a version 3 name on an entry', () => {
  const reads = sources().flatMap(({ file, lines }) =>
    lines.flatMap((line, index) => (readsVersionThree(line) ? [`${file}:${index + 1}: ${line.trim()}`] : [])),
  )

  assert.deepEqual(reads, [])
})

test('strictEntry: a read of a version 3 name throws, and a read of any version 4 member does not, whatever the stage', () => {
  const entry = { ...freshPr('merge'), pr: 7 }
  const merge = strictEntry(entry)

  assert.throws(() => merge.claimedSha, /claimedSha, which no version 4 entry has/)
  assert.throws(() => merge.verified, /verified/)
  assert.equal(merge.claim, null)
  assert.equal(merge.fix, undefined)
  assert.equal(merge.verification, null)
  assert.equal(JSON.stringify(merge), JSON.stringify(entry))
  assert.equal(merge[Symbol.iterator], undefined)
  assert.equal(merge.then, undefined)
  assert.equal(typeof merge.hasOwnProperty, 'function')
})
