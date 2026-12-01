import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { readerOutputs } from './reader-outputs.mjs'
import { versionThreeRollout } from './version-three-ledgers.mjs'

// node test/record-readers.mjs [--out <dir>]
// Writes what every reader shows for the synthetic version 3 ledger of test/version-three-ledgers.mjs.
// test/readers.test.mjs compares the code with these files, so record them only from code that is known right.

const GOLDEN = fileURLToPath(new URL('golden/readers/', import.meta.url))
const { values } = parseArgs({ options: { out: { type: 'string', default: GOLDEN } } })
const { dir } = versionThreeRollout()

try {
  const outputs = await readerOutputs(dir)

  mkdirSync(values.out, { recursive: true })

  for (const [name, text] of outputs) {
    const file = join(values.out, name)

    writeFileSync(file, text)
    console.log(file)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
