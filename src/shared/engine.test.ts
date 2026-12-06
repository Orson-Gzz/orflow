import { assert, test } from 'orca/testing'
import { applyDispatch, checkDispatch, checkMessage, createRun, decide, gateStatus, markDone, overview, type Run, setCondition } from './engine'
import { compilePlan, marker } from './compile'
import { type Graph, validateGraph } from './schema'
import { mergeGraph } from '../editor/sync'

// The dev-team example, trimmed: commander → planner → fork → fe/be (⇄) → join → reviewer →
// decision (否 → fixer → reviewer, loops ≤2) / (是 → approval).
function graph(): Graph {
  return {
    version: 1,
    id: 'flow_test',
    name: 'test',
    description: '',
    nodes: [
      { id: 'cmd', type: 'commander', name: '指挥官', description: '', agent: 'claude', x: 0, y: 0 },
      { id: 'planner', type: 'agent', name: '规划', description: '', agent: 'claude', role: '', output: '', workspace: 'current', x: 0, y: 0 },
      { id: 'fork', type: 'fork', name: '并行', description: '', x: 0, y: 0 },
      { id: 'fe', type: 'agent', name: '前端', description: '', agent: 'claude', role: '', output: '', workspace: 'new-child', x: 0, y: 0 },
      { id: 'be', type: 'agent', name: '后端', description: '', agent: 'codex', role: '', output: '', workspace: 'new-child', x: 0, y: 0 },
      { id: 'join', type: 'gate', preset: 'join', name: '汇合', description: '', mode: 'all', conditions: [], x: 0, y: 0 },
      { id: 'rev', type: 'agent', name: 'Reviewer', description: '', agent: 'claude', role: '', output: '', workspace: 'current', x: 0, y: 0 },
      { id: 'ok', type: 'decision', name: '通过？', description: '', question: '通过了吗', x: 0, y: 0 },
      { id: 'fix', type: 'agent', name: '返工', description: '', agent: 'claude', role: '', output: '', workspace: 'current', x: 0, y: 0 },
      { id: 'approve', type: 'gate', preset: 'approval', name: '审批', description: '', mode: 'all', conditions: [{ kind: 'human', label: '确认' }], x: 0, y: 0 },
      { id: 'ship', type: 'agent', name: '发布', description: '', agent: 'claude', role: '', output: '', workspace: 'current', x: 0, y: 0 }
    ],
    edges: [
      { id: 'e1', from: 'cmd', to: 'planner', kind: 'assign' },
      { id: 'e2', from: 'planner', to: 'fork', kind: 'assign' },
      { id: 'e3', from: 'fork', to: 'fe', kind: 'assign' },
      { id: 'e4', from: 'fork', to: 'be', kind: 'assign' },
      { id: 'e5', from: 'fe', to: 'be', kind: 'duplex' },
      { id: 'e6', from: 'fe', to: 'join', kind: 'assign' },
      { id: 'e7', from: 'be', to: 'join', kind: 'assign' },
      { id: 'e8', from: 'join', to: 'rev', kind: 'assign' },
      { id: 'e9', from: 'rev', to: 'ok', kind: 'assign' },
      { id: 'e10', from: 'ok', to: 'fix', kind: 'assign', branch: '否', loop: { max: 2 } },
      { id: 'e11', from: 'fix', to: 'rev', kind: 'assign', loop: { max: 2 } },
      { id: 'e12', from: 'ok', to: 'approve', kind: 'assign', branch: '是' },
      { id: 'e13', from: 'approve', to: 'ship', kind: 'assign' }
    ]
  }
}

let now = 1000
function fresh(): Run {
  return createRun({ id: 'r1', graph: graph(), goal: 'g', workspaceId: 'w', now: now++ })
}
function dispatch(run: Run, id: string, by: string | null = null): void {
  const v = checkDispatch(run, id, by)
  assert.ok(v.ok, `dispatch ${id}: ${v.ok ? '' : v.reason}`)
  if (v.ok) applyDispatch(run, id, v, now++)
}
function done(run: Run, id: string, ok = true): void {
  assert.equal(markDone(run, id, ok, undefined, now++), null)
}

test('the example graph validates clean', () => {
  const errors = validateGraph(graph()).filter((i) => i.level === 'error')
  assert.deepEqual(errors, [])
})

test('only the commander’s direct targets start ready', () => {
  const run = fresh()
  assert.deepEqual(overview(run).ready, ['planner'])
  const v = checkDispatch(run, 'fe', null)
  assert.ok(!v.ok && v.reason.includes('并行'), v.ok ? '' : v.reason)
})

test('fork fans out, join waits for both, a running node is not dispatched twice', () => {
  const run = fresh()
  dispatch(run, 'planner')
  assert.ok(!checkDispatch(run, 'planner', null).ok)
  done(run, 'planner')
  assert.deepEqual(overview(run).ready.sort(), ['be', 'fe'])
  dispatch(run, 'fe')
  dispatch(run, 'be')
  const twice = checkDispatch(run, 'fe', null)
  assert.ok(!twice.ok && twice.reason.includes('正在运行'))
  done(run, 'fe')
  const early = checkDispatch(run, 'rev', null)
  assert.ok(!early.ok && early.reason.includes('汇合'))
  done(run, 'be')
  assert.ok(gateStatus(run, 'join').satisfied)
  dispatch(run, 'rev')
})

