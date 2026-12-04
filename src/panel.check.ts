// `orca plugin check` renders the panel once per scenario, with the worker on a mock host.
import { defineCheck } from 'orca/testing'

const workspaces = {
  workspaces: [{ id: 'w1', kind: 'folder', name: 'demo', path: '/tmp', branch: 'main', hostId: 'local' }],
  truncated: false
}

export default defineCheck({
  empty: {
    results: {
      'workspace.list': workspaces,
      'workspace.readContext': { workspaceId: 'w1', branch: 'main', displayName: 'demo', terminals: [] }
    }
  }
})
