import { execFile } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { briefDrift } from '../lib/driver/runs.ts'
import { approveRefusal, currentGate, judge } from '../lib/judge.mjs'
import { withDefaults, writtenBriefs } from '../lib/ledger.mjs'
import { loadManifest } from '../lib/manifest.mjs'
import { migrated } from '../lib/migrations.ts'
import { delegatePrompt, fixPrompt, implementPrompt, verifyPrompt } from '../lib/prompts.mjs'
import { traceOf } from '../lib/trace.ts'
import { briefDriftRead } from '../lib/transitions.ts'
import { prDetail, prRows, readEvents, runsOf } from '../lib/view.mjs'
import { strictEntry } from './strict-entry.mjs'
import { AT, HEAD, MAINTAINER, NOW, PATCH, REVIEW_AT, STOPPED_AT } from './version-three-ledgers.mjs'

// What every reader shows for a rollout directory that test/version-three-ledgers.mjs built: the rows, the detail
// of every PR, the card, the four prompts, the gate and the trace. The recorder and test/readers.test.mjs both call
// readerOutputs, so the recorded files and the test read the same thing.

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BIN = join(ROOT, 'bin', 'rollout.mjs')
const CARD_WORKERS = 6
const runFile = promisify(execFile)

const POLICIES = {
  'human, inbox': { merge: 'human', approval: 'inbox' },
  'human, github': { merge: 'human', approval: 'github' },
  auto: { merge: 'auto' },
}

// Object members sorted by name, with no null or undefined member. A reader tests `== null` or truthiness, so it
// never tells a missing member from a null one, and neither does the comparison.
function canonical(value) {
  if (Array.isArray(value)) {
    return value.map(canonical)
  }

  if (value === null || typeof value !== 'object') {
    return value
  }

  const members = Object.keys(value)
    .sort()
    .filter((key) => value[key] !== null && value[key] !== undefined)

  return Object.fromEntries(members.map((key) => [key, canonical(value[key])]))
}

function canonicalText(value) {
  return `${JSON.stringify(canonical(value), null, 2)}\n`
}

// One block per PR, in manifest order: a line with its id, then its text.
function blocks(texts) {
  return texts.map(([id, text]) => `=== ${id}\n${text.endsWith('\n') ? text : `${text}\n`}`).join('')
}

// On macOS the temp dir is a link: /var/… is /private/var/…, which contains it, so the real path goes first.
function withoutPaths(text, dir) {
  return text.replaceAll(realpathSync(dir), '<rollout>').replaceAll(dir, '<rollout>')
}

// An open, mergeable PR with green checks on a green base, which one maintainer approved on GitHub. The files and
// commits pass the manifest's policy, so a verified and approved entry reaches merge.
function gateFacts(manifest, pr, entry) {
  return {
    pr: {
      number: entry.pr,
      state: 'OPEN',
      isDraft: false,
      baseRefName: manifest.repo.base,
      headRefName: pr.branch,
      headRefOid: HEAD,
      labels: [manifest.label],
      title: pr.title,
      body: 'Summary',
      mergeable: 'MERGEABLE',
      author: entry.author,
    },
    depsPending: [],
    files: [{ status: 'modified', path: 'src/widgets/importer.mjs' }],
    addedLines: [{ path: 'src/widgets/importer.mjs', text: 'export const FORMATS = 2' }],
    commits: [{ sha: HEAD, message: pr.title }],
    changesets: [],
    patchId: PATCH,
    baseIsAncestor: true,
    checks: { state: 'green', missing: [], pending: [], failing: [] },
    mainChecks: { state: 'green', missing: [], pending: [], failing: [] },
    reviews: [{ user: MAINTAINER, state: 'APPROVED', at: REVIEW_AT }],
  }
}

function gateOf(manifest, pr, entry) {
  const verdicts = Object.entries(POLICIES).map(([name, policy]) => {
    const under = { ...manifest, policy: { ...manifest.policy, ...policy } }

    return [name, { judge: judge(under, pr, entry, gateFacts(under, pr, entry)), approveRefusal: approveRefusal(under, entry) }]
  })

  return { currentGate: currentGate(entry), ...Object.fromEntries(verdicts) }
}

// Each entry as the driver holds it once it opened the ledger. A reader gets it wrapped, so a read of a version 3
// name throws.
function driverEntries(manifest, ledger, events) {
  const opened = migrated(ledger, { events, briefs: writtenBriefs(manifest), at: AT })

  return { prs: opened.prs, entryOf: (id) => strictEntry(withDefaults(opened.prs[id])) }
}

