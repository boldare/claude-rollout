// The package managers a rollout's commands start with. Preflight probes
// them, and the Docker runtime gives pnpm's containers a store in the home.

// The part of a manifest the managers come from. Either field may be missing or malformed.
export interface ManagerCommands {
  repo: { install?: unknown; verify?: { common?: unknown } | null }
}

const MANAGERS = new Map([
  ['npm', 'npm'],
  ['npx', 'npm'],
  ['pnpm', 'pnpm'],
  ['pnpx', 'pnpm'],
  ['yarn', 'yarn'],
  ['bun', 'bun'],
  ['bunx', 'bun'],
])

function firstWord(command: string): string | undefined {
  return command
    .trim()
    .split(/\s+/)
    .find((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(word))
}

// node, then the package managers that repo.install and repo.verify.common start with.
export function probeTools(manifest: ManagerCommands): string[] {
  const common = manifest.repo.verify?.common
  const commands = [manifest.repo.install, ...(Array.isArray(common) ? common : [])].filter((command) => typeof command === 'string')
  const tools = ['node']

  for (const command of commands) {
    const manager = MANAGERS.get(firstWord(command) ?? '')

    if (manager && !tools.includes(manager)) {
      tools.push(manager)
    }
  }

  return tools
}

export function usesPnpm(manifest: ManagerCommands): boolean {
  return probeTools(manifest).includes('pnpm')
}
