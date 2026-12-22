import type { Locator, Page } from 'playwright-core';
import { orderAndKeyPanes } from '../capture/monaco.ts';
import type { BoundFrame } from '../core/index.ts';

/**
 * Pure VS Code workbench semantic regions (excluding extension-specific surfaces
 * such as Copilot Chat, which are contributed by composable capabilities like
 * `copilotChat()`).
 */
export const vscodeWorkbenchRegions = {
  workbench: '.monaco-workbench',
  titlebar: '.part.titlebar',
  'command-center': '.command-center :is([aria-label="Open Quick Access"], .command-center-quick-pick)',
  'activity-bar': '.part.activitybar',
  sidebar: '.part.sidebar',
  'secondary-sidebar': '.part.auxiliarybar',
  explorer: '.part.sidebar .explorer-folders-view',
  editor: '.part.editor',
  'editor-active': '.editor-group-container.active',
  tabs: '.editor-group-container.active .tabs-and-actions-container',
  breadcrumbs: '.editor-group-container.active .monaco-breadcrumbs',
  panel: '.part.panel',
  terminal: '.part.panel .terminal-outer-container',
  output: '.part.panel .output-view',
  problems: '.part.panel .markers-panel',
  statusbar: '.part.statusbar',
  'quick-input': '.quick-input-widget',
} as const;

/**
 * Geometrically resolved editor-group regions emitted when two editor groups
 * are visible side by side (`editor-left`, `editor-right`) or stacked
 * (`editor-top`, `editor-bottom`).
 */
export const vscodeGeometricEditorRegions = [
  'editor-left',
  'editor-right',
  'editor-top',
  'editor-bottom',
] as const;

export type VscodeStaticWorkbenchRegionId = keyof typeof vscodeWorkbenchRegions;
export type VscodeGeometricEditorRegionId = (typeof vscodeGeometricEditorRegions)[number];
export type VscodeWorkbenchRegionId = VscodeStaticWorkbenchRegionId | VscodeGeometricEditorRegionId;

/**
 * Sample normalized bounding boxes for visible VS Code `.editor-group-container`
 * panes using geometric layout order (`orderAndKeyPanes`), emitting
 * `editor-left`/`editor-right` for horizontal splits and `editor-top`/`editor-bottom`
 * for vertical splits.
 */
export async function sampleVscodeEditorGroupBounds(page: Page): Promise<BoundFrame['boxes']> {
  if (typeof page.evaluate !== 'function') return {};

  const groups = await page.evaluate(() => {
    const visible = (element: Element) => {
      if (typeof element.checkVisibility === 'function') {
        if (!element.checkVisibility({ checkVisibilityCSS: true })) return false;
      }
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const width = innerWidth;
    const height = innerHeight;
    if (width <= 0 || height <= 0) return [];

    const clamp = (value: number) => Math.max(0, Math.min(1, value));
    const found: { x: number; y: number; width: number; height: number }[] = [];

    for (const node of Array.from(document.querySelectorAll('.part.editor .editor-group-container, .editor-group-container'))) {
      if (!visible(node)) continue;
      // Avoid duplicates when both selectors match the same container.
      const rect = node.getBoundingClientRect();
      const x1 = clamp(rect.left / width);
      const y1 = clamp(rect.top / height);
      const x2 = clamp(rect.right / width);
      const y2 = clamp(rect.bottom / height);
      const box = {
        x: x1,
        y: y1,
        width: x2 - x1,
        height: y2 - y1,
      };
      if (box.width <= 0 || box.height <= 0) continue;
      const duplicate = found.some(
        existing =>
          Math.abs(existing.x - box.x) < 1e-4
          && Math.abs(existing.y - box.y) < 1e-4
          && Math.abs(existing.width - box.width) < 1e-4
          && Math.abs(existing.height - box.height) < 1e-4,
      );
      if (!duplicate) found.push(box);
    }

    return found;
  });

  if (groups.length !== 2) return {};

  const keyed = orderAndKeyPanes(groups);
  const boxes: BoundFrame['boxes'] = {};
  for (const { id, pane } of keyed) {
    if (id === 'left' || id === 'right' || id === 'top' || id === 'bottom') {
      boxes[`editor-${id}`] = {
        x: pane.x,
        y: pane.y,
        width: pane.width,
        height: pane.height,
      };
    }
  }
  return boxes;
}

/**
 * Playwright locator resolvers for geometrically ordered split editor groups.
 * Uses Playwright's layout pseudo-selectors (`:left-of`, `:right-of`, `:above`,
 * `:below`) so visual geometry wins even when DOM order is reversed.
 */
export const vscodeGeometricRegionLocators: Readonly<
  Record<VscodeGeometricEditorRegionId, (page: Page) => Locator>
> = {
  'editor-left': page =>
    page.locator('.editor-group-container:visible:left-of(.editor-group-container:visible)').first(),
  'editor-right': page =>
    page.locator('.editor-group-container:visible:right-of(.editor-group-container:visible)').first(),
  'editor-top': page =>
    page.locator('.editor-group-container:visible:above(.editor-group-container:visible)').first(),
  'editor-bottom': page =>
    page.locator('.editor-group-container:visible:below(.editor-group-container:visible)').first(),
};
