#!/usr/bin/env node
// rollout: drives a multi-PR plan. See ../SKILL.md.
//
//   rollout.mjs run       [--dir D] [--only A1,A6] [--dry-run]
//   rollout.mjs status    [--dir D] [--stage S] [--needs-you]
//   rollout.mjs wait      [--dir D] [--merged A1,B2] [--since CURSOR]
//   rollout.mjs card      <id> [--dir D]
//   rollout.mjs approve   <id> [--dir D]
//   rollout.mjs note      <id> "<answer>" [--dir D]
//   rollout.mjs retry     <id> [--dir D]
//   rollout.mjs hold | release <id>... | --all [--dir D]
//   rollout.mjs stop      [--dir D]   (stops the driver; agents resume on the next run)
//   rollout.mjs clean     [--dir D]   (removes the mirror of a rollout whose driver is not running,
//                                     and under sandbox.runtime docker the service containers runs left behind)
//   rollout.mjs preflight [--dir D] [--live]
//   rollout.mjs sandbox   build [--dir D]   (builds the agents' image for sandbox.runtime docker)
//   rollout.mjs ui        [--root ROOT] [--port N] [--no-open] [--read-only]
//                         (serves a local web UI over the rollouts in ROOT, default $ROLLOUT_ROOT or ~/.rollouts)
//                         (--read-only disables the controls)
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { loadManifest } from '../lib/manifest.mjs'
import { approveRefusal } from '../lib/judge.mjs'
import { lockHolder, postCommand, readLedger, writtenBriefs } from '../lib/ledger.mjs'
import { migrated } from '../lib/migrations.ts'
import { stopDriver } from '../lib/control.mjs'
import { runDriver } from '../lib/driver.mjs'
import { batteryWarning, sleptMs } from '../lib/machine.mjs'
import { commandPreview, currentLedger, prDetail, readEvents, rolloutView, rowDriver, rowsMatching, runsOf } from '../lib/view.mjs'
import { itemLine, parseCursor, standingItems } from '../lib/wakes.ts'
import { nextCommand, waitForItems } from '../lib/wait.ts'
import { timeText } from '../lib/sentences.ts'
import { STAGES } from '../lib/state.ts'
import { verificationOf, verifiedOnMerge } from '../lib/transitions.ts'
import { prsWithoutPlan } from '../lib/plan.mjs'
import { makeEnv, sh } from '../lib/sh.mjs'
import { clientFor, ghEnv, ghError } from '../lib/github.mjs'
import {
  agentTokenCheck,
  boundaryProof,
  catalogCheck,
  claudeWrapperWarning,
  guardSelfTest,
  liveGuardTest,
  originCheck,
  runtimeCheck,
  sshHostname,
  storedLoginCheck,
  userSettingsCheck,
  VERIFIED_VERSIONS,
  versionWarning,
} from '../lib/preflight.mjs'
import { probeTools } from '../lib/managers.ts'
import { buildImage, runtimeLine, runtimeSummary, sweepServices } from '../lib/sandbox.mjs'
import { removeMirror } from '../lib/worktree.mjs'
import { startServer } from '../lib/server.mjs'
import { changeSignature, rolloutRoot } from '../lib/rollouts.mjs'
import { execFile } from 'node:child_process'

const CLI_OPTIONS = {
  allowPositionals: true,
  // --no-open is the negative of open.
  allowNegative: true,
  options: {
    dir: { type: 'string', default: process.env.ROLLOUT_DIR ?? process.cwd() },
    only: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
    live: { type: 'boolean', default: false },
    root: { type: 'string' },
    port: { type: 'string' },
    open: { type: 'boolean', default: true },
    'read-only': { type: 'boolean', default: false },
    all: { type: 'boolean', default: false },
    stage: { type: 'string' },
    'needs-you': { type: 'boolean', default: false },
    since: { type: 'string' },
    merged: { type: 'string' },
  },
}

// The info column keeps this many columns whatever the width.
const MIN_INFO = 20
// Below this, a cut sentence says too little, so the whole info is cut.
const MIN_SENTENCE = 12

