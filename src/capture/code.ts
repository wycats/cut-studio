import type { CodeMap } from '../core/index.ts';

export interface CodeObserver {
  observe(): Promise<CodeMap | undefined>;
}