test('a decision opens one branch; the loop is capped', () => {
  const run = fresh()
  for (const id of ['planner']) {
    dispatch(run, id)
    done(run, id)
  }
  dispatch(run, 'fe')
  dispatch(run, 'be')
  done(run, 'fe')
  done(run, 'be')
  dispatch(run, 'rev')
  assert.ok(decide(run, 'ok', '否', 'x', now++) !== null, 'cannot decide before the reviewer is done')
  done(run, 'rev')
  assert.ok(decide(run, 'ok', '也许', undefined, now++)?.includes('没有分支'))

  for (let round = 1; round <= 2; round++) {
    assert.equal(decide(run, 'ok', '否', undefined, now++), null)
    assert.ok(decide(run, 'ok', '是', undefined, now++)?.includes('已经'), 'one verdict per round')
    assert.ok(!checkDispatch(run, 'approve', null).ok)
    dispatch(run, 'fix')
    assert.equal(run.loops.e10, round)
    done(run, 'fix')
    dispatch(run, 'rev')
    assert.equal(run.loops.e11, round)
    done(run, 'rev')
  }
  assert.equal(decide(run, 'ok', '否', undefined, now++), null)
  const capped = checkDispatch(run, 'fix', null)
  assert.ok(!capped.ok && capped.reason.includes('跑满'), capped.ok ? '' : capped.reason)
})

test('the approval gate needs a person, then opens', () => {
  const run = fresh()
  dispatch(run, 'planner')
  done(run, 'planner')
  dispatch(run, 'fe')
  dispatch(run, 'be')
  done(run, 'fe')
  done(run, 'be')
  dispatch(run, 'rev')
  done(run, 'rev')
  assert.equal(decide(run, 'ok', '是', undefined, now++), null)
  const blocked = checkDispatch(run, 'ship', null)
  assert.ok(!blocked.ok && blocked.reason.includes('人工'))
  assert.equal(setCondition(run, 'approve', 0, { met: true, by: '用户' }, now++), null)
  dispatch(run, 'ship')
})

test('messages follow the arrows', () => {
  const run = fresh()
  assert.ok(checkMessage(run, 'fe', 'be').ok)
  assert.ok(checkMessage(run, 'be', 'fe').ok, 'duplex works both ways')
  assert.ok(checkMessage(run, 'rev', 'cmd').ok, 'anyone may talk to the commander')
  const reverse = checkMessage(run, 'rev', 'fe')
  assert.ok(!reverse.ok)
  assert.ok(!checkMessage(run, 'planner', 'fe').ok, 'no arrow between them')
})

test('a failed node can be retried without a new upstream result', () => {
  const run = fresh()
  dispatch(run, 'planner')
  done(run, 'planner', false)
  dispatch(run, 'planner')
})

test('the plan names every agent with its marker and command', () => {
  const plan = compilePlan({ graph: graph(), goal: '加个功能', runId: 'r1', cli: 'node ~/.orflow/orflow.mjs', planPath: '/tmp/p.md' })
  assert.ok(plan.includes(marker('r1', '<节点id>')))
  assert.ok(plan.includes('--agent codex'))
  assert.ok(plan.includes('--worktree new-child'))
  assert.ok(plan.includes('分支「否」'))
  assert.ok(plan.includes('循环'))
})

test('the plan passes a node\'s model and effort to worker-start', () => {
  const g = graph()
  Object.assign(g.nodes.find((n) => n.id === 'be')!, { model: 'gpt-6.2-sol', effort: 'high' })
  Object.assign(g.nodes.find((n) => n.id === 'fe')!, { effort: 'low' })
  const plan = compilePlan({ graph: g, goal: 'g', runId: 'r1', cli: 'orflow', planPath: '/tmp/p.md' })
  assert.ok(plan.includes('--agent codex --worktree new-child --name orflow-be --model gpt-6.2-sol --effort high'))
  assert.ok(plan.includes('模型：gpt-6.2-sol，推理强度：high'))
  // An effort without a model is never passed: --effort needs --model.
  assert.ok(!plan.includes('--effort low'))
})

test('agents Orca\'s new tab does not offer are flagged', () => {
  const g = graph()
  assert.deepEqual(validateGraph(g, { installedAgents: ['claude', 'codex'] }), [])
  const issues = validateGraph(g, { installedAgents: ['claude'] })
  assert.equal(issues.length, 1)
  assert.equal(issues[0]!.nodeId, 'be')
  assert.ok(issues[0]!.message.includes('不在 Orca 新标签页中可选的代理里'))
})

test('the editor merge keeps both sides’ node edits by id', () => {
  const base = graph()
  const outside = graph()
  outside.nodes.find((n) => n.id === 'fe')!.name = '前端（外部改）'
  const mine = graph()
  mine.nodes.find((n) => n.id === 'be')!.name = '后端（我改）'
  mine.nodes.push({ id: 'new', type: 'fork', name: 'n', description: '', x: 0, y: 0 })
  mine.edges = mine.edges.filter((e) => e.id !== 'e5')
  const merged = mergeGraph(base, outside, mine)
  assert.equal(merged.nodes.find((n) => n.id === 'fe')!.name, '前端（外部改）')
  assert.equal(merged.nodes.find((n) => n.id === 'be')!.name, '后端（我改）')
  assert.ok(merged.nodes.some((n) => n.id === 'new'))
  assert.ok(!merged.edges.some((e) => e.id === 'e5'))
})
