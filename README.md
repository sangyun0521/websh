# websh

A real terminal in the browser: xterm.js in the front, node-pty shells on the server, one WebSocket per pane.

## Quick start

```bash
npm install
npm run dev                 # server :3100 + Vite UI :5173 (open the URL the server prints)
npm run build && npm start  # production: one process serves UI and shells on :3100
```

The server prints `open: http://127.0.0.1:<port>/?token=…`. The token is saved in
`~/.config/websh/token` (mode 600) and reused across restarts, so open tabs keep working.

## Features

- **Persistent sessions** — shells live on the server. Reload the page, lose Wi-Fi or close the
  laptop: the browser reconnects and the screen comes back exactly (a headless xterm mirror on the
  server is serialized and reflowed to your window size). Detached shells are kept 6h by default.
- **Tabs and split panes** — split right/down, drag dividers (double-click to even out), focus by
  direction, zoom a pane, rename tabs, activity and bell markers on background tabs. The layout
  survives reloads.
- **Shared sessions** — "Attach to Running Session…" opens a shell that is running elsewhere; two
  browsers on one session see the same live output.
- **Broadcast input** — type into every pane of a tab at once (tmux `synchronize-panes`).
- **Files** — drag files onto a terminal to upload them into the shell's current directory;
  `wsdl FILE` in the shell offers a file for download in the browser.
- **Notifications** — `wsnotify [TITLE] MSG` (or any program emitting OSC 9 / OSC 777) shows a
  toast, and a desktop notification when the tab is in the background.
- **Rendering** — WebGL renderer (falls back to DOM), truecolor, Unicode 11 widths for Hangul/CJK/emoji,
  sixel and iTerm2 inline images, clickable URLs, OSC 52 clipboard (write-only for safety).
- **Search** — incremental find with case / whole-word / regex and match highlighting.
- **Command palette**, 9 color themes with live preview, settings (font, cursor, scrollback,
  copy-on-select, right-click paste, …), on-screen key bar for phones.
- **Fullscreen + Keyboard Lock** — in fullscreen (Chromium), Ctrl+W / Ctrl+T / Ctrl+N go to the shell
  instead of closing your browser tab.

## Keyboard shortcuts

| Action | Keys |
|---|---|
| Command palette | `Ctrl+Shift+P` or `F1` |
| Settings | `Ctrl+,` |
| New tab | `Alt+Shift+T` |
| Next / previous tab | `Alt+Shift+]` / `Alt+Shift+[` |
| Go to tab N | `Alt+Shift+1…9` |
| Rename tab | `Alt+Shift+R` (or double-click the tab) |
| Split right / down | `Alt+Shift+D` / `Alt+Shift+E` |
| Focus pane | `Alt+Shift+Arrow` |
| Zoom pane | `Alt+Shift+Z` |
| Close pane | `Alt+Shift+W` |
| Broadcast input | `Alt+Shift+B` |
| Attach to session | `Alt+Shift+A` |
| Upload files | `Alt+Shift+U` (or drag & drop) |
| Change theme | `Alt+Shift+M` |
| Copy / paste | `Ctrl+Shift+C` / `Ctrl+Shift+V` |
| Find | `Ctrl+Shift+F` |
| Clear scrollback | `Ctrl+Shift+K` |
| Font size | `Ctrl+=` / `Ctrl+-` / `Ctrl+0` |
| Fullscreen | `Alt+Shift+Enter` |

Browsers reserve some keys (Ctrl+T, Ctrl+W, Ctrl+N, Ctrl+Tab), which is why tab shortcuts use
`Alt+Shift`. Everything is also in the command palette.

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address. Anything else exposes a shell to the network: use TLS. |
| `PORT` | `3100` | Server port (Vite's dev proxy follows it). |
| `WEBSH_SHELL` | `$SHELL` | Shell to launch. |
| `WEBSH_CWD` | `$HOME` | Starting directory for new sessions. |
| `WEBSH_TOKEN` | saved random | Fixed access token. `WEBSH_ROTATE_TOKEN=1` makes a new one. |
| `WEBSH_ORPHAN_TTL` | `21600` | Seconds a detached session stays alive. |
| `WEBSH_SCROLLBACK` | `5000` | Lines the server keeps for reattaching. |
| `WEBSH_MAX_SESSIONS` | `50` | Concurrent shells. |
| `WEBSH_MAX_UPLOAD_MB` | `1024` | Upload size limit. |

## Security notes

Anyone with the token gets a shell as the user running the server. The server binds to loopback by
default, compares tokens in constant time, serves the UI with a strict CSP, and never lets programs
read your clipboard. If you expose it beyond localhost, put it behind HTTPS (a reverse proxy) and
treat the token like a password.

## Layout

```
server/index.ts     HTTP (UI, API, uploads, one-time download links) + WebSocket upgrade
server/sessions.ts  PTY sessions, headless mirror for reattach, backpressure, orphan cleanup
bin/wsdl, wsnotify  shell helpers (put on PATH inside websh shells)
src/app.ts          tabs, splits, commands, shortcuts, persistence
src/pane.ts         one xterm.js terminal + its WebSocket connection
src/layout.ts       split tree and resizable rendering
src/ui.ts           palette, prompts, settings dialog, toasts
```