// The implement launch reads the drift into the entry. A copy keeps it out of the other readers.
function implementPrompts(manifest, { prs, entryOf }) {
  return manifest.all
    .filter((pr) => entryOf(pr.id).stage === 'implement')
    .map((pr) => {
      const entry = structuredClone(withDefaults(prs[pr.id]))

      briefDriftRead(entry, briefDrift(entry.brief.heads, prs))

      return [pr.id, implementPrompt(manifest, pr, strictEntry(entry))]
    })
}

// As advance and launch pass them: the fix note with the queued note after it.
function fixPrompts(manifest, { entryOf }) {
  return manifest.all
    .filter((pr) => {
      const entry = entryOf(pr.id)

      return entry.stage === 'implement' && entry.fix && entry.fix.reason !== 'no-report'
    })
    .map((pr) => {
      const entry = entryOf(pr.id)
      const note = [entry.fix.note, entry.notes.queued].filter(Boolean).join('\n\n')

      return [pr.id, fixPrompt(manifest, pr, entry, { reason: entry.fix.text, note, head: entry.claim?.sha ?? null, previous: null })]
    })
}

function verifyPrompts(manifest, { entryOf }) {
  return manifest.all
    .filter((pr) => entryOf(pr.id).stage === 'verify')
    .map((pr) => [pr.id, verifyPrompt(manifest, pr, entryOf(pr.id), entryOf(pr.id).claim?.sha ?? null)])
}

function delegatePrompts(manifest, { entryOf }) {
  return manifest.all
    .filter((pr) => {
      const { status } = entryOf(pr.id)

      return status?.kind === 'running' && status.code === 'delegate'
    })
    .map((pr) => [pr.id, delegatePrompt(manifest, pr, entryOf(pr.id))])
}

// The card of each PR as `rollout card` prints it, a few processes at a time. The lock names this process, so each
// card sees a running driver.
async function cards(manifest) {
  const ids = manifest.all.map((pr) => pr.id)
  const texts = new Map()
  let next = 0

  async function worker() {
    while (next < ids.length) {
      const id = ids[next]

      next += 1

      const { stdout } = await runFile(process.execPath, [BIN, 'card', id, '--dir', manifest.dir], {
        cwd: ROOT,
        env: { ...process.env, COLUMNS: '1000' },
      })

      texts.set(id, stdout)
    }
  }

  await Promise.all(Array.from({ length: CARD_WORKERS }, worker))

  return ids.map((id) => [id, texts.get(id)])
}

function rows(manifest, ledger, events) {
  const now = Date.parse(NOW)
  const running = { running: true, stoppedAt: null, now }
  const stopped = { running: false, stoppedAt: STOPPED_AT, now }

  return {
    running: prRows(manifest, ledger, events, runsOf(ledger, events, { driverRunning: true }), running),
    stopped: prRows(manifest, ledger, events, runsOf(ledger, events, { driverRunning: false }), stopped),
  }
}

function details(manifest, ledger, events) {
  const runs = runsOf(ledger, events, { driverRunning: true })
  const driver = { running: true, stoppedAt: null, now: Date.parse(NOW) }

  return Object.fromEntries(manifest.all.map((pr) => [pr.id, prDetail(manifest, ledger, events, runs, pr.id, driver)]))
}

// A map from each file name in test/golden/readers/ to its text, with the rollout directory's path as <rollout>.
export async function readerOutputs(dir) {
  const manifest = loadManifest(dir)
  const ledger = JSON.parse(readFileSync(join(dir, 'ledger.json'), 'utf8'))
  const events = readEvents(manifest)
  const held = driverEntries(manifest, ledger, events)
  const gates = manifest.all.map((pr) => [pr.id, gateOf(manifest, pr, held.entryOf(pr.id))])
  const traces = manifest.all.map((pr) => [pr.id, traceOf(manifest, pr.id, held.entryOf(pr.id), ledger.runs, { now: NOW })])

  const outputs = new Map([
    ['rows.json', canonicalText(rows(manifest, ledger, events))],
    ['details.json', canonicalText(details(manifest, ledger, events))],
    ['cards.txt', blocks(await cards(manifest))],
    ['implement-prompts.txt', blocks(implementPrompts(manifest, held))],
    ['fix-prompts.txt', blocks(fixPrompts(manifest, held))],
    ['verify-prompts.txt', blocks(verifyPrompts(manifest, held))],
    ['delegate-prompts.txt', blocks(delegatePrompts(manifest, held))],
    ['gate.json', canonicalText(Object.fromEntries(gates))],
    ['traces.json', `${JSON.stringify(Object.fromEntries(traces), null, 2)}\n`],
  ])

  return new Map([...outputs].map(([name, text]) => [name, withoutPaths(text, dir)]))
}
