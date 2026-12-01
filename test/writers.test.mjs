import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'

// Only lib/transitions.ts writes a ledger entry. tsc holds every other .ts module to a read-only view of an entry,
// but reads no .mjs file, so this test reads them line by line instead.

const ROOT = new URL('../', import.meta.url)
const MUTATORS = ['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin']

// An entry of the ledger, with its receiver: `prs[id]`, `ledger.prs[id]`, `context.ledger.prs[pr.id]`.
const PRS = String.raw`(?<![\w$])(?:[\w$]+\??\.)*prs\[[^\]]*\]`
// The word entry, or prs[...] with any receiver, then at least one member: `.name`, `?.name` or `[...]`.
const TARGET = String.raw`(?:(?<![\w$])entry|${PRS})(?:\??\.[\w$]+|\[[^\]]*\])+`
// A whole entry, as Object.assign would change it.
const WHOLE = String.raw`(?:(?<![\w$])entry(?![\w$])|${PRS})`

const WRITES = [
  // `=` and every compound assignment. The lookahead leaves out `==`, `===` and `=>`. No operator here ends in `<`,
  // `>` or `!`, so `<=`, `>=`, `!=` and `!==` never match.
  new RegExp(String.raw`${TARGET}\s*(?:\*\*|<<|>>>?|\?\?|\|\||&&|[-+*/%&|^])?=(?![=>])`),
  new RegExp(String.raw`${TARGET}\s*(?:\+\+|--)`),
  new RegExp(String.raw`(?:\+\+|--)\s*${TARGET}`),
  new RegExp(String.raw`(?<![\w$])delete\s+${TARGET}`),
  new RegExp(String.raw`${TARGET}\??\.(?:${MUTATORS.join('|')})\(`),
  new RegExp(String.raw`(?<![\w$.])Object\.assign\(\s*(?:${TARGET}|${WHOLE})\s*[,)]`),
]

const PARSED_LOG = 'the cache of parsed logs: its entry is a log file as far as it was read, not an entry of the ledger'

// Each line is compared whole, without its indent. Every line of the file with this text is allowed.
const ALLOWED = [
  { file: 'lib/rollouts.mjs', text: 'entry.parser.push(line)', reason: PARSED_LOG },
  { file: 'lib/rollouts.mjs', text: 'entry.rest = last.length > 0 ? Buffer.alloc(0) : Buffer.from(rest)', reason: PARSED_LOG },
  { file: 'lib/rollouts.mjs', text: 'entry.read += bytes.length', reason: PARSED_LOG },
  { file: 'lib/rollouts.mjs', text: 'entry.mtimeMs = stat.mtimeMs', reason: PARSED_LOG },
]

function isComment(line) {
  const start = line.trim()

  return start.startsWith('//') || start.startsWith('/*') || start.startsWith('*')
}

function writesEntry(line) {
  return !isComment(line) && WRITES.some((pattern) => pattern.test(line))
}

// Every .mjs module of lib, in its subfolders too, and every file of bin.
function sources() {
  const lib = readdirSync(new URL('lib/', ROOT), { recursive: true })
    .filter((name) => name.endsWith('.mjs'))
    .map((name) => `lib/${name}`)

  const bin = readdirSync(new URL('bin/', ROOT), { withFileTypes: true })
    .filter((item) => item.isFile())
    .map((item) => `bin/${item.name}`)

  return [...lib, ...bin].sort().map((file) => ({ file, lines: readFileSync(new URL(file, ROOT), 'utf8').split('\n') }))
}

function writes() {
  return sources().flatMap(({ file, lines }) =>
    lines.flatMap((line, index) => (writesEntry(line) ? [{ file, line: index + 1, text: line.trim() }] : [])),
  )
}

function allowed({ file, text }) {
  return ALLOWED.some((item) => item.file === file && item.text === text)
}

