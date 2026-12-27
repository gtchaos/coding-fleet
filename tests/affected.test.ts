import test from 'node:test'
import assert from 'node:assert/strict'
import { affected } from '../scripts/affected.ts'

test('a change runs only the tests it can affect', () => {
  const tests = ['tests/a.test.ts', 'tests/b.test.ts'],
    pick = (...changed: string[]) => affected(changed, tests, () => true)
  assert.deepEqual(pick('README.md', 'CHANGELOG.md', 'docs/release.md', 'LICENSE'), [])
  assert.deepEqual(pick('tests/b.test.ts', 'README.md'), ['tests/b.test.ts'])
  // Code, shared test helpers, role instructions, tooling and anything unknown need every test.
  for (const file of [
    'src/store/store.ts',
    'bin/fleet.ts',
    'tests/helpers.ts',
    'skills/fleet/references/roles.md',
    'package-lock.json',
    '.github/workflows/test.yml',
    'scripts/affected.ts',
    'install.sh',
    'docs.md',
    'new-file',
  ])
    assert.deepEqual(pick('README.md', file), tests, file)
  // A removed file can break whatever used it, whatever kind it was.
  assert.deepEqual(
    affected(['README.md'], tests, () => false),
    tests,
  )
  assert.deepEqual(
    affected(['tests/old.test.ts'], tests, () => false),
    tests,
  )
  assert.deepEqual(pick(), [])
})
