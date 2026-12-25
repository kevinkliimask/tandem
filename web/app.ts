import { socketStream } from './realtime.mts'
import type { Change, Identity, Item, Kind, Person, Point, Pointer, Roster, Signals, Snapshot, Tab, Update } from './types.ts'

type Tool = Kind | 'select' | 'hand'
type Editing = { id: string; input: HTMLTextAreaElement; dirty: boolean; timer?: number }
type Task = { next: Change | null }
type Tile = HTMLDivElement & { highlightTimer?: number }
type Participant = Tab & Pick<Person, 'name' | 'color'>
type Origin = Point & { start: Point; pointerId: number; moved?: boolean }
type Drawing = Origin & { type: 'draw'; item: Item; points: Point[]; preview?: Item }
type Action = Drawing
  | Origin & { type: 'resize' | 'move'; item: Item; preview?: Item }
  | Origin & { type: 'pan'; view: Point; item?: never; preview?: never }
  | Point & { type: 'pinch'; distance: number; item?: never; pointerId?: never }

const $ = (id: string) => document.getElementById(id)!
const nameInput = document.querySelector<HTMLInputElement>('#name')!
const room = location.pathname.slice('/b/'.length)
const launcher = document.querySelector<HTMLMetaElement>('meta[name=launcher]')?.content
const canvas = $('canvas')
const world = $('world')
const selection = $('selection')
const tools = [...document.querySelectorAll<HTMLButtonElement>('.tools button')]
const items = new Map<string, Item>()
const nodes = new Map<string, Tile>()
const pending = new Map<string, Task>()
const cursors = new Map<number, HTMLElement>()
const encoder = new TextEncoder()
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max))
const coord = (n: number) => clamp(Math.round(n), -100000, 100000)
const size = (n: number) => clamp(Math.round(n), 1, 20000)
const line = (item: Item) => item.kind === 'arrow' || item.kind === 'pen'
const px = (n: number) => n + 'px'
const translate = (x: number, y: number) => 'translate(' + px(x) + ',' + px(y) + ')'
const view = { x: innerWidth / 2, y: innerHeight / 2, scale: 1 }
let selfUser: Identity
let selected = ''
let editing: Editing | null = null
let action: Action | null = null
let joinTimer: number
const otherTabs = new Map<number, Participant>()
let connected = false, firstLoad = true, leaving = false
let tool: Tool = 'select', space = false, guestName = ''
let noticeTimer: number

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag)
  if (text !== undefined) node.textContent = text
  return node
}

function notice(text: string) {
  $('message').hidden = false
  $('message').textContent = text
  clearTimeout(noticeTimer)
  noticeTimer = window.setTimeout(() => { $('message').hidden = true }, 3400)
}

function status() {
  let label = firstLoad ? 'Connecting' : 'Reconnecting'
  if (connected) {
    if (!selfUser.editable) label = 'View only'
    else label = pending.size || editing?.dirty ? 'Saving' : 'Live'
  }
  $('status').title = $('status').textContent = label
  $('status').dataset.state = connected && label !== 'Saving' ? 'live' : 'waiting'
}

function post(path: string, body: Change | { name: string }, keepalive = false) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Tandem': '1' }
  headers['X-Participant'] = selfUser.token
  headers['X-Board'] = room
  return fetch('/api/' + path, { method: 'POST', headers, body: JSON.stringify(body), keepalive })
}

function authFailed(response: Response) {
  return response.status === 401 || response.status === 403
}

function disconnected() {
  connected = false
  clearTimeout(joinTimer)
  clearTimeout(dragRefresh)
  pointer.visible = false
  if (action?.type === 'move') cancelAction()
  if (selfUser) showPeople()
  status()
}

function unavailable() {
  clearTimeout(joinTimer)
  source.close()
  $('status').textContent = 'Unavailable'
  $('board-title').textContent = 'Unknown board'
  $('board-heading').textContent = 'Board unavailable'
  $('access-label').textContent = 'Check your invitation or ask for a new link.'
  document.querySelector<HTMLElement>('.tools')!.hidden = true
  showPanel('board-panel')
}

function expectRoster() {
  joinTimer = window.setTimeout(() => source.reconnect(), 8000)
}

