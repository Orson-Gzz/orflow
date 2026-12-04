// The run state machine: pure functions over a Run, no Orca or Node imports, so the worker,
// the panel and the tests all share it. Order is decided by a logical clock (`tick`), never by
// wall time, so two events in the same millisecond still compare.

import {
  backEdges,
  type Condition,
  DEFAULT_LOOP_MAX,
  displayName,
  type Edge,
  type FlowNode,
  type GateNode,
  type Graph,
  describeCondition,
  joinConditionsFor,
  nodeById
} from './schema'

export type NodeStatus = 'idle' | 'running' | 'done' | 'failed'
export type AgentState = 'working' | 'blocked' | 'waiting' | 'done'

export type NodeRun = {
  status: NodeStatus
  dispatches: number
  lastDispatchTick?: number
  doneTick?: number
  doneAt?: number
  startedAt?: number
  summary?: string
  terminalId?: string
  dispatchId?: string
  agentState?: AgentState
  agentStateAt?: number
}

export type CondRun = { met: boolean; tick?: number; at?: number; by?: string; note?: string; output?: string }
export type DecisionRecord = { branch: string; reason?: string; tick: number; at: number }
export type LogEntry = { at: number; level: 'info' | 'warn' | 'deny'; text: string }

export type Run = {
  id: string
  graph: Graph
  goal: string
  workspaceId: string
  workspaceName?: string
  workspacePath?: string
  startedAt: number
  endedAt?: number
  status: 'running' | 'done' | 'stopped'
  summary?: string
  clock: number
  commanderTerminalId?: string
  commanderState?: AgentState
  nodes: Record<string, NodeRun>
  gates: Record<string, CondRun[]>
  decisions: Record<string, DecisionRecord[]>
  loops: Record<string, number>
  log: LogEntry[]
  /** Messages for the commander, typed into its terminal once it is idle. */
  pendingNotes: string[]
}

export type Verdict = { ok: true; edgeId?: string; viaLoop?: boolean } | { ok: false; reason: string }

const LOG_LIMIT = 200

export function createRun(input: {
  id: string
  graph: Graph
  goal: string
  workspaceId: string
  workspaceName?: string
  workspacePath?: string
  now: number
}): Run {
  const nodes: Record<string, NodeRun> = {}
  const gates: Record<string, CondRun[]> = {}
  for (const n of input.graph.nodes) {
    nodes[n.id] = { status: 'idle', dispatches: 0 }
    if (n.type === 'gate') gates[n.id] = n.conditions.map(() => ({ met: false }))
  }
  const commander = input.graph.nodes.find((n) => n.type === 'commander')
  if (commander) nodes[commander.id] = { status: 'running', dispatches: 1, startedAt: input.now }
  return {
    id: input.id,
    graph: input.graph,
    goal: input.goal,
    workspaceId: input.workspaceId,
    workspaceName: input.workspaceName,
    workspacePath: input.workspacePath,
    startedAt: input.now,
    status: 'running',
    clock: 1,
    nodes,
    gates,
    decisions: {},
    loops: {},
    log: [{ at: input.now, level: 'info', text: `运行开始：${input.goal}` }],
    pendingNotes: []
  }
}

export function tick(run: Run): number {
  run.clock += 1
  return run.clock
}

export function log(run: Run, level: LogEntry['level'], text: string, now: number): void {
  run.log.push({ at: now, level, text })
  if (run.log.length > LOG_LIMIT) run.log.splice(0, run.log.length - LOG_LIMIT)
}

function nodeRun(run: Run, id: string): NodeRun {
  let r = run.nodes[id]
  if (!r) {
    r = { status: 'idle', dispatches: 0 }
    run.nodes[id] = r
  }
  return r
}

export function loopMax(edge: Edge): number {
  return edge.loop?.max ?? DEFAULT_LOOP_MAX
}

/** A gate's conditions; a join gate with none waits for every agent that feeds it. */
export function effectiveConditions(run: Run, gate: GateNode): Condition[] {
  if (gate.conditions.length > 0) return gate.conditions
  if (gate.preset === 'join') return joinConditionsFor(run.graph, gate.id)
  return []
}

