import { atom, Badge, Button, Callout, Heading, Input, KeyValue, plugin, read, Row, secrets, set, Stack, Text, type PanelContext } from 'orca'
import { TOKENS, validToken, type Status, type TokenKind } from './protocol'

const KINDS = Object.keys(TOKENS) as TokenKind[]
const CONNECTION = {
  disabled: 'Off',
  incomplete: 'Setup needed',
  connecting: 'Connecting',
  connected: 'Connected'
}
const REPLY_AS_ME = { off: 'Off', on: 'On', 'no-token': 'On, but no User token' }

const status = atom<Status | null>(null)
const drafts = atom<Record<TokenKind, string>>({ app: '', bot: '', user: '' })
const message = atom('')

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('status.changed', (next) => set(status, next)))
  plugin.request('status.get').then(
    (next) => set(status, next),
    () => set(message, 'The plugin worker did not answer. Check the plugin log.')
  )
}

async function change(kind: TokenKind, value: string | null): Promise<void> {
  const { key, label, prefix } = TOKENS[kind]
  if (value !== null && !validToken(kind, value)) {
    set(message, `Not saved: the ${label} should start with ${prefix}`)
    return
  }
  try {
    await (value === null ? secrets.delete(key) : secrets.set(key, value))
    set(drafts, { ...read(drafts), [kind]: '' })
    set(status, await plugin.request('tokens.changed'))
    set(message, `${label} ${value === null ? 'cleared' : 'saved'}.`)
  } catch {
    set(message, `Could not update the ${label}. Check the plugin log.`)
  }
}

export default function Panel() {
  const s = read(status)
  const draft = read(drafts)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Bring Your Own Slack</Heading>
        <Badge tone={s?.connection === 'connected' ? 'success' : 'warning'}>{s ? CONNECTION[s.connection] : '…'}</Badge>
      </Row>
      {s?.problems.map((problem) => (
        <Callout key={problem} tone="warning">
          {problem}
        </Callout>
      ))}
      {s ? (
        <KeyValue
          items={[
            { label: 'Bot to wake', value: s.botName || 'Not set' },
            { label: 'Dry run', value: s.dryRun ? 'On (replies are only logged)' : 'Off (replies are posted)' },
            { label: 'Reply as me', value: REPLY_AS_ME[s.replyAsMe] },
            { label: 'Waiting', value: s.held ? `${s.queued} (${s.held} held: Reply as me is not active)` : String(s.queued) },
            { label: 'You', value: s.identity.user ?? 'Unknown' },
            { label: 'Slack app', value: s.identity.bot ?? 'Not checked' }
          ]}
        />
      ) : null}
      {KINDS.map((kind) => (
        <Stack key={kind} gap="xs">
          <Input
            label={`${TOKENS[kind].label} (${s?.configured[kind] ? 'saved' : kind === 'user' ? 'optional' : 'not set'})`}
            type="password"
            placeholder={`${TOKENS[kind].prefix}…`}
            value={draft[kind]}
            onChange={(value) => set(drafts, { ...read(drafts), [kind]: value.trim() })}
          />
          <Row gap="xs">
            <Button size="sm" disabled={!draft[kind]} onPress={() => change(kind, read(drafts)[kind])}>
              Save {TOKENS[kind].label}
            </Button>
            {s?.configured[kind] ? (
              <Button size="sm" variant="ghost" onPress={() => change(kind, null)}>
                Clear {TOKENS[kind].label}
              </Button>
            ) : null}
          </Row>
        </Stack>
      ))}
      {read(message) ? <Text>{read(message)}</Text> : null}
      <Text muted size="xs">
        Connect, choose the bot and change everything else in Settings → Plugins → Bring Your Own Slack.
      </Text>
    </Stack>
  )
}
