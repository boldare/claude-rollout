import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { questionHash } from '../lib/driver/loop.ts'
import { EVENT_KINDS } from '../lib/kinds.mjs'
import { freshPr } from '../lib/ledger.mjs'
import { STAGE_STATUSES } from '../lib/state.ts'
import {
  appeared,
  formatCursor,
  itemLine,
  keyHash,
  MOMENT_KINDS,
  momentItems,
  parseCursor,
  standingItems,
  WAITING_WAKES,
} from '../lib/wakes.ts'
import { at, sampleStatus } from './fixtures.mjs'

const MANIFEST = { all: [{ id: 'A1' }], repo: { base: 'main' }, policy: { delegate: null } }
const DELEGATE = { kinds: ['brief-questions', 'needs-decision', 'stuck'], maxPerPr: 2 }
const DRIVER_HOLD = { at: at(7), by: 'driver', reason: 'spend limit' }
const MERGE_SHA = 'feedface00feedface00feedface00feedface00'
const STEP_FAILURES = ['fetch-failed', 'outside-deps-failed', 'watch-base-failed']
const COUNTED = ['tick-error', ...STEP_FAILURES]

function entryOf(stage, kind, code) {
  return { ...freshPr(stage), status: sampleStatus(kind, code), pr: 11 }
}

function mergedEntry(by) {
  return { ...freshPr('merged'), pr: 11, merged: { by, at: at(90), sha: MERGE_SHA, from: 'merge', verified: true } }
}

function ledgerOf(prs, hold = null) {
  return { prs, hold }
}

function manifestOf(ids, delegate = null) {
  return { ...MANIFEST, all: ids.map((id) => ({ id })), policy: { delegate } }
}

function pairs() {
  return Object.entries(STAGE_STATUSES).flatMap(([stage, kinds]) =>
    Object.entries(kinds).flatMap(([kind, codes]) => codes.map((code) => ({ stage, kind, code }))),
  )
}

function eventOf(kind, detail = {}) {
  return { at: at(5), id: '-', kind, ...detail }
}

// One event of each moment kind, under its condition.
function momentEvents() {
  return MOMENT_KINDS.map((kind) => {
    if (COUNTED.includes(kind)) {
      return eventOf(kind, { error: 'boom', count: 5 })
    }

    return kind === 'outlived-process' ? eventOf(kind, { run: 'A1-01-implement', outcome: 'failed' }) : eventOf(kind)
  })
}

test('wakes: WAITING_WAKES names every waiting code once, and only an outside dependency and a red base need a person', () => {
  const waiting = [...new Set(Object.values(STAGE_STATUSES).flatMap((kinds) => kinds.waiting))]

  assert.equal(waiting.length, 18)
  assert.deepEqual(Object.keys(WAITING_WAKES).sort(), waiting.sort())
  assert.equal(WAITING_WAKES['outside-dependency'], 'pr')
  assert.equal(WAITING_WAKES['base-red'], 'rollout')

  const quiet = Object.entries(WAITING_WAKES).filter(([, wake]) => wake === 'quiet')

  assert.equal(quiet.length, 16)
})

test('wakes: every needs-you code of every stage gives one PR item, no running code gives one, and a waiting code only as its wake says', () => {
  for (const { stage, kind, code } of pairs()) {
    const entry = entryOf(stage, kind, code)
    const items = standingItems(ledgerOf({ A1: entry }), MANIFEST)
    const label = `${stage} · ${kind}: ${code}`

    if (kind === 'needs-you' || code === 'outside-dependency') {
      assert.equal(items.length, 1, label)
      assert.equal(items[0].scope, 'pr', label)
      assert.equal(items[0].key, `A1 ${stage} ${code} ${entry.status.since}`, label)
      assert.deepEqual([items[0].id, items[0].stage, items[0].kind, items[0].code], ['A1', stage, kind, code], label)
    } else if (code === 'base-red') {
      assert.deepEqual(
        items.map((item) => [item.scope, item.key]),
        [['rollout', 'base-red']],
        label,
      )
    } else {
      assert.deepEqual(items, [], label)
    }
  }

  const changes = standingItems(ledgerOf({ A1: entryOf('merge', 'needs-you', 'changes-requested') }), MANIFEST)

  assert.equal(changes[0].key, `A1 merge changes-requested ${at(60)}`)
})

