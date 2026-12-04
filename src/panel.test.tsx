import { assert, mockHost, mount, test } from 'orca/testing'
import fs from 'node:fs'
import { applyDispatch, checkDispatch, createRun, markDone, type Run } from './shared/engine'
import { parseGraph } from './shared/schema'
import * as panel from './panel'

const graph = parseGraph(fs.readFileSync(new URL('../templates/dev-team.orflow', import.meta.url), 'utf8'))

function sampleRun(): Run {
  const run = createRun({ id: 'r1', graph, goal: '给日期工具加时区', workspaceId: 'w1', workspaceName: 'proj', now: 1 })
  const v = checkDispatch(run, 'planner', null)
  if (v.ok) applyDispatch(run, 'planner', v, 2)
  markDone(run, 'planner', true, '计划好了', 3)
  return JSON.parse(JSON.stringify(run)) as Run
}

test('lists a run with its nodes and gates, and ticks a human condition', async () => {
  const run = sampleRun()
  const calls: unknown[] = []
  const host = mockHost({
    requests: {
      'runs.list': () => ({ runs: [run] }),
      'workspaces.list': () => ({ workspaces: [{ id: 'w1', name: 'proj', path: '/p', branch: 'main', focused: true }] }),
      'flows.list': () => ({ files: [{ path: '/p/a.orflow', rel: 'a.orflow', name: '开发小队' }] }),
      'gate.set': (input) => {
        calls.push(input)
        return { ok: true }
      }
    }
  })
  const view = await mount(panel, { host })
  assert.deepEqual(view.errors, [])
  const summary = view.summary()
  assert.ok(summary.some((l) => l.includes('6 row')), summary.join('\n'))
  await view.toggle({ label: '我确认这次改动可以合并' })
  assert.deepEqual(calls, [{ runId: 'r1', gateId: 'approval', index: 0, met: true }])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('starts a run from the new-run tab', async () => {
  let started: unknown = null
  const host = mockHost({
    requests: {
      'runs.list': () => ({ runs: [] }),
      'workspaces.list': () => ({ workspaces: [{ id: 'w1', name: 'proj', path: '/p', branch: 'main', focused: true }] }),
      'flows.list': () => ({ files: [{ path: '/p/a.orflow', rel: 'a.orflow', name: '开发小队' }] }),
      'run.start': (input) => {
        started = input
        return { runId: 'r9' }
      }
    }
  })
  const view = await mount(panel, { host })
  await view.select({ label: 'orflow' }, 'new')
  await view.type({ label: '本次目标' }, '修个 bug')
  await view.press({ text: '交给指挥官' })
  assert.deepEqual(started, { goal: '修个 bug', workspaceId: 'w1', file: '/p/a.orflow' })
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
