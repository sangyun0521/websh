import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import serializeModule from '@xterm/addon-serialize';
import unicode11Module from '@xterm/addon-unicode11';
import headlessModule from '@xterm/headless';
import * as pty from 'node-pty';
import type { WebSocket } from 'ws';

// Both packages are CommonJS bundles; take the classes off the default export.
const { Terminal: HeadlessTerminal } = headlessModule;
const { SerializeAddon } = serializeModule;
const { Unicode11Addon } = unicode11Module;

/** Pause the PTY when any client has this much unsent output queued... */
const HIGH_WATER = 4 * 1024 * 1024;
/** ...and resume once every client has drained below this. */
const LOW_WATER = 512 * 1024;

export type ServerMessage =
  | { type: 'attached'; id: string; title: string; reattached: boolean; expired: boolean }
  | { type: 'exit'; code: number };

export interface ManagerConfig {
  shell: string;
  env: () => Record<string, string>;
  orphanTtlMs: number;
  maxSessions: number;
  /** Lines of history the server-side mirror keeps for reattaching clients. */
  scrollback: number;
}

export interface SpawnOptions {
  cols: number;
  rows: number;
  cwd: string;
}

export interface SessionInfo {
  id: string;
  title: string;
  pid: number;
  cwd: string;
  clients: number;
  createdAt: number;
  lastActivity: number;
}

/**
 * A shell running in a PTY, plus a headless xterm mirror of its screen. When a
 * browser (re)attaches it gets a serialized snapshot of the mirror reflowed to
 * its own size, so splits, resizes, vim and htop all come back intact.
 */
export class Session {
  readonly id = crypto.randomBytes(9).toString('base64url');
  readonly createdAt = Date.now();
  lastActivity = Date.now();
  title: string;

  private readonly proc: pty.IPty;
  private readonly mirror: InstanceType<typeof HeadlessTerminal>;
  private readonly serializer: InstanceType<typeof SerializeAddon>;
  private readonly scrollback: number;
  private readonly clients = new Set<WebSocket>();
  /** Live output held back from clients whose snapshot hasn't been sent yet. */
  private readonly pending = new Map<WebSocket, string[]>();
  private readonly initialCwd: string;
  private readonly orphanTtlMs: number;
  private readonly onGone: (s: Session) => void;
  private paused = false;
  private exited = false;
  private drainTimer: NodeJS.Timeout | undefined;
  private orphanTimer: NodeJS.Timeout | undefined;

  constructor(cfg: ManagerConfig, opts: SpawnOptions, onGone: (s: Session) => void) {
    this.initialCwd = opts.cwd;
    this.orphanTtlMs = cfg.orphanTtlMs;
    this.scrollback = cfg.scrollback;
    this.onGone = onGone;
    this.title = path.basename(cfg.shell);

    this.mirror = new HeadlessTerminal({
      cols: opts.cols,
      rows: opts.rows,
      scrollback: cfg.scrollback,
      allowProposedApi: true,
    });
    // Must match the browser's width tables, or Hangul/emoji shift cells in the snapshot.
    this.mirror.loadAddon(new Unicode11Addon());
    this.mirror.unicode.activeVersion = '11';
    this.serializer = new SerializeAddon();
    this.mirror.loadAddon(this.serializer);
    this.mirror.onTitleChange((t) => {
      if (t.trim()) this.title = t.trim().slice(0, 200);
    });

    this.proc = pty.spawn(cfg.shell, [], {
      name: 'xterm-256color',
      cols: opts.cols,
      rows: opts.rows,
      cwd: opts.cwd,
      env: cfg.env(),
    });
    this.proc.onData((d) => this.handleOutput(d));
    this.proc.onExit(({ exitCode }) => this.handleExit(exitCode));
  }

  get pid(): number {
    return this.proc.pid;
  }

  attach(ws: WebSocket, flags: { reattached: boolean; expired: boolean }, cols: number, rows: number): void {
    clearTimeout(this.orphanTimer);
    this.orphanTimer = undefined;
    this.send(ws, { type: 'attached', id: this.id, title: this.title, ...flags });
    this.clients.add(ws);
    this.pending.set(ws, []);
    this.resize(cols, rows);

    // The empty write is a marker: its callback runs once everything received so far
    // has been parsed into the mirror. Output after it is queued for this client.
    this.mirror.write('', () => {
      const queued = this.pending.get(ws);
      if (!queued) return; // detached meanwhile
      this.pending.delete(ws);
      if (ws.readyState !== ws.OPEN) return;
      const snapshot = this.serializer.serialize({ scrollback: this.scrollback });
      if (snapshot) ws.send(Buffer.from(snapshot, 'utf8'));
      for (const chunk of queued) ws.send(Buffer.from(chunk, 'utf8'));
      if (flags.reattached) this.redraw();
    });
  }