function parseCli() {
  try {
    return parseArgs(CLI_OPTIONS)
  } catch (error) {
    console.error(`rollout: ${error.message}`)
    console.error(usage())
    process.exit(1)
  }
}

const { values, positionals } = parseCli()

const [command, ...rest] = positionals

function currentManifest() {
  return loadManifest(values.dir, {
    only: values.only ? values.only.split(',').map((id) => id.trim()) : null,
    dryRun: values['dry-run'],
  })
}

function checkId(manifest, id) {
  if (!id || !manifest.all.some((pr) => pr.id === id)) {
    console.error(`unknown or missing PR id: ${id ?? '(none)'}; known: ${manifest.all.map((pr) => pr.id).join(', ')}`)
    process.exit(1)
  }

  return id
}

function requireId(manifest) {
  return checkId(manifest, rest[0])
}

// The command of hold or release: the PR ids given, or the whole rollout with --all.
function scopedCommand(manifest, cmd) {
  if (values.all && rest.length > 0) {
    console.error(`${cmd} takes PR ids or --all, not both`)
    process.exit(1)
  }

  if (values.all) {
    return { cmd, all: true }
  }

  // No id at all gets the same error as an unknown one.
  const named = rest.length > 0 ? rest : [undefined]

  return { cmd, ids: [...new Set(named.map((id) => checkId(manifest, id)))] }
}

// The ids of --merged, each checked, in the order given.
function mergedIds(manifest) {
  if (values.merged === undefined) {
    return []
  }

  return [...new Set(values.merged.split(',').map((id) => checkId(manifest, id.trim())))]
}

function sinceCursor() {
  if (values.since === undefined) {
    return null
  }

  try {
    return parseCursor(values.since)
  } catch (error) {
    console.error(`rollout: ${error.message}`)
    process.exit(1)
  }
}

function printWait(manifest, merged, result) {
  if (result.warning) {
    console.error(result.warning)
  }

  for (const item of result.items) {
    console.log(itemLine(item))
  }

  if (result.message) {
    console.error(result.message)
  }

  console.log(`next: ${nextCommand(manifest.dir, merged, result.cursor)}`)
}

function age(iso) {
  if (!iso) {
    return '-'
  }

  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60_000)

  return minutes < 90 ? `${minutes}m` : `${Math.round(minutes / 60)}h`
}

function holdText(hold) {
  return `since ${hold.at} by ${hold.by}${hold.reason ? `: ${hold.reason}` : ''}`
}

// status never runs claude, so a default image is the one the last driver start resolved.
function statusRuntime(manifest, events) {
  if (manifest.sandbox.runtime !== 'docker') {
    return { runtime: 'host', image: null }
  }

  const started = events.findLast((event) => event.kind === 'driver-start')

  return { runtime: 'docker', image: manifest.sandbox.image ?? started?.image ?? 'default' }
}

function driverText(driver) {
  if (driver.running) {
    return `running (pid ${driver.pid}, last heartbeat ${driver.heartbeatAgeSeconds}s ago${driver.heartbeatNote ? `: ${driver.heartbeatNote}` : ''})`
  }

  if (driver.stoppedAt) {
    return `NOT RUNNING since ${timeText(driver.stoppedAt)}. Statuses are from its last tick. Start it with rollout.mjs run`
  }

  return 'NOT RUNNING (last heartbeat never)'
}

function stageFilter() {
  const stage = values.stage ?? null

  if (stage !== null && !STAGES.includes(stage)) {
    console.error(`unknown stage ${stage}, known: ${STAGES.join(', ')}`)
    process.exit(1)
  }

  return stage
}

// COLUMNS first, then the terminal's width. Output to a pipe keeps its lines whole.
function terminalWidth() {
  const columns = Number(process.env.COLUMNS)

  if (Number.isInteger(columns) && columns > 0) {
    return columns
  }

  return process.stdout.isTTY ? process.stdout.columns : null
}