function replaceBoard(data: Snapshot) {
  const snapshot = new Map(data.items.map(item => [item.id, item]))
  for (const id of items.keys()) {
    if (!snapshot.has(id) && !pending.has(id)) discard(id)
  }
  for (const item of snapshot.values()) {
    if (pending.has(item.id) || items.get(item.id)?.version === item.version) continue
    discard(item.id)
    display(item)
  }
  if (firstLoad && items.size) fit()
  firstLoad = false
  renderEmpty()
}

function applyUpdate({ author, item, op }: Update) {
  if (author === selfUser.id || item.version <= (items.get(item.id)?.version || 0)) return
  if (pending.has(item.id) || editing?.id === item.id || action?.item?.id === item.id) {
    notice('Another person changed this item. Their latest edit is shown.')
    discard(item.id)
  }
  const person = otherTabs.get(author)
  if (op === 'delete') discard(item.id)
  else {
    display(item)
    if (person) markEdit(item.id, person)
  }
  if (person?.drag === item.id) person.drag = ''
  nodes.get(item.id)?.style.removeProperty('transform')
  status()
}

// One request per item at a time. While it is in flight, keep only the latest local edit.
function save(item: Item, op: Change['op'] = 'put') {
  if (!selfUser?.editable) return
  if (op === 'delete') removeNode(item.id)
  else display(item)
  const running = pending.get(item.id)
  if (running) {
    running.next = { item, op }
    return
  }
  const task: Task = { next: { item, op } }
  pending.set(item.id, task)
  status()
  saveChanges(item.id, task)
}

async function saveChanges(id: string, task: Task) {
  try {
    while (task.next) {
      const change = task.next
      task.next = null
      const response = await post('change', change, leaving)
      if (pending.get(id) !== task) return
      if (!response.ok) {
        const message = {
          409: 'Another person changed this item. Loading the latest edit.',
          413: 'The board is full. Remove an item to make space.',
          422: 'This change is too large or invalid.'
        }[response.status]
        throw new Error(message || 'Could not save your edit. Reloading the board.')
      }
      const { item }: Update = await response.json()
      if (pending.get(id) !== task) return
      if (items.has(id)) items.get(id)!.version = item.version
      if (action?.item?.id === id) action.item.version = item.version
      const queued = pending.get(id)?.next
      if (queued) queued.item.version = item.version
    }
    pending.delete(id)
    status()
  } catch (error) {
    if (pending.get(id) !== task) return
    discard(id)
    notice(error instanceof Error ? error.message : 'Could not save your edit.')
    source.reset()
  }
}

function markEdit(id: string, person: Participant) {
  const node = nodes.get(id)!
  node.dataset.editor = person.name
  node.style.setProperty('--editor', person.color)
  clearTimeout(node.highlightTimer)
  node.highlightTimer = window.setTimeout(() => { delete node.dataset.editor }, 2100)
}

function avatar(person: Pick<Person, 'user' | 'name' | 'color'>) {
  const label = /^Guest [0-9]+$/.test(person.name)
    ? 'G' + person.user
    : person.name.split(/\s+/).slice(0, 2).map(part => Array.from(part)[0]).join('').toUpperCase()
  const badge = element('span', label)
  badge.className = 'avatar'
  badge.style.backgroundColor = person.color
  badge.title = person.name
  return badge
}

