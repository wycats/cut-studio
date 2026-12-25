import { expect } from '../expect.ts';
import type { Rect } from '../core/index.ts';

export type StudioDomRoot = Document | ShadowRoot;

let currentRoot: StudioDomRoot = document;

export function setStudioDomRoot(root: StudioDomRoot): void {
  currentRoot = root;
}

export function activeElement(): Element | null {
  return currentRoot.activeElement;
}

export function toolHost(): HTMLElement {
  return currentRoot instanceof ShadowRoot ? (currentRoot.host as HTMLElement) : currentRoot.body;
}

export function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = currentRoot.getElementById(id);
  expect(node, `Missing control: ${id}`);

  return node as T;
}

export function input(id: string): HTMLInputElement {
  return element<HTMLInputElement>(id);
}

export function button(parent: HTMLElement, text: string, click: () => void): HTMLButtonElement {
  const node = document.createElement('button');
  node.textContent = text;
  node.onclick = click;
  parent.append(node);

  return node;
}

export function label(parent: HTMLElement, className: string, text = ''): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = className;
  span.textContent = text;
  parent.append(span);

  return span;
}

export function place(
  node: HTMLElement,
  rect: Rect,
  parent: Pick<Rect, 'width' | 'height'>,
): void {
  Object.assign(node.style, {
    left: `${rect.x / parent.width * 100}%`,
    top: `${rect.y / parent.height * 100}%`,
    width: `${rect.width / parent.width * 100}%`,
    height: `${rect.height / parent.height * 100}%`,
  });
}

export function seconds(ms: number): string {
  return (ms / 1000).toFixed(ms % 10 ? 3 : 2);
}

export function time(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

export function duration(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

export function stagePartKey(node: Element | null, overlay: HTMLElement): string | null {
  if (!node || !overlay.contains(node)) return null;

  const field = node.getAttribute('data-field');
  if (field) return `field:${field}`;

  const clipIndex = node.getAttribute('data-clip-index');
  if (clipIndex !== null) return `clip:${clipIndex}`;

  return null;
}

export function focusStagePart(overlay: HTMLElement, key: string): boolean {
  const selector = key.startsWith('field:')
    ? `[data-field="${key.slice('field:'.length)}"][role="button"]`
    : key.startsWith('clip:')
      ? `[data-clip-index="${key.slice('clip:'.length)}"][role="button"]`
      : null;
  if (!selector) return false;

  const target = overlay.querySelector<HTMLElement | SVGElement>(selector);
  if (!target || typeof target.focus !== 'function') return false;

  target.focus({ preventScroll: true });
  return true;
}
