import { createId, isCuid } from '@paralleldrive/cuid2'
import type { Links } from './types.ts'

const error = document.getElementById('error')!
const create = document.querySelector<HTMLButtonElement>('#new-board button')!
const title = document.querySelector<HTMLInputElement>('#board-name')!
const invite = document.querySelector<HTMLInputElement>('#board-id')!

function report(message: string) {
  error.textContent = message
  error.hidden = false
}

document.getElementById('new-board')!.onsubmit = async event => {
  event.preventDefault()
  const name = title.value.trim() || 'Untitled board'
  if (new TextEncoder().encode(name).length > 64) return report('Keep the board name under 65 bytes.')
  create.disabled = true
  error.hidden = true
  try {
    const links: Links = { name, editor: createId(), viewer: createId() }
    const response = await fetch('/api/boards', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Tandem': '1' },
      body: JSON.stringify(links)
    })
    if (response.status === 409) return report('This demo has reached its 16-board limit. You can still join an existing board.')
    if (!response.ok) throw new Error()
    location.assign('/b/' + links.editor)
  } catch {
    report('Could not create the board. Reload and try again.')
  } finally {
    create.disabled = false
  }
}

document.getElementById('join-board')!.onsubmit = event => {
  event.preventDefault()
  const input = invite.value.trim()
  const id = input.match(/^https?:\/\/[^/]+\/b\/([a-z0-9]+)\/?$/)?.[1] ?? input
  if (!isCuid(id, { minLength: 24, maxLength: 24 })) {
    report('Enter a 24-character board ID or a Tandem invitation link.')
    return invite.focus()
  }
  location.assign('/b/' + id)
}
