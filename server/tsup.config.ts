import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { index: 'src/index.ts', routingWorker: 'src/routing/routingWorker.ts' },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
  // @seapro/shared on ainult TS-lähtekood ilma build-sammuta — bundeldame sisse.
  noExternal: ['@seapro/shared'],
});
