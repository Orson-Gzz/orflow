// The canvas styles, themed from Orca's --orca-* variables.
export const CSS = `
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; overflow: hidden; }
body { font: 13px/1.4 -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif;
  color: var(--orca-foreground); background: var(--orca-background); }
button, input, select, textarea { font: inherit; color: inherit; }
#app { display: flex; flex-direction: column; height: 100vh; }
.toolbar { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border-bottom: 1px solid var(--orca-border);
  background: var(--orca-card); flex-wrap: wrap; }
.toolbar .sep { width: 1px; height: 20px; background: var(--orca-border); margin: 0 4px; }
.toolbar .grow { flex: 1; }
.btn { border: 1px solid var(--orca-border); background: var(--orca-background); border-radius: 6px; padding: 3px 8px;
  cursor: pointer; white-space: nowrap; }
.btn:hover { background: var(--orca-accent); color: var(--orca-accent-foreground); }
.btn.primary { background: var(--orca-primary); color: var(--orca-primary-foreground); border-color: transparent; }
.btn.on { background: var(--orca-accent); color: var(--orca-accent-foreground); font-weight: 600; }
.btn.danger { color: var(--orca-destructive); }
.btn:disabled { opacity: .5; cursor: default; }
.seg { display: inline-flex; }
.seg .btn { border-radius: 0; }
.seg .btn:first-child { border-radius: 6px 0 0 6px; }
.seg .btn:last-child { border-radius: 0 6px 6px 0; border-left: 0; }
.badge { font-size: 11px; padding: 1px 6px; border-radius: 10px; background: var(--orca-muted); color: var(--orca-muted-foreground); }
.badge.err { background: var(--orca-destructive); color: var(--orca-destructive-foreground); }
.badge.warn { background: #f59e0b33; color: #b45309; }
.goal { width: 240px; padding: 3px 8px; border: 1px solid var(--orca-input); border-radius: 6px; background: var(--orca-background); }
.main { flex: 1; display: flex; min-height: 0; }
.canvas { flex: 1; position: relative; overflow: hidden; cursor: grab;
  background-image: radial-gradient(var(--orca-border) 1px, transparent 1px); background-size: 20px 20px; }
.canvas.panning { cursor: grabbing; }
.world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
svg.edges { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
svg.edges .hit { stroke: transparent; stroke-width: 14; fill: none; pointer-events: stroke; cursor: pointer; }
svg.edges .line { fill: none; stroke: var(--orca-muted-foreground); stroke-width: 1.6; }
svg.edges .line.duplex { stroke: #059669; }
svg.edges .line.loop { stroke-dasharray: 6 4; stroke: #9333ea; }
svg.edges .line.sel { stroke: var(--orca-ring); stroke-width: 2.6; }
svg.edges .line.temp { stroke: var(--orca-ring); stroke-dasharray: 4 4; }
svg.edges text { font-size: 11px; fill: var(--orca-foreground); paint-order: stroke; stroke: var(--orca-background);
  stroke-width: 4px; pointer-events: none; }
.node { position: absolute; width: 190px; border: 1.5px solid var(--orca-border); border-left-width: 5px; border-radius: 8px;
  background: var(--orca-card); color: var(--orca-card-foreground); padding: 6px 8px 7px; cursor: default;
  box-shadow: 0 1px 3px #0001; user-select: none; }
.node.sel { outline: 2px solid var(--orca-ring); outline-offset: 2px; }
.node .title { display: flex; align-items: center; gap: 5px; font-weight: 600; }
.node .title .name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.node .kind { font-size: 10px; color: var(--orca-muted-foreground); font-weight: 400; }
.node .agent { font-size: 11px; margin-top: 2px; color: var(--orca-muted-foreground); }
.node .agent.missing { color: #b45309; }
.node .desc { font-size: 11px; margin-top: 3px; color: var(--orca-muted-foreground); display: -webkit-box;
  -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.node .status { position: absolute; top: -9px; right: 8px; font-size: 10px; padding: 0 6px; border-radius: 8px;
  background: var(--orca-muted); color: var(--orca-muted-foreground); }
.node .status.running { background: #2563eb; color: #fff; }
.node .status.done { background: #16a34a; color: #fff; }
.node .status.failed { background: #dc2626; color: #fff; }
.node .status.wait { background: #f59e0b; color: #fff; }
.node.decision { border-radius: 18px; }
.node.fork, .node.gate { width: 150px; }
.node .port { position: absolute; right: -8px; top: 50%; margin-top: -7px; width: 14px; height: 14px; border-radius: 50%;
  background: var(--orca-background); border: 2px solid var(--orca-ring); cursor: crosshair; opacity: .35; }
.node:hover .port, .node.sel .port { opacity: 1; }
.node.issue { box-shadow: 0 0 0 2px #f59e0b88; }
.inspector { width: 300px; border-left: 1px solid var(--orca-border); background: var(--orca-card); overflow-y: auto; padding: 10px 12px; }
.inspector h3 { margin: 2px 0 8px; font-size: 14px; }
.inspector .help { color: var(--orca-muted-foreground); font-size: 12px; }
.field { display: flex; flex-direction: column; gap: 3px; margin-bottom: 9px; }
.field label { font-size: 11px; color: var(--orca-muted-foreground); }
.field input, .field select, .field textarea { width: 100%; padding: 4px 6px; border: 1px solid var(--orca-input);
  border-radius: 6px; background: var(--orca-background); }
.field textarea { resize: vertical; min-height: 54px; }
.row { display: flex; gap: 6px; align-items: center; }
.cond { border: 1px solid var(--orca-border); border-radius: 6px; padding: 6px; margin-bottom: 6px; }
.issues { max-height: 96px; overflow-y: auto; border-top: 1px solid var(--orca-border); background: var(--orca-card); padding: 4px 10px; font-size: 12px; }
.issues div { cursor: pointer; padding: 1px 0; }
.issues .error { color: var(--orca-destructive); }
.issues .warning { color: #b45309; }
.banner { padding: 6px 10px; background: var(--orca-muted); border-bottom: 1px solid var(--orca-border); font-size: 12px;
  display: flex; gap: 8px; align-items: center; }
.banner.error { background: var(--orca-destructive); color: var(--orca-destructive-foreground); }
.hint { position: absolute; left: 10px; bottom: 8px; font-size: 11px; color: var(--orca-muted-foreground); pointer-events: none; }
`