  detach(ws: WebSocket): void {
    this.clients.delete(ws);
    this.pending.delete(ws);
    if (this.clients.size === 0 && !this.exited) {
      this.orphanTimer = setTimeout(() => this.kill(), this.orphanTtlMs);
    }
  }

  write(data: string): void {
    if (!this.exited) this.proc.write(data);
  }

  resize(cols: number, rows: number): void {
    if (this.exited || (cols === this.proc.cols && rows === this.proc.rows)) return;
    try {
      this.proc.resize(cols, rows);
      this.mirror.resize(cols, rows);
    } catch {
      // PTY may close between the check and the call.
    }
  }

  setTitle(title: string): void {
    if (title.trim()) this.title = title.trim().slice(0, 200);
  }

  kill(): void {
    if (this.exited) return;
    try {
      this.proc.kill();
    } catch {
      // already gone
    }
    // Shells that trap SIGHUP get a firmer nudge.
    setTimeout(() => {
      if (!this.exited) {
        try {
          this.proc.kill('SIGKILL');
        } catch {
          // already gone
        }
      }
    }, 3000).unref();
  }

  cwd(): string {
    if (process.platform === 'linux') {
      try {
        return fs.readlinkSync(`/proc/${this.proc.pid}/cwd`);
      } catch {
        // process gone or not readable
      }
    }
    return this.initialCwd;
  }

  info(): SessionInfo {
    return {
      id: this.id,
      title: this.title,
      pid: this.proc.pid,
      cwd: this.cwd(),
      clients: this.clients.size,
      createdAt: this.createdAt,
      lastActivity: this.lastActivity,
    };
  }

  /** Nudge full-screen programs (vim, htop) to repaint after a reattach via a brief SIGWINCH. */
  private redraw(): void {
    const { cols, rows } = this.proc;
    if (rows < 2) return;
    this.resize(cols, rows - 1);
    setTimeout(() => this.resize(cols, rows), 30);
  }

  private handleOutput(data: string): void {
    this.lastActivity = Date.now();
    this.mirror.write(data);
    if (this.clients.size === 0) return;

    let buf: Buffer | undefined;
    for (const ws of this.clients) {
      const queued = this.pending.get(ws);
      if (queued) {
        queued.push(data);
      } else if (ws.readyState === ws.OPEN) {
        buf ??= Buffer.from(data, 'utf8');
        ws.send(buf);
      }
    }
    this.applyBackpressure();
  }

  private applyBackpressure(): void {
    if (this.paused) return;
    let slow = false;
    for (const ws of this.clients) if (ws.bufferedAmount > HIGH_WATER) slow = true;
    if (!slow) return;

    this.paused = true;
    this.proc.pause();
    this.drainTimer = setInterval(() => {
      for (const ws of this.clients) if (ws.bufferedAmount > LOW_WATER) return;
      clearInterval(this.drainTimer);
      this.drainTimer = undefined;
      this.paused = false;
      this.proc.resume();
    }, 50);
  }

  private handleExit(code: number): void {
    if (this.exited) return;
    this.exited = true;
    for (const ws of this.clients) {
      this.send(ws, { type: 'exit', code });
      ws.close(1000, 'exit');
    }
    this.clients.clear();
    this.pending.clear();
    clearInterval(this.drainTimer);
    clearTimeout(this.orphanTimer);
    this.mirror.dispose();
    this.onGone(this);
  }

  private send(ws: WebSocket, msg: ServerMessage): void {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly cfg: ManagerConfig;

  constructor(cfg: ManagerConfig) {
    this.cfg = cfg;
  }

  create(opts: SpawnOptions): Session {
    if (this.sessions.size >= this.cfg.maxSessions) {
      throw new Error(`session limit reached (${this.cfg.maxSessions})`);
    }
    const session = new Session(this.cfg, opts, (gone) => this.sessions.delete(gone.id));
    this.sessions.set(session.id, session);
    return session;
  }

  get(id: string | null | undefined): Session | undefined {
    return id ? this.sessions.get(id) : undefined;
  }

  list(): SessionInfo[] {
    return [...this.sessions.values()].map((s) => s.info());
  }

  killAll(): void {
    for (const s of this.sessions.values()) s.kill();
  }
}
