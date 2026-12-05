import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

fs.mkdirSync(path.resolve('dist-electron'), { recursive: true });

await build({
  entryPoints: ['server.ts'],
  outfile: 'dist-electron/server.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  minify: true,
  external: ['vite', 'node:*', 'electron'],
  banner: {
    js: "import { createRequire as __razdCreateRequire } from 'node:module'; const require = __razdCreateRequire(import.meta.url);",
  },
});

fs.copyFileSync(path.resolve('electron/main.mjs'), path.resolve('dist-electron/main.mjs'));
console.log('Built dist-electron/server.mjs and dist-electron/main.mjs');
