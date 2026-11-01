# claude-telegram-bridge

Control Claude Code, Codex and OpenCode terminals from Telegram. Send text, voice notes and files, follow ongoing work, receive generated documents and resume saved conversations.

The bridge runs on your computer and uses the wmux CLI to reach each terminal. Agent hooks send notifications to one configured Telegram chat. Different agent accounts can share that chat.

[Leia em português](README.pt-BR.md) · [Guia de uso em português](docs/telegram-usage.md)

## Mobile panel

Send `/menu` or `/start` to open the persistent keyboard:

| Button | Action |
| --- | --- |
| Agentes | Choose an active agent |
| Conversas | Browse and resume saved conversations |
| Arquivos | Browse project documents and request an attachment |
| Andamento | Check delivery status and observed activity |
| Interromper | Send Esc without closing the chosen terminal |
| Trocar agente | Change the destination of your next messages |

Once you choose an agent, text, voice notes and attachments go to it without an ID prefix. The panel shows the destination and preserves your selection across bridge restarts. If the terminal closes or changes agent/conversation, select it again.

Explicit targets take precedence over the selection:

1. `s:<id> message` or `@project message`.
2. A reply to a notification or attachment caption containing `[s:<id>]`.
3. A recognized agent name at the beginning of the message.
4. The agent selected in the panel.

With `requireTarget: true`, messages without a recognized or selected destination are refused. Ambiguous names are not silently assigned to another agent. Spoken names use approximate matching to handle transcription errors.

## Delivery and ongoing work

Each instruction submitted to a terminal gets an updated status card:

| Stage | Evidence |
| --- | --- |
| Recebido pelo bot | The bridge received the instruction |
| Enviado ao terminal | wmux acknowledged the text and submission keys |
| Agente processando | A matching prompt hook, or a matching conversation entry followed by agent activity |

A terminal that was already busy is not proof that it received a new instruction. Without a matching signal, the card stays at the terminal-delivery stage.

Messages are submitted while the agent is working. The bridge does not hold them until the turn ends. Codex uses Enter for the active turn; a working Claude uses its native send-now shortcut. Claude may move work to the background or interrupt its response, depending on what it is doing.

If text was pasted but submission was not confirmed, `/enviar s:<id>` submits the existing draft. The bridge does not automatically paste it again. Answer pending permission prompts before sending a new instruction.

For Codex, the bridge checks whether the exact pasted receipt is still in the input box after Enter and, if so, presses Enter again without pasting twice. New and resumed agents must show a ready terminal before receiving instructions; opening them runs independently so the bot can keep handling other messages.

The monitor checks local signals every 15 seconds, aggregates completed-tool progress with at least two minutes between updates, and alerts after ten minutes without observed activity during work. Silence can also mean a long operation. Offline wmux, closed terminals and replaced conversations are handled separately. Existing hook notices for permission requests and completed turns are not repeated.

If a final-answer hook fails, the monitor can recover the complete answer from a genuinely completed Claude or Codex turn in the local transcript. Confirmed message parts are tracked across restarts. Saved status and project files remain available when a pane closes or wmux times out. **Última resposta** retrieves the saved final answer on request, including after an uncertain network acknowledgement; an uncertain POST is not automatically repeated.

## Files in both directions

Send a PDF, spreadsheet, video, photo or other document by replying to an agent notification with the attachment. You can also select the agent first, or add a caption such as `s:<id> analyze this file`.

The original file is saved under `telegram-anexos` in the project folder, and its path accompanies the instruction. Filenames are sanitized and existing files are not overwritten.

To receive a generated file, ask the agent to create it and send it through Telegram. The installed skill and instructions attached to Telegram prompts explain the CLI:

```powershell
node "$HOME/.claude/hooks/telegram-send.mjs" "C:/project/report.pdf" --caption "Requested report"
```

The same command sends Excel files, CSVs and other documents. MP4 files are sent as playable videos. The configured chat and credentials are read locally.

