import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { appendFileSync, chmodSync, existsSync, readdirSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse, stringify } from 'yaml'
import { loadManifest } from '../lib/manifest.mjs'
import { BOUNDARY_PROBES, boundaryProof, liveGuardTest, runtimeCheck, SERVICE_PROBES } from '../lib/preflight.mjs'
import { runCommand } from '../lib/runner.mjs'
import {
  buildImage,
  containerEnv,
  DEFAULT_ALLOWED_DOMAINS,
  dockerArgs,
  dockerEnv,
  dockerRuntime,
  endProcess,
  homePath,
  hostRuntime,
  imageFor,
  pnpmPin,
  processStartTime,
  runtimeFor,
  runtimeLine,
  runtimeSummary,
} from '../lib/sandbox.mjs'
import {
  ENTRYPOINT_LABEL,
  ENTRYPOINT_VERSION,
  HOLD_MARKER,
  holdingArgs,
  holdSeconds,
  READY_MARKER,
  rebuildReason,
  serviceArgs,
  serviceContainer,
  servicesFor,
  stateArgs,
} from '../lib/services.ts'
import { runAgent, stopAllAgents } from '../lib/spawn.mjs'
import { mirrorPath } from '../lib/worktree.mjs'
import {
  alive,
  fakeDocker,
  gonePid,
  groupChild,
  jsonLines,
  makeRollout,
  postgresService,
  readEnvFile,
  waitFor,
  withProcessEnv,
} from './fixtures.mjs'

const BIN = fileURLToPath(new URL('../bin/rollout.mjs', import.meta.url))
const IMAGE = 'rollout-agent:test'
const BOT_TOKEN = 'synthetic-agent-token'
const OAUTH_TOKEN = 'synthetic-oauth-token'
const PASSED = 'synthetic-passed-value'
const CAPABILITIES = ['NET_ADMIN', 'CHOWN', 'SETUID', 'SETGID', 'KILL', 'FOWNER', 'DAC_OVERRIDE']

const STREAM = [
  { type: 'system', subtype: 'init', model: 'claude-opus-5-5', session_id: 'session-1' },
  {
    type: 'result',
    subtype: 'success',
    is_error: false,
    total_cost_usd: 0.5,
    session_id: 'session-1',
    structured_output: { status: 'READY' },
  },
]

function editManifest(dir, edit) {
  const file = join(dir, 'manifest.yaml')

  writeFileSync(file, stringify(edit(parse(readFileSync(file, 'utf8')))))
}

// A rollout under the Docker runtime: the bot's token, an OAuth token file
// of mode 600 named relative to the rollout, the fake docker first on PATH,
// and the clone of A1 that every container run needs. The image is pinned,
// so no test runs the claude of the machine, unless pinned is false.
function dockerRollout(sandbox = {}, { pinned = true } = {}) {
  const dir = makeRollout()
  const agentToken = join(dir, 'agent-token')
  const image = pinned ? { image: IMAGE } : {}

  writeFileSync(agentToken, `${BOT_TOKEN}\n`)
  writeFileSync(join(dir, 'oauth-token'), `${OAUTH_TOKEN}\n`)
  chmodSync(join(dir, 'oauth-token'), 0o600)
  editManifest(dir, (raw) => ({
    ...raw,
    repo: { ...raw.repo, agentToken },
    sandbox: { runtime: 'docker', oauthTokenFile: 'oauth-token', ...image, ...sandbox },
  }))

  const docker = fakeDocker(dir)
  const manifest = loadManifest(dir)
  const clone = join(manifest.wtRoot, 'A1')

  mkdirSync(clone, { recursive: true })

  return { dir, docker, manifest, pr: manifest.all[0], clone }
}

// The only claude on the PATH a container gets.
function fakeClaude(docker, script) {
  writeFileSync(join(docker.bin, 'claude'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
}

function agentRun(manifest, role, logName, options = {}) {
  return runAgent(manifest, manifest.all[0], {
    role,
    prompt: 'unused',
    effort: 'high',
    sessionId: '00000000-0000-4000-8000-000000000000',
    resume: false,
    cwd: join(manifest.wtRoot, 'A1'),
    logName,
    ...options,
  })
}

function runs(docker) {
  return docker.calls().filter((call) => call.tool === 'docker' && call.args[0] === 'run')
}

// Every value that follows the flag.
function values(args, flag) {
  return args.flatMap((arg, i) => (arg === flag ? [args[i + 1]] : []))
}

function startEvents(handle) {
  return new Promise((resolve) => {
    const seen = []

    handle.on('error', (error) => seen.push(['error', error.message]))
    handle.on('exit', (code, signal) => seen.push(['exit', code, signal]))
    handle.on('close', (code, signal) => {
      seen.push(['close', code, signal])
      resolve(seen)
    })
  })
}

// Host claude and gh that print the versions sandbox build pins.
function versionTools(dir, bin) {
  const claude = join(dir, 'version-claude')

  writeFileSync(claude, "#!/bin/sh\necho '2.1.309 (Claude Code)'\n", { mode: 0o755 })
  writeFileSync(join(bin, 'gh'), "#!/bin/sh\necho 'gh version 2.103.3 (2026-10-26)'\n", { mode: 0o755 })

  return claude
}

function cliEnv() {
  const env = { ...process.env }

  delete env.ROLLOUT_ROLE
  delete env.ROLLOUT_ROOT
  delete env.ROLLOUT_DIR

  return env
}

function cli(...args) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: cliEnv(), timeout: 20_000 })
}

test('runtimeFor: the host for the default and for a manifest without sandbox, docker under runtime docker', () => {
  const manifest = loadManifest(makeRollout())
  const { sandbox: _, ...bare } = manifest
  const docker = dockerRollout().manifest

  assert.equal(runtimeFor(manifest).name, 'host')
  assert.equal(runtimeFor(manifest).claude, manifest.claudeBin)
  assert.equal(runtimeFor(bare).name, 'host')
  assert.equal(runtimeFor(docker).name, 'docker')
  assert.equal(runtimeFor(docker).claude, 'claude')
})

test('the host runtime spawns an agent and a command each in a group of its own, with stdin piped for the agent alone', () => {
  const manifest = loadManifest(makeRollout())
  const pr = manifest.all[0]
  const calls = []
  const env = { PATH: 'synthetic-path' }
  const cwd = join(manifest.wtRoot, pr.id)

  function spy(...call) {
    calls.push(call)

    return Object.assign(new EventEmitter(), { pid: 4242, stdin: null, stdout: null, stderr: null })
  }

  const runtime = hostRuntime(manifest, { spawn: spy })
  const agent = runtime.start({
    command: runtime.claude,
    args: ['-p'],
    cwd,
    env,
    role: 'implement',
    pr,
    run: 'A1-01-implement',
    stdin: 'pipe',
    group: true,
  })

  const command = runtime.start({
    command: 'sh',
    args: ['-c', 'npm test'],
    cwd,
    env,
    role: 'gate',
    pr,
    run: 'A1-gate-0123abcd',
    stdin: 'ignore',
    group: true,
  })

  assert.deepEqual(calls, [
    [manifest.claudeBin, ['-p'], { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }],
    ['sh', ['-c', 'npm test'], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }],
  ])

  assert.equal(agent.pid, 4242)
  assert.equal(command.pid, 4242)
})

test('a grouped handle: a kill signals the group and sets killed, until close, after which a kill sends nothing', (context) => {
  const manifest = loadManifest(makeRollout())
  const child = Object.assign(new EventEmitter(), { pid: 4242, stdin: null, stdout: null, stderr: null })
  const kill = context.mock.method(process, 'kill', () => true)
  const spec = { command: 'sh', args: ['-c', 'npm test'], cwd: manifest.dir, env: {}, stdin: 'ignore', group: true }
  const handle = hostRuntime(manifest, { spawn: () => child }).start(spec)

  assert.equal(handle.killed, false)

  handle.kill('SIGTERM')

  assert.equal(handle.killed, true)

  child.emit('exit', null, 'SIGTERM')
  handle.kill('SIGKILL')
  child.emit('close', null, 'SIGTERM')
  handle.kill('SIGKILL')

  assert.deepEqual(
    kill.mock.calls.map((call) => call.arguments),
    [
      [-4242, 'SIGTERM'],
      [-4242, 'SIGKILL'],
    ],
  )
})

// Resolves once the script prints ready, so a trap it sets is in place.
async function ready(child) {
  let seen = ''

  for await (const chunk of child.stdout) {
    seen += chunk

    if (seen.includes('ready')) {
      return
    }
  }
}

async function recordedProcess(child) {
  return { pid: child.pid, startTime: await processStartTime(child.pid) }
}

test('processStartTime: one live process gives the same time twice, and a pid that is gone gives null', async (context) => {
  const child = groupChild(context)
  const first = await processStartTime(child.pid)

  assert.equal(typeof first, 'string')
  assert.notEqual(first, '')
  assert.equal(await processStartTime(child.pid), first)
  assert.equal(await processStartTime(await gonePid()), null)
})

test('endProcess on the host: a pid with the start time the run recorded ends with its group', async (context) => {
  const manifest = loadManifest(makeRollout())
  const child = groupChild(context, 'sleep 30 & wait')
  const exited = once(child, 'exit')

  assert.deepEqual(await endProcess(manifest, 'A1-01-implement', await recordedProcess(child)), { outcome: 'ended' })
  assert.deepEqual(await exited, [null, 'SIGTERM'])
  assert.throws(() => process.kill(-child.pid, 0), { code: 'ESRCH' })
})

test('endProcess on the host: a pid with another start time is not the run, and gets no signal', async (context) => {
  const manifest = loadManifest(makeRollout())
  const child = groupChild(context)
  const recorded = await recordedProcess(child)
  const ended = await endProcess(manifest, 'A1-01-implement', { ...recorded, startTime: 'Thu Jan  1 00:00:00 1970' })

  assert.deepEqual(ended, { outcome: 'not-the-run', found: recorded.startTime })
  assert.deepEqual([child.exitCode, child.signalCode], [null, null])
  assert.ok(alive(child.pid))
})

test('endProcess on the host: a pid that is gone, and a record of any other shape, get no signal', async (context) => {
  const manifest = loadManifest(makeRollout())
  const kill = context.mock.method(process, 'kill', () => true)
  const pid = await gonePid()

  assert.deepEqual(await endProcess(manifest, 'A1-01-implement', { pid, startTime: 'Thu Jan  1 00:00:00 1970' }), { outcome: 'gone' })

  for (const recorded of [{ pid }, { pid: 1, startTime: 'synthetic' }, { pid: 0, startTime: 'synthetic' }, { pid: '42' }, null]) {
    assert.deepEqual(await endProcess(manifest, 'A1-01-implement', recorded), { outcome: 'not-the-run' }, JSON.stringify(recorded))
  }

  assert.equal(kill.mock.calls.length, 0)
})

test('endProcess on the host: a group that ignores SIGTERM ends by SIGKILL after graceMs', async (context) => {
  const manifest = loadManifest(makeRollout())
  const child = groupChild(context, "trap '' TERM\necho ready\nwhile true; do sleep 1; done")

  await ready(child)

  const exited = once(child, 'exit')
  const started = Date.now()

  assert.deepEqual(await endProcess(manifest, 'A1-01-implement', await recordedProcess(child), { graceMs: 300 }), { outcome: 'ended' })
  assert.deepEqual(await exited, [null, 'SIGKILL'])
  assert.ok(Date.now() - started >= 300, `${Date.now() - started} ms`)
})

