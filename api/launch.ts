import type { IncomingMessage, ServerResponse } from 'node:http'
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
    let content = await readFile(path, 'utf8')
    if (name === 'index.html') {
      const launcher = 'https://' + process.env.VERCEL_PROJECT_PRODUCTION_URL
      content = content.replace('<head>', '<head><meta name="launcher" content="' + launcher + '">')
    }
    return { path, content }
  }))
  await box.writeFiles([
    ...files,
    { path: 'nginx.conf', content: await readFile('nginx.conf') },
    { path: 'nginx', content: await readFile('dist/nginx'), mode: 0o755 },
    { path: 'tandem', content: await readFile('dist/tandem'), mode: 0o755 }
  ])
  await start(box)
}

export default async function launch(req: IncomingMessage & { query: { board?: string } }, res: ServerResponse) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Referrer-Policy', 'no-referrer')
  const id = req.query.board
  const path = typeof id === 'string' && /^[a-z][a-z0-9]{23}$/.test(id) ? '/b/' + id : '/'
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end()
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
    if (response?.ok) {
      res.writeHead(307, { Location: url + path })
      return res.end()
    }
    await wait(300)
  }
  res.writeHead(503).end('Tandem is starting. Reload to try again.')
}
