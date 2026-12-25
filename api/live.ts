import { createServer, type IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import { createProxyServer } from 'httpxy'
import { Sandbox } from '@vercel/sandbox'
import { readFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'

const port = 3000

// Each deployment owns one document catalog. All browsers must reach the same
// Blood process, including when Vercel runs several copies of this function.
async function start(box: Sandbox) {
  const host = new URL(box.domain(port)).host
  await box.runCommand({
    cmd: './tandem',
    env: { TANDEM_HOST: host },
    detached: true
  })
  await box.runCommand({
    cmd: './nginx',
    args: ['-p', '/vercel/', '-c', 'nginx.conf', '-e', 'stderr', '-g', 'daemon off;'],
    detached: true
  })
}

async function install(box: Sandbox) {
  const assets = ['app.js', 'app.css', 'index.html', 'home.html', 'home.js']
  const files = await Promise.all(assets.map(async name => {
    const path = 'web/' + name
    return { path, content: await readFile(path) }
  }))
  await box.writeFiles([
    ...files,
    { path: 'nginx.conf', content: await readFile('nginx.conf') },
    { path: 'nginx', content: await readFile('dist/nginx'), mode: 0o755 },
    { path: 'tandem', content: await readFile('dist/tandem'), mode: 0o755 }
  ])
  await start(box)
}

async function wake() {
  const box = await Sandbox.getOrCreate({
    name: 'board-' + process.env.VERCEL_DEPLOYMENT_ID!.toLowerCase().replaceAll('_', '-'),
    resume: true,
    ports: [port],
    timeout: 15 * 60_000,
    keepLastSnapshots: { count: 1, expiration: 86_400_000 },
    networkPolicy: 'deny-all',
    onCreate: install,
    onResume: start
  })
  const url = box.domain(port)
  // A concurrent visitor may arrive while the first visitor starts Tandem.
  for (let attempt = 0; attempt < 15; attempt++) {
    const response = await fetch(url + '/app.css', { method: 'HEAD', signal: AbortSignal.timeout(2000) }).catch(() => null)
    if (response?.ok) return { url, expires: box.expiresAt?.getTime() ?? Date.now() }
    await wait(300)
  }
  throw new Error('Tandem did not start')
}

// Share one startup across concurrent requests. Recheck the named sandbox
// after its session ends so the next connection can resume the snapshot.
let current: ReturnType<typeof wake> | undefined
async function backend() {
  const cached = current
  if (cached) {
    const target = await cached
    if (target.expires > Date.now()) return target.url
    if (current === cached) current = undefined
  }
  return (await (current ??= wake())).url
}

const proxy = createProxyServer({ changeOrigin: true, upgradeTimeout: 10_000 })
const allowed = new Set(['content-type', 'content-length', 'x-tandem', 'x-board', 'x-participant',
  'connection', 'upgrade', 'sec-websocket-key', 'sec-websocket-version'])

function sameOrigin(req: IncomingMessage) {
  return req.headers.host && req.headers.origin === 'https://' + req.headers.host
}

// Validate the browser origin before translating it to the private upstream.
// Forward only Tandem's cookie and protocol headers.
function prepare(req: IncomingMessage, target: string) {
  const cookie = req.headers.cookie?.split(/;\s*/).find(value => value.startsWith('tandem39173='))
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([key]) => allowed.has(key)))
  if (cookie) headers.cookie = cookie
  if (req.headers.origin) headers.origin = target
  req.headers = headers
}

const server = createServer(async (req, res) => {
  if (req.headers.origin && !sameOrigin(req)) return res.writeHead(403).end()
  try {
    const target = await backend()
    prepare(req, target)
    await proxy.web(req, res, { target })
  } catch (error) {
    current = undefined
    console.error('Tandem HTTP request failed', error)
    if (!res.headersSent) res.writeHead(503)
    res.end()
  }
})

server.on('upgrade', async (req, socket, head) => {
  if (req.url !== '/api/live' || !sameOrigin(req)) return socket.destroy()
  try {
    const target = await backend()
    prepare(req, target)
    await proxy.ws(req, socket as Socket, { target }, head)
  } catch (error) {
    current = undefined
    console.error('Tandem WebSocket failed', error)
    socket.destroy()
  }
})

export default server