function stageStatus(shown) {
  if (!shown.kind) {
    return shown.stage
  }

  const held = shown.marker ? ' [held]' : ''
  const review = shown.reviewMarker ? ` [${shown.reviewMarker}]` : ''

  return `${shown.stage} · ${shown.kind}: ${shown.code}${held}${review}`
}

// At the last space that fits, or inside the word when no space does.
function cutText(text, width) {
  if (text.length <= width) {
    return text
  }

  const space = text.lastIndexOf(' ', width - 1)
  const end = space > 0 ? space : width - 1

  return `${text.slice(0, end).trimEnd()}…`
}

// The sentence, how long the status has held, and the way out. Only the
// sentence is cut, unless the age and the way out leave it too little room.
function infoText(shown, width) {
  const tail = `${shown.since ? ` · ${age(shown.since)}` : ''}${shown.wayOut ? ` (${shown.wayOut.text})` : ''}`
  const whole = `${shown.sentence}${tail}`

  if (width === null || whole.length <= width) {
    return whole
  }

  if (width - tail.length >= MIN_SENTENCE) {
    return `${cutText(shown.sentence, width - tail.length)}${tail}`
  }

  return cutText(whole, width)
}

function printRows(rows) {
  const heading = 'stage · status'
  const shown = rows.map((row) => stageStatus(row.status))
  const idWidth = Math.max('id'.length, ...rows.map((row) => row.id.length))
  const statusWidth = Math.max(heading.length, ...shown.map((text) => text.length))
  const width = terminalWidth()
  const infoWidth = width ? Math.max(MIN_INFO, width - idWidth - statusWidth - 4) : null

  console.log(`${'id'.padEnd(idWidth)}  ${heading.padEnd(statusWidth)}  info`)

  rows.forEach((row, index) => {
    console.log(`${row.id.padEnd(idWidth)}  ${shown[index].padEnd(statusWidth)}  ${infoText(row.status, infoWidth)}`)
  })
}

// What --needs-you shows: a line per rollout item, then the rows of the PR items. The stage filters only the rows.
function needsYou(manifest, view, stage) {
  const items = standingItems(currentLedger(manifest), manifest)
  const ids = new Set(items.filter((item) => item.scope === 'pr').map((item) => item.id))

  return {
    lines: items.filter((item) => item.scope === 'rollout').map(itemLine),
    rows: rowsMatching(view.rows, { stage }).filter((row) => ids.has(row.id)),
  }
}

function status(manifest) {
  const stage = stageFilter()
  const view = rolloutView(manifest)

  if (!view) {
    console.log(`no ledger yet in ${manifest.dir}; start the driver with: rollout.mjs run --dir ${manifest.dir}`)
    return
  }

  const { driver } = view

  console.log(`rollout ${manifest.rollout}  driver: ${driverText(driver)}`)
  console.log(runtimeLine(statusRuntime(manifest, view.events)))

  if (driver.hold) {
    console.log(`HELD ${holdText(driver.hold)} (rollout.mjs release --all)`)
  }

  console.log('')

  const { lines, rows } = values['needs-you'] ? needsYou(manifest, view, stage) : { lines: [], rows: rowsMatching(view.rows, { stage }) }

  for (const line of lines) {
    console.log(line)
  }

  if (rows.length === 0) {
    console.log('no PR matches')
  } else {
    printRows(rows)
  }

  const recent = view.events.slice(-8)

  if (recent.length > 0) {
    console.log('\nrecent events:')

    for (const { at, id, kind, ...detail } of recent) {
      console.log(`  ${age(at).padStart(4)} ago  ${String(id ?? '-').padEnd(4)} ${kind} ${JSON.stringify(detail).slice(0, 110)}`)
    }
  }
}

function approvalLine(manifest, entry) {
  if (entry.approval === 'github') {
    return `a maintainer review on GitHub (${entry.maintainers.join(', ')})`
  }

  if (entry.approval === 'inbox') {
    return 'rollout approve'
  }

  return `none under policy.merge ${manifest.policy.merge}`
}

