// Reads `orca orchestration ...` calls out of a shell command line, and decides what a tool call
// may do against the active runs. Pure apart from the injected file reader.

import { MARKER_RE } from '../shared/compile'
import { checkDispatch, checkMessage, type Run } from '../shared/engine'
import { displayName, nodeById } from '../shared/schema'

export type OrchestrationCall = {
  sub: string
  flags: Record<string, string | true>
  segment: string
}

const VALUE_FLAGS = new Set([
  '--spec', '--spec-file', '--to', '--type', '--outcome', '--agent', '--worktree', '--task', '--body',
  '--body-file', '--subject', '--model', '--name', '--run', '--from', '--dispatch', '--dispatch-id',
  '--task-title', '--environment', '--on', '--repo', '--effort', '--terminal', '--id'
])

/** Splits a command line into words, honouring quotes and backslashes; operators become their own words. */
export function tokenize(command: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  let has = false
  const push = () => {
    if (has) out.push(cur)
    cur = ''
    has = false
  }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote) {
      if (ch === quote) quote = null
      else if (ch === '\\' && quote === '"' && i + 1 < command.length) cur += command[++i]
      else cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      has = true
      continue
    }
    if (ch === '\\' && i + 1 < command.length) {
      cur += command[++i]
      has = true
      continue
    }
    if (ch === ' ' || ch === '\t') {
      push()
      continue
    }
    if (ch === '\n' || ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      push()
      out.push(ch === '\n' ? ';' : ch)
      continue
    }
    cur += ch
    has = true
  }
  push()
  return out
}

const OPERATORS = new Set([';', '|', '&', '(', ')'])

export function parseOrchestrationCalls(command: string): OrchestrationCall[] {
  if (!command.includes('orchestration')) return []
  const words = tokenize(command)
  const calls: OrchestrationCall[] = []
  for (let i = 0; i < words.length; i++) {
    if (words[i] !== 'orchestration') continue
    const prev = words[i - 1] ?? ''
    if (!/(^|\/)orca(\.exe)?$|ORCA/.test(prev)) continue
    const sub = words[i + 1]
    if (!sub || sub.startsWith('-')) continue
    const flags: Record<string, string | true> = {}
    let j = i + 2
    for (; j < words.length && !OPERATORS.has(words[j]!); j++) {
      const w = words[j]!
      if (!w.startsWith('--')) continue
      const eq = w.indexOf('=')
      if (eq > 0) {
        flags[w.slice(0, eq)] = w.slice(eq + 1)
      } else if (VALUE_FLAGS.has(w) && j + 1 < words.length && !OPERATORS.has(words[j + 1]!)) {
        flags[w] = words[++j]!
      } else {
        flags[w] = true
      }
    }
    calls.push({ sub, flags, segment: words.slice(i - 1, j).join(' ') })
    i = j
  }
  return calls
}

export function findMarker(text: string | undefined | null): { runId: string; nodeId: string } | null {
  if (!text) return null
  const m = MARKER_RE.exec(text)
  return m ? { runId: m[1]!, nodeId: m[2]! } : null
}

export type Who = { runId: string; nodeId: string }

export type EnforceContext = {
  runs: Map<string, Run>
  /** Which run node a terminal belongs to: the commander, or a worker the plugin saw start. */
  terminalOwner: (terminalId: string | undefined) => Who | undefined
  dispatchOwner: (dispatchId: string) => Who | undefined
  /** Reads a spec file the command names; undefined when it cannot. */
  readFile: (path: string) => string | undefined
}

export type ToolDecision = { deny?: string; notes: string[] }

function str(v: string | true | undefined): string | undefined {
  return typeof v === 'string' ? v : undefined
}

/** The marker of a worker-start or task-create call: in --spec, in the --spec-file, or the command. */
export function markerOf(call: OrchestrationCall, command: string, ctx: EnforceContext): Who | null {
  const fromSpec = findMarker(str(call.flags['--spec']))
  if (fromSpec) return fromSpec
  const file = str(call.flags['--spec-file'])
  if (file && file !== '-') {
    const found = findMarker(ctx.readFile(file))
    if (found) return found
  }
  return findMarker(command)
}

