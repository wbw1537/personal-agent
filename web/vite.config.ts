import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  resolve: { dedupe: ['@a2ui/web_core'] },
  server: {
    fs: { allow: [
      fileURLToPath(new URL('.', import.meta.url)),
      fileURLToPath(new URL('../src/turn-images.ts', import.meta.url)),
      fileURLToPath(new URL('../src/turn-files.ts', import.meta.url)),
      fileURLToPath(new URL('../packages/a2ui-kit', import.meta.url)),
    ] },
  },
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
  },
});