/** Whether condition `i` of a gate holds, and the tick it started to. */
function conditionState(run: Run, gate: GateNode, c: Condition, i: number): { met: boolean; tick: number } {
  if (c.kind === 'node-done') {
    const r = run.nodes[c.nodeId]
    return r?.status === 'done' && r.doneTick !== undefined ? { met: true, tick: r.doneTick } : { met: false, tick: 0 }
  }
  const s = gate.conditions.length > 0 ? run.gates[gate.id]?.[i] : undefined
  return s?.met ? { met: true, tick: s.tick ?? 0 } : { met: false, tick: 0 }
}

export type GateStatus = { satisfied: boolean; tick: number | null; missing: string[]; met: string[] }

export function gateStatus(run: Run, gateId: string): GateStatus {
  const gate = nodeById(run.graph, gateId)
  if (!gate || gate.type !== 'gate') return { satisfied: false, tick: null, missing: ['不是关卡节点'], met: [] }
  const conds = effectiveConditions(run, gate)
  const missing: string[] = []
  const met: string[] = []
  let maxTick = 0
  let minMetTick = Number.POSITIVE_INFINITY
  conds.forEach((c, i) => {
    const s = conditionState(run, gate, c, i)
    if (s.met) {
      met.push(describeCondition(run.graph, c))
      maxTick = Math.max(maxTick, s.tick)
      minMetTick = Math.min(minMetTick, s.tick)
    } else missing.push(describeCondition(run.graph, c))
  })
  if (conds.length === 0) return { satisfied: true, tick: 1, missing, met }
  const satisfied = gate.mode === 'any' ? met.length > 0 : missing.length === 0
  if (!satisfied) return { satisfied: false, tick: null, missing, met }
  // all: satisfied once the last condition came true; any: once the first did.
  return { satisfied: true, tick: gate.mode === 'any' ? minMetTick : maxTick, missing, met }
}

/** The tick a node last produced output (and so opened its outgoing edges), or null. */
export function satisfiedTick(run: Run, nodeId: string, visiting = new Set<string>()): number | null {
  const node = nodeById(run.graph, nodeId)
  if (!node || visiting.has(nodeId)) return null
  visiting.add(nodeId)
  try {
    switch (node.type) {
      case 'commander':
        return 1
      case 'agent': {
        const r = run.nodes[nodeId]
        return r?.status === 'done' && r.doneTick !== undefined ? r.doneTick : null
      }
      case 'decision':
        return null // decisions open edges per branch: see edgeOpenTick
      case 'fork':
        return latestIncoming(run, nodeId, visiting)
      case 'gate': {
        const g = gateStatus(run, nodeId)
        if (!g.satisfied) return null
        const incoming = latestIncoming(run, nodeId, visiting)
        const hasIncoming = run.graph.edges.some((e) => e.to === nodeId && e.kind === 'assign')
        if (hasIncoming && incoming === null && effectiveConditions(run, node).length === 0) return null
        return Math.max(g.tick ?? 0, incoming ?? 0)
      }
    }
  } finally {
    visiting.delete(nodeId)
  }
}

function latestIncoming(run: Run, nodeId: string, visiting: Set<string>): number | null {
  let best: number | null = null
  for (const e of run.graph.edges) {
    if (e.to !== nodeId || e.kind !== 'assign') continue
    const t = edgeOpenTick(run, e, visiting)
    if (t !== null && (best === null || t > best)) best = t
  }
  return best
}

/** The tick an assign edge opened, or null while it is closed. */
export function edgeOpenTick(run: Run, edge: Edge, visiting = new Set<string>()): number | null {
  const from = nodeById(run.graph, edge.from)
  if (!from) return null
  if (from.type === 'decision') {
    const last = run.decisions[from.id]?.at(-1)
    return last && last.branch === edge.branch ? last.tick : null
  }
  return satisfiedTick(run, from.id, visiting)
}

/** Why an edge into `targetId` is not usable right now, for a deny message. */
function closedReason(run: Run, edge: Edge): string {
  const from = nodeById(run.graph, edge.from)
  if (!from) return '上游节点不存在'
  switch (from.type) {
    case 'agent': {
      const r = run.nodes[from.id]
      if (r?.status === 'running') return `等 ${displayName(from)} 完成（运行中）`
      if (r?.status === 'done') return `${displayName(from)} 自上次派活以来没有新的产出`
      return `等 ${displayName(from)} 完成`
    }
    case 'decision': {
      const last = run.decisions[from.id]?.at(-1)
      if (!last) return `判断「${displayName(from)}」还没有结论（用 orflow decide）`
      return `判断「${displayName(from)}」的结论是「${last.branch}」，不是「${edge.branch}」`
    }
    case 'gate': {
      const g = gateStatus(run, from.id)
      if (!g.satisfied) return `关卡「${displayName(from)}」还差：${g.missing.join('；')}`
      return `关卡「${displayName(from)}」的上游还没完成`
    }
    case 'fork':
      return `并行分发「${displayName(from)}」的上游还没完成`
    case 'commander':
      return '指挥官的这条箭头已经用过了'
  }
}

