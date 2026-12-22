import {spawn} from 'node:child_process'
import {emitKeypressEvents} from 'node:readline'
import {fileURLToPath} from 'node:url'
import {stdin,stdout} from 'node:process'
import {control,inspect} from './workers.mjs'
import {view} from './store.mjs'

export function dashboard(dir,repo,cmd,roster,format,clean,fit) {
  let data=view(dir)
  let index=0, offset=0, page='', notice='', confirm=''
  const paint = (text, code) => 'NO_COLOR' in process.env ? text : '\x1b['+code+'m'+text+'\x1b[0m'
  function draw() {
    const w = Math.max(1, stdout.columns-1), h = Math.max(1, stdout.rows-5)
    const row = data.tasks[index]
    const [title, header, ...lines] = roster(data, w-2)
    const screen = [paint(fit(title,w),'1;36')]
    if (page) {
      const content = page.split('\n')
      offset = Math.min(Math.max(0,offset), Math.max(0,content.length-h-2))
      screen.push(...content.slice(offset,offset+h+2).map(s=>fit(s,w)))
    } else {
      const start = Math.max(0,index-h+1)
      screen.push(paint(fit('  '+header,w),'1'))
      lines.slice(start,start+h).forEach((s,i)=>{
        const selected = i+start === index
        const text = fit((selected?'› ':'  ')+s,w)
        const phase=data.tasks[i+start].state
        const color=({running:36,native:36,done:32,pass:32,failed:31,fail:31,interrupted:33,blocked:33})[phase]
        screen.push(selected ? paint(text,'7') : color ? paint(text,color) : text)
      })
      screen.push(fit(row.goal,w), fit(`${row.model} / ${row.effort}   Session ${row.session ?? '?'}   ~ requested`,w))
    }
    const keys = page ? '↑↓ scroll   Esc back   q quit' : cmd==='watch' ? '↑↓ select  Enter details  l logs  d diff  q quit' : '↑↓ select  Enter details  l logs  d diff  r resume  s stop  q quit'
    screen.push(paint(fit(confirm ? `${confirm} ${row.task}? y confirm / n cancel` : notice || keys,w),'33'))
    stdout.write('\x1b[H'+screen.slice(0,stdout.rows).join('\r\n')+'\x1b[J')
  }
  function refresh() {
    if (page || confirm) return
    try {
      const next = view(dir)
      index = Math.max(0,next.tasks.findIndex(r=>r.task===data.tasks[index].task))
      data = next
      if (notice.startsWith('Stale:')) notice = ''
    } catch(e) { notice = 'Stale: '+clean(e) }
    draw()
  }
  const timer = setInterval(refresh,2000)
  function restore() {
    clearInterval(timer)
    stdin.setRawMode(false)
    stdin.pause()
    stdout.write('\x1b[?25h\x1b[?1049l')
  }
  function quit() { process.exit() }
  process.once("exit",restore)
  emitKeypressEvents(stdin)
  stdin.setRawMode(true)
  stdin.once('end',quit)
  stdin.resume()
  stdout.write('\x1b[?1049h\x1b[?25l')
  for (const signal of ['SIGTERM','SIGHUP','SIGINT']) process.on(signal,quit)
  stdout.on('resize',draw)
  stdin.on('keypress', (_,key)=>{
    const k = key.name
    if (k==='q' || (key.ctrl && k==='c')) return quit()
    notice = ''
    const row = data.tasks[index]
    try {
      if (confirm) {
        const action = confirm
        confirm = ''
        if (k==='y' && row.attempt) {
          const target = [fileURLToPath(new URL('./fleet.mjs',import.meta.url)),action,row.task,'--repo',repo,'-f',data.fleet,'--attempt',row.attempt]
          if (action==='stop') notice = control(dir,row.task,{attempt:row.attempt},'stop')
          else {
            const child = spawn(process.execPath,target,{stdio:['ignore','ignore','pipe'], detached:true})
            let error = ''
            child.stderr.on('data',b=>{error += b})
            child.on('error',e=>{ notice = clean(e); draw() })
            child.on('close',code=>{ notice = error || row.task+(code===0?' returned':' failed, check logs'); refresh() })
            notice = 'Requested one resume for '+row.task
          }
        }
      } else if (k==='escape') { page = ''; offset = 0; return refresh() }
      else if (k==='down' || k==='j' || k==='up' || k==='k') {
        const delta = k==='down'||k==='j'?1:-1
        if (page) offset += delta
        else index = Math.max(0,Math.min(data.tasks.length-1,index+delta))
      } else if (!page && k==='return') page = format(row)
      else if (!page && (k==='l'||k==='d')) page = format(inspect(dir,row.task,k==='l'?'logs':'diff')) || '(empty)'
      else if (!page && cmd==='tui' && (k==='r'||k==='s')) {
        if (!row.attempt || row.tool==='native' || row.task==='review') notice = 'No managed CLI attempt. Use the native host for native tasks.'
        else if (k==='s' && row.state!=='running') notice='No running attempt'
        else if (k==='r' && (!row.session || !['failed','timed_out','interrupted','no_output'].includes(row.state))) notice='No stopped session to resume'
        else confirm = k==='r'?'resume':'stop'
      }
    } catch(e) { notice = clean(e) }
    draw()
  })
  draw()
}