/** Decides an agent's Bash call. Calls outside any orflow run pass untouched. */
export function decideToolCall(command: string, terminalId: string | undefined, ctx: EnforceContext): ToolDecision {
  const calls = parseOrchestrationCalls(command)
  const notes: string[] = []
  if (calls.length === 0) return { notes }
  const src = ctx.terminalOwner(terminalId)
  for (const call of calls) {
    if (call.sub === 'worker-start' || call.sub === 'task-create') {
      if (call.sub === 'worker-start' && call.flags['--task'] && !call.flags['--spec'] && !call.flags['--spec-file']) {
        if (src) return { deny: 'orflow 运行中请用 --spec-file 直接派活（第一行写节点标记），不要用 --task。', notes }
        continue
      }
      const who = markerOf(call, command, ctx)
      if (!who) {
        if (src) {
          return {
            deny: `这是 orflow 运行 ${src.runId}：spec 第一行必须是节点标记 [orflow run=${src.runId} node=<节点id>]，插件才能按图检查。`,
            notes
          }
        }
        continue
      }
      const run = ctx.runs.get(who.runId)
      if (!run) {
        if (src) return { deny: `找不到 orflow 运行 ${who.runId}（可能已删除）。`, notes }
        continue
      }
      if (call.sub === 'task-create') continue // Recorded when its worker starts.
      const node = nodeById(run.graph, who.nodeId)
      if (!node) return { deny: `运行 ${run.id} 的图里没有节点 ${who.nodeId}。`, notes }
      const agent = str(call.flags['--agent'])
      if (node.type === 'agent' && node.agent && agent && agent !== node.agent) {
        return { deny: `${displayName(node)} 在图里指定的代理是 ${node.agent}，不是 ${agent}。`, notes }
      }
      if (node.type === 'agent' && node.model) {
        const model = str(call.flags['--model'])
        if (model !== node.model) {
          return { deny: `${displayName(node)} 在图里指定的模型是 ${node.model}，派活命令要带 --model ${node.model}${model ? `（不是 ${model}）` : ''}。`, notes }
        }
        const effort = str(call.flags['--effort'])
        if (node.effort && effort !== node.effort) {
          return { deny: `${displayName(node)} 在图里指定的推理强度是 ${node.effort}，派活命令要带 --effort ${node.effort}${effort ? `（不是 ${effort}）` : ''}。`, notes }
        }
      }
      const dispatcher = src && src.runId === run.id ? src.nodeId : null
      const verdict = checkDispatch(run, who.nodeId, dispatcher)
      if (!verdict.ok) return { deny: `[orflow] ${verdict.reason}`, notes }
      notes.push(`dispatch-ok ${run.id} ${who.nodeId}`)
      continue
    }
    if (call.sub === 'send' || call.sub === 'ask') {
      if (!src) continue
      const run = ctx.runs.get(src.runId)
      if (!run || run.status !== 'running') continue
      const to = str(call.flags['--to'])
      const m = to?.match(/^dispatch:(.+)$/)
      if (!m) continue // To the coordinator / run: always allowed.
      const target = ctx.dispatchOwner(m[1]!)
      if (!target || target.runId !== run.id) continue
      const verdict = checkMessage(run, src.nodeId, target.nodeId)
      if (!verdict.ok) return { deny: `[orflow] ${verdict.reason}`, notes }
    }
  }
  return { notes }
}

/** Pulls a dispatch id out of a worker-start receipt (JSON or text). */
export function dispatchIdFrom(output: unknown): string | undefined {
  const text = typeof output === 'string' ? output : JSON.stringify(output ?? '')
  const m =
    /"dispatch_?[iI]d"\s*:\s*"([^"]+)"/.exec(text) ??
    /\\"dispatch_?[iI]d\\"\s*:\s*\\"([^"\\]+)\\"/.exec(text) ??
    /dispatch:([A-Za-z0-9_-]{6,})/.exec(text)
  return m?.[1]
}
