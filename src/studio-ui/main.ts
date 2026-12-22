import { httpStudioClient, mountStudio } from './mount.ts';

await mountStudio({ client: httpStudioClient, root: document });
