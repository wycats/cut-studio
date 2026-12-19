import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Locator, Page } from 'playwright-core';
import { trustedClick, type EvidenceRecorder, type Selectors } from '../capture/index.ts';
import { readBundledExtensionVersion } from './extensions.ts';
import type { StageHandle } from './stage.ts';

export const chatSelectors = {
  chat: '.interactive-input-part',
  response: '.interactive-response',
  confirmation: ':is(.chat-confirmation-widget2, .chat-confirmation-widget)',
  tool: '.chat-tool-invocation-part',
} as const;

export interface ChatSelectorOverrides {
  readonly chat?: string | undefined;
  readonly response?: string | undefined;
  readonly confirmation?: string | undefined;
  readonly tool?: string | undefined;
}

export interface ChatSceneOptions {
  readonly modelLabel?: string | false | undefined;
  readonly requireDefaultPermissions?: boolean | undefined;
  readonly requireEmptyDraft?: boolean | undefined;
  readonly requireNoPendingConfirmations?: boolean | undefined;
  readonly selectors?: ChatSelectorOverrides | undefined;
}

export interface ChatReadyOptions {
  readonly modelLabel?: string | false | undefined;
  readonly requireDefaultPermissions?: boolean | undefined;
  readonly requireEmptyDraft?: boolean | undefined;
  readonly requireNoPendingConfirmations?: boolean | undefined;
}

