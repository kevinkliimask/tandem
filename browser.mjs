// Run the real Chrome client in separate contexts against a disposable board.
import { chromium } from 'playwright'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const host = '127.0.0.1'
const available = createServer().listen(0, host)
await once(available, 'listening')
const {port} = available.address()
await new Promise(resolve => available.close(resolve))
const origin = 'http://' + host + ':' + port
const dir = await mkdtemp(join(tmpdir(), 'tandem-chrome-'))
const server = spawn('./tandem', [], {
  cwd: import.meta.dirname, stdio: 'inherit',
  env: { ...process.env, TANDEM_PORT: String(port), TANDEM_FILE: join(dir, 'qa.json') }
})
let browser
const errors = []
const sockets = []
const requests = []
const live = page => page.locator('#status[data-state=live]').waitFor()
const text = (page, label) => page.locator('#world .item').filter({ hasText: label }).first().waitFor()
async function tab(width = 1152, height = 780, shared) {
  const context = shared ?? await browser.newContext({ viewport: { width, height } })
  context.setDefaultTimeout(7500)
  const page = await context.newPage()
  // Keep the real connection available to the test without exporting app state.
  await page.addInitScript(() => {
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args)
        window.testSocket = this
        this.addEventListener('message', ({ data }) => {
          if (JSON.parse(data).event === 'update') window.lastUpdate = data
        })
      }
    }
  })
  page.on('pageerror', err => errors.push(err.message))
  page.on('request', request => requests.push(new URL(request.url()).pathname))
  page.on('websocket', ws => {
    const log = { path: new URL(ws.url()).pathname, received: [], sent: [] }
    sockets.push(log)
    ws.on('framereceived', ({payload}) => {
      const {event, id} = JSON.parse(payload)
      log.received.push({event, id})
    })
    ws.on('framesent', ({payload}) => {
      const {last, visible, drag} = JSON.parse(payload)
      log.sent.push({last, visible, drag, at: performance.now()})
    })
  })
  await page.goto(origin)
  await live(page)
  return page
}
async function name(page, label) {
  await page.locator('#people-toggle').click()
  await page.locator('#name').fill(label)
  await page.locator('#name').press('Enter')
  await page.locator('#my-name').filter({ hasText: label }).waitFor()
}
async function note(page, x, y, label) {
  await page.mouse.dblclick(x, y)
  const input = page.locator('#world textarea')
  await input.fill(label)
  await input.press('Escape')
  await live(page)
}
try {
  assert(server.pid)
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const a = await tab()
  const b = await tab()
  await name(a, 'Ada')
  await name(b, 'Bo')
  await a.mouse.move(360, 284)
  await b.locator('#cursors .cursor').filter({hasText:'Ada'}).waitFor()
  await b.mouse.move(902, 440)
  await a.locator('#cursors .cursor').filter({hasText:'Bo'}).waitFor()
  await note(a, 360, 284, 'First idea')
  await text(b, 'First idea')
  await note(b, 850, 430, 'A second voice')
  await text(a, 'A second voice')
  const box = await b.locator('#world .note').filter({hasText:'First idea'}).boundingBox()
  await b.mouse.move(box.x + 45, box.y + 55)
  await b.mouse.down()
  await b.mouse.move(box.x + 145, box.y + 165, {steps: 6})
  await a.waitForFunction(() => [...document.querySelectorAll('#world .note')].some(n => n.style.transform.includes('100px')))
  // Let Ada's cursor time out while Bo stays motionless with a held drag.
  await a.mouse.move(301, 280)
  const ada = b.locator('#cursors .cursor').filter({ hasText: 'Ada' })
  await ada.waitFor()
  await ada.waitFor({ state: 'detached' })
  assert.equal(await b.locator('#online').textContent(), 'On this board · 2')
  await live(a)
  await live(b)
  assert.equal(sockets.length, 2)
  const previews = sockets[1].sent.filter(packet => packet.drag)
  assert(previews.length >= 3 && previews.at(-1).at - previews[0].at >= 3500, 'held drag was not refreshed')
  assert(await a.locator('#world .note').filter({hasText:'First idea'}).evaluate(n=>n.style.transform.includes('100px')))
  await a.mouse.move(321, 298)
  await ada.waitFor()
  await b.mouse.up()
  await a.waitForFunction(x => Math.abs(document.querySelector('#world .note').getBoundingClientRect().x - x) < 1, box.x + 100)
  await live(b)
  const before = sockets[1].received.filter(r => r.event === 'update').at(-1).id
  // Force a real transport loss without reloading the document or clearing its cursor.
  await b.evaluate(() => window.testSocket.close())
  await b.locator('#status').filter({hasText:'Reconnecting'}).waitFor()
  await note(a, 575, 190, 'Written during reconnect')
  await live(b)
  await text(b, 'Written during reconnect')
  assert.equal(sockets.length, 3)
  assert.equal(sockets[2].sent[0].last, before)
  assert(!sockets[2].received.some(r => r.event === 'snapshot'))
  assert(sockets[2].received.some(r => r.event === 'update'))
  assert.equal(await b.locator('#my-name').textContent(), 'Bo')
  await b.close()
  await a.waitForFunction(() => document.getElementById('online').textContent.endsWith('1'))
  const phone = await tab(390, 844)
  await text(phone, 'Written during reconnect')
  assert.equal(await phone.locator('#world .item').count(), 3)
  assert.equal(sockets[3].sent[0].last, '')
  assert(sockets[3].received.some(r => r.event === 'snapshot'))
  const sibling = await tab(1152, 780, a.context())
  await a.waitForFunction(() => document.querySelector('#people small')?.textContent === '2 tabs' &&
    document.querySelectorAll('#people li').length === 2)
  assert.equal(await sibling.locator('#my-name').textContent(), 'Ada')
  await name(sibling, 'Ada L')
  await a.locator('#my-name').filter({ hasText: 'Ada L' }).waitFor()
  await sibling.mouse.move(840, 180)
  await a.locator('#cursors .cursor').filter({ hasText: 'Your other tab' }).waitFor()
  await phone.locator('#cursors .cursor').filter({ hasText: 'Ada L' }).first().waitFor({ state: 'attached' })
  await note(sibling, 840, 180, 'Same guest, second tab')
  await text(a, 'Same guest, second tab')
  await phone.waitForFunction(() => document.querySelectorAll('#world .item').length === 4 &&
    document.querySelector('#people small')?.textContent === '2 tabs')
  const sharedCursor = sockets[0].received.filter(frame => frame.event === 'update').at(-1).id
  await a.evaluate(() => window.testSocket.close())
  await a.locator('#status').filter({ hasText: 'Reconnecting' }).waitFor()
  await note(sibling, 245, 535, 'Missed in the first tab')
  await live(a)
  await text(a, 'Missed in the first tab')
  await a.waitForFunction(() => document.querySelector('#people small')?.textContent === '2 tabs' &&
    document.querySelectorAll('#people li').length === 2)
  assert.equal(await a.locator('#my-name').textContent(), 'Ada L')
  assert.equal(sockets[5].sent[0].last, sharedCursor)
  assert(!sockets[5].received.some(frame => frame.event === 'snapshot'))
  // Creating a note and saving its text are separate commits. Compare the
  // replay with the exact ordered suffix observed by the connected phone.
  await phone.waitForFunction(() => document.getElementById('world').textContent.includes('Missed in the first tab'))
  const updateIds = socket => socket.received.filter(frame => frame.event === 'update').map(frame => frame.id)
  const observed = updateIds(sockets[3])
  assert(observed.includes(sharedCursor))
  const suffix = observed.slice(observed.indexOf(sharedCursor) + 1)
  assert(suffix.length > 0)
  assert.deepEqual(updateIds(sockets[5]), suffix)
  await a.close()
  await phone.waitForFunction(() => !document.querySelector('#people small') &&
    document.querySelectorAll('#people li').length === 2)
  await sibling.close()
  await phone.waitForFunction(() => document.getElementById('online').textContent.endsWith('1') &&
    !document.querySelector('#cursors .cursor'))
  assert.equal(sockets.length, 6)
  // Redeliver one update, then inject an invalid snapshot that would clear
  // the board if the application replaced its document before checking the ID.
  const observedFrames = await phone.evaluate(() => {
    const socket = window.testSocket
    const deliver = data => socket.dispatchEvent(new MessageEvent('message', { data }))
    deliver(window.lastUpdate)
    const duplicateIgnored = socket.readyState === WebSocket.OPEN
    const { id } = JSON.parse(window.lastUpdate)
    deliver(JSON.stringify({ event: 'snapshot', id: id + ':invalid', data: { items: [] } }))
    return { duplicateIgnored, items: document.querySelectorAll('#world .item').length,
      recovering: document.getElementById('status').textContent === 'Reconnecting' }
  })
  assert.deepEqual(observedFrames, { duplicateIgnored: true, items: 5, recovering: true })
  await live(phone)
  assert.equal(sockets.length, 7)
  assert.equal(sockets[6].sent[0].last, '')
  assert(sockets[6].received.some(frame => frame.event === 'snapshot'))
  assert.equal(await phone.locator('#world .item').count(), 5)
  assert(sockets.every(s => s.path === '/api/live'))
  assert(!requests.includes('/api/pointer') && !requests.includes('/api/events'))
  // Open a separate board while the original tab keeps its five objects.
  const owner = await tab()
  await owner.locator('#board-toggle').click()
  await owner.locator('#board-name').fill('Design review')
  await owner.locator('#new-board button').click()
  await owner.locator('#board-title').filter({ hasText: 'Design review' }).waitFor()
  await live(owner)
  assert.equal(await owner.locator('#world .item').count(), 0)
  assert.equal(await phone.locator('#world .item').count(), 5)
  await owner.context().grantPermissions(['clipboard-write','clipboard-read'], {origin})
  async function copyLink(selector) {
    await owner.locator('#share').click()
    await owner.locator(selector).click()
    await owner.locator('#share-panel').waitFor({state:'hidden'})
    const url = await owner.evaluate(() => navigator.clipboard.readText())
    assert(url.startsWith(origin + '/#') && new URL(url).hash.length === 49)
    return url
  }
  const viewerLink = await copyLink('#copy-view')
  const editLink = await copyLink('#copy-edit')
  assert.equal(owner.url(), editLink)
  assert.notEqual(viewerLink, editLink)
  const reader = await tab(375, 700)
  await reader.goto(viewerLink)
  await reader.locator('#board-title').filter({hasText:'Design review'}).waitFor()
  await live(reader)
  assert(await reader.locator('.tools').isHidden())
  await reader.mouse.dblclick(165, 310)
  assert.equal(await reader.locator('#world .item').count(), 0)
  await reader.mouse.move(110, 220)
  await owner.locator('#cursors .cursor').first().waitFor()
  await note(owner, 530, 315, 'Only in design review')
  await text(reader, 'Only in design review')
  assert.equal(await phone.locator('#world .item').count(), 5)
  await reader.locator('#share').click()
  assert(await reader.locator('#copy-edit').isHidden())
  assert(await reader.locator('#copy-view').isVisible())
  assert(await reader.evaluate(() => document.querySelector('.brand').getBoundingClientRect().right <
    document.querySelector('.team').getBoundingClientRect().left))
  await reader.goto(origin + '/#invalid')
  await reader.locator('#status').filter({hasText:'Unavailable'}).waitFor()
  await reader.locator('#home-board').click()
  await live(reader)
  assert.equal(await reader.locator('#world .item').count(), 5)
  await owner.close()
  await reader.close()
  console.log('Passed board creation, both share links, mobile viewer, isolated edits, pointing and invalid invite recovery.')
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ date: new Date().toISOString(), chrome: browser.version(), sockets: sockets.length,
    cursors: 'both directions', contributions: 5, sharedGuest: 'two tabs, shared rename, independent cursor, replay and departure', drag: 'held preview and saved move', idle: 'cursor expired and returned on the same connection', reconnectFrom: before,
    recovered: sockets[2].received.filter(r=>r.event==='update').map(r=>r.id),
    phone: 'fresh snapshot', sharedCursor, sharedReplay: suffix, observedFrames, errors }))
} catch (error) {
  console.error(JSON.stringify({errors, sockets: sockets.map(s=>({path:s.path, received:s.received.slice(-6)}))}))
  throw error
} finally {
  await browser?.close()
  if (server.exitCode === null && server.signalCode === null) {
    const closed = once(server, 'exit')
    server.kill()
    await closed
  }
  await rm(dir, {recursive:true, force:true})
}
