// The containers a run gets next to its own under the Docker runtime, such as a database its tests need.
// A service shares the run's network namespace, so it answers on localhost.

export const SERVICE_ROLES = ['implement', 'fix', 'verify', 'gate'] as const

// The agents' image carries this label when its entrypoint holds the command between two markers. Only root can
// create either: the entrypoint before it drops to the host user, or docker exec. The agent never can.
export const ENTRYPOINT_LABEL = 'rollout.entrypoint'
export const ENTRYPOINT_VERSION = 2
// The entrypoint creates it once the firewall is set, right before it holds the command. A service shares the
// run's network, so one that started earlier would run with no firewall and keep the connections it opened.
export const HOLD_MARKER = '/run/rollout/holding'
// The driver creates it once every service is healthy, and the entrypoint then runs the command.
export const READY_MARKER = '/run/rollout/services-ready'

// What an image's entrypoint needs to give up root and own its data directory. Without NET_ADMIN and NET_RAW,
// nothing in the container can change the firewall of the namespace it shares with the run.
const SERVICE_CAPABILITIES = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'] as const

const HOLD_MARGIN_SECONDS = 30
const REASON_CHARS = 1_000

export interface ServiceHealth {
  command: string
  intervalSeconds: number
  timeoutSeconds: number
  retries: number
}

// One entry of a loaded manifest's sandbox.services, every default filled in.
export interface ServiceEntry {
  image: string
  env: Record<string, string>
  health: ServiceHealth
  startSeconds: number
  memory: string
  cpus: number
  pidsLimit: number
}

export interface Service extends ServiceEntry {
  name: string
}

// The part of a loaded manifest these read. A hand-built manifest may lack services.
export interface ServicesManifest {
  dir: string
  sandbox?: { runtime?: string; services?: Record<string, ServiceEntry> } | null
}

// A run that gets services gets all of them.
export function servicesFor(manifest: ServicesManifest, role: string): Service[] {
  const sandbox = manifest.sandbox

  if (sandbox?.runtime !== 'docker' || !(SERVICE_ROLES as readonly string[]).includes(role)) {
    return []
  }

  return Object.entries(sandbox.services ?? {}).map(([name, service]) => ({ name, ...service }))
}

export function serviceContainer(runContainer: string, name: string): string {
  return `${runContainer}-svc-${name}`
}

// No --rm: a service that ends early keeps its log until the driver reads it.
// A variable goes in by name only, so its value is never on the client's command line.
export function serviceArgs(manifest: ServicesManifest, runContainer: string, service: Service): string[] {
  const { health } = service
  const options = [
    ['run', '--detach', '--pull', 'never'],
    ['--name', serviceContainer(runContainer, service.name)],
    ['--network', `container:${runContainer}`],
    ['--label', `rollout.dir=${manifest.dir}`],
    ['--label', `rollout.run=${runContainer}`],
    ['--label', `rollout.service=${service.name}`],
    ['--cap-drop', 'ALL'],
    ...SERVICE_CAPABILITIES.map((capability) => ['--cap-add', capability]),
    ['--security-opt', 'no-new-privileges'],
    ['--memory', service.memory, '--cpus', String(service.cpus), '--pids-limit', String(service.pidsLimit)],
    ['--health-cmd', health.command],
    ['--health-interval', `${health.intervalSeconds}s`, '--health-timeout', `${health.timeoutSeconds}s`],
    ['--health-retries', String(health.retries)],
    ...Object.keys(service.env).map((name) => ['-e', name]),
    [service.image],
  ]

  return options.flat()
}

export function serviceEnv(service: Service): Record<string, string> {
  return Object.fromEntries(Object.entries(service.env).map(([name, value]) => [name, String(value)]))
}

export function holdSeconds(services: readonly Service[]): number {
  return services.reduce((total, service) => total + service.startSeconds, HOLD_MARGIN_SECONDS)
}

export function sweepArgs(manifest: ServicesManifest): string[] {
  return ['ps', '--all', '--quiet', '--filter', `label=rollout.dir=${manifest.dir}`]
}

// Without --volumes, an image that declares a volume leaves one behind on every run.
export function removeArgs(names: readonly string[]): string[] {
  return ['rm', '--force', '--volumes', ...names]
}

export function labelArgs(image: string): string[] {
  return ['image', 'inspect', '--format', '{{json .Config.Labels}}', image]
}

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsedObject(output: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(output)

    return plainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

// Docker label values are strings, so the output reads like {"rollout.entrypoint":"2"}.
export function entrypointHolds(output: string): boolean {
  const version = parsedObject(output)?.[ENTRYPOINT_LABEL]

  return typeof version === 'string' && /^\d+$/.test(version) && Number(version) >= ENTRYPOINT_VERSION
}

export function rebuildReason(image: string, dir: string): string {
  return `image ${image} has no ${ENTRYPOINT_LABEL} label of ${ENTRYPOINT_VERSION} or later, so it cannot hold a command until its services are healthy: rebuild it with rollout.mjs sandbox build --dir ${dir}`
}

export function stateArgs(name: string): string[] {
  return ['inspect', '--format', '{{json .State}}', name]
}

// What a start reads from a container's state. Unknown also covers a container that is neither running nor
// ended, such as one that was only created.
export type ContainerState =
  | { status: 'ended'; exitCode: number | null }
  | { status: 'unhealthy' }
  | { status: 'healthy' }
  | { status: 'running' }
  | { status: 'unknown' }

// The first match wins, so a container that ended reads as ended whatever its last health check said.
export function containerState(output: string): ContainerState {
  const state = parsedObject(output)

  if (state === null) {
    return { status: 'unknown' }
  }

  if (state.Running === false && (state.Status === 'exited' || state.Status === 'dead')) {
    return { status: 'ended', exitCode: Number.isInteger(state.ExitCode) ? Number(state.ExitCode) : null }
  }

  const health = plainObject(state.Health) ? state.Health.Status : null

  if (health === 'unhealthy') {
    return { status: 'unhealthy' }
  }

  if (health === 'healthy') {
    return { status: 'healthy' }
  }

  return state.Running === true ? { status: 'running' } : { status: 'unknown' }
}

export function logArgs(name: string): string[] {
  return ['logs', '--tail', '50', name]
}

// Fails while the container does not exist, does not run or has not set its firewall yet.
export function holdingArgs(runContainer: string): string[] {
  return ['exec', runContainer, 'test', '-e', HOLD_MARKER]
}

export function markerArgs(runContainer: string): string[] {
  return ['exec', runContainer, 'touch', READY_MARKER]
}

// The last lines a service or a client printed usually say why it failed.
export function withOutput(reason: string, output: string): string {
  const text = output.trim().slice(-REASON_CHARS)

  return text ? `${reason}: ${text}` : reason
}

export function serviceReason(name: string, what: string, output = ''): string {
  return withOutput(`service ${name} ${what}`, output)
}
