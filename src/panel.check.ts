import { defineCheck } from 'orca/testing'
import type { Status } from './protocol'

const ready: Status = {
  configured: { app: true, bot: true, user: false },
  identity: { bot: 'helper (U0EXAMPLE1) @ Example Team', user: 'U0EXAMPLE2' },
  connection: 'connected',
  problems: [],
  queued: 0,
  held: 0,
  dryRun: true,
  botName: 'helper',
  replyAsMe: 'off'
}

export default defineCheck({
  setup: {},
  noBot: { requests: { 'status.get': { ...ready, botName: '', queued: 2, problems: ['No bot to wake. Set the bot name in Settings → Plugins; messages are kept until then'] } } },
  connected: { requests: { 'status.get': ready } }
})