function approveHint(manifest, entry, id) {
  if (entry.approval === 'github') {
    return `Approve with a review on GitHub: https://github.com/${manifest.repo.github}/pull/${entry.pr}/files`
  }

  if (entry.approval === 'inbox') {
    return `Approve with: rollout.mjs approve ${id} --dir ${manifest.dir}`
  }

  return approveRefusal(manifest, entry)
}

function printDelegate(delegate) {
  if (delegate.maxPerPr === null && delegate.answers.length === 0) {
    return
  }

  const runs = delegate.maxPerPr === null ? `off, ${delegate.runs} runs` : `${delegate.runs} of ${delegate.maxPerPr} runs`
  console.log(`\ndelegate: ${runs}`)

  for (const answer of delegate.answers) {
    const text = ['answer', 'dropped'].includes(answer.decision) ? answer.answer : answer.reasoning
    console.log(`  ${answer.decision} on ${answer.kind} at ${answer.at} (${answer.run}): ${(text ?? '').slice(0, 300)}`)

    if (answer.planRefs?.length > 0) {
      console.log(`    plan: ${answer.planRefs.join(', ')}`)
    }
  }
}

// Only a failed command shows its output, the end of it. A record from before
// ready commands has no stage and is a pre-verify one.
function printPreVerify(preVerify) {
  if (!preVerify) {
    return
  }

  console.log(`\ncommands the driver ran at ${preVerify.sha.slice(0, 7)}:`)

  for (const record of preVerify.results) {
    console.log(`  [${record.result}] ${record.stage ?? 'preVerify'} ${record.level}: ${record.command} (${record.summary})`)

    if (record.result !== 'fail') {
      continue
    }

    const lines = record.tail.split('\n').filter((line) => line.trim())

    for (const line of lines.slice(-5)) {
      console.log(`    ${line}`)
    }
  }
}

function printReview(review) {
  if (!review) {
    return
  }

  console.log(`\nexternal review of ${review.sha.slice(0, 7)}: ${review.summary}`)

  if (review.reusedFrom) {
    console.log(`  line numbers refer to ${review.reusedFrom.slice(0, 7)}, the commit the review read`)
  }

  for (const row of [...review.findings, ...review.fixed]) {
    console.log(`  [${row.severity}] ${row.criterion} ${row.file}:${row.line}: ${row.title}${row.note ? ` (${row.note})` : ''}`)
  }
}

// The verification `rollout card` shows: the ledger migrated in memory, as prDetail reads it.
function shownVerification(manifest, id) {
  const ledger = readLedger(manifest)

  if (!ledger) {
    return null
  }

  const current = migrated(ledger, { events: readEvents(manifest), briefs: writtenBriefs(manifest), at: new Date().toISOString() })
  const entry = current.prs?.[id]

  return entry ? verificationOf(entry) : null
}

