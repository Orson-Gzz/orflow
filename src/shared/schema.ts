// The .orflow graph format, shared by the editor, the panel and the worker.
// Pure TypeScript: no Orca or Node imports, so every surface can load it.

/** Fallback only, for when Orca cannot tell which agents its new-tab menu offers. */
export const AGENT_IDS = [
  'claude',
  'codex',
  'cursor',
  'opencode',
  'antigravity',
  'muse',
  'zcode',
  'pi'
] as const

export type NodeType = 'commander' | 'agent' | 'decision' | 'gate' | 'fork'
export type EdgeKind = 'assign' | 'duplex'
export type WorkspaceMode = 'current' | 'new-child'

export type Condition =
  | { kind: 'node-done'; nodeId: string }
  | { kind: 'human'; label: string }
  | { kind: 'command'; cmd: string; cwd?: string }
  | { kind: 'evidence'; label: string }

export type NodeBase = {
  id: string
  type: NodeType
  name: string
  /** Hand-written description of what this node is for. */
  description: string
  x: number
  y: number
}

export type CommanderNode = NodeBase & {
  type: 'commander'
  agent: string
  /** Provider model id from `orca agent models`; empty means the agent's own default. */
  model?: string
  /** Reasoning effort for `model`; only used together with a model. */
  effort?: string
  instructions?: string
}

export type AgentNode = NodeBase & {
  type: 'agent'
  /** Empty until assigned: a node can be drawn first and given an agent later. */
  agent?: string
  model?: string
  effort?: string
  role: string
  output: string
  workspace: WorkspaceMode
}

export type DecisionNode = NodeBase & { type: 'decision'; question: string }

export type GateNode = NodeBase & {
  type: 'gate'
  mode: 'all' | 'any'
  conditions: Condition[]
  /** Only decides the icon and label in the editor. */
  preset?: 'gate' | 'approval' | 'join'
}

export type ForkNode = NodeBase & { type: 'fork' }

export type FlowNode = CommanderNode | AgentNode | DecisionNode | GateNode | ForkNode

export type LoopSpec = { max: number; exitWhen?: string }

export type Edge = {
  id: string
  from: string
  to: string
  kind: EdgeKind
  label?: string
  /** On edges leaving a decision node: the answer that takes this edge, e.g. "是" / "否". */
  branch?: string
  /** Marks a back edge that closes a loop; `max` caps how often it may be taken. */
  loop?: LoopSpec
}

export type Graph = {
  version: 1
  id: string
  name: string
  description: string
  nodes: FlowNode[]
  edges: Edge[]
  viewport?: { x: number; y: number; zoom: number }
}

export const DEFAULT_LOOP_MAX = 3

export function newId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `${prefix}_${rand}`
}

export function emptyGraph(): Graph {
  return {
    version: 1,
    id: newId('flow'),
    name: '新流程',
    description: '',
    nodes: [
      {
        id: 'commander',
        type: 'commander',
        name: '指挥官',
        description: '统筹全局：拆解目标、按图派活、汇总结果。',
        agent: 'claude',
        x: 80,
        y: 200
      }
    ],
    edges: []
  }
}

export const NODE_META: Record<NodeType, { label: string; icon: string; color: string }> = {
  commander: { label: '指挥官', icon: '★', color: '#d97706' },
  agent: { label: 'Agent', icon: '◉', color: '#2563eb' },
  decision: { label: '判断', icon: '◆', color: '#9333ea' },
  gate: { label: '关卡', icon: '⛩', color: '#dc2626' },
  fork: { label: '并行分发', icon: '⑂', color: '#059669' }
}

export function gateLabel(node: GateNode): string {
  if (node.preset === 'approval') return '人工审批'
  if (node.preset === 'join') return '汇合'
  return '关卡'
}

export function makeNode(type: NodeType, x: number, y: number, preset?: GateNode['preset']): FlowNode {
  const base = { id: newId(type), name: '', description: '', x, y }
  switch (type) {
    case 'commander':
      return { ...base, type, name: '指挥官', agent: 'claude' }
    case 'agent':
      return { ...base, type, name: '新 Agent', role: '', output: '', workspace: 'current' }
    case 'decision':
      return { ...base, type, name: '判断', question: '' }
    case 'fork':
      return { ...base, type, name: '并行分发' }
    case 'gate':
      if (preset === 'approval') {
        return {
          ...base,
          type,
          preset,
          name: '人工审批',
          mode: 'all',
          conditions: [{ kind: 'human', label: '人工确认可以继续' }]
        }
      }
      if (preset === 'join') {
        return { ...base, type, preset, name: '汇合', mode: 'all', conditions: [] }
      }
      return { ...base, type, preset: 'gate', name: '关卡', mode: 'all', conditions: [] }
  }
}

