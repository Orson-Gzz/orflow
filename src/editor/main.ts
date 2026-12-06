// The .orflow canvas: drag nodes, draw arrows from a node's port, edit everything in the
// inspector, see a run's live status, and start a run. Plain DOM + SVG, no libraries.
import type { AgentOption, ModelOption } from '../protocol'
import type { Run } from '../shared/engine'
import {
  AGENT_IDS,
  type CommanderNode,
  type Condition,
  displayName,
  type Edge,
  type EdgeKind,
  type FlowNode,
  type GateNode,
  gateLabel,
  type Graph,
  type Issue,
  makeNode,
  newId,
  NODE_META,
  nodeById,
  type NodeType,
  validateGraph
} from '../shared/schema'
import { CSS } from './style'
import { type Doc, start } from './sync'

// ---------- DOM scaffold ----------------------------------------------------------------------
const style = document.createElement('style')
style.textContent = CSS
document.head.append(style)

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | number | undefined> = {},
  ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue
    if (k === 'class') e.className = String(v)
    else if (k === 'text') e.textContent = String(v)
    else e.setAttribute(k, v === true ? '' : String(v))
  }
  for (const c of children) if (c !== null && c !== undefined) e.append(c)
  return e
}
const SVG_NS = 'http://www.w3.org/2000/svg'
function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const e = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v))
  return e
}

const app = el('div', { id: 'app' })
const toolbar = el('div', { class: 'toolbar' })
const banner = el('div', { class: 'banner', style: 'display:none' })
const main = el('div', { class: 'main' })
const canvas = el('div', { class: 'canvas', tabindex: 0 })
const world = el('div', { class: 'world' })
// A big SVG offset by OFF so edges anywhere in the world stay hit-testable.
const OFF = 20000
const edgeSvg = svg('svg', { class: 'edges', width: OFF * 2, height: OFF * 2 })
edgeSvg.style.left = `${-OFF}px`
edgeSvg.style.top = `${-OFF}px`
const edgeLayer = svg('g', { transform: `translate(${OFF},${OFF})` })
edgeSvg.append(edgeLayer)
const nodeLayer = el('div')
const hint = el('div', { class: 'hint', text: '双击空白处添加 Agent · 从节点右侧圆点拖出箭头 · 拖动空白处平移 · ⌘/Ctrl+滚轮缩放 · Delete 删除 · ⌘Z 撤销' })
const inspector = el('div', { class: 'inspector' })
const issuesBox = el('div', { class: 'issues' })
world.append(edgeSvg, nodeLayer)
canvas.append(world, hint)
main.append(canvas, inspector)
app.append(toolbar, banner, main, issuesBox)
document.body.append(app)

const defs = svg('defs')
for (const [id, color] of [['arrow', 'var(--orca-muted-foreground)'], ['arrow-duplex', '#059669'], ['arrow-loop', '#9333ea'], ['arrow-sel', 'var(--orca-ring)']] as const) {
  const m = svg('marker', { id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 8, markerHeight: 8, orient: 'auto-start-reverse' })
  const p = svg('path', { d: 'M0,0 L10,5 L0,10 z' })
  p.setAttribute('style', `fill:${color}`)
  m.append(p)
  defs.append(m)
}
edgeSvg.append(defs)

// ---------- state ---------------------------------------------------------------------------------
type Selection = { kind: 'node' | 'edge'; id: string } | null

const session = await start()
let doc: Doc = session.value
let graph: Graph | null = doc.graph
let selection: Selection = null
let newEdgeKind: EdgeKind = 'assign'
let view = { x: 40, y: 40, zoom: 1 }
let run: Run | null = null
let issues: Issue[] = []
const undoStack: string[] = []
const redoStack: string[] = []
const sizes = new Map<string, { w: number; h: number }>()

/** The agents Orca's new-tab menu offers; null until the worker answers. */
type AgentCatalog = { agents: AgentOption[]; source: 'orca' | 'fallback'; error?: string }
let catalog: AgentCatalog | null = null
/** Each agent's models, as Orca's new tab lists them; a promise while loading. */
type ModelList = { models: ModelOption[]; error?: string }
const modelLists = new Map<string, ModelList | Promise<ModelList>>()

function validate(): Issue[] {
  if (!graph) return []
  return validateGraph(graph, catalog?.source === 'orca' ? { installedAgents: catalog.agents.map((a) => a.id) } : {})
}

function ensureId(): void {
  if (graph && (!graph.id || graph.id === 'template')) {
    graph.id = newId('flow')
    commitSilently()
  }
}

/** Sends the graph to Orca without an undo step. */
function commitSilently(): void {
  if (!graph || session.readOnly) return
  doc = { graph, error: null, text: '' }
  session.change({ graph: structuredClone(graph), error: null, text: '' })
}

/** Remembers the graph before a change, for undo. */
function snapshot(): void {
  if (!graph) return
  undoStack.push(JSON.stringify(graph))
  if (undoStack.length > 100) undoStack.shift()
  redoStack.length = 0
}

function commit(): void {
  commitSilently()
  issues = validate()
  renderIssues()
  renderToolbarStatus()
}

function undo(): void {
  const prev = undoStack.pop()
  if (!prev || !graph) return
  redoStack.push(JSON.stringify(graph))
  graph = JSON.parse(prev) as Graph
  if (selection && !(selection.kind === 'node' ? nodeById(graph, selection.id) : graph.edges.find((e) => e.id === selection!.id))) selection = null
  commit()
  renderAll()
}
function redo(): void {
  const next = redoStack.pop()
  if (!next || !graph) return
  undoStack.push(JSON.stringify(graph))
  graph = JSON.parse(next) as Graph
  commit()
  renderAll()
}