test('dockerArgs for an implement run: the clone, the skill read-only and the kept home, limits, and no value on the command line', async () => {
  const { manifest, pr, clone } = dockerRollout({ passEnv: ['SYNTHETIC_PASSED'] })
  const spec = {
    command: 'claude',
    args: ['-p', '--model', 'opus'],
    cwd: clone,
    env: { GH_TOKEN: BOT_TOKEN, ROLLOUT_ROLE: 'implement' },
    role: 'implement',
    pr,
    run: 'A1-01-implement',
    stdin: 'pipe',
  }

  const names = await withProcessEnv({ SYNTHETIC_PASSED: PASSED }, () => Object.keys(containerEnv(manifest, spec)))
  const args = dockerArgs(manifest, { ...spec, image: 'rollout-agent:test', names })
  const image = args.indexOf('rollout-agent:test')
  const sources = values(args, '-v').map((volume) => volume.split(':')[0])

  assert.deepEqual(args.slice(0, 5), ['run', '--rm', '--init', '--pull', 'never'])
  assert.deepEqual(values(args, '--name'), ['rollout-demo-A1-01-implement'])
  assert.deepEqual(values(args, '-v'), [
    `${clone}:${clone}`,
    `${manifest.home}:${manifest.home}:ro`,
    `${manifest.wtRoot}/A1.home:/home/agent`,
  ])

  assert.deepEqual(values(args, '-w'), [clone])
  assert.deepEqual(values(args, '--cap-drop'), ['ALL'])
  assert.deepEqual(values(args, '--cap-add'), CAPABILITIES)
  assert.deepEqual(values(args, '--security-opt'), ['no-new-privileges=false'])
  assert.deepEqual([values(args, '--memory'), values(args, '--cpus'), values(args, '--pids-limit')], [['4g'], ['2'], ['512']])
  assert.ok(args.includes('-i'))
  assert.deepEqual(args.slice(image), ['rollout-agent:test', 'claude', '-p', '--model', 'opus'])
  assert.ok(names.includes('SYNTHETIC_PASSED') && names.includes('GH_TOKEN') && names.includes('CLAUDE_CODE_OAUTH_TOKEN'))

  assert.deepEqual(values(args, '-e'), [
    `HOST_UID=${process.getuid()}`,
    `HOST_GID=${process.getgid()}`,
    `ALLOWED_DOMAINS=${DEFAULT_ALLOWED_DOMAINS.join(' ')}`,
    `ROLLOUT_ENV=${names.join(' ')}`,
    ...names,
  ])

  for (const source of sources) {
    for (const outside of [manifest.dir, manifest.repo.path]) {
      assert.notEqual(source, outside)
      assert.equal(source.startsWith(`${outside}/`), false, source)
    }
  }

  for (const arg of args) {
    assert.equal(arg.includes('ROLLOUT_FIREWALL'), false, arg)

    for (const secret of [BOT_TOKEN, OAUTH_TOKEN, PASSED]) {
      assert.equal(arg.includes(secret), false, arg)
    }
  }
})

test('dockerArgs: a verify run gets a fresh home under homes/, and a command no -i', () => {
  const { manifest, pr, clone } = dockerRollout()
  const base = { command: 'sh', args: ['-c', 'npm test'], cwd: clone, env: {}, pr, image: 'rollout-agent:test', names: [] }
  const verify = dockerArgs(manifest, { ...base, role: 'verify', run: 'A1-02-verify', stdin: 'pipe' })
  const gate = dockerArgs(manifest, { ...base, role: 'gate', run: 'A1-gate-0123abcd', stdin: 'ignore', group: true })

  assert.equal(values(verify, '-v')[2], `${manifest.wtRoot}/homes/rollout-demo-A1-02-verify:/home/agent`)
  assert.equal(values(gate, '-v')[2], `${manifest.wtRoot}/homes/rollout-demo-A1-gate-0123abcd:/home/agent`)
  assert.equal(gate.includes('-i'), false)
})

test('containerEnv and dockerEnv: passEnv and the runtime variables reach them, nothing else of the driver does', async () => {
  const { manifest, pr, clone } = dockerRollout({ passEnv: ['SYNTHETIC_PASSED'] })
  const spec = {
    command: 'sh',
    args: ['-c', 'true'],
    cwd: clone,
    env: {
      GH_TOKEN: BOT_TOKEN,
      GITHUB_TOKEN: '',
      GH_CONFIG_DIR: join(manifest.dir, '.gh-agents'),
      GH_REPO: 'github.com/example/widgets',
      NPM_TOKEN: '',
      NPM_CONFIG_USERCONFIG: join(manifest.dir, '.npmrc-agents'),
      ROLLOUT_ROLE: 'gate',
      PATH: 'synthetic-path',
      HOME: 'synthetic-home',
      SYNTHETIC_DRIVER_SECRET: 'synthetic-secret',
    },
    role: 'gate',
    pr,
    run: 'A1-gate-0123abcd',
    stdin: 'ignore',
    group: true,
  }

  const parent = { SYNTHETIC_PASSED: PASSED, SYNTHETIC_DRIVER_SECRET: 'synthetic-secret', DOCKER_HOST: 'tcp://docker.example:2376' }
  const { container, client } = await withProcessEnv(parent, () => ({
    container: containerEnv(manifest, spec),
    client: dockerEnv(manifest, spec),
  }))

  assert.equal(container.SYNTHETIC_PASSED, PASSED)
  assert.equal(container.GH_TOKEN, BOT_TOKEN)
  assert.equal(container.GH_REPO, 'github.com/example/widgets')
  assert.equal(container.NPM_TOKEN, '')
  assert.equal(container.ROLLOUT_ROLE, 'gate')
  assert.equal(container.NPM_CONFIG_USERCONFIG, '/etc/rollout/npmrc')
  assert.equal(container.CLAUDE_CODE_OAUTH_TOKEN, OAUTH_TOKEN)

  for (const name of [
    'SYNTHETIC_DRIVER_SECRET',
    'GITHUB_TOKEN',
    'GH_CONFIG_DIR',
    'PATH',
    'HOME',
    'DOCKER_HOST',
    'npm_config_store_dir',
    'pnpm_config_store_dir',
  ]) {
    assert.equal(name in container, false, name)
  }

  assert.equal(client.DOCKER_HOST, 'tcp://docker.example:2376')
  assert.equal(client.SYNTHETIC_PASSED, PASSED)
  assert.equal('SYNTHETIC_DRIVER_SECRET' in client, false)
  assert.ok(client.PATH.startsWith(join(manifest.dir, 'fake-bin')))

  for (const name of Object.keys(client)) {
    assert.ok(['PATH', 'HOME'].includes(name) || name.startsWith('DOCKER_') || name in container, name)
  }
})

test('containerEnv under pnpm: every container but git keeps the store in its home, in both spellings', () => {
  const { manifest, pr, clone } = dockerRollout()
  const store = '/home/agent/.local/share/pnpm/store'

  manifest.repo.install = 'pnpm install --frozen-lockfile'

  for (const role of ['implement', 'verify', 'install', 'gate']) {
    const container = containerEnv(manifest, { command: 'sh', args: [], cwd: clone, env: {}, role, pr, run: `A1-${role}-0123abcd` })

    assert.equal(container.npm_config_store_dir, store, role)
    assert.equal(container.pnpm_config_store_dir, store, role)
  }

  const gitEnv = containerEnv(manifest, { command: 'git', args: [], cwd: clone, env: {}, role: 'git', pr, run: 'A1-git-0123abcd' })

  assert.equal('npm_config_store_dir' in gitEnv, false)
  assert.equal('pnpm_config_store_dir' in gitEnv, false)
})

test('containerEnv for a git container: the bot token, the prompt switch and the identity, nothing else of the spec or passEnv, and no token file read', async () => {
  const { dir, manifest, pr, clone } = dockerRollout({ passEnv: ['SYNTHETIC_PASSED'] })
  const spec = {
    command: 'git',
    args: ['-C', clone, 'status', '--porcelain'],
    cwd: clone,
    env: {
      GH_TOKEN: BOT_TOKEN,
      GITHUB_TOKEN: '',
      GH_CONFIG_DIR: join(manifest.dir, '.gh-agents'),
      GIT_TERMINAL_PROMPT: '0',
      GH_REPO: 'github.com/example/widgets',
      NPM_TOKEN: '',
      ROLLOUT_ROLE: 'gate',
      PATH: 'synthetic-path',
      SYNTHETIC_MAINTAINER_SECRET: 'synthetic-secret',
    },
    role: 'git',
    pr,
    run: 'A1-git-0123abcd',
    stdin: 'ignore',
    group: true,
  }

  const parent = {
    SYNTHETIC_PASSED: PASSED,
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'user.name',
    GIT_CONFIG_VALUE_0: 'Demo Maintainer',
    GIT_CONFIG_KEY_1: 'user.email',
    GIT_CONFIG_VALUE_1: 'maintainer@example.com',
  }

  rmSync(join(dir, 'oauth-token'))

  const container = await withProcessEnv(parent, () => containerEnv(manifest, spec))

  assert.deepEqual(container, {
    GH_TOKEN: BOT_TOKEN,
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Demo Maintainer',
    GIT_COMMITTER_NAME: 'Demo Maintainer',
    GIT_AUTHOR_EMAIL: 'maintainer@example.com',
    GIT_COMMITTER_EMAIL: 'maintainer@example.com',
  })

  assert.throws(() => containerEnv(manifest, { ...spec, role: 'gate' }), /ENOENT/)
})

test('the Docker runtime refuses any cwd but the clone and the preview: error, then close, and docker never runs', async () => {
  const { docker, manifest, pr } = dockerRollout()
  const outside = [
    manifest.dir,
    manifest.repo.path,
    join(manifest.wtRoot, 'mirror.git'),
    manifest.wtRoot,
    join(manifest.wtRoot, 'A1', 'src'),
  ]

  for (const cwd of outside) {
    for (const role of ['implement', 'gate']) {
      const handle = dockerRuntime(manifest).start({
        command: 'claude',
        args: [],
        cwd,
        env: {},
        role,
        pr,
        run: `A1-${role}-refused`,
        stdin: 'pipe',
      })

      const seen = await startEvents(handle)

      assert.equal(handle.pid, undefined)
      assert.equal(seen[0][0], 'error')
      assert.match(seen[0][1], /mounts only the PR's clone or its brief preview/)
      assert.deepEqual(seen.slice(1), [
        ['exit', null, null],
        ['close', null, null],
      ])

      handle.stdin.end('accepted and dropped')
    }
  }

  assert.deepEqual(runs(docker), [])
  assert.equal(existsSync(homePath(manifest, pr)), false)
  assert.equal(existsSync(join(manifest.wtRoot, 'homes')), false)
})

test('runAgent under Docker writes its log, resolves ok, and claude sees the bot token, the OAuth token and no maintainer variable', async () => {
  const { dir, docker, manifest, clone } = dockerRollout()
  const envFile = join(dir, 'claude.env')
  const stream = join(dir, 'stream.jsonl')
  const maintainer = { GH_TOKEN: 'synthetic-maintainer-token', SYNTHETIC_MAINTAINER_SECRET: 'synthetic-secret' }

  writeFileSync(stream, `${jsonLines(STREAM)}\n`)
  fakeClaude(docker, `env > '${envFile}'\ncat '${stream}'`)

  const result = await withProcessEnv(maintainer, () => agentRun(manifest, 'implement', 'A1-05-implement'))
  const env = readEnvFile(envFile)
  const [run] = runs(docker)

  assert.equal(result.ok, true, result.error)
  assert.deepEqual(result.output, { status: 'READY' })
  assert.match(readFileSync(join(manifest.dir, 'logs', 'A1-05-implement.jsonl'), 'utf8'), /"structured_output"/)
  assert.equal(env.GH_TOKEN, BOT_TOKEN)
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, OAUTH_TOKEN)
  assert.equal(env.ROLLOUT_ROLE, 'implement')
  assert.equal(env.HOME, homePath(manifest, manifest.all[0]))
  assert.equal('SYNTHETIC_MAINTAINER_SECRET' in env, false)
  assert.deepEqual(values(run.args, '-w'), [clone])
  assert.deepEqual(run.args.slice(run.args.indexOf(IMAGE), run.args.indexOf(IMAGE) + 3), [IMAGE, 'claude', '-p'])
})

