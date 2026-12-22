#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const name = 'agent-native-bridge';
const legacyName = 'agy-native-bridge';
const displayName = 'Agent指挥中心';
const source = fileURLToPath(new URL('../', import.meta.url));
const files = ['plugin.json', 'README.md', 'package.json', 'package-lock.json', 'logo.svg', 'mcp_config.json', 'hooks.json',
  'scripts/doctor.ps1', 'scripts/install-codex-hook.ps1', 'scripts/101-turn-watcher.mjs', 'scripts/101-local-relay.mjs',
  'scripts/start-dashboard.ps1', 'scripts/cage-origin-mcp.sh', 'scripts/wsl-origin-mcp.sh', 'scripts/pair-dsh.mjs',
  'bin/install.mjs', 'bin/dashboard.mjs'];
const trees = ['src', 'skills', 'sidecars', 'configs', 'docs'];
const installArgs = ['install', '--ignore-scripts', '--omit=dev', '--omit=optional', '--no-audit', '--no-fund', '--update-notifier=false'];
const usage = '用法: agent-native-bridge [--dir <path>] [--dry-run] [--skip-npm] [--uninstall] [--help|-h]';

function parseArgs(args) {
  const options = {};
  const flags = { '--dry-run': 'dryRun', '--skip-npm': 'skipNpm', '--uninstall': 'uninstall', '--help': 'help', '-h': 'help' };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--dir') {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error('--dir 需要指定安装目录。');
      options.directory = value;
    } else if (Object.hasOwn(flags, arg)) options[flags[arg]] = true;
    else throw new Error('参数无效。' + usage);
  }
  return options;
}

async function statOrMissing(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

async function canonical(file) {
  const stat = await statOrMissing(file);
  if (stat) return realpath(file);
  const parent = path.dirname(file);
  if (parent === file) throw new Error('安装路径所在的盘符不可用。');
  return path.join(await canonical(parent), path.basename(file));
}

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

async function requireDedicatedDirectory(directory) {
  const stat = await statOrMissing(directory);
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('插件目录必须是普通目录。');
  if ((await readdir(directory)).length === 0) return false;
  const manifestFile = path.join(directory, 'plugin.json');
  const manifest = await statOrMissing(manifestFile);
  if (manifest?.isFile()) {
    try { if (JSON.parse(await readFile(manifestFile, 'utf8')).name === name) return true; }
    catch { /* fail closed on an unrelated directory */ }
  }
  throw new Error('该非空目录未识别为 ' + displayName + ' 的安装目录。');
}

async function* treeFiles(relative) {
  for (const entry of await readdir(path.join(source, relative), { withFileTypes: true })) {
    const name = path.join(relative, entry.name);
    if (entry.isDirectory()) yield* treeFiles(name);
    if (entry.isFile()) yield name;
  }
}

async function migrateState(config) {
  const next = path.join(config, name);
  const legacy = path.join(config, legacyName);
  if (await statOrMissing(next) || !(await statOrMissing(legacy))?.isDirectory()) return;
  const files = [];
  for (const file of ['config.json', 'prefs.json', 'preferences.json']) {
    if ((await statOrMissing(path.join(legacy, file)))?.isFile()) files.push(file);
  }
  if (!files.length) return;
  try { await mkdir(next, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') return; throw error; }
  for (const file of files) {
    await copyFile(path.join(legacy, file), path.join(next, file), constants.COPYFILE_EXCL);
  }
  console.log('已复制旧指挥中心的配置和偏好到 ' + next + '。');
}

function installNpm(directory) {
  const options = { cwd: directory, stdio: 'inherit', windowsHide: true };
  const npm = process.env.npm_execpath;
  const result = npm && /\.[cm]?js$/i.test(npm)
    ? spawnSync(process.execPath, [npm, ...installArgs], options)
    : process.platform === 'win32'
      ? spawnSync('npm.cmd ' + installArgs.join(' '), { ...options, shell: true })
      : spawnSync('npm', installArgs, options);
  if (result.status !== 0) throw new Error('插件依赖安装失败。');
}

async function run(args, env) {
  const options = parseArgs(args);
  if (options.help) { console.log(usage); return; }
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) throw new Error('需要 Node.js 22.13 或更高版本。');

  const home = env.USERPROFILE || homedir();
  const config = path.join(home, '.gemini', 'config');
  const requested = path.resolve(options.directory ?? env.ANTIGRAVITY_PLUGIN_DIR ?? path.join(config, 'plugins', name));
  if ((await statOrMissing(requested))?.isSymbolicLink()) throw new Error('插件目录必须是普通目录。');
  const directory = await canonical(requested);
  const protectedPaths = [source, path.join(config, name), path.join(config, legacyName),
    path.join(config, 'plugins', legacyName), env.AGENT_NATIVE_BRIDGE_HOME, env.AGY_NATIVE_BRIDGE_HOME].filter(Boolean);
  for (const protectedPath of protectedPaths) {
    const absolute = await canonical(path.resolve(protectedPath));
    if (inside(directory, absolute) || inside(absolute, directory)) throw new Error('插件路径与源码或用户配置目录重叠。');
  }
  const installed = await requireDedicatedDirectory(directory);
  if (options.uninstall) {
    if (installed && !options.dryRun) await rm(directory, { recursive: true });
    console.log(options.dryRun ? '预览卸载 ' + displayName + ': ' + directory
      : installed ? displayName + '已卸载。' : '未找到已安装的 ' + displayName + '。');
    return;
  }

  // npm tarballs omit package-lock.json; a source checkout still supplies it.
  const hasLockfile = await statOrMissing(path.join(source, 'package-lock.json'));
  const selected = files.filter(file => file !== 'package-lock.json' || hasLockfile);
  for (const tree of trees) for await (const file of treeFiles(tree)) selected.push(file);
  if (options.dryRun) {
    console.log('预览安装 ' + displayName + ': ' + directory);
    for (const file of selected) console.log('  ' + file);
    return;
  }
  const dependencyPath = path.join(directory, 'node_modules');
  if (!options.skipNpm && (await statOrMissing(dependencyPath))?.isSymbolicLink()) {
    throw new Error('插件依赖目录必须是普通目录。');
  }
  for (const relative of selected) {
    const file = path.join(directory, relative);
    const parent = path.dirname(file);
    if (!inside(directory, await canonical(parent))) throw new Error('插件文件路径指向安装目录以外。');
  }
  for (const relative of selected) {
    const file = path.join(directory, relative);
    await mkdir(path.dirname(file), { recursive: true });
    const temporary = path.join(path.dirname(file), '.install-' + randomUUID());
    try {
      await copyFile(path.join(source, relative), temporary);
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  if (!options.skipNpm) installNpm(directory);
  await migrateState(config);
  console.log(displayName + '已同步到 ' + directory + '。');
}

try { await run(process.argv.slice(2), process.env); }
catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