session.onReplace((value) => {
  doc = value
  graph = value.graph
  if (graph && selection && !(selection.kind === 'node' ? nodeById(graph, selection.id) : graph.edges.find((e) => e.id === selection!.id))) {
    selection = null
  }
  issues = validate()
  renderAll()
  void loadRun()
})

// ---------- geometry ------------------------------------------------------------------------------
function applyView(): void {
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`
}

function toWorld(clientX: number, clientY: number): { x: number; y: number } {
  const r = canvas.getBoundingClientRect()
  return { x: (clientX - r.left - view.x) / view.zoom, y: (clientY - r.top - view.y) / view.zoom }
}

function center(n: FlowNode): { x: number; y: number; w: number; h: number } {
  const s = sizes.get(n.id) ?? { w: 190, h: 70 }
  return { x: n.x + s.w / 2, y: n.y + s.h / 2, w: s.w, h: s.h }
}

/** Where a ray from a box's centre towards (tx, ty) leaves the box. */
function boxExit(c: { x: number; y: number; w: number; h: number }, tx: number, ty: number, pad = 4): { x: number; y: number } {
  const dx = tx - c.x
  const dy = ty - c.y
  if (dx === 0 && dy === 0) return { x: c.x, y: c.y }
  const sx = dx === 0 ? Infinity : (c.w / 2 + pad) / Math.abs(dx)
  const sy = dy === 0 ? Infinity : (c.h / 2 + pad) / Math.abs(dy)
  const s = Math.min(sx, sy)
  return { x: c.x + dx * s, y: c.y + dy * s }
}

function fitView(): void {
  if (!graph || graph.nodes.length === 0) return
  const r = canvas.getBoundingClientRect()
  const xs = graph.nodes.map((n) => n.x)
  const ys = graph.nodes.map((n) => n.y)
  const minX = Math.min(...xs) - 40
  const minY = Math.min(...ys) - 40
  const maxX = Math.max(...graph.nodes.map((n) => n.x + (sizes.get(n.id)?.w ?? 190))) + 40
  const maxY = Math.max(...graph.nodes.map((n) => n.y + (sizes.get(n.id)?.h ?? 80))) + 40
  const zoom = Math.max(0.3, Math.min(1.2, Math.min(r.width / (maxX - minX), r.height / (maxY - minY))))
  view = { zoom, x: (r.width - (maxX - minX) * zoom) / 2 - minX * zoom, y: (r.height - (maxY - minY) * zoom) / 2 - minY * zoom }
  applyView()
}

// ---------- rendering -----------------------------------------------------------------------------
function nodeStatus(n: FlowNode): { text: string; cls: string } | null {
  if (!run) return null
  const r = run.nodes[n.id]
  if (n.type === 'gate' || n.type === 'decision' || n.type === 'fork') {
    if (n.type === 'decision') {
      const last = run.decisions[n.id]?.at(-1)
      return last ? { text: `→ ${last.branch}`, cls: 'done' } : null
    }
    return null
  }
  if (!r) return null
  if (r.agentState === 'blocked' || r.agentState === 'waiting') return { text: '需要人工', cls: 'wait' }
  switch (r.status) {
    case 'running':
      return { text: r.dispatches > 1 ? `运行中 ×${r.dispatches}` : '运行中', cls: 'running' }
    case 'done':
      return { text: r.dispatches > 1 ? `完成 ×${r.dispatches}` : '完成', cls: 'done' }
    case 'failed':
      return { text: '失败', cls: 'failed' }
    default:
      return null
  }
}

function renderNodes(): void {
  nodeLayer.textContent = ''
  if (!graph) return
  const flagged = new Set(issues.map((i) => i.nodeId).filter(Boolean))
  for (const n of graph.nodes) {
    const meta = NODE_META[n.type]
    const kind = n.type === 'gate' ? gateLabel(n) : meta.label
    const card = el(
      'div',
      { class: `node ${n.type}${selection?.kind === 'node' && selection.id === n.id ? ' sel' : ''}${flagged.has(n.id) ? ' issue' : ''}`, 'data-id': n.id },
      el('div', { class: 'title' }, el('span', { text: meta.icon }), el('span', { class: 'name', text: displayName(n) }), el('span', { class: 'kind', text: kind }))
    )
    card.style.left = `${n.x}px`
    card.style.top = `${n.y}px`
    card.style.borderLeftColor = meta.color
    if (n.type === 'agent' || n.type === 'commander') {
      const extra = n.type === 'agent' && n.workspace === 'new-child' ? ' · 独立 worktree' : ''
      card.append(el('div', { class: `agent${n.agent ? '' : ' missing'}`, text: n.agent ? `代理：${agentSummary(n)}${extra}` : '代理：未指定' }))
    }
    if (n.type === 'decision' && n.question) card.append(el('div', { class: 'desc', text: `？${n.question}` }))
    if (n.type === 'gate') {
      const count = n.conditions.length
      card.append(el('div', { class: 'agent', text: count ? `${count} 个条件 · ${n.mode === 'all' ? '全部满足' : '任一满足'}` : n.preset === 'join' ? '等所有上游完成' : '无条件' }))
    }
    if (n.description.trim()) card.append(el('div', { class: 'desc', text: n.description }))
    const st = nodeStatus(n)
    if (st) card.append(el('div', { class: `status ${st.cls}`, text: st.text }))
    card.append(el('div', { class: 'port', 'data-port': n.id, title: '拖出箭头' }))
    nodeLayer.append(card)
  }
  for (const card of Array.from(nodeLayer.querySelectorAll<HTMLElement>('.node'))) {
    sizes.set(card.dataset.id!, { w: card.offsetWidth, h: card.offsetHeight })
  }
}

function edgeGeometry(e: Edge): { d: string; mid: { x: number; y: number } } | null {
  if (!graph) return null
  const a = nodeById(graph, e.from)
  const b = nodeById(graph, e.to)
  if (!a || !b) return null
  const ca = center(a)
  const cb = center(b)
  // Bend when another edge joins the same pair, or for loops, so they never overlap.
  const twins = graph.edges.filter((x) => (x.from === e.from && x.to === e.to) || (x.from === e.to && x.to === e.from))
  let bend = 0
  if (twins.length > 1) bend = (twins.indexOf(e) - (twins.length - 1) / 2) * 50 * (e.from < e.to ? 1 : -1)
  if (e.loop && bend === 0) bend = 60
  const mx = (ca.x + cb.x) / 2
  const my = (ca.y + cb.y) / 2
  const dx = cb.x - ca.x
  const dy = cb.y - ca.y
  const len = Math.hypot(dx, dy) || 1
  const qx = mx + (-dy / len) * bend
  const qy = my + (dx / len) * bend
  const p1 = boxExit(ca, qx, qy)
  const p2 = boxExit(cb, qx, qy, 6)
  const d = bend === 0 ? `M${p1.x},${p1.y} L${p2.x},${p2.y}` : `M${p1.x},${p1.y} Q${qx},${qy} ${p2.x},${p2.y}`
  const mid = bend === 0 ? { x: mx, y: my } : { x: (p1.x + 2 * qx + p2.x) / 4, y: (p1.y + 2 * qy + p2.y) / 4 }
  return { d, mid }
}

function renderEdges(): void {
  edgeLayer.textContent = ''
  if (!graph) return
  for (const e of graph.edges) {
    const g = edgeGeometry(e)
    if (!g) continue
    const sel = selection?.kind === 'edge' && selection.id === e.id
    const cls = ['line', e.kind === 'duplex' ? 'duplex' : '', e.loop ? 'loop' : '', sel ? 'sel' : ''].filter(Boolean).join(' ')
    const marker = sel ? 'arrow-sel' : e.kind === 'duplex' ? 'arrow-duplex' : e.loop ? 'arrow-loop' : 'arrow'
    const line = svg('path', { d: g.d, class: cls, 'marker-end': `url(#${marker})` })
    if (e.kind === 'duplex') line.setAttribute('marker-start', `url(#${marker})`)
    const hit = svg('path', { d: g.d, class: 'hit', 'data-edge': e.id })
    edgeLayer.append(line, hit)
    const label = [e.branch ? `「${e.branch}」` : '', e.loop ? `↻≤${e.loop.max}${run ? `（${run.loops[e.id] ?? 0}）` : ''}` : '', e.label ?? ''].filter(Boolean).join(' ')
    if (label) {
      const t = svg('text', { x: g.mid.x, y: g.mid.y - 4, 'text-anchor': 'middle' })
      t.textContent = label
      edgeLayer.append(t)
    }
  }
}

