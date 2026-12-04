import { assert, mockHost, mountWorker, test } from 'orca/testing'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { decideToolCall, dispatchIdFrom, parseOrchestrationCalls, tokenize } from './enforce'
import * as main from './main'

const template = fs.readFileSync(new URL('../../templates/dev-team.orflow', import.meta.url), 'utf8')

test('tokenizes quotes and chained commands', () => {
  assert.deepEqual(tokenize(`a "b c" 'd e' f\\ g && h`), ['a', 'b c', 'd e', 'f g', '&', '&', 'h'])
  const calls = parseOrchestrationCalls(
    `cd x && orca orchestration worker-start --agent claude --spec "[orflow run=r1 node=fe] 做前端" --json; /usr/local/bin/orca orchestration send --to dispatch:abc --subject hi`
  )
  assert.equal(calls.length, 2)
  assert.equal(calls[0]!.sub, 'worker-start')
  assert.equal(calls[0]!.flags['--agent'], 'claude')
  assert.equal(calls[0]!.flags['--spec'], '[orflow run=r1 node=fe] 做前端')
  assert.equal(calls[1]!.flags['--to'], 'dispatch:abc')
  assert.deepEqual(parseOrchestrationCalls('echo orchestration is fun'), [])
})

test('reads a dispatch id from a JSON receipt', () => {
  assert.equal(dispatchIdFrom('{"ok":true,"result":{"dispatchId":"d_123abc"}}'), 'd_123abc')
  assert.equal(dispatchIdFrom({ stdout: '{"dispatch_id": "xyz789"}' }), 'xyz789')
})

test('outside any run, orchestration calls pass', () => {
  const d = decideToolCall('orca orchestration worker-start --agent claude --spec hi', 't1', {
    runs: new Map(),
    terminalOwner: () => undefined,
    dispatchOwner: () => undefined,
    readFile: () => undefined
  })
  assert.equal(d.deny, undefined)
})

test('starts a run, launches the commander and enforces the graph', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orflow-'))
  process.env.ORFLOW_HOME = home
  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [{ id: 'w1', kind: 'folder', name: 'proj', path: home, branch: null, hostId: 'local' }],
        truncated: false
      },
      'workspace.readContext': { workspaceId: 'w1', branch: '', displayName: 'proj', terminals: [] },
      'agent.launch': { terminalId: 't-cmd' },
      'terminal.sendText': { accepted: true }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
  const { runId } = await worker.request('run.start', { goal: '加个功能', graphText: template })
  assert.ok(fs.existsSync(path.join(home, 'runs', runId, 'plan.md')))
  assert.ok(fs.existsSync(path.join(home, 'orflow.mjs')))
  const launch = host.callsOf('agent.launch')[0] as { agent: string; prompt: string }
  assert.equal(launch.agent, 'claude')
  assert.ok(launch.prompt.includes('plan.md'))

  const tool = (terminalId: string, command: string) =>
    worker.hooks.fire('agent.tool.before', { agent: 'claude', workspaceId: 'w1', terminalId, tool: 'Bash', input: { command } })
  const start = (node: string, agent = 'claude') =>
    `orca orchestration worker-start --environment local --agent ${agent} --spec "[orflow run=${runId} node=${node}] 干活" --json`

  // Too early for the frontend: the planner has not reported.
  const early = await tool('t-cmd', start('frontend'))
  assert.equal(early.kind, 'deny')
  // No marker from the commander: refused.
  const unmarked = await tool('t-cmd', 'orca orchestration worker-start --agent claude --spec "随便干点啥"')
  assert.equal(unmarked.kind, 'deny')
  // Wrong agent for the node.
  const wrongAgent = await tool('t-cmd', start('planner', 'codex'))
  assert.equal(wrongAgent.kind, 'deny')
  // The planner is ready.
  assert.equal((await tool('t-cmd', start('planner'))).kind, 'continue')
  const prompt = await worker.hooks.fire('agent.prompt.before', {
    agent: 'claude',
    terminalId: 't-plan',
    prompt: `Task preamble...\n[orflow run=${runId} node=planner] 干活`,
    inputKind: 'orchestration'
  })
  assert.equal(prompt.kind, 'continue')
  await worker.hooks.fire('agent.tool.after', {
    agent: 'claude',
    workspaceId: 'w1',
    terminalId: 't-cmd',
    tool: 'Bash',
    input: { command: start('planner') },
    output: { stdout: '{"result":{"dispatchId":"d-plan"}}' }
  })
  // The planner reports done through orchestration: the plugin sees it.
  await worker.hooks.fire('agent.tool.after', {
    agent: 'claude',
    workspaceId: 'w1',
    terminalId: 't-plan',
    tool: 'Bash',
    input: { command: 'orca orchestration send --type worker_done --outcome succeeded --subject done --body "计划写好了"' }
  })
  const { runs } = await worker.request('runs.list')
  const run = runs.find((r) => r.id === runId)!
  assert.equal(run.nodes.planner!.status, 'done')
  assert.equal(run.nodes.planner!.dispatchId, 'd-plan')
  assert.equal(run.nodes.planner!.terminalId, 't-plan')

  // Now the fork opens the frontend and backend.
  assert.equal((await tool('t-cmd', start('frontend'))).kind, 'continue')
  assert.equal((await tool('t-cmd', start('backend', 'codex'))).kind, 'continue')
  // A prompt for a node that is not ready is refused even without tool.before (non-Claude commanders).
  const backstop = await worker.hooks.fire('agent.prompt.before', {
    agent: 'codex',
    terminalId: 't-x',
    prompt: `[orflow run=${runId} node=reviewer] 审查`,
    inputKind: 'orchestration'
  })
  assert.equal(backstop.kind, 'deny')

  // The orflow CLI reaches the worker over its socket.
  const reply = await new Promise<{ ok: boolean; text?: string; error?: string }>((resolve, reject) => {
    const sock = net.createConnection(path.join(home, 'bridge.sock'))
    let buf = ''
    sock.on('connect', () => sock.write(`${JSON.stringify({ cmd: 'status', positional: [], flags: {}, run: runId })}\n`))
    sock.on('data', (d) => {
      buf += d.toString()
      if (buf.includes('\n')) resolve(JSON.parse(buf))
    })
    sock.on('error', reject)
  })
  assert.ok(reply.ok, reply.error)
  assert.ok(reply.text!.includes('规划'))

  // A person approves a human gate condition from the panel; the commander is told.
  const quality = await worker.request('gate.set', { runId, gateId: 'approval', index: 0, met: true })
  assert.deepEqual(quality, { ok: true })
  assert.ok(host.callsOf('terminal.sendText').length >= 1)

  assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