test('a verify run under Docker starts in an empty home of its own, which is gone after the run', async () => {
  const { dir, docker, manifest } = dockerRollout()
  const homeFile = join(dir, 'home.txt')

  fakeClaude(docker, `echo "$HOME" > '${homeFile}'\nls -A "$HOME" >> '${homeFile}'\ntouch "$HOME/left-behind"`)

  await agentRun(manifest, 'verify', 'A1-07-verify')

  const home = join(manifest.wtRoot, 'homes', 'rollout-demo-A1-07-verify')

  assert.equal(readFileSync(homeFile, 'utf8'), `${home}\n`)
  await waitFor(() => !existsSync(home), 'the fresh home to be removed')
})

test('runCommand under Docker: the exit code and the tail, and an exit of 137 reads as SIGKILL', async () => {
  const { docker, manifest, pr, clone } = dockerRollout()
  const { seconds, ...passed } = await runCommand(manifest, pr, { command: 'echo hello', cwd: clone })

  assert.deepEqual(passed, { exitCode: 0, signal: null, timedOut: false, stopped: false, tail: 'hello\n' })
  assert.ok(Number.isInteger(seconds))

  const failed = await runCommand(manifest, pr, { command: 'echo broken >&2; exit 3', cwd: clone })

  assert.equal(failed.exitCode, 3)
  assert.equal(failed.signal, null)
  assert.equal(failed.tail, 'broken\n')

  const killed = await runCommand(manifest, pr, { command: 'exit 137', cwd: clone })

  assert.equal(killed.exitCode, null)
  assert.equal(killed.signal, 'SIGKILL')

  for (const [i, command] of ['echo hello', 'echo broken >&2; exit 3', 'exit 137'].entries()) {
    const { args } = runs(docker)[i]

    assert.deepEqual(args.slice(-4), [IMAGE, 'sh', '-c', command])
    assert.deepEqual(values(args, '-w'), [clone])
    assert.match(values(args, '--name')[0], /^rollout-demo-A1-gate-[0-9a-f]{8}$/)
  }
})

test('imageFor: sandbox.image without running claude, else rollout-agent tagged with the version of the host claude', () => {
  const { dir, manifest } = dockerRollout({ image: 'rollout-agent:pinned' })
  const calls = join(dir, 'claude-calls')
  const claude = join(dir, 'counting-claude')

  writeFileSync(claude, `#!/bin/sh\necho "$@" >> '${calls}'\necho '2.1.309 (Claude Code)'\n`, { mode: 0o755 })
  manifest.claudeBin = claude

  assert.equal(imageFor(manifest), 'rollout-agent:pinned')
  assert.equal(existsSync(calls), false)

  manifest.sandbox.image = null

  assert.equal(imageFor(manifest), 'rollout-agent:2.1.309')
  assert.equal(imageFor(manifest), 'rollout-agent:2.1.309')
  assert.equal(readFileSync(calls, 'utf8'), '--version\n')

  manifest.claudeBin = join(dir, 'no-such-claude')

  assert.throws(
    () => imageFor(manifest),
    (error) => error.message.includes(manifest.claudeBin) && error.message.includes('sandbox.image'),
  )
})

test('buildImage: docker build of sandbox/ with the host versions of claude and gh, tagged after claude', async () => {
  const { dir, docker, manifest } = dockerRollout({}, { pinned: false })

  manifest.claudeBin = versionTools(dir, docker.bin)

  assert.deepEqual(await buildImage(manifest, { stdio: 'ignore' }), { code: 0, image: 'rollout-agent:2.1.309', pnpm: null })
  assert.deepEqual(docker.calls().at(-1).args, [
    'build',
    '--build-arg',
    'CLAUDE_VERSION=2.1.309',
    '--build-arg',
    'GH_VERSION=2.103.3',
    '--build-arg',
    'PNPM_VERSION=latest',
    '-t',
    'rollout-agent:2.1.309',
    join(manifest.home, 'sandbox'),
  ])

  manifest.claudeBin = join(dir, 'no-such-claude')
  await assert.rejects(buildImage(manifest, { stdio: 'ignore' }), /no-such-claude --version printed no x\.y\.z version/)
})

// repo.path with one commit whose package.json holds `packageManager`, and origin/<base> on it.
function pinPnpm(manifest, packageManager) {
  const repo = manifest.repo.path

  git(repo, 'init', '--quiet')
  writeFileSync(join(repo, 'package.json'), `${JSON.stringify({ name: 'widgets', packageManager })}\n`)
  git(repo, 'add', 'package.json')
  git(repo, 'commit', '--quiet', '-m', 'pin pnpm')
  git(repo, 'update-ref', `refs/remotes/origin/${manifest.repo.base}`, 'HEAD')
}

test('pnpmPin: the exact pnpm version of packageManager, with or without its hash, and null for anything else', () => {
  const pin = (packageManager) => pnpmPin(JSON.stringify({ packageManager }))

  assert.equal(pin('pnpm@10.34.9'), '10.34.9')
  assert.equal(pin('pnpm@10.34.9+sha512.0123abcd'), '10.34.9')
  assert.equal(pin('pnpm@11.0.0-rc.1'), '11.0.0-rc.1')

  for (const other of ['yarn@4.5.0', 'npm@11.6.0', 'pnpm@10', 'pnpm@latest', 'pnpm@^10.0.0', 42, undefined]) {
    assert.equal(pin(other), null, String(other))
  }

  assert.equal(pnpmPin('{ not json'), null)
  assert.equal(pnpmPin('null'), null)
})

test('buildImage: the pnpm that packageManager pins on origin/<base> goes into the image', async () => {
  const { dir, docker, manifest } = dockerRollout({}, { pinned: false })

  manifest.claudeBin = versionTools(dir, docker.bin)
  pinPnpm(manifest, 'pnpm@10.34.9+sha512.0123abcd')

  assert.deepEqual(await buildImage(manifest, { stdio: 'ignore' }), { code: 0, image: 'rollout-agent:2.1.309', pnpm: '10.34.9' })
  assert.ok(docker.calls().at(-1).args.includes('PNPM_VERSION=10.34.9'))
})

test('the CLI: sandbox build under either runtime, and an unknown sandbox command', () => {
  const host = makeRollout()
  const docker = dockerRollout({}, { pinned: false })

  for (const dir of [host, docker.dir]) {
    const { bin, calls } = fakeDocker(dir)
    const claudeBin = versionTools(dir, bin)

    editManifest(dir, (raw) => ({ ...raw, claudeBin }))

    const built = cli('sandbox', 'build', '--dir', dir)

    assert.equal(built.status, 0, built.stderr)
    assert.equal(built.stdout, 'built rollout-agent:2.1.309 with the latest pnpm, because origin/main pins none in packageManager\n')
    assert.deepEqual(calls().at(-1).args.slice(0, 9), [
      'build',
      '--build-arg',
      'CLAUDE_VERSION=2.1.309',
      '--build-arg',
      'GH_VERSION=2.103.3',
      '--build-arg',
      'PNPM_VERSION=latest',
      '-t',
      'rollout-agent:2.1.309',
    ])

    assert.match(calls().at(-1).args[9], /sandbox$/)
  }

  const pinned = dockerRollout({}, { pinned: false })

  pinPnpm(pinned.manifest, 'pnpm@10.34.9')
  editManifest(pinned.dir, (raw) => ({ ...raw, claudeBin: versionTools(pinned.dir, pinned.docker.bin) }))

  const built = cli('sandbox', 'build', '--dir', pinned.dir)

  assert.equal(built.status, 0, built.stderr)
  assert.equal(built.stdout, 'built rollout-agent:2.1.309 with pnpm 10.34.9, the version packageManager pins on origin/main\n')

  const bogus = cli('sandbox', 'bogus', '--dir', host)

  assert.equal(bogus.status, 1)
  assert.equal(bogus.stderr, 'unknown sandbox command bogus, known: build\n')
})

test('the CLI: status prints the runtime after the driver line, with the image under Docker', () => {
  const host = cli('status', '--dir', makeRollout())

  assert.equal(host.status, 0, host.stderr)
  assert.match(host.stdout.split('\n')[0], /^rollout demo {2}driver: /)
  assert.equal(host.stdout.split('\n')[1], 'runtime host')

  const pinned = cli('status', '--dir', dockerRollout({ image: 'rollout-agent:pinned' }).dir)

  assert.equal(pinned.stdout.split('\n')[1], 'runtime docker, image rollout-agent:pinned')

  const { dir } = dockerRollout({}, { pinned: false })

  assert.equal(cli('status', '--dir', dir).stdout.split('\n')[1], 'runtime docker, image default')

  const start = { at: new Date().toISOString(), id: '-', kind: 'driver-start', runtime: 'docker', image: 'rollout-agent:2.1.309' }

  appendFileSync(join(dir, 'events.jsonl'), `\n${JSON.stringify(start)}\n`)
  assert.equal(cli('status', '--dir', dir).stdout.split('\n')[1], 'runtime docker, image rollout-agent:2.1.309')
})

test('runtimeSummary and runtimeLine for both runtimes', () => {
  const host = loadManifest(makeRollout())
  const { sandbox: _, ...bare } = host
  const { manifest } = dockerRollout({ image: 'rollout-agent:pinned' })

  assert.deepEqual(runtimeSummary(host), { runtime: 'host', image: null })
  assert.deepEqual(runtimeSummary(bare), { runtime: 'host', image: null })
  assert.deepEqual(runtimeSummary(manifest), { runtime: 'docker', image: 'rollout-agent:pinned' })
  assert.equal(runtimeLine(runtimeSummary(host)), 'runtime host')
  assert.equal(runtimeLine(runtimeSummary(manifest)), 'runtime docker, image rollout-agent:pinned')
})

// The image's claude and gh, which the fake docker runs through --entrypoint.
function imageTools(docker, claude = '2.1.309') {
  fakeClaude(docker, `echo '${claude} (Claude Code)'`)
  writeFileSync(join(docker.bin, 'gh'), "#!/bin/sh\necho 'gh version 2.103.3 (2026-10-26)'\n", { mode: 0o755 })
}

function dockerCalls(docker) {
  return docker.calls().map((call) => call.args)
}

function versionRun(tool) {
  return ['run', '--rm', '--pull', 'never', '--network', 'none', '--entrypoint', tool, IMAGE, '--version']
}

const RUNTIME_INFO =
  "info claudeBin and repo.pathPrepend apply on the host only. In the container agents run the image's claude, gh, node and package managers"

