import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../bin/install.mjs', import.meta.url));
const fromRepo = file => readFile(new URL('../' + file, import.meta.url), 'utf8');

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'bridge-install-fixture-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:USERPROFILE|HOME|ANTIGRAVITY_PLUGIN_DIR|(?:AGENT|AGY)_NATIVE_BRIDGE_HOME|npm_execpath)$/i.test(key)));
  Object.assign(env, { USERPROFILE: root, HOME: root });
  const run = (args, extraEnv, entry = script) => spawnSync(process.execPath, [entry, ...args], {
    cwd: root, env: { ...env, ...extraEnv }, encoding: 'utf8', timeout: 10_000
  });
  return { root, run };
}

test('安装器注册 npx 命令，清单同步，帮助和 dry-run 不写目录', async t => {
  const { root, run } = await fixture(t);
  const target = path.join(root, 'target');
  const ignored = path.join(root, 'ignored');
  assert.match(await fromRepo('bin/install.mjs'), /^#!\/usr\/bin\/env node/);
  assert.equal(JSON.parse(await fromRepo('package.json')).bin['agent-native-bridge'], './bin/install.mjs');
  const help = run(['-h']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /\bagent-native-bridge\b/);
  assert.match(help.stdout, /--uninstall/);
  const dry = run(['--dir', target, '--dry-run'], { ANTIGRAVITY_PLUGIN_DIR: ignored });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.stdout.split(/\r?\n/)[0], '预览安装 Agent指挥中心: ' + path.join(await realpath(root), 'target'));
  const selections = new Set(dry.stdout.split(/\r?\n/).filter(line => line.startsWith('  ')).map(line => line.trim().replaceAll('\\', '/')));
  const ps = await fromRepo('scripts/install.ps1');
  assert.match(ps, /bin\/install\.mjs/);
  for (const file of ['src/mcp/server.mjs', 'src/mcp/supervisor.mjs', 'src/mcp/worker.mjs',
    'skills/native-bridge/SKILL.md', 'sidecars/native_bridge/entry.mjs',
    'configs/config.example.json', 'docs/LOCAL-RELAY.md']) assert.ok(selections.has(file));
  await assert.rejects(readFile(path.join(target, 'plugin.json')), { code: 'ENOENT' });
  assert.equal(run(['--dir']).status, 1);
});

test('首次安装复制旧配置和偏好，保留旧插件和运行时文件，重复安装不覆盖更新后的新配置', async t => {
  const { root, run } = await fixture(t);
  const gemini = path.join(root, '.gemini', 'config');
  const old = path.join(gemini, 'agy-native-bridge');
  const legacyPlugin = path.join(gemini, 'plugins', 'agy-native-bridge');
  const next = path.join(gemini, 'agent-native-bridge');
  await Promise.all([mkdir(old, { recursive: true }), mkdir(legacyPlugin, { recursive: true })]);
  const legacy = { 'config.json': '{"fixture":1}', 'prefs.json': '{"paused":true}', 'preferences.json': '{"old":true}',
    'sidecar-runtime.json': '{"port":12345}', 'win-codex-pipe.json': '{"endpoint":"old"}', 'state.json': '{"private":1}' };
  await Promise.all(Object.entries(legacy).map(([file, value]) => writeFile(path.join(old, file), value)));
  await writeFile(path.join(legacyPlugin, 'plugin.json'), '{"name":"agy-native-bridge"}');
  assert.equal(run(['--skip-npm', '--dry-run']).status, 0);
  await assert.rejects(readFile(path.join(next, 'config.json')), { code: 'ENOENT' });
  const installed = run(['--skip-npm']);
  assert.equal(installed.status, 0, installed.stderr);
  for (const file of ['config.json', 'prefs.json', 'preferences.json']) assert.equal(await readFile(path.join(next, file), 'utf8'), legacy[file]);
  for (const file of ['sidecar-runtime.json', 'win-codex-pipe.json', 'state.json']) {
    assert.equal(await readFile(path.join(old, file), 'utf8'), legacy[file]);
    await assert.rejects(readFile(path.join(next, file)), { code: 'ENOENT' });
  }
  await writeFile(path.join(next, 'config.json'), '{"fixture":2}');
  assert.equal(run(['--skip-npm']).status, 0);
  assert.equal(await readFile(path.join(next, 'config.json'), 'utf8'), '{"fixture":2}');
  assert.equal(run(['--dir', legacyPlugin, '--skip-npm']).status, 1);
  assert.equal(await readFile(path.join(legacyPlugin, 'plugin.json'), 'utf8'), '{"name":"agy-native-bridge"}');
});

