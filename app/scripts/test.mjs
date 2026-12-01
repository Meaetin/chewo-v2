import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dist = path.join(root, 'dist', 'tests');
await mkdir(dist, { recursive: true });
const provider = process.argv.includes('--provider');
const workflow = process.argv.includes('--workflow');
const name = provider ? 'provider-live' : workflow ? 'workflow-live' : 'core.test';
const output = path.join(dist, `${name}.mjs`);
await build({ entryPoints: [path.join(root, `tests/${name}.ts`)], outfile: output, bundle: true, platform: 'node', format: 'esm', target: 'node22' });
const result = spawnSync(process.execPath, (provider || workflow) ? [output, ...process.argv.slice(2)] : ['--test', output], { stdio: 'inherit', cwd: root });
process.exit(result.status ?? 1);