function renderIssues(): void {
  issuesBox.textContent = ''
  issuesBox.style.display = issues.length ? '' : 'none'
  for (const i of issues) {
    const row = el('div', { class: i.level, text: `${i.level === 'error' ? '✖' : '⚠'} ${i.message}` })
    row.addEventListener('click', () => {
      if (i.nodeId) select({ kind: 'node', id: i.nodeId })
      else if (i.edgeId) select({ kind: 'edge', id: i.edgeId })
    })
    issuesBox.append(row)
  }
}

let statusBadge: HTMLElement
let runBadge: HTMLElement
function renderToolbarStatus(): void {
  if (!statusBadge) return
  const errors = issues.filter((i) => i.level === 'error').length
  const warnings = issues.length - errors
  statusBadge.className = `badge${errors ? ' err' : warnings ? ' warn' : ''}`
  statusBadge.textContent = errors ? `${errors} 个错误` : warnings ? `${warnings} 个提示` : '校验通过'
  if (run) {
    runBadge.style.display = ''
    runBadge.textContent = run.status === 'running' ? `运行中：${run.goal}` : run.status === 'done' ? '上次运行：已完成' : '上次运行：已停止'
    runBadge.title = run.goal
  } else runBadge.style.display = 'none'
}

function renderToolbar(): void {
  toolbar.textContent = ''
  const add = (label: string, type: NodeType, preset?: GateNode['preset']) => {
    const b = el('button', { class: 'btn', text: label, disabled: session.readOnly })
    b.addEventListener('click', () => {
      const r = canvas.getBoundingClientRect()
      const p = toWorld(r.left + r.width / 2 - 90 + Math.random() * 60, r.top + r.height / 2 - 40 + Math.random() * 60)
      addNode(type, p.x, p.y, preset)
    })
    return b
  }
  const hasCommander = !!graph?.nodes.some((n) => n.type === 'commander')
  toolbar.append(
    add('+ Agent', 'agent'),
    add('+ 判断', 'decision'),
    add('+ 关卡', 'gate', 'gate'),
    add('+ 人工审批', 'gate', 'approval'),
    add('+ 汇合', 'gate', 'join'),
    add('+ 并行分发', 'fork')
  )
  if (!hasCommander) toolbar.append(add('+ 指挥官', 'commander'))
  toolbar.append(el('span', { class: 'sep' }))
  const seg = el('span', { class: 'seg', title: '新画的箭头是哪一种' })
  const one = el('button', { class: `btn${newEdgeKind === 'assign' ? ' on' : ''}`, text: '→ 单向派活' })
  const two = el('button', { class: `btn${newEdgeKind === 'duplex' ? ' on' : ''}`, text: '⇄ 双向通信' })
  one.addEventListener('click', () => {
    newEdgeKind = 'assign'
    renderToolbar()
  })
  two.addEventListener('click', () => {
    newEdgeKind = 'duplex'
    renderToolbar()
  })
  seg.append(one, two)
  const undoBtn = el('button', { class: 'btn', text: '↶', title: '撤销 (⌘Z)' })
  undoBtn.addEventListener('click', undo)
  const redoBtn = el('button', { class: 'btn', text: '↷', title: '重做 (⇧⌘Z)' })
  redoBtn.addEventListener('click', redo)
  const fit = el('button', { class: 'btn', text: '适应窗口' })
  fit.addEventListener('click', fitView)
  statusBadge = el('span', { class: 'badge' })
  runBadge = el('span', { class: 'badge', style: 'max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' })
  const goal = el('input', { class: 'goal', placeholder: '本次目标，回车交给指挥官运行' })
  const runBtn = el('button', { class: 'btn primary', text: '▶ 运行' })
  const go = async () => {
    if (!graph) return
    if (!goal.value.trim()) {
      goal.focus()
      return
    }
    if (issues.some((i) => i.level === 'error')) {
      showBanner('流程图还有错误，修好再运行（见底部列表）', true)
      return
    }
    runBtn.disabled = true
    try {
      ensureId()
      await session.flush().catch(() => {})
      const answer = await orca.plugin.request('run.start', { goal: goal.value, graphText: JSON.stringify(graph) }, { timeoutMs: 60000 })
      goal.value = ''
      showBanner(`已启动运行 ${answer.runId}，指挥官正在读作战计划。进度见右侧「orflow 运行」面板。`)
      await loadRun()
    } catch (e) {
      showBanner(`启动失败：${(e as Error).message}`, true)
    } finally {
      runBtn.disabled = false
    }
  }
  runBtn.addEventListener('click', () => void go())
  goal.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') void go()
  })
  toolbar.append(seg, el('span', { class: 'sep' }), undoBtn, redoBtn, fit, statusBadge, el('span', { class: 'grow' }), runBadge, goal, runBtn)
  renderToolbarStatus()
}

