import { z } from 'zod';

// Configure before constructing schemas: even Zod's JIT probe violates Studio's CSP.
z.config({ jitless: true });
