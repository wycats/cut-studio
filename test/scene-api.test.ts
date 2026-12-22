import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  defineCapability,
  extractMonacoCodeMap,
  monaco,
  regions,
  samplePageBounds,
  web,
  type CaptureHost,
  type Encoder,
} from '../src/capture/index.ts';
import { defineConfig, loadTakeFromRoot, runScene } from '../src/node/index.ts';
import {
  copilotChat,
  defineVscodeStage,
  sampleVscodeEditorGroupBounds,
  vscode,
  type StageHost,
  type StageSession,
} from '../src/vscode/index.ts';

function fakePng(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

class ClockCaptureHost implements CaptureHost {
  #start = performance.now();

  now() {
    return performance.now() - this.#start;
  }

  async start(frame: (png: Buffer, time: number) => Promise<void>) {
    this.#start = performance.now();
    await frame(fakePng(1280, 720), 0);
  }

  async stop() {}

  async sample() {
    return { boxes: {}, scale: 1, width: 1280, height: 720 };
  }
}

const fakeEncoder: Encoder = {
  async encode(_sequence, output) {
    await writeFile(output, 'mp4-bytes');
  },
};

class PageStageHost implements StageHost<'demo'> {
  alive = false;
  extensions = [{ id: 'github.copilot-chat', version: '0.32.0' }];
  page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async install() {}

  async launch() {
    this.alive = true;
    return 4242;
  }

  async running(pid: number) {
    return this.alive && pid === 4242;
  }

  async stop() {
    this.alive = false;
  }

  async endpoint() {
    return '/devtools/browser/test';
  }

  async warm() {}

  async attach(): Promise<StageSession> {
    return {
      page: this.page,
      cdp: {} as StageSession['cdp'],
      async close() {},
    };
  }

  async inspect() {
    return {
      vscodeVersion: '1.150.0',
      extensions: this.extensions,
      bundledExtensions: [],
    };
  }
}

let browser: Browser;
let tempDir: string;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
});

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'cut-studio-scene-api-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe('monaco code extraction', () => {
  it('infers top-level symbols even when includeText is false, and respects includeSymbols: false', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    try {
      await page.setContent(`
        <style>
          .monaco-editor { position: fixed; left: 40px; top: 40px; width: 600px; height: 200px; font-family: monospace; font-size: 14px; }
          .view-lines { position: relative; left: 40px; }
          .view-line { height: 20px; line-height: 20px; }
          .margin-view-overlays { position: absolute; left: 0; top: 0; width: 32px; }
          .line-numbers { height: 20px; line-height: 20px; }
        </style>
        <div class="monaco-editor">
          <div class="margin-view-overlays">
            <div class="line-numbers">1</div>
            <div class="line-numbers">2</div>
            <div class="line-numbers">3</div>
          </div>
          <div class="view-lines">
            <div class="view-line">export async function approveDeploy() {</div>
            <div class="view-line">  return true;</div>
            <div class="view-line">}</div>
          </div>
        </div>
      `);

      const redacted = await extractMonacoCodeMap(page, {
        file: 'src/deploy.ts',
        includeText: false,
      });

      expect(redacted?.mode).toBe('static');
      if (redacted?.mode === 'static') {
        expect(redacted.lines.map(line => line.text)).toEqual([undefined, undefined, undefined]);
        expect(redacted.symbols).toEqual([
          { name: 'approveDeploy', kind: 'function', startLine: 1, endLine: 3 },
        ]);
      }

      const noSymbols = await extractMonacoCodeMap(page, {
        file: 'src/deploy.ts',
        includeText: false,
        includeSymbols: false,
      });

      expect(noSymbols?.mode).toBe('static');
      if (noSymbols?.mode === 'static') {
        expect(noSymbols.lines.map(line => line.text)).toEqual([undefined, undefined, undefined]);
        expect(noSymbols.symbols).toEqual([]);
      }
    } finally {
      await page.close();
    }
  });

  it('accepts panes as an ergonomic alias for paneNames in multi-pane mode', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    try {
      await page.setContent(`
        <style>
          .monaco-editor { position: fixed; top: 40px; width: 500px; height: 200px; font-family: monospace; }
          .left { left: 40px; }
          .right { left: 600px; }
          .view-line { height: 20px; }
        </style>
        <div class="monaco-editor left"><div class="view-lines"><div class="view-line">export const a = 1;</div></div></div>
        <div class="monaco-editor right"><div class="view-lines"><div class="view-line">export const b = 2;</div></div></div>
      `);

      const map = await extractMonacoCodeMap(page, { panes: ['before', 'after'] });
      expect(map?.mode).toBe('multi');
      if (map?.mode === 'multi') {
        expect(Object.keys(map.panes)).toEqual(['before', 'after']);
      }
    } finally {
      await page.close();
    }
  });
});