let roster = ''
function showPeople({ people = [], tabs = [] }: Partial<Roster> = {}) {
  const members = new Map(people.map(person => [person.user, person]))
  const me = members.get(selfUser.user) ?? { ...selfUser, tabs: 1 }
  if (selfUser.name !== me.name) {
    selfUser.name = me.name
    nameInput.value = me.name
  }
  guestName = me.name
  const users = [me, ...people.filter(person => person.user !== selfUser.user)]
  // A sibling tab still has its own pointer and can author an edit.
  for (const tab of otherTabs.values()) {
    if (tab.drag) nodes.get(tab.drag)?.style.removeProperty('transform')
  }
  otherTabs.clear()
  for (const tab of tabs) {
    const owner = members.get(tab.user)
    if (owner && tab.id !== selfUser.id) otherTabs.set(tab.id, { ...tab, name: owner.name, color: owner.color })
  }
  const key = JSON.stringify(users.map(person => [person.user, person.name, person.color, person.tabs]))
  if (key !== roster) {
    roster = key
    $('my-name').textContent = selfUser.name
    $('avatars').replaceChildren(...users.slice(0, 3).map(avatar))
    if (users.length > 3) {
      const more = element('span', '+' + (users.length - 3))
      more.className = 'avatar'
      $('avatars').append(more)
    }
    $('online').textContent = 'On this board · ' + users.length
    $('people').replaceChildren(...users.map(person => {
      const row = element('li')
      row.append(avatar(person), element('span', person.name + (person === me ? ' (you)' : '')))
      if (person.tabs > 1) row.append(element('small', person.tabs + ' tabs'))
      return row
    }))
    $('people-panel').querySelector('p')!.hidden = users.length > 1
  }
  for (const [id, cursor] of cursors) {
    if (!otherTabs.get(id)?.visible) {
      cursor.remove()
      cursors.delete(id)
    }
  }
  const dragging = new Set()
  for (const person of otherTabs.values()) {
    if (!person.visible) continue
    let cursor = cursors.get(person.id)
    if (!cursor) {
      cursor = element('div')
      cursor.className = 'cursor'
      cursor.dataset.person = String(person.id)
      cursor.innerHTML = '<svg viewBox="0 0 23 26"><path d="M2 2 21 15 13 16 9 24Z" fill="var(--color)" stroke="white" stroke-width="2.1" stroke-linejoin="round"/></svg><span></span>'
      cursors.set(person.id, cursor)
      $('cursors').append(cursor)
    }
    cursor.style.setProperty('--color', person.color)
    const label = person.user === selfUser.user ? 'Your other tab' : person.name
    if (cursor.lastChild!.textContent !== label) cursor.lastChild!.textContent = label
    const node = nodes.get(person.drag)
    if (node && action?.item?.id !== person.drag && !dragging.has(person.drag)) {
      node.style.transform = translate(person.dx, person.dy)
      dragging.add(person.drag)
    }
  }
  projectCursors()
}

function projectCursors() {
  for (const p of otherTabs.values()) {
    if (p.visible) cursors.get(p.id)!.style.transform = translate(p.x * view.scale + view.x, p.y * view.scale + view.y)
  }
}

const screenPoint = { x: 0, y: 0 }
const pointer = { x: 0, y: 0, visible: false, drag: '', dx: 0, dy: 0 }
let pointerTimer: number | null = null, dragRefresh: number
function sendPointer() {
  clearTimeout(dragRefresh)
  if (!connected || leaving) return
  if (!source.send(pointer)) return queuePointer()
  // A held drag is still active even when the mouse is stationary.
  if (pointer.visible && pointer.drag && action?.type === 'move' && canvas.hasPointerCapture(action.pointerId)) {
    dragRefresh = window.setTimeout(sendPointer, 2000)
  }
}
function queuePointer() {
  if (pointerTimer) return
  pointerTimer = window.setTimeout(() => {
    pointerTimer = null
    sendPointer()
  }, 32)
}
function hidePointer() {
  pointer.visible = false
  queuePointer()
}
canvas.addEventListener('pointerleave', hidePointer)
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    hidePointer()
    flushText()
  } else sendPointer()
})
window.addEventListener('pagehide', () => {
  leaving = true
  flushText()
  source.close()
  disconnected()
})
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload()
})

function toWorld(x: number, y: number) {
  return { x: coord((x - view.x) / view.scale), y: coord((y - view.y) / view.scale) }
}
function renderView() {
  const scale = view.scale
  world.style.transform = translate(view.x, view.y) + ' scale(' + scale + ')'
  world.style.setProperty('--inverse', String(1 / scale))
  let step = 24 * scale
  while (step < 14) step *= 2
  while (step > 34) step /= 2
  canvas.style.backgroundSize = px(step) + ' ' + px(step)
  canvas.style.backgroundPosition = px(view.x - step / 2) + ' ' + px(view.y - step / 2)
  $('scale').textContent = Number((100 * scale).toFixed(scale < .01 ? 2 : 0)) + '%'
  if (pointer.visible) {
    Object.assign(pointer, toWorld(screenPoint.x, screenPoint.y))
    queuePointer()
  }
  projectCursors()
  positionSelection()
}

function zoom(scale: number, x = innerWidth / 2, y = innerHeight / 2) {
  const next = clamp(scale, .001, 5)
  view.x = x - (x - view.x) * next / view.scale
  view.y = y - (y - view.y) * next / view.scale
  view.scale = next
  renderView()
}

