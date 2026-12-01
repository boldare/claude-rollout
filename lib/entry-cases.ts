// Shapes the entry types must refuse. Nothing imports this module. tsc reads it, and each
// expected error below fails `npm run typecheck` once the types start to accept its line.
import type { Entry, Fix, ImplementStatus, IsoTime, MergeStatus, Placed, Verification } from './state.ts'

export function mergePlaced(status: MergeStatus, pr: number, verification: Verification): Placed<'merge'> {
  return { status, pr, verification }
}

export function mergePlacedWithoutVerification(status: MergeStatus, pr: number): Placed<'merge'> {
  // @ts-expect-error A PR goes on merge only with a verification.
  return { status, pr }
}

export function mergePlacedWithNullVerification(status: MergeStatus, pr: number): Placed<'merge'> {
  // @ts-expect-error A PR goes on merge only with a verification.
  return { status, pr, verification: null }
}

export function fixAfterStage(entry: Entry): Fix | null {
  if (entry.stage !== 'implement') {
    return null
  }

  return entry.fix
}

export function fixBeforeStage(entry: Entry): Fix | null {
  // @ts-expect-error Only an implement entry has a fix.
  return entry.fix
}

export function verificationAfterStage(entry: Entry): Verification | null {
  if (entry.stage !== 'merge' && entry.stage !== 'merged') {
    return null
  }

  return entry.verification
}

export function verificationBeforeStage(entry: Entry): Verification | null {
  // @ts-expect-error Only a merge or merged entry has a verification.
  return entry.verification
}

export function implementStatus(run: string, since: IsoTime): ImplementStatus {
  return { kind: 'running', code: 'implement', run, since }
}

export function verifyStatusOnImplement(sha: string, run: string, since: IsoTime): ImplementStatus {
  // @ts-expect-error A verify status has no place on implement.
  return { kind: 'running', code: 'verify', sha, run, since }
}