function card(manifest, id) {
  const ledger = readLedger(manifest)

  if (!ledger) {
    console.log('no state yet')
    return
  }

  const events = readEvents(manifest)
  const driver = rowDriver(manifest)
  const runs = runsOf(ledger, events, { driverRunning: driver.running })
  const detail = prDetail(manifest, ledger, events, runs, id, driver)
  const { status: shown } = detail

  console.log(`# ${id} ${detail.title}  (${detail.branch})`)
  console.log(`${stageStatus(shown)}   PR: ${detail.url ?? '-'}   cost: $${detail.costUsd.toFixed(2)}`)
  console.log(shown.sentence)

  if (shown.since) {
    console.log(`since ${timeText(shown.since)}`)
  }

  if (shown.wayOut) {
    console.log(`way out: ${shown.wayOut.text}`)
  }

  if (detail.hold) {
    console.log(`held ${holdText(detail.hold)} (rollout.mjs release ${id})`)
  }

  console.log(
    `verified: ${detail.verified ? `${detail.verified.sha} (patch ${detail.verified.patchId?.slice(0, 10)})` : 'no'}   approved: ${detail.approved ? detail.approved.sha : 'no'}`,
  )

  console.log(`author: ${detail.author ?? '?'}   approval: ${approvalLine(manifest, detail)}`)

  if (detail.approvedBy !== null) {
    console.log(`approved by: ${detail.approvedBy}`)
  }

  if (detail.trace !== null) {
    console.log(`trace: ${detail.trace}`)
  }

  if (detail.gate) {
    console.log(`gate: ${detail.gate.action}${detail.gate.reasons.length ? ` — ${detail.gate.reasons.join('; ')}` : ''}`)
  }

  const { brief } = detail
  console.log(`brief: ${brief.exists ? brief.path : 'not written yet'}${brief.notesExist ? `   reviewer notes: ${brief.notesPath}` : ''}`)

  if (shown.question) {
    console.log(`\nquestion (${shown.question.kind}): ${shown.question.text}`)

    if (shown.question.evidence) {
      console.log(shown.question.evidence)
    }
  }

  printDelegate(detail.delegate)

  if (detail.ready) {
    console.log(`\nimplementer: ${detail.ready.summary}`)

    for (const item of detail.ready.deviations ?? []) {
      console.log(`  deviation: ${item.file}: ${item.reason}`)
    }

    for (const item of detail.ready.expected ?? []) {
      console.log(`  expected: ${item.claim} → ${item.observed}`)
    }
  }

  if (detail.workflowFiles?.length) {
    console.log(`\nCI/WORKFLOW FILES CHANGED (review the diff before approving): ${detail.workflowFiles.join(', ')}`)
  }

  if (detail.outOfScope?.length) {
    console.log(`\nfiles outside the manifest scope: ${detail.outOfScope.join(', ')}`)
  }

  if (detail.verdict) {
    console.log(`\nverifier: ${detail.verdict.verdict} on ${detail.verdict.sha?.slice(0, 7)} — ${detail.verdict.summary}`)

    for (const item of detail.verdict.checklist ?? []) {
      console.log(`  [${item.status}] ${item.item}`)
    }

    for (const item of detail.verdict.criteria ?? []) {
      console.log(`  criterion ${item.id} (${item.level}) [${item.result}]: ${item.text}`)

      if (item.result !== 'pass') {
        console.log(`    evidence: ${item.evidence}`)
      }
    }

    for (const item of detail.verdict.recheck ?? []) {
      console.log(`  re-check ${item.id} [${item.status}]: ${item.finding ?? '(unknown id)'}`)

      if (item.answer) {
        console.log(`    answer (${item.answer.outcome}): ${item.answer.action}`)
      }

      console.log(`    evidence: ${item.evidence}`)
    }

    for (const item of detail.verdict.blocking ?? []) {
      console.log(`  BLOCKING: ${item}`)
    }

    for (const item of detail.verdict.nonBlocking ?? []) {
      console.log(`  note: ${item}`)
    }
  }

  printPreVerify(detail.preVerify)
  printReview(detail.review)

  if (verifiedOnMerge({ stage: shown.stage, status: shown })) {
    console.log(`\n${approveHint(manifest, detail, id)}`)
  }
}

