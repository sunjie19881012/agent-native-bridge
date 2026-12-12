import { readFile } from 'node:fs/promises';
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
  const library = 'const portraitLibrary = ' + JSON.stringify(Object.fromEntries(portraitsData)) + ';\n' + controls;
  const compose = page => page.replace('</style>', () => css + '\n</style>')
    .replace('// INCLUDE interface', () => combined ? '' : library);
  return { dashboard: compose(dashboard).replace('// INCLUDE sessions', () => sessions), discussion: compose(discussionPage(dashboard, discussion)),
    shared: combined ? library : '' };
}
