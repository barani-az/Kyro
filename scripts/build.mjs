import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';

/**
 * Bundle the Electron main process and preload (CommonJS), and copy the chat page next to them.
 *
 * src/shell/demo.ts (the demo-video recorder) is optional: if the file is absent the app still
 * builds, and only DEMO=1 mode fails, with a clear message.
 */
const optionalDemo = {
  name: 'optional-demo',
  setup(b) {
    b.onResolve({ filter: /^\.\/demo\.js$/ }, (args) => {
      if (existsSync(resolve(args.resolveDir, 'demo.ts'))) return null;
      return { path: 'demo-missing', namespace: 'optional-demo' };
    });
    b.onLoad({ filter: /.*/, namespace: 'optional-demo' }, () => ({
      contents: "export async function recordDemo() { throw new Error('The demo recorder (src/shell/demo.ts) is not in this checkout.'); }",
      loader: 'js',
    }));
  },
};

const common = { bundle: true, platform: 'node', target: 'node22', format: 'cjs', external: ['electron'], logLevel: 'info', plugins: [optionalDemo] };

await build({ ...common, entryPoints: ['src/shell/main.ts'], outfile: 'dist/main.cjs' });
await build({ ...common, entryPoints: ['src/shell/preload.ts'], outfile: 'dist/preload.cjs' });
await build({ ...common, entryPoints: ['src/shell/popup.ts'], outfile: 'dist/popup.cjs' });
await build({ ...common, entryPoints: ['src/shell/regionPreload.ts'], outfile: 'dist/region.cjs' });

mkdirSync('dist/renderer', { recursive: true });
cpSync('src/renderer/index.html', 'dist/renderer/index.html');
cpSync('src/renderer/popup.html', 'dist/renderer/popup.html');
cpSync('src/renderer/region.html', 'dist/renderer/region.html');
// The design's fonts (open licence), taken from their packages: only the Latin files the pages use.
mkdirSync('dist/renderer/fonts', { recursive: true });
for (const [pkg, weights] of [['inter', [400, 500, 600]], ['instrument-serif', [400]], ['ibm-plex-mono', [400, 500]]]) {
  for (const w of weights) {
    const file = `${pkg}-latin-${w}-normal.woff2`;
    cpSync(`node_modules/@fontsource/${pkg}/files/${file}`, `dist/renderer/fonts/${file}`);
  }
}