/** Parses a .orflow file. Throws with a readable message when the text is not a graph. */
export function parseGraph(text: string): Graph {
  if (text.trim() === '') return emptyGraph()
  const raw = JSON.parse(text) as Partial<Graph>
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) {
    throw new Error('不是 orflow 文件：缺少 nodes / edges')
  }
  return {
    version: 1,
    id: typeof raw.id === 'string' && raw.id ? raw.id : newId('flow'),
    name: typeof raw.name === 'string' ? raw.name : '未命名流程',
    description: typeof raw.description === 'string' ? raw.description : '',
    nodes: raw.nodes as FlowNode[],
    edges: raw.edges as Edge[],
    viewport: raw.viewport
  }
}

export function serializeGraph(graph: Graph): string {
  return `${JSON.stringify(graph, null, 2)}\n`
}

export function nodeById(graph: Graph, id: string): FlowNode | undefined {
  return graph.nodes.find((n) => n.id === id)
}

export function commanderOf(graph: Graph): CommanderNode | undefined {
  return graph.nodes.find((n): n is CommanderNode => n.type === 'commander')
}

export function displayName(node: FlowNode | undefined): string {
  if (!node) return '?'
  return node.name.trim() || NODE_META[node.type].label
}

export type Issue = { level: 'error' | 'warning'; message: string; nodeId?: string; edgeId?: string }

/** Back edges of a DFS from the commander: each closes a cycle and so must be a loop edge. */
export function backEdges(graph: Graph): Edge[] {
  const out = new Map<string, Edge[]>()
  for (const e of graph.edges) {
    if (e.kind !== 'assign') continue
    const list = out.get(e.from) ?? []
    list.push(e)
    out.set(e.from, list)
  }
  const state = new Map<string, 'open' | 'closed'>()
  const back: Edge[] = []
  const visit = (id: string): void => {
    state.set(id, 'open')
    for (const e of out.get(id) ?? []) {
      const s = state.get(e.to)
      if (s === 'open') back.push(e)
      else if (s === undefined) visit(e.to)
    }
    state.set(id, 'closed')
  }
  const start = commanderOf(graph)
  if (start) visit(start.id)
  for (const n of graph.nodes) if (!state.has(n.id)) visit(n.id)
  return back
}

export type ValidateOptions = {
  /** Agent ids Orca's new-tab menu offers; when given, nodes naming any other agent get a warning. */
  installedAgents?: readonly string[]
}

