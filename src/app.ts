import { downloadFile, listSessions, uploadFile, type SessionInfo } from './api';
import {
  isSavedNode,
  leaves,
  removeLeaf,
  renderLayout,
  serialize,
  splitLeaf,
  type LayoutNode,
  type SavedNode,
  type SplitDir,
} from './layout';
import { MobileKeyBar } from './mobile';
import { TerminalPane, type PaneHost, type PaneStatus } from './pane';
import { settings, type Settings } from './settings';
import { applyChrome, getTheme, terminalTheme, THEMES } from './themes';
import { button, h, isModalOpen, openSettings, promptText, quickPick, toast } from './ui';

interface Tab {
  id: number;
  root: LayoutNode;
  active: TerminalPane;
  zoomed: TerminalPane | null;
  broadcast: boolean;
  customTitle: string | null;
  activity: boolean;
  bell: boolean;
  container: HTMLDivElement;
  tabEl: HTMLDivElement;
  titleEl: HTMLSpanElement;
  badgeEl: HTMLSpanElement;
}

interface Command {
  id: string;
  label: string;
  /** Palette section this command is listed under. */
  group: string;
  keys?: string[];
  hidden?: boolean;
  run: () => void | Promise<void>;
}

interface SavedWorkspace {
  active: number;
  tabs: { title: string | null; broadcast: boolean; activeIndex: number; root: SavedNode }[];
}

type FocusDir = 'left' | 'right' | 'up' | 'down';

const WORKSPACE_KEY = 'websh-workspace';
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform);
/** Shortcuts that still work while typing in the search box or another text field. */
const ALLOWED_IN_FIELDS = new Set(['app.palette', 'app.settings', 'term.find']);

const STATUS_TEXT: Record<PaneStatus, string> = {
  connecting: 'Connecting…',
  connected: 'Connected',
  reconnecting: 'Reconnecting…',
  disconnected: 'Disconnected',
  exited: 'Exited',
};

const KEY_NAMES: Record<string, string> = {
  BracketLeft: '[', BracketRight: ']', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓',
  Equal: '=', Minus: '-', Comma: ',', NumpadAdd: 'Num+', NumpadSubtract: 'Num-',
};

function keyId(e: KeyboardEvent): string {
  const parts: string[] = [];
  if (e.ctrlKey || (IS_MAC && e.metaKey)) parts.push('Ctrl');
  if (e.altKey) parts.push('Alt');
  if (e.shiftKey) parts.push('Shift');
  parts.push(e.code);
  return parts.join('+');
}

function prettyKey(id: string): string {
  return id
    .split('+')
    .map((p) => KEY_NAMES[p] ?? p.replace(/^(Key|Digit)/, ''))
    .map((p) => (IS_MAC && p === 'Ctrl' ? '⌘' : p))
    .join('+');
}

