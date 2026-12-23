import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bridgeRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(bridgeRoot, '..');
const noTest = process.argv.includes('--no-test');

const compareSemver = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
};

const readText = (relPath) => fs.readFileSync(path.join(repoRoot, relPath), 'utf8');

const collectMjs = (dir) => {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectMjs(full));
    else if (entry.isFile() && entry.name.endsWith('.mjs')) results.push(full);
  }
  return results;
};

let failures = 0;
const fail = (msg) => {
  failures += 1;
  console.error(`[FAIL] ${msg}`);
};

// 1. Check git remotes
const remotes = spawnSync('git', ['remote', '-v'], { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
if (remotes.status === 0) {
  const out = remotes.stdout || '';
  if (!out.includes('origin')) console.warn('[WARN] git remote "origin" not found');
  if (!out.includes('upstream')) console.warn('[WARN] git remote "upstream" not found');
}

// 2. Check OpenCode 2.x version compatibility
const mapperText = readText('codex-bridge/lib/protocol-mapper.mjs');
const compatText = readText('packages/web/server/lib/opencode/compatibility.ts');
const webPkg = JSON.parse(readText('packages/web/package.json'));

const bridgeVersion = /OPENCODE_COMPAT_VERSION\s*=\s*'([^']+)'/.exec(mapperText)?.[1];
const minVersion = /MINIMUM_OPENCODE_VERSION\s*=\s*'([^']+)'/.exec(compatText)?.[1];
const pinnedVersion = webPkg.devDependencies?.['@opencode/server'];

if (!bridgeVersion || !minVersion) {
  fail('Could not parse OPENCODE_COMPAT_VERSION or MINIMUM_OPENCODE_VERSION');
} else {
  if (compareSemver(bridgeVersion, minVersion) < 0) {
    fail(`codex-bridge OPENCODE_COMPAT_VERSION (${bridgeVersion}) is older than MINIMUM_OPENCODE_VERSION (${minVersion})`);
  }
  if (pinnedVersion && bridgeVersion !== pinnedVersion) {
    console.warn(`[WARN] OPENCODE_COMPAT_VERSION (${bridgeVersion}) differs from pinned @opencode/server (${pinnedVersion})`);
  }
  console.log(`[OK] Version compatibility: bridge=${bridgeVersion}, min=${minVersion}, pinned=${pinnedVersion ?? 'unknown'}`);
}

// 3. Verify 5 upstream hook markers
const hooks = [
  ['packages/web/server/lib/opencode/bundled-opencode-server.ts', 'resolveCodexBridgeServerDir'],
  ['packages/web/package.json', 'codex-bridge/scripts/stage.mjs'],
  ['packages/electron/scripts/electron-dev.mjs', 'codex-bridge'],
  ['packages/electron/package.json', 'codex-bridge'],
  ['packages/vscode/src/opencodeCliSettings.ts', 'codex-opencode'],
];
for (const [relPath, marker] of hooks) {
  if (!readText(relPath).includes(marker)) {
    fail(`Missing upstream hook "${marker}" in ${relPath}`);
  }
}
console.log(`[OK] All ${hooks.length} upstream hooks intact`);

// 4. Syntax check all .mjs files under codex-bridge
const mjsFiles = collectMjs(bridgeRoot);
for (const file of mjsFiles) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) {
    fail(`Syntax error in ${path.relative(repoRoot, file)}: ${res.stderr}`);
  }
}
console.log(`[OK] Syntax check passed for ${mjsFiles.length} .mjs files`);

// 5. Run codex-bridge test suite
if (!noTest) {
  const testDir = path.join(bridgeRoot, 'test');
  const testFiles = fs.readdirSync(testDir).filter((f) => f.endsWith('.test.mjs')).map((f) => path.join(testDir, f));
  const testRes = spawnSync(process.execPath, ['--test', ...testFiles], { stdio: 'inherit', windowsHide: true });
  if (testRes.status !== 0) {
    fail(`codex-bridge tests failed with exit code ${testRes.status}`);
  }
}

if (failures > 0) {
  console.error(`\nsync-check failed with ${failures} error(s).`);
  process.exit(1);
}
console.log('\n[OK] sync-check passed.');