test('wakes: a waiting code a newer driver added, a PR with no entry and a PR outside the manifest give nothing', () => {
  const unknown = { ...freshPr('merge'), status: { kind: 'waiting', code: 'newer-code', since: at(60) }, pr: 11 }
  const approve = entryOf('merge', 'needs-you', 'approve')

  assert.deepEqual(standingItems(ledgerOf({ A1: unknown }), MANIFEST), [])
  assert.deepEqual(standingItems(ledgerOf({}), MANIFEST), [])
  assert.deepEqual(standingItems(ledgerOf({ B1: approve }), MANIFEST), [])
})

test('wakes: a question the delegate takes gives no item, and the same question gives one once the delegate cannot take it', () => {
  const questions = [
    { stage: 'brief', code: 'brief-questions' },
    { stage: 'implement', code: 'decision' },
    { stage: 'implement', code: 'obstacle' },
  ]

  for (const { stage, code } of questions) {
    const entry = entryOf(stage, 'needs-you', code)

    // The sample's environment is never delegated.
    if (code === 'obstacle') {
      entry.status.question.kind = 'stuck'
    }

    const { question } = entry.status
    const handedBack = { ...entry.delegate, lastQuestion: questionHash({ kind: question.kind, question: question.text }) }

    assert.deepEqual(standingItems(ledgerOf({ A1: entry }), manifestOf(['A1'], DELEGATE)), [], code)

    for (const [label, ledger, delegate] of [
      ['no delegate', ledgerOf({ A1: entry }), null],
      ['runs used', ledgerOf({ A1: { ...entry, delegate: { ...entry.delegate, runs: 2 } } }), DELEGATE],
      ['handed back', ledgerOf({ A1: { ...entry, delegate: handedBack } }), DELEGATE],
    ]) {
      const items = standingItems(ledger, manifestOf(['A1'], delegate))

      assert.deepEqual(
        items.map((item) => item.key),
        [`A1 ${stage} ${code} ${at(60)}`],
        `${code}: ${label}`,
      )
    }
  }
})

test('wakes: a red base gives one rollout item for the rollout, with the sentence of its first PR', () => {
  const prs = { A1: entryOf('merge', 'waiting', 'base-red'), A2: entryOf('merge', 'waiting', 'base-red') }

  prs.A2.status.sha = 'c0c0c0c0c0'

  const items = standingItems(ledgerOf(prs), manifestOf(['A1', 'A2']))

  assert.deepEqual(items, [
    { scope: 'rollout', key: 'base-red', text: 'main is red at b0b0b0b: test, lint. Merges wait until it is green' },
  ])
})

test("wakes: the driver's hold gives a rollout item with its way out, and a maintainer's hold gives none", () => {
  const [item, ...rest] = standingItems(ledgerOf({}, DRIVER_HOLD), MANIFEST)

  assert.deepEqual(rest, [])
  assert.equal(item.key, `hold ${at(7)}`)
  assert.ok(itemLine(item).includes('spend limit'), itemLine(item))
  assert.ok(itemLine(item).includes('rollout.mjs release --all'), itemLine(item))
  assert.deepEqual(standingItems(ledgerOf({}, { ...DRIVER_HOLD, by: 'maintainer' }), MANIFEST), [])
})

test('wakes: a PR named as merged gives an item once it merged, by the driver or on GitHub, and none while it is open', () => {
  const texts = [
    ['driver', 'A1 merged as feedfac by the driver'],
    ['github', 'A1 merged as feedfac on GitHub'],
    [null, 'A1 merged as feedfac'],
  ]

  for (const [by, text] of texts) {
    assert.deepEqual(standingItems(ledgerOf({ A1: mergedEntry(by) }), MANIFEST, ['A1']), [{ scope: 'rollout', key: 'merged A1', text }], by)
  }

  assert.deepEqual(standingItems(ledgerOf({ A1: mergedEntry('driver') }), MANIFEST), [])
  assert.deepEqual(standingItems(ledgerOf({ A1: entryOf('merge', 'running', 'merge') }), MANIFEST, ['A1']), [])
  assert.deepEqual(standingItems(ledgerOf({ A1: mergedEntry('driver') }), MANIFEST, ['B1']), [])
})