test('writers: an assignment, a delete, a change in place or Object.assign on an entry is a write', () => {
  const lines = [
    "entry.lastError = 'x'",
    'ledger.prs[id].tickErrors += 1',
    'entry.delegate.runs++',
    'entry.noteHistory.push(note)',
    'delete entry.verdict',
    'Object.assign(entry, patch)',
    '  data.prs[pr.id].attempts.fix -= 1',
    'entry.attempts[role] *= 2',
    'entry.costUsd /= 2',
    'entry.pendingNote ??= text',
    'entry.modelRaised ||= raised',
    'entry.reportUnchecked &&= false',
    '--entry.delegate.runs',
    '++ledger.prs[id].refunds',
    'entry.briefAnswers?.unshift(answer)',
    'entry.verdicts.splice(0, 1)',
    'entry.feedbackSeen.sort()',
    'entry.stageLabels.reverse()',
    'entry.findings.items.pop()',
    'entry.findings.items.shift()',
    'entry.briefHeads.fill(null)',
    'entry.briefHeads.copyWithin(0, 1)',
    'Object.assign(entry.notified, { ready: null })',
    'Object.assign(ledger.prs[pr.id], patch)',
    "if (entry.pr) { entry.lastError = 'x' }",
  ]

  for (const line of lines) {
    assert.equal(writesEntry(line), true, line)
  }
})

test('writers: a read, a comparison, an arrow or a whole entry put into the ledger is no write', () => {
  const lines = [
    'const entry = ledger.prs[id]',
    "if (entry.stage === 'merged') {",
    'if (entry[key] !== undefined) {',
    'data.prs[pr.id] = withDefaults(known)',
    '(entry) => entry.pr',
    'heads.push({ id: dep, sha: entry.verified.sha })',
    'if (entry.tickErrors == null) {',
    'if (entry.attempts.fix <= limit) {',
    'if (entry.attempts.fix >= limit) {',
    'if (entry.pr != number) {',
    'const total = entry.attempts.implement + entry.attempts.fix',
    'const left = entry.attempts.fix - 1',
    'seen[entry.pr] = true',
    'const sorted = [...entry.feedbackSeen].sort()',
    'const kept = entry.verdicts.slice(-10)',
    'Object.assign(manifest, fresh)',
    'const freshEntry = { ...entry }',
    'entryLines.push(line)',
  ]

  for (const line of lines) {
    assert.equal(writesEntry(line), false, line)
  }
})

test('writers: a comment line is never a write', () => {
  for (const line of ["// entry.lastError = 'x'", '  /* entry.tickErrors += 1 */', '   * entry.noteHistory.push(note)']) {
    assert.equal(writesEntry(line), false, line)
  }
})

test('writers: the scan reads the .mjs modules of lib and the files of bin, and no other file', () => {
  const files = sources().map((source) => source.file)

  assert.ok(files.includes('bin/rollout.mjs'))
  assert.ok(files.includes('lib/ledger.mjs'))
  assert.ok(files.includes('lib/driver.mjs'))
  assert.deepEqual(
    files.filter((file) => !file.startsWith('bin/') && !(file.startsWith('lib/') && file.endsWith('.mjs'))),
    [],
  )
})

test('writers: no .mjs module of lib and no file of bin writes an entry', () => {
  const found = writes().filter((write) => !allowed(write))

  assert.deepEqual(
    found.map((write) => `${write.file}:${write.line}`),
    [],
    `only lib/transitions.ts writes an entry, through a named transition:\n${found.map((write) => `${write.file}:${write.line} ${write.text}`).join('\n')}`,
  )
})

test('writers: every allowed line has a reason and still occurs in its file, as a line the matcher flags', () => {
  const files = new Map(sources().map((source) => [source.file, source.lines.map((line) => line.trim())]))

  for (const { file, text, reason } of ALLOWED) {
    assert.ok(reason, `${file}: ${text}`)
    assert.ok(files.get(file)?.includes(text), `${file} no longer has the allowed line: ${text}`)
    assert.equal(writesEntry(text), true, `${file}: ${text}`)
  }
})
