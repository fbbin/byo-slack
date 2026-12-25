import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Incoming } from './events'

export type QueueItem = Incoming & {
  id: string
  links: string[]
  edited: boolean
  attempts: number
  nextAt: number
  /** Set while the wake command runs, until it writes its result file. */
  startedAt?: number
  terminalId?: string
}
/** Accepted events: only their threads can be replied to. */
export type Registered = Pick<Incoming, 'kind' | 'channel' | 'threadTs'> & { left: number; at: number }
export type State = {
  enabled: boolean
  /** Messages from before the connection was turned on are ignored (ms). */
  floor: number
  asMe: boolean
  /** Same, for DMs from other people: when replying as the owner was turned on. */
  asMeFloor: number
  seen: Record<string, number>
  queue: QueueItem[]
  events: Record<string, Registered>
  notified: Record<string, number>
  /** Faults that were notified and have not recovered. Kept on disk so a restarting worker does not repeat them. */
  faults: string[]
}

const DAY = 86_400_000

export class Store {
  state: State = { enabled: false, floor: 0, asMe: false, asMeFloor: 0, seen: {}, queue: [], events: {}, notified: {}, faults: [] }
  /** The state file was unreadable and has been kept under another name. */
  corrupt = false
  private file: string

  constructor(dir: string) {
    mkdirSync(join(dir, 'outbox'), { recursive: true, mode: 0o700 })
    this.file = join(dir, 'state.json')
    if (!existsSync(this.file)) return
    const raw = readFileSync(this.file, 'utf8')
    try {
      this.state = { ...this.state, ...JSON.parse(raw) }
    } catch {
      this.corrupt = true
      renameSync(this.file, `${this.file}.corrupt-${Date.now()}`)
    }
  }

  // ponytail: rewrites the whole file each time, fine for DM volume; switch to SQLite if that grows
  save(): void {
    const { state } = this
    const now = Date.now()
    for (const [key, at] of Object.entries(state.seen)) if (now - at > 30 * DAY) delete state.seen[key]
    for (const [id, e] of Object.entries(state.events)) {
      if (now - e.at > 14 * DAY && !state.queue.some((q) => q.id === id)) delete state.events[id]
    }
    const fd = openSync(`${this.file}.tmp`, 'w', 0o600)
    try {
      writeFileSync(fd, JSON.stringify(state))
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(`${this.file}.tmp`, this.file)
  }
}
