#!/usr/bin/env node
/** Prints the test files a change needs, one per line, and nothing when it needs none.
 *  Usage: node scripts/affected.ts [BASE]. Compares the working tree with where it left BASE (default origin/main). */
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

type Need = 'none' | 'all' | 'itself'
// The first rule that matches a changed file decides. Anything not listed can change behavior, so it needs every test.
// Role instructions under skills/ are read by the program and count as code.
export const rules: [RegExp, Need][] = [
  [/^(README\.md|CHANGELOG\.md|LICENSE|docs\/.+)$/, 'none'],
  [/^tests\/[^/]+\.test\.ts$/, 'itself'],
  [/^/, 'all'],
]
/** `exists` tells a changed file from a removed one. A removal can break whatever used the file. */
export function affected(
  changed: string[],
  tests: string[],
  exists: (file: string) => boolean = fs.existsSync,
): string[] {
  const chosen = new Set<string>()
  for (const file of changed) {
    const need = exists(file) ? rules.find(([pattern]) => pattern.test(file))![1] : 'all'
    if (need === 'all') return tests
    if (need === 'itself') chosen.add(file)
  }
  return tests.filter((test) => chosen.has(test))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).split('\n').filter(Boolean)
  const tests = fs
    .readdirSync('tests')
    .filter((name) => name.endsWith('.test.ts'))
    .sort()
    .map((name) => 'tests/' + name)
  let changed: string[] | undefined
  try {
    const [fork] = git('merge-base', process.argv[2] ?? 'origin/main', 'HEAD')
    changed = [
      ...git('diff', '--name-only', '--no-renames', fork),
      ...git('ls-files', '--others', '--exclude-standard'),
    ]
  } catch {}
  // Without a base to compare with, nothing can be ruled out.
  for (const test of changed ? affected(changed, tests) : tests) console.log(test)
}
