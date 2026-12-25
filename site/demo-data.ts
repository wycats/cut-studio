import {
  initCore,
  parseCut,
  parseTakeFiles,
  summarizeTakeManifest,
  type CutManifest,
  type Take,
  type TakeSummary,
} from '../src/core/index.ts';

export interface MediaManifestEntry {
  readonly file: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly localPath: string;
  readonly blobUrl?: string;
}

export type MediaManifest = Readonly<Record<string, MediaManifestEntry>>;

export interface DemoBundle {
  readonly name: string;
  readonly defaultCut: CutManifest;
  readonly takes: Readonly<Record<string, Take>>;
  readonly summaries: readonly TakeSummary[];
  readonly rawEventsJsonl: Readonly<Record<string, string>>;
  readonly mediaUrls: Readonly<Record<string, string>>;
}

export const DEMO_PINS = ['deploy-preview@demo', 'evidence-split@demo'] as const;

export function siteRootUrl(): URL {
  const current = import.meta.url;
  const marker = current.lastIndexOf('/_client/');
  if (marker >= 0) {
    return new URL(`${current.slice(0, marker)}/`);
  }
  return new URL('/', window.location.href);
}

export function resolveSitePath(relativePath: string): string {
  const clean = relativePath.replace(/^\/+/, '');
  return new URL(clean, siteRootUrl()).href;
}

function parseJsonl(text: string): unknown[] {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line) as unknown);
}

async function fetchText(path: string): Promise<string> {
  const response = await fetch(resolveSitePath(path));
  if (!response.ok) throw new Error(`Failed to fetch ${path} (${response.status})`);
  return response.text();
}

async function fetchOptionalJson(path: string): Promise<unknown | undefined> {
  const response = await fetch(resolveSitePath(path));
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Failed to fetch ${path} (${response.status})`);
  return response.json();
}

let cachedBundle: Promise<DemoBundle> | undefined;

export function loadDemoBundle(): Promise<DemoBundle> {
  cachedBundle ??= (async () => {
    const [, cutText, manifestText] = await Promise.all([
      initCore(resolveSitePath('_wasm/cut_studio_wasm_bg.wasm')),
      fetchText('_takes/demo-cut.json'),
      fetchText('_takes/media-manifest.json'),
    ]);

    const defaultCut = parseCut(JSON.parse(cutText));
    const mediaManifest = JSON.parse(manifestText) as MediaManifest;

    const takes: Record<string, Take> = {};
    const rawEventsJsonl: Record<string, string> = {};
    const summaries: TakeSummary[] = [];
    const mediaUrls: Record<string, string> = {};

    await Promise.all(
      DEMO_PINS.map(async pin => {
        const scene = pin.split('@')[0]!;
        const [takeText, eventsText, boundsText, code] = await Promise.all([
          fetchText(`_takes/${scene}/take.json`),
          fetchText(`_takes/${scene}/events.jsonl`),
          fetchText(`_takes/${scene}/bounds.jsonl`),
          fetchOptionalJson(`_takes/${scene}/code.json`),
        ]);

        const rawManifest = JSON.parse(takeText) as { provenance?: { recordedAt?: string } };
        const recordedAt = rawManifest.provenance?.recordedAt ?? new Date().toISOString();
        const take = parseTakeFiles({
          manifest: rawManifest,
          events: parseJsonl(eventsText),
          bounds: parseJsonl(boundsText),
          ...(code !== undefined ? { code } : {}),
          recordedAt,
        });

        takes[pin] = take;
        rawEventsJsonl[pin] = eventsText;
        summaries.push(summarizeTakeManifest(rawManifest, pin, scene, recordedAt));

        const entry = mediaManifest[pin];
        if (!entry) throw new Error(`Missing media manifest entry for ${pin}`);
        mediaUrls[pin] = entry.blobUrl ?? resolveSitePath(entry.localPath);
      }),
    );

    summaries.sort((a, b) => DEMO_PINS.indexOf(a.pin as typeof DEMO_PINS[number]) - DEMO_PINS.indexOf(b.pin as typeof DEMO_PINS[number]));

    return {
      name: 'site-demo',
      defaultCut,
      takes,
      summaries,
      rawEventsJsonl,
      mediaUrls,
    };
  })();

  return cachedBundle;
}