describe('samplePageBounds & VS Code geometric editor regions', () => {
  it('applies precedence extraBounds < [data-cut-region] < explicit selectors and honors disabledRegions', async () => {
    const page = await browser.newPage({ viewport: { width: 1000, height: 500 } });
    try {
      await page.setContent(`
        <div data-cut-region="shared" style="position:fixed;left:100px;top:0;width:100px;height:50px"></div>
        <div id="override" style="position:fixed;left:300px;top:0;width:100px;height:50px"></div>
        <div data-cut-region="disabled-one" style="position:fixed;left:0;top:100px;width:100px;height:50px"></div>
      `);

      const sample = await samplePageBounds(page, {
        selectors: { shared: '#override' },
        dataRegions: true,
        extraBounds: () => ({
          shared: { x: 0.01, y: 0, width: 0.05, height: 0.1 },
          'host-only': { x: 0.5, y: 0.5, width: 0.2, height: 0.2 },
        }),
        disabledRegions: new Set(['disabled-one']),
      });

      expect(sample.boxes.shared?.x).toBeCloseTo(0.3, 2);
      expect(sample.boxes['host-only']?.x).toBeCloseTo(0.5, 2);
      expect(sample.boxes['disabled-one']).toBeUndefined();
    } finally {
      await page.close();
    }
  });

  it('resolves horizontal and vertical 2-pane VS Code editor groups geometrically', async () => {
    const page = await browser.newPage({ viewport: { width: 1000, height: 600 } });
    try {
      await page.setContent(`
        <div class="part editor">
          <div class="editor-group-container" style="position:fixed;left:500px;top:0;width:500px;height:600px"></div>
          <div class="editor-group-container" style="position:fixed;left:0;top:0;width:500px;height:600px"></div>
        </div>
      `);
      const horizontal = await sampleVscodeEditorGroupBounds(page);
      expect(horizontal['editor-left']?.x).toBeCloseTo(0, 2);
      expect(horizontal['editor-right']?.x).toBeCloseTo(0.5, 2);
      expect(horizontal['editor-top']).toBeUndefined();

      await page.setContent(`
        <div class="part editor">
          <div class="editor-group-container" style="position:fixed;left:0;top:300px;width:1000px;height:300px"></div>
          <div class="editor-group-container" style="position:fixed;left:0;top:0;width:1000px;height:300px"></div>
        </div>
      `);
      const vertical = await sampleVscodeEditorGroupBounds(page);
      expect(vertical['editor-top']?.y).toBeCloseTo(0, 2);
      expect(vertical['editor-bottom']?.y).toBeCloseTo(0.5, 2);
      expect(vertical['editor-left']).toBeUndefined();
    } finally {
      await page.close();
    }
  });
});