function ago(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function basename(p: string): string {
  return p.split('/').filter(Boolean).pop() ?? p;
}

export class App implements PaneHost {
  private readonly tabBar = h('div', { className: 'tabs', role: 'tablist' });
  private readonly panesEl = h('main', { className: 'panes' });
  private readonly emptyEl: HTMLDivElement;
  private readonly searchEl: HTMLDivElement;
  private readonly searchInput: HTMLInputElement;
  private readonly searchCount: HTMLSpanElement;
  private readonly statusEls = {
    state: h('span', { className: 'status-state', title: 'Click to reconnect' }),
    session: h('span', { className: 'status-session' }),
    flags: h('span', { className: 'status-flags' }),
    dims: h('span'),
    renderer: h('span'),
  };
  private readonly keyBar: MobileKeyBar;
  private readonly fileInput = h('input', { type: 'file', multiple: true, hidden: true });

  private tabs: Tab[] = [];
  private current: Tab | null = null;
  private nextTabId = 1;
  private restoring = false;
  private readonly commands: Command[] = [];
  private readonly keymap = new Map<string, Command>();
  private readonly search = { query: '', caseSensitive: false, regex: false, wholeWord: false };

  constructor(root: HTMLElement) {
    // --- top bar ---------------------------------------------------------
    const topbar = h(
      'header',
      { className: 'topbar' },
      this.tabBar,
      button('+', 'New tab (Alt+Shift+T)', () => this.newTab({ cwdFrom: this.activePane()?.sessionId })),
      h('div', { className: 'spacer' }),
      button('⌕', 'Find (Ctrl+Shift+F)', () => this.openSearch()),
      button('☰', 'Command palette (Ctrl+Shift+P / F1)', () => void this.openPalette()),
      button('⚙', 'Settings (Ctrl+,)', () => openSettings()),
    );
    this.tabBar.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) this.tabBar.scrollLeft += e.deltaY;
    }, { passive: true });

    // --- search bar ------------------------------------------------------
    this.searchInput = h('input', { className: 'search-input', placeholder: 'Find', spellcheck: false });
    this.searchCount = h('span', { className: 'search-count' });
    const toggle = (label: string, title: string, key: 'caseSensitive' | 'regex' | 'wholeWord'): HTMLButtonElement => {
      const b = button(label, title, () => {
        this.search[key] = !this.search[key];
        b.setAttribute('aria-pressed', String(this.search[key]));
        this.runSearch('incremental');
      }, 'toggle');
      b.setAttribute('aria-pressed', 'false');
      return b;
    };
    this.searchEl = h(
      'div',
      { className: 'search-bar', hidden: true },
      this.searchInput,
      toggle('Aa', 'Match case', 'caseSensitive'),
      toggle('ab', 'Whole word', 'wholeWord'),
      toggle('.*', 'Regular expression', 'regex'),
      this.searchCount,
      button('↑', 'Previous match (Shift+Enter)', () => this.runSearch('prev')),
      button('↓', 'Next match (Enter)', () => this.runSearch('next')),
      button('×', 'Close (Esc)', () => this.closeSearch()),
    );
    this.searchInput.addEventListener('input', () => {
      this.search.query = this.searchInput.value;
      this.runSearch('incremental');
    });
    this.searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this.runSearch(e.shiftKey ? 'prev' : 'next');
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.closeSearch();
      }
    });

    // --- empty state -----------------------------------------------------
    this.emptyEl = h(
      'div',
      { className: 'empty', hidden: true },
      h('div', { className: 'empty-title', textContent: 'No open terminals' }),
      h(
        'div',
        { className: 'empty-actions' },
        button('New terminal', 'Alt+Shift+T', () => this.newTab(), 'btn primary'),
        button('Attach to running session…', 'Alt+Shift+A', () => void this.attachSession(), 'btn'),
      ),
    );
    this.panesEl.append(this.emptyEl, this.searchEl);

    // --- status bar ------------------------------------------------------
    this.statusEls.state.addEventListener('click', () => this.activePane()?.retryNow());
    const statusbar = h(
      'footer',
      { className: 'statusbar' },
      this.statusEls.state,
      this.statusEls.session,
      this.statusEls.flags,
      h('span', { className: 'spacer' }),
      this.statusEls.dims,
      this.statusEls.renderer,
    );

    this.keyBar = new MobileKeyBar({
      send: (data) => this.deliver(this.activePane(), data),
      applicationCursor: () => this.activePane()?.term.modes.applicationCursorKeysMode ?? false,
    });

    this.fileInput.addEventListener('change', () => {
      const pane = this.activePane();
      const files = [...(this.fileInput.files ?? [])];
      this.fileInput.value = '';
      if (pane && files.length) void this.upload(pane, files);
    });

    root.append(topbar, this.panesEl, this.keyBar.el, statusbar, this.fileInput);
  }

  start(): void {
    applyChrome(getTheme(settings.value.theme));
    settings.subscribe((next, prev) => this.onSettingsChanged(next, prev));
    this.registerCommands();
    this.updateKeyBar();

    window.addEventListener('keydown', (e) => this.onKeyDown(e), { capture: true });
    window.addEventListener('beforeunload', () => this.save());
    window.addEventListener('online', () => this.retryAll());
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.retryAll();
    });
    document.addEventListener('fullscreenchange', () => {
      // In fullscreen, Keyboard Lock lets Ctrl+W/Ctrl+T/Ctrl+N reach the shell instead of the browser.
      const kb = (navigator as Navigator & { keyboard?: { lock?: () => Promise<void>; unlock?: () => void } }).keyboard;
      if (document.fullscreenElement) kb?.lock?.().catch(() => undefined);
      else kb?.unlock?.();
    });

    if (!this.restore()) {
      this.newTab();
      void this.offerDetachedSessions();
    }
  }

  // =========================================================================
  // PaneHost
  // =========================================================================

  onInput(pane: TerminalPane, data: string): void {
    this.deliver(pane, this.keyBar.transform(data));
  }

  onFocus(pane: TerminalPane): void {
    const tab = this.tabOf(pane);
    if (!tab || tab.active === pane) return;
    tab.active = pane;
    this.markActive(tab);
    this.updateTabEl(tab);
    if (tab === this.current) this.updateStatus();
    this.save();
  }

  onTitle(pane: TerminalPane): void {
    const tab = this.tabOf(pane);
    if (tab) this.updateTabEl(tab);
  }

  onStatus(pane: TerminalPane): void {
    if (pane === this.activePane()) this.updateStatus();
    const tab = this.tabOf(pane);
    if (tab) this.updateTabEl(tab);
  }

  onBell(pane: TerminalPane): void {
    const tab = this.tabOf(pane);
    if (tab && tab !== this.current) {
      tab.bell = true;
      this.updateTabEl(tab);
    }
    if (document.hidden) this.desktopNotify(`Bell: ${pane.title}`, '');
  }

  onActivity(pane: TerminalPane): void {
    const tab = this.tabOf(pane);
    if (tab && tab !== this.current && !tab.activity) {
      tab.activity = true;
      this.updateTabEl(tab);
    }
  }

  onExit(pane: TerminalPane, code: number): void {
    if (code === 0 && settings.value.closeOnExit) this.closePane(pane, false);
  }

  onSessionChange(): void {
    this.save();
  }

  onDownloadRequest(pane: TerminalPane, path: string): void {
    toast(`Download ${basename(path)}?`, {
      timeout: 20000,
      actions: [{ label: 'Download', run: () => void this.download(pane, path) }],
    });
  }

  onNotify(pane: TerminalPane, title: string, body: string): void {
    toast(title ? `${title}: ${body}` : body, { timeout: 8000 });
    const tab = this.tabOf(pane);
    if (tab && tab !== this.current) {
      tab.bell = true;
      this.updateTabEl(tab);
    }
    this.desktopNotify(title || pane.title, body);
  }

  onSearchResults(pane: TerminalPane, index: number, count: number): void {
    if (pane !== this.activePane() || this.searchEl.hidden) return;
    if (!count) this.searchCount.textContent = 'No results';
    else if (index < 0) this.searchCount.textContent = `${count}+ found`;
    else this.searchCount.textContent = `${index + 1} / ${count}`;
  }

  onFilesDropped(pane: TerminalPane, files: File[]): void {
    void this.upload(pane, files);
  }

  // =========================================================================
  // Tabs and panes
  // =========================================================================

  private activePane(): TerminalPane | null {
    return this.current?.active ?? null;
  }

  private allPanes(): TerminalPane[] {
    return this.tabs.flatMap((t) => leaves(t.root));
  }

  private tabOf(pane: TerminalPane): Tab | undefined {
    return this.tabs.find((t) => leaves(t.root).includes(pane));
  }

  private createPane(opts: { sessionId?: string | null; cwdFrom?: string | null } = {}): TerminalPane {
    return new TerminalPane(this, settings.value, opts);
  }

  /** Send input to a pane, or to every pane in its tab when broadcast is on. */
  private deliver(pane: TerminalPane | null, data: string): void {
    if (!pane) return;
    const tab = this.tabOf(pane);
    if (tab?.broadcast) for (const p of leaves(tab.root)) p.sendInput(data);
    else pane.sendInput(data);
  }

  newTab(opts: { sessionId?: string | null; cwdFrom?: string | null } = {}): Tab {
    return this.addTab({ kind: 'leaf', pane: this.createPane(opts) });
  }

  private addTab(root: LayoutNode, extra: Partial<Pick<Tab, 'customTitle' | 'broadcast' | 'active'>> = {}): Tab {
    const titleEl = h('span', { className: 'title' });
    const badgeEl = h('span', { className: 'badge' });
    const tabEl = h('div', { className: 'tab', role: 'tab' }, titleEl, badgeEl);
    const tab: Tab = {
      id: this.nextTabId++,
      root,
      active: extra.active ?? leaves(root)[0],
      zoomed: null,
      broadcast: extra.broadcast ?? false,
      customTitle: extra.customTitle ?? null,
      activity: false,
      bell: false,
      container: h('div', { className: 'tab-content' }),
      tabEl,
      titleEl,
      badgeEl,
    };
    tabEl.append(button('×', 'Close tab', () => this.closeTab(tab), 'close'));
    tabEl.addEventListener('mousedown', (e) => {
      if (e.button === 0 && !(e.target as HTMLElement).closest('.close')) {
        e.preventDefault();
        this.activateTab(tab);
      }
    });
    tabEl.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        this.closeTab(tab);
      }
    });
    tabEl.addEventListener('dblclick', () => void this.renameTab(tab));

    this.tabs.push(tab);
    this.tabBar.append(tabEl);
    this.panesEl.append(tab.container);
    this.emptyEl.hidden = true;
    this.renderTab(tab);
    this.activateTab(tab);
    return tab;
  }

  private renderTab(tab: Tab): void {
    renderLayout(tab.root, tab.container, tab.zoomed, () => this.save());
    for (const p of leaves(tab.root)) p.open(settings.value);
    this.markActive(tab);
    this.updateTabEl(tab);
    if (tab === this.current) {
      requestAnimationFrame(() => {
        for (const p of leaves(tab.root)) p.fitNow();
        tab.active.focus();
      });
      this.updateStatus();
    }
  }

  private activateTab(tab: Tab): void {
    this.current = tab;
    for (const t of this.tabs) {
      t.container.hidden = t !== tab;
      t.tabEl.classList.toggle('active', t === tab);
      t.tabEl.setAttribute('aria-selected', String(t === tab));
    }
    tab.activity = false;
    tab.bell = false;
    this.updateTabEl(tab);
    tab.tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    requestAnimationFrame(() => {
      for (const p of leaves(tab.root)) p.fitNow();
      tab.active.focus();
    });
    if (!this.searchEl.hidden) this.runSearch('incremental');
    this.updateStatus();
    this.save();
  }

  private markActive(tab: Tab): void {
    const panes = leaves(tab.root);
    for (const p of panes) p.el.classList.toggle('active', p === tab.active && panes.length > 1 && !tab.zoomed);
  }

  private updateTabEl(tab: Tab): void {
    const panes = leaves(tab.root);
    const title = tab.customTitle ?? tab.active.title;
    tab.titleEl.textContent = title;
    tab.tabEl.title = `${title}${panes.length > 1 ? ` (${panes.length} panes)` : ''}`;
    const badges: string[] = [];
    if (panes.length > 1) badges.push(`⧉${panes.length}`);
    if (tab.broadcast) badges.push('⇶');
    if (tab.zoomed) badges.push('⤢');
    if (tab.bell) badges.push('🔔');
    else if (tab.activity) badges.push('●');
    tab.badgeEl.textContent = badges.join(' ');
    tab.tabEl.classList.toggle('dead', panes.every((p) => p.status === 'disconnected'));
    if (tab === this.current) document.title = `${title} — websh`;
  }

  private split(dir: SplitDir): void {
    const tab = this.current;
    if (!tab) return;
    tab.zoomed = null;
    const pane = this.createPane({ cwdFrom: tab.active.sessionId });
    tab.root = splitLeaf(tab.root, tab.active, dir, pane);
    tab.active = pane;
    this.renderTab(tab);
    this.save();
  }

  private closePane(pane: TerminalPane, kill: boolean): void {
    const tab = this.tabOf(pane);
    if (!tab) return;
    const order = leaves(tab.root);
    const idx = order.indexOf(pane);
    if (kill) pane.kill();
    else pane.dispose();

    const root = removeLeaf(tab.root, pane);
    if (!root) {
      this.removeTab(tab);
      return;
    }
    tab.root = root;
    if (tab.zoomed === pane) tab.zoomed = null;
    if (tab.active === pane) {
      const rest = leaves(root);
      tab.active = rest[Math.min(Math.max(idx - 1, 0), rest.length - 1)];
    }
    this.renderTab(tab);
    this.save();
  }

  private closeTab(tab: Tab): void {
    for (const p of leaves(tab.root)) p.kill();
    this.removeTab(tab);
  }

  private removeTab(tab: Tab): void {
    const idx = this.tabs.indexOf(tab);
    if (idx < 0) return;
    this.tabs.splice(idx, 1);
    tab.tabEl.remove();
    tab.container.remove();
    if (this.current === tab) {
      this.current = null;
      const next = this.tabs[Math.min(idx, this.tabs.length - 1)];
      if (next) this.activateTab(next);
    }
    if (!this.tabs.length) {
      this.emptyEl.hidden = false;
      document.title = 'websh';
      this.updateStatus();
    }
    this.save();
  }

  private cycleTab(delta: number): void {
    if (!this.current || this.tabs.length < 2) return;
    const idx = this.tabs.indexOf(this.current);
    this.activateTab(this.tabs[(idx + delta + this.tabs.length) % this.tabs.length]);
  }

  private moveTab(delta: number): void {
    const tab = this.current;
    if (!tab) return;
    const idx = this.tabs.indexOf(tab);
    const to = idx + delta;
    if (to < 0 || to >= this.tabs.length) return;
    this.tabs.splice(idx, 1);
    this.tabs.splice(to, 0, tab);
    this.tabBar.replaceChildren(...this.tabs.map((t) => t.tabEl));
    tab.tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    this.save();
  }

  private async renameTab(tab: Tab | null = this.current): Promise<void> {
    if (!tab) return;
    const name = await promptText('Rename tab (leave empty to follow the shell title)', {
      value: tab.customTitle ?? tab.active.title,
    });
    if (name === undefined) return;
    tab.customTitle = name.trim() || null;
    this.updateTabEl(tab);
    this.save();
  }

  private toggleZoom(): void {
    const tab = this.current;
    if (!tab || leaves(tab.root).length < 2) return;
    tab.zoomed = tab.zoomed ? null : tab.active;
    this.renderTab(tab);
  }

  private toggleBroadcast(): void {
    const tab = this.current;
    if (!tab) return;
    tab.broadcast = !tab.broadcast;
    tab.container.classList.toggle('broadcast', tab.broadcast);
    this.updateTabEl(tab);
    this.updateStatus();
    toast(tab.broadcast ? 'Broadcast on: typing goes to every pane in this tab' : 'Broadcast off', { timeout: 2500 });
    this.save();
  }

  /** Move focus to the nearest pane in a direction, using on-screen geometry. */
  private focusDir(dir: FocusDir): void {
    const tab = this.current;
    if (!tab || tab.zoomed) return;
    const from = tab.active.el.getBoundingClientRect();
    const cx = from.left + from.width / 2;
    const cy = from.top + from.height / 2;
    let best: TerminalPane | null = null;
    let bestDist = Infinity;
    for (const p of leaves(tab.root)) {
      if (p === tab.active) continue;
      const r = p.el.getBoundingClientRect();
      const inDir =
        dir === 'left' ? r.right <= from.left + 2
        : dir === 'right' ? r.left >= from.right - 2
        : dir === 'up' ? r.bottom <= from.top + 2
        : r.top >= from.bottom - 2;
      if (!inDir) continue;
      const overlaps = dir === 'left' || dir === 'right'
        ? r.top < from.bottom && r.bottom > from.top
        : r.left < from.right && r.right > from.left;
      const dist = Math.hypot(r.left + r.width / 2 - cx, r.top + r.height / 2 - cy) + (overlaps ? 0 : 1e5);
      if (dist < bestDist) {
        best = p;
        bestDist = dist;
      }
    }
    best?.focus();
  }

  private retryAll(): void {
    for (const p of this.allPanes()) p.retryNow();
  }

  // =========================================================================
  // Search
  // =========================================================================

  private openSearch(): void {
    const pane = this.activePane();
    if (!pane) return;
    const selection = pane.term.getSelection();
    if (selection && !selection.includes('\n')) {
      this.search.query = selection;
      this.searchInput.value = selection;
    }
    this.searchEl.hidden = false;
    this.searchInput.focus();
    this.searchInput.select();
    if (this.search.query) this.runSearch('incremental');
  }

  private closeSearch(): void {
    this.searchEl.hidden = true;
    for (const p of this.allPanes()) p.clearSearch();
    this.activePane()?.focus();
  }

  private runSearch(mode: 'incremental' | 'next' | 'prev'): void {
    const pane = this.activePane();
    if (!pane) return;
    if (!this.search.query) {
      pane.clearSearch();
      this.searchCount.textContent = '';
      return;
    }
    let found = false;
    try {
      found = pane.find(this.search.query, this.search, mode);
    } catch {
      this.searchCount.textContent = 'Invalid regex';
      return;
    }
    if (!found) this.searchCount.textContent = 'No results';
  }

  // =========================================================================
  // Files, sessions, notifications
  // =========================================================================

  private async upload(pane: TerminalPane, files: File[]): Promise<void> {
    const sessionId = pane.sessionId;
    if (!sessionId || pane.status !== 'connected') {
      toast('This terminal is not connected', { kind: 'error' });
      return;
    }
    for (const file of files) {
      const t = toast(`Uploading ${file.name}… 0%`, { timeout: 0 });
      try {
        const dest = await uploadFile(sessionId, file, (f) => t.update(`Uploading ${file.name}… ${Math.round(f * 100)}%`));
        t.update(`Uploaded → ${dest}`);
        t.close(5000);
      } catch (err) {
        t.update(`Upload of ${file.name} failed: ${(err as Error).message}`, 'error');
        t.close(8000);
      }
    }
  }

  private async download(pane: TerminalPane | null, path: string): Promise<void> {
    try {
      const name = await downloadFile(pane?.sessionId ?? null, path);
      toast(`Downloading ${name}`, { timeout: 3000 });
    } catch (err) {
      toast(`Download failed: ${(err as Error).message}`, { kind: 'error', timeout: 8000 });
    }
  }

  private async attachSession(): Promise<void> {
    let sessions: SessionInfo[];
    try {
      sessions = await listSessions();
    } catch (err) {
      toast(`Could not list sessions: ${(err as Error).message}`, { kind: 'error' });
      return;
    }
    const open = new Set(this.allPanes().map((p) => p.sessionId));
    const candidates = sessions.filter((s) => !open.has(s.id)).sort((a, b) => b.lastActivity - a.lastActivity);
    if (!candidates.length) {
      toast('No other sessions are running on the server');
      return;
    }
    const id = await quickPick(
      candidates.map((s) => ({
        label: s.title,
        detail: `${s.cwd} · pid ${s.pid} · ${s.clients ? `${s.clients} viewer(s)` : 'detached'} · active ${ago(s.lastActivity)}`,
        value: s.id,
      })),
      { placeholder: 'Attach to a running session (sessions viewed elsewhere are shared live)' },
    );
    if (id) this.newTab({ sessionId: id });
  }

  private async offerDetachedSessions(): Promise<void> {
    try {
      const detached = (await listSessions()).filter((s) => s.clients === 0);
      if (!detached.length) return;
      toast(`${detached.length} detached session(s) still running on the server`, {
        timeout: 12000,
        actions: [{ label: 'Attach…', run: () => void this.attachSession() }],
      });
    } catch {
      // not fatal: the panes will report connection problems themselves
    }
  }

  private desktopNotify(title: string, body: string): void {
    if (!settings.value.notifications || !('Notification' in window)) return;
    if (Notification.permission !== 'granted' || !document.hidden) return;
    const n = new Notification(title || 'websh', { body, tag: 'websh' });
    n.onclick = () => {
      window.focus();
      n.close();
    };
  }

  // =========================================================================
  // Settings, theme, chrome
  // =========================================================================

  private onSettingsChanged(next: Readonly<Settings>, prev: Readonly<Settings>): void {
    if (next.theme !== prev.theme) applyChrome(getTheme(next.theme));
    for (const p of this.allPanes()) p.applySettings(next);
    if (next.mobileKeys !== prev.mobileKeys) this.updateKeyBar();
    if (next.notifications && !prev.notifications && 'Notification' in window && Notification.permission === 'default') {
      void Notification.requestPermission();
    }
    this.updateStatus();
  }

  private previewTheme(id: string): void {
    const theme = getTheme(id);
    applyChrome(theme);
    for (const p of this.allPanes()) p.term.options.theme = terminalTheme(theme);
  }

  private async pickTheme(): Promise<void> {
    const original = settings.value.theme;
    const picked = await quickPick(
      THEMES.map((t) => ({ label: t.name, detail: t.light ? 'light' : 'dark', value: t.id })),
      {
        placeholder: 'Color theme (↑↓ to preview)',
        initial: Math.max(0, THEMES.findIndex((t) => t.id === original)),
        onHighlight: (id) => this.previewTheme(id),
      },
    );
    if (picked) settings.update({ theme: picked });
    else this.previewTheme(original);
  }

  private updateKeyBar(): void {
    const mode = settings.value.mobileKeys;
    const show = mode === 'on' || (mode === 'auto' && matchMedia('(pointer: coarse)').matches);
    this.keyBar.setVisible(show);
  }

  private updateStatus(): void {
    const pane = this.activePane();
    const tab = this.current;
    const s = this.statusEls;
    if (!pane || !tab) {
      s.state.textContent = '';
      s.session.textContent = '';
      s.flags.textContent = '';
      s.dims.textContent = '';
      s.renderer.textContent = '';
      return;
    }
    s.state.dataset.state = pane.status;
    s.state.textContent = pane.status === 'exited' ? `Exited (${pane.exitCode ?? '?'})` : STATUS_TEXT[pane.status];
    s.session.textContent = pane.sessionId ? `session ${pane.sessionId.slice(0, 6)}` : '';
    s.flags.textContent = [tab.broadcast ? 'BROADCAST' : '', tab.zoomed ? 'ZOOMED' : ''].filter(Boolean).join(' · ');
    s.dims.textContent = `${pane.term.cols}×${pane.term.rows}`;
    s.renderer.textContent = pane.rendererName;
  }

  // =========================================================================
  // Commands and keyboard
  // =========================================================================

  private registerCommands(): void {
    // Commands are listed in the palette under the section they are registered in,
    // in registration order.
    let group = '';
    const section = (name: string): void => { group = name; };
    const add = (id: string, label: string, keys: string[], run: () => void | Promise<void>, hidden = false): void => {
      const cmd: Command = { id, label, group, keys, run, hidden };
      this.commands.push(cmd);
      for (const k of keys) this.keymap.set(k, cmd);
    };
    const pane = (): TerminalPane | null => this.activePane();

    section('General');
    add('app.palette', 'Show All Commands', ['Ctrl+Shift+KeyP', 'F1'], () => this.openPalette());
    add('app.settings', 'Open Settings', ['Ctrl+Comma'], () => openSettings());
    add('app.notifications', 'Toggle Desktop Notifications', [], () => {
      settings.update({ notifications: !settings.value.notifications });
      toast(`Desktop notifications ${settings.value.notifications ? 'on' : 'off'}`, { timeout: 2500 });
    });

    section('Tabs');
    add('tab.new', 'New Tab', ['Alt+Shift+KeyT'], () => { this.newTab({ cwdFrom: pane()?.sessionId }); });
    add('tab.close', 'Close Tab', [], () => { if (this.current) this.closeTab(this.current); });
    add('tab.next', 'Next Tab', ['Alt+Shift+BracketRight'], () => this.cycleTab(1));
    add('tab.prev', 'Previous Tab', ['Alt+Shift+BracketLeft'], () => this.cycleTab(-1));
    add('tab.moveRight', 'Move Tab Right', ['Ctrl+Alt+Shift+BracketRight'], () => this.moveTab(1));
    add('tab.moveLeft', 'Move Tab Left', ['Ctrl+Alt+Shift+BracketLeft'], () => this.moveTab(-1));
    add('tab.rename', 'Rename Tab…', ['Alt+Shift+KeyR'], () => this.renameTab());
    add('tab.broadcast', 'Toggle Broadcast Input (type into all panes of this tab)', ['Alt+Shift+KeyB'], () => this.toggleBroadcast());
    for (let i = 1; i <= 9; i++) {
      add(`tab.goto${i}`, `Go to Tab ${i}`, [`Alt+Shift+Digit${i}`], () => {
        const t = i === 9 ? this.tabs[this.tabs.length - 1] : this.tabs[i - 1];
        if (t) this.activateTab(t);
      }, true);
    }

    section('Panes');
    add('pane.splitRight', 'Split Pane Right', ['Alt+Shift+KeyD'], () => this.split('row'));
    add('pane.splitDown', 'Split Pane Down', ['Alt+Shift+KeyE'], () => this.split('col'));
    add('pane.close', 'Close Pane (ends its shell)', ['Alt+Shift+KeyW'], () => { const p = pane(); if (p) this.closePane(p, true); });
    add('pane.detach', 'Detach Pane (shell keeps running on the server)', [], () => { const p = pane(); if (p) this.closePane(p, false); });
    add('pane.zoom', 'Toggle Pane Zoom', ['Alt+Shift+KeyZ'], () => this.toggleZoom());
    add('pane.left', 'Focus Pane Left', ['Alt+Shift+ArrowLeft'], () => this.focusDir('left'));
    add('pane.right', 'Focus Pane Right', ['Alt+Shift+ArrowRight'], () => this.focusDir('right'));
    add('pane.up', 'Focus Pane Above', ['Alt+Shift+ArrowUp'], () => this.focusDir('up'));
    add('pane.down', 'Focus Pane Below', ['Alt+Shift+ArrowDown'], () => this.focusDir('down'));

    section('Terminal');
    add('term.copy', 'Copy Selection', ['Ctrl+Shift+KeyC'], () => { pane()?.copySelection(); });
    add('term.paste', 'Paste', ['Ctrl+Shift+KeyV'], async () => {
      try {
        await pane()?.paste();
      } catch {
        toast('Clipboard read was blocked by the browser — use Ctrl+V or right click', { kind: 'error' });
      }
    });
    add('term.selectAll', 'Select All', ['Ctrl+Shift+KeyA'], () => pane()?.term.selectAll());
    add('term.find', 'Find…', ['Ctrl+Shift+KeyF'], () => this.openSearch());
    add('term.clear', 'Clear Scrollback', ['Ctrl+Shift+KeyK'], () => pane()?.term.clear());
    add('term.reset', 'Reset Terminal (fix garbled screen)', [], () => {
      const p = pane();
      if (!p) return;
      p.term.reset();
      p.sendInput('\x0c'); // ask the shell to redraw its prompt
    });
    add('term.scrollTop', 'Scroll to Top', ['Ctrl+Shift+Home'], () => pane()?.term.scrollToTop());
    add('term.scrollBottom', 'Scroll to Bottom', ['Ctrl+Shift+End'], () => pane()?.term.scrollToBottom());

    section('Appearance');
    add('view.theme', 'Change Color Theme…', ['Alt+Shift+KeyM'], () => this.pickTheme());
    add('view.fontUp', 'Increase Font Size', ['Ctrl+Equal', 'Ctrl+Shift+Equal', 'Ctrl+NumpadAdd'], () =>
      settings.update({ fontSize: settings.value.fontSize + 1 }));
    add('view.fontDown', 'Decrease Font Size', ['Ctrl+Minus', 'Ctrl+NumpadSubtract'], () =>
      settings.update({ fontSize: settings.value.fontSize - 1 }));
    add('view.fontReset', 'Reset Font Size', ['Ctrl+Digit0'], () => settings.update({ fontSize: 14 }));
    add('view.fullscreen', 'Toggle Fullscreen (lets Ctrl+W/T/N reach the shell)', ['Alt+Shift+Enter'], async () => {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen().catch(() => undefined);
    });
    add('view.keybar', 'Toggle On-screen Key Bar', [], () => {
      settings.update({ mobileKeys: this.keyBar.el.hidden ? 'on' : 'off' });
    });
    add('view.renderer', 'Toggle Renderer (WebGL / DOM)', [], () => {
      settings.update({ renderer: settings.value.renderer === 'webgl' ? 'dom' : 'webgl' });
    });

    section('Sessions & Files');
    add('session.attach', 'Attach to Running Session…', ['Alt+Shift+KeyA'], () => this.attachSession());
    add('file.upload', 'Upload Files to Current Directory…', ['Alt+Shift+KeyU'], () => this.fileInput.click());
    add('file.download', 'Download File…', [], async () => {
      const path = await promptText("Download file (relative to the shell's current directory)", {
        placeholder: 'e.g. build/output.zip or ~/notes.txt',
      });
      if (path?.trim()) await this.download(pane(), path.trim());
    });
  }

  private async openPalette(): Promise<void> {
    const cmd = await quickPick(
      this.commands
        .filter((c) => !c.hidden)
        .map((c) => ({ label: c.label, group: c.group, keys: c.keys?.[0] ? prettyKey(c.keys[0]) : undefined, value: c })),
      { placeholder: 'Type a command' },
    );
    if (cmd) await cmd.run();
  }

  private onKeyDown(e: KeyboardEvent): void {
    if (e.isComposing || isModalOpen()) return;
    const cmd = this.keymap.get(keyId(e));
    if (!cmd) return;
    const target = e.target as HTMLElement | null;
    const inField =
      !!target &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') &&
      !target.classList.contains('xterm-helper-textarea');
    if (inField && !ALLOWED_IN_FIELDS.has(cmd.id)) return;
    e.preventDefault();
    e.stopPropagation();
    void Promise.resolve(cmd.run()).catch((err: unknown) => {
      toast(`${cmd.label} failed: ${(err as Error).message}`, { kind: 'error' });
    });
  }

  // =========================================================================
  // Workspace persistence (per browser tab)
  // =========================================================================

  private save(): void {
    if (this.restoring) return;
    const data: SavedWorkspace = {
      active: this.current ? this.tabs.indexOf(this.current) : 0,
      tabs: this.tabs.map((t) => ({
        title: t.customTitle,
        broadcast: t.broadcast,
        activeIndex: leaves(t.root).indexOf(t.active),
        root: serialize(t.root),
      })),
    };
    sessionStorage.setItem(WORKSPACE_KEY, JSON.stringify(data));
  }

  private hydrate(node: SavedNode): LayoutNode {
    if (node.kind === 'leaf') return { kind: 'leaf', pane: this.createPane({ sessionId: node.sessionId }) };
    return {
      kind: 'split',
      dir: node.dir,
      ratio: Math.min(0.92, Math.max(0.08, node.ratio)),
      a: this.hydrate(node.a),
      b: this.hydrate(node.b),
    };
  }

  /** Rebuild tabs and splits after a reload and reattach to the same server sessions. */
  private restore(): boolean {
    let data: SavedWorkspace | null = null;
    try {
      data = JSON.parse(sessionStorage.getItem(WORKSPACE_KEY) ?? 'null') as SavedWorkspace | null;
    } catch {
      return false;
    }
    const saved = data?.tabs?.filter((t) => isSavedNode(t.root)) ?? [];
    if (!saved.length) return false;

    this.restoring = true;
    try {
      for (const t of saved) {
        const root = this.hydrate(t.root);
        const panes = leaves(root);
        this.addTab(root, {
          customTitle: typeof t.title === 'string' ? t.title : null,
          broadcast: Boolean(t.broadcast),
          active: panes[t.activeIndex] ?? panes[0],
        });
        const tab = this.tabs[this.tabs.length - 1];
        tab.container.classList.toggle('broadcast', tab.broadcast);
      }
      const active = this.tabs[data?.active ?? 0] ?? this.tabs[0];
      if (active) this.activateTab(active);
    } finally {
      this.restoring = false;
    }
    this.save();
    return true;
  }
}
