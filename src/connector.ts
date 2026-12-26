import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Tone } from 'orca'
import type { OrcaWorkerApi } from 'orca/worker'
import { classify, matchLinks, parseHosts, plain, renderBody, renderSubject, type Identity, type Incoming } from './events'
import { TOKENS, validToken, type Status, type TokenKind } from './protocol'
import { callSlack, safeError, SlackError, SocketMode, type SocketTimings } from './slack'
import { Store, type QueueItem } from './store'

const MAX_TEXT = 11_900 // chat.postMessage caps markdown_text at 12000; leave room for the prefix
const NAME = 'Bring Your Own Slack'
const CLICK = ' (click to reconnect)'
const LOOKBACK_MS = 2 * 86_400_000

export const DEFAULTS = {
  api: 'https://slack.com/api',
  dir: join(homedir(), '.byo-slack'),
  bin: fileURLToPath(new URL('../bin/', import.meta.url)),
  socket: {
    backoffMs: 1000,
    maxBackoffMs: 60_000,
    helloTimeoutMs: 15_000,
    minLifeMs: 10_000,
    watchdogMs: 15_000,
    stalePingMs: 60_000,
    staleQuietMs: 300_000
  } as SocketTimings,
  takeoverMs: 5000,
  /** How long to wait before retrying a rejected token. */
  authRetryMs: 300_000,
  /** Notify after this many failures in a row, about two or three minutes with the backoff above. */
  notifyAfterFailures: 8,
  notifyEveryMs: 1_800_000,
  tickMs: 500,
  deliverTimeoutMs: 120_000,
  deliverBackoffMs: 10_000,
  maxDeliverBackoffMs: 600_000,
  /** Catch up after a gap longer than this. */
  gapMs: 60_000,
  /** Slack rate-limits a second search made right after the first. */
  searchGapMs: 60_000,
  /** Retry reading the settings or tokens after this long, doubling up to the maximum. */
  configRetryMs: 5000,
  maxConfigRetryMs: 300_000,
  /** Connected this long counts as recovered, so a connection that comes and goes does not notify each time. */
  recoverMs: 30_000,
  /** Report on a click on the status bar icon after this long at the latest. */
  manualMs: 60_000
}
export type Options = typeof DEFAULTS

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const quote = (path: string): string => `'${path.replaceAll("'", "'\\''")}'`

function listening(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(path, () => {
      probe.destroy()
      resolve(true)
    }).on('error', () => resolve(false))
  })
}