function fit() {
  const all = [...items.values()]
  const x = all.length ? Math.min(...all.map(i => i.x)) : 0
  const y = all.length ? Math.min(...all.map(i => i.y)) : 0
  const w = all.length ? Math.max(...all.map(i => i.x + i.w)) - x : 1
  const h = all.length ? Math.max(...all.map(i => i.y + i.h)) - y : 1
  view.scale = Math.min(1, Math.max(100, innerWidth - 80) / w, Math.max(100, innerHeight - 250) / h)
  view.x = innerWidth / 2 - (x + w / 2) * view.scale
  view.y = innerHeight / 2 - (y + h / 2) * view.scale
  renderView()
}

function renderEmpty() {
  $('empty').hidden = firstLoad || items.size > 0 || tool !== 'select'
}

function paint(node: Tile, item: Item) {
  node.style.left = px(item.x)
  node.style.top = px(item.y)
  node.style.width = px(item.w)
  node.style.height = px(item.h)
  node.style.setProperty('--color', item.color)
  if (line(item)) {
    const svg = node.firstElementChild!
    svg.setAttribute('width', String(item.w))
    svg.setAttribute('height', String(item.h))
    for (const path of svg.children) path.setAttribute('d', item.points)
  } else if (editing?.id !== item.id) {
    node.firstElementChild!.textContent = item.text || (item.kind === 'text' ? 'Text' : '')
  }
}

function display(item: Item) {
  const id = item.id
  let node = nodes.get(id)
  if (!node || items.get(id)!.kind !== item.kind) {
    node?.remove()
    node = element('div')
    node.dataset.item = id
    node.className = 'item ' + item.kind
    if (line(item)) {
      node.innerHTML = '<svg fill="none" stroke-linecap="round" stroke-linejoin="round"><path stroke="transparent" stroke-width="16"/><path stroke="currentColor" stroke-width="4"/></svg>'
    } else node.append(element('span'))
    nodes.set(id, node)
    world.append(node)
  }
  items.set(id, item)
  paint(node, item)
  if (id === selected) positionSelection()
  renderEmpty()
}

function removeNode(id: string) {
  if (selected === id) select('')
  nodes.get(id)?.remove()
  nodes.delete(id)
  items.delete(id)
  renderEmpty()
}

function discard(id: string) {
  pending.delete(id)
  if (action?.item?.id === id) cancelAction()
  if (editing?.id === id) {
    clearTimeout(editing.timer)
    editing = null
  }
  removeNode(id)
}

const fills = ['#ffe48a', '#ffb8a1', '#ffc3dc', '#d2c7ff', '#b6dafe', '#afead8', '#ffffff']
const inks = ['#292834', '#de5635', '#d73985', '#6951dd', '#236ecb', '#13836c', '#777586']
const colors = { note: fills[0], rect: fills[3], ellipse: fills[5], text: inks[0], pen: inks[0], arrow: inks[3] }

function positionSelection() {
  const item = items.get(selected)
  selection.hidden = !item || Boolean(action)
  if (!item || action) return
  const width = selection.offsetWidth
  const x = view.x + (item.x + item.w / 2) * view.scale
  const top = view.y + item.y * view.scale
  const y = top < 128 ? top + item.h * view.scale + 16 : top - 64
  selection.style.left = px(clamp(x - width / 2, 8, innerWidth - width - 8))
  selection.style.top = px(clamp(y, 78, innerHeight - (innerWidth > 880 ? 135 : 190)))
  for (const button of $('swatches').querySelectorAll('button')) button.setAttribute('aria-pressed', String(item.color === button.dataset.color))
}

function select(id: string) {
  const previous = nodes.get(selected)
  previous?.classList.remove('selected')
  previous?.querySelector('[data-resize]')?.remove()
  const item = items.get(id)
  selected = item ? id : ''
  if (item) {
    const node = nodes.get(id)!
    node.classList.add('selected')
    if (!line(item)) {
      const handle = element('div')
      handle.dataset.resize = ''
      node.append(handle)
    }
    const palette = line(item) || item.kind === 'text' ? inks : fills
    const names = [palette === fills ? 'Yellow' : 'Ink', 'Coral', 'Pink', 'Violet', 'Blue', 'Mint', palette === fills ? 'White' : 'Gray']
    $('swatches').replaceChildren(...palette.map((color, index) => {
      const button = element('button')
      button.className = 'swatch'
      button.setAttribute('aria-label', names[index])
      button.title = names[index]
      button.style.setProperty('--color', color)
      button.dataset.color = color
      button.onclick = () => {
        colors[item.kind] = color
        save({ ...items.get(id)!, color })
      }
      return button
    }))
  }
  positionSelection()
}

