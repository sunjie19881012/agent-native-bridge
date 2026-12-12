// Extract draft text only. Session IDs and workspaces must come from the room,
// never from generated Markdown. Read-time extraction also covers older rooms.
const plain = text => text.replace(/\*\*|__|`/g, '').trim();
const pending = /待(?:老板|用户|负责人)?(?:确认|拍板|定|决定|决策|审批|讨论|核实|评估)|未确认|未决定|尚未|待批准|等(?:待)?老板|暂未|不执行|待议|有待|待定|待选|未拍板|需(?:要)?(?:老板|用户)?(?:确认|拍板|同意|批准)|暂不|不派单|已取消|搁置|暂缓|[?？]/;
const taskSection = /^(?:已确认的?|已定|可执行的?|待执行的?|后续)?(?:任务清单|任务分工|执行任务|行动项|分工|任务|派单清单|执行计划|工作安排|下一步|行动计划)(?:[（(]已确认[）)])?$/;
const decisions = /^(?:已确认的?)?(共识|结论|决议|决定|确认事项|最终方案|已确认事项)$/;
const excludedSection = /^(?:待(?:老板|用户)?(?:确认|拍板|决策|决定|定|讨论)|分歧|议题|各方|风险|建议|备选|未决|未确认|暂缓)/;
const columnNames = [/^(负责人|执行人|成员|负责端)$/, /^(任务|任务内容|工作内容|事项)$/, /^(交付物|产出)$/, /^(验收标准|验收)$/];
const cells = line => line.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(s => plain(s.replace(/\\\|/g, '|')));
const normalize = name => plain(name).replace(/^[@＠]/, '').trim().toLowerCase();

export function discussionTasks(summary, members, { confirmedOnly = false } = {}) {
  const tasks = [];
  const aliases = new Map();
  for (const member of members) {
    for (const label of [member.name, member.nickname, member.target].filter(Boolean)) {
      const key = normalize(label);
      if (!aliases.has(key)) aliases.set(key, member);
      else if (aliases.get(key) !== member) aliases.set(key, null);
    }
  }
  const seen = new Set();
  const conclusions = [];
  function add(name, text, output, check) {
    if (!text || pending.test([name, text, output, check].join(' ')) || /^(无|暂无|无任务|无已确认任务|待分配任务)$/.test(text)) return;
    const member = aliases.get(normalize(name));
    const prompt = [text, output && '交付物：' + output, check && '验收标准：' + check].filter(Boolean).join('\n');
    const key = JSON.stringify([member?.id ?? name, prompt]);
    if (seen.has(key)) return;
    seen.add(key);
    tasks.push({ memberId: member?.id, owner: member?.name || name || '待分配', prompt });
  }

  let section = '', columns, fence, explicit = false;
  const lines = summary.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const marker = line.match(/^(```|~~~)/)?.[1];
    if (marker) {
      if (!fence || fence === marker) fence = fence ? null : marker;
      continue;
    }
    if (fence || line.startsWith('>')) continue;
    const title = plain(line).replace(/^#{1,6}\s*/, '').replace(/^[一二三四五六七八九十\d]+[、.．）)]\s*/, '').replace(/[：:]$/, '').trim();
    const heading = line.startsWith('#') || taskSection.test(title) || decisions.test(title)
      || excludedSection.test(title) && !/^[-+]\s/.test(line);
    if (heading) {
      // Hosts may repeat suggested work in the topic or transcript. When a
      // confirmed task section exists, it supersedes every earlier inference.
      if (/^已确认的?任务(清单)?$/.test(title)) {
        if (!explicit) {
          tasks.length = 0;
          seen.clear();
        }
        explicit = true;
        section = 'tasks';
      } else {
        section = explicit ? 'skip' : taskSection.test(title) ? 'tasks' : decisions.test(title) ? 'decisions' : 'skip';
      }
      columns = null;
      continue;
    }
    if (!line || section === 'skip') continue;
    if (line.includes('|') && /^\|?\s*:?-{2,}:?\s*\|/.test(lines[i+1]?.trim() ?? '')) {
      const names = cells(line);
      columns = columnNames.map(pattern => names.findIndex(name => pattern.test(name)));
      i++;
      continue;
    }
    if (columns && line.includes('|')) {
      const values = cells(line);
      if (columns[0] >= 0 && columns[1] >= 0 && !pending.test(line)) add(...columns.map(index => values[index] || ''));
      continue;
    }
    columns = null;
    if (pending.test(line) || /^(?:[-*+]\s*)?(?:建议|是否|备选|例如|无$)/.test(line) || /^[-*+]\s*\[[xX]\]/.test(line)) continue;
    const item = plain(line.replace(/^(?:[-*+]|\d+[.)、])\s*/, '').replace(/^\[ \]\s*/, ''));
    const pair = item.match(/^[@＠]?([^：:\s，。]{1,48}?)\s*(?:负责[：:]?|[：:])\s*(.+)$/);
    const named = pair && aliases.has(normalize(pair[1]));
    if (named && (section !== 'decisions' || item.includes('负责')) || section === 'tasks' && pair && !/^(交付物|验收标准|产出|验收)$/.test(pair[1])) {
      add(pair[1], pair[2]);
    } else if (section === 'tasks' && /^[-*+\d]/.test(line)) {
      add('', item);
    } else if (section === 'decisions' || !section && !line.includes('|')) {
      conclusions.push(line);
    }
  }
  if (confirmedOnly && !explicit) return [];
  // A decision without an assignee is only a suggestion, never a selected task.
  if (!explicit && !tasks.length && conclusions.length) tasks.push({ owner: '待分配', prompt: conclusions.join('\n'), suggested: true });
  return tasks;
}
