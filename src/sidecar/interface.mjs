import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { discussionPage } from './discussion-page.mjs';

const asset = file => new URL(file, import.meta.url);
const text = file => readFile(asset(file), 'utf8');
const portraits = {
  claude: 'Claude', gpt: 'GPT', gemini: 'Gemini', deepseek: 'DeepSeek',
  grok: 'Grok', kimi: 'Kimi', glm: '智谱 GLM', qwen: '通义千问', doubao: '豆包',
  llama: 'Llama', mistral: 'Mistral', minimax: 'MiniMax', hunyuan: '混元',
  astra: 'GPT-6 Astra', agy: 'Antigravity', dsh: 'DSH'
};

// HTTP views and the offline MCP resource have no external script or asset dependencies.
export async function interfacePages({ combined = false } = {}) {
  const [dashboard, discussion, css, controls, sessions, portraitsData] = await Promise.all([
    text('ui.html'), text('discussion.html'), text('interface.css'), text('interface.js'), text('session-list.js'),
    Promise.all(Object.entries(portraits).map(async ([key, name]) => {
      const bytes = await readFile(asset('avatars/' + key + '.webp'));
      return [key, { name, src: 'data:image/webp;base64,' + bytes.toString('base64') }];
    }))
  ]);
  const version = createHash('sha256').update(JSON.stringify([dashboard, discussion, css, controls, sessions]
    .map(source => source.replaceAll('\r\n', '\n')).concat(portraitsData))).digest('hex').slice(0, 12);
  const library = "const panelBuild = '" + version + "';\nconst portraitLibrary = " + JSON.stringify(Object.fromEntries(portraitsData)) + ';\n' + controls;
  const compose = page => page.replace('</style>', () => css + '\n</style>')
    .replace('<div class="cc-space"></div>', '$&<button type="button" class="tool-icon" id="cc-version" aria-label="版本信息" title="版本信息" popovertarget="cc-build">ⓘ</button>'
      + '<div popover id="cc-build"><strong>版本信息</strong><div id="cc-build-info"></div><button class="primary" id="cc-reload" hidden>点击更新</button><div id="cc-update-note" role="status"></div></div>')
    .replace('// INCLUDE interface', () => combined ? '' : library);
  return { dashboard: compose(dashboard).replace('// INCLUDE sessions', () => sessions), discussion: compose(discussionPage(dashboard, discussion)),
    version, shared: combined ? library : '' };
}

// 安装包覆盖后按需重读页面，保留上一次完整构建，避免每次轮询都解码头像。
export async function liveInterface() {
  const files = ['ui.html', 'discussion.html', 'interface.css', 'interface.js', 'session-list.js',
    ...Object.keys(portraits).map(key => 'avatars/' + key + '.webp')];
  const signature = async () => (await Promise.all(files.map(async file => {
    const info = await stat(asset(file));
    return info.mtimeMs + ':' + info.size;
  }))).join('|');
  let previous = await signature(), pages = await interfacePages(), nextCheck = 0, checking;
  return async (force = false) => {
    if (checking) return checking;
    if (!force && Date.now() < nextCheck) return pages;
    nextCheck = Date.now() + 10000;
    checking = signature().then(async current => {
      if (current !== previous) {
        pages = await interfacePages();
        previous = current;
      }
      return pages;
    }).catch(() => pages).finally(() => { checking = undefined; });
    return checking;
  };
}
