import { formatLineTarget, type CodePaneEntry } from '../../core/index.ts';
import { button, element } from '../dom.ts';
import { symbolIconId } from '../symbol-icons.ts';

export function mountTargetBrowser(preview: (target: string) => void, pin: (target: string) => void) {
  const hint = element<HTMLButtonElement>('hint');
  const browser = element('target-browser');

  function close() {
    browser.hidden = true;
    hint.setAttribute('aria-expanded', 'false');
    browser.replaceChildren();
  }

  function open(regions: readonly string[], panes: readonly CodePaneEntry[]) {
    const choices: HTMLButtonElement[] = [];
    function choice(name: string, target: string, kind: 'region' | 'code', iconHref?: string) {
      const item = button(browser, '', () => pin(target));
      item.dataset.kind = kind;
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('aria-hidden', 'true');
      if (iconHref?.startsWith('#sym-')) svg.classList.add('sym-icon');
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', iconHref ?? (kind === 'code' ? '#surface-code' : '#surface-region'));
      svg.append(use);
      const text = document.createElement('span');
      text.textContent = name;
      item.append(svg, text);
      item.onfocus = () => preview(target);
      item.onpointerenter = event => {
        if (event.pointerType === 'mouse') item.focus({ preventScroll: true });
      };
      choices.push(item);
    }
    for (const region of regions) choice(region, region, 'region');
    for (const { id, surface } of panes) {
      const first = surface.lines[0]?.line;
      const last = surface.lines.at(-1)?.line;
      if (!first || !last) continue;
      const range = (from: number, to: number) => formatLineTarget(from, to, undefined, undefined, id);
      const pane = id ? `${id} · ${surface.file}` : surface.file;
      choice(pane, range(first, last), 'code');
      const form = document.createElement('form');
      form.className = 'code-lines';
      function field(label: string) {
        const input = document.createElement('input');
        input.type = 'number';
        input.setAttribute('aria-label', `${pane} · ${label}`);
        input.min = String(first);
        input.max = String(last);
        input.oninput = () => input.setCustomValidity('');
        return input;
      }
      const from = field('Start line');
      const to = field('End line');
      from.required = true;
      from.placeholder = String(first);
      to.placeholder = String(last);
      const select = document.createElement('button');
      select.textContent = 'Select';
      form.append('Lines', from, '–', to, select);
      form.onsubmit = event => {
        event.preventDefault();
        for (const input of [from, to]) {
          if (input.value && !surface.lines.some(line => line.line === input.valueAsNumber)) {
            input.setCustomValidity('Choose a recorded line');
            input.reportValidity();
            return;
          }
        }
        pin(range(from.valueAsNumber, to.valueAsNumber || from.valueAsNumber));
      };
      browser.append(form);
      for (const symbol of surface.symbols) {
        choice(
          `${symbol.name} · L${symbol.startLine}–${symbol.endLine}`,
          range(symbol.startLine, symbol.endLine),
          'code',
          `#${symbolIconId(symbol.kind)}`,
        );
      }
    }
    browser.onkeydown = event => {
      if (event.target instanceof HTMLInputElement) return;
      const index = choices.findIndex(choice => choice === event.target);
      const delta = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1
        : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 0;
      if (!delta) return;
      event.preventDefault();
      choices[(index + delta + choices.length) % choices.length]?.focus();
    };
    browser.hidden = false;
    hint.setAttribute('aria-expanded', 'true');
    choices[0]?.focus();
  }

  return { browser, hint, open, close };
}
