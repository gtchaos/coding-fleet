import test from 'node:test'
import assert from 'node:assert/strict'
import { repo, task, sid, cli } from './helpers.ts'

test('a zero exit without a matching resume event cannot deliver work', (t) => {
  const r = repo(t)
  r.stub(
    'codex',
    [
      "if(!process.argv.includes('resume')) {console.log(JSON.stringify({type:'thread.started',thread_id:'" +
        sid +
        "'}));process.exit(1)}",
      "require('fs').writeFileSync('api','draft')",
    ].join('\n'),
  )
  r.init({ tasks: [task('api', { tool: 'codex' })] })
  const { worktree } = r.call('claim', 'api')
  r.fail('dispatch', 'api', '--wait')
  const result = r.fail('resume', 'api')
  assert.equal(result.evidence, 'unverified')
  assert.equal(result.state, 'inspection_required')
  r.commit(worktree)
  r.fail('finish', 'api')
  r.fail('gate')
  r.fail('resume', 'api')
  r.call('handoff', 'api', '--agent', 'native', '--provider', 'openai', '--summary', 'inspect draft')
})

const review =
  "const result=JSON.stringify({commit:require('child_process').execSync('git rev-parse HEAD').toString().trim(),verdict:'pass',simplicity:{reuse:'existing API',dependencies:'none',complexity:'direct'},coverage:'api',findings:[]})"
test('missing reviewer identity blocks both live audit and delivery', (t) => {
  const r = repo(t)
  r.stub('claude', review + ";console.log(JSON.stringify({type:'result',result,is_error:false}))")
  r.init({ reviewer: { tool: 'claude' } })
  r.develop()
  assert.match(r.fail('audit').error, /identity/)
  r.fail('gate')
})

test('a Claude review as the real CLI sends it: fenced JSON, the model from init and cached input counted', (t) => {
  const r = repo(t)
  const reply = (text: string) =>
    r.stub(
      'claude',
      [
        review,
        "if(!process.argv.includes('--strict-mcp-config')) process.exit(9)",
        'if(!/^run_[0-9a-f]{24}$/.test(process.env.FLEET_RUN))process.exit(10)',
        "require('child_process').execFileSync(process.execPath,[" + JSON.stringify(cli) + ",'status','--json'])",
        "console.log(JSON.stringify({type:'system',subtype:'init',session_id:'" + sid + "',model:'claude-test-1'}))",
        "console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:'" +
          sid +
          "',result:" +
          text +
          ',',
        '  usage:{input_tokens:8,cache_creation_input_tokens:100,cache_read_input_tokens:1000,output_tokens:20}}))',
      ].join('\n'),
    )
  reply("'Here is my review.\\n'+result")
  r.init({ reviewer: { tool: 'claude' } })
  r.develop()
  assert.match(r.fail('audit').error, /did not reply with the JSON/)
  reply("'```json\\n'+result+'\\n```'")
  assert.equal(r.call('audit').state, 'pass')
  const row = r.call('status', 'review').tasks[0]
  assert.equal(row.model, 'claude-test-1')
  assert.equal(row.reportedTokens, 2 * 1128)
  assert.match(
    r.fail(
      'init',
      r.file({ name: 'other', base: r.base, branch: 'fleet/other', tasks: [task()], reviewer: { tool: 'claude' } }),
    ).message,
    /outside fleet\//,
  )
})

test('Pi ephemeral review requires the pinned backend and restricted invocation', (t) => {
  const r = repo(t)
  const stub = (model: string) =>
    r.stub(
      'pi',
      review +
        ";console.log(JSON.stringify({type:'message_end',message:{role:'assistant',provider:'deepseek',model:'" +
        model +
        "',stopReason:'stop',content:[{type:'text',text:result}]}}))",
    )
  stub('wrong')
  r.init({ reviewer: { tool: 'pi', provider: 'deepseek', model: 'chat' } })
  r.develop()
  r.fail('audit')
  r.stub(
    'pi',
    review +
      `;
    for(const model of ['other','chat'])
      console.log(JSON.stringify({type:'message_end',message:{role:'assistant',provider:'deepseek',model,stopReason:'stop',content:[{type:'text',text:result}]}}))
  `,
  )
  assert.equal(r.fail('audit').reviewAttempt.unexpectedModel, 'deepseek/other')
  r.fail('gate')
  stub('chat')
  assert.match(r.fail('audit').message, /budget/)
  assert.equal(r.call('audit', '--once').reviewAttempt.evidence, 'ephemeral')
  assert.equal(r.call('gate').state, 'pass')
  const state = r.call('history')
  state.audits.at(-1).reviewAttempt.argv.pop()
  r.replaceState(state)
  assert.match(r.fail('gate').message, /isolated Pi/)
})

test('requested session IDs alone do not authorize retries', (t) => {
  const r = repo(t)
  r.stub('claude', 'process.exit(1)')
  r.init({ tasks: [task('api', { tool: 'claude' })], reviewer: { tool: 'claude' } })
  r.call('claim', 'api')
  assert.equal(r.fail('dispatch', 'api', '--wait').evidence, 'requested')
  assert.match(r.fail('resume', 'api').message, /session/)
  assert.equal(r.call('status', 'api').tasks[0].attempts, 1)
})

for (const role of ['leader', 'worker'])
  test('Pi ' + role + ' rejects transient backend drift', (t) => {
    const r = repo(t)
    r.stub('codex', '')
    r.stub(
      'pi',
      `
    const id=process.argv[process.argv.indexOf('--session-id')+1]
    console.log(JSON.stringify({type:'session',id}))
    for(const provider of ['anthropic','deepseek'])
      console.log(JSON.stringify({type:'message_end',message:{role:'assistant',provider,model:'chat',stopReason:'stop'}}))
    if(process.env.FLEET_ROLE==='api')require('fs').writeFileSync('api','draft')
  `,
    )
    if (role === 'leader') {
      r.fail(
        'run',
        'build',
        '--agent',
        'pi',
        '--provider',
        'deepseek',
        '--model',
        'chat',
        '--vendors',
        'deepseek',
        '-f',
        'demo',
      )
      assert.equal(r.call('history').leader.attempts[0].unexpectedModel, 'anthropic/chat')
    } else {
      r.init({ tasks: [task('api', { tool: 'pi', provider: 'deepseek', model: 'chat' })], reviewer: { tool: 'codex' } })
      r.call('claim', 'api')
      assert.equal(r.fail('dispatch', 'api', '--wait').unexpectedModel, 'anthropic/chat')
      r.fail('finish', 'api')
    }
  })
test('verification alone cannot establish cross-vendor author independence', (t) => {
  const r = repo(t)
  r.stub('codex', '')
  r.stub('claude', '')
  const plan = {
    name: 'demo',
    base: r.base,
    branch: 'integration',
    tasks: [task(), { ...task('check', { tool: 'claude' }), type: 'verify' }],
    checks: { unit: [process.execPath, '-v'] },
    reviewer: { tool: 'codex' },
  }
  assert.match(r.fail('init', r.file(plan)).message, /independent/)
})