function flushText() {
  if (!editing?.dirty) return
  clearTimeout(editing.timer)
  editing.dirty = false
  save({ ...items.get(editing.id)!, text: editing.input.value })
}

function edit(id: string) {
  const item = items.get(id)
  if (!item || line(item) || editing?.id === id) return
  editing?.input.blur()
  select(id)
  const node = nodes.get(id)!
  const input = element('textarea')
  input.setAttribute('aria-label', item.kind === 'note' ? 'Sticky note text' : 'Edit text')
  input.rows = 1
  input.value = item.text
  input.placeholder = item.kind === 'text' ? 'Type here' : 'Write something…'
  input.maxLength = 2048
  const state: Editing = { id, input, dirty: false }
  editing = state
  node.firstElementChild!.replaceWith(input)
  function grow() {
    input.style.height = 'auto'
    const height = input.scrollHeight
    const latest = items.get(id)!
    if (height > latest.h - 4) {
      latest.h = size(height + 4)
      node.style.height = px(latest.h)
      positionSelection()
    }
    input.style.height = px(height)
  }
  input.oninput = () => {
    let count = encoder.encode(input.value).length
    if (count > 2048) {
      let text = ''
      count = 0
      for (const char of input.value) {
        count += encoder.encode(char).length
        if (count > 2048) break
        text += char
      }
      input.value = text
      notice('Text is limited to 2 KB per item.')
    }
    grow()
    state.dirty = true
    clearTimeout(state.timer)
    state.timer = window.setTimeout(flushText, 230)
    status()
  }
  input.onblur = () => {
    if (state !== editing) return
    flushText()
    editing = null
    input.replaceWith(element('span'))
    const latest = items.get(id)!
    if (latest.kind === 'text' && !latest.text.trim()) save(latest, 'delete')
    else paint(node, latest)
  }
  input.onkeydown = event => {
    if (event.key === 'Escape' || (event.key === 'Enter' && (event.ctrlKey || event.metaKey))) {
      event.preventDefault()
      input.blur()
      canvas.focus({ preventScroll: true })
    }
  }
  grow()
  input.focus({ preventScroll: true })
  input.select()
}

function create(kind: Kind, point: Point): Item {
  const w = kind === 'text' ? 270 : 200
  const h = kind === 'note' ? 200 : kind === 'text' ? 64 : 135
  return {
    id: crypto.randomUUID(), kind, version: 0, color: colors[kind],
    x: coord(point.x - w / 2), y: coord(point.y - h / 2), w, h, text: '', points: ''
  }
}

function setTool(next: Tool) {
  editing?.input.blur()
  select('')
  tool = canvas.dataset.tool = next
  for (const button of tools) button.setAttribute('aria-pressed', String(button.dataset.tool === tool))
  renderEmpty()
}

function place(item: Item) {
  save(item)
  if (tool !== 'pen') {
    setTool('select')
    select(item.id)
    if (item.kind === 'note' || item.kind === 'text') edit(item.id)
  }
}

function duplicate() {
  const item = items.get(selected)
  if (!item) return
  const copy = { ...item, id: crypto.randomUUID(), version: 0, x: coord(item.x + 32), y: coord(item.y + 32) }
  save(copy)
  select(copy.id)
}
function deleteSelected() {
  const item = items.get(selected)
  if (item) save(item, 'delete')
}

function stroke(item: Item, points: Point[]) {
  const x = Math.min(...points.map(p => p.x))
  const y = Math.min(...points.map(p => p.y))
  const w = size(Math.max(...points.map(p => p.x)) - x)
  const h = size(Math.max(...points.map(p => p.y)) - y)
  const local = (p: Point) => [clamp(p.x - x, 0, 20000), clamp(p.y - y, 0, 20000)].join(' ')
  let path = 'M' + points.map(local).join('L')
  if (item.kind === 'arrow') {
    const [a, b] = points
    const angle = Math.atan2(b.y - a.y, b.x - a.x)
    const length = Math.min(20, Math.hypot(w, h) / 2)
    for (const turn of [-.54, .54]) {
      const dx = Math.round(length * Math.cos(angle + turn))
      const dy = Math.round(length * Math.sin(angle + turn))
      path += 'M' + local(b) + 'L' + (b.x - x - dx) + ' ' + (b.y - y - dy)
    }
  }
  return { ...item, x, y, w, h, points: path }
}

