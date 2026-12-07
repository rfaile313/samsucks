import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = path.join(root, 'build', 'app');
const dev = process.argv.includes('--dev');
const manifest = await readFile(path.join(root, 'app', 'config.xml'), 'utf8');
const version = manifest.match(/<widget\b[^>]*\bversion="([^"]+)"/)[1];
const host = dev ? process.env.DEV_HOST || '' : '';
const plexUrl = dev && process.env.DEV_SKIP_LOGIN === '1' ? process.env.PLEX_SERVER_URL || '' : '';

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
const source = path.join(root, 'app');
for (const name of ['config.xml', 'icon.png', 'index.html', 'css', 'img', 'fonts']) {
  await cp(path.join(source, name), path.join(out, name), { recursive: true });
}
await cp(path.join(source, 'js', 'startup.js'), path.join(out, 'startup.js'));

await build({
  absWorkingDir: root,
  stdin: {
    contents: 'import { boot } from "./app/js/app.js";\n' +
      (host ? 'import { startDevRemote } from "./app/js/dev/remote.js";\n' : '') +
      'boot();\n' + (host ? 'startDevRemote();\n' : ''),
    resolveDir: root,
    sourcefile: 'entry.js',
  },
  bundle: true,
  format: 'iife',
  target: 'chrome63',
  minify: !dev,
  legalComments: 'eof',
  outfile: path.join(out, 'samsucks.js'),
  define: {
    __SS_DEV__: JSON.stringify(dev),
    __SS_DEV_HOST__: JSON.stringify(host),
    __SS_DEV_PLEX_URL__: JSON.stringify(plexUrl),
    __SS_VERSION__: JSON.stringify(version),
  },
});
console.log('Built SamSUCKS ' + version + ' (' + (dev ? 'development' : 'release') + ') in build/app');