test('wakes: the rollout items come first, the hold, the red base and the merged PRs, then the PR items in manifest order', () => {
  const prs = {
    A1: entryOf('merge', 'needs-you', 'approve'),
    A2: entryOf('merge', 'waiting', 'base-red'),
    A3: mergedEntry('github'),
    A4: entryOf('implement', 'waiting', 'outside-dependency'),
  }

  const items = standingItems(ledgerOf(prs, DRIVER_HOLD), manifestOf(['A4', 'A1', 'A2', 'A3']), ['A3'])

  assert.deepEqual(
    items.map((item) => item.key),
    [`hold ${at(7)}`, 'base-red', 'merged A3', `A4 implement outside-dependency ${at(60)}`, `A1 merge approve ${at(60)}`],
  )
})

test('wakes: each moment kind under its condition gives a moment, and a red base carries its key', () => {
  const items = momentItems(momentEvents())

  assert.deepEqual(
    items.map((item) => item.event.kind),
    [...MOMENT_KINDS],
  )

  assert.equal(MOMENT_KINDS.length, 11)

  for (const item of items) {
    assert.equal(item.scope, 'moment')
    assert.equal(item.key, item.event.kind === 'base-red' ? 'base-red' : null, item.event.kind)
  }
})

test('wakes: a failure before or after the fifth in a row, a process that ended and GitHub out of reach give no moment', () => {
  const quiet = [
    ...COUNTED.flatMap((kind) => [eventOf(kind, { count: 4 }), eventOf(kind, { count: 6 })]),
    eventOf('outlived-process', { outcome: 'ended' }),
    eventOf('github-unavailable', { error: 'ETIMEDOUT' }),
    eventOf('merged', { pr: 11 }),
  ]

  assert.deepEqual(momentItems(quiet), [])
})

test('wakes: every moment kind is an event kind the driver writes', () => {
  assert.deepEqual(
    MOMENT_KINDS.filter((kind) => !EVENT_KINDS.includes(kind)),
    [],
  )
})

test('wakes: appeared gives a standing item only while its key is not in the baseline, and every moment', () => {
  const [approve] = standingItems(ledgerOf({ A1: entryOf('merge', 'needs-you', 'approve') }), MANIFEST)
  const [finished] = momentItems([eventOf('finished')])
  const first = appeared([], [approve, finished])

  assert.deepEqual(first.items, [approve, finished])
  assert.deepEqual(first.baseline, [keyHash(approve.key)])

  const again = appeared(first.baseline, [approve, finished])

  assert.deepEqual(again.items, [finished])
  assert.deepEqual(again.baseline, first.baseline)

  const gone = appeared(again.baseline, [])

  assert.deepEqual(gone, { items: [], baseline: [] })
  assert.deepEqual(appeared(gone.baseline, [approve]).items, [approve])
})

test('wakes: a red base moment joins the next baseline, and in the same call as the standing item only the moment is new', () => {
  const [standing] = standingItems(ledgerOf({ A1: entryOf('merge', 'waiting', 'base-red') }), MANIFEST)
  const [moment] = momentItems([eventOf('base-red', { sha: 'b0b0b0b0', failing: ['test'] })])
  const told = appeared([], [moment])

  assert.deepEqual(told.baseline, [keyHash('base-red')])
  assert.deepEqual(appeared(told.baseline, [standing]).items, [])

  const both = appeared([], [standing, moment])

  assert.deepEqual(both.items, [moment])
  assert.deepEqual(both.baseline, [keyHash('base-red')])
})

