export type Links = { name: string; editor: string; viewer: string }
export type Point = { x: number; y: number }
export type Kind = 'note' | 'rect' | 'ellipse' | 'text' | 'pen' | 'arrow'
export type Item = Point & {
  id: string; version: number; kind: Kind; w: number; h: number
  color: string; text: string; points: string
}
export type Snapshot = { version: number; items: Item[] }
export type Change = { op: 'put' | 'delete'; item: Item }
export type Update = Change & { author: number }
export type Person = { user: number; name: string; color: string; tabs: number }
export type Identity = Omit<Person, 'tabs'> & {
  id: number; token: string; title: string; editable: boolean; viewer: string
}
export type Pointer = Point & { visible: boolean; drag: string; dx: number; dy: number }
export type Tab = Pointer & { id: number; user: number }
export type Roster = { people: Person[]; tabs: Tab[] }
export type Signals = { unavailable: undefined; joined: Identity; presence: Roster }
