import { httpStudioClient, type StudioClient } from './client.ts';
import { initCore } from '../core/index.ts';
import { setStudioDomRoot, type StudioDomRoot } from './dom.ts';
import { setupKeymap } from './keymap.ts';
import { setupPersistence } from './state/persistence.ts';
import { StudioStore } from './state/store.ts';
import { mountStage } from './stage/stage.ts';
import { mountFilmstrip } from './views/filmstrip.ts';
import { mountHeader } from './views/header.ts';
import { mountInspector } from './views/inspector.ts';
import { mountMediaBin } from './views/media-bin.ts';
import { mountFootage } from './views/rail/footage.ts';
import { mountLanes } from './views/rail/lanes.ts';
import { mountRuler } from './views/rail/ruler.ts';
import { mountTransport } from './views/transport.ts';

export interface MountedStudio {
  readonly store: StudioStore;
  dispose(): void;
}

export interface MountStudioOptions {
  readonly client: StudioClient;
  readonly root: StudioDomRoot;
  readonly wasmUrl?: string | URL;
}

export interface MountShadowStudioOptions {
  readonly container: HTMLElement;
  readonly client: StudioClient;
  readonly html: string;
  readonly css: string;
  readonly wasmUrl?: string | URL;
}

export function extractBodyMarkup(html: string): string {
  const match = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  return match?.[1] ?? html;
}

export async function mountStudio({ client, root, wasmUrl }: MountStudioOptions): Promise<MountedStudio> {
  await initCore(wasmUrl);
  setStudioDomRoot(root);

  const loaded = await client.loadProject();
  if (loaded === 'not-modified') {
    throw new Error('Initial project load returned not-modified');
  }

  const store = new StudioStore(loaded.project, loaded.revision);
  const persistence = setupPersistence(store, client);

  const header = mountHeader(store, persistence);
  const filmstrip = mountFilmstrip(store, client.mediaUrl);
  const mediaBin = mountMediaBin(store, filmstrip.dragSource, client);
  const transport = mountTransport(store);
  const ruler = mountRuler(store);
  const stage = mountStage(store, client.mediaUrl);
  const editCaption = () => stage.editText('caption');
  const footage = mountFootage(store, client.mediaUrl, () => stage.editText('chapter'));
  const lanes = mountLanes(store, editCaption);
  const inspector = mountInspector(store, stage.editText, stage.previewTarget);

  const stopKeymap = setupKeymap({
    root,
    store,
    scrub: ruler.scrub,
    dismissStage: stage.dismiss,
    editCaption,
    togglePlayback: transport.togglePlayback,
    removeFocusedClip: filmstrip.removeFocusedClip,
  });

  function render() {
    const derived = store.derived;
    header.update(derived);
    filmstrip.update(derived);
    mediaBin.update(derived);
    transport.update(derived);
    ruler.update(derived);
    footage.update(derived);
    lanes.update(derived);
    inspector.update(derived);
    stage.update(derived);
  }

  const unsubscribe = store.subscribe(render);
  render();

  return {
    store,
    dispose() {
      unsubscribe();
      stopKeymap();
      stage.dispose();
      ruler.dispose();
      footage.dispose();
      persistence.dispose();
      store.dispose();
    },
  };
}

export async function mountShadowStudio({
  container,
  client,
  html,
  css,
  wasmUrl,
}: MountShadowStudioOptions): Promise<MountedStudio> {
  const shadow = container.shadowRoot ?? container.attachShadow({ mode: 'open' });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  shadow.adoptedStyleSheets = [sheet];
  shadow.innerHTML = extractBodyMarkup(html);

  return mountStudio({ client, root: shadow, ...(wasmUrl !== undefined ? { wasmUrl } : {}) });
}

export { httpStudioClient, type StudioClient };
