// A version 4 entry that throws on a read of a member no version 4 entry has, such as a version 3 name. A test
// wraps an entry a reader gets with it, so a reader left on a version 3 name fails instead of reading undefined.
// It does not check the stage: `fix` reads on a merge entry too. structuredClone refuses a proxy, so wrap only
// what a reader gets without cloning it.

export const ENTRY_MEMBERS = [
  'stage',
  'status',
  'pr',
  'attempts',
  'refunds',
  'backoff',
  'tickErrors',
  'hold',
  'costUsd',
  'lastError',
  'modelRaised',
  'notified',
  'notes',
  'delegate',
  'verdicts',
  'commandsCleanup',
  'brief',
  'author',
  'labels',
  'feedback',
  'review',
  'reviewMemory',
  'trace',
  'session',
  'report',
  'reportUnchecked',
  'findings',
  'patch',
  'approval',
  'gate',
  'claim',
  'fix',
  'verification',
  'merged',
]

// What any object answers, and what JSON.stringify and await ask of a value.
const PASSING = new Set(['toJSON', 'then'])

function known(key) {
  return ENTRY_MEMBERS.includes(key) || PASSING.has(key) || key in Object.prototype
}

export function strictEntry(entry) {
  return new Proxy(entry, {
    get(target, key, receiver) {
      if (typeof key === 'string' && !known(key)) {
        throw new Error(`a reader read ${key}, which no version 4 entry has`)
      }

      return Reflect.get(target, key, receiver)
    },
  })
}

// Every entry of a ledger wrapped, for a reader that gets the ledger without cloning it.
export function strictPrs(prs) {
  return Object.fromEntries(Object.entries(prs).map(([id, entry]) => [id, strictEntry(entry)]))
}
