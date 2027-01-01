// Compile and run a subset of tests: npm run test:one -- purifier
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
const root = resolve(import.meta.dirname, '..');
const pattern = process.argv[2] ?? '';
const out = mkdtempSync(join(root, '.test-build-'));
const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });
let code = 1;
try {
  const files = walk(join(root, 'test')).filter((f) => f.endsWith('.test.ts') && f.includes(pattern));
  if (!files.length) { console.error(`No tests match "${pattern}"`); process.exit(1); }
  const tsc = spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), ...files, '--outDir', out, '--rootDir', root,
    '--target', 'ES2022', '--lib', 'ES2022', '--module', 'nodenext', '--moduleResolution', 'nodenext', '--types', 'node',
    '--strict', '--noImplicitOverride', '--esModuleInterop', '--skipLibCheck', '--inlineSourceMap'], { stdio: 'inherit', cwd: root });
  const tests = walk(out).filter((f) => f.endsWith('.test.js'));
  const run = spawnSync(process.execPath, ['--test', ...process.argv.slice(3), ...tests], { stdio: 'inherit', cwd: root, env: { ...process.env, TZ: 'UTC', PLUGIN_ROOT: root } });
  code = tsc.status || run.status || 0;
} finally { rmSync(out, { recursive: true, force: true }); }
process.exit(code);
