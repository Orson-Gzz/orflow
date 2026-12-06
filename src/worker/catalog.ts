// What Orca's new-tab menu offers, read through the Orca CLI: the agents (`orca agent installed`),
// each agent's models (`orca agent models`), and a launch with a model (`orca agent launch`), which
// the plugin host's agent.launch cannot do. The host API has no call for any of these.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { AgentOption, EffortOption, ModelOption } from '../protocol'

/** The orca command could not be started at all, so nothing ran. */
export class CliMissingError extends Error {}

/** Orca answered with a failure; `code` is its error code, such as `capability_unsupported`. */
export class OrcaCliError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined
  ) {
    super(message)
  }
}

/** Where the `orca` CLI is: an override, the bin dir Orca names, the app bundle, or PATH. */
export function resolveOrcaCli(env: NodeJS.ProcessEnv = process.env, execPath = process.execPath): string {
  if (env.ORFLOW_ORCA_CLI) return env.ORFLOW_ORCA_CLI
  const candidates: string[] = []
  if (env.ORCA_CLI_BIN_DIR) candidates.push(path.join(env.ORCA_CLI_BIN_DIR, 'orca'))
  const app = /^(.*?\.app)[/\\]Contents[/\\]/.exec(execPath)
  if (app) candidates.push(path.join(app[1]!, 'Contents', 'Resources', 'bin', 'orca'))
  for (const c of candidates) if (fs.existsSync(c)) return c
  return 'orca'
}

type Json = Record<string, unknown>
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)

/** cmd.exe quoting, for Windows where orca is a .cmd shim that needs a shell. */
function winQuote(arg: string): string {
  return `"${arg.replace(/\r?\n/g, ' ').replace(/"/g, '""')}"`
}

/** Runs `orca <args> --json` and returns its `result`; throws with Orca's own message on failure. */
export function runOrcaJson(args: string[], opts: { timeoutMs: number; cwd?: string }): Promise<unknown> {
  const cli = resolveOrcaCli()
  const win = process.platform === 'win32'
  const argv = [...args, '--json']
  return new Promise((resolve, reject) => {
    execFile(
      win ? winQuote(cli) : cli,
      win ? argv.map(winQuote) : argv,
      { timeout: opts.timeoutMs, maxBuffer: 8 * 1024 * 1024, cwd: opts.cwd, shell: win, windowsHide: true },
      (err, stdout, stderr) => {
        let parsed: unknown
        try {
          parsed = JSON.parse(String(stdout))
        } catch {
          parsed = undefined
        }
        if (isObj(parsed) && typeof parsed.ok === 'boolean') {
          if (parsed.ok) return resolve(parsed.result)
          const e = parsed.error
          const message = (isObj(e) && str(e.message)) || str(e) || 'Orca 返回了失败'
          return reject(new OrcaCliError(message.replace(/[.。]\s*$/, ''), isObj(e) ? str(e.code) : undefined))
        }
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          return reject(new CliMissingError(`找不到 orca 命令（${cli}）`))
        }
        if (err && (err as { killed?: boolean }).killed) return reject(new Error(`orca ${args.slice(0, 2).join(' ')} 超时`))
        const detail = String(stderr).trim().split('\n')[0] || err?.message || '输出不是 JSON'
        reject(new Error(`orca ${args.slice(0, 2).join(' ')} 失败：${detail}`))
      }
    )
  })
}

export function parseInstalled(result: unknown): AgentOption[] {
  const list = isObj(result) && Array.isArray(result.agents) ? result.agents : []
  const out: AgentOption[] = []
  for (const a of list) {
    const id = isObj(a) ? str(a.id) : undefined
    if (!id || out.some((x) => x.id === id)) continue
    out.push({ id, name: str((a as Json).name) ?? id, default: (a as Json).default === true })
  }
  return out
}

function parseEfforts(v: unknown): EffortOption[] {
  if (!Array.isArray(v)) return []
  return v.flatMap((e) => {
    const value = isObj(e) ? str(e.value) : undefined
    return value ? [{ value, label: str((e as Json).label) ?? value }] : []
  })
}

export function parseModels(result: unknown): ModelOption[] {
  const list = isObj(result) && Array.isArray(result.models) ? result.models : []
  const out: ModelOption[] = []
  for (const m of list) {
    const id = isObj(m) ? str(m.id) : undefined
    if (!id || out.some((x) => x.id === id)) continue
    const rec = m as Json
    const model: ModelOption = { id, label: str(rec.label) ?? id, isDefault: rec.isDefault === true, efforts: parseEfforts(rec.efforts) }
    const description = str(rec.description)
    if (description) model.description = description
    const defaultEffort = str(rec.defaultEffort)
    if (defaultEffort) model.defaultEffort = defaultEffort
    out.push(model)
  }
  return out
}

type Run = typeof runOrcaJson
const AGENTS_TTL = 30 * 1000
const MODELS_TTL = 10 * 60 * 1000

/** Caches what Orca says; one request at a time per question, and failures are not kept. */
export function createCatalog(run: Run = runOrcaJson) {
  type Entry<T> = { at: number; value: Promise<T> }
  let agents: Entry<AgentOption[]> | null = null
  const models = new Map<string, Entry<ModelOption[]>>()
  const fresh = <T>(e: Entry<T> | null | undefined, ttl: number): e is Entry<T> => !!e && Date.now() - e.at < ttl

  return {
    agents(): Promise<AgentOption[]> {
      if (fresh(agents, AGENTS_TTL)) return agents.value
      const entry: Entry<AgentOption[]> = { at: Date.now(), value: run(['agent', 'installed'], { timeoutMs: 15000 }).then(parseInstalled) }
      agents = entry
      entry.value.catch(() => {
        if (agents === entry) agents = null
      })
      return entry.value
    },
    models(agent: string): Promise<ModelOption[]> {
      const cached = models.get(agent)
      if (fresh(cached, MODELS_TTL)) return cached.value
      // The first query waits for the provider to list its models.
      const entry: Entry<ModelOption[]> = { at: Date.now(), value: run(['agent', 'models', '--agent', agent], { timeoutMs: 90000 }).then(parseModels) }
      models.set(agent, entry)
      entry.value.catch(() => {
        if (models.get(agent) === entry) models.delete(agent)
      })
      return entry.value
    }
  }
}

export type Catalog = ReturnType<typeof createCatalog>

/** Starts an agent the way a new agent tab does, with a model; returns its terminal handle. */
export async function launchAgentViaCli(
  input: { agent: string; model?: string; effort?: string; workspacePath: string; prompt?: string },
  run: Run = runOrcaJson
): Promise<string> {
  const args = ['agent', 'launch', '--agent', input.agent, '--worktree', `path:${input.workspacePath}`, '--surface', 'terminal']
  if (input.model) {
    args.push('--model', input.model)
    if (input.effort) args.push('--effort', input.effort)
  }
  if (input.prompt) args.push('--prompt', input.prompt)
  const result = await run(args, { timeoutMs: 120000, cwd: input.workspacePath })
  const outcome = isObj(result) ? result.outcome : undefined
  const handle = isObj(outcome) ? str(outcome.handle) : undefined
  if (!handle) throw new Error('orca agent launch 没有返回终端')
  return handle
}
