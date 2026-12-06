// The orflow sidebar: start runs, follow each node live, tick off gates, approve, stop.
import {
  atom,
  Badge,
  Button,
  Callout,
  Checkbox,
  CodeView,
  Collapsible,
  EmptyState,
  Input,
  plugin,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Stack,
  Tab,
  Table,
  Tabs,
  Text,
  Textarea,
  update,
  type PanelContext
} from 'orca'
import './protocol'
import type { FlowFile, WorkspaceRow } from './protocol'
import { type Run, gateStatus, overview, effectiveConditions } from './shared/engine'
import { describeCondition, displayName, type GateNode, NODE_META, nodeById } from './shared/schema'

type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

const runs = atom<Run[] | null>(null)
const tab = atom('tab', 'runs', { persist: 'plugin' })
const workspaces = atom<WorkspaceRow[]>([])
const wsId = atom('wsId', '', { persist: 'workspace' })
const files = atom<FlowFile[]>([])
const fileSel = atom('fileSel', '', { persist: 'workspace' })
const goal = atom('goal', '')
const busy = atom(false)
const error = atom<string | null>(null)
const output = atom<{ runId: string; text: string } | null>(null)
const notes = atom<Record<string, string>>({})

function upsert(run: Run): void {
  update(runs, (list) => {
    const rest = (list ?? []).filter((r) => r.id !== run.id)
    return [run, ...rest].sort((a, b) => b.startedAt - a.startedAt)
  })
}

async function act(fn: () => Promise<unknown>): Promise<void> {
  set(error, null)
  set(busy, true)
  try {
    await fn()
  } catch (e) {
    set(error, (e as Error).message)
  } finally {
    set(busy, false)
  }
}

async function loadFiles(id: string): Promise<void> {
  if (!id) return
  const answer = await plugin.request('flows.list', { workspaceId: id })
  set(files, answer.files)
  if (!answer.files.some((f) => f.path === read(fileSel))) set(fileSel, answer.files[0]?.path ?? '')
}

async function loadWorkspaces(): Promise<void> {
  const answer = await plugin.request('workspaces.list')
  set(workspaces, answer.workspaces)
  const current = read(wsId)
  if (!answer.workspaces.some((w) => w.id === current)) {
    set(wsId, (answer.workspaces.find((w) => w.focused) ?? answer.workspaces[0])?.id ?? '')
  }
  await loadFiles(read(wsId))
}

async function start(): Promise<void> {
  await act(async () => {
    const answer = await plugin.request(
      'run.start',
      { goal: read(goal), workspaceId: read(wsId) || undefined, file: read(fileSel) || undefined },
      { timeoutMs: 60000 }
    )
    set(goal, '')
    set(tab, 'runs')
    const all = await plugin.request('runs.list')
    set(runs, all.runs)
    void answer
  })
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('run.changed', ({ run }) => upsert(run)))
  ctx.subscriptions.push(
    plugin.on('run.removed', ({ runId }) => update(runs, (list) => (list ?? []).filter((r) => r.id !== runId)))
  )
  void plugin.request('runs.list').then((a) => set(runs, a.runs))
  void loadWorkspaces().catch((e) => set(error, (e as Error).message))
}

