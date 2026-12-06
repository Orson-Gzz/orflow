// orflow's worker: keeps run state, launches the commander, answers the panel and the editor,
// serves the `orflow` CLI over a local socket, and enforces the graph through hooks.
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import { exec } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import '../protocol'
import type { AgentOption, FlowFile, WorkspaceRow } from '../protocol'
import { compilePlan, kickoffPrompt } from '../shared/compile'
import {
  type AgentState,
  applyDispatch,
  checkDispatch,
  createRun,
  decide,
  finish,
  gateStatus,
  log,
  markDone,
  type Run,
  setCondition,
  statusText,
  type Verdict
} from '../shared/engine'
import { AGENT_IDS, commanderOf, displayName, nodeById, parseGraph, validateGraph } from '../shared/schema'
import { createCatalog, CliMissingError, launchAgentViaCli, OrcaCliError } from './catalog'
import { CLI_SOURCE } from './cli'
import { decideToolCall, dispatchIdFrom, findMarker, parseOrchestrationCalls, type Who } from './enforce'

const STORE_KEY = 'runs'
const KEEP_RUNS = 30

type HostError = Error & { code: string }
function fail(code: string, message: string): never {
  const e = new Error(message) as HostError
  e.code = code
  throw e
}

export function orflowHome(): string {
  return process.env.ORFLOW_HOME || path.join(os.homedir(), '.orflow')
}

