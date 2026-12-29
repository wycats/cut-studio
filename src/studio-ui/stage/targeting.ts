import {
  addTarget,
  boxAt,
  canvas,
  clipSourceDurationMs,
  describeTarget,
  intervalAtPlayhead,
  project,
  type Interval,
  type Rect,
} from '../../core/index.ts';
import { element, place } from '../dom.ts';
import { trackNames } from '../policy.ts';
import type { DerivedState } from '../state/derive.ts';
import { activeTool, isAppendingTarget } from '../state/mode.ts';
import type { StudioStore } from '../state/store.ts';
import { createCodeRangeController } from './code-range.ts';

function defaultInterval(items: Interval[], sourceMs: number, duration: number): Interval {
  const startMs = Math.floor(sourceMs);
  const next = items.find(item => item.startMs > startMs);
  return { startMs, endMs: Math.min(startMs + 1800, next?.startMs ?? duration) };
}

export function mountTargeting(store: StudioStore) {
  const targets = element('targets');
  const hint = element('hint');
  const codeRange = createCodeRangeController(targets, store);

  targets.onclick = event => {
    if (event.target === targets && activeTool(store.session.mode)) {
      store.setTool(null);
    }
  };

  function update(derived: DerivedState) {
    const tool = activeTool(store.session.mode);
    hint.hidden = !tool;
    if (!tool) {
      for (const btn of Array.from(targets.querySelectorAll('button'))) btn.remove();
      codeRange.renderInlineHandles(derived);
      return;
    }

    const { take, clip } = derived.activeClip;
    const { bounds, code } = take;
    const duration = clipSourceDurationMs(clip, take);
    const current = bounds.findLast(row => row.tMs <= derived.frame.sourceMs);
    hint.textContent = 'No tracked regions here · Scrub to a region or Esc to cancel';
    if (derived.frame.chapter || (!current && !code) || derived.frame.sourceMs >= duration) {
      targets.replaceChildren();
      return;
    }

    const items = clip[tool];
    const activeAtPlayhead = intervalAtPlayhead(items, derived.frame.sourceMs);
    const replacing = Boolean(activeAtPlayhead);
    const index = activeAtPlayhead
      ? activeAtPlayhead.index
      : items.filter(item => item.endMs <= derived.frame.sourceMs).length;
    const existing = activeAtPlayhead?.item;
    const span = existing ?? defaultInterval(items, derived.frame.sourceMs, duration);

    const activeTrack = tool;
    const appendByDefault = isAppendingTarget(store.session.mode);
    function commitTarget(target: string, append: boolean) {
      const nextTarget = (append || appendByDefault) && existing ? addTarget(existing.target, target) : target;
      store.setTool(null);
      let nextIndex = index;
      const inserted = { ...span, target: nextTarget };
      const ok = store.editClip(
        draft => {
          draft[activeTrack].splice(index, replacing ? 1 : 0, inserted);
          if (activeTrack === 'spotlights') {
            draft.spotlights.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
            nextIndex = draft.spotlights.indexOf(inserted);
          }
        },
        { selection: { track: activeTrack, index }, edge: 'startMs' },
      );
      if (ok && nextIndex !== index) {
        store.select({ track: activeTrack, index: nextIndex }, 'startMs', true);
      }
    }

    const area = (r: Rect) => r.width * r.height;
    const boxes = current ? Object.entries(current.boxes).sort((a, b) => area(b[1]) - area(a[1])) : [];

    // Reuse region buttons in place so an inspector blur-commit between
    // pointerdown and click never detaches the clicked button.
    const buttons = Array.from(targets.querySelectorAll('button'));
    let count = 0;

    for (const [target] of boxes) {
      const box = boxAt(bounds, target, derived.frame.sourceMs);
      if (!box || !boxAt(bounds, target, span.startMs)) continue;

      const node = buttons[count++] ?? document.createElement('button');
      node.onclick = event => commitTarget(target, event.shiftKey);
      if (!node.parentElement) targets.append(node);

      node.title = target;
      node.setAttribute('aria-label', target);
      const region = project(box, take, derived.stageView);
      place(node, region, canvas);
      const topGap = region.y / canvas.height * targets.clientHeight;
      node.classList.toggle('top-region', topGap < 22);
      node.classList.toggle('right-region', region.x > canvas.width / 2);
    }

    for (const extra of buttons.slice(count)) extra.remove();

    if (codeRange.renderToolGrid(derived, commitTarget)) {
      count++;
    }

    if (count) {
      const label = existing ? describeTarget(existing.target, code) : '';
      const action = existing
        ? (appendByDefault ? `Add target to ${trackNames[tool]} · ${label}` : `Retarget ${trackNames[tool]} · ${label}`)
        : `Add ${trackNames[tool]}`;
      const verb = code ? 'Drag code lines, click a region,' : 'Click a region';
      const multi = existing && !appendByDefault ? ' (Shift to add)' : '';
      hint.textContent = `${action} · ${verb}${multi} or Esc to cancel`;
    }
  }

  return { update };
}
