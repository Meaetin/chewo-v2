import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import postcss from 'postcss';
import tailwindcss from '@tailwindcss/postcss';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const src = path.join(root, 'src');
const dist = path.join(root, 'dist');
await mkdir(dist, { recursive: true });

await Promise.all([
  build({ entryPoints: [path.join(root, 'electron/main.ts')], outfile: path.join(dist, 'main.cjs'), bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron', 'node-pty'] }),
  build({ entryPoints: [path.join(root, 'electron/preload.ts')], outfile: path.join(dist, 'preload.cjs'), bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'] }),
  build({ entryPoints: [path.join(src, 'main.tsx')], outfile: path.join(dist, 'renderer.js'), bundle: true, platform: 'browser', format: 'esm', target: 'es2022', minify: true, alias: { '@': src }, loader: { '.svg': 'dataurl' } }),
]);

const componentsSource = path.join(src, 'components.css');
const components = await postcss([tailwindcss()]).process(await readFile(componentsSource, 'utf8'), { from: componentsSource });
const styles = await Promise.all(['workstation.css', 'theme.css', 'scenarios.css', 'desktop.css', 'paper-chat.css', 'composer.css'].map(name => readFile(path.join(src, 'styles', name), 'utf8')));
const terminalStyles = await readFile(path.join(root, 'node_modules/@xterm/xterm/css/xterm.css'), 'utf8');
await writeFile(path.join(dist, 'renderer.css'), `${terminalStyles}\n${styles[0]}\n${components.css}\n${styles.slice(1).join('\n')}\n`);
await writeFile(path.join(dist, 'index.html'), await readFile(path.join(root, 'index.html')));
const fonts = path.join(dist, 'fonts');
await mkdir(fonts, { recursive: true });
await Promise.all(['InterVariable.woff2', 'Inter-LICENSE.txt', 'IBMPlexMono-Regular.woff2', 'IBM-Plex-LICENSE.txt']
  .map(name => copyFile(path.join(root, 'assets', 'fonts', name), path.join(fonts, name))));
const roles = ['orchestrator', 'product-ux', 'web', 'reviewer', 'backend', 'qa'];
await mkdir(path.join(dist, 'roles'), { recursive: true });
await Promise.all(roles.map(role => copyFile(path.join(root, '..', 'agents', role, 'AGENTS.md'), path.join(dist, 'roles', `${role}.md`))));
process.stdout.write('Built Agent Workstation desktop shell.\n');