**Arquivos** lists recent project documents with names, sizes, dates and resend buttons. **Trocar projeto** opens other known projects. Confirmed CLI sends are recorded too, including artifacts outside the project folder. A file that changed after opening the list requires a catalogue refresh before resending.

Scanning is bounded and skips hidden, dependency, build and incoming-attachment directories. It does not recursively scan the entire home directory. These are recent project artifacts, without assuming every file was created by an agent.

The public Bot API supports new uploads up to 50 MB and bot downloads up to 20 MB. For larger files, `telegramApiBase` can point to an official local Bot API server, with uploads up to 2,000 MB and downloads without the public 20 MB cap. That server needs a separate installation.

## Saved conversations

`/resume` and `/sessoes` show saved Claude and Codex conversations with titles, folders, dates and buttons. Lists have pagination and filters:

```text
/sessoes claude
/sessoes codex project-name
/resume codex <conversation-id>
/retomar s:<old-terminal-id>
```

Resuming uses the exact saved conversation ID. An already-open conversation points to its existing terminal. Conversations saved before installing the bridge can appear. Subagent transcripts and archived Codex sessions are excluded; sessions are not automatically unarchived.

## Bot commands

| Command | Action |
| --- | --- |
| `/menu`, `/painel`, `/start` | Open the panel |
| `/agentes`, `/trocar` | Choose the destination agent |
| `/panes`, `/terminais` | List active agent terminals |
| `/status`, `/andamento` | Inspect agent state or tracked activity |
| `/sessoes [claude\|codex] [filter]` | Browse saved conversations |
| `/resume [agent] <id>` | Resume a saved conversation |
| `/retomar s:<id>` | Resume an old terminal's registered conversation |
| `/arquivos [project-filter]` | Browse project artifacts |
| `/arquivo s:<id> <path>` | Receive a specific file |
| `/enviar s:<id>` | Submit an existing draft |
| `/parar s:<id>` | Interrupt with Esc |
| `/diff s:<id> [file]` | Inspect Git changes |
| `/tela s:<id>` | Read the last 25 terminal lines |
| `/pastas [filter]` | Find project folders |
| `/novo <folder> \| <task>` | Start Claude in that folder |
| `/codex <folder> \| <task>` | Start Codex in that folder |
| `/opencode <folder> \| <task>` | Start OpenCode in that folder |
| `/nome s:<id> <alias>` | Give a terminal a spoken alias |
| `/scan` | Refresh active-agent registration |
| `/matar s:<id>` | Terminate a bridge-managed agent |
| `/ajuda`, `/help` | Show command help |

Commands and button labels are currently in Portuguese.

## Requirements

