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
const names = provider ? ['provider-live'] : workflow ? ['workflow-live'] : ['core.test', 'agent-activity.test', 'assistant-message.test', 'composer-commands.test', 'project-reference.test', 'publish-workflow.test', 'project-commands.test', 'workflow-edits.test'];
const outputs = names.map((name) => path.join(dist, `${name}.mjs`));
await build({ entryPoints: names.map((name) => path.join(root, `tests/${name}.ts`)), outdir: dist, outExtension: { '.js': '.mjs' }, bundle: true, platform: 'node', format: 'esm', target: 'node22', external: ['react', 'react-dom/server'] });
const result = spawnSync(process.execPath, (provider || workflow) ? [...outputs, ...process.argv.slice(2)] : ['--test', ...outputs], { stdio: 'inherit', cwd: root });
process.exit(result.status ?? 1);