/**
 * May `dispatcherId` (a node id, or null when the caller is unknown) start `targetId` now?
 * An assign edge into the target must be open since the target was last dispatched; a loop
 * edge also needs budget left. A node with an assign edge to the target may also delegate to
 * it directly while it works.
 */
export function checkDispatch(run: Run, targetId: string, dispatcherId: string | null): Verdict {
  if (run.status !== 'running') return { ok: false, reason: `运行已${run.status === 'done' ? '结束' : '停止'}` }
  const target = nodeById(run.graph, targetId)
  if (!target) return { ok: false, reason: `图里没有节点 ${targetId}` }
  if (target.type !== 'agent') {
    return { ok: false, reason: `${displayName(target)} 是${target.type === 'gate' ? '关卡' : '控制'}节点，不能派活` }
  }
  const tr = nodeRun(run, targetId)
  if (tr.status === 'running') {
    return { ok: false, reason: `${displayName(target)} 正在运行，用 orca orchestration send 给它发消息，不要重复派活` }
  }
  const since = tr.status === 'failed' ? -1 : (tr.lastDispatchTick ?? -1)
  const incoming = run.graph.edges.filter((e) => e.to === targetId && e.kind === 'assign')
  if (incoming.length === 0) return { ok: false, reason: `没有任何箭头指向 ${displayName(target)}` }

  const back = new Set(backEdges(run.graph).map((e) => e.id))
  const reasons: string[] = []
  let loopCandidate: Edge | null = null
  for (const e of incoming) {
    const from = nodeById(run.graph, e.from)
    let open: number | null
    if (dispatcherId && e.from === dispatcherId && from?.type === 'agent') {
      // Direct delegation: the source may hand work to its target while it runs.
      const fr = run.nodes[e.from]
      open = fr?.status === 'running' ? (fr.lastDispatchTick ?? null) : edgeOpenTick(run, e)
    } else {
      open = edgeOpenTick(run, e)
    }
    if (open === null || open <= since) {
      reasons.push(closedReason(run, e))
      continue
    }
    if (e.loop || back.has(e.id)) {
      const used = run.loops[e.id] ?? 0
      if (used >= loopMax(e)) {
        reasons.push(`循环 ${displayName(from)} → ${displayName(target)} 已经跑满 ${loopMax(e)} 次`)
        continue
      }
      loopCandidate ??= e
      continue
    }
    return { ok: true, edgeId: e.id }
  }
  if (loopCandidate) return { ok: true, edgeId: loopCandidate.id, viaLoop: true }
  if (dispatcherId) {
    const d = nodeById(run.graph, dispatcherId)
    if (d && d.type === 'agent' && !incoming.some((e) => e.from === dispatcherId)) {
      reasons.unshift(`${displayName(d)} 没有指向 ${displayName(target)} 的单向箭头`)
    }
  }
  return { ok: false, reason: `现在不能派活给 ${displayName(target)}：${dedupe(reasons).join('；')}` }
}

function dedupe(list: string[]): string[] {
  return [...new Set(list)]
}

export function applyDispatch(
  run: Run,
  targetId: string,
  verdict: Extract<Verdict, { ok: true }>,
  now: number,
  extra: { terminalId?: string; dispatchId?: string } = {}
): void {
  const r = nodeRun(run, targetId)
  r.status = 'running'
  r.dispatches += 1
  r.lastDispatchTick = tick(run)
  r.startedAt = now
  r.summary = undefined
  if (extra.terminalId) r.terminalId = extra.terminalId
  if (extra.dispatchId) r.dispatchId = extra.dispatchId
  if (verdict.viaLoop && verdict.edgeId) {
    run.loops[verdict.edgeId] = (run.loops[verdict.edgeId] ?? 0) + 1
    const e = run.graph.edges.find((x) => x.id === verdict.edgeId)
    log(run, 'info', `循环第 ${run.loops[verdict.edgeId]} / ${e ? loopMax(e) : '?'} 轮：${displayName(nodeById(run.graph, targetId))}`, now)
  } else {
    log(run, 'info', `派活：${displayName(nodeById(run.graph, targetId))}`, now)
  }
}

