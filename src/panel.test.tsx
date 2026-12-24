import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { Status } from './protocol'

const base: Status = {
  configured: { app: false, bot: false, user: false },
  identity: {},
  connection: 'incomplete',
  problems: ['No bot to wake'],
  queued: 0,
  held: 0,
  dryRun: true,
  botName: '',
  replyAsMe: 'off'
}

test('a saved token shows as saved with its identity and is never read back', async () => {
  const host: ReturnType<typeof mockHost> = mockHost({
    requests: {
      'status.get': () => base,
      'tokens.changed': () => ({ ...base, configured: { ...base.configured, bot: !!host.data().secrets.botToken }, identity: { bot: 'bot (UBOT) @ T' } })
    }
  })
  const view = await mount(panel, { host })
  assert.ok(view.find({ type: 'Callout', text: 'No bot to wake' }))
  assert.ok(view.find({ label: 'User token (optional)' }))
  await view.type({ label: /^Bot token/ }, 'xoxp-wrongkind123')
  await view.press({ text: 'Save Bot token' })
  assert.deepEqual(host.data().secrets, {})
  assert.ok(view.find({ text: /should start with xoxb-/ }))

  await view.type({ label: /^Bot token/ }, 'xoxb-1234567890', { replace: true })
  await view.press({ text: 'Save Bot token' })
  assert.deepEqual(host.data().secrets, { botToken: 'xoxb-1234567890' })
  assert.ok(view.find({ label: 'Bot token (saved)' }))
  assert.ok(JSON.stringify(view.tree()).includes('bot (UBOT) @ T'))
  assert.ok(!JSON.stringify(view.tree()).includes('1234567890'))
  assert.equal(host.callsOf('secrets.get').length, 0)

  await view.post('status.changed', { ...base, connection: 'connected', problems: [], dryRun: false, botName: 'helper', held: 2 })
  assert.ok(view.find({ text: 'Connected' }))
  assert.equal(view.find({ type: 'Callout' }), null)
  assert.ok(JSON.stringify(view.tree()).includes('2 held'))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