async function preflight(manifest) {
  const env = makeEnv(manifest)
  const problems = []
  const warnings = []

  async function probe(label, cmd, args, { problem = label, ...options } = {}) {
    const result = await sh(cmd, args, { env, cwd: manifest.repo.path, ...options })
    const text = (result.stdout || result.stderr).trim().split('\n')[0]
    console.log(`${result.code === 0 ? 'ok  ' : 'FAIL'} ${label}: ${text}`)

    if (result.code !== 0) {
      problems.push(problem)
    }

    return result
  }

  // A probe that failed is already a problem, and a version is only ever a warning.
  function versionCheck(tool, result) {
    if (result.code !== 0) {
      return
    }

    const warning = versionWarning(tool, result.stdout, VERIFIED_VERSIONS[tool])

    if (warning) {
      warnings.push(warning)
    }
  }

  console.log(`manifest ok: ${manifest.rollout}, ${manifest.prs.length} PR(s): ${manifest.prs.map((pr) => pr.id).join(', ')}`)

  const toWrite = manifest.prs.filter((pr) => !existsSync(pr.brief)).map((pr) => pr.id)

  if (toWrite.length > 0) {
    console.log(`ok   briefs the driver will write when their dependencies merge: ${toWrite.join(', ')}`)
  }

  const unplanned = prsWithoutPlan(manifest)

  if (unplanned.length > 0) {
    const [id] = unplanned

    warnings.push(
      `no section in the plan for ${unplanned.join(', ')}: the UI cannot show their slice of it. Start each PR's entry with its id, in a heading ("### ${id} …") or in bold ("**${id} …**")`,
    )
  }

  const claude = await probe('claude', manifest.claudeBin, ['--version'], {
    problem: `claude (${manifest.claudeBin}) did not run: put it on PATH or repo.pathPrepend, or set claudeBin in manifest.yaml`,
  })

  versionCheck('claude', claude)

  const wrapper = claudeWrapperWarning(manifest.claudeBin, env.PATH)

  if (wrapper) {
    warnings.push(wrapper)
  }

  const userSettings = userSettingsCheck(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'))

  for (const line of userSettings.lines) {
    console.log(line)
  }

  warnings.push(...userSettings.warnings)

  // Under Docker the commands run in the image, and runtimeCheck looks for their tools there.
  const hostTools = manifest.sandbox?.runtime === 'docker' ? [] : probeTools(manifest)

  for (const tool of hostTools) {
    await probe(tool, tool, ['--version'])
  }

  const gh = await probe('gh', 'gh', ['--version'], { problem: 'gh did not run: put it on PATH or repo.pathPrepend' })

  versionCheck('gh', gh)

  const runtime = await runtimeCheck(manifest, claude.code === 0 ? claude.stdout : null)

  for (const line of runtime.lines) {
    console.log(line)
  }

  problems.push(...runtime.problems)
  warnings.push(...runtime.warnings)

  await probe('gh auth', 'gh', ['auth', 'status'], { env: ghEnv(manifest) })
  await probe('git fetch', 'git', ['-C', manifest.repo.path, 'fetch', '--quiet', 'origin'])

  const catalog = await catalogCheck(manifest)

  for (const line of catalog.lines) {
    console.log(line)
  }

  problems.push(...catalog.problems)

  const remote = await sh('git', ['-C', manifest.repo.path, 'remote', 'get-url', 'origin'], { env })
  const origin = await originCheck(manifest, remote.code === 0 ? remote.stdout.trim() : '', (host) => sshHostname(manifest, host))
  console.log(`${origin.ok ? 'ok  ' : 'FAIL'} origin: ${origin.text}`)

  if (!origin.ok) {
    problems.push(origin.text)
  }

  let info = null

  try {
    info = (await clientFor(manifest).request('GET', `repos/${manifest.repo.github}`)).body
  } catch (error) {
    problems.push(`cannot read the repository: ${ghError(error)}`)
  }

  if (info) {
    if (manifest.repo.merge.method === 'squash' && !info.allow_squash_merge) {
      problems.push('squash merges are disabled on the repository')
    }

    if (
      manifest.repo.merge.method === 'squash' &&
      (info.squash_merge_commit_title !== 'PR_TITLE' || info.squash_merge_commit_message !== 'BLANK')
    ) {
      warnings.push(
        `repository squash default is ${info.squash_merge_commit_title}/${info.squash_merge_commit_message}; the driver passes --subject and an empty --body, so its merges are one line anyway`,
      )
    }

    if (manifest.repo.merge.admin && !info.permissions?.admin) {
      problems.push('merge.admin is set but the gh account is not a repository admin')
    }

    if (info.private === false && manifest.repo.public === false) {
      problems.push('the repository is public but repo.public is false')
    }

    if (info.private === true && manifest.repo.public === true) {
      warnings.push('the repository is private: set repo.public: false to drop the public-repository rules from the prompts')
    }
  }

  if (manifest.repo.agentToken) {
    try {
      const agent = await agentTokenCheck(manifest)
      const stored = await storedLoginCheck(manifest)

      for (const line of [...agent.lines, ...stored.lines]) {
        console.log(line)
      }

      problems.push(...agent.problems, ...stored.problems)
      warnings.push(...agent.warnings)
    } catch (error) {
      problems.push(`agent token: ${error.message}`)
    }
  } else {
    warnings.push('no repo.agentToken: agents act on GitHub as you')

    if (manifest.repo.maintainers.length > 0) {
      warnings.push(
        "repo.maintainers without repo.agentToken: comments agents post under your login count as your review feedback (the driver's own replies carry a marker and are skipped)",
      )
    }
  }

  if (manifest.policy.merge === 'auto') {
    warnings.push('policy.merge is auto: the driver merges without asking')
  }

  const battery = await batteryWarning()

  if (battery) {
    warnings.push(battery)
  }

  const guard = guardSelfTest(manifest)

  for (const line of guard.lines) {
    console.log(line)
  }

  problems.push(...guard.problems)

  if (values.live) {
    problems.push(...(await liveChecks(manifest, runtime)))
  }

  for (const warning of warnings) {
    console.log(`warn ${warning}`)
  }

  if (problems.length > 0) {
    console.log(`\npreflight FAILED:\n- ${problems.join('\n- ')}`)
    process.exit(1)
  }

  console.log('\npreflight ok')
}

async function liveChecks(manifest, runtime) {
  const docker = manifest.sandbox.runtime === 'docker'

  if (docker && runtime.problems.length > 0) {
    console.log('info --live skipped the boundary proof and the live guard test: fix the runtime problems above first')

    return []
  }

  const problems = []

  for (const check of docker ? [boundaryProof, liveGuardTest] : [liveGuardTest]) {
    const result = await check(manifest)

    for (const line of result.lines) {
      console.log(line)
    }

    problems.push(...result.problems)
  }

  return problems
}

function openBrowser(url) {
  const opener = { darwin: 'open', linux: 'xdg-open' }[process.platform]

  if (opener) {
    execFile(opener, [url], () => {})
  }
}

async function ui() {
  const root = rolloutRoot(values.root)
  const port = values.port ?? '0'

  if (!/^\d+$/.test(port) || Number(port) > 65535) {
    console.error(`rollout ui: --port must be a number from 0 to 65535, got ${port}`)
    process.exit(1)
  }

  const readOnly = values['read-only']
  const server = await startServer({ root, port: Number(port), readOnly })
  console.log(`rollout ui: ${server.url} (Ctrl-C stops it)`)

  if (readOnly) {
    console.log('read-only: the controls are disabled')
  }

  if (values.open) {
    openBrowser(server.url)
  }

  async function shutdown() {
    await server.close()
    process.exit(0)
  }

  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

// What the command does, printed before it is sent. A refused one goes to
// stderr and is never posted. False with no ledger yet, where nothing can be told.
function previewed(manifest, request) {
  const preview = commandPreview(manifest, request)

  if (!preview) {
    return false
  }

  const [first, ...more] = preview.lines
  const text = [`${request.id}  ${first}`, ...more.map((line) => `    ${line}`)].join('\n')

  if (!preview.applies) {
    console.error(text)
    process.exit(1)
  }

  console.log(text)

  return true
}

// The comment block right after the shebang.
function usage() {
  const lines = readFileSync(new URL(import.meta.url), 'utf8').split('\n')
  const end = lines.findIndex((line, index) => index > 0 && !line.startsWith('//'))

  return lines.slice(1, end).join('\n')
}

async function main() {
  if (!command || command === 'help') {
    console.log(usage())
    return
  }

  if (process.env.ROLLOUT_ROLE && command !== 'status' && command !== 'card') {
    console.error('rollout: agents cannot drive the rollout (ROLLOUT_ROLE is set)')
    process.exit(1)
  }

  // Before currentManifest(): ui works over a root of rollouts, not one --dir. Agents
  // are refused above because the printed URL carries the token.
  if (command === 'ui') {
    await ui()
    return
  }

  const manifest = currentManifest()

  switch (command) {
    case 'run': {
      console.log(runtimeLine(runtimeSummary(manifest)))

      const warning = await batteryWarning()

      if (warning) {
        console.log(`warn ${warning}`)
      }

      await runDriver(manifest)
      break
    }

    case 'status':
      status(manifest)
      break

    case 'card':
      card(manifest, requireId(manifest))
      break

    case 'wait': {
      const merged = mergedIds(manifest)
      const cursor = sinceCursor()
      const reads = { signature: changeSignature, ledger: currentLedger, holder: lockHolder, sleptMs }
      const result = await waitForItems({ manifest, merged, cursor, now: Date.now, sleep, reads })

      printWait(manifest, merged, result)
      // Never process.exit here: on macOS it can end the process before the lines reach a pipe.
      process.exitCode = result.exit
      break
    }

    case 'approve': {
      const id = requireId(manifest)
      const verified = shownVerification(manifest, id)
      const approval = verified ? { cmd: 'approve', id, sha: verified.sha, patchId: verified.patchId } : { cmd: 'approve', id }

      if (!previewed(manifest, approval)) {
        console.error('nothing to approve: no ledger yet')
        process.exit(1)
      }

      postCommand(manifest, approval)
      console.log('queued')
      break
    }

    case 'note': {
      const id = requireId(manifest)
      const text = rest.slice(1).join(' ').trim()

      if (!text) {
        console.error('note needs the answer text')
        process.exit(1)
      }

      previewed(manifest, { cmd: 'note', id, text })
      postCommand(manifest, { cmd: 'note', id, text })
      console.log('queued')
      break
    }

    case 'retry': {
      const retry = { cmd: 'retry', id: requireId(manifest) }

      previewed(manifest, retry)
      postCommand(manifest, retry)
      console.log('queued')
      break
    }

    case 'hold':
    case 'release':
      postCommand(manifest, scopedCommand(manifest, command))
      console.log('queued')
      break

    case 'stop': {
      if (!lockHolder(manifest)) {
        console.log('no driver is running')
        break
      }

      const answer = stopDriver(manifest)

      if (answer.status !== 202) {
        console.error(answer.body.error)
        process.exit(1)
      }

      const { pid } = answer.body

      for (let waited = 0; waited < 30 && lockHolder(manifest); waited += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }

      console.log(lockHolder(manifest) ? `driver ${pid} is still stopping` : `driver ${pid} stopped; agents resume on the next run`)
      break
    }

    case 'clean': {
      if (lockHolder(manifest)) {
        console.error('a driver is running: stop it before clean')
        process.exit(1)
      }

      const lines = (await removeMirror(manifest)).map((path) => `removed ${path}`)
      let swept

      try {
        swept = await sweepServices(manifest)
      } catch (error) {
        if (lines.length > 0) {
          console.log(lines.join('\n'))
        }

        console.error(`could not remove the service containers: ${error.message}`)
        process.exit(1)
      }

      lines.push(...swept.map((id) => `removed container ${id}`))
      console.log(lines.length > 0 ? lines.join('\n') : 'nothing to remove')
      break
    }

    case 'preflight':
      await preflight(manifest)
      break

    // The subcommand is checked by value: the docs tests read every case label as a command.
    case 'sandbox': {
      if (rest[0] !== 'build') {
        console.error(`unknown sandbox command ${rest[0] ?? '(none)'}, known: build`)
        process.exit(1)
      }

      const { code, image, pnpm } = await buildImage(manifest)

      if (code !== 0) {
        console.error(`docker build of ${image} exited ${code}`)
        process.exit(code ?? 1)
      }

      if (pnpm) {
        console.log(`built ${image} with pnpm ${pnpm}, the version packageManager pins on origin/${manifest.repo.base}`)
      } else {
        console.log(`built ${image} with the latest pnpm, because origin/${manifest.repo.base} pins none in packageManager`)
      }

      break
    }

    default:
      console.error(`unknown command ${command}`)
      process.exit(1)
  }
}

main().catch((error) => {
  console.error(error.message ?? error)
  process.exit(1)
})
