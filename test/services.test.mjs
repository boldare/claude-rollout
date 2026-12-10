import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadManifest } from '../lib/manifest.mjs'
import { holdSeconds, removeArgs, serviceArgs, serviceContainer, serviceEnv, servicesFor, sweepArgs } from '../lib/services.ts'
import { postgresService, servicesRollout } from './fixtures.mjs'

// No test here starts Docker, an agent or a process.

const RUN = 'rollout-demo-A1-gate-0123abcd'
const SERVICE_ROLES = ['implement', 'fix', 'verify', 'gate']
const OTHER_ROLES = ['install', 'git', 'brief', 'delegate', 'preflight']
const FORBIDDEN = ['--rm', '-v', '--volume', '--mount', '--publish', '-p', '--privileged', '--add-host', 'NET_ADMIN', 'NET_RAW']

function postgres(manifest) {
  return servicesFor(manifest, 'gate')[0]
}

test('serviceArgs: the docker run arguments of the example service', () => {
  const manifest = loadManifest(servicesRollout())

  assert.deepEqual(serviceArgs(manifest, RUN, postgres(manifest)), [
    'run',
    '--detach',
    '--pull',
    'never',
    '--name',
    'rollout-demo-A1-gate-0123abcd-svc-postgres',
    '--network',
    'container:rollout-demo-A1-gate-0123abcd',
    '--label',
    `rollout.dir=${manifest.dir}`,
    '--label',
    'rollout.run=rollout-demo-A1-gate-0123abcd',
    '--label',
    'rollout.service=postgres',
    '--cap-drop',
    'ALL',
    '--cap-add',
    'CHOWN',
    '--cap-add',
    'DAC_OVERRIDE',
    '--cap-add',
    'FOWNER',
    '--cap-add',
    'SETGID',
    '--cap-add',
    'SETUID',
    '--security-opt',
    'no-new-privileges',
    '--memory',
    '1g',
    '--cpus',
    '1',
    '--pids-limit',
    '256',
    '--health-cmd',
    'pg_isready -h localhost -U app',
    '--health-interval',
    '1s',
    '--health-timeout',
    '2s',
    '--health-retries',
    '30',
    '-e',
    'POSTGRES_USER',
    '-e',
    'POSTGRES_PASSWORD',
    '-e',
    'POSTGRES_DB',
    'postgres:17-alpine',
  ])
})

test('serviceArgs: no mount, published port, extra privilege or token, and variables by name only', () => {
  const manifest = loadManifest(servicesRollout())
  const args = serviceArgs(manifest, RUN, postgres(manifest))

  for (const forbidden of [...FORBIDDEN, 'ANTHROPIC_API_KEY', 'GH_TOKEN']) {
    assert.ok(!args.includes(forbidden), `${forbidden} is in ${args.join(' ')}`)
  }

  const variables = args.filter((_, i) => args[i - 1] === '-e')

  assert.equal(variables.length, 3)

  for (const variable of variables) {
    assert.match(variable, /^[A-Za-z_][A-Za-z0-9_]*$/)
  }
})

test('serviceArgs: a variable value never reaches the command line', () => {
  const secret = 'synthetic-value-never-on-the-line'
  const services = { postgres: { ...postgresService(), env: { DATABASE_SECRET: secret } } }
  const manifest = loadManifest(servicesRollout(services))
  const args = serviceArgs(manifest, RUN, postgres(manifest))

  assert.ok(args.includes('DATABASE_SECRET'))
  assert.ok(!args.some((arg) => arg.includes(secret)), args.join(' '))
})

test('servicesFor: implement, fix, verify and gate get every service, and the other roles none', () => {
  const manifest = loadManifest(servicesRollout())
  const [service] = servicesFor(manifest, 'implement')

  assert.deepEqual(service, { name: 'postgres', ...manifest.sandbox.services.postgres })

  for (const role of SERVICE_ROLES) {
    assert.deepEqual(servicesFor(manifest, role), [service], role)
  }

  for (const role of OTHER_ROLES) {
    assert.deepEqual(servicesFor(manifest, role), [], role)
  }
})

test('servicesFor: none under the host runtime, and none when the manifest has no services', () => {
  const loaded = loadManifest(servicesRollout())
  const host = { dir: loaded.dir, sandbox: { runtime: 'host', services: { postgres: loaded.sandbox.services.postgres } } }
  const bare = { dir: loaded.dir, sandbox: { runtime: 'docker' } }

  for (const role of [...SERVICE_ROLES, ...OTHER_ROLES]) {
    assert.deepEqual(servicesFor(host, role), [], role)
    assert.deepEqual(servicesFor(bare, role), [], role)
    assert.deepEqual(servicesFor({ dir: loaded.dir }, role), [], role)
    assert.deepEqual(servicesFor({ dir: loaded.dir, sandbox: null }, role), [], role)
  }
})

test('servicesFor: two services come in file order', () => {
  const manifest = loadManifest(servicesRollout({ postgres: postgresService(), cache: postgresService() }))

  assert.deepEqual(
    servicesFor(manifest, 'verify').map((service) => service.name),
    ['postgres', 'cache'],
  )
})

test('serviceContainer: the run container with -svc- and the service name', () => {
  assert.equal(serviceContainer(RUN, 'postgres'), 'rollout-demo-A1-gate-0123abcd-svc-postgres')
})

test('serviceEnv: a new object of the service variables on each call', () => {
  const manifest = loadManifest(servicesRollout())
  const service = postgres(manifest)
  const first = serviceEnv(service)

  assert.deepEqual(first, { POSTGRES_USER: 'app', POSTGRES_PASSWORD: 'app', POSTGRES_DB: 'app' })
  assert.notEqual(first, service.env)
  assert.notEqual(first, serviceEnv(service))

  first.POSTGRES_USER = 'other'
  assert.deepEqual(serviceEnv(service), { POSTGRES_USER: 'app', POSTGRES_PASSWORD: 'app', POSTGRES_DB: 'app' })
})

test('holdSeconds: every startSeconds plus 30', () => {
  const example = loadManifest(servicesRollout())
  const two = loadManifest(servicesRollout({ postgres: postgresService(), cache: { ...postgresService(), startSeconds: 20 } }))

  assert.equal(holdSeconds(servicesFor(example, 'gate')), 90)
  assert.equal(holdSeconds(servicesFor(two, 'gate')), 110)
})

test('sweepArgs and removeArgs: every container of the rollout directory, then their removal with volumes', () => {
  const manifest = loadManifest(servicesRollout())

  assert.deepEqual(sweepArgs(manifest), ['ps', '--all', '--quiet', '--filter', `label=rollout.dir=${manifest.dir}`])
  assert.deepEqual(removeArgs(['first', 'second']), ['rm', '--force', '--volumes', 'first', 'second'])
})
