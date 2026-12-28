#!/bin/sh
# The same installer handles fresh installs and explicit updates.
set -eu
tools="node curl tar"
if [ "${1:-}" = --npm-skills ]; then tools=node; fi
for tool in $tools; do
    command -v "$tool" >/dev/null 2>&1 || { echo "$tool is required" >&2; exit 1; }
done
node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || {
    echo "Node.js 24 or newer is required." >&2
    exit 1
}

# Keep the complete operation in a single here-document for curl | sh.
node --input-type=module - "$@" <<'INSTALL'
import fs from 'node:fs'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {tmpdir} from 'node:os'

const base='https://github.com/gtchaos/coding-fleet/releases'
const home=process.env.HOME
const root=path.join(home,'.coding-fleet')
const current=path.join(root,'current')
const releases=path.join(root,'releases')
const exists=p=>!!fs.lstatSync(p,{throwIfNoEntry:false})
const requireThat=(ok,message)=>{if(!ok)throw Error(message)}
const linkIs=(p,target)=>fs.lstatSync(p,{throwIfNoEntry:false})?.isSymbolicLink() && fs.readlinkSync(p)===target
const command=name=>execFileSync('sh',['-c','command -v "$1" || :','sh',name],{encoding:'utf8'}).trim()
function download(url,file) {
  execFileSync('curl',['-q','-fsSL','--proto','=https','--retry','2','--max-time','120','-o',file,url],{stdio:['ignore','ignore','inherit']})
}
// An agent finds the Fleet skill through a link in its own folder. A person can decline the links,
// and that choice holds across updates until they ask for them again.
const npmSkills=process.argv[2]==='--npm-skills'
const source=path.join(npmSkills?process.cwd():current,'skills/fleet')
const declined=path.join(root,'.no-skills')
const hosts=Object.entries({codex:'.agents',claude:'.claude',gemini:'.gemini',agy:'.gemini/config',pi:'.pi/agent',opencode:'.config/opencode'})
  .map(([tool,folder])=>({tool,skill:path.join(home,folder,'skills/fleet')}))
function linkSkills() {
  if (exists(declined)) return console.log('Agent skill not linked. Add it with fleet skills link.')
  const linked=[]
  for (const {tool,skill} of hosts) {
    if (!command(tool)) continue
    try {
      if (!linkIs(skill,source)) {
        fs.mkdirSync(path.dirname(skill),{recursive:true})
        fs.symlinkSync(source,skill)
      }
      linked.push(tool)
    } catch {console.warn('Skill link unavailable, existing files preserved: '+skill)}
  }
  if (linked.length) console.log('Fleet skill linked for '+linked.join(', ')+'. Remove it with fleet skills remove.')
}
// Only links that point at this installation are Fleet's to remove.
function unlinkSkills() {
  const removed=hosts.filter(({skill})=>linkIs(skill,source))
  for (const {skill} of removed) fs.unlinkSync(skill)
  fs.writeFileSync(declined,'')
  console.log(removed.length?'Fleet skill removed for '+removed.map(host=>host.tool).join(', ')+'.':'No Fleet skill links found.')
}
function skills(action) {
  if (npmSkills) fs.mkdirSync(root,{recursive:true,mode:0o700})
  else requireThat(exists(current) && fs.realpathSync(current)===process.cwd(),'Run fleet skills from the active release installation.')
  requireThat(action==='link' || action==='remove','Use fleet skills link or fleet skills remove.')
  if (action==='remove') return unlinkSkills()
  fs.rmSync(declined,{force:true})
  linkSkills()
}

