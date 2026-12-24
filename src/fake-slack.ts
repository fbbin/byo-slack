// A local stand-in for Slack: HTTP methods and a Socket Mode WebSocket. Tests only; no network.
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'

function frame(opcode: number, text: string): Buffer {
  const body = Buffer.from(text)
  const head = body.length < 126 ? Buffer.from([0x80 | opcode, body.length]) : Buffer.from([0x80 | opcode, 126, body.length >> 8, body.length & 255])
  return Buffer.concat([head, body])
}

export class FakeConnection {
  acks: string[] = []
  closed = false
  socket: Socket
  constructor(socket: Socket) {
    this.socket = socket
    let buffer = Buffer.alloc(0)
    socket.on('error', () => {})
    socket.on('close', () => (this.closed = true))
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length >= 6) {
        const opcode = buffer[0] & 15
        let size = buffer[1] & 127
        let at = 2
        if (size === 126) {
          size = buffer.readUInt16BE(2)
          at = 4
        }
        if (buffer.length < at + 4 + size) return
        const mask = buffer.subarray(at, at + 4)
        const body = Buffer.from(buffer.subarray(at + 4, at + 4 + size).map((b, i) => b ^ mask[i % 4]))
        buffer = buffer.subarray(at + 4 + size)
        if (opcode === 1) this.acks.push(JSON.parse(body.toString()).envelope_id)
        if (opcode === 8) socket.end(frame(8, ''))
      }
    })
  }
  send(message: unknown): void {
    this.socket.write(frame(1, JSON.stringify(message)))
  }
  ping(): void {
    this.socket.write(frame(9, 'hi'))
  }
  drop(): void {
    this.socket.destroy()
  }
}

export async function fakeSlack() {
  const calls: { method: string; token: string; params: any }[] = []
  const conns: FakeConnection[] = []
  const handlers: Record<string, (params: any, token: string) => any> = {
    'auth.test': (_p, token) =>
      token.startsWith('xoxp') ? { user_id: 'UOWNER', user: 'owner', team: 'T' } : { user_id: 'UBOT', user: 'bot', team: 'T' },
    'conversations.open': () => ({ channel: { id: 'DBOT' } }),
    'apps.connections.open': () => ({ url: `ws://127.0.0.1:${port}/link?ticket=secret-ticket` }),
    'chat.getPermalink': (p) => ({ permalink: `https://x.slack.com/archives/${p.channel}/p${p.message_ts}` }),
    'assistant.search.context': () => ({ results: { messages: [] } }),
    'conversations.history': () => ({ messages: [] }),
    'chat.postMessage': () => ({ ts: '9.9' })
  }
  const fake = { calls, conns, handlers, hello: true, api: '', of: (m: string) => calls.filter((c) => c.method === m), close }
  const server = createServer(async (req: IncomingMessage, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const method = req.url!.split('/').pop()!
    const token = String(req.headers.authorization).replace('Bearer ', '')
    const params = req.headers['content-type']?.includes('json') ? JSON.parse(raw || '{}') : Object.fromEntries(new URLSearchParams(raw))
    calls.push({ method, token, params })
    const { status = 200, headers = {}, ...body } = handlers[method]?.(params, token) ?? { ok: false, error: 'unknown_method' }
    res.writeHead(status, { 'content-type': 'application/json', ...headers })
    res.end(JSON.stringify({ ok: true, ...body }))
  })
  server.on('upgrade', (req, socket: Socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const conn = new FakeConnection(socket)
    conns.push(conn)
    if (fake.hello) conn.send({ type: 'hello', num_connections: conns.filter((c) => !c.closed).length })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  fake.api = `http://127.0.0.1:${port}/api`
  async function close(): Promise<void> {
    for (const conn of conns) conn.drop()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  return fake
}