export function markDone(run: Run, nodeId: string, ok: boolean, summary: string | undefined, now: number): string | null {
  const node = nodeById(run.graph, nodeId)
  if (!node) return `图里没有节点 ${nodeId}`
  if (node.type !== 'agent') return `${displayName(node)} 不是 Agent 节点`
  const r = nodeRun(run, nodeId)
  const status: NodeStatus = ok ? 'done' : 'failed'
  if (r.status === status && (r.doneTick ?? 0) > (r.lastDispatchTick ?? 0)) {
    // Already reported for this dispatch (the worker's worker_done, then the commander's done).
    if (summary) r.summary = summary.slice(0, 4000)
    return null
  }
  if (r.status === 'idle') return `${displayName(node)} 还没有被派过活`
  r.status = status
  r.doneTick = tick(run)
  r.doneAt = now
  if (summary) r.summary = summary.slice(0, 4000)
  log(run, ok ? 'info' : 'warn', `${displayName(node)} ${ok ? '完成' : '失败'}${summary ? `：${summary.slice(0, 120)}` : ''}`, now)
  return null
}

export function decide(run: Run, nodeId: string, branch: string, reason: string | undefined, now: number): string | null {
  const node = nodeById(run.graph, nodeId)
  if (!node || node.type !== 'decision') return `${nodeId} 不是判断节点`
  const branches = run.graph.edges.filter((e) => e.from === nodeId && e.kind === 'assign').map((e) => e.branch ?? '')
  if (!branches.includes(branch)) return `判断「${displayName(node)}」没有分支「${branch}」，可选：${branches.join(' / ')}`
  const upstream = latestIncoming(run, nodeId, new Set())
  if (upstream === null) return `判断「${displayName(node)}」的上游还没完成，现在还不能下结论`
  const list = (run.decisions[nodeId] ??= [])
  const last = list.at(-1)
  if (last && last.tick > upstream) return `判断「${displayName(node)}」已经对这一轮结果下过结论（${last.branch}）`
  list.push({ branch, reason, tick: tick(run), at: now })
  log(run, 'info', `判断「${displayName(node)}」→ ${branch}${reason ? `（${reason}）` : ''}`, now)
  return null
}

export function setCondition(
  run: Run,
  gateId: string,
  index: number,
  update: { met: boolean; by: string; note?: string; output?: string },
  now: number
): string | null {
  const gate = nodeById(run.graph, gateId)
  if (!gate || gate.type !== 'gate') return `${gateId} 不是关卡节点`
  const c = gate.conditions[index]
  if (!c) return `关卡「${displayName(gate)}」没有第 ${index} 个条件`
  if (c.kind === 'node-done') return '「节点完成」条件由插件自动判断'
  const list = (run.gates[gateId] ??= gate.conditions.map(() => ({ met: false })))
  const was = list[index]?.met
  list[index] = {
    met: update.met,
    tick: update.met ? tick(run) : undefined,
    at: now,
    by: update.by,
    note: update.note,
    output: update.output
  }
  if (was !== update.met || update.note) {
    log(run, update.met ? 'info' : 'warn', `关卡「${displayName(gate)}」${describeCondition(run.graph, c)}：${update.met ? '满足' : '未满足'}（${update.by}${update.note ? `：${update.note}` : ''}）`, now)
  }
  return null
}

/** May node `fromId` message node `toId` mid-work? Commander and replies to it are always fine. */
export function checkMessage(run: Run, fromId: string, toId: string): Verdict {
  const from = nodeById(run.graph, fromId)
  const to = nodeById(run.graph, toId)
  if (!from || !to) return { ok: true }
  if (from.type === 'commander' || to.type === 'commander') return { ok: true }
  const edge = run.graph.edges.find(
    (e) =>
      (e.from === fromId && e.to === toId) ||
      (e.kind === 'duplex' && e.from === toId && e.to === fromId)
  )
  if (edge) return { ok: true, edgeId: edge.id }
  const reverse = run.graph.edges.some((e) => e.kind === 'assign' && e.from === toId && e.to === fromId)
  return {
    ok: false,
    reason: reverse
      ? `${displayName(from)} → ${displayName(to)} 是单向箭头的反方向：只能 ${displayName(to)} 给 ${displayName(from)} 布置任务。有问题请发给指挥官。`
      : `${displayName(from)} 和 ${displayName(to)} 之间没有箭头，不能直接通信。请发给指挥官转达。`
  }
}

