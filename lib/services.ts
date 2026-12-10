// The containers a run gets next to its own under the Docker runtime, such as a database its tests need.
// A service shares the run's network namespace, so it answers on localhost.

export const SERVICE_ROLES = ['implement', 'fix', 'verify', 'gate'] as const

// What an image's entrypoint needs to give up root and own its data directory. Without NET_ADMIN and NET_RAW,
// nothing in the container can change the firewall of the namespace it shares with the run.
const SERVICE_CAPABILITIES = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'SETGID', 'SETUID'] as const

const HOLD_MARGIN_SECONDS = 30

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
