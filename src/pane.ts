import { ClipboardAddon, type IClipboardProvider } from '@xterm/addon-clipboard';
import { FitAddon } from '@xterm/addon-fit';
import { ImageAddon } from '@xterm/addon-image';
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal, type ITerminalOptions } from '@xterm/xterm';
import { checkAuth, getToken } from './api';
import type { Settings } from './settings';
import { getTheme, terminalTheme } from './themes';

export type PaneStatus = 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'exited';

export interface SearchFlags {
  caseSensitive: boolean;
  regex: boolean;
  wholeWord: boolean;
}

/** Everything a pane reports back to the app shell. */
export interface PaneHost {
  onInput(pane: TerminalPane, data: string): void;
  onFocus(pane: TerminalPane): void;
  onTitle(pane: TerminalPane): void;
  onStatus(pane: TerminalPane): void;
  onBell(pane: TerminalPane): void;
  onActivity(pane: TerminalPane): void;
  onExit(pane: TerminalPane, code: number): void;
  onSessionChange(pane: TerminalPane): void;
  onDownloadRequest(pane: TerminalPane, path: string): void;
  onNotify(pane: TerminalPane, title: string, body: string): void;
  onSearchResults(pane: TerminalPane, index: number, count: number): void;
  onFilesDropped(pane: TerminalPane, files: File[]): void;
}

type ServerMessage =
  | { type: 'attached'; id: string; title: string; reattached: boolean; expired: boolean }
  | { type: 'exit'; code: number };

const MAX_RETRIES = 12;

/** OSC 52: programs (vim, tmux over ssh) may set the clipboard but never read it. */
const clipboardProvider: IClipboardProvider = {
  readText: () => '',
  writeText: async (_selection, text) => {
    await navigator.clipboard?.writeText(text).catch(() => undefined);
  },
};

