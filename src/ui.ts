import { FIELDS, settings, type Field, type Settings } from './settings';

type Props<K extends keyof HTMLElementTagNameMap> = Partial<Omit<HTMLElementTagNameMap[K], 'style' | 'dataset'>> & {
  dataset?: Record<string, string>;
};

/** Tiny DOM builder. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props<K> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  const { dataset, ...rest } = props;
  Object.assign(node, rest);
  if (dataset) Object.assign(node.dataset, dataset);
  node.append(...children);
  return node;
}

/** A button that doesn't steal keyboard focus from the terminal. */
export function button(label: string, title: string, onClick: () => void, className = 'icon'): HTMLButtonElement {
  return h('button', {
    className,
    textContent: label,
    title,
    type: 'button',
    onmousedown: (e: MouseEvent) => e.preventDefault(),
    onclick: () => onClick(),
  });
}

// ---------------------------------------------------------------------------
// Toasts
// ---------------------------------------------------------------------------

export interface ToastHandle {
  update(message: string, kind?: 'info' | 'error'): void;
  close(delayMs?: number): void;
}

let toastHost: HTMLElement | null = null;

export function toast(
  message: string,
  opts: { kind?: 'info' | 'error'; timeout?: number; actions?: { label: string; run: () => void }[] } = {},
): ToastHandle {
  if (!toastHost) {
    toastHost = h('div', { className: 'toasts' });
    document.body.append(toastHost);
  }
  const msg = h('span', { className: 'msg', textContent: message });
  const node = h('div', { className: `toast ${opts.kind ?? 'info'}`, role: 'status' }, msg);
  let timer: number | undefined;
  const close = (delayMs = 0): void => {
    clearTimeout(timer);
    timer = window.setTimeout(() => node.remove(), delayMs);
  };
  for (const action of opts.actions ?? []) {
    node.append(button(action.label, action.label, () => { action.run(); close(); }, 'btn'));
  }
  node.append(button('×', 'Dismiss', () => close(), 'toast-close'));
  toastHost.append(node);

  const timeout = opts.timeout ?? 5000;
  if (timeout > 0) close(timeout);
  return {
    update(text, kind) {
      msg.textContent = text;
      if (kind) node.className = `toast ${kind}`;
    },
    close,
  };
}

// ---------------------------------------------------------------------------
// Modal overlay (palette, prompt, settings)
// ---------------------------------------------------------------------------

function modal(build: (close: () => void) => HTMLElement, onClose: () => void = () => {}): void {
  const prevFocus = document.activeElement as HTMLElement | null;
  const overlay = h('div', { className: 'overlay' });
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  const close = (): void => {
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
    prevFocus?.focus();
    onClose();
  };
  document.addEventListener('keydown', onKey, true);
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) close();
  });
  overlay.append(build(close));
  document.body.append(overlay);
}

export function isModalOpen(): boolean {
  return document.querySelector('.overlay') !== null;
}

export interface PickItem<T> {
  label: string;
  detail?: string;
  keys?: string;
  /** Section heading. Items sharing a group must be adjacent; shown as headers until the user types. */
  group?: string;
  value: T;
}

/** Subsequence match; contiguous runs and early substring hits score higher. */
function score(query: string, text: string): number | null {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const idx = t.indexOf(q);
  if (idx >= 0) return 1000 - idx;
  let from = 0;
  let last = -2;
  let total = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, from);
    if (found < 0) return null;
    total += found === last + 1 ? 5 : 1;
    last = found;
    from = found + 1;
  }
  return total;
}

