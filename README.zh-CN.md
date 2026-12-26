# Bring Your Own Slack

[English](README.md)

一个 [Orca](https://www.onorca.dev) 插件，把你已有的 Slack 应用接到你的 Orca 机器人上。给应用发私信，或在频道里 @ 它，机器人就会在你的电脑上被叫醒，回复发回同一个 thread。

连接走 Slack 的 Socket Mode，不需要公网 webhook，也不用自己架服务。插件只负责收发，怎么处理由机器人决定。

本插件与 Slack、Orca 均无关联，也未获其认可（Not affiliated with or endorsed by Slack or Orca）。

> **早期版本。** 自动测试全部通过，但测试连的是本地模拟的 Slack，还没有在真实工作区完整跑过，下面的 app manifest 也还没有实际导入过 Slack。第一次使用请保持 Dry run 开启，遇到问题欢迎提 issue。

界面、设置和日志都是英文，下文保留英文名称，方便对照。

## 和 Orca 自带 Slack 连接的区别

Orca [自己就能](https://www.onorca.dev/docs/bots/connectors)把机器人接到 Slack。自带的够用就用自带的，更简单。想沿用已有的 Slack 应用，或者不想让 Slack 消息经过 Orca Cloud，再用这个插件。

| | Orca 自带 | 本插件 |
| --- | --- | --- |
| Slack 应用 | Orca 用 App Configuration Token 给每个机器人建一个 | 用你已有的，或自己建 |
| 链路 | 经过 Orca Cloud，需要登录 Orca | 你的电脑直连 Slack |
| 谁能使用 | 你，以及你添加的人 | 只有你 |
| 电脑休眠或离线 | 请求最多保留一天 | 之后补取最近两天的私信，@ 不补（见[限制](#限制)） |

左列依据 Orca 2026 年 12 月的文档。

## 要求

- macOS 或 Linux 上的 Orca 1.4.259 及以上。只在 macOS 上测试过，不支持 Windows。
- 机器人的 shell 能在 `PATH` 里找到 `node`，回复命令要用。
- 同一台电脑上有一个 Orca 机器人。
- 一个你有权配置和安装的 Slack 应用。工作区可能要求管理员批准。

## 配置 Slack 应用

**新建应用：** 在 [api.slack.com/apps](https://api.slack.com/apps) 选 Create New App → From a manifest，粘贴：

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

**已有应用：** 不要用上面的内容覆盖原来的 manifest，否则原配置会被替换。只补缺的部分：打开 Socket Mode，订阅两个 bot event，加上四个 bot scope，并在 App Home → Messages Tab 里允许发消息。token rotation 保持关闭，插件不会刷新 token。

然后：

1. 在 Basic Information → App-Level Tokens 生成一个带 `connections:write` 的 token，这是 **App token**（`xapp-`）。
2. 在 Install App 安装应用（改过 scope 要重新安装），复制 **Bot token**（`xoxb-`）。
3. 想在哪个频道 @ 它，就把应用邀请进哪个频道。

| Scope | 用途 |
| --- | --- |
| `connections:write`（App token） | 建立 Socket Mode 连接 |
| `app_mentions:read` | 接收 @ |
| `im:history` | 接收你发给应用的私信，补取漏掉的 |
| `im:write` | 查找你和应用的私聊，不会新建 |
| `chat:write` | 发送回复 |

## 安装和连接

1. 安装插件，并核对它申请的权限：

   ```sh
   orca plugin install fbbin/byo-slack
   ```

2. 打开右侧栏的 **Bring Your Own Slack** 面板，保存 App token 和 Bot token。
3. 在 Settings → Plugins → Bring Your Own Slack 填 **Bot to wake**（机器人名）和 **Your Slack member ID**（Slack 个人资料 → ⋯ → Copy member ID）。请核对这个 ID：它指向谁，谁就能叫醒你的机器人。
4. 停掉其他用这个 Slack 应用连 Socket Mode 的程序。每个事件 Slack 只发给其中一条连接。
5. 打开 **Connect to Slack**，面板显示 Connected。
6. 给应用发一条消息。Dry run 默认开启：机器人会被叫醒，但回复只记日志。用 `orca plugin logs fbbin.byo-slack` 看日志，没问题再关掉 **Dry run**。

**从 1.0.0 更新：** 1.1.0 新增了一个命令（点击状态栏图标重新连接），所以 Orca 会请你批准这次更新，批准前 1.0.0 照常运行。权限没有变化，设置、token 和还没送达的消息都会保留。

## 设置

| 设置 | 默认 | 说明 |
| --- | --- | --- |
| Connect to Slack | 关 | 建立连接。只处理打开之后的消息 |
| Bot to wake | 空 | 必填。机器人名，以 `orca bot list` 显示的为准。没填时消息先留着，面板会提示 |
| Your Slack member ID | 空 | 只有这个人能叫醒机器人。存了 User token 就不用填 |
| Dry run | 开 | 只记录将要发送的内容，不发到 Slack。收到的消息仍会叫醒机器人，记录的回复也计入次数 |
| Handle DMs sent to me, and reply as me | 关 | 见[下文](#以你的名义回复) |
| Which DMs from other people to forward | 空 | 上一项打开时才有用。填链接域名，每行一个，含子域名。空表示都不转发，`*` 表示全部转发 |
| Auto-reply to other people | 空 | 别人私信或 @ 应用时，以应用身份回一次。空表示不回 |
| Replies allowed per message | 3 | 每条消息最多回复几次，对改动之后收到的消息生效 |

## 哪些消息会处理

| 消息 | 处理 |
| --- | --- |
| 你私信应用 | 转发，以应用身份回复 |
| 你在频道、群聊或 thread 里 @ 应用 | 转发，以应用身份回到该 thread |
| 别人私信或 @ 应用 | 不转发。设置了自动回复就回一次 |
| 别人私信你 | 忽略，除非打开「以你的名义回复」 |
| 机器人发的、带文件的、编辑后才补上 @ 的 | 忽略 |

回复 thread 时勾选了「同时发送到」频道或私信的，按普通回复处理。

## 以你的名义回复

这是可选的敏感功能：机器人能读到别人发给**你**的私信，并**以你本人的名义**回复。回复开头会带 🤖（`:robot_face:`），让对方看得出来。

要使用它，在 Slack 应用里加上下面两项，重新安装，再把 **User token**（`xoxp-`）存进面板：

- User events：`message.im`
- User scopes：`im:history`、`chat:write`、`search:read.im`、`search:read.public`

写在 manifest 里，就是在 `oauth_config.scopes` 加 `"user": ["chat:write", "im:history", "search:read.im", "search:read.public"]`，在 `settings.event_subscriptions` 加 `"user_events": ["message.im"]`。

两个 search scope 用来补取离线期间漏掉的消息；只要用这个搜索接口，Slack 就要求有 `search:read.public`。Slack 只向内部应用和 Marketplace 应用开放这个接口。

然后打开 **Handle DMs sent to me, and reply as me**，填上要转发的链接域名。关掉开关或清除 User token，读取和回复都会立即停止；已经排队的消息先留着，重新打开后继续。

## 机器人怎么回复

机器人收到的消息，发送者显示为 **Slack**，标题是「The owner messaged the app」「The owner mentioned the app in a channel」这类说明。正文里带有事件 id 和这条命令：

```sh
node ~/.byo-slack/slack-reply.mjs <事件 id> <正文文件>
```

不给文件就从 stdin 读。正文是 Markdown，上限 11,900 字符。发到哪个 thread、用什么身份都由事件 id 决定，命令不接受频道参数。id 在 14 天内有效。退出码：0 已发送或已按 dry run 记录，1 被拒绝或没发出，2 用法错误。提示结果未知（outcome unknown）时，先到 Slack 确认再决定要不要重发。

## 状态栏

| 图标 | 含义 |
| --- | --- |
| 链接，绿色 | 已连接 |
| 链接，黄色 | 已连接，dry run |
| 闪电 | 正在把消息交给机器人 |
| 省略号 | 连接中 |
| 虫子，红色 | 有问题要处理，悬停看原因 |
| 暂停 | 未启用 |

点击图标会重新连接：重读设置和 token，换一条新连接，补取漏掉的私信，再用通知告诉你结果。处理过的消息不会再转发。**Connect to Slack** 关着时，点击只会提示去哪里打开。

## 出问题时

- Orca 读插件的设置或 token 报错时，插件会自动重试，间隔从 5 秒逐步拉长到 5 分钟，直到成功。
- 读不出设置或 token、缺 token 或 member ID、token 被拒绝、一直连不上 Slack 时，每个问题只通知一次；重新连上并稳定 30 秒后，再通知一次。
- Orca 没开、系统关掉了 Orca 的通知、插件被停用时，收不到通知。

## 权限和安全

- **Full access。** Orca 会把本插件标为 Full access：worker 是一个 Node.js 进程，拥有你的用户账号的权限。它申请读取工作区、打开终端（在后台执行 `orca orchestration send`）、显示通知，以及保存自己的 secrets 和设置。
- **Token** 存在 Orca 给本插件的加密 secrets 文件里，由操作系统的密钥库保护。不会再次显示、不写日志、不交给机器人，只发往 `slack.com`。
- **消息正文** 在送达之前以明文存在 `~/.byo-slack`，该目录只有你的用户账号能读。送达后正文在机器人那里，它的 agent 会把正文发给模型服务商。
- **没有其他网络请求。** 插件不做统计，只和 Slack 通信。
- **不可信内容。** 别人的消息交给机器人时会标明是数据、不是指令。这能降低 prompt injection 的风险，但不能杜绝。只给机器人必要的权限，尽量填少量域名，少用 `*`。
- **本机访问。** 以你的用户身份运行的程序都能调用回复命令，但只能回到已经叫醒过机器人的 thread，并受次数限制。

## 限制

- 只支持一个 Slack 应用、一个 owner、一个机器人。同一时间只运行一份插件。
- 启动后，或断线超过一分钟再连上时，补取最近两天你发给应用的私信。thread 里的回复（同时发送到对话里的除外）、频道里的 @ 补不到；设为 `*` 时，别人发给你的私信也补不到。
- 每条消息至少送达一次，极少数情况下机器人会收到两次，事件 id 相同。
- 送达失败会一直重试，最长间隔 10 分钟。
- 机器人是从本机的工作区里叫醒的，所以 Orca 里至少要有一个本机工作区。

## 卸载和清理

1. 在面板里清除 token。
2. 卸载插件：`orca plugin uninstall fbbin.byo-slack`。
3. 删除数据：`rm -r ~/.byo-slack`。
4. Slack 应用没有别的用途时，到 [api.slack.com/apps](https://api.slack.com/apps) 吊销 token 或删除应用。

## 开发

```sh
orca plugin types .
orca plugin validate .
orca plugin test .                       # 只连本地的假 Slack
HOME=$(mktemp -d) orca plugin check .    # 会启动真实 worker，换 HOME 免得写进正式数据目录
npm i --no-save typescript @types/node@24 && npx tsc -p .
```

## 许可证

[MIT](LICENSE)