/** Panels and storage take JSON only: drop `undefined` fields. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function expandHome(p: string): string {
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p
}

function commandText(input: JsonValue | undefined): string | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const rec = input as Record<string, JsonValue>
  for (const key of ['command', 'cmd']) {
    const v = rec[key]
    if (typeof v === 'string') return v
    if (Array.isArray(v)) return v.filter((x) => typeof x === 'string').join(' ')
  }
  return undefined
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const home = orflowHome()
  const runs = new Map<string, Run>()
  const catalog = createCatalog()
  /** Dispatches tool.before approved, waiting for the worker's prompt or the receipt. */
  const approved = new Map<string, { verdict: Extract<Verdict, { ok: true }>; at: number }>()

  const stored = await orca.storage.get(STORE_KEY)
  if (Array.isArray(stored)) for (const r of stored as unknown as Run[]) runs.set(r.id, r)

  // ---- persistence and fan-out ------------------------------------------------------------
  let saving: Promise<void> = Promise.resolve()
  const persist = (): void => {
    const list = [...runs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, KEEP_RUNS)
    for (const r of runs.values()) if (!list.includes(r)) runs.delete(r.id)
    // JSON round trip: storage refuses `undefined` fields.
    const value = plain(list) as unknown as JsonValue
    saving = saving.then(() => orca.storage.set(STORE_KEY, value)).catch((e) => {
      orca.log(`保存失败：${String(e)}`)
    })
  }
  const changed = (run: Run): void => {
    persist()
    try {
      orca.panels.post('run.changed', { run: plain(run) })
    } catch (e) {
      orca.log(`post 失败：${String(e)}`)
    }
    void updateStatusBar()
  }
  const updateStatusBar = async (): Promise<void> => {
    const active = [...runs.values()].filter((r) => r.status === 'running').length
    try {
      await orca.host.call('statusBar.update', {
        id: 'orflow',
        text: active ? `orflow ${active} 运行中` : 'orflow',
        tone: active ? 'accent' : 'neutral'
      })
    } catch {
      // Not on every client (browser clients have no status bar).
    }
  }

  // ---- who is who ----------------------------------------------------------------------
  const terminalOwner = (terminalId: string | undefined): Who | undefined => {
    if (!terminalId) return undefined
    for (const r of runs.values()) {
      if (r.status !== 'running') continue
      if (r.commanderTerminalId === terminalId) {
        const c = commanderOf(r.graph)
        if (c) return { runId: r.id, nodeId: c.id }
      }
      for (const [nodeId, n] of Object.entries(r.nodes)) if (n.terminalId === terminalId) return { runId: r.id, nodeId }
    }
    return undefined
  }
  const dispatchOwner = (dispatchId: string): Who | undefined => {
    for (const r of runs.values()) {
      for (const [nodeId, n] of Object.entries(r.nodes)) if (n.dispatchId === dispatchId) return { runId: r.id, nodeId }
    }
    return undefined
  }
  const readFile = (p: string): string | undefined => {
    const candidates = path.isAbsolute(expandHome(p))
      ? [expandHome(p)]
      : [...[...runs.values()].map((r) => r.workspacePath).filter((x): x is string => !!x).map((w) => path.join(w, p)), path.resolve(p)]
    for (const c of candidates) {
      try {
        return fs.readFileSync(c, 'utf8').slice(0, 64 * 1024)
      } catch {
        // try the next
      }
    }
    return undefined
  }

  const resolveRun = (runId: string | undefined): Run => {
    if (runId) {
      const r = runs.get(runId)
      if (!r) fail('invalid_params', `没有运行 ${runId}`)
      return r
    }
    const active = [...runs.values()].filter((r) => r.status === 'running')
    if (active.length === 1) return active[0]!
    if (active.length === 0) fail('invalid_params', '没有进行中的 orflow 运行')
    fail('invalid_params', `有多个运行，请加 --run：${active.map((r) => r.id).join(', ')}`)
  }

  // ---- talking to the commander --------------------------------------------------------
  const notifyCommander = async (run: Run, note: string): Promise<void> => {
    run.pendingNotes.push(note)
    await flushNotes(run)
  }
  const flushNotes = async (run: Run): Promise<void> => {
    if (!run.commanderTerminalId || run.pendingNotes.length === 0 || run.status !== 'running') return
    if (run.commanderState === 'working') return // Sent when it goes idle.
    const text = run.pendingNotes.splice(0).join('\n')
    try {
      await orca.host.call('terminal.sendText', { terminalId: run.commanderTerminalId, text, enter: true })
    } catch (e) {
      log(run, 'warn', `通知指挥官失败：${String(e)}`, Date.now())
    }
    changed(run)
  }
  const afterGateChange = async (run: Run, gateId: string): Promise<void> => {
    const g = gateStatus(run, gateId)
    if (g.satisfied) {
      await notifyCommander(
        run,
        `[orflow] 关卡「${displayName(nodeById(run.graph, gateId))}」已满足，运行 node ${path.join(home, 'orflow.mjs')} status --run ${run.id} 继续。`
      )
    }
  }

  // ---- gate command conditions ---------------------------------------------------------
  const runGateCommands = async (run: Run, gateId: string): Promise<string> => {
    const gate = nodeById(run.graph, gateId)
    if (!gate || gate.type !== 'gate') fail('invalid_params', `${gateId} 不是关卡节点`)
    const results: string[] = []
    for (let i = 0; i < gate.conditions.length; i++) {
      const c = gate.conditions[i]!
      if (c.kind !== 'command') continue
      const cwd = c.cwd ? path.resolve(run.workspacePath ?? os.homedir(), expandHome(c.cwd)) : run.workspacePath ?? os.homedir()
      const outcome = await new Promise<{ code: number; out: string }>((resolve) => {
        exec(c.cmd, { cwd, timeout: 10 * 60 * 1000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
          const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0
          resolve({ code, out: `${stdout}${stderr}`.slice(-3000) })
        })
      })
      setCondition(run, gateId, i, { met: outcome.code === 0, by: 'command', note: `exit ${outcome.code}`, output: outcome.out }, Date.now())
      results.push(`$ ${c.cmd}\nexit ${outcome.code}\n${outcome.out.trim().split('\n').slice(-15).join('\n')}`)
    }
    changed(run)
    const g = gateStatus(run, gateId)
    if (g.satisfied) await afterGateChange(run, gateId)
    return `${results.join('\n\n') || '这个关卡没有命令条件'}\n\n关卡「${displayName(gate)}」：${g.satisfied ? '已满足' : `还差 ${g.missing.join('；')}`}`
  }

  // ---- workspaces and flow files --------------------------------------------------------
  const listWorkspaces = async (): Promise<WorkspaceRow[]> => {
    const [list, ctx] = await Promise.all([
      orca.host.call('workspace.list', {}),
      orca.host.call('workspace.readContext', {}).catch(() => null)
    ])
    return list.workspaces
      .filter((w) => w.hostId === 'local' || w.hostId === null)
      .map((w) => ({
        id: w.id,
        name: w.name,
        path: w.path,
        branch: w.branch,
        focused: !!ctx && (w.id === ctx.workspaceId || (w.name === ctx.displayName && (w.branch ?? '') === ctx.branch))
      }))
  }
  const findFlows = (root: string): FlowFile[] => {
    const out: FlowFile[] = []
    const walk = (dir: string, depth: number): void => {
      if (depth > 5 || out.length > 200) return
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist' || e.name === 'build') continue
        const full = path.join(dir, e.name)
        if (e.isDirectory()) walk(full, depth + 1)
        else if (e.name.endsWith('.orflow')) {
          let name = e.name
          try {
            name = parseGraph(fs.readFileSync(full, 'utf8')).name || e.name
          } catch {
            // keep the file name
          }
          out.push({ path: full, rel: path.relative(root, full), name })
        }
      }
    }
    walk(root, 0)
    return out
  }

  // ---- starting a run --------------------------------------------------------------------
  const startRun = async (input: { goal: string; workspaceId?: string; file?: string; graphText?: string }): Promise<string> => {
    const goal = input.goal.trim()
    if (!goal) fail('invalid_params', '请输入本次运行的目标')
    let text = input.graphText
    if (text === undefined) {
      if (!input.file) fail('invalid_params', '请选择一个 .orflow 文件')
      try {
        text = fs.readFileSync(input.file, 'utf8')
      } catch (e) {
        fail('invalid_params', `读不到 ${input.file}：${String(e)}`)
      }
    }
    let graph
    try {
      graph = parseGraph(text)
    } catch (e) {
      fail('invalid_params', `流程文件解析失败：${(e as Error).message}`)
    }
    const errors = validateGraph(graph).filter((i) => i.level === 'error')
    if (errors.length) fail('invalid_params', `流程图有错误：${errors.map((i) => i.message).join('；')}`)
    const commander = commanderOf(graph)!
    const commanderAgent = commander.agent || 'claude'
    // Best effort: when Orca cannot be asked, launching still reports a bad agent.
    const offered = await catalog.agents().catch((): AgentOption[] | null => null)
    const offeredIds = offered ? new Set(offered.map((a) => a.id)) : null
    if (offeredIds && !offeredIds.has(commanderAgent)) {
      fail('invalid_params', `指挥官的代理 ${commanderAgent} 不在 Orca 新标签页中可选的代理里，请在画布里换一个`)
    }
    const workspaces = await listWorkspaces()
    const ws = input.workspaceId ? workspaces.find((w) => w.id === input.workspaceId) : workspaces.find((w) => w.focused)
    if (!ws) fail('invalid_params', '找不到要运行的工作区：请先在 Orca 里打开一个工作区')

    const now = Date.now()
    const runId = `r${now.toString(36)}${Math.random().toString(36).slice(2, 5)}`
    const dir = path.join(home, 'runs', runId)
    fs.mkdirSync(dir, { recursive: true })
    const cli = `node ${path.join(home, 'orflow.mjs')}`
    const planPath = path.join(dir, 'plan.md')
    const compileInput = { graph, goal, runId, cli, planPath }
    fs.writeFileSync(path.join(dir, 'graph.json'), JSON.stringify(graph, null, 2))
    fs.writeFileSync(planPath, compilePlan(compileInput))

    const run = createRun({ id: runId, graph, goal, workspaceId: ws.id, workspaceName: ws.name, workspacePath: ws.path, now })
    runs.set(runId, run)
    if (offeredIds) {
      for (const n of graph.nodes) {
        if (n.type === 'agent' && n.agent && !offeredIds.has(n.agent)) {
          log(run, 'warn', `${displayName(n)} 的代理 ${n.agent} 不在 Orca 新标签页中可选的代理里，派活时可能失败`, now)
        }
      }
    }
    try {
      const prompt = kickoffPrompt(compileInput)
      const hostLaunch = async () => (await orca.host.call('agent.launch', { workspaceId: ws.id, agent: commanderAgent, prompt })).terminalId
      let terminalId: string
      if (commander.model) {
        // The host's agent.launch takes no model; the CLI launches the way a new agent tab does.
        try {
          terminalId = await launchAgentViaCli({ agent: commanderAgent, model: commander.model, effort: commander.effort, workspacePath: ws.path, prompt })
        } catch (e) {
          if (!(e instanceof CliMissingError)) throw e
          log(run, 'warn', `${e.message}，指挥官改用默认模型启动，模型 ${commander.model} 未生效`, Date.now())
          terminalId = await hostLaunch()
        }
      } else {
        terminalId = await hostLaunch()
      }
      run.commanderTerminalId = terminalId
      run.nodes[commander.id] = { ...run.nodes[commander.id]!, terminalId }
      const how = commander.model ? ` / ${commander.model}${commander.effort ? ` · ${commander.effort}` : ''}` : ''
      log(run, 'info', `指挥官（${commanderAgent}${how}）已在 ${ws.name} 启动`, Date.now())
    } catch (e) {
      finish(run, 'stopped', undefined, Date.now())
      log(run, 'warn', `启动指挥官失败：${String(e)}`, Date.now())
      changed(run)
      fail('action_failed', `启动指挥官失败：${(e as Error).message}`)
    }
    changed(run)
    return runId
  }

  // ---- the orflow CLI, over a local socket ------------------------------------------------
  type CliRequest = { cmd: string; positional: string[]; flags: Record<string, string | boolean>; run?: string }
  const cliHandlers: Record<string, (req: CliRequest) => Promise<string> | string> = {
    runs: () => {
      const list = [...runs.values()].filter((r) => r.status === 'running')
      return list.length ? list.map((r) => `${r.id}　${r.graph.name}　${r.goal}`).join('\n') : '没有进行中的运行'
    },
    status: (req) => statusText(resolveRun(req.run)),
    plan: (req) => fs.readFileSync(path.join(home, 'runs', resolveRun(req.run).id, 'plan.md'), 'utf8'),
    done: (req) => {
      const run = resolveRun(req.run)
      const nodeId = req.positional[0]
      if (!nodeId) fail('invalid_params', '用法：orflow done <节点id>')
      const err = markDone(run, nodeId, !req.flags.fail, typeof req.flags.summary === 'string' ? req.flags.summary : undefined, Date.now())
      if (err) fail('invalid_params', err)
      changed(run)
      return `${displayName(nodeById(run.graph, nodeId))} 已记为${req.flags.fail ? '失败' : '完成'}。\n\n${statusText(run)}`
    },
    decide: (req) => {
      const run = resolveRun(req.run)
      const [nodeId, branch] = req.positional
      if (!nodeId || !branch) fail('invalid_params', '用法：orflow decide <判断id> <分支>')
      const err = decide(run, nodeId, branch, typeof req.flags.reason === 'string' ? req.flags.reason : undefined, Date.now())
      if (err) fail('invalid_params', err)
      changed(run)
      return `已记录判断结论「${branch}」。\n\n${statusText(run)}`
    },
    check: async (req) => {
      const run = resolveRun(req.run)
      const gateId = req.positional[0]
      if (!gateId) fail('invalid_params', '用法：orflow check <关卡id>')
      return runGateCommands(run, gateId)
    },
    evidence: async (req) => {
      const run = resolveRun(req.run)
      const [gateId, idx] = req.positional
      const note = typeof req.flags.note === 'string' ? req.flags.note : ''
      if (!gateId || idx === undefined || !note) fail('invalid_params', '用法：orflow evidence <关卡id> <条件序号> --note "…"')
      const gate = nodeById(run.graph, gateId)
      const c = gate?.type === 'gate' ? gate.conditions[Number(idx)] : undefined
      if (c && c.kind !== 'evidence') fail('invalid_params', `第 ${idx} 个条件不是「证据」条件${c.kind === 'human' ? '：人工条件只能由用户在侧边栏确认' : ''}`)
      const err = setCondition(run, gateId, Number(idx), { met: true, by: '指挥官', note }, Date.now())
      if (err) fail('invalid_params', err)
      changed(run)
      const g = gateStatus(run, gateId)
      return `已记录证据。关卡「${displayName(gate)}」：${g.satisfied ? '已满足' : `还差 ${g.missing.join('；')}`}`
    },
    finish: (req) => {
      const run = resolveRun(req.run)
      finish(run, 'done', typeof req.flags.summary === 'string' ? req.flags.summary : undefined, Date.now())
      changed(run)
      void orca.host.call('notifications.show', { title: `orflow：${run.graph.name} 完成`, body: run.summary ?? run.goal }).catch(() => {})
      return '运行已结束，请向用户汇报结果。'
    }
  }

  const socketPath = process.env.ORFLOW_SOCKET || path.join(home, 'bridge.sock')
  let server: net.Server | null = null
  try {
    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(path.join(home, 'orflow.mjs'), CLI_SOURCE, { mode: 0o755 })
    try {
      fs.unlinkSync(socketPath)
    } catch {
      // no stale socket
    }
    server = net.createServer((sock) => {
      let buf = ''
      sock.on('data', (d) => {
        buf += d.toString('utf8')
        const nl = buf.indexOf('\n')
        if (nl < 0) return
        const line = buf.slice(0, nl)
        buf = ''
        void (async () => {
          let reply: { ok: boolean; text?: string; error?: string }
          try {
            const req = JSON.parse(line) as CliRequest
            const handler = cliHandlers[req.cmd]
            if (!handler) throw new Error(`未知命令 ${req.cmd}`)
            reply = { ok: true, text: await handler(req) }
          } catch (e) {
            reply = { ok: false, error: (e as Error).message }
          }
          sock.end(`${JSON.stringify(reply)}\n`)
        })()
      })
      sock.on('error', () => {})
    })
    server.on('error', (e) => orca.log(`socket 错误：${String(e)}`))
    server.listen(socketPath)
  } catch (e) {
    orca.log(`启动 orflow CLI 桥接失败：${String(e)}`)
  }
  deactivateHook = () => {
    server?.close()
    try {
      fs.unlinkSync(socketPath)
    } catch {
      // gone
    }
  }

  // ---- panel and editor requests ---------------------------------------------------------
  const byRecent = () => [...runs.values()].sort((a, b) => b.startedAt - a.startedAt)
  orca.panels.handle('runs.list', () => ({ runs: plain(byRecent()) }))
  orca.panels.handle('runs.forGraph', ({ graphId }) => ({ run: plain(byRecent().find((r) => r.graph.id === graphId) ?? null) }))
  orca.panels.handle('workspaces.list', async () => ({ workspaces: await listWorkspaces() }))
  orca.panels.handle('agents.catalog', async () => {
    try {
      return { agents: await catalog.agents(), source: 'orca' as const }
    } catch (e) {
      const agents = AGENT_IDS.map((id) => ({ id, name: id, default: id === 'claude' }))
      return { agents, source: 'fallback' as const, error: (e as Error).message }
    }
  })
  orca.panels.handle('agents.models', async ({ agent }) => {
    try {
      return { models: await catalog.models(agent) }
    } catch (e) {
      // Not a failure: this agent starts with the model from its own config.
      if (e instanceof OrcaCliError && e.code === 'capability_unsupported') return { models: [] }
      return { models: [], error: (e as Error).message }
    }
  })
  orca.panels.handle('flows.list', async ({ workspaceId }) => {
    const ws = (await listWorkspaces()).find((w) => w.id === workspaceId)
    return { files: ws ? findFlows(ws.path) : [] }
  })
  orca.panels.handle('run.start', async (input) => ({ runId: await startRun(input) }))
  orca.panels.handle('run.stop', ({ runId }) => {
    const run = resolveRun(runId)
    finish(run, 'stopped', undefined, Date.now())
    changed(run)
    return { ok: true as const }
  })
  orca.panels.handle('run.delete', ({ runId }) => {
    runs.delete(runId)
    persist()
    orca.panels.post('run.removed', { runId })
    void updateStatusBar()
    return { ok: true as const }
  })
  orca.panels.handle('run.focusCommander', async ({ runId }) => {
    const run = resolveRun(runId)
    if (!run.commanderTerminalId) return { ok: false }
    const r = await orca.host.call('terminal.focus', { terminalId: run.commanderTerminalId })
    return { ok: r.focused }
  })
  orca.panels.handle('gate.set', async ({ runId, gateId, index, met, note }) => {
    const run = resolveRun(runId)
    const err = setCondition(run, gateId, index, { met, by: '用户', note }, Date.now())
    if (err) fail('invalid_params', err)
    changed(run)
    if (met) await afterGateChange(run, gateId)
    else if (note) {
      await notifyCommander(run, `[orflow] 用户没有通过关卡「${displayName(nodeById(run.graph, gateId))}」：${note}`)
    }
    return { ok: true as const }
  })
  orca.panels.handle('gate.check', async ({ runId, gateId }) => ({ text: await runGateCommands(resolveRun(runId), gateId) }))
  orca.panels.handle('node.mark', ({ runId, nodeId, ok, summary }) => {
    const run = resolveRun(runId)
    const err = markDone(run, nodeId, ok, summary, Date.now())
    if (err) fail('invalid_params', err)
    changed(run)
    return { ok: true as const }
  })
  orca.panels.handle('decision.set', async ({ runId, nodeId, branch, reason }) => {
    const run = resolveRun(runId)
    const err = decide(run, nodeId, branch, reason ?? '用户在侧边栏指定', Date.now())
    if (err) fail('invalid_params', err)
    changed(run)
    await notifyCommander(run, `[orflow] 用户把判断「${displayName(nodeById(run.graph, nodeId))}」定为「${branch}」，运行 orflow status 继续。`)
    return { ok: true as const }
  })

  orca.commands.register('orflow.status', () => {
    const active = byRecent().filter((r) => r.status === 'running')
    return active.length ? active.map((r) => statusText(r)).join('\n\n---\n\n') : '没有进行中的 orflow 运行'
  })

  // ---- enforcement hooks ----------------------------------------------------------------
  const ctx = { runs, terminalOwner, dispatchOwner, readFile }

  orca.hooks.on('agent.tool.before', (event) => {
    const command = commandText(event.input)
    if (!command) return
    const decision = decideToolCall(command, event.terminalId, ctx)
    const now = Date.now()
    for (const note of decision.notes) {
      const [, runId, nodeId] = note.split(' ')
      const run = runs.get(runId!)
      if (!run || !nodeId) continue
      const v = checkDispatch(run, nodeId, terminalOwner(event.terminalId)?.nodeId ?? null)
      if (v.ok) approved.set(`${runId}:${nodeId}`, { verdict: v, at: now })
    }
    if (decision.deny) {
      const who = terminalOwner(event.terminalId)
      const run = who ? runs.get(who.runId) : undefined
      if (run) {
        log(run, 'deny', decision.deny, now)
        changed(run)
      }
      return { deny: decision.deny }
    }
  })

  /** Records a dispatch the first time the plugin sees it really happen. */
  const recordDispatch = (who: Who, extra: { terminalId?: string; dispatchId?: string }): Verdict => {
    const run = runs.get(who.runId)
    if (!run) return { ok: true }
    const nr = run.nodes[who.nodeId]
    if (nr?.status === 'running') {
      if (extra.terminalId && !nr.terminalId) nr.terminalId = extra.terminalId
      if (extra.dispatchId) nr.dispatchId = extra.dispatchId
      changed(run)
      return { ok: true }
    }
    const key = `${who.runId}:${who.nodeId}`
    const pre = approved.get(key)
    approved.delete(key)
    const verdict = pre && Date.now() - pre.at < 15 * 60 * 1000 ? pre.verdict : checkDispatch(run, who.nodeId, null)
    if (!verdict.ok) return verdict
    applyDispatch(run, who.nodeId, verdict, Date.now(), extra)
    changed(run)
    return verdict
  }

  orca.hooks.on('agent.prompt.before', (event) => {
    if (event.inputKind !== 'orchestration') return
    const who = findMarker(event.prompt)
    if (!who || !runs.has(who.runId)) return
    const verdict = recordDispatch(who, { terminalId: event.terminalId })
    if (!verdict.ok) {
      const run = runs.get(who.runId)!
      log(run, 'deny', verdict.reason, Date.now())
      changed(run)
      return { deny: `[orflow] ${verdict.reason}` }
    }
  })

  orca.hooks.on('agent.tool.after', (event) => {
    const command = commandText(event.input)
    if (!command) return
    const src = terminalOwner(event.terminalId)
    for (const call of parseOrchestrationCalls(command)) {
      if (call.sub === 'worker-start') {
        const spec = typeof call.flags['--spec'] === 'string' ? call.flags['--spec'] : undefined
        const file = typeof call.flags['--spec-file'] === 'string' ? call.flags['--spec-file'] : undefined
        const who = findMarker(spec) ?? (file ? findMarker(readFile(file)) : null) ?? findMarker(command)
        if (!who || !runs.has(who.runId)) continue
        const dispatchId = dispatchIdFrom(event.output)
        if (!dispatchId) continue // Failed starts have no receipt.
        recordDispatch(who, { dispatchId })
      }
      if (call.sub === 'send' && call.flags['--type'] === 'worker_done' && src) {
        const run = runs.get(src.runId)
        if (!run || nodeById(run.graph, src.nodeId)?.type !== 'agent') continue
        const ok = call.flags['--outcome'] !== 'failed'
        const body = typeof call.flags['--body'] === 'string' ? call.flags['--body'] : typeof call.flags['--subject'] === 'string' ? call.flags['--subject'] : undefined
        if (!markDone(run, src.nodeId, ok, body, Date.now())) changed(run)
      }
    }
  })

  orca.events.on('agent.status.changed', async (event) => {
    const who = terminalOwner(event.terminalId)
    if (!who) return
    const run = runs.get(who.runId)
    if (!run) return
    const state = event.state as AgentState
    if (run.commanderTerminalId === event.terminalId) {
      run.commanderState = state
      const c = commanderOf(run.graph)
      if (c && run.nodes[c.id]) {
        run.nodes[c.id]!.agentState = state
        run.nodes[c.id]!.agentStateAt = event.receivedAt
      }
      changed(run)
      if (state !== 'working') await flushNotes(run)
      return
    }
    const nr = run.nodes[who.nodeId]
    if (nr) {
      nr.agentState = state
      nr.agentStateAt = event.receivedAt
      changed(run)
    }
  })

  void updateStatusBar()
  orca.log(`orflow 已启动：${runs.size} 条运行记录，CLI 在 ${path.join(home, 'orflow.mjs')}`)
}

let deactivateHook: (() => void) | null = null
export function deactivate(): void {
  deactivateHook?.()
  deactivateHook = null
}