function showBanner(text: string, isError = false): void {
  banner.textContent = text
  banner.className = `banner${isError ? ' error' : ''}`
  banner.style.display = ''
  const close = el('button', { class: 'btn', text: '×', style: 'margin-left:auto' })
  close.addEventListener('click', () => (banner.style.display = 'none'))
  banner.append(close)
}

function renderAll(): void {
  if (!graph) {
    nodeLayer.textContent = ''
    showBanner(`这个文件不是合法的 orflow 流程图：${doc.error}。切到 Source 视图修好，或清空文件重新开始。`, true)
    inspector.textContent = ''
    return
  }
  if (banner.classList.contains('error') && banner.textContent?.startsWith('这个文件不是')) banner.style.display = 'none'
  renderToolbar()
  renderNodes()
  renderEdges()
  renderInspector()
  renderIssues()
}

// ---------- mutations -----------------------------------------------------------------------------
function addNode(type: NodeType, x: number, y: number, preset?: GateNode['preset']): void {
  if (!graph || session.readOnly) return
  snapshot()
  const n = makeNode(type, Math.round(x), Math.round(y), preset)
  graph.nodes.push(n)
  selection = { kind: 'node', id: n.id }
  commit()
  renderAll()
}

function addEdge(from: string, to: string): void {
  if (!graph || from === to || session.readOnly) return
  const a = nodeById(graph, from)
  const b = nodeById(graph, to)
  if (!a || !b) return
  let kind = newEdgeKind
  if (kind === 'duplex' && !(isTalker(a) && isTalker(b))) kind = 'assign'
  const dup = graph.edges.find(
    (e) => (e.from === from && e.to === to && e.kind === kind) || (kind === 'duplex' && e.kind === 'duplex' && e.from === to && e.to === from)
  )
  if (dup) {
    select({ kind: 'edge', id: dup.id })
    return
  }
  snapshot()
  const e: Edge = { id: newId('e'), from, to, kind }
  if (a.type === 'decision') {
    const used = new Set(graph.edges.filter((x) => x.from === from).map((x) => x.branch))
    e.branch = ['是', '否', '其他'].find((x) => !used.has(x)) ?? `分支${used.size + 1}`
  }
  graph.edges.push(e)
  if (b.type === 'gate' && b.preset === 'join' && a.type === 'agent' && b.conditions.length > 0) {
    b.conditions.push({ kind: 'node-done', nodeId: a.id })
  }
  selection = { kind: 'edge', id: e.id }
  commit()
  renderAll()
}

function isTalker(n: FlowNode): boolean {
  return n.type === 'agent' || n.type === 'commander'
}

function deleteSelection(): void {
  if (!graph || !selection || session.readOnly) return
  snapshot()
  if (selection.kind === 'node') {
    const id = selection.id
    graph.nodes = graph.nodes.filter((n) => n.id !== id)
    graph.edges = graph.edges.filter((e) => e.from !== id && e.to !== id)
    for (const n of graph.nodes) {
      if (n.type === 'gate') n.conditions = n.conditions.filter((c) => !(c.kind === 'node-done' && c.nodeId === id))
    }
  } else {
    const id = selection.id
    graph.edges = graph.edges.filter((e) => e.id !== id)
  }
  selection = null
  commit()
  renderAll()
}

function select(s: Selection): void {
  selection = s
  renderNodes()
  renderEdges()
  renderInspector()
}

