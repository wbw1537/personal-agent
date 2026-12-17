import './elk-host.ts';
import { layoutMermaid } from './mermaid-layout.ts';

self.onmessage = ({ data }: MessageEvent<{ code: string; dark: boolean }>) => {
  try { self.postMessage(layoutMermaid(data.code, data.dark)); }
  catch { self.postMessage(''); }
};
