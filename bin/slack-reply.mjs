#!/usr/bin/env node
// Hands a reply to the byo-slack worker. It never sees a token and cannot choose a channel or thread.
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [event, file, ...rest] = process.argv.slice(2)
if (!/^[0-9a-f]{16}$/.test(event ?? '') || rest.length) {
  console.error('Usage: slack-reply.mjs <event id> [text file]; reads the text from stdin without a file')
  process.exit(2)
}
const text = readFileSync(file ?? 0, 'utf8')
const socket = connect(join(dirname(fileURLToPath(import.meta.url)), 'reply.sock'))
let answer = ''
socket.setEncoding('utf8')
socket.setTimeout(40_000, () => socket.destroy(new Error('timeout')))
socket.on('connect', () => socket.write(`${JSON.stringify({ event, text })}\n`))
socket.on('data', (chunk) => (answer += chunk))
socket.on('error', (error) => {
  console.error(`Could not reach the byo-slack plugin (${error.code ?? error.message}). After a timeout the reply may have been posted: check Slack first.`)
  process.exitCode = 1
})
socket.on('end', () => {
  let result
  try {
    result = JSON.parse(answer)
  } catch {
    result = { ok: false, message: 'The plugin closed the connection; outcome unknown. Check Slack first.' }
  }
  ;(result.ok ? console.log : console.error)(result.message)
  process.exitCode = result.ok ? 0 : 1
})
