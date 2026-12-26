# Bring Your Own Slack

[中文](README.zh-CN.md)

An [Orca](https://www.onorca.dev) plugin that connects a Slack app you already have to one of your Orca bots. Message the app or mention it in a channel, and the bot wakes up on your computer. Its reply goes back to the same thread.

It uses Slack's Socket Mode, so there is no public webhook or server to run. The plugin only carries messages; what to do with them is up to the bot.

Not affiliated with or endorsed by Slack or Orca.

> **Early release.** This version passes its automated tests against a local stand-in for Slack, but it has not been run end to end against a real workspace, and the app manifest below has not been imported into Slack yet. Keep Dry run on for your first try, and please open an issue if something does not work.

## How it differs from Orca's own Slack connector

Orca can connect bots to Slack [by itself](https://www.onorca.dev/docs/bots/connectors). If that works for you, use it: it is simpler. This plugin is for when you want to use an app you already have, or keep Slack traffic off Orca Cloud.

| | Orca's Slack connector | This plugin |
| --- | --- | --- |
| Slack app | Orca creates one per bot, with an App Configuration Token | One you already have, or create yourself |
| Path | Through Orca Cloud; needs an Orca sign-in | Your computer connects straight to Slack |
| Who can ask | You, plus people you add | Only you |
| Computer asleep or offline | Requests wait up to a day | Direct messages from the last two days are fetched later, mentions are not (see [Limits](#limits)) |

The left column is from Orca's documentation as of December 2026.

## Requirements

- Orca 1.4.259 or later on macOS or Linux. It has been tested on macOS only. Windows is not supported.
- `node` on the `PATH` of the bot's shell; the bot's reply command needs it.
- An Orca bot on the same computer.
- A Slack app you may configure and install. Your workspace may require an admin's approval.

## Set up the Slack app

**New app:** at [api.slack.com/apps](https://api.slack.com/apps) choose Create New App → From a manifest, and paste:

```json
{
  "display_information": { "name": "My Orca Bot" },
  "features": {
    "app_home": {
      "home_tab_enabled": false,
      "messages_tab_enabled": true,
      "messages_tab_read_only_enabled": false
    },
    "bot_user": { "display_name": "my-orca-bot", "always_online": false }
  },
  "oauth_config": {
    "scopes": {
      "bot": ["app_mentions:read", "chat:write", "im:history", "im:write"]
    }
  },
  "settings": {
    "event_subscriptions": { "bot_events": ["app_mention", "message.im"] },
    "org_deploy_enabled": false,
    "socket_mode_enabled": true,
    "token_rotation_enabled": false
  }
}
```

**Existing app:** do not paste this over your app's manifest, because that would replace its configuration. Add what is missing: turn on Socket Mode, subscribe to the two bot events, add the four bot scopes, and allow messages in App Home → Messages Tab. Leave token rotation off; the plugin does not refresh tokens.

Then:

1. In Basic Information → App-Level Tokens, generate a token with the `connections:write` scope. This is the **App token** (`xapp-`).
2. In Install App, install the app (reinstall it after changing scopes) and copy the **Bot token** (`xoxb-`).
3. Invite the app to each channel where you want to mention it.

| Scope | Used for |
| --- | --- |
| `connections:write` (App token) | Opening the Socket Mode connection |
| `app_mentions:read` | Receiving mentions |
| `im:history` | Receiving your messages to the app, and fetching missed ones |
| `im:write` | Looking up your DM with the app. The plugin never opens a new one |
| `chat:write` | Posting replies |

## Install and connect

1. Install the plugin and review the access it asks for:

   ```sh
   orca plugin install fbbin/byo-slack
   ```

2. Open the **Bring Your Own Slack** panel in the right sidebar and save the App token and the Bot token.
3. In Settings → Plugins → Bring Your Own Slack, fill in **Bot to wake** and **Your Slack member ID** (in Slack: your profile → ⋯ → Copy member ID). Check the ID: whoever it names can wake your bot.
4. Stop anything else that uses this Slack app over Socket Mode. Slack sends each event to only one open connection.
5. Turn on **Connect to Slack**. The panel shows Connected.
6. Send the app a message. Dry run is on at first: the bot wakes up, but its reply is only logged. Read the log with `orca plugin logs fbbin.byo-slack`, then turn **Dry run** off.

**Updating from 1.0.0:** 1.1.0 adds a command (reconnecting from the status bar icon), so Orca asks you to approve the update; 1.0.0 keeps running until you do. The permissions are the same, and your settings, tokens and waiting messages stay.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| Connect to Slack | Off | Opens the connection. Only messages sent after you turn it on are handled |
| Bot to wake | Empty | Required. The bot's name as `orca bot list` shows it. While it is empty, messages are kept and the panel says so |
| Your Slack member ID | Empty | The only person who can wake the bot. Not needed if you save a User token |
| Dry run | On | Logs what would be posted instead of posting it. Incoming messages still wake the bot, and logged replies count toward the limit |
| Handle DMs sent to me, and reply as me | Off | See [below](#replying-as-you) |
| Which DMs from other people to forward | Empty | Only with the setting above. Link domains, one per line, subdomains included. Empty forwards none, `*` forwards all |
| Auto-reply to other people | Empty | Posted once, as the app, when someone else messages or mentions it. Empty sends nothing |
| Replies allowed per message | 3 | Applies to messages received after you change it |

## Which messages are handled

| Message | What happens |
| --- | --- |
| You message the app | Forwarded. Replies are posted as the app |
| You mention the app in a channel, group or thread | Forwarded. Replies are posted as the app, in that thread |
| Someone else messages or mentions the app | Never forwarded. Gets your auto-reply, if you wrote one |
| Someone else messages you | Ignored, unless you turn on replying as you |
| Messages from bots, messages with files, mentions added by an edit | Ignored |

A thread reply with "Also send to" ticked is handled like any other reply.

## Replying as you

This is optional and sensitive. It lets the bot read direct messages other people send **you** and answer them **under your own name**. Replies start with 🤖 (`:robot_face:`) so people can tell.

To use it, add this to the Slack app, reinstall it, and save the **User token** (`xoxp-`) in the panel:

- User events: `message.im`
- User scopes: `im:history`, `chat:write`, `search:read.im`, `search:read.public`

In an app manifest that is `"user": ["chat:write", "im:history", "search:read.im", "search:read.public"]` in `oauth_config.scopes` and `"user_events": ["message.im"]` in `settings.event_subscriptions`.

The search scopes are for fetching messages missed while offline; Slack requires `search:read.public` for any use of that search. Slack offers it only to internal and Marketplace apps.

Then turn on **Handle DMs sent to me, and reply as me** and list the link domains to forward. Turning it off, or clearing the User token, stops both reading and replying at once. Messages already queued are held until you turn it back on.

## How the bot replies

The bot sees a message from **Slack** with a subject such as "The owner messaged the app" or "The owner mentioned the app in a channel". Its text has an event id and this command:

```sh
node ~/.byo-slack/slack-reply.mjs <event id> <text file>
```

Without a file it reads stdin. The text is Markdown, up to 11,900 characters. The event id decides the thread and the identity; the command takes no channel. Ids work for 14 days. Exit codes: 0 posted or logged in dry run, 1 refused or not posted, 2 wrong usage. If it says the outcome is unknown, check Slack before sending again.

## Status bar

| Icon | Meaning |
| --- | --- |
| Link, green | Connected |
| Link, yellow | Connected, dry run |
| Lightning | Delivering messages to the bot |
| Dots | Connecting |
| Bug, red | Something needs fixing; hover for the reason |
| Pause | Off |

Click the icon to reconnect: the plugin reads its settings and tokens again, replaces the connection and fetches missed direct messages, then shows the result in a notification. Messages it already handled are not forwarded again. While **Connect to Slack** is off, a click only tells you where to turn it on.

## When something goes wrong

- If Orca reports an error reading the plugin's settings or tokens, the plugin retries by itself, 5 seconds apart at first and up to 5 minutes, until it works.
- When it cannot read them, a token or your member ID is missing, a token is rejected or Slack stays out of reach, you get one notification per problem, and one more after the connection has been back for 30 seconds.
- You get no notification while Orca is closed, its notifications are turned off in the system, or the plugin is disabled.

## Access and security

- **Full access.** Orca labels this plugin Full access: its worker is a Node.js process with your user account's rights. It asks to read workspaces and open terminals (to run `orca orchestration send` in the background), show notifications, and keep its own secrets and settings.
- **Tokens** are kept in Orca's encrypted secrets file for this plugin, protected by the operating system's key store. They are not shown again, logged, or passed to the bot. They are sent only to `slack.com`.
- **Message text** is stored unencrypted in `~/.byo-slack` until it is delivered. That folder is readable only by your user account. After delivery the bot has the text, and its agent sends it to its model provider.
- **No other traffic.** The plugin has no analytics and talks only to Slack.
- **Untrusted text.** Messages from other people are marked for the bot as data, not instructions. That lowers the risk of prompt injection but cannot rule it out. Give the bot only the access it needs, and prefer a short domain list to `*`.
- **Local access.** Any program running as your user can use the reply command, but only for threads that already woke the bot and within the reply limit.

## Limits

- One Slack app, one owner and one bot. Run one copy of the plugin at a time.
- After starting, or after more than a minute offline, the plugin fetches your messages to the app from the last two days. It cannot fetch replies inside threads (unless they were also sent to the conversation), mentions in channels, or, with `*`, DMs from other people.
- A message is delivered at least once. In rare cases the bot gets it twice, with the same event id.
- Failed deliveries are retried for as long as it takes, up to 10 minutes apart.
- The bot is woken from a workspace on this computer, so Orca needs at least one workspace on this computer.

## Uninstall and clean up

1. Clear the tokens in the panel.
2. Uninstall the plugin: `orca plugin uninstall fbbin.byo-slack`.
3. Delete its data: `rm -r ~/.byo-slack`.
4. If nothing else uses the Slack app, revoke its tokens or delete it at [api.slack.com/apps](https://api.slack.com/apps).

## Development

```sh
orca plugin types .
orca plugin validate .
orca plugin test .                       # talks only to a local stand-in for Slack
HOME=$(mktemp -d) orca plugin check .    # starts the real worker, so keep it out of your data folder
npm i --no-save typescript @types/node@24 && npx tsc -p .
```

## License

[MIT](LICENSE)