// ---------- inspector -----------------------------------------------------------------------------
/** A field whose edits go straight into the graph; one undo step per focus. */
function field(
  label: string,
  value: string,
  onValue: (v: string) => void,
  opts: { multiline?: boolean; placeholder?: string; list?: string; type?: string; rows?: number } = {}
): HTMLElement {
  const input = opts.multiline
    ? el('textarea', { rows: opts.rows ?? 3, placeholder: opts.placeholder })
    : el('input', { type: opts.type ?? 'text', placeholder: opts.placeholder, list: opts.list })
  input.value = value
  input.disabled = session.readOnly
  let armed = true
  input.addEventListener('focus', () => (armed = true))
  input.addEventListener('input', () => {
    if (armed) {
      snapshot()
      armed = false
    }
    onValue(input.value)
    commit()
    renderNodes()
    renderEdges()
  })
  return el('div', { class: 'field' }, el('label', { text: label }), input)
}

/** Options are [value, label] or [value, label, tooltip]. */
type Option = [string, string] | [string, string, string]

function selectField(label: string, value: string, options: Option[], onValue: (v: string) => void, opts: { disabled?: boolean } = {}): HTMLElement {
  const s = el('select')
  for (const [v, l, title] of options) s.append(el('option', { value: v, text: l, title, selected: v === value }))
  s.disabled = session.readOnly || !!opts.disabled
  s.addEventListener('change', () => {
    snapshot()
    onValue(s.value)
    commit()
    renderAll()
  })
  return el('div', { class: 'field' }, el('label', { text: label }), s)
}

function button(text: string, onClick: () => void, cls = 'btn'): HTMLButtonElement {
  const b = el('button', { class: cls, text, disabled: session.readOnly })
  b.addEventListener('click', onClick)
  return b
}

function renderInspector(): void {
  inspector.textContent = ''
  if (!graph) return
  const g = graph
  if (!selection) {
    inspector.append(
      el('h3', { text: '流程' }),
      field('流程名称', g.name, (v) => (g.name = v)),
      field('流程说明', g.description, (v) => (g.description = v), { multiline: true, placeholder: '这套编排适合做什么' }),
      el(
        'div',
        { class: 'help' },
        el('p', { text: '箭头含义：' }),
        el('p', { text: '→ 单向派活：A 的产出交给 B，A 可以给 B 布置任务，B 不能主动找 A。' }),
        el('p', { text: '⇄ 双向通信：两个 Agent 干活时可以互相发消息、提问，不代表先后顺序。' }),
        el('p', { text: '判断节点：出边标「是 / 否」等分支，由指挥官下结论。把某条出边设为「循环」并给上限，就能返工。' }),
        el('p', { text: '关卡：条件可以是「某节点完成」「人工确认」「命令通过」「指挥官提交证据」，满足后才往下走。' })
      )
    )
    return
  }
  if (selection.kind === 'edge') {
    const e = g.edges.find((x) => x.id === selection!.id)
    if (!e) return
    const from = nodeById(g, e.from)
    const to = nodeById(g, e.to)
    inspector.append(el('h3', { text: `${displayName(from)} ${e.kind === 'duplex' ? '⇄' : '→'} ${displayName(to)}` }))
    const kinds: [string, string][] = [['assign', '→ 单向派活']]
    if (from && to && isTalker(from) && isTalker(to)) kinds.push(['duplex', '⇄ 双向通信'])
    inspector.append(selectField('类型', e.kind, kinds, (v) => (e.kind = v as EdgeKind)))
    if (from?.type === 'decision') inspector.append(field('分支（判断结论）', e.branch ?? '', (v) => (e.branch = v), { placeholder: '是 / 否' }))
    inspector.append(field('标签', e.label ?? '', (v) => (e.label = v || undefined), { placeholder: '可选，例如「接口对齐」' }))
    if (e.kind === 'assign') {
      const loopBox = el('input', { type: 'checkbox' })
      loopBox.checked = !!e.loop
      loopBox.disabled = session.readOnly
      loopBox.addEventListener('change', () => {
        snapshot()
        e.loop = loopBox.checked ? { max: 3 } : undefined
        commit()
        renderAll()
      })
      inspector.append(el('div', { class: 'field' }, el('label', { class: 'row' }, loopBox, '这是循环（返工）箭头')))
      if (e.loop) {
        const loop = e.loop
        inspector.append(
          field('最多循环次数', String(loop.max), (v) => (loop.max = Math.max(1, Math.floor(Number(v) || 1))), { type: 'number' }),
          field('退出条件（给指挥官看的）', loop.exitWhen ?? '', (v) => (loop.exitWhen = v || undefined), { placeholder: '例如：Reviewer 给出通过' })
        )
      }
    }
    inspector.append(
      el(
        'div',
        { class: 'row' },
        button('反转方向', () => {
          snapshot()
          ;[e.from, e.to] = [e.to, e.from]
          commit()
          renderAll()
        }),
        button('删除箭头', deleteSelection, 'btn danger')
      )
    )
    return
  }

  const n = nodeById(g, selection.id)
  if (!n) return
  inspector.append(el('h3', { text: `${NODE_META[n.type].icon} ${n.type === 'gate' ? gateLabel(n) : NODE_META[n.type].label}` }))
  inspector.append(
    field('名称', n.name, (v) => (n.name = v)),
    field('功能介绍（手写）', n.description, (v) => (n.description = v), { multiline: true, rows: 4, placeholder: '用自己的话写这个节点负责什么' })
  )
  if (n.type === 'commander' || n.type === 'agent') inspector.append(agentFields(n))
  if (n.type === 'commander') {
    inspector.append(field('附加指令', n.instructions ?? '', (v) => (n.instructions = v || undefined), { multiline: true, placeholder: '给指挥官的额外要求' }))
  }
  if (n.type === 'agent') {
    inspector.append(
      field('角色 / 任务说明', n.role, (v) => (n.role = v), { multiline: true, placeholder: '例如：你是 reviewer，只读不改代码' }),
      field('输出要求', n.output, (v) => (n.output = v), { multiline: true, placeholder: '例如：给出 PR 链接和测试结果' }),
      selectField('工作区', n.workspace, [['current', '当前工作区（共用）'], ['new-child', '独立子 worktree（避免冲突）']], (v) => (n.workspace = v as AgentNode['workspace']))
    )
  }
  if (n.type === 'decision') {
    inspector.append(field('判断问题', n.question, (v) => (n.question = v), { multiline: true, placeholder: '例如：测试是否全部通过？' }))
    const outs = g.edges.filter((e) => e.from === n.id)
    inspector.append(el('div', { class: 'help', text: outs.length ? '出边分支：' : '从右侧圆点拖出至少两条箭头，每条标一个分支。' }))
    for (const e of outs) {
      inspector.append(field(`→ ${displayName(nodeById(g, e.to))}`, e.branch ?? '', (v) => (e.branch = v), { placeholder: '分支名' }))
    }
  }
  if (n.type === 'gate') renderGate(n)
  inspector.append(el('div', { class: 'row', style: 'margin-top:8px' }, button('删除节点', deleteSelection, 'btn danger')))
}

