import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type CDPSession, type Page } from 'playwright-core';
import { z } from 'zod';
import {
  cdpCapture,
  trustedClick,
  type CaptureHost,
  type CdpCaptureOptions,
  type EvidenceRecorder,
} from '../capture/index.ts';

const portSchema = z.int().min(1).max(65535);

export const loopbackEndpointSchema = z.string()
  .regex(/^http:\/\/127\.0\.0\.1:\d+$/)
  .refine(url => portSchema.safeParse(Number(url.split(':').at(-1))).success);

export interface StageSession {
  page: Page;
  cdp: CDPSession;
  close(): Promise<void>;
}

const workbenchBlockerSelectors = [
  '.monaco-dialog-box',
  '[role="alertdialog"]',
  '[role="dialog"]',
  '.notifications-toasts.visible',
  '.chat-welcome-view button',
  '.chat-welcome-view .monaco-button',
  '[aria-label^="Sign in to"]',
].join(', ');

export async function assertNoWorkbenchBlockers(page: Page): Promise<void> {
  const blocked = await page.evaluate(selector => {
    const visible = (element: Element) => element.checkVisibility({ checkVisibilityCSS: true });
    return Array.from(document.querySelectorAll(selector)).some(visible);
  }, workbenchBlockerSelectors);

  if (blocked) {
    throw new Error('Unexpected dialog, notification or sign-in');
  }
}

export function workbenchCapture(
  session: StageSession,
  options?: Pick<CdpCaptureOptions, 'dataRegions' | 'extraBounds' | 'disabledRegions'>,
): CaptureHost {
  return cdpCapture(session.page, session.cdp, {
    ...options,
    guard: assertNoWorkbenchBlockers,
  });
}

export async function connectWorkbench(cdpUrl: string, browserPath: string): Promise<StageSession> {
  const ws = loopbackEndpointSchema.parse(cdpUrl).replace('http:', 'ws:') + browserPath;
  const browser = await chromium.connectOverCDP(ws, { noDefaults: true, timeout: 10_000 });

  try {
    const workbenches = () => browser.contexts().flatMap(context => context.pages()).filter(page =>
      page.url().startsWith('vscode-file://vscode-app/') && page.url().includes('/workbench.html'));

    const deadline = performance.now() + 15_000;
    while (!workbenches().length && performance.now() < deadline) {
      await delay(100);
    }

    const pages = workbenches();
    const [page] = pages;
    if (!page || pages.length !== 1) {
      throw new Error('Expected exactly one VS Code workbench');
    }

    page.setDefaultTimeout(10_000);
    await page.locator('.monaco-workbench').waitFor();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });

    return {
      page,
      cdp,
      async close() {
        try {
          await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
          await cdp.detach();
        } finally {
          await browser.close();
        }
      },
    };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

export async function enableDoNotDisturb(page: Page): Promise<boolean> {
  const bell = page.locator('[id="status.notifications"] .codicon');
  await bell.waitFor();
  if (await page.locator('.monaco-dialog-box:visible').count()) {
    console.warn('Complete stage setup off camera, then close and reopen the stage.');
    return false;
  }

  // Do Not Disturb is a persisted workbench command, not a user setting.
  if (!await bell.evaluate(icon => icon.className.includes('bell-slash'))) {
    await page.keyboard.press('F1');
    const command = 'Notifications: Toggle Do Not Disturb Mode';
    await page.locator('.quick-input-widget input:visible').fill(`>${command}`);
    await page.locator('.quick-input-list .monaco-list-row').filter({
      hasText: /^Notifications: Toggle Do Not Disturb Mode$/,
    }).click();
    await page.locator('[id="status.notifications"] .codicon-bell-slash').waitFor();
  }

  return true;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function runWorkbenchCommand(
  page: Page,
  command: string,
  recorder: EvidenceRecorder,
  options: { match?: RegExp | undefined } = {},
): Promise<void> {
  recorder.check();
  await page.keyboard.press('F1');
  const input = page.locator('.quick-input-widget input:visible');
  await input.waitFor();
  await input.fill(`>${command}`);

  const pattern = options.match ?? new RegExp(`^${escapeRegExp(command)}$`);
  const rows = page.locator('.quick-input-widget .monaco-list-row');
  const byLabel = rows.filter({ has: page.locator('.monaco-highlighted-label', { hasText: pattern }) });
  const byRow = rows.filter({ hasText: pattern });
  await byLabel.or(byRow).first().waitFor();

  const target = (await byLabel.count()) > 0 ? byLabel.first() : byRow.first();
  await trustedClick(target, recorder);
}
