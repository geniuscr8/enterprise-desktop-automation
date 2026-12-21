import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  main: {
    build: {
      outDir: 'out/main',
      lib: { entry: resolve(__dirname, 'src/desktop/main.ts') },
      rollupOptions: {
        external: ['electron', 'electron-updater', 'playwright-core', 'ajv'],
      },
    },
    resolve: {
      alias: {
        '@core': resolve(__dirname, 'src/core'),
        '@shared': resolve(__dirname, 'src/shared'),
      },
    },
  },
  preload: {
    build: {
      outDir: 'out/preload',
      lib: {
        entry: resolve(__dirname, 'src/desktop/preload.ts'),
        formats: ['cjs'],
        fileName: 'preload.cjs',
      },
      rollupOptions: { external: ['electron'] },
    },
    resolve: {
      alias: { '@shared': resolve(__dirname, 'src/shared') },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/ui'),
    build: {
      outDir: 'out/renderer',
      rollupOptions: { input: resolve(__dirname, 'src/ui/index.html') },
    },
    resolve: {
      alias: {
        '@ui': resolve(__dirname, 'src/ui'),
        '@shared': resolve(__dirname, 'src/shared'),
      },
    },
    plugins: [react()],
  },
});
