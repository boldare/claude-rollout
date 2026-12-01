import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { MIGRATIONS } from '../lib/migrations.ts'
import { migrationCases, toVersionThree } from './migration-ledgers.mjs'

// node test/record-migrations.mjs [--out <dir>]
// Writes what the migrations make of each synthetic ledger, with the bytes save() in lib/ledger.mjs writes.
// test/migrations.test.mjs compares the code with these files, so record them only from code that is known right.

const GOLDEN = fileURLToPath(new URL('golden/', import.meta.url))
const { values } = parseArgs({ options: { out: { type: 'string', default: GOLDEN } } })

mkdirSync(values.out, { recursive: true })

for (const testCase of migrationCases()) {
  const file = join(values.out, `${testCase.name}.json`)

  writeFileSync(file, `${JSON.stringify(toVersionThree(MIGRATIONS, testCase), null, 2)}\n`)
  console.log(file)
}
