import type { Locator } from 'playwright-core';
import {
  defineCapability,
  type Capability,
  type EvidenceRecorder,
} from '../capture/index.ts';
import {
  createChatWorkbench,
  readCopilotVersion,
  resolveChatSelectors,
  type ChatSceneOptions,
  type ChatSelectorOverrides,
  type ChatWaitForConfirmationOptions,
  type ChatWaitForResponseOptions,
} from './chat.ts';
import type { StageHandle } from './stage.ts';

/**
 * Region identifiers contributed automatically when `copilotChat()` is passed in `use: [...]`.
 */
export type CopilotChatRegionId =
  | 'chat'
  | 'chat-input'
  | 'chat-response'
  | 'chat-tool'
  | 'chat-confirmation';

export interface CopilotChatSelectorOverrides extends ChatSelectorOverrides {
  /** Override the selector for the outer Chat pane (`chat` region). Defaults to `.interactive-session`. */
  readonly panel?: string | undefined;
}

export interface CopilotChatOptions extends Omit<ChatSceneOptions, 'selectors'> {
  readonly selectors?: CopilotChatSelectorOverrides | undefined;
}

/**
 * A pending Copilot tool-call confirmation card returned by `turn.waitForConfirmation(...)`.
 */
export interface ChatConfirmation {
  /** Real Playwright locator for the confirmation card. */
  readonly locator: Locator;
  /** Click the Allow button with trusted-click recording and wait for the card to dismiss. */
  allow(): Promise<void>;
  /** Click the Decline/Skip button with trusted-click recording and wait for the card to dismiss. */
  decline(): Promise<void>;
}

/**
 * Handle for a submitted Chat prompt, binding the pre-submission response count
 * so follow-up waits do not need manual `afterCount` bookkeeping.
 */
export interface ChatTurn {
  readonly prompt: string;
  /** Wait for the assistant response produced by this turn to finish streaming and settle. */
  waitForResponse(
    options?: Omit<ChatWaitForResponseOptions, 'afterCount'>,
  ): Promise<{ readonly locator: Locator; readonly text: string }>;
  /** Wait for a matching tool-call confirmation card inside this turn's response. */
  waitForConfirmation(options: ChatWaitForConfirmationOptions): Promise<ChatConfirmation>;
}

/**
 * Bound Copilot Chat helpers injected into `run({ chat, ... })` when using `copilotChat()`.
 */
export interface BoundChat {
  readonly selectors: Readonly<Record<'panel' | 'chat' | 'response' | 'confirmation' | 'tool', string>>;
  /** Submit a prompt into Copilot Chat and return a `ChatTurn` handle for awaiting responses and tool confirmations. */
  submit(prompt: string): Promise<ChatTurn>;
  /** Count visible assistant responses currently rendered in Chat. */
  responseCount(): Promise<number>;
  /** Real Playwright locator for the latest visible assistant response. */
  lastResponse(): Locator;
}

export interface CopilotChatEnv {
  readonly handle?: Pick<StageHandle, 'extensions' | 'bundledExtensions'> | undefined;
  readonly fixture?: unknown;
  readonly appContentsPath?: string | undefined;
  readonly copilotVersion?: string | undefined;
  readonly sceneId?: string | undefined;
}

function requireRecorder(recorder: EvidenceRecorder | undefined, operation: string): EvidenceRecorder {
  if (!recorder) {
    throw new Error(`${operation} requires a recording scene (not a static snapshot).`);
  }
  return recorder;
}

/**
 * Composable capability plugin for VS Code Copilot Chat scenes.
 *
 * Contributes the five Chat regions (`chat`, `chat-input`, `chat-response`,
 * `chat-tool`, `chat-confirmation`), runs Copilot installation and Chat
 * readiness preflight checks, and injects a bound `chat` helper into `run(...)`.
 */
export function copilotChat(
  options: CopilotChatOptions = {},
): Capability<'copilot-chat', CopilotChatRegionId, { readonly chat: BoundChat }, CopilotChatEnv> {
  const baseSelectors = resolveChatSelectors(options.selectors);
  const panelSelector = options.selectors?.panel ?? '.interactive-session';

  return defineCapability({
    name: 'copilot-chat',
    regions: {
      chat: panelSelector,
      'chat-input': baseSelectors.chat,
      'chat-response': baseSelectors.response,
      'chat-tool': baseSelectors.tool,
      'chat-confirmation': baseSelectors.confirmation,
    },
    async preflight({ page, env }) {
      if (env?.handle) {
        const version = env.copilotVersion ?? await readCopilotVersion(env.handle, env.appContentsPath);
        if (!version) {
          throw new Error('Install Copilot and reopen the stage');
        }
      }

      if (typeof page.locator !== 'function') {
        return;
      }

      const fixtureModelLabel = env?.fixture
        && typeof env.fixture === 'object'
        && 'modelLabel' in env.fixture
        && typeof (env.fixture as { modelLabel?: unknown }).modelLabel === 'string'
        ? (env.fixture as { modelLabel: string }).modelLabel
        : undefined;

      const expectedModel = options.modelLabel !== undefined
        ? options.modelLabel
        : fixtureModelLabel;

      if (expectedModel === undefined) {
        throw new Error(
          `Chat scene${env?.sceneId ? ` "${env.sceneId}"` : ''} must specify modelLabel via fixture.modelLabel or copilotChat({ modelLabel }) (or pass modelLabel: false to opt out).`,
        );
      }

      const workbench = createChatWorkbench(page, options.selectors);
      await workbench.assertReady({
        modelLabel: expectedModel,
        requireDefaultPermissions: options.requireDefaultPermissions,
        requireEmptyDraft: options.requireEmptyDraft,
        requireNoPendingConfirmations: options.requireNoPendingConfirmations,
      });
    },
    setup({ page, recorder }) {
      const workbench = createChatWorkbench(page, options.selectors);
      const chat: BoundChat = {
        selectors: {
          panel: panelSelector,
          ...baseSelectors,
        },
        responseCount: () => workbench.responseCount(),
        lastResponse: () => workbench.lastResponse(),
        async submit(prompt: string): Promise<ChatTurn> {
          const activeRecorder = requireRecorder(recorder, 'chat.submit()');
          const afterCount = await workbench.responseCount();
          await workbench.submit(prompt, activeRecorder);

          return {
            prompt,
            waitForResponse: (waitOptions = {}) =>
              workbench.waitForResponse(activeRecorder, {
                ...waitOptions,
                afterCount,
              }),
            async waitForConfirmation(waitOptions) {
              const card = await workbench.waitForConfirmation(activeRecorder, waitOptions);
              return {
                locator: card,
                allow: () => workbench.decideConfirmation(card, 'Allow', activeRecorder),
                decline: () => workbench.decideConfirmation(card, 'Decline', activeRecorder),
              };
            },
          };
        },
      };

      return { chat };
    },
  });
}
