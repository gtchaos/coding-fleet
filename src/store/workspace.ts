import {createHash} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {git,gitResult,need} from '../governance/git.ts'

export function folderHome(root:string) {
  const key=createHash('sha256').update(root).digest('hex')
  const home=os.homedir()
  return path.join(fs.existsSync(home)?fs.realpathSync(home):home,'.coding-fleet','workspaces',key)
}

// A directory is enough for a conversation. Do not initialize Git or create any state on discovery.
export function workspace(repo:string) {
  const cwd=fs.realpathSync(repo)
  need(fs.statSync(cwd).isDirectory(),'Select a directory')
  let top
  try {top=gitResult(cwd,['rev-parse','--show-toplevel'],{...process.env,LC_ALL:'C'})}
  catch (error) {
    if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error
  }
  if (!top || top.status!==0) {
    const reason=top?.stderr.toString().trim()
    if (reason && !/not a git repository|must be run in a work tree/i.test(reason)) throw Error(reason)
    return {root:cwd,home:folderHome(cwd),repository:false}
  }
  const root=fs.realpathSync(top.stdout.toString().trimEnd())
  const common=fs.realpathSync(path.resolve(root,git(root,'rev-parse','--git-common-dir').trimEnd()))
  return {root,home:path.join(common,'fleet-node'),repository:true}
}

export function workspaceHead({root,repository}:ReturnType<typeof workspace>) {
  if (!repository) return ''
  const result=gitResult(root,['rev-parse','--verify','--quiet','HEAD^{commit}'])
  if (result.status===1) return ''
  need(result.status===0,result.stderr.toString().trim() || 'Cannot read Git HEAD')
  return result.stdout.toString().trim()
}

export function gitSupport(root:string) {
  let version
  try {version=git(root,'--version')}
  catch {return 'Git unavailable. Install Git 2.38 or newer for team work'}
  const found=/(\d+)\.(\d+)/.exec(version)
  return found && (Number(found[1])>2 || Number(found[1])===2 && Number(found[2])>=38)
    ? 'ok':'Git 2.38 or newer required. Found '+(found?.[0]??'an unknown version')
}
