import './browser-validation.ts';
import { StudioProjectSchema } from '../core/index.ts';
import { setupKeymap } from './keymap.ts';
import { setupPersistence } from './state/persistence.ts';
import { StudioStore } from './state/store.ts';
import { mountStage } from './stage/stage.ts';
import { mountFilmstrip } from './views/filmstrip.ts';
import { mountHeader } from './views/header.ts';
import { mountInspector } from './views/inspector.ts';
import { mountMediaBin } from './views/media-bin.ts';
import { mountLanes } from './views/rail/lanes.ts';
import { mountRuler } from './views/rail/ruler.ts';
import { mountTransport } from './views/transport.ts';

const response = await fetch('/api/project');
const revision = response.headers.get('etag')?.replace(/^"|"$/g, '') ?? '';
const project = StudioProjectSchema.parse(await response.json());

const store = new StudioStore(project, revision);
const persistence = setupPersistence(store);

const header = mountHeader(store, persistence);
const filmstrip = mountFilmstrip(store);
const mediaBin = mountMediaBin(store, filmstrip.dragSource);
const transport = mountTransport(store);
const ruler = mountRuler(store);
const lanes = mountLanes(store);
const inspector = mountInspector(store);
const stage = mountStage(store);

setupKeymap({
  store,
  scrub: ruler.scrub,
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
  lanes.update(derived);
  inspector.update(derived);
  stage.update(derived);
}

store.subscribe(render);
render();
