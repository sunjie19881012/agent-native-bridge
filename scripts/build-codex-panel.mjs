import { mkdir, readFile, copyFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const source = new URL('../plugins/codex/', import.meta.url);
const name = 'agent-command-center';

// Compile the same two views into one self-contained MCP resource. Scripts are
// static functions so changing views needs neither network navigation nor eval.
export async function panelHtml() {
  const templates = [], scripts = [];
  for (const [page, file] of [['dashboard', 'ui'], ['discussion', 'discussion']]) {
    const html = await readFile(new URL('../src/sidecar/' + file + '.html', import.meta.url), 'utf8');
    const style = html.match(/<style>[\s\S]*?<\/style>/)?.[0];
    const body = html.match(/<body>([\s\S]+?)<script(?: type="module")?>([\s\S]+?)<\/script>/);
    if (!body || !style) throw new Error('无法打包 ' + file);
    templates.push('<template id="' + page + '">' + style + body[1] + '</template>');
    scripts.push('async function ' + page + 'View(setInterval) {\n' + body[2] + '\n}');
  }
  scripts.push(await readFile(new URL('panel.js', source), 'utf8'));
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>Agent 指挥中心</title><body><div id="connection" role="status">正在连接 Codex 对话…</div>'
    + '<div id="screen" style="display:contents"></div>' + templates.join('\n')
    + '<script type="module">\n' + scripts.join('\n') + '\n</script></body></html>';
}

export async function buildMarketplace(root) {
  const plugin = path.join(root, 'plugins', name);
  const catalog = path.join(root, '.agents', 'plugins');
  await mkdir(plugin, { recursive: true });
  await mkdir(catalog, { recursive: true });
  for (const file of ['plugin.json', 'mcp.json', 'server.mjs']) {
    await copyFile(new URL(file, source), path.join(plugin, file));
  }
  await writeFile(path.join(plugin, 'panel.html'), await panelHtml());
  await writeFile(path.join(catalog, 'marketplace.json'), JSON.stringify({
    name: 'command-center-local', plugins: [{ name, source: { source: 'local', path: './plugins/' + name },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }]
  }, null, 2) + '\n');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (!process.argv[2]) throw new Error('请指定本地插件市场的输出目录');
  await buildMarketplace(path.resolve(process.argv[2]));
}