export async function start(orca: OrcaWorkerApi, options: Partial<Options> = {}): Promise<() => Promise<void>> {
  const o: Options = { ...DEFAULTS, ...options }
  const outbox = join(o.dir, 'outbox')
  const socketPath = join(o.dir, 'reply.sock')
  // Two copies (say a development folder and an install) would overwrite each other's state. On a restart the old process may still be exiting, so wait a little
  const deadline = Date.now() + o.takeoverMs
  while (await listening(socketPath)) {
    if (Date.now() > deadline) {
      orca.log('Another byo-slack is already running; this one will not start')
      return async () => {}
    }
    await sleep(200)
  }
  const store = new Store(o.dir)
  const { state } = store
  let stopped = false

  // ---------- Status and notifications ----------
  let tokens: Partial<Record<TokenKind, string>> = {}
  // Defaults live only in the manifest; a setting that is not set takes its default
  const manifest = JSON.parse(readFileSync(join(o.bin, '../orca-plugin.json'), 'utf8'))
  const defaults = Object.fromEntries(manifest.contributes.settings.map((x: any) => [x.key, x.default]))
  let cfg: Record<string, unknown> = defaults
  const loadSettings = async (): Promise<void> => {
    cfg = { ...defaults, ...(await orca.settings.get()) }
  }
  await loadSettings().catch(() => {}) // before the first delivery tick; a failure leaves the defaults
  let who: { owner?: string; userId?: string; userName?: string; userProblem?: string; botUser?: string; botName?: string; botDm?: string | null } = {}
  let connection: Status['connection'] = 'disabled'
  let problem: string | undefined
  /** Reconnecting after a drop. Only the status bar shows it; the panel keeps showing `connection`. */
  let reconnecting = false
  /** The settings and tokens in memory are complete; until then nothing is reported as missing. */
  let configRead = false

  const text = (key: string): string => String(cfg[key] ?? '').trim()
  // Only an explicit false sends for real
  const dryRun = (): boolean => cfg.dryRun !== false
  const wakeName = (): string => text('botName').replace(/^bot:/, '')
  const ownerId = (): string => text('ownerId').toUpperCase()
  const badOwnerId = (): boolean => !!ownerId() && !/^[UW][A-Z0-9]{4,}$/.test(ownerId())
  /** Reading the owner's DMs and posting under their name: off unless they turned it on and saved a matching User token. */
  const asMe = (): boolean => cfg.replyAsMe === true && !!tokens.user && !who.userProblem
  const ready = (): QueueItem[] => state.queue.filter((item) => item.kind !== 'dm' || asMe())
  /** What keeps the plugin from connecting. */
  const setupProblems = (): string[] => {
    const missing = [
      !tokens.app && TOKENS.app.label,
      !tokens.bot && TOKENS.bot.label,
      !ownerId() && !tokens.user && 'your Slack member ID (or a User token)'
    ].filter(Boolean)
    return [
      missing.length > 0 && `Missing: ${missing.join(', ')}`,
      badOwnerId() && 'Your Slack member ID should look like U0123456789'
    ].filter((x) => typeof x === 'string')
  }
  const problems = (): string[] =>
    [
      problem,
      ...(configRead
        ? [who.userProblem, ...setupProblems(), !wakeName() && 'No bot to wake. Set the bot name in Settings → Plugins; messages are kept until then']
        : [])
    ].filter((x) => typeof x === 'string')
  const status = (): Status => {
    const user = who.userId && who.userId === who.owner ? who.userName : who.owner
    return {
      configured: { app: !!tokens.app, bot: !!tokens.bot, user: !!tokens.user },
      identity: { ...(who.botName && { bot: who.botName }), ...(user && { user }) },
      connection,
      problems: problems(),
      queued: ready().length,
      held: state.queue.length - ready().length,
      dryRun: dryRun(),
      botName: wakeName(),
      replyAsMe: cfg.replyAsMe !== true ? 'off' : tokens.user ? 'on' : 'no-token'
    }
  }
  /** Icon and colour only, no text; the first match wins. The icons differ from those Orca's own status bar items use. Orca draws tooltips on one line. */
  const statusBar = (): { icon: 'link' | 'zap' | 'more' | 'bug' | 'pause'; tone: Tone; tooltip: string } => {
    if (connection === 'disabled') return { icon: 'pause', tone: 'neutral', tooltip: 'Slack: off' }
    const wrong = problems()
    if (wrong.length) return { icon: 'bug', tone: 'danger', tooltip: `Slack: error. ${wrong.join('; ')}` }
    if (connection === 'connecting' || reconnecting) return { icon: 'more', tone: 'warning', tooltip: 'Slack: connecting' }
    const queued = ready().length
    const dry = dryRun() ? ' (dry run)' : ''
    if (queued) return { icon: 'zap', tone: 'accent', tooltip: `Slack: delivering ${queued} message${queued > 1 ? 's' : ''}${dry}` }
    if (dry) return { icon: 'link', tone: 'warning', tooltip: 'Slack: dry run. Replies are logged, not posted' }
    return { icon: 'link', tone: 'success', tooltip: 'Slack: connected' }
  }
  let shown = ''
  const updateStatusBar = (): void => {
    const next = statusBar()
    // Orca refuses tooltips of more than 256 characters
    if (connection !== 'disabled') next.tooltip = `${next.tooltip.slice(0, 256 - CLICK.length)}${CLICK}`
    const key = JSON.stringify(next)
    if (stopped || key === shown) return
    shown = key
    orca.host.call('statusBar.update', { id: 'status', ...next }).catch(() => {
      if (shown === key) shown = '' // it did not land; try again at the next status
    })
  }
  const publish = (): void => {
    if (stopped) return
    orca.panels.post('status.changed', status())
    updateStatusBar()
  }
  const log = (message: string): void => orca.log(message)
  const show = (body: string): Promise<boolean> =>
    orca.host.call('notifications.show', { title: NAME, body }).then(
      ({ delivered }) => {
        if (!delivered) log('Notification was not shown')
        return delivered
      },
      (e) => {
        log(`Notification failed: ${safeError(e)}`)
        return false
      }
    )
  const notify = (kind: string, body: string): void => {
    if (Date.now() - (state.notified[kind] ?? 0) < o.notifyEveryMs) return
    state.notified[kind] = Date.now()
    try {
      store.save() // kept on disk so a restarting worker does not repeat it
    } catch {}
    void show(body)
  }
  const setFaults = (faults: string[]): void => {
    if (stopped || faults.join() === state.faults.join()) return
    state.faults = faults
    try {
      store.save()
    } catch {}
  }
  /** Set from a click on the status bar icon until its result is shown. */
  let manual: ReturnType<typeof setTimeout> | undefined
  /** Shows the result of a click; does nothing when no click is waiting for one. */
  const settle = (body: string): boolean => {
    if (!manual) return false
    clearTimeout(manual)
    manual = undefined
    void show(body)
    return true
  }
  /** A fault that keeps messages from coming in: one notification each until it recovers, except that a click always gets its result. */
  const raise = (kind: string, body: string): void => {
    const known = state.faults.includes(kind)
    if (known) return void settle(body)
    clearTimeout(manual)
    manual = undefined
    setFaults([...state.faults, kind])
    void show(body).then((shown) => {
      if (!shown) setFaults(state.faults.filter((x) => x !== kind)) // not seen, so the next failure tries again
    })
  }
  const report = (what: string, error: unknown, alert = notify): void => {
    const code = safeError(error)
    log(`${what}: ${code}`)
    if (error instanceof SlackError && error.auth) {
      problem = `${TOKENS[error.kind].label} rejected (${error.code})`
      alert(`token:${error.kind}`, `${problem}. Check it in the plugin panel.`)
      publish()
    }
  }

  // ---------- Slack ----------
  const slack = (kind: TokenKind, method: string, params?: Record<string, unknown>, form?: boolean): Promise<any> => {
    const token = tokens[kind]
    if (!token) return Promise.reject(new SlackError(method, 'not_authed', kind))
    return callSlack(o.api, kind, token, method, params, form)
  }

  async function identify(): Promise<void> {
    const mine = who // a token change replaces who, so an old request cannot write into the new one
    const fixed = ownerId()
    if (!mine.userId && tokens.user) {
      try {
        const r = await slack('user', 'auth.test')
        mine.userId = String(r.user_id)
        mine.userName = `${r.user} (${r.user_id}) @ ${r.team}`
        mine.userProblem =
          fixed && fixed !== mine.userId ? `The User token belongs to ${mine.userId}, not to your Slack member ID ${fixed}` : undefined
      } catch (e) {
        // The User token is optional once the member ID names the owner: carry on without it
        if (!fixed || !(e instanceof SlackError && e.auth)) throw e
        mine.userProblem = `User token rejected (${e.code})`
        log(mine.userProblem)
      }
    }
    mine.owner = fixed || mine.userId
    if (!mine.botUser && tokens.bot) {
      const r = await slack('bot', 'auth.test')
      mine.botUser = String(r.user_id)
      mine.botName = `${r.user} (${r.user_id}) @ ${r.team}`
    }
    publish()
  }

  async function openSocket(): Promise<string> {
    const mine = who
    try {
      await identify()
      if (!mine.botDm) {
        // prevent_creation: look up the existing DM, never open one
        const r = await slack('bot', 'conversations.open', { users: mine.owner, prevent_creation: true }).catch((e) => {
          if (e instanceof SlackError && e.code === 'channel_not_found') return {}
          throw e
        })
        mine.botDm = r.channel?.id ?? null
      }
      const { url } = await slack('app', 'apps.connections.open')
      if (o.api.startsWith('https:') && !String(url).startsWith('wss://')) throw { code: 'bad_socket_url' }
      return url
    } catch (e) {
      if (e instanceof SlackError && e.auth) e.retryAfterMs = o.authRetryMs
      throw e
    }
  }

  /** If the write fails, undo the change and throw, so the event is not acked. */
  function saveOr(undo: () => void): void {
    try {
      store.save()
    } catch (e) {
      undo()
      log(`Could not save the event; not acked, Slack will resend: ${safeError(e)}`)
      notify('disk', 'Could not save a Slack event. Check free disk space.')
      throw e
    }
  }

  /** Someone else messaged or mentioned the app: at most one fixed reply, if the owner wrote one. Recorded first and never retried. */
  function autoReply(m: Incoming): void {
    const key = `${m.channel}:${m.ts}:*`
    if (!text('autoReply') || key in state.seen) return
    state.seen[key] = Date.now()
    saveOr(() => delete state.seen[key])
    const where = `channel=${m.channel} thread=${m.threadTs}`
    void (async () => {
      await loadSettings()
      if (!text('autoReply')) return
      if (dryRun()) return log(`[dry run] Would auto-reply ${where}`)
      await slack('bot', 'chat.postMessage', { channel: m.channel, thread_ts: m.threadTs, text: text('autoReply') })
      log(`Auto-replied ${where}`)
    })().catch((e) => report(`Auto-reply failed ${where}`, e))
  }

  /** Deduplicate, register, queue and save. */
  function accept(m: Incoming): void {
    if (m.kind === 'dm' && !asMe()) return
    const links = m.kind === 'dm' ? matchLinks(m.text, parseHosts(cfg.linkHosts)) : ['*']
    const keyOf = (link: string): string => `${m.channel}:${m.ts}:${link}`
    const fresh = links.filter((link) => !(keyOf(link) in state.seen))
    if (!fresh.length) return
    const id = randomBytes(8).toString('hex')
    const now = Date.now()
    for (const link of fresh) state.seen[keyOf(link)] = now
    state.events[id] = { kind: m.kind, channel: m.channel, threadTs: m.threadTs, left: Number(cfg.maxReplies), at: now }
    state.queue.push({ ...m, id, links: fresh, edited: fresh.length < links.length, attempts: 0, nextAt: 0 })
    saveOr(() => {
      for (const link of fresh) delete state.seen[keyOf(link)]
      delete state.events[id]
      state.queue.pop()
    })
    log(`Received event=${id} kind=${m.kind} channel=${m.channel} ts=${m.ts}`)
    publish()
  }

  // ---------- Catching up ----------
  let sweep = 0
  type Job = { host: string; cursor?: string; page: number }

  async function search(job: Job, since: number): Promise<Job | undefined> {
    const mine = who
    const r = await slack('user', 'assistant.search.context', {
      query: job.host,
      channel_types: ['im'],
      content_types: ['messages'],
      limit: 20,
      sort: 'timestamp',
      sort_dir: 'desc',
      ...(job.cursor && { cursor: job.cursor })
    })
    if (mine !== who) return // reloaded meanwhile: the owner is not known yet, and a new catch-up follows
    const messages: any[] = r.results?.messages ?? []
    const recent = messages.filter((x) => Number(x.message_ts) > since)
    for (const x of recent.reverse()) {
      const channel = String(x.channel_id)
      const user = x.author_user_id
      if (!channel.startsWith('D') || channel === who.botDm || x.is_author_bot) continue
      if (!user || user === who.owner || user === who.botUser) continue
      const permalink = String(x.permalink ?? '')
      const threadTs = /[?&]thread_ts=([\d.]+)/.exec(permalink)?.[1] ?? x.message_ts
      accept({ kind: 'dm', channel, ts: x.message_ts, threadTs, user, text: String(x.content ?? ''), permalink })
    }
    const cursor = r.response_metadata?.next_cursor
    // ponytail: at most 5 pages (100 messages) per host; more than that in two days offline is missed
    return cursor && recent.length === messages.length && job.page < 5 ? { ...job, cursor, page: job.page + 1 } : undefined
  }

  /** The owner's messages to the app: read from the DM's history, which leaves out replies in threads unless they were also sent to the DM. */
  async function ownerHistory(since: number): Promise<void> {
    if (!who.botDm) return
    const r = await slack('bot', 'conversations.history', { channel: who.botDm, oldest: String(since), limit: '100' }, true)
    for (const x of (r.messages ?? []).reverse()) {
      if (x.user !== who.owner || !plain(x.subtype) || x.bot_id) continue
      accept({ kind: 'owner', channel: who.botDm, ts: x.ts, threadTs: x.thread_ts ?? x.ts, user: x.user, text: x.text ?? '' })
    }
  }

  async function catchUp(): Promise<void> {
    const mine = ++sweep
    const since = Math.max(state.floor, Date.now() - LOOKBACK_MS) / 1000
    const hosts = asMe() ? parseHosts(cfg.linkHosts).filter((host) => host !== '*') : []
    const jobs: (Job | 'owner')[] = ['owner', ...hosts.map((host) => ({ host, page: 1 }))]
    while (jobs.length && mine === sweep && !stopped) {
      const job = jobs[0]
      let wait = job === 'owner' ? 0 : o.searchGapMs
      try {
        const next = job === 'owner' ? await ownerHistory(since) : await search(job, Math.max(since, state.asMeFloor / 1000))
        jobs.shift()
        if (next) jobs.unshift(next)
      } catch (e) {
        if (mine !== sweep) return
        report('Catch-up failed', e)
        if (e instanceof SlackError && !e.retryable) jobs.shift()
        else wait = Math.max(o.searchGapMs, (e as SlackError).retryAfterMs ?? 0)
      }
      if (jobs.length) await sleep(wait)
    }
    if (mine === sweep && !stopped) log('Catch-up finished')
  }

  // ---------- Connection ----------
  let socket: SocketMode | undefined

  /** What reload is doing, for the message when it fails. */
  let step = ''
  let recoverTimer: ReturnType<typeof setTimeout> | undefined

  async function reload(): Promise<void> {
    clearTimeout(recoverTimer)
    const old = socket
    socket = undefined
    sweep++
    configRead = false
    tokens = {}
    who = {}
    reconnecting = false
    if (connection === 'connected') connection = 'connecting'
    await old?.stop()
    step = 'read the settings'
    await loadSettings()
    if (stopped) return
    const enabled = cfg.enabled === true
    const wantsAsMe = cfg.replyAsMe === true
    if (enabled !== state.enabled || wantsAsMe !== state.asMe) {
      // Turning something on starts from now: nothing older is forwarded
      if (enabled && !state.enabled) state.floor = Date.now()
      if (wantsAsMe && !state.asMe) state.asMeFloor = Date.now()
      state.enabled = enabled
      state.asMe = wantsAsMe
      step = 'save the state'
      store.save()
    }
    if (!enabled) {
      setFaults([])
      settle('Connect to Slack is off, so nothing was connected. Turn it on in Settings → Plugins → Bring Your Own Slack.')
    }
    step = 'read the saved tokens'
    const found: typeof tokens = {}
    for (const kind of Object.keys(TOKENS) as TokenKind[]) {
      const value = await orca.secrets.get(TOKENS[kind].key)
      if (value && validToken(kind, value)) found[kind] = value
    }
    if (stopped) return
    tokens = found
    problem = undefined
    configRead = true
    const setup = setupProblems()
    if (!enabled || setup.length) {
      connection = enabled ? 'incomplete' : 'disabled'
      publish()
      if (enabled) raise('setup', `Not connected to Slack. ${setup.join('; ')}. Tokens go in the plugin panel, the member ID in Settings → Plugins.`)
      if (!badOwnerId()) await identify().catch((e) => report('Could not check identity', e))
      return
    }
    connection = 'connecting'
    publish()
    socket = new SocketMode({
      timings: o.socket,
      open: openSocket,
      onEnvelope(envelope) {
        if (envelope.type !== 'events_api' || !who.owner) return
        const m = classify(envelope.payload, who as Identity)
        if (m) (m.kind === 'other' ? autoReply : accept)(m)
      },
      onConnected(others, gapMs) {
        connection = 'connected'
        reconnecting = false
        problem = undefined
        log(`Connected to Slack; other connections of this app: ${others}`)
        if (others && gapMs === Infinity) {
          problem = `This Slack app has ${others} other Socket Mode connection${others > 1 ? 's' : ''}, so some events go there`
          notify('shared', `${problem}. Stop the other client.`)
        }
        publish()
        if (settle('Reconnected to Slack. Missed direct messages are being fetched.')) setFaults([])
        clearTimeout(recoverTimer)
        recoverTimer = setTimeout(() => {
          if (!state.faults.length) return
          setFaults([])
          void show('Connected to Slack again. Missed direct messages are being fetched.')
        }, o.recoverMs)
        if (gapMs > o.gapMs) void catchUp()
      },
      onLost() {
        clearTimeout(recoverTimer)
        reconnecting = true
        updateStatusBar()
      },
      onDown(error, failures) {
        clearTimeout(recoverTimer)
        connection = 'connecting'
        problem = `Connection failed (${safeError(error)})`
        report(`Slack connection failed, attempt ${failures}`, error, raise)
        // report has already raised a rejected token
        if (!(error instanceof SlackError && error.auth) && (manual || failures >= o.notifyAfterFailures)) {
          raise('connect', `Cannot reach Slack (${safeError(error)}); still trying. Check your network. Missed direct messages are fetched after it reconnects.`)
        }
        publish()
      }
    })
  }
  let reloading: Promise<void> = Promise.resolve()
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let loadFailures = 0

  /** Reloads; if that fails, tries again later until it works. Whether it is on and where catch-up starts stay as they were. */
  async function tryReload(): Promise<void> {
    clearTimeout(retryTimer)
    retryTimer = undefined
    if (stopped) return
    try {
      await reload()
      loadFailures = 0
    } catch (e) {
      if (stopped) return
      const wait = Math.min(o.maxConfigRetryMs, o.configRetryMs * 2 ** loadFailures++)
      problem = `Could not ${step} (${safeError(e)}); retrying`
      log(`${problem} in ${Math.round(wait / 1000)} s, attempt ${loadFailures}`)
      retryTimer = setTimeout(() => void enqueue(), wait)
      connection = state.enabled ? 'connecting' : 'disabled'
      if (state.enabled || manual) {
        raise('config', `${problem}. No Slack messages come in until this works. If it goes on, restart Orca; your tokens are still saved. Missed direct messages are fetched afterwards.`)
      }
      publish()
    }
  }
  const enqueue = (): Promise<void> => (reloading = reloading.then(tryReload))
  /** Reloads now instead of at the next retry. */
  const requestReload = (): Promise<void> => {
    clearTimeout(retryTimer)
    loadFailures = 0
    return enqueue()
  }

  /** The status bar icon was clicked: read everything again and reconnect. More clicks do nothing until the result is shown. */
  function reconnect(): string {
    if (!manual) {
      manual = setTimeout(() => settle(`Still not connected to Slack after ${o.manualMs / 1000} seconds; still trying. Check your network, or restart Orca.`), o.manualMs)
      void requestReload()
    }
    return 'Reconnecting to Slack. A notification will show the result.'
  }

  // ---------- Waking the bot ----------
  const replyCommand = `node ${quote(join(o.dir, 'slack-reply.mjs'))}`
  const outboxFile = (item: QueueItem, extension: string): string => join(outbox, `${item.id}.${extension}`)

  function exitCode(item: QueueItem): string | null {
    try {
      return readFileSync(join(outbox, `${item.id}.${item.attempts}.rc`), 'utf8').trim()
    } catch {
      return null
    }
  }

  function cleanOutbox(): void {
    for (const name of readdirSync(outbox)) {
      if (!state.queue.some((item) => name.startsWith(`${item.id}.`))) rmSync(join(outbox, name), { force: true })
    }
  }

  /** The terminal has to open in a workspace on this machine: a remote one does not have the message file. */
  async function localWorkspace(): Promise<string> {
    const { workspaces } = await orca.host.call('workspace.list')
    const local = workspaces.filter((w) => !w.hostId || w.hostId === 'local')
    if (!local.length) throw { code: 'no_local_workspace' }
    const focused = await orca.host.call('workspace.readContext').catch(() => null)
    return (local.find((w) => w.id === focused?.workspaceId) ?? local[0]).id
  }

  async function closeTerminal(terminalId: string | undefined): Promise<void> {
    if (!terminalId) return
    for (let i = 0; i < 3; i++) {
      try {
        await orca.host.call('terminal.close', { terminalId })
        return
      } catch (e) {
        // after the command ends the tab stays behind as exited unless it is closed
        if ((e as { retryable?: boolean }).retryable !== true) return log(`Could not close the terminal: ${safeError(e)}`)
        await sleep(1000)
      }
    }
  }

  function finish(item: QueueItem): void {
    state.queue.splice(state.queue.indexOf(item), 1)
    store.save()
    cleanOutbox()
    log(`Delivered event=${item.id}`)
    publish()
  }

  function fail(item: QueueItem, reason: string): void {
    item.startedAt = item.terminalId = undefined
    item.nextAt = Date.now() + Math.min(o.maxDeliverBackoffMs, o.deliverBackoffMs * 2 ** (item.attempts - 1))
    log(`Delivery failed event=${item.id} attempt ${item.attempts}: ${reason}`)
    if (item.attempts >= 3) notify('delivery', `Could not wake the bot "${wakeName()}" (${reason}). Check the bot name in Settings → Plugins; still trying.`)
    store.save()
  }

  async function deliver(): Promise<void> {
    const waiting = ready()
    if (configRead && !wakeName() && waiting.length) notify('bot', 'Slack messages are waiting: set the name of the bot to wake in Settings → Plugins.')
    const item = state.queue.find((i) => i.startedAt) ?? (wakeName() ? waiting.find((i) => i.nextAt <= Date.now()) : undefined)
    if (!item) return
    const code = item.attempts ? exitCode(item) : null
    if (item.startedAt) {
      if (code === null && Date.now() - item.startedAt < o.deliverTimeoutMs) return
      await closeTerminal(item.terminalId)
      return code === '0' ? finish(item) : fail(item, code === null ? 'timeout' : `exit_${code}`)
    }
    // the last attempt was called a timeout but succeeded later
    if (code === '0') return finish(item)
    if (item.kind !== 'owner' && !item.permalink) {
      item.permalink = await slack(item.kind === 'dm' ? 'user' : 'bot', 'chat.getPermalink', { channel: item.channel, message_ts: item.ts }, true).then(
        (r) => String(r.permalink),
        () => undefined
      )
    }
    item.attempts++
    item.startedAt = Date.now()
    store.save() // saved before the terminal opens: if killed after this, a restart waits for the result
    try {
      writeFileSync(outboxFile(item, 'to'), wakeName(), { mode: 0o600 })
      writeFileSync(outboxFile(item, 'subject'), renderSubject(item), { mode: 0o600 })
      writeFileSync(outboxFile(item, 'md'), renderBody(item.id, item, item.links, item.edited, replyCommand), { mode: 0o600 })
      const { terminalId } = await orca.host.call('terminal.create', {
        workspaceId: await localWorkspace(),
        title: NAME,
        command: `exec /bin/sh ${quote(join(o.dir, 'wake.sh'))} ${item.id} ${item.attempts}`
      })
      item.terminalId = terminalId
      store.save()
    } catch (e) {
      await closeTerminal(item.terminalId)
      fail(item, safeError(e))
    }
  }
  let delivering: Promise<void> | undefined
  const ticker = setInterval(() => {
    delivering ??= deliver()
      .catch((e) => log(`Delivery error: ${safeError(e)}`))
      .finally(() => (delivering = undefined))
  }, o.tickMs)

  // ---------- Replies ----------
  type Answer = { ok: boolean; message: string }
  const refuse = (message: string): Answer => {
    log(`Reply refused: ${message}`)
    return { ok: false, message: `Refused: ${message}` }
  }

  async function reply(request: any): Promise<Answer> {
    if (typeof request !== 'object' || request === null) return refuse('malformed request')
    const { event, text: body, ...extra } = request
    if (Object.keys(extra).length) return refuse('only an event id and text are accepted; the target cannot be chosen')
    if (typeof event !== 'string' || !Object.hasOwn(state.events, event)) return refuse('unknown event')
    if (typeof body !== 'string' || !body.trim()) return refuse('the text is empty')
    if (body.length > MAX_TEXT) return refuse(`the text has ${body.length} characters; the limit is ${MAX_TEXT}`)
    await reloading // the tokens are not in memory while it runs
    await loadSettings()
    const target = state.events[event]
    if (!target || target.left <= 0) return refuse('no replies left for this event')
    if (target.kind === 'dm' && !asMe()) return refuse('replying as the owner is off or has no working User token')
    target.left--
    store.save()
    const as: TokenKind = target.kind === 'dm' ? 'user' : 'bot'
    const where = `event=${event} as=${as} channel=${target.channel} thread=${target.threadTs} length=${body.length}`
    if (dryRun()) {
      log(`[dry run] Would post ${where}`)
      return { ok: true, message: `[dry run] Logged only, not posted to Slack. ${where}. Replies left: ${target.left}` }
    }
    try {
      await slack(as, 'chat.postMessage', {
        channel: target.channel,
        thread_ts: target.threadTs,
        markdown_text: target.kind === 'dm' ? `:robot_face: ${body}` : body
      })
    } catch (e) {
      report(`Reply failed ${where}`, e)
      if (e instanceof SlackError && e.unknownOutcome) {
        return { ok: false, message: `Outcome unknown (${e.code}): it may have been posted. Check Slack before sending again.` }
      }
      target.left++
      store.save()
      return { ok: false, message: `Not posted: ${safeError(e)}` }
    }
    log(`Replied ${where}`)
    return { ok: true, message: `Posted. Replies left: ${target.left}` }
  }

  const sockets = new Set<Socket>()
  const server = createServer((conn) => {
    sockets.add(conn)
    conn.setEncoding('utf8')
    conn.setTimeout(30_000, () => conn.destroy())
    conn.on('error', () => {})
    conn.on('close', () => sockets.delete(conn))
    let input = ''
    let handled = false
    conn.on('data', (chunk) => {
      if (handled) return
      input += chunk
      if (input.length > 262_144) return conn.destroy()
      const end = input.indexOf('\n')
      if (end < 0) return
      handled = true
      let request: unknown
      try {
        request = JSON.parse(input.slice(0, end))
      } catch {}
      reply(request)
        .catch((e): Answer => ({ ok: false, message: `internal error: ${safeError(e)}` }))
        .then((answer) => conn.end(`${JSON.stringify(answer)}\n`))
    })
  })
  server.on('error', (e) => {
    log(`Reply channel error: ${safeError(e)}`)
    notify('reply-socket', 'The reply channel did not start, so the bot cannot reply for now.')
  })

  // ---------- Startup ----------
  for (const name of ['wake.sh', 'slack-reply.mjs']) {
    copyFileSync(join(o.bin, name), join(o.dir, name))
    chmodSync(join(o.dir, name), 0o700)
  }
  cleanOutbox()
  rmSync(socketPath, { force: true })
  // the folder is 0700, so no other user gets in between listen and chmod
  server.listen(socketPath, () => chmodSync(socketPath, 0o600))
  if (store.corrupt) notify('state', 'The state file was damaged. It was kept under another name and a new one started; check Slack for messages not yet delivered.')

  orca.panels.handle('status.get', status)
  orca.panels.handle('tokens.changed', async () => {
    await requestReload()
    return status()
  })
  orca.commands.register('reconnect', reconnect)
  orca.settings.onDidChange(({ key }) => {
    if (key === 'botName') for (const item of state.queue) item.nextAt = 0 // a corrected name is tried at once
    if (retryTimer || ['enabled', 'ownerId', 'replyAsMe'].includes(key)) return void requestReload()
    loadSettings().then(publish, (e) => log(`Could not read settings: ${safeError(e)}`))
  })
  orca.events.on('workspace.changed', () => {}) // subscribed so that Orca starts the worker when it launches
  void requestReload()

  return async () => {
    stopped = true
    clearInterval(ticker)
    for (const timer of [retryTimer, recoverTimer, manual]) clearTimeout(timer)
    void socket?.stop()
    for (const conn of sockets) conn.destroy()
    await new Promise((resolve) => server.close(resolve))
    await delivering
  }
}