export interface ChatWaitForResponseOptions {
  readonly afterCount: number;
  readonly expectText?: string | RegExp | undefined;
  readonly minLength?: number | undefined;
  readonly settleMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ChatWaitForConfirmationOptions {
  readonly match: string | RegExp | ((base: Locator) => Locator);
  readonly expandCollapsed?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ChatWorkbench {
  readonly selectors: Readonly<Record<keyof typeof chatSelectors, string>>;
  assertReady(options?: ChatReadyOptions): Promise<void>;
  submit(prompt: string, recorder: EvidenceRecorder): Promise<void>;
  responseCount(): Promise<number>;
  lastResponse(): Locator;
  waitForResponse(
    recorder: EvidenceRecorder,
    options: ChatWaitForResponseOptions,
  ): Promise<{ readonly locator: Locator; readonly text: string }>;
  waitForConfirmation(
    recorder: EvidenceRecorder,
    options: ChatWaitForConfirmationOptions,
  ): Promise<Locator>;
  decideConfirmation(
    card: Locator,
    action: 'Allow' | 'Decline',
    recorder: EvidenceRecorder,
  ): Promise<void>;
}

export function resolveChatSelectors(
  overrides?: ChatSelectorOverrides,
): Readonly<Record<keyof typeof chatSelectors, string>> {
  return {
    chat: overrides?.chat ?? chatSelectors.chat,
    response: overrides?.response ?? chatSelectors.response,
    confirmation: overrides?.confirmation ?? chatSelectors.confirmation,
    tool: overrides?.tool ?? chatSelectors.tool,
  };
}

export async function readCopilotVersion(
  handle: Pick<StageHandle, 'extensions' | 'bundledExtensions'>,
  appContentsPath = '/Applications/Visual Studio Code.app/Contents',
): Promise<string | undefined> {
  const installed = handle.extensions.find(item => item.id.toLowerCase() === 'github.copilot-chat');
  if (installed) return installed.version;

  if (handle.bundledExtensions !== undefined) {
    const bundled = handle.bundledExtensions.find(item => {
      const id = item.id.toLowerCase();
      return id === 'copilot' || id === 'github.copilot-chat';
    });
    return bundled?.version;
  }

  return readBundledExtensionVersion(join(appContentsPath, 'Resources/app'), 'copilot').catch(() => undefined);
}

export function createChatWorkbench(
  page: Page,
  selectorOverrides?: ChatSelectorOverrides,
): ChatWorkbench {
  const selectors = resolveChatSelectors(selectorOverrides);

  function responseCount(): Promise<number> {
    return page.locator(`${selectors.response}:visible`).count();
  }

  function lastResponse(): Locator {
    return page.locator(`${selectors.response}:visible`).last();
  }

  return {
    selectors,
    responseCount,
    lastResponse,

    async assertReady(options: ChatReadyOptions = {}) {
      const input = page.locator(`${selectors.chat}:visible`);
      await input.waitFor();

      if (typeof options.modelLabel === 'string') {
        const byText = input.getByText(options.modelLabel, { exact: true });
        const byAria = input.locator(`[aria-label="Models, ${options.modelLabel}"]`);
        await byText.or(byAria).first().waitFor();
      }

      if (options.requireDefaultPermissions ?? true) {
        await input.locator(
          '[aria-label*="Default Permissions" i], [aria-label*="Default Approvals" i], [aria-label*="Manual permissions" i]',
        ).first().waitFor();
      }

      if (options.requireEmptyDraft ?? true) {
        const draft = await input.locator('.monaco-editor .view-line').allTextContents();
        if (draft.join('').trim()) {
          throw new Error('Start with an empty chat draft');
        }
      }

      if (options.requireNoPendingConfirmations ?? true) {
        const pending = page.locator(`${selectors.confirmation}:visible`).filter({
          has: page.locator('a[role=button]:visible, button:visible').filter({
            hasText: /^(?:Allow|Decline|Skip)/,
          }),
        });
        if (await pending.count()) {
          throw new Error('Start with no pending confirmations');
        }
      }
    },

    async submit(prompt, recorder) {
      await page.mouse.move(0, 0);
      const input = page.locator(`${selectors.chat}:visible .monaco-editor`);
      await trustedClick(input, recorder);
      await input.locator(':focus').waitFor({ state: 'attached' });
      await page.keyboard.insertText(prompt);
      recorder.check();
      await page.keyboard.press('Enter');
      recorder.mark('prompt-submitted', 'Prompt');
    },

    async waitForResponse(recorder, options) {
      const minLength = options.minLength ?? 40;
      const settleMs = options.settleMs ?? 800;
      const timeoutMs = options.timeoutMs ?? 90_000;
      const deadline = performance.now() + timeoutMs;

      let lastText = '';
      let stableSince = 0;

      while (performance.now() < deadline) {
        recorder.check();
        const count = await responseCount();
        if (count > options.afterCount) {
          const locator = lastResponse();
          const text = await locator.innerText().catch(() => '');
          const hasExpected = options.expectText === undefined
            ? text.trim().length > minLength
            : typeof options.expectText === 'string'
              ? text.includes(options.expectText)
              : options.expectText.test(text);

          const streaming = await page.locator(
            `${selectors.chat}:visible [aria-label*="Cancel" i], ${selectors.chat}:visible [aria-label*="Stop" i]`,
          ).count();

          if (hasExpected && streaming === 0) {
            if (text === lastText) {
              if (stableSince === 0) stableSince = performance.now();
              if (performance.now() - stableSince >= settleMs) {
                return { locator, text };
              }
            } else {
              lastText = text;
              stableSince = 0;
            }
          } else {
            lastText = text;
            stableSince = 0;
          }
        }

        await delay(250);
      }

      throw new Error(`Timed out after ${timeoutMs}ms waiting for chat response to settle`);
    },

    async waitForConfirmation(recorder, options) {
      const expandCollapsed = options.expandCollapsed ?? true;
      const timeoutMs = options.timeoutMs ?? 90_000;
      const deadline = performance.now() + timeoutMs;

      const base = lastResponse().locator(`${selectors.tool} ${selectors.confirmation}:visible`);
      const matched = typeof options.match === 'function'
        ? options.match(base)
        : base.filter({ hasText: options.match });

      while (performance.now() < deadline) {
        recorder.check();
        if (await matched.first().isVisible().catch(() => false)) {
          return matched.first();
        }

        if (expandCollapsed) {
          const expand = lastResponse()
            .locator('button, a[role=button]')
            .filter({ hasText: /unfinished tool call/i })
            .first();
          if (await expand.isVisible().catch(() => false)) {
            await expand.click().catch(() => undefined);
          }
        }

        await delay(250);
      }

      throw new Error(`Timed out after ${timeoutMs}ms waiting for tool confirmation`);
    },

    async decideConfirmation(card, action, recorder) {
      const pattern = action === 'Decline'
        ? /^(?:Decline|Skip)$/
        : /^Allow(?: (?:[Oo]nce|in this Session))?$/;

      await trustedClick(
        card.locator('a[role=button], button').filter({ hasText: pattern }).first(),
        recorder,
      );
      await card.waitFor({ state: 'hidden' });
    },
  };
}

export function mergeChatSelectors(
  overrides?: ChatSelectorOverrides,
  extra?: Selectors,
): Selectors {
  return {
    ...resolveChatSelectors(overrides),
    ...(extra ?? {}),
  };
}