test('wakes: keyHash gives the first 8 hex digits of the SHA-256 of the key', () => {
  assert.equal(keyHash('base-red'), '6391bce0')
  assert.match(keyHash('A1 merge approve 2026-09-01T11:00:00.000Z'), /^[0-9a-f]{8}$/)
})

test('wakes: a cursor formats as the offset and its sorted unique keys, and parses back', () => {
  for (const cursor of [
    { offset: 0, keys: [] },
    { offset: 20229, keys: ['0b6f2c1e', '9a41d7f3'] },
  ]) {
    assert.deepEqual(parseCursor(formatCursor(cursor)), cursor)
  }

  assert.equal(formatCursor({ offset: 120, keys: [] }), '120')
  assert.equal(formatCursor({ offset: 20229, keys: ['9a41d7f3', '0b6f2c1e', '9a41d7f3'] }), '20229.0b6f2c1e.9a41d7f3')
})

test('wakes: a cursor that does not parse throws a message that names --since', () => {
  for (const text of ['', 'abc', '-1', '01', '12.xyz', '12.0B6F2C1E', '12.0b6f2c1', '12.', '9007199254740993']) {
    assert.throws(() => parseCursor(text), /--since/, JSON.stringify(text))
  }
})

test('wakes: itemLine gives one line for each scope', () => {
  const prs = { A1: entryOf('merge', 'needs-you', 'approve'), A2: entryOf('merge', 'waiting', 'base-red') }
  const items = standingItems(ledgerOf(prs, DRIVER_HOLD), manifestOf(['A1', 'A2']))

  assert.deepEqual(items.map(itemLine), [
    '- the whole rollout is held since 2026-09-01 10:07 UTC by driver: spend limit (rollout.mjs release --all)',
    '- main is red at b0b0b0b: test, lint. Merges wait until it is green',
    'A1  merge · needs-you: approve  verified, waits for your approval (rollout approve A1)',
  ])

  const [waiting] = standingItems(ledgerOf({ A1: entryOf('implement', 'waiting', 'outside-dependency') }), MANIFEST)

  assert.equal(itemLine(waiting), 'A1  implement · waiting: outside-dependency  waits for B7, which are not in this run')

  const [merged, finished] = momentItems([{ at: at(5), id: 'A1', kind: 'merged-outside-driver', pr: 11 }, eventOf('finished')])

  assert.equal(itemLine(merged), 'A1 merged-outside-driver {"pr":11}')
  assert.equal(itemLine(finished), '- finished')
})

test('wakes: a moment with a long detail is cut to 300 characters, and a sentence with a newline gives one line', () => {
  const [long] = momentItems([eventOf('tick-error', { error: 'x'.repeat(1000), count: 5 })])

  assert.equal(itemLine(long).length, 300)
  assert.ok(itemLine(long).startsWith('- tick-error {"error":"xxx'))

  const errors = entryOf('verify', 'needs-you', 'errors')

  errors.status.error = 'gh pr view failed\nHTTP 502\tretry later'

  const [item] = standingItems(ledgerOf({ A1: errors }), MANIFEST)

  assert.equal(
    itemLine(item),
    'A1  verify · needs-you: errors  5 ticks in a row failed: gh pr view failed HTTP 502 retry later (rollout retry A1)',
  )
})

test('wakes: questionHash keeps the results the driver stored before it moved', () => {
  assert.equal(questionHash({ kind: 'needs-decision', question: 'Keep the old flag?' }), 'e170287a58ac6228')
  assert.equal(questionHash({ kind: 'brief-questions' }), '3da8ca5908ca9f75')
})

// Every notice the driver sends is a moment, or the map below says why not.
// A new notice fails the scan until someone decides.