type AgentNode = Extract<FlowNode, { type: 'agent' }>
type Talker = AgentNode | CommanderNode

// ---------- agent, model and effort: as Orca's new tab picks them ---------------------------------
async function loadCatalog(): Promise<void> {
  try {
    catalog = await orca.plugin.request('agents.catalog', undefined, { timeoutMs: 20000 })
  } catch (e) {
    const agents = AGENT_IDS.map((id) => ({ id, name: id, default: id === 'claude' }))
    catalog = { agents, source: 'fallback', error: (e as Error).message }
  }
  issues = validate()
  renderIssues()
  renderToolbarStatus()
  renderNodes()
  renderEdges()
  refreshAgentFields()
}

/** An agent's model list when it is loaded; otherwise starts loading it (when `load`) and gives null. */
function modelsFor(agent: string, load = true): ModelList | null {
  const cached = modelLists.get(agent)
  if (cached && !(cached instanceof Promise)) return cached
  if (cached || !load) return null
  const pending = orca.plugin
    .request('agents.models', { agent }, { timeoutMs: 100000 })
    .catch((e): ModelList => ({ models: [], error: (e as Error).message }))
    .then((list) => {
      modelLists.set(agent, list)
      renderNodes()
      renderEdges()
      refreshAgentFields()
      return list
    })
  modelLists.set(agent, pending)
  return null
}

/** Re-renders only the agent fields, so text being typed elsewhere in the inspector keeps focus. */
function refreshAgentFields(): void {
  const box = inspector.querySelector('.agent-fields')
  const n = graph && selection?.kind === 'node' ? nodeById(graph, selection.id) : undefined
  if (box && n && (n.type === 'agent' || n.type === 'commander')) box.replaceWith(agentFields(n))
}

/** "Claude / Sonnet 5.5 · High", with names when they are known. */
function agentSummary(n: Talker): string {
  if (!n.agent) return '未指定'
  const name = catalog?.agents.find((a) => a.id === n.agent)?.name ?? n.agent
  if (!n.model) return name
  const model = modelsFor(n.agent, false)?.models.find((m) => m.id === n.model)
  const effort = n.effort ? ` · ${model?.efforts.find((e) => e.value === n.effort)?.label ?? n.effort}` : ''
  return `${name} / ${model?.label ?? n.model}${effort}`
}

/**
 * Keeps model and effort consistent with what the agent offers: an effort the model lacks is
 * dropped, `--effort` needs `--model` (so the default model is written out), and the default
 * model alone is left unset, which means "the agent's default".
 */
function normalizeModel(n: Talker, models: ModelOption[]): void {
  const def = models.find((m) => m.isDefault)
  const active = n.model ? models.find((m) => m.id === n.model) : def
  if (n.effort && active && !active.efforts.some((e) => e.value === n.effort)) n.effort = undefined
  if (n.effort && !n.model && def) n.model = def.id
  if (!n.effort && def && n.model === def.id) n.model = undefined
}

function help(text: string): HTMLElement {
  return el('div', { class: 'help', text })
}

