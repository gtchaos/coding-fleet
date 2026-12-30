import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import ts from 'typescript'

test('shared code is portable and Runtime reads grants without the remote transport', () => {
  const violations: string[] = []
  for (const file of globSync('src/{runtime,orchestration,store,shared}/**/*.ts')) {
    // Include type imports, re-exports and literal dynamic imports.
    const { importedFiles } = ts.preProcessFile(readFileSync(file, 'utf8'), true, true)
    for (const { fileName } of importedFiles) {
      const target = fileName.startsWith('.') ? path.join(path.dirname(file), fileName) : fileName
      if (
        file.startsWith('src/shared/') ? !target.startsWith('src/shared/') : /^src\/(remote|server|web)\//.test(target)
      ) {
        violations.push(file + ' -> ' + target)
      }
    }
  }
  assert.deepEqual(violations, [])
})