function drawing(a: Drawing, point: Point) {
  const { item, start } = a
  const dx = clamp(point.x - start.x, -20000, 20000)
  const dy = clamp(point.y - start.y, -20000, 20000)
  if (item.kind === 'pen') {
    const last = a.points.at(-1)!
    const left = Math.min(...a.points.map(p => p.x))
    const right = Math.max(...a.points.map(p => p.x))
    const top = Math.min(...a.points.map(p => p.y))
    const bottom = Math.max(...a.points.map(p => p.y))
    const next = {
      x: clamp(point.x, right - 20000, left + 20000),
      y: clamp(point.y, bottom - 20000, top + 20000)
    }
    if (Math.hypot(last.x - next.x, last.y - next.y) * view.scale > 2.5) a.points.push(next)
    if (a.points.length > 420) a.points = a.points.filter((_, n) => n % 2 === 0)
    return stroke(item, a.points.length > 1 ? a.points : [start, start])
  }
  if (item.kind === 'arrow') return stroke(item, [start, { x: start.x + dx, y: start.y + dy }])
  return { ...item, x: start.x + Math.min(dx, 0), y: start.y + Math.min(dy, 0), w: size(Math.abs(dx)), h: size(Math.abs(dy)) }
}

const touches = new Map<number, Point>()
function pinch() {
  const [a, b] = touches.values()
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)) }
}
function endAction() {
  action = null
  canvas.classList.remove('panning')
  Object.assign(pointer, { drag: '', dx: 0, dy: 0 })
  queuePointer()
  positionSelection()
}
function cancelAction() {
  const previous = action
  endAction()
  if (previous?.type === 'draw') removeNode(previous.item.id)
  else if (previous?.item) display(previous.item)
}

canvas.addEventListener('pointerdown', event => {
  if (event.button > 1 || (event.target as Element).tagName === 'TEXTAREA') return
  const { clientX: x, clientY: y, pointerId } = event
  const start = toWorld(x, y)
  const id = (event.target as Element).closest<HTMLElement>('[data-item]')?.dataset.item ?? ''
  const resize = (event.target as Element).hasAttribute('data-resize')
  if (event.pointerType === 'touch') touches.set(pointerId, { x, y })
  canvas.setPointerCapture(pointerId)
  if (touches.size > 1) {
    cancelAction()
    action = { type: 'pinch', ...pinch() }
    return
  }
  if (action) return
  canvas.focus({ preventScroll: true })
  if (!connected) return notice('Waiting for the board…')
  Object.assign(screenPoint, { x, y })
  Object.assign(pointer, start, { visible: true })
  queuePointer()
  const origin = { x, y, start, pointerId }
  const currentTool = tool
  const pan = !selfUser.editable || currentTool === 'hand' || space || event.button === 1
  if (pan || (tool === 'select' && !items.has(id))) {
    if (!pan) select('')
    action = { ...origin, type: 'pan', view: { ...view } }
    if (pan) canvas.classList.add('panning')
  } else if (currentTool === 'select') {
    select(id)
    action = { ...origin, type: resize ? 'resize' : 'move', item: { ...items.get(id)! } }
  } else {
    const item = create(currentTool, start)
    action = { ...origin, type: 'draw', item, points: [start] }
  }
})

function move(event: PointerEvent) {
  const { clientX: x, clientY: y, pointerId } = event
  if (touches.has(pointerId)) touches.set(pointerId, { x, y })
  const a = action
  if (a?.type === 'pinch') {
    const next = pinch()
    view.x += next.x - a.x
    view.y += next.y - a.y
    zoom(view.scale * next.distance / a.distance, next.x, next.y)
    Object.assign(a, next)
    return
  }
  Object.assign(screenPoint, { x, y })
  Object.assign(pointer, toWorld(x, y), { visible: true })
  queuePointer()
  if (!a || a.pointerId !== pointerId) return
  if (!a.moved && Math.hypot(x - a.x, y - a.y) < 3) return
  a.moved = true
  selection.hidden = true
  if (a.type === 'pan') {
    canvas.classList.add('panning')
    view.x = a.view.x + x - a.x
    view.y = a.view.y + y - a.y
    Object.assign(pointer, toWorld(x, y))
    renderView()
    return
  }
  const current = toWorld(x, y)
  const dx = current.x - a.start.x
  const dy = current.y - a.start.y
  const item = a.item
  if (a.type === 'move') {
    Object.assign(pointer, { drag: item.id, dx: coord(dx), dy: coord(dy) })
    a.preview = { ...item, x: coord(item.x + dx), y: coord(item.y + dy) }
  } else if (a.type === 'draw') a.preview = drawing(a, current)
  else {
    a.preview = { ...item, w: Math.max(65, size(item.w + dx)), h: Math.max(60, size(item.h + dy)) }
  }
  display(a.preview)
}
canvas.addEventListener('pointermove', move)

