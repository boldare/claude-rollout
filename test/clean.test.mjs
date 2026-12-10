import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadManifest } from '../lib/manifest.mjs'
import { removeArgs, sweepArgs } from '../lib/services.ts'
import { mirrorPath, worktreePath } from '../lib/worktree.mjs'
import { fakeDocker, makeRollout, servicesRollout } from './fixtures.mjs'

const BIN = fileURLToPath(new URL('../bin/rollout.mjs', import.meta.url))

function cleanEnv() {
  const env = { ...process.env }

  delete env.ROLLOUT_ROLE
  delete env.ROLLOUT_ROOT
  delete env.ROLLOUT_DIR

  return env
}

function clean(manifest) {
  return spawnSync(process.execPath, [BIN, 'clean', '--dir', manifest.dir], { encoding: 'utf8', env: cleanEnv(), timeout: 20_000 })
}

// A mirror in the worktree root of the rollout in dir. The mirror holds a file, like a real one holds objects.
function withMirror(context, dir) {
  const manifest = loadManifest(dir)

  context.after(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(manifest.wtRoot, { recursive: true, force: true })
  })

  mkdirSync(join(mirrorPath(manifest), 'objects'), { recursive: true })
  writeFileSync(join(mirrorPath(manifest), 'HEAD'), 'ref: refs/heads/main\n')

  return manifest
}

function rolloutWithMirror(context, { lock }) {
  return withMirror(context, makeRollout({ lock }))
}

// The same under the Docker runtime, with no driver and a fake docker that answers with `state`.
function dockerRolloutWithMirror(context, state = {}) {
  const dir = servicesRollout(undefined, {}, { lock: false })
  const docker = fakeDocker(dir, state)

  return { manifest: withMirror(context, dir), docker }
}

// Containers that runs of this rollout left behind, and one of another rollout directory.
function seedServices(docker, manifest) {
  docker.seed('c0ffee000001', { 'rollout.dir': manifest.dir, 'rollout.service': 'postgres' })
  docker.seed('c0ffee000002', { 'rollout.dir': manifest.dir, 'rollout.service': 'postgres' })
  docker.seed('c0ffee000003', { 'rollout.dir': `${manifest.dir}-other`, 'rollout.service': 'postgres' })
}

function dockerArgs(docker) {
  return docker.calls().map((call) => call.args)
}

test('clean: with no driver it removes the mirror and the empty worktree root, and prints both paths', (context) => {
  const manifest = rolloutWithMirror(context, { lock: false })
  const result = clean(manifest)

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, `removed ${mirrorPath(manifest)}\nremoved ${manifest.wtRoot}\n`)
  assert.equal(existsSync(manifest.wtRoot), false)
  assert.equal(existsSync(join(manifest.dir, 'manifest.yaml')), true)
  assert.equal(existsSync(join(manifest.dir, 'ledger.json')), true)
})

test('clean: a second run prints nothing to remove and exits 0', (context) => {
  const manifest = rolloutWithMirror(context, { lock: false })

  assert.equal(clean(manifest).status, 0)

  const again = clean(manifest)

  assert.equal(again.status, 0, again.stderr)
  assert.equal(again.stdout, 'nothing to remove\n')
})

test('clean: a PR clone and other files in the worktree root survive, and only the mirror goes', (context) => {
  const manifest = rolloutWithMirror(context, { lock: false })
  const clone = worktreePath(manifest, { id: 'A1' })
  const note = join(manifest.wtRoot, 'notes.txt')

  mkdirSync(clone)
  writeFileSync(join(clone, 'work.txt'), 'unpushed\n')
  writeFileSync(note, 'mine\n')

  const result = clean(manifest)

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, `removed ${mirrorPath(manifest)}\n`)
  assert.equal(readFileSync(join(clone, 'work.txt'), 'utf8'), 'unpushed\n')
  assert.equal(readFileSync(note, 'utf8'), 'mine\n')
})

test('clean: with a live driver lock it says so, exits 1 and removes nothing', (context) => {
  const manifest = rolloutWithMirror(context, { lock: true })
  const result = clean(manifest)

  assert.equal(result.status, 1)
  assert.match(result.stderr, /a driver is running/)
  assert.equal(result.stdout, '')
  assert.equal(existsSync(join(mirrorPath(manifest), 'HEAD')), true)
})

test('clean: under Docker it also removes the containers labelled with the rollout directory, and prints each id', (context) => {
  const { manifest, docker } = dockerRolloutWithMirror(context)

  seedServices(docker, manifest)

  const result = clean(manifest)

  assert.equal(result.status, 0, result.stderr)
  assert.equal(
    result.stdout,
    `removed ${mirrorPath(manifest)}\nremoved ${manifest.wtRoot}\nremoved container c0ffee000001\nremoved container c0ffee000002\n`,
  )

  assert.deepEqual(dockerArgs(docker), [sweepArgs(manifest), removeArgs(['c0ffee000001', 'c0ffee000002'])])
  assert.deepEqual(docker.containers(), ['c0ffee000003'])
})

test('clean: under Docker with no container left it makes one ps and no rm, and a second run prints nothing to remove', (context) => {
  const { manifest, docker } = dockerRolloutWithMirror(context)

  assert.equal(clean(manifest).status, 0)
  assert.deepEqual(dockerArgs(docker), [sweepArgs(manifest)])

  const again = clean(manifest)

  assert.equal(again.status, 0, again.stderr)
  assert.equal(again.stdout, 'nothing to remove\n')
})

test('clean: under Docker a sweep that fails exits 1 with the error of docker, after the mirror is removed', (context) => {
  const { manifest, docker } = dockerRolloutWithMirror(context, { server: null })

  seedServices(docker, manifest)

  const result = clean(manifest)

  assert.equal(result.status, 1)
  assert.equal(result.stdout, `removed ${mirrorPath(manifest)}\nremoved ${manifest.wtRoot}\n`)
  assert.equal(result.stderr, 'could not remove the service containers: Cannot connect to the Docker daemon\n')
  assert.equal(existsSync(manifest.wtRoot), false)
  assert.deepEqual(docker.containers(), ['c0ffee000001', 'c0ffee000002', 'c0ffee000003'])
})

test('clean: under Docker a failed sweep with no mirror to remove prints nothing on stdout', (context) => {
  const { manifest } = dockerRolloutWithMirror(context, { server: null })

  rmSync(manifest.wtRoot, { recursive: true, force: true })

  const result = clean(manifest)

  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.equal(result.stderr, 'could not remove the service containers: Cannot connect to the Docker daemon\n')
})

test('clean: under the host runtime it makes no docker call, even with containers of the rollout left', (context) => {
  const manifest = rolloutWithMirror(context, { lock: false })
  const docker = fakeDocker(manifest.dir)

  seedServices(docker, manifest)

  const result = clean(manifest)

  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, `removed ${mirrorPath(manifest)}\nremoved ${manifest.wtRoot}\n`)
  assert.deepEqual(docker.calls(), [])
  assert.equal(docker.containers().length, 3)
})
