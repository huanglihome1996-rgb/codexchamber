import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const bridgeRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(bridgeRoot, '..');

const TARGET_DIRS = {
  web: path.join(repoRoot, 'packages', 'web', 'build', 'codex-bridge'),
  electron: path.join(repoRoot, 'packages', 'electron', 'resources', 'codex-bridge'),
  vscode: path.join(repoRoot, 'packages', 'vscode', 'codex-bridge'),
};

const parseStageArgs = (argv) => {
  let target = 'web';
  let outDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target') target = argv[++i] || target;
    else if (arg.startsWith('--target=')) target = arg.slice('--target='.length);
    else if (arg === '--out') outDir = argv[++i] || null;
    else if (arg.startsWith('--out=')) outDir = arg.slice('--out='.length);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return { target, outDir };
};

const stageToDir = (destDir) => {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });

  for (const file of ['serve.mjs', 'DOCUMENTATION.md']) {
    const src = path.join(bridgeRoot, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(destDir, file));
  }

  for (const dir of ['lib', 'bin']) {
    const srcDir = path.join(bridgeRoot, dir);
    if (!fs.existsSync(srcDir)) continue;
    fs.cpSync(srcDir, path.join(destDir, dir), { recursive: true });
  }

  if (process.platform !== 'win32') {
    const posixShim = path.join(destDir, 'bin', 'codex-opencode');
    if (fs.existsSync(posixShim)) fs.chmodSync(posixShim, 0o755);
  }

  const probe = spawnSync(process.execPath, [path.join(destDir, 'serve.mjs'), '--version'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (probe.status !== 0 || !/^2\.\d+\.\d+$/.test(probe.stdout.trim())) {
    throw new Error(`Staged codex-bridge failed --version check at ${destDir}: ${probe.stderr || probe.stdout}`);
  }
  console.log(`[codex-bridge] staged ${destDir} (compat v${probe.stdout.trim()})`);
};

const { target, outDir } = parseStageArgs(process.argv.slice(2));
if (outDir) {
  stageToDir(path.resolve(outDir));
} else if (target === 'all') {
  for (const dir of Object.values(TARGET_DIRS)) stageToDir(dir);
} else if (TARGET_DIRS[target]) {
  stageToDir(TARGET_DIRS[target]);
} else {
  throw new Error(`Unknown --target: ${target}. Expected web, electron, vscode, or all.`);
}
