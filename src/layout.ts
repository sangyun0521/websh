import type { TerminalPane } from './pane';

/** `row` places panes side by side (split right), `col` stacks them (split down). */
export type SplitDir = 'row' | 'col';

export type LayoutNode =
  | { kind: 'leaf'; pane: TerminalPane }
  | { kind: 'split'; dir: SplitDir; ratio: number; a: LayoutNode; b: LayoutNode };

export type SavedNode =
  | { kind: 'leaf'; sessionId: string | null }
  | { kind: 'split'; dir: SplitDir; ratio: number; a: SavedNode; b: SavedNode };

export function leaves(node: LayoutNode): TerminalPane[] {
  return node.kind === 'leaf' ? [node.pane] : [...leaves(node.a), ...leaves(node.b)];
}

export function splitLeaf(node: LayoutNode, target: TerminalPane, dir: SplitDir, pane: TerminalPane): LayoutNode {
  if (node.kind === 'leaf') {
    return node.pane === target ? { kind: 'split', dir, ratio: 0.5, a: node, b: { kind: 'leaf', pane } } : node;
  }
  return { ...node, a: splitLeaf(node.a, target, dir, pane), b: splitLeaf(node.b, target, dir, pane) };
}

/** Remove a pane; its sibling takes over the parent's space. Returns null when nothing is left. */
export function removeLeaf(node: LayoutNode, target: TerminalPane): LayoutNode | null {
  if (node.kind === 'leaf') return node.pane === target ? null : node;
  const a = removeLeaf(node.a, target);
  const b = removeLeaf(node.b, target);
  if (!a) return b;
  if (!b) return a;
  return a === node.a && b === node.b ? node : { ...node, a, b };
}

export function serialize(node: LayoutNode): SavedNode {
  if (node.kind === 'leaf') return { kind: 'leaf', sessionId: node.pane.sessionId };
  return { kind: 'split', dir: node.dir, ratio: node.ratio, a: serialize(node.a), b: serialize(node.b) };
}

export function isSavedNode(x: unknown, depth = 0): x is SavedNode {
  if (depth > 32 || typeof x !== 'object' || x === null) return false;
  const n = x as Record<string, unknown>;
  if (n.kind === 'leaf') return n.sessionId === null || typeof n.sessionId === 'string';
  return (
    n.kind === 'split' &&
    (n.dir === 'row' || n.dir === 'col') &&
    typeof n.ratio === 'number' &&
    isSavedNode(n.a, depth + 1) &&
    isSavedNode(n.b, depth + 1)
  );
}

/**
 * Render the tree into `container`, re-parenting existing pane elements so the
 * terminals (and their WebGL canvases) survive layout changes.
 */
export function renderLayout(
  root: LayoutNode,
  container: HTMLElement,
  zoomed: TerminalPane | null,
  onResized: () => void,
): void {
  container.replaceChildren(zoomed ? zoomed.el : build(root, onResized));
}

function cell(child: HTMLElement): HTMLDivElement {
  const c = document.createElement('div');
  c.className = 'cell';
  c.append(child);
  return c;
}

function build(node: LayoutNode, onResized: () => void): HTMLElement {
  if (node.kind === 'leaf') return node.pane.el;

  const first = cell(build(node.a, onResized));
  const second = cell(build(node.b, onResized));
  const divider = document.createElement('div');
  divider.className = 'divider';
  divider.title = 'Drag to resize, double-click to even out';
  const wrap = document.createElement('div');
  wrap.className = `split ${node.dir}`;

  const apply = (): void => {
    first.style.flex = `${node.ratio} 1 0`;
    second.style.flex = `${1 - node.ratio} 1 0`;
  };
  apply();

  divider.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    divider.setPointerCapture(e.pointerId);
    wrap.classList.add('resizing');
    const rect = wrap.getBoundingClientRect();
    const move = (ev: PointerEvent): void => {
      const pos = node.dir === 'row' ? (ev.clientX - rect.left) / rect.width : (ev.clientY - rect.top) / rect.height;
      node.ratio = Math.min(0.92, Math.max(0.08, pos));
      apply();
    };
    const up = (): void => {
      divider.removeEventListener('pointermove', move);
      divider.removeEventListener('pointerup', up);
      divider.removeEventListener('pointercancel', up);
      wrap.classList.remove('resizing');
      onResized();
    };
    divider.addEventListener('pointermove', move);
    divider.addEventListener('pointerup', up);
    divider.addEventListener('pointercancel', up);
  });
  divider.addEventListener('dblclick', () => {
    node.ratio = 0.5;
    apply();
    onResized();
  });

  wrap.append(first, divider, second);
  return wrap;
}
