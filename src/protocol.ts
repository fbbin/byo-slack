export type TokenKind = 'app' | 'bot' | 'user'
export type Status = {
  configured: Record<TokenKind, boolean>
  identity: { bot?: string; user?: string }
  connection: 'disabled' | 'incomplete' | 'connecting' | 'connected'
  /** What needs fixing. Error codes only: never a token or message text. */
  problems: string[]
  /** Messages waiting to be delivered. */
  queued: number
  /** DMs from other people, kept back while replying as the owner is off. */
  held: number
  dryRun: boolean
  /** The Orca bot to wake; empty when not set. */
  botName: string
  replyAsMe: 'off' | 'on' | 'no-token'
}

export const TOKENS: Record<TokenKind, { key: string; label: string; prefix: string }> = {
  app: { key: 'appToken', label: 'App token', prefix: 'xapp-' },
  bot: { key: 'botToken', label: 'Bot token', prefix: 'xoxb-' },
  user: { key: 'userToken', label: 'User token', prefix: 'xoxp-' }
}

export function validToken(kind: TokenKind, value: string): boolean {
  return value.startsWith(TOKENS[kind].prefix) && /^[A-Za-z0-9-]{10,}$/.test(value)
}

declare module 'orca' {
  interface PluginRequests {
    'status.get': { output: Status }
    /** Sent after the panel writes secrets, so the worker reads them again. Tokens never pass through here. */
    'tokens.changed': { output: Status }
  }
  interface PluginPanelEvents {
    'status.changed': Status
  }
}
