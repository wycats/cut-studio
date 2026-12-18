import { readFile, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from '@workspace/utils/expect';
import type { Locator, Page } from 'playwright-core';
import { z } from 'zod';
import { NameSchema, type SceneManifest, type TakeEvent } from './schema.ts';
import type { CaptureClock, Selectors } from './screencast.ts';
import type { DemoStageHandle } from './stage.ts';

type Marker = Exclude<TakeEvent['event'], 'cdp-click' | 'latency-start'>;

export interface Evidence extends CaptureClock {
  mark(event: Marker): void;
  latency(kind: 'model' | 'network', active: boolean): void;
  press(x: number, y: number, at: number): void;
}

export interface SceneDriver {
  modelId: string;
  trackedSelectors: Selectors;
  preflight(): Promise<void>;
  perform(evidence: Evidence): Promise<void>;
}

const command = '.command-center :is([aria-label="Open Quick Access"], .command-center-quick-pick)';
const quick = '.quick-input-widget';
const chat = '.interactive-input-part';
const response = '.interactive-response';
const confirmation = ':is(.chat-confirmation-widget2, .chat-confirmation-widget)';
const tool = '.chat-tool-invocation-part';

async function click(target: Locator, evidence: Evidence) {
  evidence.check();
  const pointer = await target.page().evaluateHandle(() => {
    const state = { point: null as { x: number; y: number; time: number } | null };
    const onPress = (event: Event) => {
      if (event instanceof PointerEvent && event.isTrusted) {
        state.point = {
          x: event.clientX / innerWidth,
          y: event.clientY / innerHeight,
          time: performance.timeOrigin + event.timeStamp,
        };
      }
    };
    window.addEventListener('pointerdown', onPress, true);

    return { state, remove: () => window.removeEventListener('pointerdown', onPress, true) };
  });

  try {
    evidence.check();
    await target.click();
    const point = await pointer.evaluate(handle => handle.state.point);
    expect(point, 'Missing trusted workbench press');

    const lag = performance.timeOrigin + performance.now() - point.time;
    evidence.press(point.x, point.y, Math.round(evidence.elapsed() - lag));
  } finally {
    await pointer.evaluate(handle => handle.remove());
    await pointer.dispose();
  }
}

function smoke(page: Page): SceneDriver {
  const open = page.locator(command).filter({ visible: true });
  return {
    modelId: 'none',
    trackedSelectors: { command, quick },
    async preflight() {
      await open.waitFor();
      if (await page.locator(quick).isVisible()) throw new Error('Dismiss Quick Input before recording');
    },
    async perform(evidence) {
      await delay(350);
      await click(open, evidence);
      const input = page.locator(`${quick} input:visible`);
      await input.waitFor();
      evidence.mark('state-change');

      try {
        await input.fill('>View: Toggle');
        await page.locator(`${quick} .monaco-list-row`).filter({ hasText: 'View: Toggle' }).first().waitFor();
        await delay(750);
      } finally {
        await page.keyboard.press('Escape');
      }

      await page.locator(quick).waitFor({ state: 'hidden' });
      evidence.mark('verified');
      await delay(350);
    },
  };
}

const singleLine = z.string().trim().min(1).regex(/^[^\r\n]+$/);
const label = singleLine.max(160);
const fixture = z.strictObject({
  workspace: z.string().min(1),
  modelId: label,
  modelLabel: label,
  checks: z.record(NameSchema, z.strictObject({ selector: label, text: label })),
});
const gatewayFixture = fixture.extend({ receipt: label });
const blobFixture = fixture.extend({
  store: label,
  storeId: singleLine.max(512),
  team: label,
  teamId: label,
  project: label,
  projectId: label,
  authorizeDevelopmentWrite: z.boolean().default(false),
});

type BlobFixture = z.infer<typeof blobFixture>;

async function submit(page: Page, evidence: Evidence, prompt: string) {
  await page.mouse.move(0, 0);
  const input = page.locator(`${chat}:visible .monaco-editor`);
  await click(input, evidence);
  await input.locator(':focus').waitFor({ state: 'attached' });
  await page.keyboard.insertText(prompt);
  evidence.check();
  await page.keyboard.press('Enter');
  evidence.mark('prompt-submitted');
}

async function gateway(page: Page, evidence: Evidence, receipt: string) {
  const answer = 'Gateway is ready.';
  const reply = page.locator(response).getByText(answer, { exact: true });
  if (await reply.count()) throw new Error('Start a fresh chat');

  await submit(page, evidence, `Reply with exactly “${answer}” and nothing else. Do not use tools.`);
  await reply.waitFor({ timeout: 90_000 });
  evidence.mark('state-change');
  await delay(1000);

  evidence.check();
  await page.keyboard.press('F1');
  await page.locator(`${quick} input:visible`).fill('>Vercel: Configure');
  const item = page.locator(`${quick} .monaco-list-row`).filter({ hasText: 'Vercel: Configure' });
  await click(item, evidence);
  evidence.mark('verification-started');

  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    evidence.check();
    for (const frame of page.frames()) {
      if (frame === page.mainFrame() || !frame.url().startsWith('vscode-webview:')) continue;
      if (await frame.getByText(receipt, { exact: true }).isVisible()) {
        evidence.mark('verified');
        await delay(1500);
        return;
      }
    }

    await delay(200);
  }

  throw new Error('Expected Configure receipt was not visible');
}

