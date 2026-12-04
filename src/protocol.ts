// The panel/editor <-> worker contract, declared once for every surface.
import type { Run } from './shared/engine'

export type WorkspaceRow = { id: string; name: string; path: string; branch: string | null; focused: boolean }
export type FlowFile = { path: string; rel: string; name: string }

declare module 'orca' {
  interface PluginRequests {
    'runs.list': { output: { runs: Run[] } }
    'runs.forGraph': { input: { graphId: string }; output: { run: Run | null } }
    'workspaces.list': { output: { workspaces: WorkspaceRow[] } }
    'flows.list': { input: { workspaceId: string }; output: { files: FlowFile[] } }
    /** Starts a run from a file path (panel) or the open document's text (editor). */
    'run.start': {
      input: { goal: string; workspaceId?: string; file?: string; graphText?: string }
      output: { runId: string }
    }
    'run.stop': { input: { runId: string }; output: { ok: true } }
    'run.delete': { input: { runId: string }; output: { ok: true } }
    'run.focusCommander': { input: { runId: string }; output: { ok: boolean } }
    'gate.set': {
      input: { runId: string; gateId: string; index: number; met: boolean; note?: string }
      output: { ok: true }
    }
    'gate.check': { input: { runId: string; gateId: string }; output: { text: string } }
    'node.mark': {
      input: { runId: string; nodeId: string; ok: boolean; summary?: string }
      output: { ok: true }
    }
    'decision.set': {
      input: { runId: string; nodeId: string; branch: string; reason?: string }
      output: { ok: true }
    }
  }
  interface PluginPanelEvents {
    'run.changed': { run: Run }
    'run.removed': { runId: string }
  }
}