let lastTap: (Point & { time: number; id?: string }) | null = null
canvas.addEventListener('pointerup', event => {
  const a = action
  touches.delete(event.pointerId)
  if (a?.type === 'pinch') return endAction()
  if (!a || a.pointerId !== event.pointerId) return
  move(event)
  endAction()
  if (event.pointerType === 'touch') hidePointer()
  if (!selfUser.editable) return
  if (a.type === 'draw') {
    lastTap = null
    if (!a.preview && line(a.item)) {
      const end = { ...a.start, x: a.start.x + (a.item.kind === 'arrow' ? 140 : 1) }
      a.preview = stroke(a.item, [a.start, end])
    }
    place(a.preview || a.item)
  } else if (a.preview) {
    a.preview.version = items.get(a.item.id)!.version
    save(a.preview)
    lastTap = null
  } else if (!a.moved && !space && tool === 'select' && event.button === 0) {
    const now = performance.now()
    const id = a.item?.id
    if (lastTap && lastTap.id === id && now - lastTap.time < 400 && Math.hypot(a.x - lastTap.x, a.y - lastTap.y) < 12) {
      if (id) edit(id)
      else place(create('note', a.start))
      lastTap = null
    } else lastTap = { time: now, x: a.x, y: a.y, id }
  }
})
canvas.addEventListener('lostpointercapture', event => {
  if (action?.pointerId === event.pointerId) cancelAction()
})
canvas.addEventListener('pointercancel', event => {
  touches.delete(event.pointerId)
  cancelAction()
  hidePointer()
})
canvas.addEventListener('wheel', event => {
  if ((event.target as Element).tagName === 'TEXTAREA' && !event.ctrlKey) return
  event.preventDefault()
  if (action) return
  Object.assign(screenPoint, { x: event.clientX, y: event.clientY })
  pointer.visible = true
  if (event.ctrlKey || event.metaKey || event.deltaMode !== 0 || (!event.deltaX && Math.abs(event.deltaY) >= 100)) {
    const factor = event.ctrlKey ? .009 : .002
    zoom(view.scale * Math.exp(-event.deltaY * factor), event.clientX, event.clientY)
  } else {
    view.x -= event.shiftKey ? event.deltaY : event.deltaX
    view.y -= event.shiftKey ? 0 : event.deltaY
    renderView()
  }
}, { passive: false })

$('out').onclick = () => zoom(view.scale / 1.25)
$('in').onclick = () => zoom(view.scale * 1.25)
$('scale').onclick = () => zoom(1)
$('fit').onclick = fit
$('duplicate').onclick = duplicate
$('delete').onclick = deleteSelected
for (const button of tools) button.onclick = () => setTool(button.dataset.tool as Tool)
const panels = [['people-toggle', 'people-panel'], ['help', 'shortcuts'],
  ['board-toggle', 'board-panel'], ['share', 'share-panel']]
function showPanel(id: string | null) {
  for (const [toggle, panel] of panels) {
    $(panel).hidden = panel !== id
    $(toggle).setAttribute('aria-expanded', String(panel === id))
  }
  if (id === 'people-panel') nameInput.select()
}
for (const [toggle, panel] of panels) $(toggle).onclick = () => showPanel($(panel).hidden ? panel : null)
document.addEventListener('pointerdown', event => {
  if (!(event.target as Element).closest('.popover,#people-toggle,#help,#board-toggle,#share')) showPanel(null)
}, true)