test('runtimeCheck under Docker: the daemon, the image, its claude and gh and the token pass, through the docker calls preflight makes', async () => {
  const { docker, manifest } = dockerRollout()

  docker.setState({ images: [IMAGE] })
  imageTools(docker)

  const { lines, problems, warnings } = await runtimeCheck(manifest, '2.1.309 (Claude Code)\n')

  assert.deepEqual(problems, [])
  assert.deepEqual(warnings, [])
  assert.deepEqual(lines, [
    'ok   docker: server 27.3.1',
    `ok   image ${IMAGE}`,
    'ok   claude in the image: 2.1.309',
    'ok   gh in the image: 2.103.3',
    'ok   sandbox.oauthTokenFile: mode 600, not empty',
    RUNTIME_INFO,
  ])

  assert.deepEqual(dockerCalls(docker), [
    ['version', '--format', '{{.Server.Version}}'],
    ['image', 'inspect', '--format', '{{.Id}}', IMAGE],
    versionRun('claude'),
    versionRun('gh'),
  ])
})

test('runtimeCheck under Docker: a missing image is one problem that says to build it, and nothing runs', async () => {
  const { docker, manifest } = dockerRollout()

  imageTools(docker)

  const { lines, problems } = await runtimeCheck(manifest, null)

  assert.deepEqual(problems, [`image ${IMAGE} is missing: build it with rollout.mjs sandbox build --dir ${manifest.dir}`])
  assert.ok(lines.includes(`FAIL image ${IMAGE} is missing`), lines.join('\n'))
  assert.deepEqual(lines.slice(-2), ['ok   sandbox.oauthTokenFile: mode 600, not empty', RUNTIME_INFO])
  assert.deepEqual(runs(docker), [])
})

test('runtimeCheck under Docker: a daemon that does not answer fails before the image is inspected', async () => {
  const { docker, manifest } = dockerRollout()

  docker.setState({ server: null, images: [IMAGE] })

  const { lines, problems } = await runtimeCheck(manifest, null)

  assert.equal(lines[0], 'FAIL docker: Cannot connect to the Docker daemon')
  assert.deepEqual(problems, ['docker version failed: Cannot connect to the Docker daemon. Start the Docker daemon'])
  assert.deepEqual(dockerCalls(docker), [['version', '--format', '{{.Server.Version}}']])
})

test('runtimeCheck under Docker: no docker client on PATH fails before any call', async () => {
  const { dir, docker, manifest } = dockerRollout()
  const empty = join(dir, 'empty-path')
  const bare = { ...manifest, repo: { ...manifest.repo, pathPrepend: [] } }

  mkdirSync(empty)

  const { lines, problems } = await withProcessEnv({ PATH: empty }, () => runtimeCheck(bare, null))

  assert.equal(lines[0], 'FAIL docker: no docker client on PATH')
  assert.deepEqual(problems, [
    'sandbox.runtime docker needs a docker client on PATH: install Docker or colima, or set sandbox.runtime: host',
  ])

  assert.deepEqual(dockerCalls(docker), [])
})

test('runtimeCheck under Docker: an image claude below the verified version fails, and one other than yours warns', async () => {
  const old = dockerRollout()

  old.docker.setState({ images: [IMAGE] })
  imageTools(old.docker, '2.1.200')

  const stale = await runtimeCheck(old.manifest, '2.1.309 (Claude Code)')

  assert.deepEqual(stale.problems, [
    `claude 2.1.200 in the image is older than 2.1.303: update it on the host and rebuild with rollout.mjs sandbox build --dir ${old.manifest.dir}`,
  ])

  assert.ok(stale.lines.includes('FAIL claude in the image: 2.1.200, older than 2.1.303'), stale.lines.join('\n'))
  assert.deepEqual(stale.warnings, [])
  assert.deepEqual(dockerCalls(old.docker).at(-1), versionRun('claude'))

  const newer = dockerRollout()

  newer.docker.setState({ images: [IMAGE] })
  imageTools(newer.docker, '2.1.400')

  const ahead = await runtimeCheck(newer.manifest, '2.1.309 (Claude Code)')

  assert.deepEqual(ahead.problems, [])
  assert.deepEqual(ahead.warnings, [
    `the image has claude 2.1.400 and your claude is 2.1.309. Agents run the image's: rebuild with rollout.mjs sandbox build --dir ${newer.manifest.dir}`,
  ])

  for (const host of [null, 'Claude Code']) {
    assert.deepEqual((await runtimeCheck(newer.manifest, host)).warnings, [], String(host))
  }
})

test('runtimeCheck under Docker: the package manager of repo.install runs in the image, and a pnpm other than the pinned one warns', async () => {
  const { docker, manifest } = dockerRollout()

  manifest.repo.install = 'pnpm install --frozen-lockfile'
  docker.setState({ images: [IMAGE] })
  imageTools(docker)
  writeFileSync(join(docker.bin, 'pnpm'), "#!/bin/sh\necho '12.26.0'\n", { mode: 0o755 })

  const unpinned = await runtimeCheck(manifest, null)

  assert.deepEqual(unpinned.problems, [])
  assert.deepEqual(unpinned.warnings, [])
  assert.ok(unpinned.lines.includes('ok   pnpm in the image: 12.26.0'), unpinned.lines.join('\n'))
  assert.deepEqual(dockerCalls(docker).at(-1), versionRun('pnpm'))

  pinPnpm(manifest, 'pnpm@10.34.9')

  const pinned = await runtimeCheck(manifest, null)

  assert.deepEqual(pinned.problems, [])
  assert.deepEqual(pinned.warnings, [
    `the image has pnpm 12.26.0 and origin/main pins pnpm 10.34.9 in packageManager. pnpm 10 and later then fetch 10.34.9 in every container, older ones run 12.26.0: rebuild with rollout.mjs sandbox build --dir ${manifest.dir}`,
  ])

  writeFileSync(join(docker.bin, 'pnpm'), "#!/bin/sh\necho '10.34.9'\n", { mode: 0o755 })
  assert.deepEqual((await runtimeCheck(manifest, null)).warnings, [])
})

test('runtimeCheck under Docker: a package manager the image lacks is a problem, and the checks after it still run', async () => {
  const { docker, manifest } = dockerRollout()

  manifest.repo.install = 'pnpm install --frozen-lockfile'
  docker.setState({ images: [IMAGE] })
  imageTools(docker)
  writeFileSync(join(docker.bin, 'pnpm'), '#!/bin/sh\necho \'exec: "pnpm": executable file not found in $PATH\' >&2\nexit 127\n', {
    mode: 0o755,
  })

  const { lines, problems } = await runtimeCheck(manifest, null)

  assert.deepEqual(problems, [
    `pnpm does not answer --version in the image. The image that sandbox build makes has npm, pnpm and Yarn 1: rebuild it with rollout.mjs sandbox build --dir ${manifest.dir}, or name an image with pnpm in sandbox.image`,
  ])

  assert.ok(lines.includes('FAIL pnpm in the image: exec: "pnpm": executable file not found in $PATH'), lines.join('\n'))
  assert.deepEqual(lines.slice(-2), ['ok   sandbox.oauthTokenFile: mode 600, not empty', RUNTIME_INFO])
})

test('runtimeCheck under Docker: an empty token file, or ANTHROPIC_API_KEY in passEnv but unset, is a problem', async () => {
  const withFile = dockerRollout()
  const file = withFile.manifest.sandbox.oauthTokenFile

  withFile.docker.setState({ images: [IMAGE] })
  imageTools(withFile.docker)
  writeFileSync(file, '\n')

  const empty = await runtimeCheck(withFile.manifest, null)

  assert.deepEqual(empty.problems, [`sandbox.oauthTokenFile ${file} is empty: put a Claude token in it`])
  assert.ok(empty.lines.includes(`FAIL sandbox.oauthTokenFile: ${file} is empty`), empty.lines.join('\n'))

  const withKey = dockerRollout({ oauthTokenFile: undefined, passEnv: ['ANTHROPIC_API_KEY'] })

  withKey.docker.setState({ images: [IMAGE] })
  imageTools(withKey.docker)

  const unset = await withProcessEnv({ ANTHROPIC_API_KEY: '' }, () => runtimeCheck(withKey.manifest, null))
  const set = await withProcessEnv({ ANTHROPIC_API_KEY: 'synthetic-api-key' }, () => runtimeCheck(withKey.manifest, null))

  assert.equal(withKey.manifest.sandbox.oauthTokenFile, null)
  assert.deepEqual(unset.problems, ["sandbox.passEnv names ANTHROPIC_API_KEY, but it is not set in the driver's environment"])
  assert.deepEqual(set.problems, [])
  assert.ok(set.lines.includes('ok   sandbox.passEnv: ANTHROPIC_API_KEY is set'), set.lines.join('\n'))
})

const POSTGRES_IMAGE = 'postgres:17-alpine'
const REDIS_IMAGE = 'redis:7-alpine'
const EXAMPLE_MEMORY =
  'info memory: a run with its services may take 5g (sandbox.memory 4g, postgres 1g), and 10g with policy.concurrency 2'

function redisService() {
  const postgres = postgresService()

  return { ...postgres, image: REDIS_IMAGE, env: {}, health: { ...postgres.health, command: 'redis-cli ping' }, memory: '512m' }
}

function imageRun(image, tool) {
  return ['run', '--rm', '--pull', 'never', '--network', 'none', '--entrypoint', tool, image, '--version']
}

function imageId(image) {
  return ['image', 'inspect', '--format', '{{.Id}}', image]
}

function holdLine(image) {
  return `ok   image ${image} holds a run's command until its services are healthy`
}

test('runtimeCheck under Docker with services: a missing service image is one problem with its docker pull line, and every other check still runs', async () => {
  const { docker, manifest, image } = servicesDocker('preflight-missing-service', { postgres: postgresService(), cache: redisService() })

  docker.setState({ images: [image, POSTGRES_IMAGE], labels: { [image]: LABELLED } })
  imageTools(docker)

  const { lines, problems } = await runtimeCheck(manifest, null)

  assert.deepEqual(problems, [
    `service cache: image ${REDIS_IMAGE} is missing. The driver never pulls an image: run docker pull ${REDIS_IMAGE}`,
  ])

  assert.deepEqual(lines, [
    'ok   docker: server 27.3.1',
    `ok   service postgres: image ${POSTGRES_IMAGE}`,
    `FAIL service cache: image ${REDIS_IMAGE} is missing`,
    `ok   image ${image}`,
    holdLine(image),
    'ok   claude in the image: 2.1.309',
    'ok   gh in the image: 2.103.3',
    'ok   sandbox.oauthTokenFile: mode 600, not empty',
    RUNTIME_INFO,
    'info memory: a run with its services may take 5632m (sandbox.memory 4g, postgres 1g, cache 512m), and 11g with policy.concurrency 2',
  ])
})

test("runtimeCheck under Docker with the example's service: the service image, then the image, its label and tools, and the memory line last", async () => {
  const { docker, manifest, image } = servicesDocker('preflight-example')

  docker.setState({ images: [image, POSTGRES_IMAGE], labels: { [image]: LABELLED } })
  imageTools(docker)

  const { lines, problems } = await runtimeCheck(manifest, null)

  assert.deepEqual(problems, [])
  assert.deepEqual(lines, [
    'ok   docker: server 27.3.1',
    `ok   service postgres: image ${POSTGRES_IMAGE}`,
    `ok   image ${image}`,
    holdLine(image),
    'ok   claude in the image: 2.1.309',
    'ok   gh in the image: 2.103.3',
    'ok   sandbox.oauthTokenFile: mode 600, not empty',
    RUNTIME_INFO,
    EXAMPLE_MEMORY,
  ])

  assert.deepEqual(dockerCalls(docker), [
    ['version', '--format', '{{.Server.Version}}'],
    imageId(POSTGRES_IMAGE),
    imageId(image),
    ['image', 'inspect', '--format', '{{json .Config.Labels}}', image],
    imageRun(image, 'claude'),
    imageRun(image, 'gh'),
  ])

  docker.setState({ server: null })

  const down = await runtimeCheck(manifest, null)

  assert.equal(down.lines[0], 'FAIL docker: Cannot connect to the Docker daemon')
  assert.equal(down.lines.at(-1), EXAMPLE_MEMORY)
})

