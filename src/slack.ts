import diagnostics from 'node:diagnostics_channel'
import type { TokenKind } from './protocol'

const AUTH_ERRORS = new Set([
  'invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive',
  'missing_scope', 'not_allowed_token_type', 'no_permission', 'org_login_required'
])

export class SlackError extends Error {
  method: string
  code: string
  kind: TokenKind
  retryAfterMs?: number
  constructor(method: string, code: string, kind: TokenKind, retryAfterMs?: number) {
    super(`${method}: ${code}`)
    this.method = method
    this.code = code
    this.kind = kind
    this.retryAfterMs = retryAfterMs
  }
  get auth(): boolean {
    return AUTH_ERRORS.has(this.code)
  }
  /** The request may have reached Slack; whether it took effect is unknown. */
  get unknownOutcome(): boolean {
    return this.code === 'network' || /^http_/.test(this.code)
  }
  get retryable(): boolean {
    return this.unknownOutcome || ['ratelimited', 'internal_error', 'fatal_error', 'service_unavailable', 'request_timeout'].includes(this.code)
  }
}

/** Logs and notifications get error codes only: raw messages from fetch and others may carry headers or the socket URL ticket. */
export function safeError(error: unknown): string {
  if (error instanceof SlackError) return error.message
  const e = error as { code?: unknown; name?: unknown } | null
  for (const value of [e?.code, e?.name]) {
    if (typeof value === 'string' && /^\w{1,40}$/.test(value)) return value
  }
  return 'unknown_error'
}