function approvalMessage(target: BlobFixture) {
  return [
    `Connect Blob store ${target.store} to ${target.project} in ${target.team} for Development.`,
    'This changes the project’s storage configuration. Preview and Production are not selected.',
    `Workspace: ${target.workspace} Project: ${target.projectId} Team: ${target.teamId}`,
    `Store: ${target.storeId}`,
    'Runtime authentication and local environment files are a separate setup step.',
  ].join(' ');
}

interface BlobControls {
  request(): Promise<void>;
  review(): Promise<void>;
  decide(action: 'Decline' | 'Allow'): Promise<void>;
  result(): Promise<unknown>;
}

export async function performBlob(
  controls: BlobControls,
  evidence: Evidence,
  target: Pick<BlobFixture, 'store' | 'authorizeDevelopmentWrite'>,
  rehearse: boolean,
) {
  if (!rehearse && !target.authorizeDevelopmentWrite) {
    throw new Error('Development write not authorized; use --rehearse');
  }

  await controls.request();
  await controls.review();
  evidence.check();
  if (rehearse) {
    await controls.decide('Decline');
    evidence.mark('declined');
    return;
  }

  await controls.decide('Allow');
  evidence.mark('approved');
  evidence.mark('verification-started');
  const report = await controls.result();
  const connected = z.object({
    kind: z.literal('connected'), store: z.literal(target.store), environment: z.literal('development'),
  });
  if (!connected.safeParse(report).success) throw new Error('Unverified write; reconcile status before retrying');

  evidence.mark('verified');
}

async function blob(page: Page, evidence: Evidence, target: BlobFixture, rehearse: boolean) {
  const card = page.locator(`${tool} ${confirmation}:visible`).filter({
    hasText: /Connect (?:this )?Blob store/i,
  });
  // Verify the full target identity on the confirmation card before clicking.
  const confirmed = card
    .filter({ hasText: target.store })
    .filter({ hasText: target.project })
    .filter({ hasText: target.team })
    .filter({ hasText: target.projectId })
    .filter({ hasText: target.teamId })
    .filter({ hasText: target.storeId })
    .filter({ hasText: 'Development' });
  const controls: BlobControls = {
    async request() {
      await submit(page, evidence,
        `Use vercel_connect_blob_store once to connect the previously inspected store ${target.store} ` +
        `to ${target.project} for Development only. Do not retry or use other tools.`);
    },
    async review() {
      const deadline = performance.now() + 90_000;
      while (performance.now() < deadline) {
        evidence.check();
        if (await card.isVisible().catch(() => false)) break;
        const expand = page.locator(`${response}:visible`).last()
          .locator('button, a[role=button]').filter({ hasText: /unfinished tool call/i }).first();
        if (await expand.isVisible().catch(() => false)) {
          await expand.click().catch(() => {});
        }
        await delay(250);
      }
      await confirmed.first().waitFor({ timeout: 10_000 });
      evidence.mark('approval-visible');
      await delay(3500);
    },
    async decide(action) {
      const name = action === 'Decline' ? /^(?:Decline|Skip)$/ : /^Allow(?: (?:[Oo]nce|in this Session))?$/;
      await click(confirmed.first().locator('a[role=button], button').filter({ hasText: name }).first(), evidence);
      await card.waitFor({ state: 'hidden' });
    },
    async result() {
      const result = page.locator(`${response}:visible`).last().locator(tool).filter({
        hasText: 'Connecting Blob for Development',
      });
      const receipt = result.locator('pre:visible');
      await receipt.waitFor({ timeout: 90_000 });
      return JSON.parse(await receipt.innerText());
    },
  };

  await performBlob(controls, evidence, target, rehearse);
  await delay(rehearse ? 1000 : 2000);
}