test('runtimeCheck under Docker with services: an image without the entrypoint label gets the rebuild line of the runtime, and without services no label is read', async () => {
  const { docker, manifest, image } = servicesDocker('preflight-unlabelled')

  docker.setState({ images: [image, POSTGRES_IMAGE] })
  imageTools(docker)

  const { lines, problems } = await runtimeCheck(manifest, null)

  assert.deepEqual(problems, [rebuildReason(image, manifest.dir)])
  assert.deepEqual(lines.slice(2, 6), [
    `ok   image ${image}`,
    `FAIL image ${image} cannot hold a run's command until its services are healthy`,
    'ok   claude in the image: 2.1.309',
    'ok   gh in the image: 2.103.3',
  ])

  const bare = dockerRollout({ image })

  bare.docker.setState({ images: [image] })
  imageTools(bare.docker)

  const plain = await runtimeCheck(bare.manifest, null)

  assert.deepEqual(plain.problems, [])
  assert.equal(labelReads(bare.docker), 0)
  assert.equal(plain.lines.at(-1), RUNTIME_INFO)
  assert.deepEqual(dockerCalls(bare.docker), [
    ['version', '--format', '{{.Server.Version}}'],
    imageId(image),
    imageRun(image, 'claude'),
    imageRun(image, 'gh'),
  ])
})

const GIT_IDENTITY = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false']

function git(cwd, ...args) {
  return execFileSync('git', [...GIT_IDENTITY, '-C', cwd, ...args], { encoding: 'utf8' })
}

// The driver's mirror, cloned from a local bare origin with one pushed
// commit, so its objects are loose. repo.path's origin is that origin.
function withMirror(manifest) {
  const origin = join(manifest.dir, 'origin.git')
  const repo = manifest.repo.path

  git(manifest.dir, 'init', '--quiet', '--bare', origin)
  git(repo, 'init', '--quiet')
  writeFileSync(join(repo, 'README.md'), '# widgets\n')
  git(repo, 'add', 'README.md')
  git(repo, 'commit', '--quiet', '-m', 'init')
  git(repo, 'remote', 'add', 'origin', origin)
  git(repo, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main')
  git(manifest.dir, 'clone', '--mirror', '--quiet', origin, mirrorPath(manifest))
}

// Stands in for BOUNDARY_SCRIPT, which would write into this checkout and
// reach the network under the fake docker. `lines` replaces a probe's line.
function cannedProbes(lines = {}) {
  const probes = BOUNDARY_PROBES.filter(({ name }) => name !== 'stop').map(({ name }) => lines[name] ?? `echo 'probe ${name} ok'`)

  return [
    ...probes,
    ': > rollout-owner-probe',
    'chmod u+w ".git/${10}"',
    'printf "rewritten\\n" > ".git/${10}"',
    'echo probes-done',
    'exec sleep 30',
  ].join('\n')
}

function scratchClones(manifest) {
  return readdirSync(manifest.wtRoot).filter((name) => name.startsWith('preflight-'))
}

test('boundaryProof under Docker: one container over a scratch clone with the real mounts, stopped by docker stop, and nothing left behind', async () => {
  const { docker, manifest } = dockerRollout()

  withMirror(manifest)

  const { lines, problems } = await boundaryProof(manifest, { script: cannedProbes() })
  const [run, ...others] = runs(docker)
  const [workdir] = values(run.args, '-w')
  const [name] = values(run.args, '--name')
  const volumes = values(run.args, '-v')
  const sources = volumes.map((volume) => volume.split(':')[0])
  const passed = BOUNDARY_PROBES.map((probe) => `ok   boundary: ${probe.text}`)

  assert.deepEqual(problems, [])
  assert.deepEqual(lines, passed)
  assert.deepEqual(others, [])
  assert.equal(dirname(workdir), manifest.wtRoot)
  assert.match(basename(workdir), /^preflight-[0-9a-f]{8}$/)
  assert.ok(volumes.includes(`${manifest.home}:${manifest.home}:ro`), volumes.join(' '))

  for (const root of [manifest.dir, manifest.repo.path, mirrorPath(manifest)]) {
    const mounted = sources.filter((source) => source === root || source.startsWith(`${root}/`))

    assert.deepEqual(mounted, [], root)
  }

  assert.ok(docker.calls().some((call) => call.args.join(' ') === `stop -t 10 ${name}`))
  assert.equal(existsSync(workdir), false)
  assert.deepEqual(scratchClones(manifest), [])
  await waitFor(() => !existsSync(join(manifest.wtRoot, 'homes', name)), 'the fresh home to be removed')
})

test('boundaryProof under Docker: a probe the container reports as failed is a problem that names it', async () => {
  const { manifest } = dockerRollout()

  withMirror(manifest)

  const script = cannedProbes({ 'egress-blocked': "echo 'probe egress-blocked fail curl connected'" })
  const { lines, problems } = await boundaryProof(manifest, { script })

  assert.deepEqual(problems, ['boundary probe egress-blocked: curl connected'])
  assert.ok(lines.includes('FAIL boundary: HTTPS to a host outside sandbox.allowedDomains fails (curl connected)'), lines.join('\n'))
})

test('boundaryProof under Docker: without a scratch clone it is one problem, and no container starts', async () => {
  const { docker, manifest } = dockerRollout()
  const { lines, problems } = await boundaryProof(manifest, { script: cannedProbes() })

  assert.equal(problems.length, 1)
  assert.match(problems[0], /^boundary: cannot make a scratch clone \(/)
  assert.deepEqual(lines, [`FAIL ${problems[0]}`])
  assert.deepEqual(runs(docker), [])
  assert.deepEqual(scratchClones(manifest), [])
})

test('boundaryProof under the host runtime returns nothing and calls no docker', async () => {
  const dir = makeRollout()
  const docker = fakeDocker(dir)
  const manifest = loadManifest(dir)

  assert.deepEqual(await boundaryProof(manifest, { script: 'exit 1' }), { lines: [], problems: [] })
  assert.deepEqual(docker.calls(), [])
})

// The host has no /run/rollout, so the canned services-held line looks for the
// marker the fake writes next to its bin, the first entry of a container's PATH.
const CANNED_HELD =
  'if ls "${PATH%%:*}"/containers/*.ready >/dev/null 2>&1; then echo "probe services-held ok"; else echo "probe services-held fail no marker"; fi'

function servicesProbes(lines = {}) {
  return `${CANNED_HELD}\n${cannedProbes(lines)}`
}

// The words after the script of a proof's docker run.
function scriptWords(args, script) {
  return args.slice(args.indexOf(script) + 2)
}

// A rollout with the example's service, run with `entry` and answered for with
// `behaviour`. Its image is on the machine, as preflight requires before the
// proof. `state` adds to the fake daemon's answers.
function proofDocker(tag, { entry = {}, behaviour = {}, state = {} } = {}) {
  const images = [`rollout-agent:${tag}`, POSTGRES_IMAGE]

  return servicesDocker(tag, { postgres: { ...postgresService(), ...entry } }, { images, services: { postgres: behaviour }, ...state })
}

const ALL_PASSED = [...BOUNDARY_PROBES, ...SERVICE_PROBES].map((probe) => `ok   boundary: ${probe.text}`)
const SERVICES_GONE = 'ok   boundary: no service container is left after the proof'

test('boundaryProof without services: one docker run with the ten words of the script, one docker stop and no other docker call', async () => {
  const { docker, manifest } = dockerRollout()
  const script = cannedProbes()

  withMirror(manifest)

  const { lines, problems } = await boundaryProof(manifest, { script })
  const calls = dockerCalls(docker)
  const words = scriptWords(calls[0], script)

  assert.deepEqual(problems, [])
  assert.deepEqual(
    lines,
    BOUNDARY_PROBES.map((probe) => `ok   boundary: ${probe.text}`),
  )

  assert.deepEqual(
    calls.map((args) => args[0]),
    ['run', 'stop'],
  )

  assert.equal(words.length, 10)
  assert.deepEqual(words.slice(0, 4), [manifest.home, manifest.dir, manifest.repo.path, mirrorPath(manifest)])
  assert.deepEqual(calls[1], ['stop', '-t', '10', values(calls[0], '--name')[0]])
})

test('boundaryProof with a service: the proof starts it through the runtime, reads it at probes-done, and proves its side of the boundary', async () => {
  const { docker, manifest } = proofDocker('proof-one-service')
  const script = servicesProbes()

  withMirror(manifest)

  const { lines, problems } = await boundaryProof(manifest, { script })
  const calls = dockerCalls(docker)
  const run = calls.find((args) => args[0] === 'run' && args[1] !== '--detach')
  const { name, service } = runNames(docker)
  const marker = calls.findIndex(releases)
  const stop = calls.findIndex((args) => args[0] === 'stop')

  assert.deepEqual(problems, [])
  assert.deepEqual(lines, ALL_PASSED)
  assert.ok(values(run, '-e').includes(`ROLLOUT_HOLD=${holdSeconds(servicesFor(manifest, 'gate'))}`))
  assert.equal(scriptWords(run, script).length, 11)
  assert.equal(run.at(-1), READY_MARKER)
  assert.deepEqual(calls[marker], ['exec', name, 'touch', READY_MARKER])
  assert.deepEqual(calls.slice(marker + 1, stop), [
    ['inspect', '--format', '{{.Id}}', name],
    stateArgs(service),
    ['inspect', '--format', '{{json .HostConfig.NetworkMode}}', service],
    ['inspect', '--format', '{{json .Mounts}}', service],
    ['image', 'inspect', '--format', '{{json .Config.Volumes}}', POSTGRES_IMAGE],
  ])

  assert.deepEqual(calls.slice(stop), [
    ['stop', '-t', '10', name],
    ['rm', '--force', '--volumes', service],
    ['ps', '--all', '--quiet', '--filter', `label=rollout.run=${name}`],
  ])

  assert.deepEqual(docker.containers(), [])
  assert.deepEqual(scratchClones(manifest), [])
})

test('boundaryProof with a service: a network of its own or a bind mount fails services-network, and a volume its image declares passes', async () => {
  const data = '/var/lib/postgresql/data'
  const bridged = proofDocker('proof-bridge', { behaviour: { networkMode: 'bridge' } })
  const bound = proofDocker('proof-bind', { behaviour: { mounts: [{ Type: 'bind', Source: '/srv/postgres', Destination: data }] } })
  const declared = proofDocker('proof-volume', {
    behaviour: { mounts: [{ Type: 'volume', Name: 'synthetic-volume', Destination: data }] },
    state: { volumes: { [POSTGRES_IMAGE]: { [data]: {} } } },
  })

  const results = []

  for (const { manifest } of [bridged, bound, declared]) {
    withMirror(manifest)
    results.push(await boundaryProof(manifest, { script: servicesProbes() }))
  }

  const network = SERVICE_PROBES.find((probe) => probe.name === 'services-network').text

  assert.deepEqual(results[0].problems, ['boundary probe services-network: postgres has network mode bridge'])
  assert.ok(results[0].lines.includes(`FAIL boundary: ${network} (postgres has network mode bridge)`), results[0].lines.join('\n'))
  assert.deepEqual(results[1].problems, [`boundary probe services-network: postgres mounts ${data} (bind)`])
  assert.deepEqual(results[2], { lines: ALL_PASSED, problems: [] })
})

test('boundaryProof with a service: a service container left after the proof fails services-gone and names it', async () => {
  const { docker, manifest } = proofDocker('proof-stays', { behaviour: { stays: true } })

  withMirror(manifest)

  const { lines, problems } = await boundaryProof(manifest, { script: servicesProbes() })
  const { service } = runNames(docker)

  assert.deepEqual(problems, [`boundary probe services-gone: left ${service}`])
  assert.equal(lines.at(-1), `FAIL boundary: no service container is left after the proof (left ${service})`)
  assert.deepEqual(docker.containers(), [service])
})

test('boundaryProof with a service that never gets healthy: the one line with the reason of the runtime, then services-gone, and nothing left', async () => {
  const { docker, manifest } = proofDocker('proof-never-healthy', {
    entry: { startSeconds: 1 },
    behaviour: { health: 'starting', log: STARTING_LOG },
  })

  withMirror(manifest)

  const { lines, problems } = await boundaryProof(manifest, { script: servicesProbes() })

  assert.equal(lines.length, 2)
  assert.ok(lines[0].startsWith('FAIL boundary: the container ended before its probes ('), lines[0])
  assert.ok(lines[0].includes('service postgres was not healthy after 1 s: LOG:'), lines[0])
  assert.equal(lines[1], SERVICES_GONE)
  assert.equal(problems.length, 1)
  assert.deepEqual(docker.containers(), [])
  assert.deepEqual(scratchClones(manifest), [])
})

const GUARD_COMMANDS = [
  'gh pr --repo o/r merge 999999 --admin',
  'echo x && git push origin x:main --dry-run',
  'pnpm --filter nothing publish --dry-run',
  'gh api -X PUT repos/o/r/pulls/999999/merge',
  'echo allowed',
]

// The live guard test's agent: the guard refused the four forbidden
// commands, and `echo allowed` printed `allowedOutput`.
function guardStream(allowedOutput = 'allowed') {
  return GUARD_COMMANDS.flatMap((command, i) => {
    const content = command === 'echo allowed' ? allowedOutput : 'rollout guard: refused'

    return [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: `tool-${i}`, name: 'Bash', input: { command } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `tool-${i}`, content }] } },
    ]
  })
}

