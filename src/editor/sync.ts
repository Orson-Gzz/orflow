// The only editor code that talks to Orca's document: decode, encode and a by-id merge, so an
// agent (the commander included) can write the .orflow file while the canvas has unsaved edits.
import { type Edge, type FlowNode, type Graph, parseGraph, serializeGraph } from '../shared/schema'

export type Doc = { graph: Graph | null; error: string | null; text: string }

export function decodeDoc(text: string): Doc {
  try {
    return { graph: parseGraph(text), error: null, text }
  } catch (e) {
    return { graph: null, error: (e as Error).message, text }
  }
}

export function encodeDoc(doc: Doc): string {
  return doc.graph ? serializeGraph(doc.graph) : doc.text
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function mergeList<T extends { id: string }>(base: T[], outside: T[], mine: T[]): T[] {
  const b = new Map(base.map((x) => [x.id, x]))
  const o = new Map(outside.map((x) => [x.id, x]))
  const m = new Map(mine.map((x) => [x.id, x]))
  const out: T[] = []
  const ids = [...outside.map((x) => x.id), ...mine.map((x) => x.id).filter((id) => !o.has(id))]
  for (const id of ids) {
    const bx = b.get(id)
    const ox = o.get(id)
    const mx = m.get(id)
    if (bx) {
      if (!ox || !mx) continue // Deleted on one side.
      out.push(same(mx, bx) ? ox : mx)
    } else {
      const pick = mx ?? ox
      if (pick) out.push(pick)
    }
  }
  return out
}

export function mergeGraph(base: Graph, outside: Graph, mine: Graph): Graph {
  const pick = <K extends keyof Graph>(k: K): Graph[K] => (same(mine[k], base[k]) ? outside[k] : mine[k])
  const nodes = mergeList<FlowNode>(base.nodes, outside.nodes, mine.nodes)
  const ids = new Set(nodes.map((n) => n.id))
  const edges = mergeList<Edge>(base.edges, outside.edges, mine.edges).filter((e) => ids.has(e.from) && ids.has(e.to))
  return { version: 1, id: pick('id'), name: pick('name'), description: pick('description'), viewport: pick('viewport'), nodes, edges }
}

export function mergeDoc(base: Doc, outside: Doc, mine: Doc): Doc {
  if (!base.graph || !outside.graph || !mine.graph) return outside
  const graph = mergeGraph(base.graph, outside.graph, mine.graph)
  return { graph, error: null, text: serializeGraph(graph) }
}

export function start() {
  const document = orca.document
  if (!document) throw new Error('this file runs as a custom editor')
  return document.session<Doc>({
    decode: (content) => decodeDoc(content.kind === 'text' ? content.text : ''),
    encode: (doc) => ({ kind: 'text', text: encodeDoc(doc) }),
    merge: mergeDoc,
    debounceMs: 400
  })
}