const LIB = new URL('../lib/', import.meta.url)
const SAY_CALL = /(?<![\w.])say\(/g
const NOTIFY_CALL = /(?<![\w.])(?:context\.)?notify\(/g
const QUOTES = new Set(["'", '"', '`'])
const OPENERS = new Set(['(', '[', '{'])
const CLOSERS = new Set([')', ']', '}'])

const STATUS_ITEM = 'its status is the item'
const PROGRESS = 'progress. What it leaves you to do shows as a needs-you status, which is the item'

const NOT_MOMENTS = {
  blocked: STATUS_ITEM,
  escalated: STATUS_ITEM,
  'merge-refused': STATUS_ITEM,
  'delegate-escalated': STATUS_ITEM,
  'delegate-limit': STATUS_ITEM,
  'waiting-outside-dep': 'outside-dependency is the item while the PR waits to start. On merge it waits as dependencies, which gives none',
  'ready-to-merge': 'it comes with needs-you: merge-by-hand, which is the item',
  held: "with a notice only for the driver's hold, which is the item",
  approved: PROGRESS,
  verified: PROGRESS,
  'would-merge': PROGRESS,
  merged: PROGRESS,
  'delegate-answered': PROGRESS,
  'head-moved-reverify': PROGRESS,
  'verifier-touched-tree': PROGRESS,
  'github-back': PROGRESS,
  'github-unavailable': 'a sleep inside a tick reads as an outage (issue #108)',
}

const DIRECT_NOTICES = [
  { file: 'lib/driver/gate.ts', fragment: 'is verified', reason: 'its status approve or review is the item' },
  { file: 'lib/driver/gate.ts', fragment: 'ruleset still blocks', reason: 'its status github-blocked is the item' },
  { file: 'lib/driver/loop.ts', fragment: 'ticks in a row failed', reason: 'the tick-error moment' },
  {
    file: 'lib/driver/runs.ts',
    fragment: '${notice}',
    within: 'holdForAccount',
    reason: "the rollout is already held: the driver's hold is the item, and a maintainer knows their own",
  },
]

// The bare kind of driverStep is `${step}-failed`.
const BUILT_KINDS = { 'lib/driver/loop.ts': { kind: STEP_FAILURES } }

function libFiles() {
  return readdirSync(LIB, { recursive: true })
    .filter((name) => name.endsWith('.mjs') || name.endsWith('.ts'))
    .sort()
    .map((name) => ({ file: `lib/${name}`, text: readFileSync(new URL(name, LIB), 'utf8') }))
}

// The index just past the string or template literal that starts at `start`, `${…}` included.
function stringEnd(text, start) {
  const quote = text[start]
  let i = start + 1

  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2
    } else if (text[i] === quote) {
      return i + 1
    } else if (quote === '`' && text.startsWith('${', i)) {
      i = bracketed(text, i + 1).end
    } else {
      i += 1
    }
  }

  return i
}

// The top-level parts of the bracket that opens at `open`, split on commas, and the index just past its close.
function bracketed(text, open) {
  const parts = []
  let depth = 0
  let begin = open + 1
  let i = open + 1

  while (i < text.length) {
    const char = text[i]

    if (QUOTES.has(char)) {
      i = stringEnd(text, i)
      continue
    }

    if (CLOSERS.has(char) && depth === 0) {
      parts.push(text.slice(begin, i))
      break
    }

    if (OPENERS.has(char)) {
      depth += 1
    } else if (CLOSERS.has(char)) {
      depth -= 1
    } else if (char === ',' && depth === 0) {
      parts.push(text.slice(begin, i))
      begin = i + 1
    }

    i += 1
  }

  // A trailing comma leaves an empty last part.
  return { parts: parts.map((part) => part.trim()).filter((part) => part !== ''), end: i + 1 }
}

function callsOf(text, pattern) {
  return [...text.matchAll(pattern)].map((match) => ({
    index: match.index,
    args: bracketed(text, match.index + match[0].length - 1).parts,
  }))
}

// Where the body of the function `name` starts and ends, or null when the text has none.
function bodyOf(text, name) {
  const head = `function ${name}(`
  const start = text.indexOf(head)

  if (start === -1) {
    return null
  }

  const open = text.indexOf('{', bracketed(text, start + head.length - 1).end)

  return { start: open, end: bracketed(text, open).end }
}

function inside(index, body) {
  return body !== null && index > body.start && index < body.end
}

