import { assert, mockHost, mountWorker, test } from 'orca/testing'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRun } from '../shared/engine'
import { parseGraph } from '../shared/schema'
import { parseInstalled, parseModels, resolveOrcaCli } from './catalog'
import { decideToolCall, dispatchIdFrom, parseOrchestrationCalls, tokenize } from './enforce'
import * as main from './main'

const template = fs.readFileSync(new URL('../../templates/dev-team.orflow', import.meta.url), 'utf8')

/** A stand-in `orca` CLI: answers agent installed / models / launch and logs every call. */
const FAKE_ORCA = `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
if (process.env.ORFLOW_FAKE_LOG) fs.appendFileSync(process.env.ORFLOW_FAKE_LOG, JSON.stringify(args) + '\\n')
const flag = (name) => args[args.indexOf(name) + 1]
let reply = { ok: false, error: { code: 'unknown', message: 'unexpected call' } }
if (args[1] === 'installed') {
  reply = { ok: true, result: { agents: [{ id: 'claude', name: 'Claude', default: false }, { id: 'codex', name: 'Codex', default: true }] } }
} else if (args[1] === 'models' && flag('--agent') === 'claude') {
  reply = { ok: true, result: { models: [
    { id: 'claude-opus-5-5', label: 'Opus 5.5', isDefault: true, efforts: [{ value: 'high', label: 'High' }], defaultEffort: 'high' },
    { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', description: 'fast', isDefault: false, efforts: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }] }
  ] } }
} else if (args[1] === 'models') {
  reply = { ok: false, error: { code: 'capability_unsupported', message: 'Agent ' + flag('--agent') + ' does not support --model at launch.' } }
} else if (args[1] === 'launch') {
  reply = { ok: true, result: { outcome: { kind: 'terminal', handle: 't-cli' } } }
}
process.stdout.write(JSON.stringify(reply))
process.exitCode = reply.ok ? 0 : 1
`

/** Points the worker at the fake CLI; returns the file its calls are logged to. */
function useFakeOrca(dir: string): string {
  const cli = path.join(dir, 'fake-orca.cjs')
  fs.writeFileSync(cli, FAKE_ORCA, { mode: 0o755 })
  const logFile = path.join(dir, 'orca-calls.log')
  process.env.ORFLOW_ORCA_CLI = cli
  process.env.ORFLOW_FAKE_LOG = logFile
  return logFile
}

function cliCalls(logFile: string): string[][] {
  if (!fs.existsSync(logFile)) return []
  return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[])
}