export async function callSlack(
  api: string,
  kind: TokenKind,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  form = false
): Promise<any> {
  let response: Response
  let data: any = null
  try {
    response = await fetch(`${api}/${method}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8'
      },
      body: form ? new URLSearchParams(params as Record<string, string>).toString() : JSON.stringify(params)
    })
    data = await response.json().catch(() => null)
  } catch {
    throw new SlackError(method, 'network', kind)
  }
  const retryAfterMs = Number(response.headers.get('retry-after')) * 1000 || undefined
  if (response.status === 429) throw new SlackError(method, 'ratelimited', kind, retryAfterMs)
  if (typeof data !== 'object' || data === null) throw new SlackError(method, `http_${response.status}`, kind)
  if (data.ok !== true) {
    const code = /^\w{1,60}$/.test(data.error) ? data.error : 'unknown_error'
    throw new SlackError(method, code, kind, retryAfterMs)
  }
  return data
}

export type SocketTimings = {
  backoffMs: number
  maxBackoffMs: number
  helloTimeoutMs: number
  /** A connection that drops sooner than this counts as a failure and backs off, so connect-then-drop cannot spin. */
  minLifeMs: number
  watchdogMs: number
  /** Slack pings every few to tens of seconds; a connection that has seen pings and stays quiet this long is dead. */
  stalePingMs: number
  /** Fallback when pings are not visible: replace a connection that stays quiet this long. */
  staleQuietMs: number
}

type Conn = { ws: WebSocket; last: number; helloAt: number; pings: boolean }

export class SocketMode {
  private conns = new Set<Conn>()
  private current?: Conn
  private connecting = false
  private stopped = false
  private failures = 0
  private alive = -Infinity
  private retry?: ReturnType<typeof setTimeout>
  private watchdog: ReturnType<typeof setInterval>
  private o: {
    timings: SocketTimings
    /** Returns a new WebSocket URL. */
    open(): Promise<string>
    /** Acked after it returns; if it throws there is no ack and Slack resends. */
    onEnvelope(envelope: any): void
    /** others: connections of the same app that are not ours; gapMs: how long there was no live connection, Infinity the first time. */
    onConnected(others: number, gapMs: number): void
    onDown(error: unknown, failures: number): void
    /** The current connection is gone and is being replaced. Not called when Slack asks for a refresh: the old one still works then. */
    onLost(): void
  }

  constructor(o: SocketMode['o']) {
    this.o = o
    diagnostics.subscribe('undici:websocket:ping', this.onPing)
    this.watchdog = setInterval(() => this.checkStale(), o.timings.watchdogMs)
    void this.connect()
  }

  /** Resolves once the connections have closed, or after 3 seconds, so that a new one does not run next to them. */
  async stop(): Promise<void> {
    this.stopped = true
    diagnostics.unsubscribe('undici:websocket:ping', this.onPing)
    clearInterval(this.watchdog)
    clearTimeout(this.retry)
    for (const conn of this.conns) conn.ws.close()
    for (let i = 0; i < 60 && this.conns.size; i++) await new Promise((resolve) => setTimeout(resolve, 50))
  }

  // The standard WebSocket hides pings; Node's built-in undici reports them on a diagnostics channel
  private onPing = (message: unknown): void => {
    for (const conn of this.conns) {
      if ((message as { websocket?: unknown }).websocket !== conn.ws) continue
      conn.pings = true
      conn.last = Date.now()
      if (conn.helloAt) this.alive = conn.last
    }
  }

  private checkStale(): void {
    const conn = this.current
    if (!conn) return
    const limit = conn.pings ? this.o.timings.stalePingMs : this.o.timings.staleQuietMs
    if (Date.now() - conn.last <= limit) return
    this.current = undefined
    this.failures = 0
    conn.ws.close()
    this.o.onLost()
    void this.connect()
  }

  private async connect(): Promise<void> {
    if (this.connecting || this.stopped) return
    clearTimeout(this.retry)
    this.connecting = true
    try {
      const url = await this.o.open()
      if (!this.stopped) await this.dial(url)
    } catch (error) {
      this.connecting = false
      this.backoff(error)
    }
    this.connecting = false
  }

  private backoff(error: unknown): void {
    if (this.stopped) return
    this.failures++
    const { backoffMs, maxBackoffMs } = this.o.timings
    const wait = Math.min(maxBackoffMs, backoffMs * 2 ** (this.failures - 1)) * (0.75 + Math.random() / 2)
    this.o.onDown(error, this.failures)
    clearTimeout(this.retry)
    this.retry = setTimeout(() => void this.connect(), Math.max(wait, (error as SlackError)?.retryAfterMs ?? 0))
  }

  /** The connection dropped or Slack asked for a refresh: open the new one first and close the old one after its hello. */
  private replace(conn: Conn, reason: string): void {
    if (conn !== this.current || this.stopped) return
    if (Date.now() - conn.helloAt < this.o.timings.minLifeMs) {
      if (!this.connecting) this.backoff({ code: reason })
      return
    }
    this.failures = 0
    void this.connect()
  }

  /** Connected only once hello arrives. */
  private dial(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url)
      const conn: Conn = { ws, last: Date.now(), helloAt: 0, pings: false }
      this.conns.add(conn)
      const giveUp = (code: string): void => {
        clearTimeout(timer)
        reject({ code })
      }
      const timer = setTimeout(() => {
        giveUp('hello_timeout')
        ws.close()
      }, this.o.timings.helloTimeoutMs)
      ws.onerror = () => {}
      ws.onclose = () => {
        this.conns.delete(conn)
        giveUp('socket_closed')
        this.replace(conn, 'socket_closed')
        if (conn !== this.current) return
        this.current = undefined
        if (!this.stopped) this.o.onLost()
      }
      ws.onmessage = ({ data }) => {
        if (this.stopped) return
        conn.last = Date.now()
        if (conn.helloAt) this.alive = conn.last
        let message: any
        try {
          message = JSON.parse(String(data))
        } catch {
          return
        }
        if (message?.type === 'hello') {
          clearTimeout(timer)
          const old = this.current
          const gapMs = conn.last - this.alive
          conn.helloAt = this.alive = conn.last
          this.current = conn
          resolve()
          this.o.onConnected(Math.max(0, (Number(message.num_connections) || 0) - this.conns.size), gapMs)
          old?.ws.close()
        } else if (message?.type === 'disconnect') {
          const reason = /^\w{1,40}$/.test(message.reason) ? message.reason : 'disconnect'
          giveUp(reason)
          this.replace(conn, reason)
        } else if (typeof message?.envelope_id === 'string') {
          try {
            this.o.onEnvelope(message)
          } catch {
            return
          }
          ws.send(JSON.stringify({ envelope_id: message.envelope_id }))
        }
      }
    })
  }
}
