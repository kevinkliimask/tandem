// node --experimental-strip-types smoke.ts [--expiry] [--traffic]  |  Run against an isolated ./tandem and temporary board.
import { createId } from '@paralleldrive/cuid2'
import type { Identity, Item, Links, Person, Pointer, Roster, Snapshot, Tab, Update } from './web/types.ts'
import WebSocket from 'ws'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const expiry = process.argv.includes('--expiry')
const traffic = process.argv.includes('--traffic')
const dir = await mkdtemp(join(tmpdir(), 'tandem-test-'))
type Events = { joined: Identity; snapshot: Snapshot; update: Update; presence: Roster }
type Frame<T extends keyof Events> = { event: T; data: Events[T]; id: T extends 'snapshot' | 'update' ? string : undefined }
type Message = { [K in keyof Events]: Frame<K> }[keyof Events]
let base: string, signal: AbortSignal
const initialBoard = { name: 'Test', editor: createId(), viewer: createId() }

async function createBoard(cookie: string, links: Links, status = 201) {
  const response = await fetch(base + '/api/boards', {
    method: 'POST', signal, headers: { cookie, 'Content-Type': 'application/json', 'X-Tandem': '1' },
    body: JSON.stringify(links)
  })
  assert.equal(response.status, status)
  await response.text()
}

async function runServer(test: () => Promise<void>, fresh = false) {
  // A new origin keeps fetch from reusing a connection to a stopped fixture.
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address()
  assert(address && typeof address !== 'string')
  const { port } = address
  base = 'http://127.0.0.1:' + port
  await new Promise(resolve => probe.close(resolve))
  const child = spawn('./tandem', [], {
    cwd: import.meta.dirname,
    stdio: 'ignore',
    env: { ...process.env, TANDEM_PORT: String(port), TANDEM_FILE: join(dir, test === mixedTraffic ? 'traffic.json' : test === sharedSession ? 'tabs.json' : 'board.json') },
  })
  await once(child, 'spawn')
  const lifetime = new AbortController()
  signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(traffic ? 145000 : expiry ? 45000 : 15000)])
  const stop = () => lifetime.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    for (let i = 0; ; i++) {
      assert(child.exitCode === null && child.signalCode === null, 'tandem exited before startup')
      try {
        const ready = await fetch(base, { signal })
        await ready.text()
        assert.equal(ready.status, 200)
        if (fresh) await createBoard(ready.headers.get('set-cookie')!.split(';')[0], initialBoard)
        break
      } catch (error) {
        if (!(error instanceof Error) || (error.cause as NodeJS.ErrnoException)?.code !== 'ECONNREFUSED' || i >= 320) throw error
        await delay(25)
      }
    }
    await test()
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    lifetime.abort()
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill()
      const force = setTimeout(() => child.kill('SIGKILL'), 1500)
      try { await exited } finally { clearTimeout(force) }
    }
  }
}