- Windows with wmux and the agent CLIs you intend to use.
- Node.js 24, the version used for validation. Binary uploads use `fs.openAsBlob`.
- A Telegram bot created with [BotFather](https://t.me/BotFather).
- An OpenAI API key if you want voice transcription.

Notification hooks can send messages without wmux. Terminal delivery, live-agent discovery, spawning and interruption require wmux.

## Installation

Run these PowerShell commands from the repository:

```powershell
$bridgeHooks = Join-Path $HOME ".claude/hooks"
New-Item -ItemType Directory -Path $bridgeHooks -Force | Out-Null

foreach ($name in @("files.mjs", "sessions.mjs", "catalog.mjs", "tracking.mjs", "notifier-transport.mjs", "panel.mjs", "telegram-send.mjs", "codex-notify.mjs")) {
    Copy-Item -LiteralPath (Join-Path "src" $name) -Destination (Join-Path $bridgeHooks $name) -Force
}
Copy-Item src/bridge.mjs (Join-Path $bridgeHooks "telegram-bridge.mjs") -Force
Copy-Item src/notify.mjs (Join-Path $bridgeHooks "telegram-notify.mjs") -Force
Copy-Item src/setup.mjs (Join-Path $bridgeHooks "telegram-setup.mjs") -Force
```

Keep the supporting modules together. The daemon, file CLI and notification scripts import them.

### Bot configuration

Create the bot, send it a message, then run setup before starting the daemon:

```powershell
node "$HOME/.claude/hooks/telegram-setup.mjs" "<BOT_TOKEN>"
```

Setup finds the chat ID and writes `~/.claude/telegram.json`. See [config.example.json](config.example.json) for project roots, wmux location and transcription options.

### Claude Code hooks

Merge these entries into `~/.claude/settings.json`, preserving other hooks. Replace `C:/Users/you` with your home directory.

```json
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{
      "type": "command",
      "command": "node \"C:/Users/you/.claude/hooks/telegram-notify.mjs\"",
      "async": true,
      "timeout": 15
    }] }],
    "Stop": [{ "hooks": [{
      "type": "command",
      "command": "node \"C:/Users/you/.claude/hooks/telegram-notify.mjs\"",
      "timeout": 20
    }] }],
    "Notification": [{ "hooks": [{
      "type": "command",
      "command": "node \"C:/Users/you/.claude/hooks/telegram-notify.mjs\"",
      "timeout": 20
    }] }]
  }
}
```

Keep Claude `Stop` and `Notification` synchronous so their requests can finish. `UserPromptSubmit` records timing and acceptance markers locally.

### Codex hooks

Merge a native Stop hook into `~/.codex/hooks.json`:

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{
      "type": "command",
      "command": "node \"C:/Users/you/.claude/hooks/codex-notify.mjs\" --stdin",
      "async": true,
      "timeout": 120
    }] }]
  }
}
```

Review and trust the command in Codex `/hooks`, then restart or resume the CLI. Remove a legacy `notify` entry from `~/.codex/config.toml` if it would duplicate notifications. The notifier still accepts legacy events for older sessions.

JSON travels through stdin, avoiding Windows argument-length error 206. See the [Codex hooks documentation](https://learn.chatgpt.com/docs/hooks).

### OpenCode and the file-send skill

To enable OpenCode notifications:

```powershell
$pluginDirectory = Join-Path $HOME ".config/opencode/plugin"
New-Item -ItemType Directory -Path $pluginDirectory -Force | Out-Null
Copy-Item src/opencode-plugin.js (Join-Path $pluginDirectory "telegram.js") -Force
```

The plugin loads on the next OpenCode start and imports the installed `tracking.mjs`.

Install the file-send skill for Claude and Codex:

```powershell
foreach ($directory in @("$HOME/.claude/skills/telegram-files", "$HOME/.codex/skills/telegram-files")) {
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    Copy-Item docs/telegram-files-SKILL.md (Join-Path $directory "SKILL.md") -Force
}
```

### Startup and recovery

```powershell
node "$HOME/.claude/hooks/telegram-bridge.mjs"
```

Send `/menu` to the bot. For hidden Windows startup, copy [install/bridge.vbs](install/bridge.vbs) to the folder opened by `Win+R`, `shell:startup`. For recovery, copy it to `~/.claude/hooks/telegram-bridge.vbs` and configure Task Scheduler to run that script with `wscript.exe` every five minutes.

The listener on `127.0.0.1:49787` prevents two local daemon instances. The heartbeat is updated every 30 seconds.

When updating an installation, back up the installed files, copy supporting modules before their importing scripts, and restart the bridge.

On Windows, wmux's renderer can throttle while another window is in front, causing workspace and screen RPC timeouts. Run `powershell -File scripts/configure-wmux-background.ps1` to add background execution flags to the existing wmux shortcuts, with backups. The flags apply on the next shortcut launch; avoid restarting wmux while agents are working. During an outage the bridge can use matching main-process agent metadata, and saved status, files and final-answer recovery remain available.

For local voice transcription, create a Python environment, install `faster-whisper==1.2.1` and `av==16.1.0`, and copy `src/transcribe-local.py` into the hooks directory. Configure `localTranscription` with the Python executable and a complete local Whisper model directory:

```powershell
py -3.12 -m venv "$HOME/.claude/telegram-stt/.venv"
& "$HOME/.claude/telegram-stt/.venv/Scripts/python.exe" -m pip install -r install/transcription-requirements.txt
Copy-Item src/transcribe-local.py "$HOME/.claude/hooks/transcribe-local.py"
```

```json
"localTranscription": {
  "python": "C:/path/to/venv/Scripts/python.exe",
  "model": "C:/path/to/faster-whisper-small"
}
```

This uses the local CPU and requires no transcription API key. The helper never downloads a missing model. If local transcription is absent, the existing OpenAI transcription settings are used.

Audio transcription runs independently of incoming updates, so buttons and other messages remain usable. Its destination remains bound to the selection made when the audio arrived, unless its transcript explicitly names another agent.

## Configuration

| Key | Meaning |
| --- | --- |
| `botToken`, `chatId` | Bot credentials and the chat allowed to control the bridge |
| `requireTarget` | Refuse messages without an explicit, recognized or selected destination |
| `minTurnSeconds` | Claude notification threshold, default 15 seconds; Telegram-origin turns answer even when shorter |
| `openaiKey`, `transcribeModel`, `transcribeLang` | Optional voice transcription |
| `localTranscription` | Optional `{python, model}` for an installed local Whisper model; takes precedence over OpenAI |
| `wmuxCli` | Path to `wmux.js`, with environment/default fallbacks |
| `projectRoots` | Folders searched by `/pastas` and spawn commands |
| `spawnFlags` | Per-agent flags; absent flags keep each CLI's normal approval behavior |
| `telegramApiBase` | Optional root URL of a local Bot API server |

Configuration is reloaded on incoming updates. Restart after changing the wmux CLI path or project roots, which are resolved at startup.

Long agent responses are split into Telegram messages. Long command output can be sent as a Markdown document. Reply to the last part of a split response to use its destination footer.

## Local state and diagnostics

State lives under `~/.claude`:

| File or directory | Purpose |
| --- | --- |
| `telegram-panel.json` | Selected destination |
| `telegram-tasks.json` | Receipts and activity watchers |
| `telegram-activity/` | Hook observations consumed by the monitor |
| `telegram-artifacts.json` | Confirmed file-send catalogue |
| `telegram-surfaces.json` | Terminal and conversation metadata |
| `telegram-bridge.offset` | Polling cursor |
| `telegram-bridge.heartbeat` | Daemon presence |
| `telegram-hook.log`, `telegram-bridge.log` | Notification and routing diagnostics |

Logs and terminal metadata can contain snippets of prompts or responses. The activity tracker stores markers, statuses, timestamps and tool names, without storing transcript bodies.

Operational limits:

- Successful wmux writes confirm terminal delivery. Agent processing needs a separate signal.
- Agent startup waits for a ready terminal and reports early exits. Screen reading is also used to recognize active manual terminals; during an outage only agents confirmed by the main process are available for delivery.
- Provider account limits can prevent an answer. Recognized Claude limit screens appear as blocked with the reset message from the terminal.
- The project scan has depth and entry limits. Use the send CLI or `/arquivo` for a specific artifact outside them.
- Uploads with lost acknowledgements are not retried automatically, to avoid duplicate attachments.
- `/matar` needs a managed agent ID; the interruption controls send Esc to an existing terminal.

## Security

Only updates from the configured chat are acted on. If you configure a group, its members share that control. Use a trusted chat and protect the bot token, transcription key and local configuration.

Instructions reach agents running with their configured permissions. Review `spawnFlags` before enabling approval-bypass flags. Credentials, local runtime state and incoming attachments do not belong in Git.

## Tests

```powershell
node --test test/*.test.mjs
```

The suite uses temporary homes, a simulated Telegram API, wmux command fixtures and an injected clock. It covers file transfers, routing, active terminals, exact session resumption, panel selection, safe catalogue resends, hook observation, status correlation, progress and inactivity alerts. It does not send production Telegram messages or prompts to your agents.

## License

MIT. See [LICENSE](LICENSE).
