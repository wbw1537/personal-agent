import DOMPurify from 'dompurify';

// Serialize history layout jobs so a restored conversation cannot start
// dozens of 1.5 MB workers. A bad graph loses only its own job.
let tail = Promise.resolve();
let worker: Worker | undefined;
let idle: number;
export function renderMermaid(code: string, dark: boolean, signal: AbortSignal, done: (svg: string) => void) {
  tail = tail.then(() => new Promise<void>(resolve => {
    if (signal.aborted) return resolve();
    clearTimeout(idle);
    const finish = (svg = '') => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      if (worker) {
        worker.onmessage = worker.onerror = null;
        if (!svg) { worker.terminate(); worker = undefined; }
        else idle = window.setTimeout(() => { worker?.terminate(); worker = undefined; }, 15_000);
      }
      if (!signal.aborted) done(svg);
      resolve();
    };
    const abort = () => finish();
    const timeout = window.setTimeout(abort, 6000);
    signal.addEventListener('abort', abort, { once: true });
    try {
      worker ??= new Worker(new URL('./mermaid.worker.ts', import.meta.url), { type: 'module' });
      worker.onerror = abort;
      worker.onmessage = ({ data }: MessageEvent<string>) => {
        if (!data) return abort();
        const clean = DOMPurify.sanitize(data, {
          USE_PROFILES: { svg: true }, FORBID_TAGS: ['style','a','image','use','foreignObject','animate','set'],
          FORBID_ATTR: ['style','href','xlink:href'], RETURN_DOM_FRAGMENT: true,
        });
        const root = clean?.firstElementChild;
        if (!(root instanceof SVGSVGElement)) return abort();
        const svg = new XMLSerializer().serializeToString(root);
        if (/@import|url\((?!#[\w-]+\))/i.test(svg)) return abort();
        finish(svg);
      };
      worker.postMessage({ code, dark });
    } catch { abort(); }
  }));
}
