import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lockHolder } from '../lib/ledger.mjs'
import { sleptMs } from '../lib/machine.mjs'
import { loadManifest } from '../lib/manifest.mjs'
import { changeSignature } from '../lib/rollouts.mjs'
import { currentLedger } from '../lib/view.mjs'
import { formatCursor, itemLine, keyHash, parseCursor, standingItems } from '../lib/wakes.ts'
import { nextCommand, POLL_MS, SAVE_GRACE_MS, START_GRACE_MS, STALE_MS, waitForItems } from '../lib/wait.ts'
import { at, gonePid, makeRollout, sampleStatus } from './fixtures.mjs'

const BIN = fileURLToPath(new URL('../bin/rollout.mjs', import.meta.url))
const READS = { signature: changeSignature, ledger: currentLedger, holder: lockHolder, sleptMs }
// A wait still running past this much fake time never returns, and fails its test.
const FAKE_LIMIT_MS = 8 * 60 * 60_000
const OTHER_SKILL = '/Users/u/.claude/skills/rollout'
const MERGE_SHA = 'f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0'
const MINUTE = 60_000
const HOUR = 60 * MINUTE

function running() {
  return { stage: 'implement', status: sampleStatus('running', 'implement'), pr: null }
}

function needsApproval(pr) {
  return { stage: 'merge', status: sampleStatus('needs-you', 'approve'), pr }
}

function obstacle() {
  return { stage: 'implement', status: sampleStatus('needs-you', 'obstacle'), pr: null }
}

function mergedBy(by, pr) {
  return { stage: 'merged', status: null, pr, merged: { by, at: at(50), sha: MERGE_SHA, from: 'merge', verified: by === 'driver' } }
}

function quietPrs() {
  return { A1: running(), A2: running(), A3: running() }
}

// A rollout with a live lock and an empty event log, unless the overrides say otherwise.
function rollout(overrides = {}) {
  const dir = makeRollout({ prs: quietPrs(), events: [], logs: {}, ...overrides })

  return { dir, manifest: loadManifest(dir) }
}

let mtimeSeconds = Math.floor(Date.now() / 1000) - 3600

// Each write gets its own mtime, so the signature sees it whatever the size.
function bumped(file) {
  mtimeSeconds += 1
  utimesSync(file, mtimeSeconds, mtimeSeconds)
}

function setMtime(file, ms) {
  utimesSync(file, ms / 1000, ms / 1000)
}

function writeLedger(dir, change, indent = 2) {
  const file = join(dir, 'ledger.json')
  const ledger = JSON.parse(readFileSync(file, 'utf8'))

  change(ledger)
  writeFileSync(file, JSON.stringify(ledger, null, indent))
  bumped(file)
}

function setEntry(dir, id, entry) {
  writeLedger(dir, (ledger) => {
    ledger.prs[id] = { ...ledger.prs[id], ...entry }
  })
}

function appendText(dir, text) {
  const file = join(dir, 'events.jsonl')

  appendFileSync(file, text)
  bumped(file)
}

function appendEvents(dir, ...events) {
  appendText(dir, events.map((event) => `${JSON.stringify(event)}\n`).join(''))
}

function eventsSize(dir) {
  return statSync(join(dir, 'events.jsonl')).size
}

function ledgerMtime(dir) {
  return statSync(join(dir, 'ledger.json')).mtimeMs
}

function driverStart(skill) {
  const event = { at: at(0), id: '-', kind: 'driver-start', prs: ['A1', 'A2', 'A3'], dryRun: false, merge: 'human', pid: process.pid }

  return skill === undefined ? event : { ...event, skill }
}

function readerError(manifest) {
  try {
    currentLedger(manifest)
  } catch (error) {
    return error.message
  }

  throw new Error('the ledger reads')
}

function versionFive(dir) {
  writeLedger(dir, (ledger) => {
    ledger.version = 5
  })
}

// Runs a wait on a fake clock. Each step runs once the fake time since the start reaches its `at`, inside the
// sleep that gets there. A step with `jump` adds that much to the clock, as a machine that sleeps would.
async function waitOn(manifest, { cursor = null, merged = [], steps = [], reads = {} } = {}) {
  const start = Date.now()
  const pending = [...steps].sort((left, right) => left.at - right.at)
  let clock = start

  async function sleep(ms) {
    clock += ms

    if (clock - start > FAKE_LIMIT_MS) {
      throw new Error('the wait never returned')
    }

    while (pending.length > 0 && pending[0].at <= clock - start) {
      const step = pending.shift()

      clock += step.jump ?? 0
      step.run?.()
    }
  }

  const result = await waitForItems({ manifest, merged, cursor, now: () => clock, sleep, reads: { ...READS, ...reads } })

  return { ...result, elapsed: clock - start }
}