function decodeBase64Utf8(b64: string): string | null {
  try {
    const bin = atob(b64);
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

function termOptions(s: Readonly<Settings>): ITerminalOptions {
  return {
    fontFamily: s.fontFamily,
    fontSize: s.fontSize,
    lineHeight: s.lineHeight,
    cursorStyle: s.cursorStyle,
    cursorBlink: s.cursorBlink,
    scrollback: s.scrollback,
    theme: terminalTheme(getTheme(s.theme)),
  };
}

/** One xterm.js terminal bound to one server-side PTY session over its own WebSocket. */
export class TerminalPane {
  readonly el: HTMLDivElement;
  readonly term: Terminal;
  sessionId: string | null;
  title = 'shell';
  status: PaneStatus = 'connecting';
  exitCode: number | null = null;

  private readonly host: PaneHost;
  private readonly fit = new FitAddon();
  private readonly search = new SearchAddon({ highlightLimit: 2000 });
  private readonly resizeObserver: ResizeObserver;
  private webgl: WebglAddon | undefined;
  private ws: WebSocket | null = null;
  private cwdFrom: string | null;
  private retries = 0;
  private retryTimer: number | undefined;
  private opened = false;
  private disposed = false;
  private fitQueued = false;
  private copyOnSelect = false;
  private rightClick: Settings['rightClick'] = 'menu';
  private bellMode: Settings['bell'] = 'visual';
  private lightTheme = false;

  constructor(host: PaneHost, settings: Readonly<Settings>, opts: { sessionId?: string | null; cwdFrom?: string | null } = {}) {
    this.host = host;
    this.sessionId = opts.sessionId ?? null;
    this.cwdFrom = opts.cwdFrom ?? null;
    this.el = document.createElement('div');
    this.el.className = 'pane';

    this.term = new Terminal({
      ...termOptions(settings),
      allowProposedApi: true,
      macOptionIsMeta: true,
      cursorInactiveStyle: 'outline',
      overviewRuler: { width: 8 },
    });
    this.term.loadAddon(this.fit);
    this.term.loadAddon(this.search);
    this.term.loadAddon(new WebLinksAddon());
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = '11'; // correct widths for Hangul, CJK and emoji
    this.term.loadAddon(new ClipboardAddon(undefined, clipboardProvider));

    this.applySettings(settings);
    this.wireTerminal();
    this.wireDom();
    this.resizeObserver = new ResizeObserver(() => this.scheduleFit());
  }

  get rendererName(): string {
    return this.webgl ? 'WebGL' : 'DOM';
  }

  /** Mount into the DOM (the element must already be attached) and connect. Idempotent. */
  open(settings: Readonly<Settings>): void {
    if (this.opened || this.disposed) return;
    this.opened = true;
    this.term.open(this.el);
    this.setRenderer(settings.renderer);
    try {
      this.term.loadAddon(new ImageAddon()); // sixel + iTerm2 inline images
    } catch {
      // image support is optional
    }
    this.resizeObserver.observe(this.el);
    this.fitNow();
    this.connect();
  }

  applySettings(s: Readonly<Settings>): void {
    Object.assign(this.term.options, termOptions(s));
    this.copyOnSelect = s.copyOnSelect;
    this.rightClick = s.rightClick;
    this.bellMode = s.bell;
    this.lightTheme = Boolean(getTheme(s.theme).light);
    if (this.opened) this.setRenderer(s.renderer);
    this.scheduleFit();
  }

  focus(): void {
    this.term.focus();
  }

  sendInput(data: string): void {
    this.sendJson({ type: 'input', data });
  }

  scheduleFit(): void {
    if (this.fitQueued) return;
    this.fitQueued = true;
    requestAnimationFrame(() => {
      this.fitQueued = false;
      this.fitNow();
    });
  }

  fitNow(): void {
    if (!this.opened || this.disposed || !this.el.isConnected) return;
    if (this.el.clientWidth === 0 || this.el.clientHeight === 0) return; // hidden tab
    try {
      this.fit.fit();
    } catch {
      // renderer not ready yet
    }
  }

  find(query: string, flags: SearchFlags, mode: 'incremental' | 'next' | 'prev'): boolean {
    const opts: ISearchOptions = { ...flags, decorations: this.searchColors() };
    if (mode === 'prev') return this.search.findPrevious(query, opts);
    return this.search.findNext(query, { ...opts, incremental: mode === 'incremental' });
  }

  clearSearch(): void {
    this.search.clearDecorations();
    this.term.clearSelection();
  }

  copySelection(): boolean {
    const text = this.term.getSelection();
    if (!text) return false;
    void navigator.clipboard?.writeText(text).catch(() => undefined);
    return true;
  }

  async paste(): Promise<void> {
    const text = await navigator.clipboard.readText();
    if (text) this.term.paste(text);
  }

  /** Reconnect immediately (network came back, tab became visible, user pressed Enter). */
  retryNow(): void {
    if (this.disposed || this.ws) return;
    if (this.status !== 'reconnecting' && this.status !== 'disconnected') return;
    clearTimeout(this.retryTimer);
    this.retries = 0;
    this.connect();
  }

  /** Close the pane and terminate its shell. */
  kill(): void {
    this.sendJson({ type: 'kill' });
    this.dispose();
  }

  /** Close the pane but leave the shell running on the server (reattach later). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.retryTimer);
    this.ws?.close(1000);
    this.ws = null;
    this.resizeObserver.disconnect();
    this.term.dispose();
    this.el.remove();
  }

  // -------------------------------------------------------------------------

  private wireTerminal(): void {
    const t = this.term;
    t.onData((data) => {
      if (this.status === 'exited') {
        if (data === '\r') this.restart();
        return;
      }
      if (this.status === 'disconnected') {
        if (data === '\r') this.retryNow();
        return;
      }
      this.host.onInput(this, data);
    });
    t.onResize(({ cols, rows }) => {
      this.sendJson({ type: 'resize', cols, rows });
      this.host.onStatus(this);
    });
    t.onTitleChange((title) => {
      this.title = title.trim() || 'shell';
      this.sendJson({ type: 'title', title: this.title });
      this.host.onTitle(this);
    });
    t.onBell(() => {
      if (this.bellMode === 'visual') {
        this.el.classList.remove('bell');
        void this.el.offsetWidth; // restart the animation
        this.el.classList.add('bell');
      }
      this.host.onBell(this);
    });

    let selTimer: number | undefined;
    t.onSelectionChange(() => {
      if (!this.copyOnSelect) return;
      clearTimeout(selTimer);
      selTimer = window.setTimeout(() => {
        if (t.hasSelection()) this.copySelection();
      }, 150);
    });

    this.search.onDidChangeResults(({ resultIndex, resultCount }) =>
      this.host.onSearchResults(this, resultIndex, resultCount),
    );

    // Custom escape sequences emitted by the bin/ helpers (and other tools).
    t.parser.registerOscHandler(7337, (data) => {
      const m = /^download=(.+)$/.exec(data);
      const path = m ? decodeBase64Utf8(m[1]) : null;
      if (path) this.host.onDownloadRequest(this, path);
      return true;
    });
    t.parser.registerOscHandler(777, (data) => {
      const [cmd, title = '', ...body] = data.split(';');
      if (cmd === 'notify') this.host.onNotify(this, title, body.join(';'));
      return true;
    });
    t.parser.registerOscHandler(9, (data) => {
      if (/^\d+;/.test(data)) return false; // ConEmu progress etc., not a notification
      this.host.onNotify(this, '', data);
      return true;
    });
  }

  private wireDom(): void {
    const el = this.el;
    el.addEventListener('focusin', () => this.host.onFocus(this));
    el.addEventListener('mousedown', () => this.host.onFocus(this));

    el.addEventListener('contextmenu', (e) => {
      if (this.rightClick !== 'copyPaste') return;
      e.preventDefault();
      if (this.term.hasSelection()) {
        this.copySelection();
        this.term.clearSelection();
      } else {
        this.paste().catch(() => undefined);
      }
    });

    el.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      el.classList.add('drop-target');
    });
    el.addEventListener('dragleave', (e) => {
      if (!el.contains(e.relatedTarget as Node | null)) el.classList.remove('drop-target');
    });
    el.addEventListener('drop', (e) => {
      el.classList.remove('drop-target');
      const files = [...(e.dataTransfer?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      this.host.onFilesDropped(this, files);
    });
  }

  private connect(): void {
    if (this.disposed) return;
    const token = getToken();
    if (!token) {
      this.giveUp('no access token — open the URL printed by the websh server');
      return;
    }
    this.setStatus(this.retries ? 'reconnecting' : 'connecting');

    const query = new URLSearchParams({ token, cols: String(this.term.cols), rows: String(this.term.rows) });
    if (this.sessionId) query.set('session', this.sessionId);
    else if (this.cwdFrom) query.set('cwdFrom', this.cwdFrom);
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws?${query}`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onmessage = (e) => {
      if (typeof e.data === 'string') {
        try {
          this.handleControl(JSON.parse(e.data) as ServerMessage);
        } catch {
          // ignore malformed control frames
        }
      } else {
        this.term.write(new Uint8Array(e.data as ArrayBuffer));
        this.host.onActivity(this);
      }
    };
    ws.onclose = (e) => this.handleClose(ws, e);
  }

  private handleControl(msg: ServerMessage): void {
    if (msg.type === 'attached') {
      const changed = msg.id !== this.sessionId;
      this.term.reset(); // the server replays the session's recent output next
      this.sessionId = msg.id;
      this.cwdFrom = null;
      this.retries = 0;
      if (msg.reattached && msg.title) {
        this.title = msg.title;
        this.host.onTitle(this);
      }
      if (msg.expired) this.notice('previous session has ended — started a new shell', '2');
      this.setStatus('connected');
      this.sendJson({ type: 'resize', cols: this.term.cols, rows: this.term.rows });
      if (changed) this.host.onSessionChange(this);
    } else if (msg.type === 'exit') {
      this.exitCode = msg.code;
      this.setStatus('exited');
    }
  }

  private handleClose(ws: WebSocket, e: CloseEvent): void {
    if (this.ws !== ws) return;
    this.ws = null;
    if (this.disposed) return;

    if (this.status === 'exited') {
      const code = this.exitCode ?? 0;
      this.host.onExit(this, code);
      if (!this.disposed) {
        this.notice(`process exited with code ${code} — press Enter to start a new shell`, code === 0 ? '2' : '33');
      }
      return;
    }
    if (e.code === 1013) {
      this.giveUp(`server refused: ${e.reason || 'try again later'}`);
      return;
    }
    void this.scheduleReconnect();
  }

  private async scheduleReconnect(): Promise<void> {
    if (this.retries >= MAX_RETRIES) {
      this.giveUp('connection lost');
      return;
    }
    this.retries++;
    this.setStatus('reconnecting');
    if (this.retries === 1 || this.retries % 4 === 0) {
      const auth = await checkAuth();
      if (this.disposed) return;
      if (auth === 'unauthorized') {
        this.giveUp('access token rejected — open the URL printed by the websh server');
        return;
      }
    }
    const delay = this.retries === 1 ? 150 : Math.min(250 * 2 ** this.retries, 10_000);
    this.retryTimer = window.setTimeout(() => this.connect(), delay);
  }

  private giveUp(reason: string): void {
    this.setStatus('disconnected');
    this.notice(`${reason} — press Enter to retry`, '31');
  }

  private restart(): void {
    this.sessionId = null;
    this.exitCode = null;
    this.retries = 0;
    this.term.reset();
    this.connect();
  }

  private setRenderer(renderer: Settings['renderer']): void {
    if (renderer === 'webgl' && !this.webgl) {
      try {
        const addon = new WebglAddon();
        addon.onContextLoss(() => {
          addon.dispose();
          this.webgl = undefined;
          this.host.onStatus(this);
        });
        this.term.loadAddon(addon);
        this.webgl = addon;
      } catch {
        this.webgl = undefined; // no WebGL2: the DOM renderer keeps working
      }
    } else if (renderer === 'dom' && this.webgl) {
      this.webgl.dispose();
      this.webgl = undefined;
    }
    this.host.onStatus(this);
  }

  private searchColors(): NonNullable<ISearchOptions['decorations']> {
    return this.lightTheme
      ? { matchBackground: '#fff59d', activeMatchBackground: '#ffb74d', matchOverviewRuler: '#f9a825', activeMatchColorOverviewRuler: '#ef6c00' }
      : { matchBackground: '#4b3d12', activeMatchBackground: '#a8761a', matchOverviewRuler: '#d4a72c', activeMatchColorOverviewRuler: '#ff9e3b' };
  }

  private notice(text: string, sgr: string): void {
    this.term.write(`\r\n\x1b[${sgr}m[${text}]\x1b[0m\r\n`);
  }

  private setStatus(status: PaneStatus): void {
    this.status = status;
    this.el.dataset.status = status;
    this.host.onStatus(this);
  }

  private sendJson(msg: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }
}
