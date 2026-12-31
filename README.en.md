[简体中文](README.md) | **English** | [日本語](README.ja.md)

# Codex Session Counter and Overlay

**v0.1.2 preview** tracks submitted turns and model request attempts through local Codex hooks. The inline panel shows progress from handoff preparation to the first successful main-agent request in the successor chat. The Windows overlay shows counts and alerts. See the [changelog](CHANGELOG.md).

A receipt confirms that a successor ID was recorded. The panel separately reports a first request, a successful response, an archive record, or a resumed source chat. The plugin checks local heartbeat bindings without editing schedules or creating chats. A successful request alone cannot confirm task completion. After three consecutive main-agent failures, the panel and overlay show an alert. HTTP 413 and 429 are displayed only when supplied as structured status codes. If requests fail before the model runs, the next reminder may be delayed.

> **Note:** the overlay and messages are currently in **Chinese**, and window detection depends on the Chinese Codex UI.

This is a locally observed count that includes retries and sub-agent requests; **it is not a provider balance or billing result**, can't reconstruct history from before installation, and doesn't change provider limits. The reference limit of 100 is not the same as 100 user messages.

Hook counting, reminders and handoffs are only enabled when the actually configured endpoint is `https://api.xingchiapi.com`. Switching back to the official service or another provider stops these behaviours, and the overlay hides at the next check. Identification is by endpoint domain and is compatible with configuration names such as `custom` and `sub2api`; chats confirmed as belonging to the official service are not counted just because the global setting switched to Xingchi. When identity can't be confirmed the overlay hides, and historical counts are kept.

## Installation

Preferably download `codex-session-counter-windows.zip` from this repository's **Releases**, extract it completely into a short writable path and double-click `一键安装.cmd` (one-click install). No administrator rights needed. The installer checks dependencies, installs the plugin and overlay, and creates desktop and log-on start-up shortcuts.

Requirements:

- Windows 10/11.
- The official Codex app with plugin and hooks support, opened at least once.
- Node.js 20 or newer.
- Windows .NET Framework 4.x; building from source also needs its C# compiler and Windows PowerShell 5.1.

The installer never downloads dependencies silently. If Codex and Node aren't in common locations, specify them with the `-CodexPath` and `-NodePath` parameters of `安装.ps1`. After installation you must review and trust the plugin yourself in Codex **Settings → Hooks**, then reopen Codex or start a new chat. Neither the installer nor auto-continue can replace this step.

The installer deploys the current version to a dedicated local marketplace. If exactly one older plugin with the same name exists, it migrates the plugin registration and keeps counts and settings, leaving the original marketplace source files in place; several plugins with the same name stop the installation with a prompt to resolve it. Review the hooks again after updating. See the [installation and usage guide](package/使用说明.md) (Chinese).

## Default settings and auto-continue

These initial values are only created on first install when no settings file exists; existing settings are kept:

| Setting | Initial value |
| --- | --- |
| Reminder | 70 model request attempts |
| Prepare handoff | 80 model request attempts |
| Reference limit | 100 model request attempts |
| `autoContinue` | `true` |

`autoContinue=true` means the agent may continue the same unfinished task under the user's existing authorisation. It doesn't create chats by itself and grants no extra permissions. It stops when the task is done, never creates empty chats or endless relays, doesn't replace hooks trust, and never sends messages to other chats or third parties because of it. Users should decide before installing whether this default suits the way they work.

After installation, turn auto-continue off in PowerShell while keeping the existing reminder thresholds:

```powershell
node "$env:LOCALAPPDATA\CodexSessionCounter\marketplace\plugins\codex-session-counter\scripts\counter.mjs" configure --auto-continue false --data-dir "$env:USERPROFILE\.codex\session-counter-data"
```

With a custom install location, use the `counter.mjs` in the actual install folder and the actual count data folder. See the [usage guide](package/使用说明.md#默认设置和自动接续) (Chinese).

## Current verification scope

The real overlay display for existing chats and per-chat count switching have been verified. **Showing 0 for unsent drafts has not yet passed reliable acceptance**: in real UI tests both regular and project drafts stayed "unconfirmed", short of the expected result. Don't read "no record" as zero.

The overlay's DPI layout, first display and font-drawing lifecycle have passed regression in a separate test window; this doesn't replace real multi-monitor migration acceptance in Codex. Returning after hiding WPS, following window moves and resizes, and not stealing focus still lack full UI acceptance. Detection currently depends on accessibility metadata of the Chinese UI; when chats share a name or identity can't be confirmed, it never borrows the count of the latest background chat. See [verification scope and known limitations](docs/VALIDATION.md) (Chinese) for full results.

## Building from source

In the Windows repository root, run:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-release.ps1
```

Output is `dist/codex-session-counter-windows.zip`. The package includes the plugin template, overlay source, build scripts and compiled program, and carries no local counts, chat indexes, logs, transcripts or credentials. Node and plugin paths for the current computer are bound dynamically at install time.

## Data and uninstall

Counts are saved by default in the current user's `.codex/session-counter-data`; when `CODEX_HOME` or the install parameter `-CounterDataDir` is set, the installer binds the hooks, MCP and overlay data paths consistently. The detector reads a small amount of accessibility metadata from the foreground Codex window, the local chat index and count files; provider detection only uses routing fields in the configuration and the first-line metadata of matching chats, never enumerating chat transcripts. Keys are never extracted, saved or output. The counter plugin and overlay need no online service.

Double-click `卸载.cmd` (uninstall) in the install folder to stop the overlay, remove its shortcuts and remove the plugin registered by this package; original marketplace source files and count history are kept. Installed files can be deleted manually after uninstalling, as prompted.

## License

The code of this project is under the [GNU AGPL-3.0 License](LICENSE), copyright 2026 codex-session-counter contributors. Codex, Node.js, Windows and .NET needed at run time are licensed by their respective providers; this repository doesn't distribute these runtimes and makes no additional claims about third-party rights.
