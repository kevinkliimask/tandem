import { Sandbox } from '@vercel/sandbox'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'

// Compile in the same Linux image as the runtime. Only source files enter
// this temporary sandbox, never the deployment environment or Git credentials.
const box = await Sandbox.create({ persistent: false, timeout: 15 * 60_000 })
try {
  const sources = ['setup', 'build', 'package.lock', 'workspace.blood', 'nginx.conf',
    ...(await readdir('server')).filter(file => file.endsWith('.blood')).map(file => 'server/' + file)]
  await box.writeFiles(await Promise.all(sources.map(async path => ({ path: 'app/' + path, content: await readFile(path) }))))

  async function run(script: string, sudo = false) {
    const result = await box.runCommand({
      cmd: 'sh', args: ['-ec', script], sudo, stdout: process.stdout, stderr: process.stderr
    })
    if (result.exitCode !== 0) throw new Error('Linux build failed with exit ' + result.exitCode)
  }
  await run(`
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends clang >/tmp/clang.log
    cd /tmp
    apt-get download nginx
    dpkg-deb -x nginx_*.deb /tmp/pkg
  `, true)
  await run(`
    cd app
    /tmp/pkg/usr/sbin/nginx -t -p /vercel/app/ -c nginx.conf -e stderr
    mkdir -p web
    sh setup --server-only
    sh build --server-only
  `)
  await mkdir('dist', { recursive: true })
  for (const [path, destination] of [
    ['app/tandem', 'dist/tandem'], ['/tmp/pkg/usr/sbin/nginx', 'dist/nginx'], ['app/web/realtime.mts', 'web/realtime.mts']
  ]) {
    const content = await box.readFileToBuffer({ path })
    if (!content?.length) throw new Error('Missing build output ' + path)
    await writeFile(destination, content)
  }
} finally {
  await box.stop()
}
