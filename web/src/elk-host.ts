// elkjs picks its standalone worker entry when document is undefined. Here it
// must use the synchronous in-process adapter inside *our* dedicated worker.
// beautiful-mermaid also saves and restores self, a read-only getter in Chrome.
if (typeof document === 'undefined') {
  Object.defineProperties(globalThis, {
    document: { value: null },
    self: { value: globalThis, writable: true },
  });
}
export {};