function agentFields(n: Talker): HTMLElement {
  const box = el('div', { class: 'agent-fields' })
  const offered = catalog?.agents ?? []

  // Agent: what Orca's new-tab menu offers.
  const agentOpts: Option[] = []
  if (!catalog) {
    agentOpts.push([n.agent ?? '', n.agent ?? '正在读取 Orca 新标签页中可选的代理…'])
  } else {
    if (n.type === 'agent') agentOpts.push(['', '未指定（稍后再选）'])
    for (const a of offered) agentOpts.push([a.id, a.default ? `${a.name} · 默认` : a.name, a.id])
    if (n.agent && !offered.some((a) => a.id === n.agent)) agentOpts.push([n.agent, `${n.agent}（不在新标签页可选的代理里）`])
  }
  box.append(
    selectField(
      '代理',
      n.agent ?? '',
      agentOpts,
      (v) => {
        if ((n.agent ?? '') === v) return
        n.agent = v || (n.type === 'commander' ? 'claude' : undefined)
        // Models belong to an agent: pick again for the new one.
        n.model = undefined
        n.effort = undefined
      },
      { disabled: !catalog }
    )
  )
  if (catalog?.source === 'fallback') box.append(help(`读不到 Orca 新标签页中可选的代理：${catalog.error ?? '未知原因'}，暂用内置列表。`))

  // Model: only once an agent is chosen.
  if (!n.agent) {
    box.append(selectField('模型', '', [['', '先选代理']], () => {}, { disabled: true }))
    return box
  }
  if (catalog?.source === 'fallback') {
    box.append(field('模型（可选）', n.model ?? '', (v) => (n.model = v.trim() || undefined), { placeholder: '模型 id，留空用代理默认' }))
    return box
  }
  const agentName = offered.find((a) => a.id === n.agent)?.name ?? n.agent
  const list = modelsFor(n.agent)
  if (!list) {
    box.append(selectField('模型', '', [['', '正在读取模型…']], () => {}, { disabled: true }))
    return box
  }
  if (list.models.length === 0) {
    box.append(
      help(list.error ? `读不到 ${agentName} 的模型列表：${list.error}。启动时用它自己的配置。` : `${agentName} 不支持启动时选模型，会用它自己的配置。`)
    )
    const row = el('div', { class: 'row' })
    if (list.error) {
      const agent = n.agent
      const retry = el('button', { class: 'btn', text: '重试' })
      retry.addEventListener('click', () => {
        modelLists.delete(agent)
        refreshAgentFields()
      })
      row.append(retry)
    }
    if (n.model) {
      row.append(
        button(`清除已存的模型 ${n.model}`, () => {
          snapshot()
          n.model = undefined
          n.effort = undefined
          commit()
          renderAll()
        })
      )
    }
    if (row.childElementCount) box.append(row)
    return box
  }
  const models = list.models
  const def = models.find((m) => m.isDefault)
  // The default model's row means "no --model": the agent starts as a plain new tab would.
  const modelOpts: Option[] = []
  if (!def) modelOpts.push(['', '默认（代理自身配置）'])
  for (const m of models) {
    const tip = [m.id, m.description].filter(Boolean).join(' · ')
    modelOpts.push(m.isDefault ? ['', `${m.label}（默认）`, tip] : [m.id, m.label, tip])
  }
  if (n.model && !models.some((m) => m.id === n.model)) modelOpts.push([n.model, `${n.model}（不在列表中）`])
  box.append(
    selectField('模型', !n.model || n.model === def?.id ? '' : n.model, modelOpts, (v) => {
      n.model = v || undefined
      normalizeModel(n, models)
    })
  )

  // Effort: what the chosen (or default) model offers.
  const active = n.model ? models.find((m) => m.id === n.model) : def
  if (active && active.efforts.length > 0) {
    const defLabel = active.efforts.find((e) => e.value === active.defaultEffort)?.label ?? active.defaultEffort
    const effortOpts: Option[] = [['', defLabel ? `默认（${defLabel}）` : '默认']]
    for (const e of active.efforts) effortOpts.push([e.value, e.label])
    if (n.effort && !active.efforts.some((e) => e.value === n.effort)) effortOpts.push([n.effort, `${n.effort}（不在列表中）`])
    box.append(
      selectField('推理强度', n.effort ?? '', effortOpts, (v) => {
        n.effort = v || undefined
        normalizeModel(n, models)
      })
    )
  }
  return box
}

function renderGate(n: GateNode): void {
  const g = graph!
  inspector.append(selectField('放行规则', n.mode, [['all', '全部条件满足'], ['any', '任一条件满足']], (v) => (n.mode = v as 'all' | 'any')))
  if (n.preset === 'join' && n.conditions.length === 0) {
    inspector.append(el('div', { class: 'help', text: '没有条件时，汇合会等所有连进来的 Agent 都完成。' }))
  }
  const agents = g.nodes.filter((x) => x.type === 'agent')
  n.conditions.forEach((c, i) => {
    const box = el('div', { class: 'cond' })
    const kinds: [string, string][] = [['node-done', '某节点完成'], ['human', '人工确认'], ['command', '命令通过（exit 0）'], ['evidence', '指挥官提交证据']]
    box.append(
      selectField(`条件 ${i + 1}`, c.kind, kinds, (v) => {
        n.conditions[i] = blankCondition(v as Condition['kind'], agents[0]?.id)
      })
    )
    if (c.kind === 'node-done') {
      box.append(selectField('哪个节点', c.nodeId, agents.map((a) => [a.id, displayName(a)] as [string, string]), (v) => (c.nodeId = v)))
    } else if (c.kind === 'human') {
      box.append(field('确认事项', c.label, (v) => (c.label = v), { placeholder: '例如：我已看过 diff' }))
    } else if (c.kind === 'command') {
      box.append(
        field('命令', c.cmd, (v) => (c.cmd = v), { placeholder: '例如：npm test' }),
        field('目录（相对工作区，可选）', c.cwd ?? '', (v) => (c.cwd = v || undefined))
      )
    } else {
      box.append(field('需要的证据', c.label, (v) => (c.label = v), { placeholder: '例如：测试输出摘要' }))
    }
    box.append(
      button('删除条件', () => {
        snapshot()
        n.conditions.splice(i, 1)
        commit()
        renderAll()
      }, 'btn danger')
    )
    inspector.append(box)
  })
  const addRow = el('div', { class: 'row', style: 'flex-wrap:wrap' })
  for (const [kind, label] of [['node-done', '+ 节点完成'], ['human', '+ 人工'], ['command', '+ 命令'], ['evidence', '+ 证据']] as const) {
    addRow.append(
      button(label, () => {
        snapshot()
        n.conditions.push(blankCondition(kind, agents[0]?.id))
        commit()
        renderAll()
      })
    )
  }
  inspector.append(addRow)
}

function blankCondition(kind: Condition['kind'], firstAgent: string | undefined): Condition {
  switch (kind) {
    case 'node-done':
      return { kind, nodeId: firstAgent ?? '' }
    case 'human':
      return { kind, label: '人工确认' }
    case 'command':
      return { kind, cmd: '' }
    case 'evidence':
      return { kind, label: '' }
  }
}

// ---------- pointer interaction ---------------------------------------------------------------
type Drag =
  | { kind: 'node'; id: string; dx: number; dy: number; moved: boolean; before: string }
  | { kind: 'pan'; sx: number; sy: number; vx: number; vy: number }
  | { kind: 'connect'; from: string; line: SVGPathElement }