describe('web.scene, pacing modifiers, and capabilities', () => {
  it('supports target helpers, enabled waiting, idle compression, and coalesced realtime beats', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    try {
      await page.setContent(`
        <main data-cut-region="workspace">
          <button id="run">Run checks</button>
          <button id="approve" disabled>Approve release</button>
          <p id="status" hidden>Published</p>
        </main>
        <script>
          document.getElementById('run').addEventListener('click', () => {
            setTimeout(() => {
              document.getElementById('approve').disabled = false;
            }, 60);
          });
          document.getElementById('approve').addEventListener('click', () => {
            document.getElementById('status').hidden = false;
          });
        </script>
      `);

      const scene = web.scene({
        regions: {
          controls: 'main',
        },
        async run({ button, text, region, click, idle, realtime, mark }) {
          const approve = button('Approve release');
          await click(button('Run checks'));
          await idle('verification').waitFor(approve, 'enabled');

          const approval = realtime('approval');
          await approval.hold(20);
          await approval.click(approve);
          await approval.waitFor(text('Published'));
          await approval.hold(20);

          // Dynamic data-cut-region target still resolves via region()
          expect(await region('workspace').isVisible()).toBe(true);
          expect(await region('controls').isVisible()).toBe(true);
          mark('published', 'Published');
        },
      });

      const config = defineConfig({
        root: join(tempDir, 'takes'),
        scenes: { approval: scene },
      });

      const pin = await runScene(config, 'approval', {
        configDir: tempDir,
        overrides: {
          page,
          host: new ClockCaptureHost(),
          encoder: fakeEncoder,
        },
      });

      const { take } = await loadTakeFromRoot(join(tempDir, 'takes'), pin);
      const kinds = take.events.map(event => event.kind);

      // Click Run checks -> wait-start/wait-end -> ONE coalesced protect-start/press/protect-end -> marker
      expect(kinds).toEqual([
        'press',
        'wait-start',
        'wait-end',
        'protect-start',
        'press',
        'protect-end',
        'marker',
      ]);

      const waitStart = take.events.find(event => event.kind === 'wait-start');
      const protectStarts = take.events.filter(event => event.kind === 'protect-start');
      expect(waitStart && 'reason' in waitStart ? waitStart.reason : undefined).toBe('verification');
      expect(protectStarts).toHaveLength(1);
      expect(protectStarts[0] && 'reason' in protectStarts[0] ? protectStarts[0].reason : undefined).toBe('approval');
    } finally {
      await page.close();
    }
  });

  it('rejects click/mark inside idle() and rejects nested pacing scopes', async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent('<button>Go</button>');

      const clickInsideIdle = web.scene({
        async run({ button, click, idle }) {
          await idle('bad').run(async () => {
            await click(button('Go'));
          });
        },
      });

      const nestedPace = web.scene({
        async run({ idle, realtime }) {
          await realtime('outer').run(async () => {
            await idle('inner').run(async () => {});
          });
        },
      });

      const config = defineConfig({
        root: join(tempDir, 'takes'),
        scenes: { clickInsideIdle, nestedPace },
      });

      await expect(
        runScene(config, 'clickInsideIdle', {
          configDir: tempDir,
          overrides: { page, host: new ClockCaptureHost(), encoder: fakeEncoder },
        }),
      ).rejects.toThrow(/Cannot call click\(\) inside idle\("bad"\)/);

      await expect(
        runScene(config, 'nestedPace', {
          configDir: tempDir,
          overrides: { page, host: new ClockCaptureHost(), encoder: fakeEncoder },
        }),
      ).rejects.toThrow(/Cannot nest idle\("inner"\) inside active realtime\("outer"\)/);
    } finally {
      await page.close();
    }
  });

  it('composes capabilities (regions, preflight, metadata, typed helpers) and rejects duplicate helper keys', async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.setContent('<div class="banner">Ready</div><button>Ping</button>');
      let preflightRan = false;

      const bannerCap = defineCapability({
        name: 'banner',
        regions: { banner: '.banner' },
        async preflight({ page: p }) {
          await p.locator('.banner').waitFor();
          preflightRan = true;
        },
        metadata: () => ({ bannerMode: 'live' }),
        setup({ page: p }) {
          return {
            banner: {
              readText: () => p.locator('.banner').innerText(),
            },
          };
        },
      });

      const scene = web.scene({
        use: [bannerCap],
        async run({ banner, region, mark }) {
          expect(await banner.readText()).toBe('Ready');
          expect(await region('banner').innerText()).toBe('Ready');
          mark('checked');
        },
      });

      const duplicate = web.scene({
        use: [
          bannerCap,
          defineCapability({
            name: 'banner-dup',
            setup: () => ({ banner: {} }),
          }),
        ],
        async run() {},
      });

      const config = defineConfig({
        root: join(tempDir, 'takes'),
        scenes: { ok: scene, duplicate },
      });

      const pin = await runScene(config, 'ok', {
        configDir: tempDir,
        overrides: { page, host: new ClockCaptureHost(), encoder: fakeEncoder },
      });

      expect(preflightRan).toBe(true);
      const { take } = await loadTakeFromRoot(join(tempDir, 'takes'), pin);
      expect(take.provenance.metadata).toEqual({ bannerMode: 'live' });

      await expect(
        runScene(config, 'duplicate', {
          configDir: tempDir,
          overrides: { page, host: new ClockCaptureHost(), encoder: fakeEncoder },
        }),
      ).rejects.toThrow(/duplicate run helper "banner"/);
    } finally {
      await page.close();
    }
  });

  it('supports web.snapshot with monaco() and prepare', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    try {
      await page.setContent(`
        <div data-cut-region="card" style="position:fixed;left:20px;top:20px;width:300px;height:120px">Snapshot</div>
      `);

      let prepared = false;
      const snap = web.snapshot({
        durationMs: 4000,
        regions: regions.only({ card: '[data-cut-region="card"]' }),
        code: monaco(),
        async prepare({ region, waitFor }) {
          await waitFor(region('card'));
          // @ts-expect-error regions.only restricts region() to declared keys
          void (() => region('unknown'));
          prepared = true;
        },
      });

      const config = defineConfig({
        root: join(tempDir, 'takes'),
        scenes: { snap },
      });

      const pin = await runScene(config, 'snap', {
        configDir: tempDir,
        overrides: { page },
      });

      expect(prepared).toBe(true);
      const { take } = await loadTakeFromRoot(join(tempDir, 'takes'), pin);
      expect(take.media.kind).toBe('still');
      if (take.media.kind === 'still') {
        expect(take.media.durationMs).toBe(4000);
      }
      expect(take.bounds[0]?.boxes.card).toBeDefined();
    } finally {
      await page.close();
    }
  });
});

