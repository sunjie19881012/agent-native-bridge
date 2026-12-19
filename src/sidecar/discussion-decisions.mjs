// 只读取主持人明确列出的清单。发言和纪要保留原文，清单不代表授权。
const heading = /^(?:待|需(?:要)?|请)(?:老板|用户|你|您)?(?:拍板|决定|决策|确认|裁定|批准)(?:的)?(?:事项|问题|清单|内容|项)?(?:[（(]\s*共?\s*\d+\s*项\s*[）)])?(?:[：:]\s*(.*))?$/;
const none = /^(?:无|暂无|没有|无待决事项|全部已确认|已全部确认|已全部决定|已全部解决)[。！.]?$/;
const plain = value => value.replace(/\*\*|__|\x60/g, '').trim();
const cells = line => line.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => plain(cell.replace(/\\\|/g, '|')));
const bullet = /^(?:[-*+]|\d+[.、)）])\s*(.+)$/;

// 记录清单所在行，回传摘要时可以替换旧版清单，保留前后的结论。
export function decisionSection(text) {
  if (typeof text !== 'string') return;
  let section, result, fence, start, inTopic = false;
  const lines = text.split(/\r?\n/);
  const record = end => { result = { items: section, start, end }; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const marker = line.match(/^(\x60{3}|~~~)/)?.[1];
    if (marker && (!fence || fence === marker)) fence = fence ? null : marker;
    if (marker || fence || !line || line.startsWith('>')) continue;
    const title = plain(line).replace(/^#{1,6}\s*/, '').replace(/^[一二三四五六七八九十\d]+[、.．）)]\s*/, '');
    if (/^#{1,2}\s/.test(line)) inTopic = /^(?:议题原文|讨论记录|发言原文)$/.test(title);
    if (inTopic) {
      section = null;
      continue;
    }
    const match = heading.exec(title);
    if (match) {
      start = i;
      section = [];
      const inline = match[1];
      if (inline && none.test(inline)) {
        record(i);
        section = null;
      } else if (inline && !/^(?:详?见|参见|同上|如上|#|共?\s*\d+\s*项)/.test(inline)) {
        section.push({ title: inline });
        record(i);
      }
      continue;
    }
    if (!section) continue;
    if (/^#{1,6}\s/.test(line) || /^\*\*[^*]+\*\*$/.test(line)) {
      section = null;
      continue;
    }
    if (line.includes('|') && /^\|?\s*:?-{2,}:?\s*\|/.test(lines[i+1]?.trim() ?? '')) {
      const headers = cells(line);
      const subject = headers.findIndex(name => /^(事项|待决事项|待决策事项|问题|决策点|待确认项|议题|内容)$/.test(name));
      i++;
      while (lines[i+1]?.includes('|')) {
        const row = cells(lines[++i].trim());
        if (subject < 0 || !row[subject] || row.length !== headers.length) continue;
        const details = headers.flatMap((name, column) =>
          column !== subject && !/^(#|序号|编号)$/.test(name) && row[column] ? [{ name, text: row[column] }] : []);
        section.push({ title: row[subject], details });
      }
      if (section.length) record(i);
      section = null;
      continue;
    }
    const item = bullet.exec(line);
    const content = plain(item?.[1] ?? line);
    if (!section.length && none.test(content)) {
      record(i);
      section = null;
    } else if (item && !/^(?:详?见|参见|同上|如上|#\d+\s*末尾)/.test(content)) {
      section.push({ title: content });
      record(i);
    } else if (section.length && /^\s{2,}/.test(lines[i])) {
      section.at(-1).title += ' ' + content;
      record(i);
    } else section = null;
  }
  return result;
}

// 同一房间反复轮询时复用结果。只引用编号不会覆盖上一份逐项清单，明确写「无」会清空。
const cache = new WeakMap();
export function discussionDecisions(room) {
  const messages = room.messages ?? [];
  const last = messages.at(-1);
  const cached = cache.get(room);
  if (cached && cached.last === last && cached.summary === room.summary) return cached.value;
  let prior, sequence, original;
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    if (row.role !== 'host' || row.kind || row.confirmation) continue;
    const items = decisionSection(row.content)?.items;
    if (items === undefined) continue;
    if (!items.length) break;
    if (!prior) {
      prior = items;
      sequence = row.sequence;
    }
    // 末轮可能只重列标题。保留最近一份带意见的主持人原表，不能按行号拼接两个版本。
    if (items.some(item => item.details?.length)) {
      original = { sequence: row.sequence, items };
      break;
    }
  }
  const final = decisionSection(room.summary)?.items;
  const items = final ?? prior;
  const value = items?.length ? { items, sequence, fromMinutes: Boolean(final),
    ...(original && original.items !== items && JSON.stringify(original.items) !== JSON.stringify(items)
      && { original }),
    ...(prior?.length && { previousCount: prior.length }) } : undefined;
  cache.set(room, { last, summary: room.summary, value });
  return value;
}