function hostWith(home: string) {
  return mockHost({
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
}

/** The dev-team template with changes to some nodes. */
function templateWith(changes: Record<string, Record<string, unknown>>): string {
  const g = JSON.parse(template) as { nodes: { id: string }[] }
  for (const n of g.nodes) Object.assign(n, changes[n.id] ?? {})
  return JSON.stringify(g)
}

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
  useFakeOrca(home)
  const host = hostWith(home)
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

test('reads Orca\'s new-tab agents and models, tolerating bad rows', () => {
  assert.deepEqual(
    parseInstalled({ agents: [{ id: 'claude', name: 'Claude', default: false }, { id: 'codex', default: true }, { id: 'claude' }, { name: 'no id' }, 7] }),
    [
      { id: 'claude', name: 'Claude', default: false },
      { id: 'codex', name: 'codex', default: true }
    ]
  )
  assert.deepEqual(parseInstalled(null), [])
  const models = parseModels({
    models: [
      { id: 'default', label: 'Auto', isDefault: true, efforts: [] },
      { id: 'grok', isDefault: false, efforts: [{ value: 'high', label: 'High' }, { label: 'no value' }], defaultEffort: 'high', description: 'd' }
    ]
  })
  assert.deepEqual(models, [
    { id: 'default', label: 'Auto', isDefault: true, efforts: [] },
    { id: 'grok', label: 'grok', isDefault: false, efforts: [{ value: 'high', label: 'High' }], description: 'd', defaultEffort: 'high' }
  ])
})

test('finds the orca CLI inside the app bundle', () => {
  assert.equal(resolveOrcaCli({ ORFLOW_ORCA_CLI: '/x/orca' }, '/usr/bin/node'), '/x/orca')
  assert.equal(resolveOrcaCli({}, '/no/such/Orca.app/Contents/MacOS/Orca'), 'orca')
})

test('a node\'s model and effort must be on the worker-start', () => {
  const graph = parseGraph(templateWith({ planner: { model: 'claude-sonnet-5-5', effort: 'high' } }))
  const run = createRun({ id: 'r1', graph, goal: 'g', workspaceId: 'w1', workspaceName: 'proj', workspacePath: '/tmp', now: 1 })
  const ctx = {
    runs: new Map([['r1', run]]),
    terminalOwner: (t: string | undefined) => (t === 't-cmd' ? { runId: 'r1', nodeId: 'commander' } : undefined),
    dispatchOwner: () => undefined,
    readFile: () => undefined
  }
  const start = (extra: string) => `orca orchestration worker-start --agent claude ${extra} --spec "[orflow run=r1 node=planner] 干活"`
  assert.ok(decideToolCall(start(''), 't-cmd', ctx).deny?.includes('--model claude-sonnet-5-5'))
  assert.ok(decideToolCall(start('--model claude-opus-5-5 --effort high'), 't-cmd', ctx).deny?.includes('不是 claude-opus-5-5'))
  assert.ok(decideToolCall(start('--model claude-sonnet-5-5'), 't-cmd', ctx).deny?.includes('--effort high'))
  assert.equal(decideToolCall(start('--model claude-sonnet-5-5 --effort high'), 't-cmd', ctx).deny, undefined)
})

test('lists agents and models from Orca and launches the commander with its model', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orflow-'))
  process.env.ORFLOW_HOME = home
  const logFile = useFakeOrca(home)
  const host = hostWith(home)
  const worker = await mountWorker(main, { host })
  try {
    const cat = await worker.request('agents.catalog')
    assert.equal(cat.source, 'orca')
    assert.deepEqual(cat.agents.map((a) => a.id), ['claude', 'codex'])
    assert.equal(cat.agents.find((a) => a.default)?.id, 'codex')
    const claude = await worker.request('agents.models', { agent: 'claude' })
    assert.deepEqual(claude.models.map((m) => m.id), ['claude-opus-5-5', 'claude-sonnet-5-5'])
    assert.equal(claude.models[0]!.isDefault, true)
    assert.deepEqual(claude.models[1]!.efforts.map((e) => e.value), ['low', 'high'])
    // An agent that takes no model at launch is not an error.
    const teams = await worker.request('agents.models', { agent: 'claude-agent-teams' })
    assert.deepEqual(teams, { models: [] })
    // Answers are cached: asking again does not run the CLI again.
    await worker.request('agents.models', { agent: 'claude' })
    assert.equal(cliCalls(logFile).filter((a) => a[1] === 'models' && a.includes('claude')).length, 1)

    // A commander with a model starts through the CLI, as a new agent tab would.
    const graphText = templateWith({ commander: { model: 'claude-sonnet-5-5', effort: 'high' } })
    const { runId } = await worker.request('run.start', { goal: '加个功能', graphText })
    assert.equal(host.callsOf('agent.launch').length, 0)
    const launch = cliCalls(logFile).find((a) => a[1] === 'launch')!
    const flag = (name: string) => launch[launch.indexOf(name) + 1]
    assert.equal(flag('--agent'), 'claude')
    assert.equal(flag('--model'), 'claude-sonnet-5-5')
    assert.equal(flag('--effort'), 'high')
    assert.equal(flag('--surface'), 'terminal')
    assert.equal(flag('--worktree'), `path:${home}`)
    assert.ok(flag('--prompt')!.includes('plan.md'))
    const { runs } = await worker.request('runs.list')
    assert.equal(runs.find((r) => r.id === runId)!.commanderTerminalId, 't-cli')
    const plan = fs.readFileSync(path.join(home, 'runs', runId, 'plan.md'), 'utf8')
    assert.ok(plan.includes('--agent codex'))

    // A commander agent the new-tab menu does not offer is refused before anything starts.
    let refused = ''
    try {
      await worker.request('run.start', { goal: 'x', graphText: templateWith({ commander: { agent: 'cursor' } }) })
    } catch (e) {
      refused = (e as Error).message
    }
    assert.ok(refused.includes('不在 Orca 新标签页中可选的代理里'), refused)
  } finally {
    await worker.deactivate()
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('without the orca CLI: built-in agents, and the commander starts on its default model', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orflow-'))
  process.env.ORFLOW_HOME = home
  process.env.ORFLOW_ORCA_CLI = path.join(home, 'no-such-orca')
  const host = hostWith(home)
  const worker = await mountWorker(main, { host })
  try {
    const cat = await worker.request('agents.catalog')
    assert.equal(cat.source, 'fallback')
    assert.ok(cat.agents.some((a) => a.id === 'claude'))
    assert.ok(cat.error?.includes('找不到 orca 命令'))
    const graphText = templateWith({ commander: { model: 'claude-sonnet-5-5' } })
    const { runId } = await worker.request('run.start', { goal: '加个功能', graphText })
    assert.equal(host.callsOf('agent.launch').length, 1)
    const { runs } = await worker.request('runs.list')
    const run = runs.find((r) => r.id === runId)!
    assert.equal(run.commanderTerminalId, 't-cmd')
    assert.ok(run.log.some((l) => l.level === 'warn' && l.text.includes('未生效')))
  } finally {
    await worker.deactivate()
    fs.rmSync(home, { recursive: true, force: true })
  }
})
