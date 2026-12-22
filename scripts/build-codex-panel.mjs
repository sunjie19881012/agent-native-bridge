import { mkdir, readFile, copyFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { interfacePages } from '../src/sidecar/interface.mjs';

const source = new URL('../plugins/codex/', import.meta.url);
const name = 'agent-command-center';

// Compile the same two views into one self-contained MCP resource. Scripts are
// static functions so changing views needs neither network navigation nor eval.
export async function panelHtml() {
  const templates = [], scripts = [];
  const { dashboard, discussion, shared } = await interfacePages({ combined: true });
  scripts.push(shared);
  for (const [page, html] of [['dashboard', dashboard], ['discussion', discussion]]) {
    const style = html.match(/<style>[\s\S]*?<\/style>/)?.[0];
    const body = html.match(/<body>([\s\S]+?)<script(?: type="module")?>([\s\S]+?)<\/script>/);
    if (!body || !style) throw new Error('无法打包 ' + page);
    templates.push('<template id="' + page + '">' + style + body[1] + '</template>');
    scripts.push('async function ' + page + 'View(setInterval) {\n' + body[2] + '\n}');
  }
  const host = await readFile(new URL('panel.js', source), 'utf8');
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>Agent 指挥中心</title><body><div id="connection" role="status">正在连接 Codex 对话…</div>'
    + '<div id="screen" style="display:contents"></div>' + templates.join('\n')
    + '<script id="cc-views">\n(() => {\n"use strict";\n' + scripts.join('\n')
    + '\ndocument.currentScript.views = { build: panelBuild, dashboard: dashboardView, discussion: discussionView };\n})();\n</script>'
    + '<script type="module">\n' + host + '\n</script></body></html>';
}

export async function buildMarketplace(root, remoteHome) {
  const plugin = path.join(root, 'plugins', name);
  const catalog = path.join(root, '.agents', 'plugins');
  await mkdir(plugin, { recursive: true });
  await mkdir(catalog, { recursive: true });
  for (const file of ['plugin.json', 'mcp.json', 'server.mjs']) {
    await copyFile(new URL(file, source), path.join(plugin, file));
  }
  const skill = path.join(plugin, 'skills', 'native-bridge');
  await mkdir(skill, { recursive: true });
  await copyFile(new URL('skills/native-bridge/SKILL.md', source), path.join(skill, 'SKILL.md'));
  if (remoteHome) {
    if (!/^\/home\/[a-z_][a-z0-9_-]*$/.test(remoteHome)) throw new Error('请提供 101 用户主目录');
    const config = JSON.parse(await readFile(new URL('mcp.json', source), 'utf8'));
    const server = config.mcpServers['command-center'];
    // Codex requires a bare executable or a plugin-relative path. Desktop
    // sessions on 101 do not inherit the interactive shell's nvm PATH.
    server.command = 'sh';
    server.args = ['./launch.sh'];
    await writeFile(path.join(plugin, 'launch.sh'),
      '#!/bin/sh\nexec "$HOME/.local/share/deepseek-harness/bin/node" "$(dirname "$0")/server.mjs"\n');
    server.env = { AGENT_COMMAND_CENTER_SOCKET_DIR: remoteHome + '/.local/share/agent-command-center' };
    await writeFile(path.join(plugin, 'mcp.json'), JSON.stringify(config, null, 2) + '\n');
  }
  await writeFile(path.join(plugin, 'panel.html'), await panelHtml());
  await writeFile(path.join(catalog, 'marketplace.json'), JSON.stringify({
    name: 'command-center-local', plugins: [{ name, source: { source: 'local', path: './plugins/' + name },
      policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }]
  }, null, 2) + '\n');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (!process.argv[2]) throw new Error('请指定本地插件市场的输出目录');
  await buildMarketplace(path.resolve(process.argv[2]), process.argv[3]);
}
