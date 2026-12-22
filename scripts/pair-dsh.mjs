import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stateDirectory, validateConfig, writeConfig, writeJsonAtomic } from '../src/shared/config.mjs';

export async function pairDsh(target, output, { rotate = false, env = process.env } = {}) {
  if (!['win-dsh', '101-dsh'].includes(target) || typeof output !== 'string'
      || path.basename(output) !== target + '.json') throw new Error('请指定目标及对应的 <目标端>.json 输出文件');
  const configFile = path.join(stateDirectory(env), 'config.json');
  const original = await readFile(configFile, 'utf8');
  const raw = JSON.parse(original);
  const endpoint = raw.dsh?.[target];
  if (!endpoint) throw new Error('请先在指挥中心配置目标 DSH');
  if (rotate) endpoint.token = randomBytes(32).toString('hex');
  validateConfig(raw, env);
  if (endpoint.token.startsWith('REPLACE_')) throw new Error('请用 --rotate 生成专用令牌');
  const pairing = { target, hostId: endpoint.id, environmentId: endpoint.environmentId,
    tokenHash: createHash('sha256').update(endpoint.token).digest('hex') };
  await writeJsonAtomic(output, pairing);
  if (rotate) {
    if (await readFile(configFile, 'utf8') !== original) throw new Error('指挥中心配置已变更，请重新配对');
    await writeConfig(raw, env);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [target, output, flag, ...rest] = process.argv.slice(2);
  if (rest.length || (flag && flag !== '--rotate')) throw new Error('用法：node scripts/pair-dsh.mjs <目标端> <目标端>.json [--rotate]');
  await pairDsh(target, output, { rotate: flag === '--rotate' });
  console.log(target + ' 配对文件已生成');
}
