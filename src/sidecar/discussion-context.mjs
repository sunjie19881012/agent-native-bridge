import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const discussionRow = row => !['readiness', 'recall'].includes(row.kind) && row.author !== 'system';
const folders = new WeakMap();

export function hostGuide(room, host) {
  const progress = room.members.filter(m => !m.joining && m !== host).map(m => {
    const reply = room.messages.findLast(row => row.author === m.id && discussionRow(row));
    const last = reply ? '上次发言第 ' + reply.round + ' 轮 #' + reply.sequence : '尚未发言';
    return m.name + '（' + last + '，已处理至 #' + (m.seen ?? 0) + '）';
  });
  return [
    '成员进度（按消息编号，正在处理的内容不算已读）：' + progress.join('、'),
    '要求成员回复或确认时必须在发言末尾明确 @成员名；要求其余所有人确认同一件事时用 @All。只写“两位请回复”不会点名。',
    '成员回复“无补充”即已确认，不要重复点名。没有待答问题时直接总结，提醒老板点击「结束讨论」生成纪要。文字声明结束不会关闭讨论室。',
    '成员没有待答问题，仍可能有事项需要老板决定。总结时在“## 待老板决定的事项”下用 Markdown 表格（列名为事项、本室意见、主持人建议）逐项列出尚未批复的问题。本室意见要写清谁支持哪种方案、分歧或一致意见，未讨论的如实标注。最后发言也要保留每项的原意见和具体建议，不能只列标题或引用之前的编号。原清单已全部处理时在标题下写“无”。',
    '点名前，逐人核对从其已处理位置之后到现在的讨论，缺少依据时按编号查看临时原文。只总结影响对方任务的老板决定、变更、分歧和必要依据。'
      + '连续参与时用几句话，间隔较长时可详述，最多 2000 字。没有变化就写“无新背景”。',
    '每位被点名者单独写一段，放在发言末尾。全员问题相同时才用 @All。段内用姓名，不再点名。格式如下：',
    '@成员名\n摘要：与此人有关的进展\n问题：本次需要对方回答的具体问题'
  ].join('\n');
}

// A mention heading starts a recipient's section. Resolve names with the same
// rules as delivery, including aliases, Markdown emphasis and @All.
function addressedText(row, member, resolve) {
  const blocks = [];
  const preamble = [];
  for (const line of row.content.split(/\r?\n/)) {
    if (/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)、]\s*)?\*{0,2}[@＠]/u.test(line)) {
      const ids = resolve(line);
      if (ids.length) blocks.push({ ids, lines: [] });
    }
    if (blocks.length) blocks.at(-1).lines.push(line);
    else if (row.author === 'owner') preamble.push(line);
  }
  const mine = blocks.filter(b => b.ids.includes(member.id)).map(b => b.lines.join('\n').trim());
  // 老板常在正文末尾另起一行点名。保留共用正文，仍按人拆分后面的提问。
  return mine.length ? [...preamble, mine.join('\n\n')].join('\n') : row.content;
}

function excerpt(text, budget) {
  if (text.length <= budget) return text;
  const mark = '\n…（节选，按编号查原文）…\n';
  const space = budget - mark.length;
  const head = Math.floor(space / 3);
  return text.slice(0, head).replace(/[\uD800-\uDBFF]$/, '') + mark
    + text.slice(head - space).replace(/^[\uDC00-\uDFFF]/, '');
}

export function discussionUpdates(room, member, through) {
  return room.messages.filter(row => row.sequence > (member.seen ?? 0) && row.sequence <= through
    && row.author !== member.id && discussionRow(row));
}

export function followupContext(room, member, through, resolve, render) {
  const seen = member.seen ?? 0;
  const rows = discussionUpdates(room, member, through);
  const direct = rows.filter(row => row.to.includes(member.id));
  // 为主持人预留确认消息的位置，避免同批长回复挤掉先到的确认。
  const confirmations = member.role === 'host'
    ? rows.filter(row => row.confirmation).map(row => render(row, row.content)) : [];
  const notice = confirmations.length ? '\n成员确认：\n' + excerpt(confirmations.join('\n'), 1200) : '';
  const limit = (member.role === 'participant' ? 4000 : 8000) - notice.length;
  let body;
  if (direct.length) {
    // Split the budget fairly across outstanding questions. Never silently drop
    // an older question just because another mention arrived during a reply.
    const budget = Math.max(100, Math.floor(limit / direct.length) - 2);
    const questions = direct.map(row => excerpt(render(row, addressedText(row, member, resolve)), budget));
    body = '本次点名（按编号逐项回应）：\n' + questions.join('\n\n');
    if (body.length > limit + 64) {
      body = '本次有 ' + direct.length + ' 条点名，请按原文中的编号逐项核对：'
        + direct.map(row => '#' + row.sequence).join('、') + '\n最近一条：\n' + questions.at(-1);
    }
  } else {
    // Only moderators and leads follow the discussion without being mentioned.
    const updates = [];
    let left = limit;
    for (const row of rows.reverse()) {
      // 其他人的定向要求保留在原文里，不作为下次旁听的任务转发。
      if (row.directed) continue;
      if (row.confirmation && notice) continue;
      if (left < 100) break;
      const text = excerpt(render(row, row.content), left);
      updates.unshift(text);
      left -= text.length + 2;
    }
    body = '本次讨论进展：\n' + (updates.join('\n\n') || (notice ? '' : '暂无新发言'));
  }
  // The moderator may need an older interval to brief a returning participant.
  const after = member.role === 'host'
    ? Math.min(seen, ...room.members.filter(m => !m.joining).map(m => m.seen ?? 0)) : seen;
  return { body: body + notice, after, mentions: direct.map(row => row.sequence), directed: direct.some(row => row.directed) };
}

// Snapshots contain room messages only. An immutable path keeps retries and
// concurrent follow-ups from replacing the text under a reader.
export async function writeDiscussionReference(room, after, through, render) {
  const rows = room.messages.filter(row => row.sequence > after && row.sequence <= through && discussionRow(row));
  if (!rows.length) return null;
  let folder = folders.get(room);
  if (!folder) {
    folder = mkdtemp(path.join(tmpdir(), 'agent-discussion-'));
    folders.set(room, folder);
  }
  try {
    const first = rows[0].sequence;
    const last = rows.at(-1).sequence;
    const file = path.join(await folder, first + '-' + last + '-' + randomUUID() + '.md');
    const text = ['# ' + room.title, ...rows.map(row => '## ' + render(row, row.content))].join('\n\n');
    await writeFile(file, text + '\n', { flag: 'wx', mode: 0o600 });
    return { file, first, last };
  } catch (error) {
    if (folders.get(room) === folder) folders.delete(room);
    throw error;
  }
}
