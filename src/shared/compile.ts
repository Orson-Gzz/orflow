// Turns a graph and a goal into the commander's battle plan (Markdown) and its kickoff prompt.

import { loopMax } from './engine'
import {
  type AgentNode,
  backEdges,
  commanderOf,
  type Condition,
  describeCondition,
  displayName,
  type FlowNode,
  type Graph,
  joinConditionsFor,
  nodeById
} from './schema'

export const MARKER_RE = /\[orflow run=([\w-]+) node=([\w-]+)\]/

export function marker(runId: string, nodeId: string): string {
  return `[orflow run=${runId} node=${nodeId}]`
}

export type CompileInput = {
  graph: Graph
  goal: string
  runId: string
  /** Command that runs the helper CLI, e.g. `node /Users/me/.orflow/orflow.mjs`. */
  cli: string
  planPath: string
}

function ref(graph: Graph, id: string): string {
  return `${displayName(nodeById(graph, id))}（${id}）`
}

function workerStartCommand(node: AgentNode, specFile: string): string {
  const parts = [
    'orca orchestration worker-start --environment local',
    `--agent ${node.agent || '<先问用户用哪个代理>'}`,
    `--worktree ${node.workspace === 'new-child' ? 'new-child' : 'current'}`
  ]
  if (node.workspace === 'new-child') parts.push(`--name orflow-${node.id.replace(/[^\w-]/g, '-')}`)
  if (node.model) {
    parts.push(`--model ${node.model}`)
    // --effort is only valid together with --model.
    if (node.effort) parts.push(`--effort ${node.effort}`)
  }
  parts.push(`--task-title "${displayName(node).replace(/"/g, "'")}"`)
  parts.push(`--spec-file ${specFile}`, '--json')
  return parts.join(' ')
}

function talkTargets(graph: Graph, nodeId: string): { assigns: string[]; duplex: string[]; from: string[] } {
  const assigns: string[] = []
  const duplex: string[] = []
  const from: string[] = []
  for (const e of graph.edges) {
    if (e.kind === 'assign' && e.from === nodeId && nodeById(graph, e.to)?.type === 'agent') assigns.push(e.to)
    if (e.kind === 'assign' && e.to === nodeId) from.push(e.from)
    if (e.kind === 'duplex' && (e.from === nodeId || e.to === nodeId)) {
      const other = e.from === nodeId ? e.to : e.from
      if (nodeById(graph, other)?.type === 'agent') duplex.push(other)
    }
  }
  return { assigns, duplex, from }
}

function conditionLine(graph: Graph, c: Condition, i: number, cli: string, gateId: string, runId: string): string {
  const text = describeCondition(graph, c)
  switch (c.kind) {
    case 'node-done':
      return `  ${i}. ${text}（插件自动判断）`
    case 'human':
      return `  ${i}. ${text}（只能由用户在 orflow 侧边栏确认；到了这一步就结束你的回合，用户确认后插件会通知你）`
    case 'command':
      return `  ${i}. ${text}（运行 \`${cli} check ${gateId} --run ${runId}\` 让插件执行并记录结果）`
    case 'evidence':
      return `  ${i}. ${text}（拿到证据后运行 \`${cli} evidence ${gateId} ${i} --run ${runId} --note "<证据/链接/结论>"\`）`
  }
}

