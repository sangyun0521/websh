export interface KeyBarHost {
  send(data: string): void;
  applicationCursor(): boolean;
}

type KeyDef =
  | { label: string; data: string }
  | { label: string; mod: 'ctrl' | 'alt' }
  | { label: string; arrow: 'A' | 'B' | 'C' | 'D' };

const KEYS: KeyDef[] = [
  { label: 'Esc', data: '\x1b' },
  { label: 'Tab', data: '\t' },
  { label: 'Ctrl', mod: 'ctrl' },
  { label: 'Alt', mod: 'alt' },
  { label: '←', arrow: 'D' },
  { label: '↑', arrow: 'A' },
  { label: '↓', arrow: 'B' },
  { label: '→', arrow: 'C' },
  { label: '|', data: '|' },
  { label: '/', data: '/' },
  { label: '-', data: '-' },
  { label: '~', data: '~' },
  { label: 'Home', data: '\x1b[H' },
  { label: 'End', data: '\x1b[F' },
  { label: 'PgUp', data: '\x1b[5~' },
  { label: 'PgDn', data: '\x1b[6~' },
];

/** Keys a phone keyboard lacks, with sticky Ctrl/Alt that apply to the next key typed. */
export class MobileKeyBar {
  readonly el: HTMLDivElement;
  private readonly host: KeyBarHost;
  private ctrl = false;
  private alt = false;
  private readonly modButtons = new Map<'ctrl' | 'alt', HTMLButtonElement>();

  constructor(host: KeyBarHost) {
    this.host = host;
    this.el = document.createElement('div');
    this.el.className = 'keybar';
    this.el.hidden = true;
    for (const key of KEYS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = key.label;
      b.addEventListener('mousedown', (e) => e.preventDefault()); // keep the soft keyboard open
      b.addEventListener('click', () => this.press(key));
      if ('mod' in key) this.modButtons.set(key.mod, b);
      this.el.append(b);
    }
  }

  setVisible(visible: boolean): void {
    this.el.hidden = !visible;
  }

  /** Apply pending sticky modifiers to typed input, then release them. */
  transform(data: string): string {
    if (!this.ctrl && !this.alt) return data;
    let out = data;
    if (this.ctrl && data.length === 1) {
      const code = data.toUpperCase().charCodeAt(0);
      if (code >= 64 && code <= 95) out = String.fromCharCode(code - 64);
      else if (data === ' ') out = '\x00';
    }
    if (this.alt) out = `\x1b${out}`;
    this.ctrl = false;
    this.alt = false;
    this.renderMods();
    return out;
  }

  private press(key: KeyDef): void {
    if ('mod' in key) {
      this[key.mod] = !this[key.mod];
      this.renderMods();
      return;
    }
    const seq = 'arrow' in key ? `\x1b${this.host.applicationCursor() ? 'O' : '['}${key.arrow}` : key.data;
    this.host.send(this.transform(seq));
  }

  private renderMods(): void {
    this.modButtons.get('ctrl')?.classList.toggle('on', this.ctrl);
    this.modButtons.get('alt')?.classList.toggle('on', this.alt);
  }
}