interface DriverOptions {
  page: Page;
  root: string;
  scene: SceneManifest;
  handle: DemoStageHandle;
  rehearse: boolean;
}

async function chatDriver({ page, root, scene, handle, rehearse }: DriverOptions): Promise<SceneDriver> {
  const file = join(root, 'fixtures', `${NameSchema.parse(scene.fixture)}.json`);
  const raw: unknown = JSON.parse(await readFile(file, 'utf8'));
  const target = scene.driver === 'blob.connect' ? blobFixture.parse(raw) : gatewayFixture.parse(raw);
  if (await realpath(target.workspace) !== handle.workspace) throw new Error('Fixture workspace mismatch');
  if (!handle.vsixSha256) throw new Error('Live scenes require a stage-installed VSIX');
  if (handle.copilotVersion === 'not-installed') throw new Error('Install Copilot and reopen the stage');
  if ('store' in target) target.workspace = handle.workspace;

  return {
    modelId: target.modelId,
    trackedSelectors: { chat, response, confirmation, tool },
    async preflight() {
      const input = page.locator(`${chat}:visible`);
      const modelByText = input.getByText(target.modelLabel, { exact: true });
      const modelByAria = input.locator(`[aria-label="Models, ${target.modelLabel}"]`);
      await modelByText.or(modelByAria).first().waitFor();
      await input.locator(
        '[aria-label*="Default Permissions" i], [aria-label*="Default Approvals" i], [aria-label*="Manual permissions" i]',
      ).first().waitFor();
      const draft = await input.locator('.monaco-editor .view-line').allTextContents();
      if (await page.locator(`${confirmation}:visible`).count() || draft.join('').trim()) {
        throw new Error('Start with no pending confirmations or draft');
      }

      for (const requirement of scene.requires) {
        const probe = target.checks[requirement];
        expect(probe, `Missing preflight: ${requirement}`);
        const locator = page.locator(probe.selector);
        await locator.waitFor();
        if ((await locator.innerText()).trim() !== probe.text) throw new Error(`Failed ${requirement}`);
      }
    },
    perform: evidence => 'store' in target
      ? blob(page, evidence, target, rehearse) : gateway(page, evidence, target.receipt),
  };
}

interface Registration {
  profile?: SceneManifest['profile'];
  requires: string[];
  until: string;
  create(options: DriverOptions): SceneDriver | Promise<SceneDriver>;
}

const registry = new Map<string, Registration>([
  ['workbench.smoke', {
    requires: ['workbench-ready'], until: 'quick-input-closed', create: ({ page }) => smoke(page),
  }],
  ['copilot.gateway', {
    profile: 'marketplace', requires: ['account-active'], until: 'configure-visible', create: chatDriver,
  }],
  ['blob.connect', {
    profile: 'internal',
    requires: ['account-active', 'kit-ready', 'store-unconnected'],
    until: 'development-verified',
    create: chatDriver,
  }],
]);

export async function sceneDriver(options: DriverOptions) {
  const { scene, handle, page } = options;
  const registration = registry.get(scene.driver);
  expect(registration, 'Unknown demo driver');
  if (registration.profile && scene.profile !== registration.profile) throw new Error('Wrong stage profile');
  if (scene.until !== registration.until) throw new Error('Unsupported completion condition');
  if (options.rehearse && scene.driver !== 'blob.connect') throw new Error('Rehearse is for Blob only');
  if (registration.requires.some(check => !scene.requires.includes(check)) ||
      scene.requires.some(check => !registration.requires.includes(check))) {
    throw new Error('Invalid scene preflight requirements');
  }

  if (await page.title() !== basename(handle.workspace)) throw new Error('Unexpected stage workspace');
  await page.locator('[id="status.notifications"] .codicon-bell-slash').waitFor();
  return registration.create(options);
}