export function finish(run: Run, status: 'done' | 'stopped', summary: string | undefined, now: number): void {
  run.status = status
  run.endedAt = now
  if (summary) run.summary = summary
  log(run, status === 'done' ? 'info' : 'warn', status === 'done' ? `运行结束${summary ? `：${summary}` : ''}` : '运行已停止', now)
}

/** Which agent nodes could be dispatched right now, and which gates still wait. */
export function overview(run: Run): {
  ready: string[]
  blocked: { nodeId: string; reason: string }[]
  gates: { gateId: string; status: GateStatus }[]
  pendingDecisions: string[]
} {
  const ready: string[] = []
  const blocked: { nodeId: string; reason: string }[] = []
  for (const n of run.graph.nodes) {
    if (n.type !== 'agent') continue
    const r = run.nodes[n.id]
    if (r?.status === 'running') continue
    const v = checkDispatch(run, n.id, null)
    if (v.ok) ready.push(n.id)
    else if (r?.status !== 'done') blocked.push({ nodeId: n.id, reason: v.reason })
  }
  const gates = run.graph.nodes
    .filter((n): n is GateNode => n.type === 'gate')
    .map((g) => ({ gateId: g.id, status: gateStatus(run, g.id) }))
  const pendingDecisions = run.graph.nodes
    .filter((n) => n.type === 'decision')
    .filter((n) => {
      const upstream = latestIncoming(run, n.id, new Set())
      const last = run.decisions[n.id]?.at(-1)
      return upstream !== null && (!last || last.tick < upstream)
    })
    .map((n) => n.id)
  return { ready, blocked, gates, pendingDecisions }
}

export function statusText(run: Run): string {
  const g = run.graph
  const lines: string[] = []
  lines.push(`运行 ${run.id}：${run.status}　目标：${run.goal}`)
  lines.push('')
  lines.push('节点：')
  for (const n of g.nodes) {
    const r = run.nodes[n.id]
    if (n.type === 'agent') {
      const extra = [
        r?.dispatches ? `派过 ${r.dispatches} 次` : '',
        r?.dispatchId ? `dispatch:${r.dispatchId}` : '',
        r?.agentState ? `终端状态 ${r.agentState}` : ''
      ]
        .filter(Boolean)
        .join('，')
      lines.push(`- [${r?.status ?? 'idle'}] ${displayName(n)} (${n.id})${extra ? `　${extra}` : ''}`)
    }
  }
  const o = overview(run)
  lines.push('')
  lines.push(`现在可以派活：${o.ready.length ? o.ready.map((id) => `${displayName(nodeById(g, id))} (${id})`).join('、') : '无'}`)
  for (const b of o.blocked) lines.push(`- 暂不可派 ${displayName(nodeById(g, b.nodeId))}：${b.reason}`)
  if (o.pendingDecisions.length) {
    lines.push('')
    lines.push('等你下结论的判断：')
    for (const id of o.pendingDecisions) {
      const n = nodeById(g, id) as FlowNode & { question?: string }
      const branches = g.edges.filter((e) => e.from === id).map((e) => e.branch).join(' / ')
      lines.push(`- ${displayName(n)} (${id})：${n.question ?? ''}　分支：${branches}`)
    }
  }
  if (o.gates.length) {
    lines.push('')
    lines.push('关卡：')
    for (const { gateId, status } of o.gates) {
      lines.push(`- ${displayName(nodeById(g, gateId))} (${gateId})：${status.satisfied ? '已满足' : `还差 ${status.missing.join('；')}`}`)
    }
  }
  const loops = g.edges.filter((e) => e.loop)
  if (loops.length) {
    lines.push('')
    lines.push('循环：')
    for (const e of loops) {
      lines.push(`- ${displayName(nodeById(g, e.from))} → ${displayName(nodeById(g, e.to))}：已用 ${run.loops[e.id] ?? 0} / ${loopMax(e)}${e.loop?.exitWhen ? `，退出条件：${e.loop.exitWhen}` : ''}`)
    }
  }
  return lines.join('\n')
}