function describeNode(graph: Graph, n: FlowNode, input: CompileInput): string[] {
  const { runId, cli } = input
  const lines: string[] = []
  lines.push(`### ${displayName(n)}（id: \`${n.id}\`，类型：${typeLabel(n)}）`)
  if (n.description.trim()) lines.push(`功能介绍：${n.description.trim()}`)
  switch (n.type) {
    case 'agent': {
      const model = n.model ? `，模型：${n.model}${n.effort ? `，推理强度：${n.effort}` : ''}` : ''
      lines.push(`- 代理：${n.agent || '未指定（派活前先问用户）'}${model}，工作区：${n.workspace === 'new-child' ? '独立子 worktree' : '当前工作区'}`)
      if (n.role.trim()) lines.push(`- 角色/任务说明：${n.role.trim()}`)
      if (n.output.trim()) lines.push(`- 输出要求：${n.output.trim()}`)
      const t = talkTargets(graph, n.id)
      if (t.from.length) lines.push(`- 任务来源：${t.from.map((id) => ref(graph, id)).join('、')}`)
      if (t.assigns.length) lines.push(`- 它可以给这些节点布置任务：${t.assigns.map((id) => ref(graph, id)).join('、')}`)
      if (t.duplex.length) lines.push(`- 它可以和这些节点双向沟通：${t.duplex.map((id) => ref(graph, id)).join('、')}`)
      const specFile = `~/.orflow/runs/${runId}/spec-${n.id}.md`
      lines.push(`- 派活命令（先把 spec 写进 ${specFile}，第一行必须是 \`${marker(runId, n.id)}\`）：`)
      lines.push('```')
      lines.push(workerStartCommand(n, specFile))
      lines.push('```')
      break
    }
    case 'decision': {
      lines.push(`- 判断问题：${n.question || '（未填写）'}`)
      const outs = graph.edges.filter((e) => e.from === n.id && e.kind === 'assign')
      for (const e of outs) {
        lines.push(`- 分支「${e.branch ?? '?'}」→ ${ref(graph, e.to)}${e.loop ? `（循环，最多 ${loopMax(e)} 次${e.loop.exitWhen ? `，退出条件：${e.loop.exitWhen}` : ''}）` : ''}`)
      }
      lines.push(`- 上游完成后，读它们的回报自己判断，然后运行 \`${cli} decide ${n.id} <分支> --run ${runId} --reason "<理由>"\``)
      break
    }
    case 'gate': {
      const conds = n.conditions.length ? n.conditions : n.preset === 'join' ? joinConditionsFor(graph, n.id) : []
      lines.push(`- 放行规则：${n.mode === 'any' ? '任一条件满足' : '全部条件满足'}`)
      if (conds.length === 0) lines.push('  （无条件，上游到了就放行）')
      conds.forEach((c, i) => lines.push(conditionLine(graph, c, i, cli, n.id, runId)))
      break
    }
    case 'fork':
      lines.push(`- 上游完成后，把下游 ${graph.edges.filter((e) => e.from === n.id).map((e) => ref(graph, e.to)).join('、')} 同时派出去（一条 shell 命令里并行启动）`)
      break
    case 'commander':
      break
  }
  const outs = graph.edges.filter((e) => e.from === n.id && e.kind === 'assign' && n.type !== 'decision')
  if (outs.length && n.type !== 'commander') {
    lines.push(`- 之后：${outs.map((e) => ref(graph, e.to) + (e.label ? `（${e.label}）` : '') + (e.loop ? `（循环，最多 ${loopMax(e)} 次）` : '')).join('、')}`)
  }
  return lines
}

function typeLabel(n: FlowNode): string {
  switch (n.type) {
    case 'commander':
      return '指挥官'
    case 'agent':
      return 'Agent'
    case 'decision':
      return '判断'
    case 'fork':
      return '并行分发'
    case 'gate':
      return n.preset === 'approval' ? '人工审批' : n.preset === 'join' ? '汇合' : '关卡'
  }
}