test('安装和升级覆盖插件代码，卸载仅移除插件目录，保留用户配置和偏好', async t => {
  const { root, run } = await fixture(t);
  const config = path.join(root, '.gemini', 'config', 'agent-native-bridge');
  await mkdir(config, { recursive: true });
  await writeFile(path.join(config, 'prefs.json'), '{"fixture":true}');
  const destination = path.join(root, '.gemini', 'config', 'plugins', 'agent-native-bridge');
  const install = () => run(['--skip-npm']);
  const first = install();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^Agent指挥中心已同步到 /);
  await writeFile(path.join(destination, 'logo.svg'), 'old fixture');
  const upgraded = install();
  assert.equal(upgraded.status, 0, upgraded.stderr);
  assert.equal(await readFile(path.join(destination, 'logo.svg'), 'utf8'), await fromRepo('logo.svg'));
  assert.equal(run(['--uninstall', '--dry-run']).status, 0);
  assert.equal(JSON.parse(await readFile(path.join(destination, 'plugin.json'), 'utf8')).name, 'agent-native-bridge');
  const uninstalled = run(['--uninstall']);
  assert.equal(uninstalled.status, 0);
  assert.equal(uninstalled.stdout.trim(), 'Agent指挥中心已卸载。');
  await assert.rejects(readFile(path.join(destination, 'plugin.json')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(config, 'prefs.json'), 'utf8'), '{"fixture":true}');
  assert.equal(run(['--dir', config, '--skip-npm']).status, 1);
  assert.equal(run(['--dir', path.dirname(config), '--uninstall']).status, 1);
});

test('安装器可使用环境指定目录，离线 npm 替身收到生产依赖参数', async t => {
  const { root, run } = await fixture(t);
  const target = path.join(root, 'custom destination');
  const npm = path.join(root, 'npm-fixture.mjs');
  await writeFile(npm, "import { writeFileSync } from 'node:fs'; writeFileSync('npm-fixture.json', JSON.stringify(process.argv.slice(2)));");
  const result = run([], { ANTIGRAVITY_PLUGIN_DIR: target, npm_execpath: npm });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(await readFile(path.join(target, 'npm-fixture.json'), 'utf8')),
    ['install', '--ignore-scripts', '--omit=dev', '--omit=optional', '--no-audit', '--no-fund', '--update-notifier=false']);
  const rejected = run(['--dir', root, '--uninstall']);
  assert.equal(rejected.status, 1);
  assert.equal(await readFile(npm, 'utf8').then(Boolean), true);
});

test('npm 包即使省略锁文件也能用同一 CLI 安装', async t => {
  const { root, run } = await fixture(t);
  const packageRoot = path.join(root, 'packed');
  const destination = path.join(root, 'installed');
  const { files } = JSON.parse(await fromRepo('package.json'));
  const source = fileURLToPath(new URL('../', import.meta.url));
  for (const relative of [...files, 'README.md', 'package.json']) {
    const file = path.join(packageRoot, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await cp(path.join(source, relative), file, { recursive: true });
  }
  const result = run(['--dir', destination, '--skip-npm'], {}, path.join(packageRoot, 'bin', 'install.mjs'));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(path.join(destination, 'bin', 'install.mjs'), 'utf8'), await fromRepo('bin/install.mjs'));
  await assert.rejects(readFile(path.join(destination, 'package-lock.json')), { code: 'ENOENT' });
});

test('Codex Hook 更名迁移只替换自有命令，保留其他 Hook 并可重复执行', async t => {
  const check = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' });
  if (check.status !== 0 || Number(check.stdout.trim()) < 7) return t.skip('缺少 PowerShell 7');
  const { root } = await fixture(t);
  const hookDir = path.join(root, '.gemini', 'config', 'plugins', 'agent-native-bridge', 'src', 'hooks');
  const codex = path.join(root, 'codex-fixture');
  await Promise.all([mkdir(hookDir, { recursive: true }), mkdir(codex)]);
  const hook = path.join(hookDir, 'codex-pipe-hook.mjs');
  await writeFile(hook, '// fixture');
  const legacyPath = hook.replace('agent-native-bridge', 'agy-native-bridge');
  const other = { type: 'command', command: 'node "another-hook.mjs"', timeout: 2 };
  const legacy = { type: 'command', command: 'node "' + legacyPath + '" --agy-native-bridge-hook', async: true, timeout: 6 };
  const hooks = path.join(codex, 'hooks.json');
  await writeFile(hooks, JSON.stringify({ hooks: { SessionStart: [{ matcher: 'startup', hooks: [legacy, other] }],
    UserPromptSubmit: [{ hooks: [legacy] }], Stop: [{ hooks: [other] }] } }));
  const script = fileURLToPath(new URL('../scripts/install-codex-hook.ps1', import.meta.url));
  const run = () => spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', script, '-CodexHome', codex, '-HookPath', hook],
    { encoding: 'utf8', timeout: 10000, cwd: root });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const once = await readFile(hooks, 'utf8');
  const state = JSON.parse(once).hooks;
  assert.deepEqual(state.Stop, [{ hooks: [other] }]);
  assert.deepEqual(state.SessionStart[0], { matcher: 'startup', hooks: [other] });
  assert.match(state.SessionStart[1].hooks[0].command, /agent-native-bridge.*--agent-native-bridge-hook$/);
  assert.doesNotMatch(once, /--agy-native-bridge-hook/);
  assert.equal(run().status, 0);
  assert.equal(await readFile(hooks, 'utf8'), once);
});
