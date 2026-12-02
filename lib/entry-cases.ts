// Shapes the entry types must refuse. Nothing imports this module. tsc reads it, and each
// expected error below fails `npm run typecheck` once the types start to accept its line.
import { fromVersionThree } from './migrations.ts'
import type { Entry, Fix, ImplementStatus, IsoTime, MergeStatus, NeedsYouOf, Placed, Question, RunningOf, Verification } from './state.ts'
import type { EntryView } from './transitions.ts'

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

export function versionThreeName(stored: Entry): unknown {
  // @ts-expect-error Version 4 keeps the claimed head in `claim`.
  return stored.claimedSha
}

export function implementStatus(run: string, since: IsoTime): ImplementStatus {
  return { kind: 'running', code: 'implement', run, since }
}

export function verifyStatusOnImplement(sha: string, run: string, since: IsoTime): ImplementStatus {
  // @ts-expect-error A verify status has no place on implement.
  return { kind: 'running', code: 'verify', sha, run, since }
}

export function closedWithoutFrom(since: IsoTime): NeedsYouOf<'closed'> {
  // @ts-expect-error A close keeps the status it replaced, or null.
  return { kind: 'needs-you', code: 'closed', since }
}

export function delegateWithoutAsked(run: string, since: IsoTime): RunningOf<'delegate'> {
  // @ts-expect-error A running delegate holds the question it works on, or null.
  return { kind: 'running', code: 'delegate', question: 'needs-decision', run, since }
}

export function delegateWithAsked(asked: Question, run: string, since: IsoTime): RunningOf<'delegate'> {
  return { kind: 'running', code: 'delegate', question: asked.kind, asked, run, since }
}

export function migratedEntry(stored: Parameters<typeof fromVersionThree>[0], id: string): Entry {
  return fromVersionThree(stored, { id })
}

export function entryAsView(entry: Entry): EntryView {
  return entry
}

export function questionOfView(entry: EntryView): string | null {
  if (entry.status?.kind !== 'needs-you' || entry.status.code !== 'decision') {
    return null
  }

  return entry.status.question.text
}

export function lastErrorOfView(entry: EntryView): void {
  // @ts-expect-error Only lib/transitions.ts writes an entry.
  entry.lastError = 'planted'
}

export function attemptOfView(entry: EntryView): void {
  // @ts-expect-error A member of a member is read-only too.
  entry.attempts.fix += 1
}

export function briefAnswerOfView(entry: EntryView): void {
  // @ts-expect-error An array of the view refuses a push.
  entry.brief.answers.push({ question: null, answer: 'planted' })
}

export function viewAsEntry(entry: EntryView): Entry {
  // @ts-expect-error A view never turns back into an entry that can be written.
  return entry
}