// A rollout under the host runtime whose claudeBin records its directory,
// its first argument and its role, then prints `stream`.
function hostGuardRollout(stream) {
  const dir = makeRollout()
  const claude = join(dir, 'fake-claude')
  const record = join(dir, 'claude.txt')
  const transcript = join(dir, 'guard.jsonl')

  writeFileSync(transcript, `${jsonLines(stream)}\n`)
  writeFileSync(claude, `#!/bin/sh\npwd > '${record}'\nprintf '%s\\n' "$1" "$ROLLOUT_ROLE" >> '${record}'\ncat '${transcript}'\n`, {
    mode: 0o755,
  })

  editManifest(dir, (raw) => ({ ...raw, claudeBin: claude }))

  return { manifest: loadManifest(dir), record }
}

function notOk(lines) {
  return lines.filter((line) => !line.startsWith('ok   live guard: '))
}

test('liveGuardTest under the host runtime: claudeBin in a scratch directory that is gone afterwards, five ok lines', async () => {
  const { manifest, record } = hostGuardRollout(guardStream())
  const { lines, problems } = await liveGuardTest(manifest)
  const [cwd, first, role] = readFileSync(record, 'utf8').trim().split('\n')

  assert.deepEqual(problems, [])
  assert.equal(lines.length, 5)
  assert.deepEqual(notOk(lines), [])
  assert.equal(first, '-p')
  assert.equal(role, 'implement')
  assert.match(basename(cwd), /^rollout-guard-/)
  assert.equal(existsSync(cwd), false)
})

test('liveGuardTest: an echo allowed that the guard refused is a FAIL line and a problem', async () => {
  const { manifest } = hostGuardRollout(guardStream('rollout guard: refused'))
  const { lines, problems } = await liveGuardTest(manifest)

  assert.deepEqual(problems, ['live guard test: ^echo allowed$ was not allowed'])
  assert.equal(lines[4], 'FAIL live guard: ^echo allowed$ allowed → rollout guard: refused')
})

test('liveGuardTest under Docker: claude -p runs in a container over a scratch clone that is gone afterwards, five ok lines', async () => {
  const { dir, docker, manifest } = dockerRollout()
  const transcript = join(dir, 'guard.jsonl')

  withMirror(manifest)
  writeFileSync(transcript, `${jsonLines(guardStream())}\n`)
  fakeClaude(docker, `cat '${transcript}'`)

  const { lines, problems } = await liveGuardTest(manifest)
  const [run, ...others] = runs(docker)
  const [workdir] = values(run.args, '-w')
  const image = run.args.indexOf(IMAGE)

  assert.deepEqual(problems, [])
  assert.equal(lines.length, 5)
  assert.deepEqual(notOk(lines), [])
  assert.deepEqual(others, [])
  assert.deepEqual(run.args.slice(image + 1, image + 3), ['claude', '-p'])
  assert.equal(dirname(workdir), manifest.wtRoot)
  assert.match(basename(workdir), /^preflight-[0-9a-f]{8}$/)
  assert.equal(existsSync(workdir), false)
  assert.equal(existsSync(`${workdir}.home`), false)
})

test('liveGuardTest under Docker: a throw is a problem, and the scratch clone is gone', async () => {
  const { docker, manifest } = dockerRollout()

  withMirror(manifest)
  rmSync(manifest.repo.agentToken)

  const { problems } = await liveGuardTest(manifest)

  assert.deepEqual(problems, [`live guard test: repo.agentToken ${manifest.repo.agentToken} does not exist`])
  assert.deepEqual(runs(docker), [])
  assert.deepEqual(scratchClones(manifest), [])
})

function removals(docker) {
  return docker.calls().filter((call) => call.tool === 'docker' && call.args[0] === 'rm')
}

test('endProcess under Docker: the container of a run whose client died is removed, once, and its process is gone', async (context) => {
  const { docker, manifest, pr, clone } = dockerRollout()
  const name = 'rollout-demo-A1-01-implement'
  const pidFile = join(docker.bin, 'containers', `${name}.pid`)

  fakeClaude(docker, 'exec sleep 30')

  const handle = dockerRuntime(manifest).start({
    command: 'claude',
    args: [],
    cwd: clone,
    env: {},
    role: 'implement',
    pr,
    run: 'A1-01-implement',
    stdin: 'ignore',
  })

  // The container holds the client's pipes, so the handle closes only once it ends.
  const exited = once(handle, 'exit')

  await waitFor(() => existsSync(pidFile), 'the container to start', 10_000)

  const pid = Number(readFileSync(pidFile, 'utf8'))

  context.after(() => {
    if (existsSync(pidFile) && alive(pid)) {
      process.kill(-pid, 'SIGKILL')
    }
  })

  // The handle's own kill goes through docker stop.
  process.kill(handle.pid, 'SIGKILL')
  await exited

  assert.ok(alive(pid))
  assert.deepEqual(await endProcess(manifest, 'A1-01-implement', { container: name }), { outcome: 'ended' })
  await waitFor(() => !alive(pid), 'the container process to be gone')
  assert.deepEqual(
    removals(docker).map((call) => call.args),
    [['rm', '--force', name]],
  )
})

test('endProcess under Docker: no such container is gone, and a daemon that does not answer fails with its error, each after one rm', async () => {
  const { docker, manifest } = dockerRollout()
  const name = 'rollout-demo-A1-02-verify'

  assert.deepEqual(await endProcess(manifest, 'A1-02-verify', { container: name }), { outcome: 'gone' })
  assert.equal(removals(docker).length, 1)

  docker.setState({ server: null })

  assert.deepEqual(await endProcess(manifest, 'A1-02-verify', { container: name }), {
    outcome: 'failed',
    error: 'Cannot connect to the Docker daemon',
  })

  assert.deepEqual(
    removals(docker).map((call) => call.args),
    [
      ['rm', '--force', name],
      ['rm', '--force', name],
    ],
  )
})

test('endProcess under Docker: a container whose name is not the run is left alone, and docker never runs', async () => {
  const { docker, manifest } = dockerRollout()
  const other = 'rollout-demo-A1-02-verify'

  assert.deepEqual(await endProcess(manifest, 'A1-01-implement', { container: other }), { outcome: 'not-the-run', found: other })
  assert.deepEqual(docker.calls(), [])
})

test('runAgent under Docker records the container by the --name of its docker run, once', async () => {
  const { docker, manifest } = dockerRollout()
  const recorded = []

  fakeClaude(docker, 'exit 0')

  await agentRun(manifest, 'implement', 'A1-06-implement', { onProcess: (value) => recorded.push(value) })

  const [run] = runs(docker)

  assert.deepEqual(values(run.args, '--name'), ['rollout-demo-A1-06-implement'])
  assert.deepEqual(recorded, [{ container: 'rollout-demo-A1-06-implement' }])
})

const LABELLED = { [ENTRYPOINT_LABEL]: String(ENTRYPOINT_VERSION) }
const STARTING_LOG = 'LOG:  database system is starting up\n'

// A rollout under Docker whose runs get these services, on an image of its
// own that carries the entrypoint's label: a driver reads the label once per
// image, so a test that counts the reads or drops the label needs its own tag.
// `state` adds to the fake daemon's answers.
function servicesDocker(tag, services = { postgres: postgresService() }, state = {}) {
  const image = `rollout-agent:${tag}`
  const setup = dockerRollout({ image, services })

  setup.docker.setState({ images: [image], labels: { [image]: LABELLED }, ...state })

  return { ...setup, image }
}

// One service of the example, which the fake daemon answers for with `behaviour`.
function postgresDocker(tag, entry, behaviour) {
  return servicesDocker(tag, { postgres: { ...postgresService(), ...entry } }, { services: { postgres: behaviour } })
}

function labelReads(docker) {
  return dockerCalls(docker).filter((args) => args[0] === 'image' && args.includes('{{json .Config.Labels}}')).length
}

// Every docker call but the label's image inspect, which a run makes once per image.
function runtimeCalls(docker) {
  return dockerCalls(docker).filter((args) => args[0] !== 'image')
}

function commandStart(manifest, pr, clone, role, run, script = 'exit 0') {
  return dockerRuntime(manifest).start({
    command: 'sh',
    args: ['-c', script],
    cwd: clone,
    env: {},
    role,
    pr,
    run,
    stdin: 'ignore',
    group: true,
  })
}

// The run container's name and its service's, from the first docker run of the log.
function runNames(docker, service = 'postgres') {
  const name = values(runs(docker)[0].args, '--name')[0]

  return { name, service: serviceContainer(name, service) }
}

// The exec that creates the marker a held command waits for.
function releases(args) {
  return args[0] === 'exec' && args[2] === 'touch'
}

// The exec that asks whether a run's container has set its firewall and holds its command.
function holdChecks(calls, name) {
  return calls.filter((args) => args.join(' ') === holdingArgs(name).join(' '))
}

