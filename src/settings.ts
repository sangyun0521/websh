import { THEMES } from './themes';

export interface Settings {
  theme: string;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  cursorStyle: 'block' | 'bar' | 'underline';
  cursorBlink: boolean;
  scrollback: number;
  renderer: 'webgl' | 'dom';
  copyOnSelect: boolean;
  rightClick: 'menu' | 'copyPaste';
  bell: 'visual' | 'none';
  closeOnExit: boolean;
  notifications: boolean;
  mobileKeys: 'auto' | 'on' | 'off';
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'tokyo-night',
  fontFamily: '"JetBrains Mono", "Cascadia Code", "Fira Code", "D2Coding", Menlo, Consolas, monospace',
  fontSize: 14,
  lineHeight: 1.15,
  cursorStyle: 'block',
  cursorBlink: true,
  scrollback: 10000,
  renderer: 'webgl',
  copyOnSelect: false,
  rightClick: 'menu',
  bell: 'visual',
  closeOnExit: true,
  notifications: false,
  mobileKeys: 'auto',
};

type Key = keyof Settings;

export type Field =
  | { key: Key; label: string; type: 'select'; options: { value: string; label: string }[] }
  | { key: Key; label: string; type: 'number'; min: number; max: number; step?: number }
  | { key: Key; label: string; type: 'text' | 'checkbox' };

export const FIELDS: Field[] = [
  { key: 'theme', label: 'Color theme', type: 'select', options: THEMES.map((t) => ({ value: t.id, label: t.name })) },
  { key: 'fontFamily', label: 'Font family', type: 'text' },
  { key: 'fontSize', label: 'Font size', type: 'number', min: 6, max: 48 },
  { key: 'lineHeight', label: 'Line height', type: 'number', min: 1, max: 2, step: 0.05 },
  {
    key: 'cursorStyle', label: 'Cursor style', type: 'select',
    options: [{ value: 'block', label: 'Block' }, { value: 'bar', label: 'Bar' }, { value: 'underline', label: 'Underline' }],
  },
  { key: 'cursorBlink', label: 'Blinking cursor', type: 'checkbox' },
  { key: 'scrollback', label: 'Scrollback lines', type: 'number', min: 0, max: 200000, step: 1000 },
  {
    key: 'renderer', label: 'Renderer', type: 'select',
    options: [{ value: 'webgl', label: 'WebGL (fast)' }, { value: 'dom', label: 'DOM (compatible)' }],
  },
  { key: 'copyOnSelect', label: 'Copy on select', type: 'checkbox' },
  {
    key: 'rightClick', label: 'Right click', type: 'select',
    options: [{ value: 'menu', label: 'Browser menu' }, { value: 'copyPaste', label: 'Copy selection / paste' }],
  },
  {
    key: 'bell', label: 'Bell', type: 'select',
    options: [{ value: 'visual', label: 'Flash' }, { value: 'none', label: 'Off' }],
  },
  { key: 'closeOnExit', label: 'Close pane when shell exits cleanly', type: 'checkbox' },
  { key: 'notifications', label: 'Desktop notifications (wsnotify, bell)', type: 'checkbox' },
  {
    key: 'mobileKeys', label: 'On-screen key bar', type: 'select',
    options: [{ value: 'auto', label: 'Auto (touch screens)' }, { value: 'on', label: 'Always' }, { value: 'off', label: 'Never' }],
  },
];

const STORAGE_KEY = 'websh-settings';

function clamp(n: unknown, min: number, max: number, fallback: number): number {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(Math.max(v, min), max) : fallback;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

function sanitize(raw: Partial<Settings>): Settings {
  const d = DEFAULT_SETTINGS;
  return {
    theme: THEMES.some((t) => t.id === raw.theme) ? raw.theme! : d.theme,
    fontFamily: typeof raw.fontFamily === 'string' && raw.fontFamily.trim() ? raw.fontFamily : d.fontFamily,
    fontSize: clamp(raw.fontSize, 6, 48, d.fontSize),
    lineHeight: clamp(raw.lineHeight, 1, 2, d.lineHeight),
    cursorStyle: oneOf(raw.cursorStyle, ['block', 'bar', 'underline'], d.cursorStyle),
    cursorBlink: typeof raw.cursorBlink === 'boolean' ? raw.cursorBlink : d.cursorBlink,
    scrollback: Math.round(clamp(raw.scrollback, 0, 200000, d.scrollback)),
    renderer: oneOf(raw.renderer, ['webgl', 'dom'], d.renderer),
    copyOnSelect: typeof raw.copyOnSelect === 'boolean' ? raw.copyOnSelect : d.copyOnSelect,
    rightClick: oneOf(raw.rightClick, ['menu', 'copyPaste'], d.rightClick),
    bell: oneOf(raw.bell, ['visual', 'none'], d.bell),
    closeOnExit: typeof raw.closeOnExit === 'boolean' ? raw.closeOnExit : d.closeOnExit,
    notifications: typeof raw.notifications === 'boolean' ? raw.notifications : d.notifications,
    mobileKeys: oneOf(raw.mobileKeys, ['auto', 'on', 'off'], d.mobileKeys),
  };
}

type Listener = (next: Readonly<Settings>, prev: Readonly<Settings>) => void;

class SettingsStore {
  private current: Settings;
  private readonly listeners = new Set<Listener>();

  constructor() {
    let saved: Partial<Settings> = {};
    try {
      saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    } catch {
      // corrupted entry: fall back to defaults
    }
    this.current = sanitize(saved);
  }

  get value(): Readonly<Settings> {
    return this.current;
  }

  update(patch: Partial<Settings>): void {
    const prev = this.current;
    this.current = sanitize({ ...prev, ...patch });
    localStorage.setItem(STORAGE_KEY, JSON.stringify(this.current));
    for (const fn of this.listeners) fn(this.current, prev);
  }

  reset(): void {
    this.update(DEFAULT_SETTINGS);
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

export const settings = new SettingsStore();