describe('vscode.scene and copilotChat capability', () => {
  it('runs a VS Code scene with built-in regions and composable copilotChat turn flow', async () => {
    const workspace = join(tempDir, 'workspace');
    await mkdir(workspace, { recursive: true });

    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    try {
      await page.setContent(`
        <div class="monaco-workbench">
          <div class="part editor" style="position:fixed;left:0;top:0;width:800px;height:720px">
            <div class="editor-group-container active" style="position:fixed;left:0;top:0;width:400px;height:720px">Left</div>
            <div class="editor-group-container" style="position:fixed;left:400px;top:0;width:400px;height:720px">Right</div>
          </div>
          <div class="interactive-session" style="position:fixed;left:800px;top:0;width:480px;height:720px">
            <div id="responses"></div>
            <div class="interactive-input-part" style="position:fixed;left:800px;top:600px;width:480px;height:120px">
              <span aria-label="Models, GPT-5">GPT-5</span>
              <span aria-label="Default Permissions">Manual</span>
              <div class="monaco-editor" style="width:400px;height:40px"><textarea style="width:400px;height:40px"></textarea></div>
            </div>
          </div>
        </div>
        <script>
          const input = document.querySelector('.interactive-input-part .monaco-editor textarea');
          input.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter') return;
            event.preventDefault();
            const res = document.createElement('div');
            res.className = 'interactive-response';
            res.innerHTML =
              '<div class="chat-tool-invocation-part">' +
              '  <div class="chat-confirmation-widget2">' +
              '    <span>Run deploy tool?</span>' +
              '    <button type="button" id="allow-btn">Allow</button>' +
              '  </div>' +
              '</div>' +
              '<p>Approval gate confirmed and ready for rollout across all environments.</p>';
            document.getElementById('responses').appendChild(res);
            res.querySelector('#allow-btn').addEventListener('click', () => {
              res.querySelector('.chat-confirmation-widget2').style.display = 'none';
            });
          });
        </script>
      `);

      const stageHost = new PageStageHost(page);
      const stageDef = defineVscodeStage({
        storageRoot: './stage-storage',
        profiles: { demo: { defaultPort: 9333 } },
      });

      const stage = stageDef.create({ configDir: tempDir, host: stageHost });
      await stage.open('demo', workspace);

      const chatScene = vscode.scene({
        profile: 'demo',
        use: [copilotChat({ modelLabel: 'GPT-5' })],
        regions: {
          sidebar: false,
        },
        async preflight({ region, waitFor }) {
          await waitFor(region('editor-left'));
          await waitFor(region('editor-right'));
          await waitFor(region('chat-input'));
          // @ts-expect-error disabled built-in region is removed from RegionId
          void (() => region('sidebar'));
        },
        async run({ chat, idle, realtime, mark }) {
          const turn = await chat.submit('Explain the approval gate');
          const confirmation = await idle('tool').run(() =>
            turn.waitForConfirmation({ match: /deploy tool/i }),
          );
          await realtime('approval').run(() => confirmation.allow());

          const response = await idle('response').run(() =>
            turn.waitForResponse({ expectText: /Approval gate/i, settleMs: 100 }),
          );
          expect(response.text).toContain('Approval gate confirmed');
          mark('done', 'Done');
        },
      });

      const config = defineConfig({
        root: join(tempDir, 'takes'),
        stage: stageDef,
        scenes: { 'explain-approval': chatScene },
      });

      const pin = await runScene(config, 'explain-approval', {
        configDir: tempDir,
        overrides: {
          stageHost,
          host: new ClockCaptureHost(),
          encoder: fakeEncoder,
        },
      });

      const { take } = await loadTakeFromRoot(join(tempDir, 'takes'), pin);
      expect(take.provenance.metadata?.vscode).toEqual({
        vscodeVersion: '1.150.0',
        copilotVersion: '0.32.0',
      });
      expect(take.events.map(event => event.kind)).toEqual([
        'press',
        'marker',
        'wait-start',
        'wait-end',
        'protect-start',
        'press',
        'protect-end',
        'wait-start',
        'wait-end',
        'marker',
      ]);
    } finally {
      await page.close();
    }
  });
});