export function validateGraph(graph: Graph, opts: ValidateOptions = {}): Issue[] {
  const issues: Issue[] = []
  const installed = opts.installedAgents ? new Set(opts.installedAgents) : null
  const ids = new Set<string>()
  for (const n of graph.nodes) {
    if (ids.has(n.id)) issues.push({ level: 'error', message: `节点 id 重复：${n.id}`, nodeId: n.id })
    ids.add(n.id)
  }
  const commanders = graph.nodes.filter((n) => n.type === 'commander')
  if (commanders.length === 0) issues.push({ level: 'error', message: '需要一个指挥官节点' })
  if (commanders.length > 1) {
    for (const c of commanders.slice(1)) {
      issues.push({ level: 'error', message: '只能有一个指挥官节点', nodeId: c.id })
    }
  }

  for (const e of graph.edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) {
      issues.push({ level: 'error', message: '箭头连到了不存在的节点', edgeId: e.id })
    }
    if (e.from === e.to) issues.push({ level: 'error', message: '箭头不能连回自己', edgeId: e.id })
    if (e.loop && (!Number.isInteger(e.loop.max) || e.loop.max < 1)) {
      issues.push({ level: 'error', message: '循环上限必须是正整数', edgeId: e.id })
    }
    const from = nodeById(graph, e.from)
    const to = nodeById(graph, e.to)
    if (e.kind === 'duplex' && (from?.type !== 'agent' && from?.type !== 'commander')) {
      issues.push({ level: 'error', message: '双向箭头只能连在 Agent / 指挥官之间', edgeId: e.id })
    }
    if (e.kind === 'duplex' && (to?.type !== 'agent' && to?.type !== 'commander')) {
      issues.push({ level: 'error', message: '双向箭头只能连在 Agent / 指挥官之间', edgeId: e.id })
    }
    if (to?.type === 'commander' && e.kind === 'assign') {
      issues.push({ level: 'error', message: '不能给指挥官派活（回报是自动的）', edgeId: e.id })
    }
  }

  for (const e of backEdges(graph)) {
    if (!e.loop) {
      issues.push({
        level: 'warning',
        message: `回边 ${displayName(nodeById(graph, e.from))} → ${displayName(nodeById(graph, e.to))} 没有设置循环上限，运行时按 ${DEFAULT_LOOP_MAX} 次处理`,
        edgeId: e.id
      })
    }
  }

  // Reachability over assign edges from the commander.
  const commander = commanders[0]
  if (commander) {
    const seen = new Set([commander.id])
    const queue = [commander.id]
    while (queue.length) {
      const id = queue.shift()!
      for (const e of graph.edges) {
        if (e.kind === 'assign' && e.from === id && !seen.has(e.to)) {
          seen.add(e.to)
          queue.push(e.to)
        }
      }
    }
    for (const n of graph.nodes) {
      if (!seen.has(n.id)) {
        issues.push({ level: 'warning', message: `${displayName(n)} 从指挥官出发走不到（不会被派活）`, nodeId: n.id })
      }
    }
  }

  for (const n of graph.nodes) {
    const outs = graph.edges.filter((e) => e.from === n.id && e.kind === 'assign')
    if ((n.type === 'agent' || n.type === 'commander') && n.agent && installed && !installed.has(n.agent)) {
      issues.push({ level: 'warning', message: `${displayName(n)} 的代理 ${n.agent} 不在 Orca 新标签页中可选的代理里`, nodeId: n.id })
    }
    if (n.type === 'agent') {
      if (!n.agent) issues.push({ level: 'warning', message: `${displayName(n)} 还没有指定代理`, nodeId: n.id })
      if (!n.name.trim()) issues.push({ level: 'warning', message: '有 Agent 节点没有名称', nodeId: n.id })
    }
    if (n.type === 'decision') {
      if (!n.question.trim()) issues.push({ level: 'warning', message: `${displayName(n)} 没写判断问题`, nodeId: n.id })
      if (outs.length < 2) issues.push({ level: 'warning', message: `${displayName(n)} 应该至少有两条出边`, nodeId: n.id })
      const branches = new Set<string>()
      for (const e of outs) {
        if (!e.branch?.trim()) {
          issues.push({ level: 'error', message: `${displayName(n)} 的出边要标分支（如 是/否）`, edgeId: e.id })
        } else if (branches.has(e.branch)) {
          issues.push({ level: 'error', message: `${displayName(n)} 有重复分支「${e.branch}」`, edgeId: e.id })
        } else branches.add(e.branch)
      }
    }
    if (n.type === 'gate') {
      if (n.conditions.length === 0 && n.preset !== 'join') {
        issues.push({ level: 'warning', message: `${displayName(n)} 没有条件，等于直接放行`, nodeId: n.id })
      }
      for (const c of n.conditions) {
        if (c.kind === 'node-done' && !ids.has(c.nodeId)) {
          issues.push({ level: 'error', message: `${displayName(n)} 的条件指向了不存在的节点`, nodeId: n.id })
        }
        if (c.kind === 'command' && !c.cmd.trim()) {
          issues.push({ level: 'error', message: `${displayName(n)} 有空的命令条件`, nodeId: n.id })
        }
      }
    }
    if (n.type === 'fork' && outs.length < 2) {
      issues.push({ level: 'warning', message: `${displayName(n)} 应该至少分出两条`, nodeId: n.id })
    }
  }
  return issues
}

/** For a join gate: what its node-done conditions are, from the agents that feed into it. */
export function joinConditionsFor(graph: Graph, gateId: string): Condition[] {
  return graph.edges
    .filter((e) => e.to === gateId && e.kind === 'assign')
    .map((e) => nodeById(graph, e.from))
    .filter((n): n is AgentNode => n?.type === 'agent')
    .map((n) => ({ kind: 'node-done' as const, nodeId: n.id }))
}

export function describeCondition(graph: Graph, c: Condition): string {
  switch (c.kind) {
    case 'node-done':
      return `${displayName(nodeById(graph, c.nodeId))} 完成`
    case 'human':
      return `人工：${c.label || '确认'}`
    case 'command':
      return `命令通过：${c.cmd}`
    case 'evidence':
      return `证据：${c.label}`
  }
}
