/** One standalone CLI per checkout and tool. Keep its PTY and parsed screen together
 * in a detached process. A dashboard can disconnect without ending either. */
import {fork} from 'node:child_process'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import {createConnection,createServer,type Socket} from 'node:net'
import {fileURLToPath} from 'node:url'
import {createInterface} from 'node:readline'
import {need} from '../governance/git.ts'
import {locked} from '../store/store.ts'
import {terminalScreen} from '../tui/terminal.ts'
import {localTerminal} from './attach.ts'

const script=fileURLToPath(import.meta.url)
// Unix socket paths are short even for deeply nested checkouts. Never use a
// shared or symlinked directory for a channel that accepts terminal input.
const home='/tmp/fleet-panes-'+process.getuid!()
function prefix(repo:string,tool:string) {
  need(!process.env.FLEET_ROLE,'Only a user can open a native terminal')
  const stat=fs.lstatSync(home)
  need(stat.isDirectory() && stat.uid===process.getuid!() && !(stat.mode&0o077),'Unsafe terminal socket directory')
  const root=fs.realpathSync(repo), {dev,ino}=fs.statSync(root)
  return createHash('sha256').update(JSON.stringify([root,dev,ino,tool])).digest('hex').slice(0,32)+'.'
}

export function existingTerminal(repo:string,tool:string) {
  if (!fs.existsSync(home)) return
  const key=prefix(repo,tool)
  for (const name of fs.readdirSync(home)) {
    if (!name.startsWith(key) || !/^[1-9]\d*$/.test(name.slice(key.length))) continue
    const address=home+'/'+name
    try {
      if (!fs.lstatSync(address).isSocket()) continue
      process.kill(Number(name.slice(key.length)),0)
      return address
    } catch(e) {
      const code=(e as NodeJS.ErrnoException).code
      if (code==='ESRCH') fs.rmSync(address,{force:true})
      else if (code!=='ENOENT') throw e
    }
  }
}

type Command={size:[number,number,boolean]}|{input:string}|{scroll:number}|{stop:true}
type Screen={lines:string[],cols:number}
type Frame=Screen|{closed:string}
function send(socket:Socket,message:Command|Frame) {
  return socket.write(JSON.stringify(message)+'\n')
}

function host(repo:string,tool:string) {
  fs.mkdirSync(home,{recursive:true,mode:0o700})
  const key=prefix(repo,tool), address=home+'/'+key+process.pid
  let client:Socket|undefined, screen:ReturnType<typeof terminalScreen>|undefined
  let size:[number,number,boolean], timer:NodeJS.Timeout|undefined
  // Coalesce bursts. If a client falls behind, send only the newest screen.
  function redraw() {
    if (!client || timer) return
    timer=setTimeout(()=>{
      timer=undefined
      if (!screen || !client || client.destroyed) return
      if (client.writableNeedDrain) {
        if (!client.listeners('drain').includes(redraw)) client.once('drain',redraw)
        return
      }
      send(client,{cols:size[0],lines:screen.render(...size)})
    },16)
  }
  const server=createServer(socket=>{
    socket.on('error',()=>socket.destroy())
    if (client && !client.destroyed) {
      send(socket,{closed:'@'+tool+' is open in another Fleet window'})
      socket.end()
      return
    }
    client=socket
    socket.on('close',()=>{if (client===socket) client=undefined})
    createInterface({input:socket}).on('error',()=>socket.destroy()).on('line',line=>{
      if (client!==socket) return
      try {
        const cmd:Command=JSON.parse(line)
        if ('size' in cmd) {
          size=cmd.size
          if (!screen) {
            const child=localTerminal(repo,tool,size[0],size[1],finish)
            screen=terminalScreen(child,redraw)
            clearTimeout(startup)
          }
          redraw()
        } else if ('stop' in cmd) screen?.stop()
        else if ('input' in cmd) screen?.input(cmd.input)
        else screen?.scroll(cmd.scroll)
      } catch(e) {send(socket,{closed:String(e)});socket.end()}
    })
  })
  function finish(message:string) {
    server.close()
    if (client && !client.destroyed) {
      send(client,{closed:message})
      client.end()
      client=undefined
    }
  }
  // A launcher that exits before sending a size must not leave an idle host.
  const startup=setTimeout(()=>process.exit(),10000)
  process.on('exit',()=>fs.rmSync(address,{force:true}))
  locked(home,()=>{
    if (existingTerminal(repo,tool)) return
    server.listen(address,()=>{
      process.send?.(address,undefined,undefined,()=>{if (process.connected) process.disconnect()})
    })
  },key+'lock')
  if (!server.listening) process.exit(1)
}

if (process.argv[1]===script) host(process.cwd(),process.argv[2])

export function standalonePane(repo:string,tool:string,cols:number,rows:number,closed:(message:string)=>void,
  redraw:()=>void,expected?:string):ReturnType<typeof terminalScreen> {
  need(!process.env.FLEET_ROLE,'Only a user can open a native terminal')
  const address=existingTerminal(repo,tool)
  if (expected) need(expected===address,'Terminal already closed')
  let socket:Socket|undefined, frame:Screen|undefined, message='@'+tool+' · terminal disconnected'
  let size:[number,number,boolean]=[cols,rows,true]
  const queued:Command[]=[]
  function tell(command:Command) {
    if (socket) send(socket,command)
    else queued.push(command)
  }
  function connect(path:string) {
    const peer=createConnection(path)
    socket=peer
    peer.on('error',()=>{message='Cannot connect to @'+tool+' · try again'})
    peer.on('close',()=>closed(message))
    createInterface({input:peer}).on('error',()=>peer.destroy()).on('line',line=>{
      // A host can die halfway through a frame.
      let next:Frame
      try {next=JSON.parse(line)} catch {peer.destroy();return}
      if ('closed' in next) message=next.closed
      else {frame=next;redraw()}
    })
    tell({size})
    for (const cmd of queued) tell(cmd)
    queued.length=0
  }
  if (address) connect(address)
  else {
    const child=fork(script,[tool],{cwd:repo,detached:true,stdio:'ignore',execArgv:[]})
    child.once('message',address=>connect(String(address)))
    let reason='retry or check /ps'
    child.once('error',error=>{reason=error.message})
    child.once('close',()=>{if (!socket) closed('Cannot start @'+tool+' · '+reason)})
    child.unref()
  }
  return {
    input(input) {tell({input})},
    scroll(scroll) {tell({scroll});return true},
    stop() {tell({stop:true})},
    render(width,height,focused) {
      if (width!==size[0] || height!==size[1] || focused!==size[2]) {
        size=[width,height,focused]
        if (socket) tell({size})
      }
      return frame?.cols===width && frame.lines.length===height?frame.lines:Array<string>(height).fill('')
    }
  }
}