async function participant(name: string, last = '', autoPong = true, sessionCookie = '', room = initialBoard.editor) {
  const page = await fetch(base, { signal, headers: { cookie: sessionCookie } })
  await page.text()
  const session = page.headers.get('set-cookie')
  if (sessionCookie) assert.equal(session, null, 'existing session was replaced')
  else assert(session && /;\s*HttpOnly\b/i.test(session), 'missing HttpOnly session cookie')
  const cookie = sessionCookie || session!.split(';')[0]
  const headers: Record<string, string> = { cookie, 'X-Board': room, 'Content-Type': 'application/json', 'X-Tandem': '1' }
  async function post(path: string, body: unknown, expected: number[] = [204]): Promise<Update | number> {
    const response = await fetch(base + '/api/' + path, {
      method: 'POST', headers, body: JSON.stringify(body), signal,
    })
    assert(expected.includes(response.status), path + ' returned HTTP ' + response.status)
    if (response.status === 200) return response.json()
    await response.text()
    return response.status
  }
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/api/live', { origin: base, headers: { cookie }, autoPong })
  const frames: Message[] = []
  let resume: (() => void) | undefined
  const onAbort = () => socket.terminate()
  signal.addEventListener('abort', onAbort)
  socket.on('message', raw => { frames.push(JSON.parse(raw.toString())); resume?.() })
  socket.on('close', () => { signal.removeEventListener('abort', onAbort); resume?.() })
  await once(socket, 'open')
  const hello = JSON.stringify({ name, last, room })
  socket.send(hello.slice(0, 5), { fin: false })
  socket.ping('control')
  socket.send(hello.slice(5))
  let roster: Tab[] = [], received = 0
  async function next<K extends keyof Events>(type: K, matches?: (tabs: Tab[], people: Person[]) => boolean): Promise<Frame<K>>
  async function next(type: keyof Events, matches: (tabs: Tab[], people: Person[]) => boolean = () => true) {
    for (;;) {
      while (!frames.length) {
        assert.equal(socket.readyState, WebSocket.OPEN, 'socket closed while waiting for ' + type)
        await new Promise<void>(resolve => { resume = resolve })
      }
      const frame = frames.shift()!
      const { event, data, id } = frame
      if (event === 'presence') {
        assert.equal(id, undefined, 'presence must not change the replay cursor')
        roster = data.tabs
        const members = new Set(data.people.map(person => person.user))
        assert.equal(members.size, data.people.length)
        assert([...data.people, ...roster].every(row => !('token' in row)), 'roster disclosed a write token')
        assert(roster.every(tab => members.has(tab.user)), 'tab without a member')
        for (const person of data.people) {
          assert.equal(person.tabs, roster.filter(tab => tab.user === person.user).length)
        }
        received++
        if (type !== 'presence' || !matches(roster, data.people)) continue
      }
      assert.equal(event, type, 'unexpected event while waiting for ' + type)
      return frame
    }
  }
  const { data: user } = await next('joined')
  assert(user.token && Number.isSafeInteger(user.id), 'invalid participant')
  assert.equal(user.name, name)
  assert.match(user.color, /^#[0-9a-f]{6}$/i)
  headers['X-Participant'] = user.token
  async function put(item: Item): Promise<Update>
  async function put(item: Item, expected: number[]): Promise<Update | number>
  async function put(item: Item, expected = [200]) {
    return post('change', { op: 'put', item }, expected)
  }
  return {
    identity: user, id: user.id, user: user.user, token: user.token, cookie, post, next, socket,
    point: (data: Pointer) => {
      assert.equal(socket.readyState, WebSocket.OPEN)
      assert(socket.bufferedAmount < 65536)
      socket.send(JSON.stringify(data))
    },
    put,
    async close() {
      const closed = once(socket, 'close')
      socket.close(1000)
      const [code] = await closed
      assert.equal(code, 1000)
    },
    get roster() { return roster },
    get received() { return received }
  }
}

const note = (text: string): Item => ({
  id: randomUUID(), version: 0, kind: 'note', x: -40, y: 120, w: 200, h: 140,
  color: '#ffc657', text, points: '',
})
const pointer = { x: 123, y: -56, visible: true, drag: '', dx: 0, dy: 0 }
let generation: string, lastId: string, saved: Item, removed: string

async function capacity() {
  const tabs = await Promise.all(Array.from({ length: 24 }, (_, i) => participant('Tab ' + i)))
  const observer = tabs[0]
  await observer.next('snapshot')
  await observer.next('presence', people => people.length === 24)
  await assert.rejects(participant('Over capacity'), /socket closed while waiting for joined/)
  const gone = tabs.pop()!
  gone.socket.terminate()
  await observer.next('presence', people => people.length === 23 && !people.some(g => g.id === gone.id))
  await gone.put(note('Rejected'), [401])
  const replacement = await participant('Replacement')
  assert.notEqual(replacement.id, gone.id)
  await observer.next('presence', people => people.length === 24 && people.some(g => g.id === replacement.id))
  const closed = once(replacement.socket, 'close', { signal })
  replacement.point({ ...pointer, x: 100001 })
  await closed
  await observer.next('presence', people => people.length === 23 && !people.some(g => g.id === replacement.id))
  await Promise.all(tabs.map(tab => tab.close()))
  console.log('Passed 24 simultaneous participants, refusal, abrupt close, immediate reuse and invalid pointer removal.')
}

async function sharedSession() {
  const first = await participant('Ada')
  const sibling = await participant('Ada', '', true, first.cookie)
  const other = await participant('Ada')
  assert.notEqual(first.id, sibling.id)
  assert(first.token !== sibling.token)
  assert.equal(first.user, sibling.user)
  assert.notEqual(first.user, other.user)
  const start = await first.next('snapshot')
  for (const client of [sibling, other]) assert.deepEqual(await client.next('snapshot'), start)
  await other.next('presence', (tabs, people) => tabs.length === 3 && people.length === 2 &&
    people.some(p => p.user === first.user && p.tabs === 2))
  first.point(pointer)
  sibling.point({ ...pointer, x: 456 })
  await other.next('presence', tabs => tabs.some(p => p.id === first.id && p.x === pointer.x) &&
    tabs.some(p => p.id === sibling.id && p.x === 456))
  const denied = await fetch(base + '/api/name', {
    method: 'POST', signal, body: JSON.stringify({ name: 'Wrong user' }),
    headers: { cookie: other.cookie, 'X-Board': initialBoard.editor, 'Content-Type': 'application/json', 'X-Tandem': '1', 'X-Participant': first.token },
  })
  assert.equal(denied.status, 401)
  await denied.text()
  await first.post('name', { name: 'Ada L' })
  for (const client of [sibling, other]) {
    await client.next('presence', (_, people) => people.some(p => p.user === first.user && p.name === 'Ada L') &&
      people.some(p => p.user === other.user && p.name === 'Ada'))
  }
  await first.close()
  await other.next('presence', (tabs, people) => tabs.length === 2 && people.length === 2 &&
    tabs.some(t => t.id === sibling.id) && !tabs.some(t => t.id === first.id))
  await first.put(note('Closed tab'), [401])
  const edit = await sibling.put(note('Still here'))
  assert.equal(edit.author, sibling.id)
  const missed = await sibling.next('update')
  assert.deepEqual(missed.data, edit)
  assert.deepEqual(await other.next('update'), missed)
  const back = await participant('Ada L', start.id, true, first.cookie)
  assert.equal(back.user, sibling.user)
  assert.notEqual(back.id, first.id)
  assert(back.token !== first.token && back.token !== sibling.token)
  assert.deepEqual(await back.next('update'), missed)
  await back.next('presence', (tabs, people) => people.length === 2 &&
    people.some(p => p.user === back.user && p.tabs === 2) &&
    tabs.some(tab => tab.id === back.id && !tab.visible) && !tabs.some(tab => tab.id === first.id))
  await first.put(note('Replaced tab'), [401])
  const resumedEdit = await back.put(note('After replay'))
  assert.equal(resumedEdit.author, back.id)
  for (const client of [back, sibling, other]) assert.deepEqual((await client.next('update')).data, resumedEdit)
  await back.close()
  await sibling.close()
  await other.next('presence', (tabs, people) => tabs.length === 1 && people.length === 1 && people[0].user === other.user)
  await other.close()
  console.log('Passed same-name guests, shared rename, independent cursors, cookie-bound writes, one-tab replay, token rotation and last-tab departure.')
}

async function collaborate() {
  assert.equal((await fetch(base + '/api/live', { signal })).status, 401)
  const page = await fetch(base, { signal })
  const cookie = page.headers.get('set-cookie')!.split(';')[0]
  await page.text()
  for (const [origin, session, code] of [[base, '', 401], [base, cookie.split('=')[0] + '=invalid', 401], ['https://other.invalid', cookie, 403], [undefined, cookie, 403]] as const) {
    const bad = new WebSocket(base.replace('http:', 'ws:') + '/api/live', { origin, headers: { cookie: session } })
    const [, res] = await once(bad, 'unexpected-response', { signal })
    assert.equal(res.statusCode, code)
    res.resume()
  }
  const a = await participant('Ada')
  let b = await participant('Bo')
  assert.notEqual(a.id, b.id)
  const left = a
  let right = b
  const initial = await left.next('snapshot')
  assert.deepEqual(await right.next('snapshot'), initial)
  assert.match(initial.id, /^\d+:\d+$/)
  generation = initial.id.split(':')[0]
  let revision = Number(initial.id.split(':')[1])
  let version = 0
  async function update() {
    const frame = await left.next('update')
    assert.equal(frame.id, generation + ':' + ++revision)
    assert.equal(frame.data.item.version, ++version, 'document versions must be contiguous')
    lastId = frame.id
    return frame
  }

  await a.put(note('✓'.repeat(700)), [422]) // UTF-8 bytes, not character count
  const creations = await Promise.all([a.put(note('First')), b.put(note('Second'))])
  for (const [i, client] of [a, b].entries()) {
    assert.equal(creations[i].author, client.id)
  }
  const pending = new Map(creations.map(change => [change.item.id, change]))
  for (let i = 0; i < 2; i++) {
    const frame = await update()
    assert.deepEqual(await right.next('update'), frame)
    assert.deepEqual(frame.data, pending.get(frame.data.item.id))
    pending.delete(frame.data.item.id)
  }
  const first = creations[0].item
  const second = creations[1].item
  const drag = { ...pointer, drag: first.id, dx: 19, dy: -8 }
  a.point(drag)
  await right.next('presence', people => people.some(p => p.id === a.id &&
    (Object.keys(drag) as (keyof Pointer)[]).every(key => p[key] === drag[key])))
  if (expiry) {
    // The WebSocket still answers pings. A silent preview must expire independently.
    const start = performance.now()
    await right.next('presence', people => people.some(p => p.id === a.id && !p.visible &&
      !p.drag && !p.dx && !p.dy && !p.x && !p.y))
    assert(performance.now()-start >= 4500, 'preview expired early')
    assert.equal(a.socket.readyState, WebSocket.OPEN)
    a.point(drag)
    await right.next('presence', people => people.some(p => p.id === a.id && p.visible && p.drag === first.id))
    console.log('Passed silent drag expiry, live membership and reappearance on the same connection.')
  }
  await a.post('name', { name: 'Ada L' })
  await right.next('presence', (_, people) => people.some(p => p.user === a.user && p.name === 'Ada L'))
  a.point({ ...drag, visible: false })
  await right.next('presence', people => people.some(p => p.id === a.id && !p.visible && !p.drag && !p.dx && !p.dy))

  const race = await Promise.all([a, b].map((client, i) =>
    client.put({ ...first, text: 'Revision ' + i }, [200, 409])))
  assert.equal(race.filter(result => result === 409).length, 1, 'one stale writer must lose')
  const winner = race.find(result => typeof result !== 'number')
  assert(winner)
  const changed = await update()
  assert.deepEqual(changed.data, winner)
  assert.equal(winner.item.text, 'Revision ' + race.indexOf(winner))
  assert.equal(winner.author, [a, b][race.indexOf(winner)].id)
  assert.deepEqual(await right.next('update'), changed)
  await right.close()

  const missed = []
  for (const text of ['Disconnected', 'Back online ✓']) {
    saved = (await a.put({ ...(saved ?? winner.item), text })).item
    assert.equal(saved.text, text)
    const frame = await update()
    assert.deepEqual(frame.data.item, saved)
    missed.push(frame)
  }
  await b.put(note('Old session'), [401])
  right = b = await participant('Bo', changed.id)
  const deletion = await a.post('change', { op: 'delete', item: second }, [200])
  removed = second.id
  const live = await update()
  assert.equal(live.data.op, 'delete')
  assert.equal(live.data.item.id, removed)
  assert.deepEqual(live.data, deletion)
  await b.put(second, [409])
  for (const frame of [...missed, live]) assert.deepEqual(await right.next('update'), frame)
  await right.close()
  right = b = await participant('Bo')
  const reload = await right.next('snapshot')
  assert.equal(reload.id, lastId)
  checkBoard(reload.data.items)
  b.point(pointer)
  await left.next('presence', people => people.some(p => p.id === b.id && p.visible))
  await b.close()
  await b.put(note('Rejected'), [401])
  await left.next('presence', people => !people.some(p => p.id === b.id))
  if (expiry) {
    const idle = await participant('Idle', '', false)
    await left.next('presence', people => people.some(p => p.id === idle.id))
    const gone = left.next('presence', people => !people.some(p => p.id === idle.id))
    const start = Date.now()
    await gone
    assert.equal(idle.socket.readyState, WebSocket.CLOSED)
    assert(Date.now() - start >= 18000, 'idle participant expired early')
  }
  await left.close()
}

function checkBoard(items: Item[]) {
  assert.deepEqual(items.filter(item => item.id === saved.id), [saved])
  assert(!items.some(item => item.id === removed))
}

const emerald = { name: 'Emerald', editor: createId(), viewer: createId() }
const mint = { name: 'Mint', editor: createId(), viewer: createId() }
let savedRoom: Frame<'update'>
async function rooms() {
  const home = await participant('Home')
  const root = await home.next('snapshot')
  await home.next('presence', tabs => tabs.length === 1)
  const anonymous = new WebSocket(base.replace('http:', 'ws:') + '/api/live', { origin: base, headers: { cookie: home.cookie } })
  await once(anonymous, 'open', { signal })
  anonymous.send(JSON.stringify({ room: '', name: 'No board', last: '' }))
  const [rejection] = await once(anonymous, 'message', { signal })
  assert.deepEqual(JSON.parse(rejection.toString()), { event: 'unavailable' })
  anonymous.close()
  await createBoard(home.cookie, { ...emerald, name: '  ' }, 422)
  await createBoard(home.cookie, emerald)
  await createBoard(home.cookie, mint)
  assert(emerald.editor && emerald.viewer && emerald.editor !== emerald.viewer)
  assert.notEqual(emerald.editor, mint.editor)
  const writer = await participant('Editor', root.id, true, home.cookie, emerald.editor)
  const viewer = await participant('Reader', '', true, '', emerald.viewer)
  const other = await participant('Other', '', true, home.cookie, mint.editor)
  const first = await writer.next('snapshot')
  assert.notEqual(first.id, root.id)
  assert.equal((await viewer.next('snapshot')).id, first.id)
  assert.notEqual((await other.next('snapshot')).id, first.id)
  assert.equal(writer.identity.editable, true)
  assert.equal(writer.identity.viewer, emerald.viewer)
  assert.equal(viewer.identity.editable, false)
  assert(!JSON.stringify(viewer.identity).includes(emerald.editor))
  await viewer.put(note('Forbidden'), [403])
  await createBoard(home.cookie, emerald, 422)
  const spoof = await fetch(base + '/api/change', {method:'POST',signal,
    headers:{cookie:writer.cookie,'Content-Type':'application/json','X-Tandem':'1','X-Participant':writer.token,'X-Board':mint.editor},
    body:JSON.stringify({op:'put',item:note('Wrong room')})})
  assert.equal(spoof.status, 401)
  await spoof.text()
  writer.point(pointer)
  await viewer.next('presence', (tabs, people) => tabs.length === 2 &&
    tabs.some(t => t.x === pointer.x) && people.every(p => ['Editor','Reader'].includes(p.name)))
  await other.next('presence', (tabs,people) => people.length === 1 && people[0].name === 'Other')
  await viewer.close()
  await writer.put(note('Green'))
  savedRoom = await writer.next('update')
  const back = await participant('Reader', first.id, true, '', emerald.viewer)
  assert.deepEqual(await back.next('update'), savedRoom)
  const foreign = await participant('Visitor', savedRoom.id, true, '', mint.viewer)
  assert.equal((await foreign.next('snapshot')).data.items.length, 0)
  await other.put(note('Blue'))
  assert.equal((await other.next('update')).data.item.text, 'Blue')
  assert.equal((await foreign.next('update')).data.item.text, 'Blue')
  for (const p of [home,writer,back,other,foreign]) await p.close()
}
async function restoredRooms() {
  for (const [link,text] of [[emerald.viewer,'Green'],[mint.editor,'Blue']]) {
    const guest = await participant('After restart', savedRoom.id, true, '', link)
    const snapshot = await guest.next('snapshot')
    assert.notEqual(snapshot.id, savedRoom.id)
    assert.deepEqual(snapshot.data.items.map(i => i.text), [text])
    await guest.close()
  }
  console.log('Passed independent rooms, reader permissions, presence, replay and restart.')
}

try {
  await runServer(rooms, true)
  await runServer(restoredRooms)
  if (traffic) await runServer(mixedTraffic, true)
  await runServer(capacity)
  await runServer(sharedSession, true)
  await runServer(collaborate)
  await runServer(async () => {
    const reader = await participant('Reader', lastId)
    const after = await reader.next('snapshot')
    await reader.close()
    assert.notEqual(after.id.split(':')[0], generation, 'restart must rotate generation')
    checkBoard(after.data.items)
  })
  console.log('Passed concurrent edits, cursor presence, conflict, replay, delete, reload, leave and restart' +
    (expiry ? ', including idle expiry.' : '.'))
} finally {
  await rm(dir, { recursive: true, force: true })
}


// Two minutes on an isolated board. Each viewer also moves their cursor, and
// editors take turns adding persistent changes while every stream stays open.
async function mixedTraffic() {
  const count = 8, updates = 240, steps = 6000
  const people = await Promise.all(Array.from({ length: count }, (_, n) => participant('Editor ' + n)))
  const views = people
  const snapshots = await Promise.all(views.map(view => view.next('snapshot')))
  const generation = snapshots[0].id.split(':')[0]
  const ids = new Set(people.map(p => p.id))
  const readMs: number[] = [], lag: number[] = [], sent: number[] = [], savedEdits: string[] = []
  const consumers = views.map(async view => {
    for (let i = 0; i < updates; i++) {
      const frame = await view.next('update')
      readMs.push(performance.now() - sent[i])
      assert.equal(frame.id, generation + ':' + (i + 1))
      assert.equal(frame.data.item.text, 'Edit ' + i)
      assert.equal(frame.data.author, people[i % count].id)
      assert.equal(frame.data.item.id, savedEdits[i])
      if (i > 0) {
        assert.deepEqual(new Set(view.roster.map(p => p.id)), ids)
        assert(view.roster.every(p => p.visible && p.x >= 0))
      }
    }
  })
  const start = performance.now() + 150
  const send = async () => {
    for (let step = 0; step < steps; step++) {
      const target = start + step * 20
      await delay(Math.max(0, target - performance.now()), undefined, { signal })
      lag.push(Math.max(0, performance.now() - target))
      people[step % count].point({ ...pointer, x: step })
      if (step % 25 === 0) {
        const i = step / 25
        const item = note('Edit ' + i)
        savedEdits.push(item.id)
        sent.push(performance.now())
        const accepted = await people[i % count].put(item)
        assert.equal(accepted.item.version, i + 1)
      }
    }
  }
  await Promise.all([...consumers, send()])
  await Promise.all(views.map(view => view.next('presence', roster =>
    people.every((p, i) => roster.some(r => r.id === p.id && r.x === steps - count + i)))))
  await Promise.all(views.map(view => view.close()))
  const p95 = (values: number[]) => +values.sort((a,b) => a - b)[Math.ceil(values.length * .95)-1].toFixed(3)
  assert.equal(readMs.length, updates * count)
  console.log(JSON.stringify({ date: new Date().toISOString(), participants: count, seconds: 120,
    edits: updates, pointers: steps, orderedDeliveries: readMs.length, rosterFrames: views.map(v => v.received),
    p95PostToReadMs: p95(readMs), p95GeneratorLagMs: p95(lag) }))
}