function countedLedger() {
  const counter = { calls: 0 }

  counter.read = (manifest, now) => {
    counter.calls += 1

    return currentLedger(manifest, now)
  }

  return counter
}

function ids(items) {
  return items.map((item) => (item.scope === 'moment' ? item.event.kind : (item.id ?? item.key)))
}

test('wait: with no cursor every standing item present wakes it at once, and from its cursor only an item written later does', async () => {
  const { dir, manifest } = rollout({ prs: { A1: needsApproval(11), A2: obstacle(), A3: running() } })
  const first = await waitOn(manifest)

  assert.equal(first.exit, 0)
  assert.equal(first.elapsed, 0)
  assert.equal(first.message, null)
  assert.deepEqual(first.items.map(itemLine), standingItems(currentLedger(manifest), manifest).map(itemLine))
  assert.deepEqual(ids(first.items), ['A1', 'A2'])

  const later = await waitOn(manifest, {
    cursor: parseCursor(first.cursor),
    steps: [{ at: 60_000, run: () => setEntry(dir, 'A3', obstacle()) }],
  })

  assert.equal(later.exit, 0)
  assert.equal(later.elapsed, 60_000)
  assert.deepEqual(ids(later.items), ['A3'])
})

test('wait: an item written mid-wait wakes it on the next poll, and a rewrite that keeps stage, code and since wakes nothing', async () => {
  const { dir, manifest } = rollout({ prs: { A1: needsApproval(11), A2: running(), A3: running() } })
  const first = await waitOn(manifest)
  const ledger = countedLedger()
  const rewrite = () => writeLedger(dir, () => {}, 4)

  const later = await waitOn(manifest, {
    cursor: parseCursor(first.cursor),
    reads: { ledger: ledger.read },
    steps: [
      { at: 10_000, run: rewrite },
      { at: 21_000, run: () => setEntry(dir, 'A2', obstacle()) },
    ],
  })

  assert.equal(later.exit, 0)
  assert.equal(later.elapsed, 22_000)
  assert.deepEqual(ids(later.items), ['A2'])
  assert.equal(ledger.calls, 3)
})

test('wait: with nothing changing for 100 polls, the ledger is read once, by the first full read', async () => {
  const { dir, manifest } = rollout()
  const ledger = countedLedger()
  let callsBefore = null

  const result = await waitOn(manifest, {
    reads: { ledger: ledger.read },
    steps: [
      {
        at: 101 * POLL_MS,
        run: () => {
          callsBefore = ledger.calls
          setEntry(dir, 'A1', obstacle())
        },
      },
    ],
  })

  assert.equal(callsBefore, 1)
  assert.equal(result.exit, 0)
  assert.deepEqual(ids(result.items), ['A1'])
  assert.equal(ledger.calls, 2)
})

test('wait: a moment waits for the save of ledger.json at or after its time, and the standing items read then come with it', async () => {
  const { dir, manifest } = rollout()
  const momentAt = ledgerMtime(dir) + MINUTE
  const moment = { at: new Date(momentAt).toISOString(), id: 'A1', kind: 'command-rejected', reason: 'unknown PR' }

  const result = await waitOn(manifest, {
    steps: [
      {
        at: 10_000,
        run: () => {
          appendEvents(dir, moment)
          setEntry(dir, 'A2', obstacle())
          setMtime(join(dir, 'ledger.json'), momentAt - 1000)
        },
      },
      { at: 30_000, run: () => setMtime(join(dir, 'ledger.json'), momentAt) },
    ],
  })

  assert.equal(result.exit, 0)
  assert.equal(result.elapsed, 30_000)
  assert.deepEqual(ids(result.items), ['A2', 'command-rejected'])
  assert.equal(itemLine(result.items[1]), 'A1 command-rejected {"reason":"unknown PR"}')
  assert.equal(parseCursor(result.cursor).offset, eventsSize(dir))
})