// Publish a populated directory atomically. Only reap the exact dead owner's file.
function acquire(stage) {
  const dir=path.join(root,'.install-lock')
  if (exists(dir)) {
    requireThat(fs.lstatSync(dir).isDirectory(),'Unexpected install lock')
    const files=fs.readdirSync(dir)
    requireThat(files.length===1 && /^[1-9]\d*$/.test(files[0]),'Unknown install lock. Inspect '+dir)
    try {process.kill(Number(files[0]),0);throw Error('Installation in progress')}
    catch(e) {if (e.code!=='ESRCH') throw e}
    // Two installers can find the same dead lock. The one that loses the race stops with a clear reason.
    try {
      fs.unlinkSync(path.join(dir,files[0]))
      fs.rmdirSync(dir)
    } catch(e) {
      if (!['ENOENT','ENOTEMPTY','EEXIST'].includes(e.code)) throw e
      throw Error('Installation in progress')
    }
  }
  const candidate=path.join(stage,'lock'), owner=String(process.pid)
  fs.mkdirSync(candidate)
  fs.writeFileSync(path.join(candidate,owner),'')
  try {fs.renameSync(candidate,dir)}
  catch(e) {
    if (!['ENOTEMPTY','EEXIST'].includes(e.code)) throw e
    throw Error('Installation in progress')
  }
  return ()=>fs.renameSync(dir,candidate)
}
function install() {
  const update=process.argv[2]==='--update'
  const skip=process.env.FLEET_SKILLS==='skip'
  requireThat(skip || !process.env.FLEET_SKILLS || process.env.FLEET_SKILLS==='link','FLEET_SKILLS must be link or skip')
  let bin=process.env.FLEET_BIN_DIR
  if (!bin) {
    bin=path.join(home,'.local/bin')
    if (process.platform==='darwin') {
      try {fs.accessSync('/usr/local/bin',fs.constants.W_OK);bin='/usr/local/bin'} catch {}
    }
  }
  const entry=path.join(current,'bin/fleet.ts')
  const target=path.join(bin,'fleet')
  const pending=path.join(root,'.installing')
  const retry=!update && fs.lstatSync(root,{throwIfNoEntry:false})?.isDirectory() && linkIs(pending,target) && !exists(current)
  if (update) {
    requireThat(exists(current) && fs.realpathSync(current)===process.cwd() && path.dirname(process.cwd())===fs.realpathSync(releases),
      'Run fleet update from the active release installation.')
  } else {
    requireThat(path.isAbsolute(bin),'FLEET_BIN_DIR must be absolute')
    requireThat((!command('fleet') && !exists(target)) || (retry && linkIs(target,entry)),'Existing fleet command left unchanged.')
    requireThat(retry || !exists(root),'Existing installation left unchanged. Use fleet update.')
  }
  const tmp=fs.mkdtempSync(path.join(tmpdir(),'fleet-install-'))
  let stage,lock
  try {
    const sums=path.join(tmp,'SHA256SUMS')
    download(base+'/latest/download/SHA256SUMS',sums)
    const match=/^([a-f0-9]{64})  (coding-fleet-(v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))\.tar\.gz)$/.exec(fs.readFileSync(sums,'utf8').trim())
    requireThat(match,'Invalid release manifest')
    const [,checksum,asset,tag]=match
    if (update) {
      const old='v'+JSON.parse(fs.readFileSync('package.json','utf8')).version
      requireThat(old===path.basename(process.cwd()),'Unexpected installation version')
      if (old===tag) {linkSkills();return console.log('Already current: '+tag)}
      const parts=v=>v.slice(1).split('.').map(BigInt)
      const before=parts(old)
      const delta=parts(tag).map((x,i)=>x-before[i]).find(x=>x!==0n)
      requireThat(delta>0n,'Refusing to downgrade '+old+' to '+tag)
    }
    const archive=path.join(tmp,asset)
    download(base+'/download/'+tag+'/'+asset,archive)
    requireThat(createHash('sha256').update(fs.readFileSync(archive)).digest('hex')===checksum,'Release checksum mismatch')
    stage=fs.mkdtempSync(path.join(update?releases:home,'.fleet-stage-'))
    const payload=path.join(stage,'payload')
    fs.mkdirSync(payload)
    execFileSync('tar',['-xzf',archive,'-C',payload])
    const file=name=>path.join(payload,name)
    for (const name of ['bin/fleet.ts','skills/fleet/SKILL.md','skills/fleet/references/roles.md','install.sh','package.json'])
      requireThat(fs.lstatSync(file(name)).isFile(),'Incomplete release')
    fs.accessSync(file('bin/fleet.ts'),fs.constants.X_OK)
    requireThat(execFileSync(process.execPath,[file('bin/fleet.ts'),'--version'],{encoding:'utf8'}).trim()===tag,'Unexpected release version')
    if (!update && !retry) {
      const initial=path.join(stage,'initial')
      fs.mkdirSync(initial,{mode:0o700})
      fs.symlinkSync(target,path.join(initial,'.installing'))
      fs.renameSync(initial,root)
    }
    lock=acquire(stage)
    if (!update) requireThat(!exists(current) && linkIs(pending,target),'Installation changed')
    if (update) requireThat(exists(current) && fs.realpathSync(current)===process.cwd(),'Installation changed during update')
    fs.mkdirSync(releases,{recursive:true})
    const dest=path.join(releases,tag)
    // Preserve an orphan from a crash between the two renames. Never execute it.
    if (exists(dest)) {
      const saved=fs.mkdtempSync(path.join(releases,'.orphan-'))
      fs.renameSync(dest,path.join(saved,tag))
    }
    const next=path.join(stage,'current')
    fs.symlinkSync(dest,next)
    if (!update) {
      fs.mkdirSync(bin,{recursive:true})
      if (!linkIs(target,entry)) fs.symlinkSync(entry,target)
    }
    try {
      fs.renameSync(payload,dest)
      fs.renameSync(next,current)
    } catch(error) {
      if(!update && linkIs(target,entry)) fs.unlinkSync(target)
      throw error
    }
    if (!update) fs.unlinkSync(pending)
    if (!update && skip) fs.writeFileSync(declined,'')
    linkSkills()
    console.log((update?'Updated':'Installed')+' Coding Fleet '+tag)
    if (!update && command('fleet')!==target) console.log('Add '+bin+' to PATH to use fleet.')
  } finally {
    if(lock) lock()
    if(stage) fs.rmSync(stage,{recursive:true,force:true})
    fs.rmSync(tmp,{recursive:true,force:true})
  }
}
try {
  if (npmSkills || process.argv[2]==='--skills') skills(process.argv[3])
  else install()
} catch(error) {console.error(error.message);process.exitCode=1}
INSTALL
