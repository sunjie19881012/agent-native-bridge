import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RemoteCodex } from '../src/adapters/remote-codex.mjs';
import { WinCodex } from '../src/adapters/win-codex.mjs';
import {
  codexModelsRelay, combineCodexCatalog, parseCodexConfig, parseCodexModelsCache, readLocalCodexModels
} from '../src/shared/codex-models.mjs';
import { validateConfig } from '../src/shared/config.mjs';

const empty = { defaultModel: null, defaultThinking: null, models: [] };
const config = "model = 'fixture-default' # model comment\nmodel_reasoning_effort = \"max\"";
const cache = JSON.stringify({ identity: 'fixture-secret-data', models: [
  { slug: 'fixture-secondary', priority: 20, default_reasoning_level: 'high', display_name: 'Secondary', instructions_template: 'fixture-private-template',
    supported_reasoning_levels: [{ effort: 'high' }, { effort: 'max', description: 'fixture-verbose-description' }] },
  { slug: 'fixture-hidden', priority: 0, visibility: 'hide' },
  { slug: 'fixture-default', priority: 10, supported_reasoning_levels: [{ effort: 'low' }, { effort: 'low' },
    { effort: 'invalid' }, { effort: 'none' }, 'ultra'] },
  { slug: '', display_name: 'Invalid', priority: 1 }
] });
const expected = { defaultModel: 'fixture-default', defaultThinking: 'max', models: [
  { id: 'fixture-default', label: 'fixture-default', efforts: ['low', 'none', 'ultra'] },
  { id: 'fixture-secondary', label: 'Secondary', defaultThinking: 'high', efforts: ['high', 'max'] }
] };

test('Codex TOML 只识别顶层模型配置，兼容引号和注释并跳过其它多行值', () => {
  const toml = [
    '# model = "ignored-comment"',
    'ignored = """', 'model = "ignored-in-string"', 'model_reasoning_effort = "high"', '[ignored-in-string]', '"""',
    "ignored_array = [", '"fixture-item"', "]",
    " model = 'fixture#model' # inline comment", 'model_reasoning_effort = "xhigh"# comment',
    '[profiles.fixture]', 'model = "ignored-profile"', 'model_reasoning_effort = "low"'
  ].join('\r\n');
  assert.deepEqual(parseCodexConfig('\uFEFF' + toml), { defaultModel: 'fixture#model', defaultThinking: 'xhigh' });
  assert.deepEqual(parseCodexConfig('[[profiles]]\n' + config), { defaultModel: null, defaultThinking: null });
  assert.deepEqual(parseCodexConfig('model = "fixture\\nline"\nmodel_reasoning_effort = "unsupported"'),
    { defaultModel: null, defaultThinking: null });
});

test('Codex 模型目录过滤隐藏项，按优先级排序，并清洗字段和档位', () => {
  assert.deepEqual(parseCodexModelsCache(cache), expected.models);
  assert.deepEqual(parseCodexModelsCache('{invalid'), []);
  assert.deepEqual(parseCodexModelsCache('{"other":[]}'), []);
  assert.deepEqual(combineCodexCatalog({ defaultModel: '  fixture-default  ', defaultThinking: 'invalid' }, [
    { id: ' pick ', label: 'bad\nlabel', efforts: ['high', 'high', 'invalid'] },
    { id: 'pick', label: 'Duplicate' }, { id: 'x'.repeat(129), label: 'Invalid' }
  ]), { defaultModel: 'fixture-default', defaultThinking: null, models: [{ id: 'pick', label: 'pick', efforts: ['high'] }] });
});

test('本机目录只读 Codex home 下的两个文件，缺失或损坏时安全降级', async () => {
  const codexHome = path.resolve('fixture-home');
  const paths = [];
  const result = await readLocalCodexModels({ codexHome, readFile: async (file, encoding) => {
    paths.push(file);
    assert.equal(encoding, 'utf8');
    return file.endsWith('config.toml') ? config : cache;
  } });
  assert.deepEqual(result, expected);
  assert.deepEqual(paths, ['config.toml', 'models_cache.json'].map(file => path.join(codexHome, file)));
  assert.deepEqual(await readLocalCodexModels({ codexHome, readFile(file) {
    if (file.endsWith('config.toml')) throw new Error('fixture missing');
    return '{invalid';
  } }), empty);

  const windows = new WinCodex(validateConfig({}, {}), { env: { CODEX_HOME: codexHome },
    readLocalCodexModels: async options => {
      assert.deepEqual(options, { codexHome });
      return expected;
    }
  });
  assert.deepEqual(await windows.models(), expected);
});

test('SSH 模型命令在目标端先提取精简目录，只输出所需字段', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'bridge-model-fixture-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const codexHome = path.join(home, '.codex');
  await mkdir(codexHome);
  await Promise.all([
    writeFile(path.join(codexHome, 'config.toml'), config + '\nunused = "fixture-private-setting"'),
    writeFile(path.join(codexHome, 'models_cache.json'), cache)
  ]);
  const child = spawnSync(process.execPath, ['-e', codexModelsRelay], {
    env: { ...process.env, HOME: home }, encoding: 'utf8', timeout: 5_000
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), expected);
  assert.doesNotMatch(child.stdout, /instructions_template|fixture-private|fixture-secret|fixture-verbose/);
});

test('远程模型用一次五秒 SSH，共享并发请求，只缓存成功目录五分钟', async () => {
  let now = 1_000_000;
  let calls = 0;
  const remote = new RemoteCodex(validateConfig({}, {}), {
    clock: () => now,
    execModels: async (command, args, options) => {
      calls++;
      assert.equal(command, 'ssh');
      assert.equal(options.timeout, 5000);
      assert.ok(args.includes('ConnectTimeout=5'));
      assert.equal(args.at(-2), 'codex-101');
      assert.match(args.at(-1), /readLocalCodexModels/);
      if (calls === 1) throw new Error('fixture SSH failure');
      if (calls === 3) return { stdout: '{invalid' };
      return { stdout: JSON.stringify({ ...expected, extra: 'fixture-private' }) };
    }
  });
  assert.deepEqual(await remote.models(), empty);
  assert.deepEqual(await Promise.all([remote.models(), remote.models()]), [expected, expected]);
  assert.equal(calls, 2);
  now += 299_999;
  assert.deepEqual(await remote.models(), expected);
  assert.equal(calls, 2);
  now++;
  assert.deepEqual(await remote.models(), empty);
  assert.deepEqual(await remote.models(), expected);
  assert.equal(calls, 4);
});
