import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadManifest } from '../lib/manifest.mjs'
import {
  containerState,
  ENTRYPOINT_LABEL,
  ENTRYPOINT_VERSION,
  entrypointHolds,
  HOLD_MARKER,
  holdingArgs,
  holdSeconds,
  labelArgs,
  logArgs,
  markerArgs,
  READY_MARKER,
  rebuildReason,
  removeArgs,
  serviceArgs,
  serviceContainer,
  serviceEnv,
  serviceReason,
  servicesFor,
  stateArgs,
  sweepArgs,
  withOutput,
} from '../lib/services.ts'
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

function labels(value) {
  return `${JSON.stringify({ 'org.opencontainers.image.version': '24', 'rollout.entrypoint': value })}\n`
}

test('labelArgs and entrypointHolds: the labels of an image, and a rollout.entrypoint of 2 or later holds', () => {
  assert.equal(ENTRYPOINT_LABEL, 'rollout.entrypoint')
  assert.equal(ENTRYPOINT_VERSION, 2)
  assert.deepEqual(labelArgs('rollout-agent:2.1.309'), ['image', 'inspect', '--format', '{{json .Config.Labels}}', 'rollout-agent:2.1.309'])

  for (const value of ['2', '3', '10']) {
    assert.equal(entrypointHolds(labels(value)), true, value)
  }

  for (const value of ['1', '0', '2.5', '', 'x', ' 2', 2, 3, null]) {
    assert.equal(entrypointHolds(labels(value)), false, String(value))
  }

  for (const output of ['null\n', '{}\n', '[]', '"2"', '2', '', 'Error: No such image: rollout-agent:2.1.309', '{"rollout.entrypoint":']) {
    assert.equal(entrypointHolds(output), false, output)
  }
})

test('rebuildReason: the image, why it cannot hold a command, and the command that rebuilds it', () => {
  assert.equal(
    rebuildReason('rollout-agent:2.1.309', '~/.rollouts/demo'),
    'image rollout-agent:2.1.309 has no rollout.entrypoint label of 2 or later, so it cannot hold a command until its services are healthy: rebuild it with rollout.mjs sandbox build --dir ~/.rollouts/demo',
  )
})

test('stateArgs and containerState: ended, then unhealthy, then healthy, then running, else unknown', () => {
  const cases = [
    [
      { Status: 'exited', Running: false, ExitCode: 3, Health: { Status: 'unhealthy' } },
      { status: 'ended', exitCode: 3 },
    ],
    [
      { Status: 'exited', Running: false, ExitCode: 0, Health: { Status: 'healthy' } },
      { status: 'ended', exitCode: 0 },
    ],
    [
      { Status: 'dead', Running: false, ExitCode: 137 },
      { status: 'ended', exitCode: 137 },
    ],
    [
      { Status: 'exited', Running: false },
      { status: 'ended', exitCode: null },
    ],
    [{ Status: 'running', Running: true, ExitCode: 0, Health: { Status: 'unhealthy' } }, { status: 'unhealthy' }],
    [{ Status: 'running', Running: true, ExitCode: 0, Health: { Status: 'healthy' } }, { status: 'healthy' }],
    [{ Status: 'running', Running: true, ExitCode: 0, Health: { Status: 'starting' } }, { status: 'running' }],
    [{ Status: 'running', Running: true, ExitCode: 0 }, { status: 'running' }],
    [{ Status: 'created', Running: false, ExitCode: 0 }, { status: 'unknown' }],
  ]

  assert.deepEqual(stateArgs(RUN), ['inspect', '--format', '{{json .State}}', RUN])

  for (const [state, read] of cases) {
    assert.deepEqual(containerState(`${JSON.stringify(state)}\n`), read, JSON.stringify(state))
  }

  for (const output of ['', 'Error: No such object: x', 'null', '[]', '"running"', '{"Running":']) {
    assert.deepEqual(containerState(output), { status: 'unknown' }, output)
  }
})

test('logArgs and markerArgs: the last 50 lines of a container, and the marker that releases the command', () => {
  assert.equal(READY_MARKER, '/run/rollout/services-ready')
  assert.deepEqual(logArgs(`${RUN}-svc-postgres`), ['logs', '--tail', '50', `${RUN}-svc-postgres`])
  assert.deepEqual(markerArgs(RUN), ['exec', RUN, 'touch', '/run/rollout/services-ready'])
})

test('holdingArgs: a check that creates nothing, of the marker the entrypoint makes once the firewall is set', () => {
  assert.equal(HOLD_MARKER, '/run/rollout/holding')
  assert.notEqual(HOLD_MARKER, READY_MARKER)
  assert.deepEqual(holdingArgs(RUN), ['exec', RUN, 'test', '-e', '/run/rollout/holding'])
})

test('serviceReason and withOutput: what failed, then the last 1000 characters of the output when it has any', () => {
  const what = 'was not healthy after 60 s'

  assert.equal(
    serviceReason('postgres', 'did not start', '  docker: Error response from daemon\n'),
    'service postgres did not start: docker: Error response from daemon',
  )

  assert.equal(serviceReason('postgres', what), 'service postgres was not healthy after 60 s')
  assert.equal(serviceReason('postgres', what, ' \n\t'), 'service postgres was not healthy after 60 s')
  assert.equal(
    serviceReason('postgres', 'was unhealthy', `${'x'.repeat(500)}${'y'.repeat(1000)}\n`),
    `service postgres was unhealthy: ${'y'.repeat(1000)}`,
  )

  assert.equal(withOutput('the run did not start', 'one\ntwo\n'), 'the run did not start: one\ntwo')
  assert.equal(withOutput('the run did not start', ''), 'the run did not start')
})