export function compilePlan(input: CompileInput): string {
  const { graph, goal, runId, cli } = input
  const commander = commanderOf(graph)
  const lines: string[] = []
  lines.push(`# orflow 作战计划：${graph.name}`)
  lines.push('')
  lines.push(`- 运行 id：\`${runId}\``)
  lines.push(`- 本次目标：${goal}`)
  if (graph.description.trim()) lines.push(`- 流程说明：${graph.description.trim()}`)
  lines.push('')
  lines.push('## 你的身份')
  lines.push(`你是指挥官「${displayName(commander)}」。${commander?.description ? commander.description : ''}`)
  if (commander?.instructions?.trim()) lines.push(commander.instructions.trim())
  lines.push('你不亲自写代码，而是按下面这张图，把工作派给各个 Agent 节点，读它们的回报，做判断，推进流程直到目标完成。')
  lines.push('')
  lines.push('## 规则（插件会强制执行，越权的命令会被拒绝并告诉你原因）')
  lines.push('1. 派活只用 `orca orchestration worker-start`，命令见每个节点。先用 `orca skills get orchestration` 读一遍编排用法。')
  lines.push(`2. 每个 spec 文件的**第一行**必须是该节点的标记，例如 \`${marker(runId, '<节点id>')}\`。没有标记的派活会被拒绝。`)
  lines.push('3. spec 里写清楚：本次目标、这个节点的角色/功能介绍、上游给它的输入（摘要上游回报）、输出要求、完成后用 worker_done 回报。')
  lines.push(`4. 派活前先跑 \`${cli} status --run ${runId}\`，看哪些节点现在可以派。被拒绝时按拒绝原因去补条件，不要绕过。`)
  lines.push(`5. 某个节点回报 worker_done 后，运行 \`${cli} done <节点id> --run ${runId} --summary "<一句话结果>"\`（失败加 \`--fail\`）。`)
  lines.push('6. 箭头含义：单向 A→B = A 的产出交给 B、A 可以给 B 布置任务；双向 A↔B = 两者干活时可以互相 send/ask。两个双向节点都派出去以后，把对方的 dispatch id 分别 send 给它们。')
  lines.push('7. 遇到需要用户确认的关卡，就结束你的回合等待，插件会在用户确认后通知你。不要轮询。')
  lines.push(`8. 全部完成后运行 \`${cli} finish --run ${runId} --summary "<最终结果>"\`，然后向用户汇报。`)
  lines.push('')
  lines.push('## 节点')
  for (const n of graph.nodes) {
    if (n.type === 'commander') continue
    lines.push(...describeNode(graph, n, input))
    lines.push('')
  }
  lines.push('## 拓扑')
  const fromCommander = graph.edges.filter((e) => commander && e.from === commander.id && e.kind === 'assign')
  lines.push(`- 起点（指挥官直接派）：${fromCommander.map((e) => ref(graph, e.to)).join('、') || '无'}`)
  const backs = new Set(backEdges(graph).map((e) => e.id))
  for (const e of graph.edges) {
    if (commander && e.from === commander.id) continue
    const arrow = e.kind === 'duplex' ? '⇄' : '→'
    const tags = [e.branch ? `分支「${e.branch}」` : '', e.loop || backs.has(e.id) ? `循环 ≤${loopMax(e)}` : '', e.label ?? ''].filter(Boolean)
    lines.push(`- ${ref(graph, e.from)} ${arrow} ${ref(graph, e.to)}${tags.length ? `　${tags.join('，')}` : ''}`)
  }
  lines.push('')
  lines.push('## orflow 命令速查')
  lines.push('```')
  lines.push(`${cli} status   --run ${runId}                      # 当前进度、可派节点、关卡缺什么`)
  lines.push(`${cli} done     <节点id> --run ${runId} --summary "…" [--fail]`)
  lines.push(`${cli} decide   <判断id> <分支> --run ${runId} --reason "…"`)
  lines.push(`${cli} check    <关卡id> --run ${runId}                # 执行关卡里的命令条件`)
  lines.push(`${cli} evidence <关卡id> <条件序号> --run ${runId} --note "…"`)
  lines.push(`${cli} finish   --run ${runId} --summary "…"`)
  lines.push('```')
  return lines.join('\n')
}

export function kickoffPrompt(input: CompileInput): string {
  return [
    `你是 orflow 流程「${input.graph.name}」的指挥官。`,
    `本次目标：${input.goal}`,
    `作战计划在 ${input.planPath}，先完整读一遍，再运行 \`${input.cli} status --run ${input.runId}\`，然后按计划开始派活。`
  ].join('\n')
}