export function quickPick<T>(
  items: PickItem<T>[],
  opts: { placeholder?: string; initial?: number; onHighlight?: (value: T) => void } = {},
): Promise<T | undefined> {
  return new Promise((resolve) => {
    let result: T | undefined;
    const input = h('input', {
      className: 'palette-input',
      placeholder: opts.placeholder ?? '',
      spellcheck: false,
      autocomplete: 'off',
    });
    const list = h('div', { className: 'palette-list', role: 'listbox' });
    let filtered = items;
    let selected = Math.max(0, Math.min(opts.initial ?? 0, items.length - 1));

    modal((close) => {
      const choose = (item: PickItem<T> | undefined): void => {
        if (!item) return;
        result = item.value;
        close();
      };
      const render = (): void => {
        if (!filtered.length) {
          list.replaceChildren(h('div', { className: 'palette-empty', textContent: 'No matches' }));
          return;
        }
        // Unfiltered: section headers. Filtered: results are ranked across groups, so each
        // row carries its group as a tag instead.
        const sectioned = filtered === items && items.some((item) => item.group);
        const children: HTMLElement[] = [];
        const rows: HTMLElement[] = [];
        let section: HTMLElement | null = null;
        let lastGroup: string | undefined;
        filtered.forEach((item, i) => {
          if (sectioned && (i === 0 || item.group !== lastGroup)) {
            lastGroup = item.group;
            section = h('div', { className: 'palette-section', role: 'group', ariaLabel: item.group ?? 'Other' });
            section.append(h('div', { className: 'palette-group', textContent: item.group ?? 'Other', ariaHidden: 'true' }));
            children.push(section);
          }
          const row = h(
            'div',
            { className: `palette-item${i === selected ? ' selected' : ''}`, role: 'option', ariaSelected: String(i === selected) },
            h('span', { className: 'label', textContent: item.label }),
          );
          if (item.detail) row.append(h('span', { className: 'detail', textContent: item.detail }));
          if (item.group && !sectioned) row.append(h('span', { className: 'group-tag', textContent: item.group }));
          if (item.keys) row.append(h('kbd', { textContent: item.keys }));
          row.onmousedown = (e) => e.preventDefault();
          row.onclick = () => choose(item);
          row.onmousemove = () => {
            if (selected !== i) {
              selected = i;
              render();
            }
          };
          rows.push(row);
          if (section) section.append(row);
          else children.push(row);
        });
        list.replaceChildren(...children);
        rows[selected]?.scrollIntoView({ block: 'nearest' });
        if (filtered[selected]) opts.onHighlight?.(filtered[selected].value);
      };
      input.oninput = () => {
        const q = input.value.trim();
        filtered = items
          .map((item) => ({
            item,
            // A group name only matches as a plain substring ("pane" lists the Panes section),
            // and ranks below hits in the label itself.
            s: score(q, `${item.label} ${item.detail ?? ''}`) ??
              (item.group?.toLowerCase().includes(q.toLowerCase()) ? 0 : null),
          }))
          .filter((x): x is { item: PickItem<T>; s: number } => x.s !== null)
          .sort((a, b) => b.s - a.s)
          .map((x) => x.item);
        if (!q) filtered = items;
        selected = 0;
        render();
      };
      input.onkeydown = (e) => {
        const move = (delta: number): void => {
          if (!filtered.length) return;
          selected = (selected + delta + filtered.length) % filtered.length;
          render();
        };
        if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) { e.preventDefault(); move(1); }
        else if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) { e.preventDefault(); move(-1); }
        else if (e.key === 'PageDown') { e.preventDefault(); move(8); }
        else if (e.key === 'PageUp') { e.preventDefault(); move(-8); }
        else if (e.key === 'Enter') { e.preventDefault(); choose(filtered[selected]); }
      };
      render();
      return h('div', { className: 'palette' }, input, list);
    }, () => resolve(result));

    requestAnimationFrame(() => input.focus());
  });
}

export function promptText(
  title: string,
  opts: { value?: string; placeholder?: string } = {},
): Promise<string | undefined> {
  return new Promise((resolve) => {
    let result: string | undefined;
    const input = h('input', {
      className: 'palette-input',
      value: opts.value ?? '',
      placeholder: opts.placeholder ?? '',
      spellcheck: false,
      autocomplete: 'off',
    });
    modal((close) => {
      input.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          result = input.value;
          close();
        }
      };
      return h('div', { className: 'palette' }, h('div', { className: 'palette-title', textContent: title }), input);
    }, () => resolve(result));
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  });
}

// ---------------------------------------------------------------------------
// Settings dialog
// ---------------------------------------------------------------------------

function fieldRow(field: Field): HTMLElement {
  const current = settings.value[field.key];
  const id = `setting-${field.key}`;
  const set = (value: unknown): void => settings.update({ [field.key]: value } as Partial<Settings>);
  let control: HTMLInputElement | HTMLSelectElement;

  if (field.type === 'select') {
    const select = h('select', { id });
    for (const o of field.options) select.append(h('option', { value: o.value, textContent: o.label }));
    select.value = String(current);
    select.onchange = () => set(select.value);
    control = select;
  } else if (field.type === 'checkbox') {
    const box = h('input', { id, type: 'checkbox', checked: Boolean(current) });
    box.onchange = () => set(box.checked);
    control = box;
  } else if (field.type === 'number') {
    const num = h('input', {
      id,
      type: 'number',
      min: String(field.min),
      max: String(field.max),
      step: String(field.step ?? 1),
      value: String(current),
    });
    num.onchange = () => {
      const n = Number(num.value);
      if (Number.isFinite(n)) set(n);
      num.value = String(settings.value[field.key]);
    };
    control = num;
  } else {
    const text = h('input', { id, type: 'text', value: String(current), spellcheck: false });
    text.onchange = () => set(text.value);
    control = text;
  }
  return h('div', { className: 'field' }, h('label', { htmlFor: id, textContent: field.label }), control);
}

export function openSettings(): void {
  modal((close) => {
    const reset = button('Reset to defaults', 'Reset all settings', () => {
      settings.reset();
      close();
      openSettings();
    }, 'btn');
    const done = button('Done', 'Close settings', close, 'btn primary');
    const tips = h(
      'div',
      { className: 'dialog-tips' },
      h('strong', { textContent: 'Shell helpers' }),
      h('div', {}, h('code', { textContent: 'wsdl FILE…' }), ' — download files to this computer'),
      h('div', {}, h('code', { textContent: 'wsnotify [TITLE] MSG' }), ' — show a notification (e.g. after a long build)'),
      h('div', {}, 'Drag files onto a terminal to upload them into its current directory.'),
    );
    return h(
      'div',
      { className: 'dialog', role: 'dialog', ariaLabel: 'Settings' },
      h('h2', { textContent: 'Settings' }),
      ...FIELDS.map(fieldRow),
      tips,
      h('div', { className: 'dialog-actions' }, reset, done),
    );
  });
}