// The say( calls with a message, which notify, and the direct notify( calls.
function noticesOf(files) {
  const says = []
  const directs = []

  for (const { file, text } of files) {
    for (const call of callsOf(text, SAY_CALL)) {
      const definition = file === 'lib/driver.mjs' && text.slice(0, call.index).endsWith('function ')

      if (!definition && call.args.length === 4) {
        says.push({ file, kind: call.args[1] })
      }
    }

    if (file === 'lib/notify.mjs') {
      continue
    }

    const sayBody = file === 'lib/driver.mjs' ? bodyOf(text, 'say') : null

    for (const call of callsOf(text, NOTIFY_CALL)) {
      if (!inside(call.index, sayBody)) {
        directs.push({ file, text, index: call.index, message: call.args[1] ?? '' })
      }
    }
  }

  return { says, directs }
}

// A quoted kind is read as it is. A built one is read from BUILT_KINDS, and any other is unreadable.
function kindsOf({ file, kind }) {
  if (/^'[^']*'$/.test(kind)) {
    return [kind.slice(1, -1)]
  }

  return BUILT_KINDS[file]?.[kind] ?? null
}

function directMatch({ file, text, index, message }) {
  return DIRECT_NOTICES.find(
    (direct) => direct.file === file && message.includes(direct.fragment) && (!direct.within || inside(index, bodyOf(text, direct.within))),
  )
}

function classify({ says, directs }) {
  const unclassified = []
  const found = new Set()

  for (const notice of says) {
    const kinds = kindsOf(notice)

    if (!kinds) {
      unclassified.push(`${notice.file}: say with the kind ${notice.kind}`)
      continue
    }

    for (const kind of kinds) {
      if (MOMENT_KINDS.includes(kind) || Object.hasOwn(NOT_MOMENTS, kind)) {
        found.add(kind)
      } else {
        unclassified.push(`${notice.file}: say ${kind}`)
      }
    }
  }

  for (const notice of directs) {
    const direct = directMatch(notice)

    if (direct) {
      found.add(direct)
    } else {
      unclassified.push(`${notice.file}: notify ${notice.message}`)
    }
  }

  return { unclassified, found }
}

test('wakes: every notice in lib/ is a moment or has its reason, and the map names no notice the driver does not send', () => {
  const notices = noticesOf(libFiles())
  const { unclassified, found } = classify(notices)

  assert.equal(notices.says.length, 33)
  assert.equal(notices.directs.length, 4)
  assert.deepEqual(unclassified, [])
  assert.deepEqual(
    Object.keys(NOT_MOMENTS).filter((kind) => !found.has(kind)),
    [],
  )

  assert.deepEqual(
    DIRECT_NOTICES.filter((direct) => !found.has(direct)).map((direct) => direct.fragment),
    [],
  )
})

test('wakes: the notice scan reports a new say notice and an unknown notify call as unclassified', () => {
  const fresh = noticesOf([{ file: 'lib/fixture.ts', text: "say(pr.id, 'new-notice', {}, 'text')\n" }])
  const direct = noticesOf([{ file: 'lib/fixture.ts', text: "context.notify(`rollout ${manifest.rollout}`, 'something new')\n" }])

  assert.deepEqual(classify(fresh).unclassified, ['lib/fixture.ts: say new-notice'])
  assert.deepEqual(classify(direct).unclassified, ["lib/fixture.ts: notify 'something new'"])
})

test('wakes: the notice scan counts top-level arguments across lines, strings and template literals', () => {
  const text = [
    "say(pr.id, 'merged', { shas: [a, b] }, `merged ${list(a, b)}, done`)",
    "say(pr.id, 'gate-check', { reasons: ['a, b', \"c, d\"] })",
    'say(',
    '  pr.id,',
    "  'blocked',",
    '  {},',
    '  `blocked: ${`nested, ${depth}`}`,',
    ')',
  ].join('\n')

  assert.deepEqual(
    noticesOf([{ file: 'lib/fixture.ts', text }]).says.map((notice) => notice.kind),
    ["'merged'", "'blocked'"],
  )
})
