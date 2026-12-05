import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

// Examples import 'trpc-contract' like user code; point it at the source.
export default defineConfig({
  resolve: {
    alias: {
      'trpc-contract/generate': fileURLToPath(
        new URL('./src/generate.ts', import.meta.url),
      ),
      'trpc-contract': fileURLToPath(
        new URL('./src/index.ts', import.meta.url),
      ),
    },
  },
});