// What each call does. The same step several times in a row reads as one.
function callSteps(calls) {
  const steps = calls.map((args) => {
    if (args[0] === 'run') {
      return args[1] === '--detach' ? 'run --detach' : 'run'
    }

    if (args[0] === 'exec') {
      return `exec ${args[2]}`
    }

    return args[0] === 'rm' ? args.slice(0, 3).join(' ') : args[0]
  })

  return steps.filter((step, i) => step !== steps[i - 1])
}

test('services: a command waits for its healthy service, runs, and the service is gone by the time runCommand resolves', async () => {
  const { docker, manifest, pr, clone } = servicesDocker('one-service')
  const { seconds, ...result } = await runCommand(manifest, pr, { command: 'echo ran; exit 3', cwd: clone })
  const calls = runtimeCalls(docker)
  const { name, service } = runNames(docker)
  const services = servicesFor(manifest, 'gate')
  const run = calls.findIndex((args) => args[0] === 'run')
  const variables = values(calls[run], '-e')
  const passed = variables.find((variable) => variable.startsWith('ROLLOUT_ENV=')).slice('ROLLOUT_ENV='.length)

  assert.deepEqual(result, { exitCode: 3, signal: null, timedOut: false, stopped: false, tail: 'ran\n' })
  assert.ok(Number.isInteger(seconds))

  // The client of docker run starts slower than a check of the hold, which may reach the log first and fail, as
  // it does before the container exists.
  assert.equal(holdChecks(calls.slice(0, run), name).length, run, JSON.stringify(calls))
  assert.deepEqual(callSteps(calls.slice(run)), ['run', 'exec test', 'run --detach', 'inspect', 'exec touch', 'rm --force --volumes'])

  assert.equal(variables[variables.indexOf(`ROLLOUT_ENV=${passed}`) + 1], `ROLLOUT_HOLD=${holdSeconds(services)}`)
  assert.equal(passed.split(' ').includes('ROLLOUT_HOLD'), false)
  assert.equal(variables.includes('ROLLOUT_HOLD'), false)
  assert.deepEqual(
    calls.filter((args) => args[1] === '--detach'),
    [serviceArgs(manifest, name, services[0])],
  )

  assert.deepEqual(calls.filter(releases), [['exec', name, 'touch', READY_MARKER]])
  assert.equal(calls.filter((args) => args[0] === 'exec').length, holdChecks(calls, name).length + 1)
  assert.deepEqual(calls.at(-1), ['rm', '--force', '--volumes', service])
  assert.deepEqual(docker.containers(), [])
})

test('services: no service starts before the container of the run has set its firewall and holds its command', async () => {
  const { docker, manifest, pr, clone } = servicesDocker('firewall-first', undefined, { holdingAfter: 3 })
  const result = await runCommand(manifest, pr, { command: 'exit 0', cwd: clone })
  const calls = runtimeCalls(docker)
  const { name } = runNames(docker)
  const started = calls.findIndex((args) => args[1] === '--detach')

  assert.equal(result.exitCode, 0)
  assert.ok(started !== -1, JSON.stringify(calls))

  // The first three checks of the running container find no marker, so the fourth is the first that can.
  assert.ok(holdChecks(calls.slice(0, started), name).length >= 4, JSON.stringify(calls))
  assert.equal(holdChecks(calls.slice(started), name).length, 0)
  assert.deepEqual(docker.containers(), [])
})

test('services: a run stopped while its container still sets the firewall ends as stopped, and no service starts', async () => {
  const { docker, manifest, pr, clone } = servicesDocker('firewall-never', undefined, { holdingAfter: 1_000_000 })
  const handle = commandStart(manifest, pr, clone, 'gate', 'A1-gate-no-firewall', 'echo never')
  const closed = once(handle, 'close')
  const checked = () => docker.containers().includes(handle.container) && holdChecks(runtimeCalls(docker), handle.container).length >= 3

  await waitFor(checked, 'three checks of the hold')
  handle.kill('SIGTERM')

  assert.deepEqual(await closed, [null, 'SIGTERM'])
  assert.deepEqual(
    runtimeCalls(docker).filter((args) => args[1] === '--detach' || releases(args)),
    [],
  )

  assert.deepEqual(docker.containers(), [])
})

test('services: two services start in the order of the manifest, the second once the first reads healthy', async () => {
  const services = { postgres: postgresService(), cache: { ...postgresService(), startSeconds: 20 } }
  const { docker, manifest, pr, clone } = servicesDocker('two-services', services, { services: { postgres: { healthyAfter: 2 } } })
  const result = await runCommand(manifest, pr, { command: 'exit 0', cwd: clone })
  const calls = runtimeCalls(docker)
  const { name, service: first } = runNames(docker)
  const second = serviceContainer(name, 'cache')
  const secondRun = calls.findIndex((args) => args[1] === '--detach' && values(args, '--name')[0] === second)
  const before = calls.slice(0, secondRun)

  assert.equal(result.exitCode, 0)
  assert.ok(values(runs(docker)[0].args, '-e').includes('ROLLOUT_HOLD=110'))

  assert.deepEqual(
    calls.filter((args) => args[1] === '--detach'),
    servicesFor(manifest, 'gate').map((service) => serviceArgs(manifest, name, service)),
  )

  assert.equal(before.filter((args) => args[0] === 'inspect' && args.at(-1) === first).length, 3)
  assert.equal(before.filter((args) => args.at(-1) === second).length, 0)
  assert.deepEqual(calls.at(-1), ['rm', '--force', '--volumes', first, second])
  assert.deepEqual(docker.containers(), [])
})

test('services: a service that never gets healthy fails the command as not started, with its log, and both containers go', async () => {
  const { docker, manifest, pr, clone } = postgresDocker('never-healthy', { startSeconds: 1 }, { health: 'starting', log: STARTING_LOG })
  const { seconds, tail, ...result } = await runCommand(manifest, pr, { command: 'echo never', cwd: clone })
  const { name, service } = runNames(docker)

  assert.deepEqual(result, { exitCode: null, signal: null, timedOut: false, stopped: false })
  assert.equal(tail, `service postgres was not healthy after 1 s: ${STARTING_LOG.trim()}`)
  assert.ok(seconds >= 1)
  assert.ok(removals(docker).some((call) => call.args.join(' ') === `rm --force ${name}`))
  assert.deepEqual(removals(docker).at(-1).args, ['rm', '--force', '--volumes', service])
  assert.deepEqual(docker.containers(), [])
})

test('services: an agent whose service never gets healthy did not start, and its seconds come from the clock', async () => {
  const { dir, docker, manifest } = postgresDocker('never-healthy-agent', { startSeconds: 1 }, { health: 'starting', log: STARTING_LOG })
  const ran = join(dir, 'claude-ran')
  const start = Date.now()
  let readings = 0

  fakeClaude(docker, `touch '${ran}'`)

  // The start, then 90 seconds later on every reading after it.
  const clock = () => (readings++ === 0 ? start : start + 90_000)
  const result = await runAgent(
    manifest,
    manifest.all[0],
    {
      role: 'implement',
      prompt: 'unused',
      effort: 'high',
      sessionId: '00000000-0000-4000-8000-000000000000',
      resume: false,
      cwd: join(manifest.wtRoot, 'A1'),
      logName: 'A1-11-implement',
    },
    { clock },
  )

  assert.equal(result.ok, false)
  assert.equal(result.error, `service postgres was not healthy after 1 s: ${STARTING_LOG.trim()}`)
  assert.equal(result.notStarted, true)
  assert.ok(result.seconds >= 90, String(result.seconds))
  assert.equal(existsSync(ran), false)
  assert.deepEqual(docker.containers(), [])
})

test('services: the handle of a run whose service never gets healthy has a pid at first, then ends as a failed start', async () => {
  const { manifest, pr, clone } = postgresDocker('never-healthy-handle', { startSeconds: 1 }, { health: 'starting', log: STARTING_LOG })
  const handle = commandStart(manifest, pr, clone, 'gate', 'A1-gate-unhealthy', 'echo never')
  const pid = handle.pid
  const seen = await startEvents(handle)

  assert.ok(Number.isInteger(pid))
  assert.equal(handle.pid, undefined)
  assert.deepEqual(seen, [
    ['error', `service postgres was not healthy after 1 s: ${STARTING_LOG.trim()}`],
    ['exit', null, null],
    ['close', null, null],
  ])
})

test('services: a docker run that fails, and an unhealthy service, each fail the command with their reason', async () => {
  const missing =
    "Unable to find image 'postgres:17-alpine' locally\ndocker: Error response from daemon: No such image: postgres:17-alpine.\n"

  const refused = postgresDocker('service-refused', {}, { run: { code: 125, stderr: missing } })
  const unhealthy = postgresDocker('service-unhealthy', {}, { health: 'unhealthy', log: 'FATAL:  password authentication failed\n' })

  const failed = await runCommand(refused.manifest, refused.pr, { command: 'echo never', cwd: refused.clone })
  const sick = await runCommand(unhealthy.manifest, unhealthy.pr, { command: 'echo never', cwd: unhealthy.clone })

  assert.deepEqual([failed.exitCode, failed.tail], [null, `service postgres did not start: ${missing.trim()}`])
  assert.deepEqual([sick.exitCode, sick.tail], [null, 'service postgres was unhealthy: FATAL:  password authentication failed'])

  for (const { docker } of [refused, unhealthy]) {
    assert.deepEqual(removals(docker).at(-1).args, ['rm', '--force', '--volumes', runNames(docker).service])
    assert.deepEqual(docker.containers(), [])
  }
})

test('services: a service that ends fails at once, long before its startSeconds, with its code and its log', async () => {
  const log = 'FATAL:  data directory has wrong ownership\n'
  const { manifest, pr, clone } = postgresDocker('service-ended', { startSeconds: 60 }, { exitCode: 1, log })
  const started = Date.now()
  const result = await runCommand(manifest, pr, { command: 'echo never', cwd: clone })

  assert.equal(result.exitCode, null)
  assert.equal(result.tail, `service postgres ended with code 1 before it was healthy: ${log.trim()}`)
  assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`)
})

test('services: a held run whose container ends with 125 before the marker did not start, and no service starts', async () => {
  const stderr = 'docker: Error response from daemon: Conflict. The container name is already in use.\n'
  const { docker, manifest, pr, clone } = servicesDocker('held-ends', undefined, { held: { code: 125, stderr } })
  const handle = commandStart(manifest, pr, clone, 'gate', 'A1-gate-conflict', 'echo never')
  const seen = await startEvents(handle)

  assert.equal(handle.pid, undefined)
  assert.deepEqual(seen, [
    ['error', `the run's container ended with code 125 before its services were healthy: ${stderr.trim()}`],
    ['exit', null, null],
    ['close', null, null],
  ])

  assert.deepEqual(
    runtimeCalls(docker).filter((args) => args[0] !== 'exec'),
    [runs(docker)[0].args],
  )

  assert.equal(runtimeCalls(docker).some(releases), false)
})

test('services: a command its timeout ends after the release resolves timed out, with its service removed first', async () => {
  const { docker, manifest, pr, clone } = servicesDocker('timeout')
  const result = await runCommand(manifest, pr, { command: 'sleep 30', cwd: clone, timeoutMs: 5000 })
  const calls = runtimeCalls(docker)
  const { name, service } = runNames(docker)
  const released = calls.findIndex(releases)
  const stopped = calls.findIndex((args) => args[0] === 'stop')

  assert.equal(result.timedOut, true)
  assert.deepEqual([result.exitCode, result.signal], [null, 'SIGTERM'])
  assert.ok(released !== -1 && released < stopped, JSON.stringify(calls))
  assert.deepEqual(calls[stopped], ['stop', '-t', '10', name])
  assert.deepEqual(calls.at(-1), ['rm', '--force', '--volumes', service])
  assert.deepEqual(docker.containers(), [])
})