let drag: Drag | null = null

canvas.addEventListener('pointerdown', (ev) => {
  if (!graph || ev.button !== 0) return
  const target = ev.target as Element
  const port = target.closest<HTMLElement>('[data-port]')
  const card = target.closest<HTMLElement>('.node')
  const hit = target.closest<SVGElement>('[data-edge]')
  canvas.focus()
  if (port && !session.readOnly) {
    const line = svg('path', { class: 'line temp' })
    edgeLayer.append(line)
    drag = { kind: 'connect', from: port.dataset.port!, line }
  } else if (card) {
    const n = nodeById(graph, card.dataset.id!)
    if (!n) return
    const p = toWorld(ev.clientX, ev.clientY)
    drag = { kind: 'node', id: n.id, dx: p.x - n.x, dy: p.y - n.y, moved: false, before: JSON.stringify(graph) }
    if (selection?.kind !== 'node' || selection.id !== n.id) select({ kind: 'node', id: n.id })
  } else if (hit) {
    select({ kind: 'edge', id: hit.dataset.edge! })
    return
  } else {
    drag = { kind: 'pan', sx: ev.clientX, sy: ev.clientY, vx: view.x, vy: view.y }
    canvas.classList.add('panning')
    if (selection) select(null)
  }
  canvas.setPointerCapture(ev.pointerId)
})

canvas.addEventListener('pointermove', (ev) => {
  if (!drag || !graph) return
  if (drag.kind === 'pan') {
    view.x = drag.vx + ev.clientX - drag.sx
    view.y = drag.vy + ev.clientY - drag.sy
    applyView()
  } else if (drag.kind === 'node') {
    if (session.readOnly) return
    const n = nodeById(graph, drag.id)
    if (!n) return
    const p = toWorld(ev.clientX, ev.clientY)
    n.x = Math.round((p.x - drag.dx) / 10) * 10
    n.y = Math.round((p.y - drag.dy) / 10) * 10
    drag.moved = true
    const card = nodeLayer.querySelector<HTMLElement>(`.node[data-id="${CSS_escape(n.id)}"]`)
    if (card) {
      card.style.left = `${n.x}px`
      card.style.top = `${n.y}px`
    }
    renderEdges()
  } else {
    const n = nodeById(graph, drag.from)
    if (!n) return
    const c = center(n)
    const p = toWorld(ev.clientX, ev.clientY)
    const s = boxExit(c, p.x, p.y)
    drag.line.setAttribute('d', `M${s.x},${s.y} L${p.x},${p.y}`)
  }
})

function CSS_escape(s: string): string {
  return s.replace(/["\\]/g, '\\$&')
}

canvas.addEventListener('pointerup', (ev) => {
  if (!drag) return
  const d = drag
  drag = null
  canvas.classList.remove('panning')
  if (d.kind === 'node' && d.moved) {
    undoStack.push(d.before)
    redoStack.length = 0
    commit()
  } else if (d.kind === 'connect') {
    d.line.remove()
    const under = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('.node')
    if (under?.dataset.id) addEdge(d.from, under.dataset.id)
  }
})

canvas.addEventListener('dblclick', (ev) => {
  if ((ev.target as Element).closest('.node') || session.readOnly) return
  const p = toWorld(ev.clientX, ev.clientY)
  addNode('agent', p.x - 95, p.y - 30)
})

canvas.addEventListener(
  'wheel',
  (ev) => {
    ev.preventDefault()
    if (ev.ctrlKey || ev.metaKey) {
      const r = canvas.getBoundingClientRect()
      const mx = ev.clientX - r.left
      const my = ev.clientY - r.top
      const zoom = Math.max(0.25, Math.min(2.5, view.zoom * Math.exp(-ev.deltaY * 0.01)))
      view.x = mx - ((mx - view.x) / view.zoom) * zoom
      view.y = my - ((my - view.y) / view.zoom) * zoom
      view.zoom = zoom
    } else {
      view.x -= ev.deltaX
      view.y -= ev.deltaY
    }
    applyView()
  },
  { passive: false }
)

window.addEventListener('keydown', (ev) => {
  const inField = (ev.target as Element)?.closest?.('input, textarea, select')
  const mod = ev.metaKey || ev.ctrlKey
  if (mod && ev.key.toLowerCase() === 'z' && !inField) {
    ev.preventDefault()
    if (ev.shiftKey) redo()
    else undo()
    return
  }
  if (inField) return
  if (ev.key === 'Delete' || ev.key === 'Backspace') {
    ev.preventDefault()
    deleteSelection()
  } else if (ev.key === 'Escape') select(null)
})

// ---------- live run ------------------------------------------------------------------------------
async function loadRun(): Promise<void> {
  if (!graph?.id) return
  try {
    const answer = await orca.plugin.request('runs.forGraph', { graphId: graph.id })
    run = answer.run
  } catch {
    run = null
  }
  renderNodes()
  renderEdges()
  renderToolbarStatus()
}

orca.plugin.on('run.changed', ({ run: r }) => {
  if (!graph || r.graph.id !== graph.id) return
  if (run && run.id !== r.id && r.startedAt < run.startedAt) return
  run = r
  renderNodes()
  renderEdges()
  renderToolbarStatus()
})
orca.plugin.on('run.removed', ({ runId }) => {
  if (run?.id === runId) {
    run = null
    void loadRun()
  }
})

// ---------- boot ------------------------------------------------------------------------------------
issues = validate()
applyView()
renderAll()
ensureId()
requestAnimationFrame(() => {
  fitView()
  renderEdges()
})
void loadRun()
void loadCatalog()
