import { readFile as readText } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { thinkingLevels } from './creation.mjs';

// The same parsers run locally and in the read-only SSH command.
function catalogParsers(thinkingLevels) {
  function normalizeCodexModel(value) {
    if (typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return null;
    const name = value.trim();
    return name && name.length <= 128 ? name : null;
  }

  function parseCodexConfig(tomlText) {
    const config = { defaultModel: null, defaultThinking: null };
    if (typeof tomlText !== 'string') return config;
    const assignment = /^\s*(model|model_reasoning_effort)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/;
    const quotedString = /"(?:[^"\\]|\\.)*"|'[^']*'/y;
    let multiline = '';
    let depth = 0;
    for (const line of tomlText.replace(/^\uFEFF/, '').split(/\r?\n/)) {
      if (!multiline && depth === 0) {
        if (/^\s*\[/.test(line)) break;
        const match = assignment.exec(line);
        if (match) {
          let value = match[3];
          if (value === undefined) {
            try { value = JSON.parse('"' + match[2] + '"'); } catch { continue; }
          }
          if (match[1] === 'model') config.defaultModel = normalizeCodexModel(value);
          else config.defaultThinking = thinkingLevels.includes(value) ? value : null;
          continue;
        }
      }
      // Skip other values without interpreting quoted text as top-level settings.
      for (let index = 0; index < line.length; index++) {
        const char = line[index];
        if (multiline) {
          if (multiline === '"""' && char === '\\') index++;
          else if (line.startsWith(multiline, index)) { multiline = ''; index += 2; }
        } else if (char === '#') break;
        else if (char === '"' || char === "'") {
          if (line.startsWith(char.repeat(3), index)) { multiline = char.repeat(3); index += 2; }
          else {
            quotedString.lastIndex = index;
            if (!quotedString.test(line)) break;
            index = quotedString.lastIndex - 1;
          }
        } else if (char === '[' || char === '{') depth++;
        else if (char === ']' || char === '}') depth = Math.max(0, depth - 1);
      }
    }
    return config;
  }

  function combineCodexCatalog(config, models) {
    const seen = new Set();
    const normalized = [];
    for (const model of Array.isArray(models) ? models : []) {
      const id = normalizeCodexModel(model?.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const efforts = Array.isArray(model.efforts) ? model.efforts : [];
      normalized.push({
        id, label: normalizeCodexModel(model.label) ?? id,
        ...(efforts.includes(model.defaultThinking) && thinkingLevels.includes(model.defaultThinking)
          && { defaultThinking: model.defaultThinking }),
        efforts: [...new Set(efforts.filter(effort => thinkingLevels.includes(effort)))]
      });
    }
    return {
      defaultModel: normalizeCodexModel(config?.defaultModel),
      defaultThinking: thinkingLevels.includes(config?.defaultThinking) ? config.defaultThinking : null,
      models: normalized
    };
  }

  function parseCodexModelsCache(jsonText) {
    if (typeof jsonText !== 'string') return [];
    let cache;
    try { cache = JSON.parse(jsonText.replace(/^\uFEFF/, '')); } catch { return []; }
    if (!Array.isArray(cache?.models)) return [];
    const priority = model => Number.isFinite(model.priority) ? model.priority : Infinity;
    const visible = cache.models.filter(model => model && model.visibility !== 'hide')
      .sort((a, b) => priority(a) - priority(b));
    return combineCodexCatalog(null, visible.map(model => ({
      id: model.slug, label: model.display_name, defaultThinking: model.default_reasoning_level,
      efforts: Array.isArray(model.supported_reasoning_levels)
        ? model.supported_reasoning_levels.map(level => typeof level === 'string' ? level : level?.effort) : []
    }))).models;
  }

  return { normalizeCodexModel, parseCodexConfig, parseCodexModelsCache, combineCodexCatalog };
}

const { normalizeCodexModel, parseCodexConfig, parseCodexModelsCache, combineCodexCatalog } = catalogParsers(thinkingLevels);
export { normalizeCodexModel, parseCodexConfig, parseCodexModelsCache, combineCodexCatalog };

// Check known combinations without treating a missing cache entry as an invalid
// model. A configured desktop model may be newer than its local CLI cache.
export async function codexChoiceAllowed(adapter, model, thinking) {
  if (thinking === 'off') return false;
  if (!model || !thinking || !adapter.models) return true;
  const catalog = await adapter.models();
  const entry = catalog?.models?.find(row => row.id === model);
  return !entry || entry.efforts.includes(thinking);
}

export async function readLocalCodexModels({ codexHome = path.join(homedir(), '.codex'), readFile = readText } = {}) {
  const read = name => Promise.resolve().then(() => readFile(path.join(codexHome, name), 'utf8')).catch(() => null);
  const [config, cache] = await Promise.all([read('config.toml'), read('models_cache.json')]);
  return combineCodexCatalog(parseCodexConfig(config), parseCodexModelsCache(cache));
}

export const codexModelsRelay = [
  "const { readFile: readText } = require('node:fs/promises');",
  "const { homedir } = require('node:os');",
  "const path = require('node:path');",
  'const { parseCodexConfig, parseCodexModelsCache, combineCodexCatalog } = ('
    + catalogParsers.toString() + ')(' + JSON.stringify(thinkingLevels) + ');',
  readLocalCodexModels.toString(),
  "readLocalCodexModels({ codexHome: path.join(process.env.HOME || homedir(), '.codex') })",
  '  .then(catalog => process.stdout.write(JSON.stringify(catalog)))',
  '  .catch(() => { process.exitCode = 1; });'
].join('\n');