test('wait: with no save, a moment waits a tick plus 15 s of fake time at most', async () => {
  const tickSeconds = 30
  const { dir, manifest } = rollout({ policy: { tickSeconds } })
  const momentAt = ledgerMtime(dir) + HOUR
  const moment = { at: new Date(momentAt).toISOString(), id: '-', kind: 'manifest-rejected', error: 'prs.A9: no brief' }

  const result = await waitOn(manifest, {
    steps: [
      {
        at: 10_000,
        run: () => {
          appendEvents(dir, moment)
          setEntry(dir, 'A2', obstacle())
          setMtime(join(dir, 'ledger.json'), momentAt - MINUTE)
        },
      },
    ],
  })

  const deadline = 10_000 + tickSeconds * 1000 + SAVE_GRACE_MS

  assert.equal(result.exit, 0)
  assert.ok(result.elapsed >= deadline && result.elapsed < deadline + POLL_MS, String(result.elapsed))
  assert.deepEqual(ids(result.items), ['A2', 'manifest-rejected'])
})

test('wait: a base-red moment and the base-red standing item wake it once, and a wait from that cursor not again', async () => {
  const { dir, manifest } = rollout()
  const red = { stage: 'merge', status: sampleStatus('waiting', 'base-red'), pr: 11 }
  const moment = { at: at(5), id: '-', kind: 'base-red', sha: MERGE_SHA, failing: ['test'] }

  const result = await waitOn(manifest, {
    steps: [
      {
        at: 10_000,
        run: () => {
          appendEvents(dir, moment)
          setEntry(dir, 'A1', red)
        },
      },
    ],
  })

  assert.equal(result.exit, 0)
  assert.deepEqual(ids(result.items), ['base-red'])
  assert.equal(result.items[0].scope, 'moment')
  assert.ok(parseCursor(result.cursor).keys.includes(keyHash('base-red')))

  const later = await waitOn(manifest, {
    cursor: parseCursor(result.cursor),
    steps: [{ at: 20_000, run: () => setEntry(dir, 'A2', obstacle()) }],
  })

  assert.equal(later.elapsed, 20_000)
  assert.deepEqual(ids(later.items), ['A2'])
})

test('wait: with no driver and every PR merged, it reports finished at once, from the log or made up', async () => {
  const prs = { A1: mergedBy('driver', 11), A2: mergedBy('driver', 12), A3: mergedBy('github', 13) }
  const finished = { at: at(90), id: '-', kind: 'finished', prs: 3 }
  const logged = rollout({ prs, lock: false })

  appendEvents(logged.dir, driverStart(), finished)

  const fromLog = await waitOn(logged.manifest)

  assert.equal(fromLog.exit, 0)
  assert.equal(fromLog.elapsed, 0)
  assert.deepEqual(fromLog.items.map(itemLine), ['- finished {"prs":3}'])
  assert.equal(fromLog.cursor, formatCursor({ offset: eventsSize(logged.dir), keys: [] }))

  const { manifest } = rollout({ prs, lock: false })
  const madeUp = await waitOn(manifest)

  assert.equal(madeUp.exit, 0)
  assert.deepEqual(madeUp.items.map(itemLine), ['- finished'])
})