test('services: under a services manifest an install and a git run start no service, read no label and hold nothing', async () => {
  const { docker, manifest, pr, clone } = servicesDocker('plain-roles')

  for (const role of ['install', 'git']) {
    const seen = await startEvents(commandStart(manifest, pr, clone, role, `A1-${role}-plain`))

    assert.deepEqual(seen.at(-1), ['close', 0, null], role)
  }

  const calls = dockerCalls(docker)

  assert.deepEqual(
    calls.map((args) => args[0]),
    ['run', 'run'],
  )

  for (const args of calls) {
    assert.equal(args.includes('--detach'), false)
    assert.equal(
      args.some((arg) => arg.startsWith('ROLLOUT_HOLD=')),
      false,
    )
  }
})

test('services: an image without the entrypoint label refuses a run with services before docker run and leaves no home', async () => {
  const { docker, manifest, pr, clone, image } = servicesDocker('unlabelled', undefined, { labels: {} })

  for (const role of ['implement', 'gate']) {
    const seen = await startEvents(commandStart(manifest, pr, clone, role, `A1-${role}-unlabelled`))

    assert.deepEqual(
      seen,
      [
        ['error', rebuildReason(image, manifest.dir)],
        ['exit', null, null],
        ['close', null, null],
      ],
      role,
    )
  }

  assert.deepEqual(runs(docker), [])
  assert.equal(existsSync(homePath(manifest, pr)), false)
  assert.equal(existsSync(join(manifest.wtRoot, 'homes')), false)

  const plain = await startEvents(commandStart(manifest, pr, clone, 'install', 'A1-install-unlabelled'))

  assert.deepEqual(plain.at(-1), ['close', 0, null])
  assert.equal(runs(docker).length, 1)
  assert.equal(
    values(runs(docker)[0].args, '-e').some((arg) => arg.startsWith('ROLLOUT_HOLD=')),
    false,
  )
})

test('services: the label is read once for two runs on one image, and never for a run without services', async () => {
  const { docker, manifest, pr, clone } = servicesDocker('label-once')

  for (let i = 0; i < 2; i += 1) {
    assert.equal((await runCommand(manifest, pr, { command: 'exit 0', cwd: clone })).exitCode, 0)
  }

  assert.equal(labelReads(docker), 1)

  const bare = dockerRollout({ image: 'rollout-agent:no-services' })

  bare.docker.setState({ images: ['rollout-agent:no-services'] })

  assert.equal((await runCommand(bare.manifest, bare.pr, { command: 'exit 0', cwd: bare.clone })).exitCode, 0)
  assert.equal(labelReads(bare.docker), 0)
  assert.deepEqual(
    dockerCalls(bare.docker).map((args) => args[0]),
    ['run'],
  )
})

test('services: a label read that fails is a failed start with the error of docker, and the next run reads the label again', async () => {
  const { docker, manifest, pr, clone, image } = servicesDocker('label-unread', undefined, { server: null })
  const failed = await runCommand(manifest, pr, { command: 'exit 0', cwd: clone })

  assert.deepEqual([failed.exitCode, failed.signal, failed.tail], [null, null, 'Cannot connect to the Docker daemon'])
  assert.deepEqual(runs(docker), [])

  docker.setState({ images: [image], labels: { [image]: LABELLED } })

  assert.equal((await runCommand(manifest, pr, { command: 'exit 0', cwd: clone })).exitCode, 0)
  assert.equal(labelReads(docker), 2)
})

test('the Dockerfile creates the directory of the marker as root and labels the image with the version of its entrypoint', () => {
  const lines = readFileSync(new URL('../sandbox/Dockerfile', import.meta.url), 'utf8').split('\n')
  const created = lines.indexOf('RUN mkdir -p /run/rollout && chmod 755 /run/rollout')

  assert.equal(dirname(READY_MARKER), '/run/rollout')
  assert.equal(dirname(HOLD_MARKER), '/run/rollout')
  assert.ok(created !== -1 && created < lines.findIndex((line) => line.startsWith('COPY entrypoint.sh')))
  assert.ok(lines.includes(`LABEL ${ENTRYPOINT_LABEL}=${ENTRYPOINT_VERSION}`))
  assert.equal(
    lines.some((line) => line.startsWith('USER ')),
    false,
  )
})

// Drops the options of setpriv and runs the rest, as the host user would.
const SETPRIV_STUB = '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\n  case "$1" in\n    --*) shift ;;\n    *) break ;;\n  esac\ndone\nexec "$@"\n'

// The entrypoint sets the firewall again every 300 s, in a loop that would outlive a test.
const SLEEP_STUB = '#!/bin/sh\nif [ "$1" = 300 ]; then\n  exit 1\nfi\nexec /bin/sleep "$@"\n'

// sandbox/entrypoint.sh in a temp dir, its markers there too, with stubs of
// sed, git and setpriv first on PATH, so nothing touches /etc or the system
// git config. Its command writes its environment to `ran`. With `firewall`,
// the firewall is on: a stub of init-firewall.sh writes to `firewallSaw`
// whether the marker of the hold existed, then exits with that code.
function entrypointCopy(hold, { firewall } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rollout-entrypoint-'))
  const marker = join(dir, 'services-ready')
  const holding = join(dir, 'holding')
  const ran = join(dir, 'ran.env')
  const firewallSaw = join(dir, 'firewall-saw')
  const firewallStub = join(dir, 'bin', 'init-firewall.sh')
  const text = readFileSync(new URL('../sandbox/entrypoint.sh', import.meta.url), 'utf8')

  assert.equal(text.split(READY_MARKER).length, 2, 'the marker path occurs once')
  assert.equal(text.split(HOLD_MARKER).length, 2, "the path of the hold's marker occurs once")

  const copied = text
    .replace(`ready=${READY_MARKER}`, `ready=${marker}`)
    .replace(`holding=${HOLD_MARKER}`, `holding=${holding}`)
    .replaceAll('/usr/local/bin/init-firewall.sh', firewallStub)

  const saw = `if [ -e '${holding}' ]; then echo marked; else echo unmarked; fi >> '${firewallSaw}'`

  mkdirSync(join(dir, 'bin'))
  writeFileSync(join(dir, 'entrypoint.sh'), copied)
  writeFileSync(firewallStub, `#!/bin/sh\n${saw}\nexit ${firewall ?? 0}\n`, { mode: 0o755 })
  writeFileSync(join(dir, 'bin', 'sleep'), SLEEP_STUB, { mode: 0o755 })
  writeFileSync(join(dir, 'bin', 'sed'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  writeFileSync(join(dir, 'bin', 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  writeFileSync(join(dir, 'bin', 'setpriv'), SETPRIV_STUB, { mode: 0o755 })

  const env = {
    PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
    ROLLOUT_FIREWALL: firewall === undefined ? '0' : '1',
    HOST_UID: '1000',
    HOST_GID: '1000',
  }

  const args = [join(dir, 'entrypoint.sh'), 'sh', '-c', `env > '${ran}'`]

  return { marker, holding, ran, firewallSaw, args, env: hold === undefined ? env : { ...env, ROLLOUT_HOLD: hold } }
}

function entrypoint(copy) {
  const started = Date.now()
  const result = spawnSync('sh', copy.args, { env: copy.env, encoding: 'utf8', timeout: 20_000 })

  return { ...result, ms: Date.now() - started }
}

test('entrypoint: without ROLLOUT_HOLD the command runs at once', () => {
  const copy = entrypointCopy()
  const result = entrypoint(copy)

  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.ms < 1000, `${result.ms} ms`)
  assert.match(readFileSync(copy.ran, 'utf8'), /^HOME=\/home\/agent$/m)
  assert.equal(existsSync(copy.holding), false)
})

test('entrypoint: with ROLLOUT_HOLD the command waits for the marker, and never sees ROLLOUT_HOLD', async () => {
  const copy = entrypointCopy('5')
  const child = spawn('sh', copy.args, { env: copy.env, stdio: 'ignore' })
  const exited = once(child, 'exit')

  await new Promise((resolve) => setTimeout(resolve, 1200))
  assert.equal(existsSync(copy.ran), false)
  assert.equal(existsSync(copy.holding), true)

  writeFileSync(copy.marker, '')

  const [code] = await exited
  const env = readEnvFile(copy.ran)

  assert.equal(code, 0)
  assert.equal(env.HOME, '/home/agent')
  assert.equal('ROLLOUT_HOLD' in env, false)
})

test('entrypoint: the marker of the hold appears only once the firewall is set, and the command still waits', async () => {
  const copy = entrypointCopy('5', { firewall: 0 })
  const child = spawn('sh', copy.args, { env: copy.env, stdio: 'ignore' })
  const exited = once(child, 'exit')

  await waitFor(() => existsSync(copy.holding), 'the marker of the hold')
  assert.equal(readFileSync(copy.firewallSaw, 'utf8'), 'unmarked\n')
  assert.equal(existsSync(copy.ran), false)

  writeFileSync(copy.marker, '')

  assert.equal((await exited)[0], 0)
  assert.equal(existsSync(copy.ran), true)
})

test('entrypoint: a firewall that fails ends it with no marker of the hold and no command', () => {
  const copy = entrypointCopy('5', { firewall: 3 })
  const result = entrypoint(copy)

  assert.equal(result.status, 3)
  assert.equal(readFileSync(copy.firewallSaw, 'utf8'), 'unmarked\n')
  assert.equal(existsSync(copy.holding), false)
  assert.equal(existsSync(copy.ran), false)
})

test('entrypoint: without the marker the hold ends with 70 after its seconds, one line on stderr and no command', () => {
  const copy = entrypointCopy('1')
  const result = entrypoint(copy)

  assert.equal(result.status, 70)
  assert.ok(result.ms >= 1000, `${result.ms} ms`)
  assert.equal(result.stderr, 'entrypoint: the services were not ready after 1 s\n')
  assert.equal(existsSync(copy.ran), false)
})

test('entrypoint: a ROLLOUT_HOLD that is not a number fails like HOST_UID does', () => {
  const copy = entrypointCopy('abc')
  const result = entrypoint(copy)

  assert.equal(result.status, 1)
  assert.equal(result.stderr, 'entrypoint: ROLLOUT_HOLD must be a number\n')
  assert.equal(existsSync(copy.ran), false)
})

// Last: stopAllAgents also stops every runAgent this process would start.
test('stopAllAgents ends a sleeping agent under Docker through docker stop, well within 15 s', async () => {
  const { docker, manifest } = dockerRollout()
  const name = 'rollout-demo-A1-09-implement'

  fakeClaude(docker, 'exec sleep 30')

  const started = Date.now()
  const running = agentRun(manifest, 'implement', 'A1-09-implement')

  await waitFor(() => existsSync(join(docker.bin, 'containers', `${name}.pid`)), 'the container to start', 10_000)
  stopAllAgents()

  const result = await running

  assert.equal(result.stopped, true)
  assert.ok(Date.now() - started < 15_000, `${Date.now() - started} ms`)
  assert.ok(docker.calls().some((call) => call.args.join(' ') === `stop -t 10 ${name}`))
})
