declare module '*?raw' {
  const content: string;
  export default content;
}

declare module '*?inline' {
  const content: string;
  export default content;
}

declare module '*?url' {
  const url: string;
  export default url;
}

interface TypebookThemeApi {
  current(): 'os' | 'light' | 'dark';
  resolved(): 'light' | 'dark';
  set(theme: 'os' | 'light' | 'dark'): void;
  subscribe(listener: (resolved: 'light' | 'dark', current: 'os' | 'light' | 'dark') => void): () => void;
}

interface TypebookJsonElement extends HTMLElement {
  value: unknown;
  label: string | null;
  identity: string | null;
}

interface HTMLElementTagNameMap {
  'typebook-json': TypebookJsonElement;
}

interface Window {
  typebook?: {
    readonly theme: TypebookThemeApi;
    readonly ready: Promise<void>;
  };
}