test('wait: with no driver and PRs open it gives up after 15 s, and follows a lock taken within them', async () => {
  const { dir, manifest } = rollout({ lock: false })
  const alone = await waitOn(manifest)

  assert.equal(alone.exit, 2)
  assert.ok(alone.elapsed >= START_GRACE_MS && alone.elapsed < START_GRACE_MS + POLL_MS, String(alone.elapsed))
  assert.equal(alone.message, `no driver runs for demo and it has not finished (start it with: rollout.mjs run --dir ${dir})`)
  assert.deepEqual(alone.items, [])

  const lock = () => writeFileSync(join(dir, 'driver.lock'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
  const followed = await waitOn(manifest, {
    steps: [
      { at: 6_000, run: lock },
      { at: 40_000, run: () => setEntry(dir, 'A3', obstacle()) },
    ],
  })

  assert.equal(followed.exit, 0)
  assert.equal(followed.elapsed, 40_000)
  assert.deepEqual(ids(followed.items), ['A3'])
})

test('wait: when the lock goes, a moment left in the log wakes it, and none ends it with exit 2', async () => {
  const finished = rollout()
  const finishedAt = new Date(ledgerMtime(finished.dir) + HOUR).toISOString()

  const woken = await waitOn(finished.manifest, {
    steps: [
      {
        at: 10_000,
        run: () => {
          appendEvents(finished.dir, { at: finishedAt, id: '-', kind: 'finished' })
          rmSync(join(finished.dir, 'driver.lock'))
        },
      },
    ],
  })

  assert.equal(woken.exit, 0)
  assert.equal(woken.elapsed, 10_000)
  assert.deepEqual(woken.items.map(itemLine), ['- finished'])

  const rejected = rollout()
  const moment = { at: finishedAt, id: 'A2', kind: 'approval-rejected', reason: 'nothing to approve' }
  const other = await waitOn(rejected.manifest, {
    steps: [
      {
        at: 10_000,
        run: () => {
          appendEvents(rejected.dir, moment)
          rmSync(join(rejected.dir, 'driver.lock'))
        },
      },
    ],
  })

  assert.equal(other.exit, 0)
  assert.deepEqual(ids(other.items), ['approval-rejected'])

  const stopped = rollout()
  const start = { at: at(30), id: 'A1', kind: 'implement-start', run: 'A1-02-implement' }
  const gone = await waitOn(stopped.manifest, {
    steps: [
      {
        at: 10_000,
        run: () => {
          appendEvents(stopped.dir, start)
          setEntry(stopped.dir, 'A1', obstacle())
          rmSync(join(stopped.dir, 'driver.lock'))
        },
      },
    ],
  })

  assert.equal(gone.exit, 2)
  assert.equal(gone.message, 'the driver of demo stopped')
  assert.deepEqual(gone.items, [])
  assert.deepEqual(parseCursor(gone.cursor), { offset: eventsSize(stopped.dir), keys: [] })
})

test('wait: a dead pid in the lock, or a lock that changes hands, ends the wait with exit 2', async () => {
  const dead = rollout()
  const pid = await gonePid()
  const deadLock = () => writeFileSync(join(dead.dir, 'driver.lock'), JSON.stringify({ pid, at: at(0) }))
  const left = await waitOn(dead.manifest, { steps: [{ at: 10_000, run: deadLock }] })

  assert.equal(left.exit, 2)
  assert.equal(left.elapsed, 10_000)
  assert.equal(left.message, 'the driver of demo stopped')

  const handed = rollout()
  const otherLock = () => writeFileSync(join(handed.dir, 'driver.lock'), JSON.stringify({ pid: process.ppid, at: at(0) }))
  const moved = await waitOn(handed.manifest, { steps: [{ at: 10_000, run: otherLock }] })

  assert.equal(moved.exit, 2)
  assert.equal(moved.elapsed, 10_000)
  assert.equal(moved.message, 'the driver of demo stopped')
})

test('wait: a heartbeat unchanged for 30 minutes of awake time ends it, counted from the start and reset by a beat', async () => {
  const { dir, manifest } = rollout()
  const heartbeat = join(dir, 'heartbeat')

  setMtime(heartbeat, Date.now() - 2 * HOUR)

  const stale = await waitOn(manifest)

  assert.equal(stale.exit, 2)
  assert.equal(stale.elapsed, STALE_MS)
  assert.equal(stale.message, `the driver of demo (pid ${process.pid}) has not written its heartbeat for 30 minutes of awake time`)

  const beaten = await waitOn(manifest, { steps: [{ at: 20 * MINUTE, run: () => bumped(heartbeat) }] })

  assert.equal(beaten.exit, 2)
  assert.equal(beaten.elapsed, 50 * MINUTE)
})

test('wait: a stale heartbeat takes three ticks when they are longer, and the time the machine slept does not count', async () => {
  const slow = rollout({ policy: { tickSeconds: 900 } })
  const ticks = await waitOn(slow.manifest)

  assert.equal(ticks.exit, 2)
  assert.equal(ticks.elapsed, 45 * MINUTE)
  assert.match(ticks.message, /for 45 minutes of awake time$/)

  const { manifest } = rollout()
  const slept = await waitOn(manifest, { steps: [{ at: 10 * MINUTE, jump: 3 * HOUR }] })

  assert.equal(slept.exit, 2)
  assert.equal(slept.elapsed, 3 * HOUR + STALE_MS)
  assert.match(slept.message, /for 30 minutes of awake time$/)
})

test('wait: a ledger this copy cannot read ends it with the reader message, and names the skill the driver runs from', async () => {
  const plain = rollout()

  versionFive(plain.dir)

  const unread = await waitOn(plain.manifest)

  assert.equal(unread.exit, 2)
  assert.equal(unread.elapsed, 0)
  assert.match(readerError(plain.manifest), /version 5, written by a newer driver/)
  assert.equal(unread.message, readerError(plain.manifest))

  const named = rollout({ lock: false })

  appendEvents(named.dir, driverStart(named.manifest.home))
  versionFive(named.dir)

  const withSkill = await waitOn(named.manifest)

  assert.equal(withSkill.exit, 2)
  assert.equal(withSkill.message, `${readerError(named.manifest)} The driver of demo runs from ${named.manifest.home}.`)
  assert.equal(withSkill.warning, null)
})

test('wait: a driver-start from another copy gives one warning with both paths, and the item still wakes it', async () => {
  const other = rollout({ prs: { A1: needsApproval(11), A2: running(), A3: running() } })

  appendEvents(other.dir, driverStart('/Users/u/old/rollout'), driverStart(OTHER_SKILL))

  const warned = await waitOn(other.manifest)

  assert.equal(warned.exit, 0)
  assert.deepEqual(ids(warned.items), ['A1'])
  assert.equal(warned.warning, `the driver of demo runs from ${OTHER_SKILL}, and this wait from ${other.manifest.home}`)

  for (const skill of [other.manifest.home, undefined]) {
    const { dir, manifest } = rollout({ prs: { A1: needsApproval(11), A2: running(), A3: running() } })

    appendEvents(dir, driverStart(skill))

    const quiet = await waitOn(manifest)

    assert.equal(quiet.exit, 0)
    assert.equal(quiet.warning, null)
  }
})

test('wait: a driver-start read later warns too, once', async () => {
  const { dir, manifest } = rollout()

  appendEvents(dir, driverStart(manifest.home))

  const result = await waitOn(manifest, {
    steps: [
      {
        at: 10_000,
        run: () => {
          appendEvents(dir, driverStart(OTHER_SKILL), driverStart('/Users/u/old/rollout'))
          setEntry(dir, 'A1', obstacle())
        },
      },
    ],
  })

  assert.equal(result.exit, 0)
  assert.equal(result.warning, `the driver of demo runs from ${OTHER_SKILL}, and this wait from ${manifest.home}`)
})

test('wait: a PR named in merged and merged before the start, by the driver or on GitHub, is reported at once', async () => {
  const { manifest } = rollout({ prs: { A1: mergedBy('driver', 11), A2: mergedBy('github', 12), A3: running() } })
  const result = await waitOn(manifest, { merged: ['A1', 'A2'] })
  const lines = result.items.map(itemLine)

  assert.equal(result.exit, 0)
  assert.equal(result.elapsed, 0)
  assert.deepEqual(lines, standingItems(currentLedger(manifest), manifest, ['A1', 'A2']).map(itemLine))
  assert.deepEqual(lines, ['- A1 merged as f0f0f0f by the driver', '- A2 merged as f0f0f0f on GitHub'])
})

test('wait: exit 2 with no read in between gives back the cursor it got', async () => {
  const { manifest } = rollout({ lock: false })
  const cursor = formatCursor({ offset: 120, keys: [keyHash('one'), keyHash('two')] })
  const result = await waitOn(manifest, { cursor: parseCursor(cursor) })

  assert.equal(result.exit, 2)
  assert.equal(result.cursor, cursor)
})

test('wait: exit 2 after reads gives their offset and the baseline without the keys that left', async () => {
  const { dir, manifest } = rollout({ prs: { A1: needsApproval(11), A2: running(), A3: running() } })
  const first = await waitOn(manifest)

  assert.deepEqual(parseCursor(first.cursor).keys, [keyHash(first.items[0].key)])

  const result = await waitOn(manifest, {
    cursor: parseCursor(first.cursor),
    steps: [
      {
        at: 10_000,
        run: () => {
          appendEvents(dir, { at: at(40), id: 'A1', kind: 'verify-start', run: 'A1-03-verify' })
          setEntry(dir, 'A1', running())
        },
      },
      { at: 20_000, run: () => rmSync(join(dir, 'driver.lock')) },
    ],
  })

  assert.equal(result.exit, 2)
  assert.equal(result.message, 'the driver of demo stopped')
  assert.equal(result.cursor, formatCursor({ offset: eventsSize(dir), keys: [] }))
})

test('wait: while a moment is held, the cursor of exit 2 stays before its line, counted in bytes', async () => {
  const { dir, manifest } = rollout()
  const note = { at: at(40), id: 'A1', kind: 'note-queued', text: 'zażółć gęślą jaźń ✓ 日本' }
  const moment = { at: new Date(ledgerMtime(dir) + HOUR).toISOString(), id: 'A1', kind: 'command-rejected', reason: 'zły ✓' }
  let momentOffset = null

  const result = await waitOn(manifest, {
    steps: [
      {
        at: 10_000,
        run: () => {
          appendEvents(dir, note)
          momentOffset = eventsSize(dir)
          appendEvents(dir, moment)
          setMtime(join(dir, 'ledger.json'), ledgerMtime(dir) - MINUTE)
        },
      },
      { at: 20_000, run: () => versionFive(dir) },
    ],
  })

  const text = readFileSync(join(dir, 'events.jsonl'), 'utf8')

  assert.equal(result.exit, 2)
  assert.equal(result.elapsed, 20_000)
  assert.equal(result.message, readerError(manifest))
  assert.notEqual(Buffer.byteLength(text), text.length)
  assert.deepEqual(parseCursor(result.cursor), { offset: momentOffset, keys: [] })
})

test('wait: an event with multi-byte text keeps the byte offset of the cursor right', async () => {
  const { dir, manifest } = rollout()

  appendEvents(dir, { at: at(40), id: 'A1', kind: 'note-queued', text: 'zażółć gęślą jaźń ✓ 日本' })

  const result = await waitOn(manifest, {
    steps: [{ at: 10_000, run: () => appendEvents(dir, { at: at(41), id: 'A1', kind: 'command-rejected', reason: 'zły ✓' }) }],
  })

  const text = readFileSync(join(dir, 'events.jsonl'), 'utf8')

  assert.equal(result.exit, 0)
  assert.deepEqual(result.items.map(itemLine), ['A1 command-rejected {"reason":"zły ✓"}'])
  assert.equal(parseCursor(result.cursor).offset, Buffer.byteLength(text))
  assert.notEqual(Buffer.byteLength(text), text.length)
})

test('wait: a partial last line is read only once it is complete', async () => {
  const { dir, manifest } = rollout()
  const line = JSON.stringify({ at: at(41), id: '-', kind: 'manifest-rejected', error: 'prs.A9: no brief' })

  const result = await waitOn(manifest, {
    steps: [
      { at: 10_000, run: () => appendText(dir, line) },
      { at: 20_000, run: () => appendText(dir, '\n') },
    ],
  })

  assert.equal(result.exit, 0)
  assert.equal(result.elapsed, 20_000)
  assert.deepEqual(ids(result.items), ['manifest-rejected'])
  assert.equal(parseCursor(result.cursor).offset, eventsSize(dir))
})

test('wait: a log shorter than the cursor offset was replaced, and is read from its start', async () => {
  const { dir, manifest } = rollout()

  appendEvents(dir, { at: at(1), id: 'A1', kind: 'implement-start' }, { at: at(2), id: 'A1', kind: 'command-rejected', reason: 'held' })

  const result = await waitOn(manifest, { cursor: { offset: 100_000, keys: [] } })

  assert.equal(result.exit, 0)
  assert.equal(result.elapsed, 0)
  assert.deepEqual(ids(result.items), ['command-rejected'])
  assert.equal(parseCursor(result.cursor).offset, eventsSize(dir))
})

test('wait: lines that are not JSON, not an object or lack a string at, id or kind are skipped', async () => {
  const { dir, manifest } = rollout()
  const bad = [
    'not json',
    '[1,2]',
    '"text"',
    JSON.stringify({ id: '-', kind: 'finished' }),
    JSON.stringify({ at: at(1), id: 7, kind: 'finished' }),
  ]

  const result = await waitOn(manifest, {
    steps: [
      { at: 10_000, run: () => appendText(dir, `${bad.join('\n')}\n`) },
      { at: 20_000, run: () => appendEvents(dir, { at: at(3), id: '-', kind: 'finished' }) },
    ],
  })

  assert.equal(result.exit, 0)
  assert.equal(result.elapsed, 20_000)
  assert.deepEqual(result.items.map(itemLine), ['- finished'])
})

test('nextCommand quotes a dir and ids only when the shell needs it, and puts --merged before --since', () => {
  assert.equal(nextCommand('/tmp/rollouts/demo', [], '12'), 'rollout.mjs wait --dir /tmp/rollouts/demo --since 12')
  assert.equal(nextCommand('/tmp/my rollouts/demo', [], '12'), "rollout.mjs wait --dir '/tmp/my rollouts/demo' --since 12")
  assert.equal(
    nextCommand("/tmp/it's/demo", ['A1', 'B2'], '12.0b6f2c1e'),
    "rollout.mjs wait --dir '/tmp/it'\\''s/demo' --merged A1,B2 --since 12.0b6f2c1e",
  )

  for (const dir of ['/tmp/my rollouts/demo', "/tmp/it's/demo", '/tmp/$HOME/`x`']) {
    const words = nextCommand(dir, [], '0').slice('rollout.mjs wait --dir '.length, -' --since 0'.length)
    const echoed = spawnSync('sh', ['-c', `printf '%s' ${words}`], { encoding: 'utf8' })

    assert.equal(echoed.stdout, dir)
  }
})

// The agent's variables would point the CLI at another rollout.
function cliEnv() {
  const env = { ...process.env }

  delete env.ROLLOUT_DIR
  delete env.ROLLOUT_ROOT
  delete env.ROLLOUT_ROLE

  return env
}

function cli(args, env = cliEnv()) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', cwd: dirname(BIN), env, timeout: 30_000 })
}

function hasNext(stdout) {
  return stdout.split('\n').some((line) => line.startsWith('next:'))
}

test('wait CLI: a bad call exits 1 on stderr, with no next line', () => {
  const { dir } = rollout({ prs: { A1: needsApproval(11), A2: running(), A3: running() } })
  const empty = mkdtempSync(join(tmpdir(), 'rollout-empty-'))
  const role = { ...cliEnv(), ROLLOUT_ROLE: 'worker' }
  const cases = [
    { args: ['wait', '--dir', dir, '--since', 'yesterday'], stderr: /--since/ },
    { args: ['wait', '--dir', dir, '--merged', 'A1,Z9'], stderr: /unknown or missing PR id: Z9/ },
    { args: ['wait', '--dir', empty], stderr: /manifest/ },
    { args: ['wait', '--dir', dir], env: role, stderr: /^rollout: agents cannot drive the rollout \(ROLLOUT_ROLE is set\)$/m },
  ]

  for (const { args, env, stderr } of cases) {
    const result = cli(args, env)

    assert.equal(result.status, 1, `${args.join(' ')}: ${result.stderr}`)
    assert.match(result.stderr, stderr)
    assert.equal(result.stdout, '')
    assert.ok(!hasNext(result.stdout))
  }
})

test('wait CLI: a ledger this copy cannot read exits 2 with a quoted next line', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'rollout-')), 'my rollout')
  const { manifest } = rollout({ dir })

  appendEvents(dir, { at: at(1), id: 'A1', kind: 'implement-start' })
  versionFive(dir)

  const result = cli(['wait', '--dir', dir])

  assert.equal(result.status, 2, result.stderr)
  assert.equal(result.stdout, `next: rollout.mjs wait --dir '${dir}' --since ${eventsSize(dir)}\n`)
  assert.equal(result.stderr, `${readerError(manifest)}\n`)
})

test('wait CLI: items print one per line, then the next line, with the warning once on stderr', () => {
  const { dir, manifest } = rollout({ prs: { A1: needsApproval(11), A2: obstacle(), A3: running() } })

  appendEvents(dir, driverStart(OTHER_SKILL))

  const result = cli(['wait', '--dir', dir, '--merged', 'A3, A3'])
  const items = standingItems(currentLedger(manifest), manifest)
  const cursor = formatCursor({ offset: eventsSize(dir), keys: items.map((item) => keyHash(item.key)) })
  const warning = `the driver of demo runs from ${OTHER_SKILL}, and this wait from ${manifest.home}`

  assert.equal(result.status, 0, result.stderr)
  assert.equal(items.length, 2)
  assert.equal(result.stdout, [...items.map(itemLine), `next: ${nextCommand(dir, ['A3'], cursor)}`, ''].join('\n'))
  assert.equal(result.stderr, `${warning}\n`)
})
