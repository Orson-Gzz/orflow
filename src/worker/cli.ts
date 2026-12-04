// The `orflow` helper CLI the commander runs. The worker writes it to ~/.orflow/orflow.mjs on
// start, so its path never depends on where the plugin is installed. Node built-ins only.

export const CLI_SOURCE = String.raw`#!/usr/bin/env node
// orflow helper CLI: talks to the orflow Orca plugin over a local socket.
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const SOCKET = process.env.ORFLOW_SOCKET || path.join(os.homedir(), '.orflow', 'bridge.sock')
const USAGE = [
  'orflow status   [--run <id>]',
  'orflow plan     [--run <id>]',
  'orflow done     <节点id> [--run <id>] [--summary "..."] [--summary-file <path>] [--fail]',
  'orflow decide   <判断id> <分支> [--run <id>] [--reason "..."]',
  'orflow check    <关卡id> [--run <id>]',
  'orflow evidence <关卡id> <条件序号> [--run <id>] --note "..."',
  'orflow finish   [--run <id>] [--summary "..."]',
  'orflow runs'
].join('\n')

const argv = process.argv.slice(2)
const cmd = argv.shift()
if (!cmd || cmd === '-h' || cmd === '--help') {
  console.log(USAGE)
  process.exit(cmd ? 0 : 1)
}
const positional = []
const flags = {}
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a.startsWith('--')) {
    const key = a.slice(2)
    if (key === 'fail') flags.fail = true
    else flags[key] = argv[++i]
  } else positional.push(a)
}
if (flags['summary-file']) {
  try {
    flags.summary = fs.readFileSync(flags['summary-file'], 'utf8')
  } catch (e) {
    console.error('读不到 --summary-file: ' + e.message)
    process.exit(1)
  }
}
const run = flags.run || process.env.ORFLOW_RUN || undefined

const sock = net.createConnection(SOCKET)
let buf = ''
const timer = setTimeout(() => {
  console.error('orflow 插件 10 分钟内没有回应')
  process.exit(2)
}, 600000)
sock.on('connect', () => {
  sock.write(JSON.stringify({ cmd, positional, flags, run }) + '\n')
})
sock.on('data', (d) => {
  buf += d.toString('utf8')
  const nl = buf.indexOf('\n')
  if (nl < 0) return
  clearTimeout(timer)
  const msg = JSON.parse(buf.slice(0, nl))
  if (msg.ok) {
    console.log(msg.text)
    process.exit(0)
  }
  console.error(msg.error)
  process.exit(1)
})
sock.on('error', (e) => {
  console.error('连不上 orflow 插件（' + SOCKET + '）：' + e.message + '\n请确认 Orca 里 orflow 插件已启用。')
  process.exit(2)
})
`
