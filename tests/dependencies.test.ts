import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import ts from 'typescript'

function forbidden(file: string, target: string) {
  if (file.startsWith('src/shared/')) return !target.startsWith('src/shared/')
  if (file.startsWith('src/web/')) return !/^src\/(web|shared)\//.test(target)
  if (!file.startsWith('src/runtime/') && target.startsWith('src/runtime/'))
    return target !== 'src/runtime/rpc/client.ts' || file.startsWith('src/store/') || file.startsWith('src/governance/')
  if (file === 'src/server/server.ts' && (target === 'node:child_process' || target === 'src/governance/git.ts'))
    return true
  if (file.startsWith('src/server/')) return /^src\/(store\/(db\/|store\.ts)|agents\/)/.test(target)
  if (
    file.startsWith('src/runtime/terminal/daemon/') &&
    /^src\/(devices\/|store\/(db|store)|runtime\/(rpc|orchestration|conversations|jobs))/.test(target)
  )
    return true
  if (/^src\/(remote|server|web)\//.test(target))
    return !(file.startsWith('src/cli/') && target === 'src/server/control.ts')
  if (!/^src\/runtime\/(conversations|agent-session|automations|orchestration)\//.test(file)) return false
  if (/^src\/runtime\/(rpc\/methods\/|jobs\/scheduler\.ts)/.test(target)) return true
  return file.startsWith('src/runtime/orchestration/') && target.startsWith('src/runtime/conversations/')
}

test('portable contracts and Runtime domains stay independent of their callers', () => {
  const violations: string[] = []
  for (const file of globSync('{bin,src}/**/*.{ts,js}')) {
    // Include type imports, re-exports and literal dynamic imports.
    const { importedFiles } = ts.preProcessFile(readFileSync(file, 'utf8'), true, true)
    for (const { fileName } of importedFiles) {
      const target = fileName.startsWith('.') ? path.join(path.dirname(file), fileName) : fileName
      if (forbidden(file, target)) {
        violations.push(file + ' -> ' + target)
      }
    }
  }
  assert.deepEqual(violations, [])
})