const STATUS: Record<string, { label: string; tone: Tone }> = {
  idle: { label: '未开始', tone: 'neutral' },
  running: { label: '运行中', tone: 'accent' },
  done: { label: '完成', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  stopped: { label: '已停止', tone: 'warning' }
}

function nodeTable(run: Run) {
  const rows = run.graph.nodes
    .filter((n) => n.type === 'agent' || n.type === 'commander')
    .map((n) => {
      const r = run.nodes[n.id]
      const model = 'model' in n && n.model ? ` / ${n.model}${n.effort ? ` · ${n.effort}` : ''}` : ''
      const agent = 'agent' in n ? (n.agent ? `${n.agent}${model}` : '未指定') : ''
      const state = r?.agentState === 'blocked' || r?.agentState === 'waiting' ? '需要人工' : r?.agentState === 'working' ? '工作中' : ''
      return {
        key: n.id,
        cells: {
          name: `${NODE_META[n.type].icon} ${displayName(n)}`,
          agent,
          status: `${STATUS[r?.status ?? 'idle']?.label ?? r?.status}${state ? ` · ${state}` : ''}`,
          count: r?.dispatches ?? 0,
          since: r?.startedAt ? { type: 'relative' as const, at: r.startedAt } : null
        }
      }
    })
  return (
    <Table
      label="节点"
      columns={[
        { key: 'name', label: '节点' },
        { key: 'agent', label: '代理', width: 'sm', hideBelow: 'sm' },
        { key: 'status', label: '状态', width: 'md' },
        { key: 'count', label: '次数', width: 'xs', align: 'end', hideBelow: 'md' },
        { key: 'since', label: '开始', width: 'sm', hideBelow: 'md' }
      ]}
      rows={rows}
      maxHeight="md"
    />
  )
}

function gateCard(run: Run, gate: GateNode) {
  const status = gateStatus(run, gate.id)
  const conds = effectiveConditions(run, gate)
  const running = run.status === 'running'
  const hasCommand = gate.conditions.some((c) => c.kind === 'command')
  return (
    <Collapsible
      key={gate.id}
      title={`${NODE_META.gate.icon} ${displayName(gate)}`}
      description={status.satisfied ? '已满足' : `还差 ${status.missing.length} 项`}
      defaultOpen={!status.satisfied}
    >
      <Stack gap="xs">
        {conds.map((c, i) => {
          const s = gate.conditions.length ? run.gates[gate.id]?.[i] : undefined
          const label = describeCondition(run.graph, c)
          if (c.kind === 'human') {
            const key = `${run.id}:${gate.id}:${i}`
            return (
              <Stack key={key} gap="xs">
                <Checkbox
                  label={c.label || '人工确认'}
                  description={s?.note ? `${s.by ?? ''}：${s.note}` : undefined}
                  checked={!!s?.met}
                  disabled={!running || read(busy)}
                  onChange={(checked) =>
                    act(() => plugin.request('gate.set', { runId: run.id, gateId: gate.id, index: i, met: checked }))
                  }
                />
                {!s?.met && running ? (
                  <Input
                    label="驳回理由（回车发给指挥官）"
                    labelHidden
                    placeholder="驳回理由，回车发给指挥官"
                    value={read(notes)[key] ?? ''}
                    onChange={(v) => update(notes, (n) => ({ ...n, [key]: v }))}
                    onSubmit={(v) =>
                      act(async () => {
                        await plugin.request('gate.set', { runId: run.id, gateId: gate.id, index: i, met: false, note: v })
                        update(notes, (n) => ({ ...n, [key]: '' }))
                      })
                    }
                  />
                ) : null}
              </Stack>
            )
          }
          const met = c.kind === 'node-done' ? run.nodes[c.nodeId]?.status === 'done' : !!s?.met
          return (
            <Row key={`${gate.id}:${i}`} gap="xs" justify="between">
              <Text size="sm" truncate>
                {label}
                {s?.note ? `（${s.note}）` : ''}
              </Text>
              <Badge tone={met ? 'success' : 'neutral'}>{met ? '满足' : '未满足'}</Badge>
            </Row>
          )
        })}
        {conds.length === 0 ? <Text muted size="sm">没有条件：上游到了就放行</Text> : null}
        {hasCommand && running ? (
          <Button
            size="sm"
            icon="play"
            variant="outline"
            disabled={read(busy)}
            onPress={() =>
              act(async () => {
                const r = await plugin.request('gate.check', { runId: run.id, gateId: gate.id }, { timeoutMs: 120000 })
                set(output, { runId: run.id, text: r.text })
              })
            }
          >
            运行命令检查
          </Button>
        ) : null}
      </Stack>
    </Collapsible>
  )
}

function decisions(run: Run) {
  if (run.status !== 'running') return null
  const pending = overview(run).pendingDecisions
  if (!pending.length) return null
  return (
    <Stack gap="xs">
      {pending.map((id) => {
        const n = nodeById(run.graph, id)
        const branches = run.graph.edges.filter((e) => e.from === id && e.kind === 'assign').map((e) => e.branch ?? '')
        return (
          <Callout key={id} tone="accent" title={`判断「${displayName(n)}」等待结论`} icon="info">
            <Stack gap="xs">
              <Text size="sm">{n?.type === 'decision' ? n.question : ''}</Text>
              <Text size="xs" muted>
                通常由指挥官判断；你也可以直接指定：
              </Text>
              <Row gap="xs" wrap>
                {branches.map((b) => (
                  <Button
                    key={b}
                    size="sm"
                    variant="outline"
                    disabled={read(busy)}
                    onPress={() => act(() => plugin.request('decision.set', { runId: run.id, nodeId: id, branch: b }))}
                  >
                    {b}
                  </Button>
                ))}
              </Row>
            </Stack>
          </Callout>
        )
      })}
    </Stack>
  )
}

function logView(run: Run) {
  const entries = run.log.slice(-40)
  return (
    <Collapsible title="日志" description={`${run.log.length} 条`}>
      <Stack gap="none">
        {entries.map((e, i) => (
          <Row key={i} gap="xs" align="start">
            <RelativeTime at={e.at} format="short" muted />
            <Text size="xs" tone={e.level === 'deny' ? 'danger' : e.level === 'warn' ? 'warning' : undefined}>
              {e.level === 'deny' ? '拒绝：' : ''}
              {e.text}
            </Text>
          </Row>
        ))}
      </Stack>
    </Collapsible>
  )
}

function runView(run: Run) {
  const st = STATUS[run.status] ?? STATUS.idle!
  const gates = run.graph.nodes.filter((n): n is GateNode => n.type === 'gate')
  const out = read(output)
  return (
    <Collapsible
      key={run.id}
      title={`${run.graph.name}`}
      description={`${st.label} · ${run.goal}`}
      defaultOpen={run.status === 'running'}
    >
      <Stack gap="sm">
        <Row gap="xs" justify="between" wrap>
          <Row gap="xs">
            <Badge tone={st.tone}>{st.label}</Badge>
            <Text size="xs" muted>
              {run.workspaceName ?? ''} · <RelativeTime at={run.startedAt} format="short" />
            </Text>
          </Row>
          <Row gap="xs">
            {run.commanderTerminalId ? (
              <Button size="sm" variant="ghost" icon="terminal" onPress={() => act(() => plugin.request('run.focusCommander', { runId: run.id }))}>
                指挥官
              </Button>
            ) : null}
            {run.status === 'running' ? (
              <Button size="sm" variant="ghost" tone="danger" icon="stop" onPress={() => act(() => plugin.request('run.stop', { runId: run.id }))}>
                停止
              </Button>
            ) : (
              <Button size="sm" variant="ghost" icon="delete" onPress={() => act(() => plugin.request('run.delete', { runId: run.id }))}>
                删除
              </Button>
            )}
          </Row>
        </Row>
        {run.summary ? <Callout tone="success" title="结果">{run.summary}</Callout> : null}
        {decisions(run)}
        {nodeTable(run)}
        {gates.map((g) => gateCard(run, g))}
        {out && out.runId === run.id ? <CodeView label="命令检查输出" code={out.text} maxHeight="md" wrap /> : null}
        {logView(run)}
      </Stack>
    </Collapsible>
  )
}

function runsTab() {
  const list = read(runs)
  if (list === null) return <Text muted>加载中…</Text>
  if (list.length === 0) {
    return (
      <EmptyState icon="blocks" title="还没有运行" description="在「新建运行」里选一个 .orflow 流程图，输入目标，交给指挥官。">
        <Button onPress={() => set(tab, 'new')}>新建运行</Button>
      </EmptyState>
    )
  }
  return <Stack gap="sm">{list.map(runView)}</Stack>
}

function newTab() {
  const ws = read(workspaces)
  const fl = read(files)
  return (
    <Stack gap="sm">
      <Select
        label="工作区"
        value={read(wsId)}
        options={ws.map((w) => ({ value: w.id, label: `${w.name}${w.branch ? ` (${w.branch})` : ''}${w.focused ? ' · 当前' : ''}` }))}
        onChange={(v) => {
          set(wsId, v)
          void loadFiles(v)
        }}
      />
      {fl.length ? (
        <Select
          label="流程图"
          value={read(fileSel)}
          options={fl.map((f) => ({ value: f.path, label: `${f.name} — ${f.rel}` }))}
          onChange={(v) => set(fileSel, v)}
        />
      ) : (
        <Callout tone="warning" title="这个工作区里没有 .orflow 文件">
          用 + 菜单里的「orflow 流程图」新建一个，画好后保存。
        </Callout>
      )}
      <Textarea
        label="本次目标"
        rows={4}
        placeholder="例如：给 utils/date.ts 加时区支持并补单元测试"
        value={read(goal)}
        onChange={(v) => set(goal, v)}
      />
      <Row gap="xs">
        <Button icon="play" disabled={read(busy) || !read(goal).trim() || !read(fileSel)} onPress={start}>
          交给指挥官
        </Button>
        <Button variant="ghost" icon="refresh" onPress={() => act(loadWorkspaces)}>
          刷新
        </Button>
      </Row>
    </Stack>
  )
}

export default function Panel() {
  const err = read(error)
  return (
    <Stack gap="md">
      {err ? (
        <Callout tone="danger" title="出错了" icon="error">
          {err}
        </Callout>
      ) : null}
      <Tabs label="orflow" value={read(tab)} onChange={(v) => set(tab, v)}>
        <Tab value="runs" label="运行" icon="activity">
          {runsTab()}
        </Tab>
        <Tab value="new" label="新建运行" icon="add">
          {newTab()}
        </Tab>
      </Tabs>
    </Stack>
  )
}