$('profile').onsubmit = async event => {
  event.preventDefault()
  const name = nameInput.value.trim()
  if (!name || encoder.encode(name).length > 64) return notice('Choose a name between 1 and 64 bytes.')
  if (!connected) return notice('Waiting for the board…')
  try {
    const response = await post('name', { name })
    if (authFailed(response)) source.reconnect()
    if (!response.ok) throw new Error()
    showPanel(null)
  } catch {
    notice('Could not change your name. Try again.')
  }
}
function showBoard({ title, editable, viewer }: Identity) {
  document.title = title + ' · Tandem'
  $('board-title').textContent = title
  $('board-heading').textContent = title
  $('access-label').textContent = editable
    ? 'You can edit. Bookmark this link to return.'
    : 'View only. You can pan, zoom and point.'
  document.querySelector<HTMLButtonElement>('#share')!.disabled = false
  const invite = document.querySelector<HTMLInputElement>('#invite')!
  invite.value = room
  invite.onclick = () => invite.select()
  $('copy-edit').hidden = !editable
  $('copy-view').hidden = !viewer
  $('link-info').textContent = editable ? 'Editors can change the board. Viewers can look around and point.' : 'Anyone with this link can view the board and point.'
  document.querySelector<HTMLElement>('.tools')!.hidden = !editable
  $('help').hidden = !editable
  if (!editable) {
    $('empty').querySelector('h1')!.textContent = 'View only'
    $('empty').querySelector('p')!.textContent = 'Edits will appear here as people work.'
  }
}

async function copyLink(link: string, role: string) {
  const url = (launcher ?? location.origin) + '/b/' + link
  try {
    await navigator.clipboard.writeText(url)
    notice(role + ' link copied.')
  } catch {
    window.prompt('Copy the ' + role.toLowerCase() + ' link', url)
  }
  showPanel(null)
}
$('copy-edit').onclick = () => copyLink(room, 'Editor')
$('copy-view').onclick = () => copyLink(selfUser.viewer, 'Viewer')

const shortcuts = tools.map(button => [button.ariaLabel!, button.dataset.key!])
shortcuts.push(['Hold to pan', 'Space'], ['Edit selected text', 'Enter'], ['Duplicate', '⌘ / Ctrl + D'], ['Delete', 'Backspace'], ['Fit to content', 'F'], ['Reset zoom', '0'], ['Zoom', '− / +'], ['Shortcuts', '?'])
for (const [label, key] of shortcuts) $('keys').append(element('dt', label), element('dd', key))
document.addEventListener('keydown', event => {
  const key = event.key.toUpperCase()
  if (key === 'ESCAPE') {
    if (action) cancelAction()
    showPanel(null)
    setTool('select')
    return
  }
  if ((event.target as Element).matches('input,textarea') || action || !connected) return
  if ((event.metaKey || event.ctrlKey) && key === 'D' && selected) {
    event.preventDefault()
    return duplicate()
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return
  const button = tools.find(button => button.dataset.key === key)
  if (button && selfUser.editable) setTool(button.dataset.tool as Tool)
  else if (key === 'BACKSPACE' || key === 'DELETE') {
    event.preventDefault()
    deleteSelected()
  } else if (key === 'ENTER' && selected && !(event.target as Element).matches('button')) edit(selected)
  else if (key === ' ' && !(event.target as Element).matches('button')) {
    event.preventDefault()
    space = true
    canvas.classList.add('space')
  } else if (key === 'F') fit()
  else if (key === '0') zoom(1)
  else if (key === '+' || key === '=') zoom(view.scale * 1.25)
  else if (key === '-') zoom(view.scale / 1.25)
  else if (key === '?') $('help').click()
})
function stopPan() {
  space = false
  canvas.classList.remove('space')
}
window.addEventListener('keyup', event => { if (event.key === ' ') stopPan() })
window.addEventListener('blur', () => {
  stopPan()
  hidePointer()
})
window.addEventListener('resize', positionSelection)
if (matchMedia('(pointer: coarse)').matches) $('empty').querySelector('h1')!.textContent = 'Double-tap to add a note'
renderView()
const source = socketStream<Snapshot, Update, Signals, Pointer>('/api/live', {
  hello: () => ({ name: guestName, room }),
  async beforeReconnect(signal) {
    // A restarted local server issues a new browser session.
    const response = await fetch('/', { method: 'HEAD', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
    if (!response.ok && launcher && !signal.aborted) {
      source.close()
      location.replace(launcher + location.pathname)
      return
    }
    if (!signal.aborted) expectRoster()
  },
  onRetry: disconnected,
  onSnapshot: replaceBoard,
  onUpdate: applyUpdate,
  signals: {
    unavailable,
    joined(user) {
      selfUser = user
      showBoard(user)
      nameInput.value = user.name
      showPeople()
    },
    presence(roster, cursor) {
      if (!cursor) throw new Error('Roster arrived before the board')
      showPeople(roster)
      if (connected) return
      clearTimeout(joinTimer)
      connected = true
      status()
      sendPointer()
    }
  }
})
expectRoster()
