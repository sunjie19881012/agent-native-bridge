import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { thinkingLevels } from '../shared/creation.mjs';
import { workspaceKey } from '../shared/state.mjs';
import { hasDispatchedTurn } from '../shared/conversation.mjs';
import { discussionTasks } from './discussion-tasks.mjs';

const roles = ['host', 'lead', 'participant'];
export const discussionTargets = ['win-codex', 'win-antigravity', 'win-dsh', 'cage-claude'];
const nicknames = { 'win-codex': '约翰', '101-codex': '马克', 'win-dsh': '大肥鱼', '101-dsh': '小肥鱼',
  'cage-claude': '克小姐', 'win-antigravity': '吉米尼' };
const liveStates = ['pending_start', 'active', 'waiting_approval', 'running'];
const doneStates = ['completed', 'failed', 'interrupted', 'cancelled'];
const sizeLimit = 4 * 1024 * 1024;
const resultDeadlineMs = 24 * 60 * 60_000;
const clean = (value, limit) => typeof value === 'string' && value.trim() && value.length <= limit ? value.trim() : '';
const integer = (value, fallback, upper) => value === undefined ? fallback
  : Number.isSafeInteger(value) && value >= 1 && value <= upper ? value : 0;
const bad = message => Object.assign(new Error(message), { status: 400 });
const conflict = message => Object.assign(new Error(message), { status: 409 });
const sameSource = (member, source) => member.target === source?.target && member.sessionId === source?.sessionId;
const canRecall = member => Boolean(member.lostJob && (member.sessionId || member.lostJob.kind === 'ready' || member.lostJob.replacing));

export function mentionedMembers(text, members, author) {
  const order = [...members].sort((a, b) => b.name.length - a.name.length);
  const tokens = new Set();
  const plain = text.replace(/(\*{1,2})([@＠][^*\s]+)\1/gu, '$2');
  for (const match of plain.matchAll(/(?<![a-z0-9._%+-])[@＠]([^\s，。；、：！？」）),;:!?]+)/giu)) {
    const name = match[1].replace(/[.]+$/, '');
    if (name.toLowerCase() === 'all') for (const member of order) tokens.add(member.id);
    else {
      const aliases = order.filter(row => nicknames[row.target] === name);
      const member = order.find(row => row.name === name || row.target === name) ?? (aliases.length === 1 ? aliases[0] : undefined);
      if (member) tokens.add(member.id);
    }
  }
  tokens.delete(author);
  return [...tokens];
}

function publicRoom(room, viewer, full = false) {
  const owner = !viewer || sameSource(room.owner ?? {}, viewer);
  const member = viewer && room.members.find(row => sameSource(row, viewer));
  if (!owner && !member) return null;
  const { messages, members, ...rest } = room;
  const visible = !member || owner ? messages : messages.filter(message =>
    message.author === member.id || (message.round !== 1 || room.round > 1)
      && (full || member.role !== 'participant' || message.to.includes(member.id)));
  return { id: rest.id, title: rest.title, updatedAt: rest.updatedAt, topic: rest.topic, state: rest.state, round: rest.round,
    maxRounds: rest.maxRounds, maxMessages: rest.maxMessages, phase: room.phase, summary: room.summary, summaryPath: room.summaryPath,
    summaryError: room.summaryError, backgroundStatus: room.backgroundStatus, hostNote: room.hostNote, attachments: room.attachments, conclusionDirectory: room.conclusionDirectory,
    members: members.map(member => {
      const { id, name, role, target, model, thinking, workspacePath, sessionId, status, error, existing, ready } = member;
      return { id, name, nickname: nicknames[target], role, target, model, thinking, workspacePath, ...(owner && { sessionId }), status, error, existing, ready,
        recallAvailable: canRecall(member), needsSession: !sessionId };
    }),
    messages: visible };
}

export function createDiscussions({ previous, save, directory, config = {}, adapters, dispatch, cancelDispatch, clock = Date.now }) {
  const rooms = Array.isArray(previous?.rooms) ? previous.rooms : [];
  for (const room of rooms) {
    for (const member of room.members) {
      if (member.job?.stage === 'starting') {
        member.lostJob = member.job;
        member.job = null;
        member.status = canRecall(member) ? 'unanswered' : 'failed';
        member.error = '会话创建时服务断开，请核对目标端。该次创建回执未知。';
      }
    }
  }
  const active = new Set();
  const newDispatches = previous?.newDispatches ?? {};
  let timerTask;
  let stopped = false;
  const persist = () => save(structuredClone({ rooms, newDispatches }));
  const touch = room => { room.updatedAt = clock(); };
  const host = room => room.members.find(member => member.role === 'host');
  const locate = id => rooms.find(room => room.id === id);
  const op = () => 'e8-' + randomUUID();
  const attachmentsText = (rows = [], target) => rows.map(row => '- ' + row.name + '（' + row.type + '）：'
    + row.path + (target === 'cage-claude' && row.paths?.[target] ? '，经 ssh wsl 读取：' + row.paths[target] : '')).join('\n');
  const canManage = (room, viewer) => !viewer || sameSource(room.owner ?? {}, viewer);
  const pending = room => room.members.some(member => member.job);

  function append(room, author, content, attachments = [], { event = true, round = room.round, kind } = {}) {
    const to = mentionedMembers(content, room.members, author);
    const message = { id: randomUUID(), at: clock(), author, content, attachments, to, round, kind, sequence: ++room.sequence };
    room.messages.push(message);
    touch(room);
    if (event && room.state === 'running') {
      const hostId = host(room).id;
      for (const id of to) {
        const member = room.members.find(row => row.id === id);
        if (member.lostJob) {
          if (author === 'owner' || author === hostId) recall(member);
          continue;
        }
        // Explicit mentions bypass observer batching. tick waits for round one and any in-flight reply.
        if (member.sessionId) member.trigger = true;
      }
      const repliesToHost = room.lastHostMessage > 0
        && room.messages.find(row => row.sequence === room.lastHostMessage)?.to.includes(author);
      if (room.round > 1 && (author === 'owner' || to.includes(hostId) || repliesToHost
          || room.sequence - room.eventSequence >= 3)) observers(room, author);
    }
    if (author === host(room).id) {
      room.lastHostMessage = message.sequence;
      if (room.round > 1 && content) room.hostNote = content;
    }
    return message;
  }

  function observers(room, author) {
    room.eventSequence = room.sequence;
    for (const member of room.members) {
      if (member.id !== author && member.role !== 'participant' && member.sessionId && !member.lostJob) member.trigger = true;
    }
  }

  function startClosing(room) {
    room.state = 'closing';
    for (const member of room.members) member.trigger = false;
    touch(room);
  }

  function storeTurn(room, member, job, text, runtime) {
    member.job = null;
    member.status = 'replied';
    member.seen = job.through;
    member.error = null;
    member.lostJob = null;
    if (room.completedOperations?.includes(job.operationId)) return;
    (room.completedOperations ??= []).push(job.operationId);
    if (job.kind === 'ready') {
      let report = {};
      try { report = JSON.parse(/^\s*READY\s+(\{[^\r\n]+\})\s*$/i.exec(text)?.[1]); } catch { /* Report the available native metadata. */ }
      if (!/^\s*READY\b/i.test(text) && !runtime?.model && !runtime?.thinking) {
        room.completedOperations.pop();
        fail(member, '未收到就绪确认', job);
        return;
      }
      member.ready = { model: clean(runtime?.model, 128) || clean(report?.model, 128) || '未报告',
        thinking: clean(runtime?.thinking, 64) || clean(report?.thinking, 64) || '未报告' };
      member.status = 'ready';
      return;
    }
    if (job.kind === 'ready-review') {
      room.phase = 'approve';
      append(room, member.id, '请确认成员的模型与思考强度后开始第 1 轮。\n\n' + readyList(room),
        [], { event: false, round: 0, kind: 'readiness' });
      return;
    }
    if (job.kind === 'background') {
      if (text.trim() === '[无需补充]') {
        room.completedOperations.pop();
        fail(member, '主持人未返回背景摘要，尚未向其他成员发送议题', job);
      } else {
        room.background = text.slice(0, 8000);
        append(room, member.id, room.background, [], { event: false, kind: 'background' });
      }
      return;
    }
    if (text.trim() === '[无需补充]') return;
    if (job.kind === 'summary') {
      room.summary = text;
      return;
    }
    if (room.messages.length < room.maxMessages) {
      append(room, member.id, text, [], { round: job.round });
    }
  }

  function fail(member, error, job = member.job) {
    member.lostJob = job && { ...job };
    member.job = null;
    member.status = 'unanswered';
    member.error = error;
  }

  function recall(member, verifyOnly = false) {
    const job = member.lostJob;
    if (!canRecall(member) || member.job) return false;
    member.job = { ...job, verifyOnly, stage: member.sessionId ? 'recover' : 'ready', deadline: clock() + resultDeadlineMs, missingAnswer: 0, offline: 0, readFailures: 0,
      recallAttempt: (job.recallAttempt ?? 0) + 1 };
    member.status = 'thinking';
    return true;
  }

  function readyList(room) {
    return room.members.map(row => row.name + '（' + row.target + '）：'
      + row.ready.model + ' / ' + row.ready.thinking).join('\n');
  }

  function promptFor(room, member, job) {
    const identity = '讨论「' + room.title + '」，你是「' + member.name + '」。';
    const bounds = member.role === 'host'
      ? '你是主持人。协调讨论并按需用 @成员名 追问。当前只讨论议题。纪要由讨论室保存。'
      : '以只读身份参与讨论。只阅读与分析，不修改文件、不派单。只有有实质补充时才回复，或仅回复 [无需补充]。';
    const original = '议题原文：\n' + room.topic + '\n附件路径及类型（客户端无法查看时可按描述说明）：\n' + attachmentsText(room.attachments, member.target);
    if (job.kind === 'ready') return identity + '\n只确认实际使用的模型与思考强度，暂不开始讨论，也不要调用工具。请回复一行 READY {"model":"实际模型","thinking":"实际思考强度"}。不知道的字段写未报告。';
    if (job.kind === 'ready-review') return identity + '\n以下成员均已返回就绪，请检查后回复 READY，提醒老板确认。\n' + readyList(room);
    if (job.kind === 'background') return [identity, original,
      '请基于你这条会话中已有的对话，为新加入的成员撰写简明的背景摘要。包含问题现状、已查到的结论和目前卡点。'
      + '只保留与本议题相关、可以分享的信息，去掉凭据或无关的会话历史。一次回复正文即可，讨论室会把摘要转给成员。'].join('\n\n');
    if (job.kind === 'initial') return [identity, bounds, original,
      ...(room.background ? ['主持人提供的背景摘要：\n' + room.background] : []),
      '这是第 1 轮，请独立给出你的初步判断。'].join('\n\n');
    const rows = job.kind === 'summary' ? room.messages : room.messages.filter(row =>
      row.sequence > member.seen && row.sequence <= job.through || row.to.includes(member.id) && row.sequence > member.seen);
    const transcript = rows.map(row => (room.members.find(item => item.id === row.author)?.name ?? '老板')
      + '：' + row.content + (row.attachments.length ? '\n' + attachmentsText(row.attachments, member.target) : '')).join('\n\n');
    const cage = member.target === 'cage-claude';
    if (job.kind === 'summary') {
      const positions = room.members.map(member => member.name + '：'
        + (room.messages.findLast(row => row.author === member.id)?.content.slice(0, 1600) ?? '未取得答复')).join('\n');
      return [identity, original, '各方最后一次发言：\n' + positions, cage ? transcript : transcript.slice(-64_000),
        '讨论已收尾。请用 Markdown 给出议题原文、共识、分歧、各方最终立场和待老板决定的事项。',
        '如有已确认的执行任务，另写“## 已确认任务”，严格使用下表，每项一行，同一人可有多项。'
        + '负责人填写单个成员原名（' + room.members.map(row => row.name).join('、') + '），未指定时填“待分配”。'
        + '未约定的交付物和验收标准留空。提议、分歧和待拍板事项不得列入。没有已确认任务时写“## 已确认任务”并在下一行写“无”。不要自行派单。'
        + '\n\n| 负责人 | 任务内容 | 交付物 | 验收标准 |\n|---|---|---|---|'].join('\n\n');
    }
    return [identity, bounds, '第 ' + job.round + ' 轮。主持人纪要：\n' + (room.hostNote ?? '暂无'),
      '增量消息及发给你的提及：\n' + ((cage ? transcript : transcript.slice(-85_000)) || '暂无'), '还需全文时可从讨论室读取。'].join('\n\n');
  }

  async function runMember(room, member) {
    const job = member.job;
    if (!job || active.has(member) || stopped) return;
    if (clock() >= (job.deadline ?? Infinity)) {
      if (job.stage === 'queue') await cancelDispatch?.(job.operationId);
      fail(member, '未取得本轮回执，请在原会话核对');
      await persist();
      return;
    }
    const adapter = adapters[member.target];
    active.add(member);
    try {
      if (job.stage === 'ready' && !member.sessionId) {
        job.stage = 'starting';
        member.status = 'thinking';
        await persist();
        const create = adapter.createDiscussion ?? adapter.create;
        const result = await create.call(adapter, { workspacePath: member.workspacePath, title: room.title + ' · ' + member.name,
          model: member.model, thinking: member.thinking, operationId: job.operationId,
          prompt: '[AGY_BRIDGE_OP:' + job.operationId + ']\n' + job.prompt });
        if (result.result !== 'created' || !result.sessionId) {
          fail(member, result.reason ?? '新建专用会话失败');
        } else {
          member.sessionId = result.sessionId;
          const receipt = result.promptDelivery;
          if (receipt?.result === 'not_sent') fail(member, receipt.reason ?? '首轮发送失败');
          else {
            job.turnId = receipt?.turnId;
            job.opMarker = receipt?.operationId ?? job.operationId;
            job.stage = 'observe';
          }
        }
        await persist();
        return;
      }
      if (job.stage === 'ready' || job.stage === 'queue') {
        if (job.stage !== 'queue') { job.stage = 'queue'; await persist(); }
        const result = await dispatch(member, job, room.id);
        if (member.job !== job) return;
        if (result.result === 'queued') {
          if (member.status !== 'queued') { member.status = 'queued'; await persist(); }
          return;
        }
        member.status = 'thinking';
        if (result.result !== 'accepted') fail(member, result.reason ?? '发送回执未知');
        else {
          job.stage = 'observe';
          job.turnId = result.turnId;
          job.opMarker = job.operationId;
        }
        await persist();
        return;
      }
      let session;
      try { session = await adapter.status(member.sessionId); } catch { /* Repeated timeouts mark the member unanswered. */ }
      if (member.job !== job) return;
      if (!session || session.state === 'offline' || workspaceKey(member.target, session.workspacePath) !== workspaceKey(member.target, member.workspacePath)) {
        if ((job.offline = (job.offline ?? 0) + 1) >= 3) {
          fail(member, '会话暂时无法连接，可在讨论室召回', job);
          await persist();
        }
        return;
      }
      job.offline = 0;
      const latest = session.latestTurn;
      const latestStatus = latest?.status ?? latest?.state;
      if (liveStates.includes(session.state) && (!job.turnId || job.turnId === latest?.id)) return;
      if (job.stage !== 'recover' && !latest?.id) {
        if ((job.missingAnswer = (job.missingAnswer ?? 0) + 1) >= 3) {
          fail(member, '已派发的回答尚未进入讨论框', job);
          await persist();
        }
        return;
      }
      if (job.turnId === latest?.id && latest?.id && !doneStates.includes(latestStatus)) return;
      const requestedTurn = job.turnId;
      let page = await adapter.read(member.sessionId, { limit: 20, maxChars: 24_000, turnId: requestedTurn });
      if (member.job !== job) return;
      const operationId = job.opMarker ?? job.operationId;
      let turn = requestedTurn ?? page.messages.find(row =>
        row.role === 'user' && hasDispatchedTurn([row], row.turnId, operationId))?.turnId;
      if (!turn && adapter.findDispatches) {
        const found = await adapter.findDispatches({ sessionId: member.sessionId, expectedWorkspace: member.workspacePath,
          operationIds: [operationId], turnLimit: 12 });
        if (member.job !== job) return;
        turn = found[operationId];
        if (turn) {
          job.turnId = turn;
          if (!page.messages.some(row => row.turnId === turn)) {
            page = await adapter.read(member.sessionId, { limit: 20, maxChars: 24_000, turnId: turn });
            if (member.job !== job) return;
          }
        }
      }
      job.readFailures = 0;
      if (!turn && job.stage !== 'recover') {
        if (!liveStates.includes(session.state) && (job.missingAnswer = (job.missingAnswer ?? 0) + 1) >= 4) {
          fail(member, '未找到这次派发的回答，可在讨论室召回', job);
          await persist();
        }
        return;
      }
      const answers = page.messages.filter(msg => msg.turnId === turn && msg.role === 'assistant' && msg.phase !== 'commentary');
      const answer = answers.map(msg => msg.text).join('\n\n').trim();
      if (turn && turn === latest?.id && !doneStates.includes(latestStatus)) return;
      if (answer && (turn !== latest?.id || latestStatus === 'completed')) {
        storeTurn(room, member, job, answer, turn === latest?.id ? session.runtime : undefined);
      } else if (job.stage === 'recover' && job.verifyOnly) {
        fail(member, member.error, job);
      } else if (job.stage === 'recover') {
        job.stage = 'ready';
        job.retryDelivery = true;
      } else if ((job.missingAnswer = (job.missingAnswer ?? 0) + 1) >= 3 || doneStates.includes(latestStatus) && latestStatus !== 'completed') {
        fail(member, '本轮结束，未取得公开答复', job);
      }
      await persist();
    } catch (error) {
      if (job.stage === 'starting' || (job.readFailures = (job.readFailures ?? 0) + 1) >= 3) {
        fail(member, error?.code ?? '暂未取得响应，请在讨论室召回', job);
        await persist();
      }
    } finally {
      active.delete(member);
    }
  }

  function prepare(room, member, kind) {
    const job = { kind, stage: 'ready', round: kind.startsWith('ready') ? 0 : room.round, through: room.sequence, operationId: op(), deadline: clock() + resultDeadlineMs };
    const prompt = promptFor(room, member, job);
    job.prompt = member.target === 'cage-claude' ? prompt : prompt.slice(0, 121_000);
    member.job = job;
    member.trigger = false;
    member.status = 'thinking';
  }

  async function tick() {
    for (const room of rooms) {
      if (!['running', 'closing'].includes(room.state)) continue;
      if (room.state === 'running' && !host(room).lostJob && host(room).sessionId) {
        for (const member of room.members) {
          const lost = member.lostJob;
          if (!lost || member.job || member.role === 'host' || !member.sessionId) continue;
          if (!lost.recallAttempt && recall(member)) {
            append(room, 'system', '@' + member.name + ' 暂未回应，已自动召回一次。', [],
              { event: false, round: lost.round, kind: 'recall' });
            await persist();
          } else if (!lost.reported && lost.recallAttempt) {
            lost.reported = true;
            append(room, 'system', '@' + member.name + ' 召回后仍未回应，可继续召回或结束讨论。', [],
              { event: false, round: lost.round, kind: 'recall' });
            await persist();
          }
        }
      }
      if (room.state === 'running' && room.phase === 'check') {
        if (!pending(room) && room.members.every(member => member.ready)) {
          room.phase = 'review';
          prepare(room, host(room), 'ready-review');
          await persist();
        }
        continue;
      }
      if (room.state === 'running' && room.phase && room.phase !== 'discussion') continue;
      if (room.state === 'running' && room.backgroundStatus === 'pending' && !host(room).job) {
        if (host(room).lostJob) continue;
        if (room.background) {
          room.backgroundStatus = 'ready';
          for (const member of room.members.filter(row => row.role !== 'host')) prepare(room, member, 'initial');
        } else {
          room.backgroundStatus = 'failed';
          room.state = 'paused';
        }
        await persist();
      }
      if (room.round === 1 && !pending(room) && room.state === 'running' && !room.members.some(member => member.lostJob)) {
        if (room.maxRounds === 1 || room.messages.length >= room.maxMessages) startClosing(room);
        else { room.round = 2; observers(room); }
      }
      if (room.messages.length >= room.maxMessages && room.state === 'running') startClosing(room);

      if (room.state === 'closing' && !pending(room)) {
        const moderator = host(room);
        if (room.summary) await finish(room);
        else if (moderator.lostJob?.kind === 'summary') continue;
        else if (room.summaryRequested || !moderator.sessionId) {
          room.state = 'failed';
          room.summaryError = moderator.error ?? '主持人未提供纪要';
          await persist();
        } else {
          room.summaryRequested = true;
          prepare(room, moderator, 'summary');
          await persist();
        }
      }
      if (room.state === 'running' && room.round > 1) {
        const chosen = room.members.filter(member => member.trigger && !member.job && !member.lostJob && member.sessionId);
        if (!pending(room) && room.sentRound === room.round) {
          if (room.round >= room.maxRounds) startClosing(room);
          else if (chosen.length) room.round++;
        }
        if (room.state === 'running' && chosen.length) {
          room.sentRound = room.round;
          for (const member of chosen) prepare(room, member, 'followup');
          await persist();
        }
      }
    }
    await Promise.allSettled(rooms.filter(room => ['running', 'closing'].includes(room.state))
      .flatMap(room => room.members.map(member => runMember(room, member))));
  }

  async function finish(room) {
    const where = room.conclusionDirectory;
    const filename = path.join(where, '讨论纪要-' + room.id + '.md');
    try {
      await mkdir(where, { recursive: true });
      await writeFile(filename, '# ' + room.title + '\n\n## 议题原文\n\n' + room.topic + '\n\n' + room.summary + '\n', { flag: 'wx' });
      room.summaryPath = filename;
    } catch (error) {
      if (error.code === 'EEXIST') room.summaryPath = filename;
      else room.summaryError = '纪要已保存在讨论室。写入所选目录失败：' + (error.code ?? '写入失败');
    }
    room.state = 'finished';
    touch(room);
    await persist();
  }

  async function upload(room, rows, targets, viewer) {
    if (rows === undefined || Array.isArray(rows) && !rows.length) return [];
    if (viewer) throw bad('请在讨论室界面上传附件');
    if (!Array.isArray(rows) || rows.length > 8) throw bad('每次最多上传 8 个附件');
    const shared = config.attachmentDirectory;
    const routes = config.attachmentPaths ?? {};
    const storage = path.join(shared || path.join(directory, 'discussion-attachments'), room.id);
    function wslPath(file) {
      const drive = /^([a-z]):[\\/](.*)$/i.exec(file);
      if (drive) return '/mnt/' + drive[1].toLowerCase() + '/' + drive[2].replaceAll('\\', '/');
      const distro = /^\\\\wsl(?:\.localhost|\$)\\[^\\]+(\\.*)$/i.exec(file);
      if (distro) return distro[1].replaceAll('\\', '/');
      return process.platform === 'linux' && path.posix.isAbsolute(file) ? file : null;
    }
    if (targets.includes('cage-claude') && !clean(routes['cage-claude'], 4096) && !wslPath(storage)) {
      throw bad('附件目录需要使用 WSL 可读取的 Windows 盘符或 WSL 共享路径');
    }
    const data = rows.map(row => {
      const name = clean(row?.name, 180)?.replace(/[\x00-\x1f<>:"/\\|?*]/g, '_');
      const type = clean(row?.type, 100) || 'application/octet-stream';
      if (!name || typeof row?.base64 !== 'string' || row.base64.length > Math.ceil(sizeLimit * 4 / 3) + 4
          || !/^[A-Za-z0-9+/]*={0,2}$/.test(row.base64)) throw bad('附件格式无效，单个附件最多 4 MiB');
      const bytes = Buffer.from(row.base64, 'base64');
      if (bytes.length > sizeLimit) throw bad('单个附件最多 4 MiB');
      return { name, type, bytes, filename: randomUUID() + '-' + name };
    });
    if (data.reduce((sum, row) => sum + row.bytes.length, 0) > 16 * 1024 * 1024) throw bad('本次上传合计最多 16 MiB');
    await mkdir(storage, { recursive: true });
    return Promise.all(data.map(async ({ name, type, bytes, filename }) => {
      const file = path.join(storage, filename);
      await writeFile(file, bytes, { flag: 'wx' });
      const paths = Object.fromEntries(targets.filter(target => routes[target])
        .map(target => [target, routes[target].replace(/[\\/]+$/, '') + '/' + room.id + '/' + filename]));
      if (targets.includes('cage-claude') && !paths['cage-claude']) paths['cage-claude'] = wslPath(file);
      return { name, type, path: file, paths };
    }));
  }

  return {
    paused: id => locate(id)?.state === 'paused',
    async dispatchNew(id, create, accepted) {
      if (Object.hasOwn(newDispatches, id)) return newDispatches[id];
      newDispatches[id] = { result: 'unknown', reason: 'creation_receipt_unavailable' };
      await persist();
      const result = await create();
      await accepted(result);
      newDispatches[id] = result;
      await persist();
      return result;
    },
    async action(body, viewer) {
      if (stopped) throw conflict('讨论室正在停止');
      if (body.action === 'list') {
        return { rooms: rooms.map(room => publicRoom(room, viewer)).filter(Boolean)
          .map(({ id, title, state, round, updatedAt }) => ({ id, title, state, round, updatedAt })).reverse() };
      }
      if (body.action === 'create') {
        const prior = body.requestId && rooms.find(room => room.requestId === body.requestId && canManage(room, viewer));
        if (prior) return { room: publicRoom(prior, viewer) };
        const title = clean(body.title, 120);
        const topic = clean(body.topic, 24_000);
        const maxRounds = integer(body.maxRounds, 6, 40);
        const maxMessages = integer(body.maxMessages, 60, 300);
        if (!title || !topic || !maxRounds || !maxMessages || !Array.isArray(body.members)
            || body.members.length < 1 || body.members.length > 12 || maxMessages < body.members.length) throw bad('检查议题、上限和成员数量');
        const members = await Promise.all(body.members.map(async (raw, index) => {
          const { name, role, model, thinking, existingSessionId } = raw ?? {};
          const self = existingSessionId === 'self';
          if (self && !viewer) throw bad('当前会话仅可从已认证的 Cage MCP 选择');
          const target = self ? viewer.target : raw?.target;
          const workspacePath = self ? viewer.expectedWorkspace : raw?.workspacePath;
          const sessionId = self ? viewer.sessionId : existingSessionId;
          const existing = existingSessionId !== undefined;
          if (!discussionTargets.includes(target)) throw bad('讨论室仅接收本机端，101 不参与讨论。独立派单仍可选择 101。');
          if (existing && (role !== 'host' || !clean(sessionId, 200) || model !== undefined || thinking !== undefined)) {
            throw bad('只有主持人可以选现有会话，模型与思考强度沿用原会话');
          }
          if (!clean(name, 48) || /[\s@＠，。；、：！？,;:!?]/u.test(name) || name.toLowerCase() === 'all'
              || typeof target !== 'string' || !Object.hasOwn(adapters, target) || !(existing ? adapters[target]?.send : adapters[target]?.create)
              || !roles.includes(role) || !clean(workspacePath, 4096) || !workspaceKey(target, workspacePath)
              || model !== undefined && !clean(model, 128) || thinking !== undefined && !thinkingLevels.includes(thinking)) {
            throw bad('检查成员名称、身份、端、工作区、模型和思考强度');
          }
          if (target === 'win-dsh' && (model || thinking)) {
            throw bad(target + ' 沿用原生会话的模型和思考强度');
          }
          if (existing) {
            const observed = await Promise.resolve().then(() => adapters[target].status(sessionId)).catch(() => null);
            if (!observed || observed.sessionId !== sessionId
                || observed.canSend === false && !liveStates.includes(observed.state)
                || workspaceKey(target, observed.workspacePath) !== workspaceKey(target, workspacePath)) {
              throw bad('无法核对主持人会话或该会话当前无法接收消息');
            }
          }
          return { id: 'member-' + (index + 1), name, target, role, workspacePath, model, thinking,
            ...(existing && { existing, sessionId }), status: 'waiting', seen: 0 };
        }));
        if (members.filter(member => member.role === 'host').length !== 1
            || new Set(members.map(member => member.name.toLowerCase())).size !== members.length) throw bad('需要一位主持人，并为每位成员使用不同名称');
        const specified = clean(body.conclusionDirectory, 4096);
        if (body.conclusionDirectory && (viewer || !specified || !path.isAbsolute(specified))) throw bad('纪要目录须由老板在看板配置为本机绝对路径');
        const conclusionDirectory = specified || config.conclusionDirectory || path.join(directory, 'discussion-minutes');
        const room = { id: randomUUID(), title, topic, state: 'running', round: 1, sequence: 0, eventSequence: 0, members,
          messages: [], phase: 'check', owner: viewer ?? null, maxRounds, maxMessages, conclusionDirectory, updatedAt: clock(),
          requestId: clean(body.requestId, 120) };
        room.attachments = await upload(room, body.attachments, [...new Set(members.map(member => member.target))], viewer);
        const retry = room.requestId && rooms.find(item => item.requestId === room.requestId && canManage(item, viewer));
        if (retry) return { room: publicRoom(retry, viewer) };
        for (const member of members) prepare(room, member, 'ready');
        rooms.push(room);
        await persist();
        return { room: publicRoom(room, viewer) };
      }
      const room = locate(body.roomId);
      const projection = room && publicRoom(room, viewer, body.full === true);
      if (!projection) throw Object.assign(new Error('讨论不存在或当前会话没有权限'), { status: 404 });
      if (body.action === 'read') {
        if (!viewer && (room.summary || room.hostNote)) {
          projection.tasks = discussionTasks(room.summary || room.hostNote, projection.members, { confirmedOnly: !room.summary });
        }
        return { room: projection };
      }
      if (body.action === 'confirm-ready' && canManage(room, viewer) && room.phase === 'approve' && room.state === 'running') {
        room.phase = 'discussion';
        if (host(room).existing) {
          room.backgroundStatus = 'pending';
          prepare(room, host(room), 'background');
        } else for (const member of room.members) prepare(room, member, 'initial');
      } else if (body.action === 'readiness' && canManage(room, viewer) && ['check', 'approve', 'review'].includes(room.phase)) {
        const member = room.members.find(row => row.id === body.memberId);
        if (!member?.sessionId || member.job || pending(room)) throw conflict('请等候本轮就绪确认');
        const model = clean(body.model, 128);
        const thinking = thinkingLevels.includes(body.thinking) ? body.thinking : '';
        if ((model || thinking) && !['win-codex', 'win-antigravity'].includes(member.target)) {
          throw bad('此端无法从讨论室修改现有会话设置。可以在客户端调整后重报，或接受当前配置。');
        }
        if (body.useNative === true) { member.model = undefined; member.thinking = undefined; }
        if (model) member.model = model;
        if (thinking) member.thinking = thinking;
        member.ready = null;
        room.phase = 'check';
        prepare(room, member, 'ready');
      } else if (['recall', 'recheck'].includes(body.action) && ['running', 'closing'].includes(room.state)) {
        const sender = room.members.find(member => sameSource(member, viewer));
        const member = room.members.find(row => row.id === body.memberId || row.name === body.memberId);
        const verifyOnly = body.action === 'recheck';
        if ((!canManage(room, viewer) && sender?.role !== 'host') || !member
            || verifyOnly && !member.sessionId || room.state === 'closing' && member.lostJob?.kind !== 'summary' || !recall(member, verifyOnly)) {
          throw conflict('该成员当前没有可召回的派发');
        }
      } else if (body.action === 'reinvite' && canManage(room, viewer) && ['running', 'closing'].includes(room.state)) {
        const member = room.members.find(row => row.id === body.memberId);
        const job = member?.lostJob;
        const adapter = member && adapters[member.target];
        if (!member || !canRecall(member) || member.job || !(adapter?.createDiscussion || adapter?.create)
            || room.state === 'closing' && job.kind !== 'summary') {
          throw conflict('成员没有可以换会话重试的派发');
        }
        // This is a different destination. Keep the room and the question,
        // but do not reuse the operation sent to the previous session.
        member.sessionId = undefined;
        member.existing = false;
        member.lostJob = null;
        member.error = null;
        member.status = 'thinking';
        member.job = { kind: job.kind, prompt: job.prompt, stage: 'ready', round: job.round, through: job.through, replacing: true,
          deadline: clock() + resultDeadlineMs, operationId: op() };
      } else if (body.action === 'post') {
        const sender = room.members.find(member => sameSource(member, viewer));
        const author = sender?.role === 'host' ? sender.id : canManage(room, viewer) ? 'owner' : sender.id;
        if (room.state !== 'running' || room.messages.length >= room.maxMessages) throw conflict('讨论当前不接收新消息');
        if (author !== 'owner' && (room.round === 1 || room.members.find(row => row.id === author).role !== 'host')) {
          throw conflict('首轮独立作答，随后仅主持人可主动通过 MCP 发言');
        }
        const message = clean(body.message, 24_000);
        const attachments = await upload(room, body.attachments, [...new Set(room.members.map(member => member.target))], viewer);
        if (!message && !attachments.length) throw bad('请输入发言或添加附件');
        if (room.state !== 'running' || room.messages.length >= room.maxMessages) throw conflict('讨论当前不接收新消息');
        append(room, author, message, attachments, { round: room.round === 1 ? 0 : room.round });
      } else if (canManage(room, viewer) && body.action === 'pause' && room.state === 'running') room.state = 'paused';
      else if (canManage(room, viewer) && body.action === 'resume' && room.state === 'paused' && room.backgroundStatus !== 'failed') room.state = 'running';
      else if (canManage(room, viewer) && body.action === 'finish' && ['running', 'paused'].includes(room.state)) {
        const cancelling = [];
        for (const member of room.members) {
          if (member.job?.stage === 'queue') cancelling.push(member.job.operationId);
          if (['ready', 'queue'].includes(member.job?.stage)) {
            member.job = null;
            member.status = 'waiting';
          }
        }
        startClosing(room);
        await Promise.all(cancelling.map(id => cancelDispatch?.(id)));
      } else throw conflict('当前状态不支持这项操作');
      touch(room);
      await persist();
      return { room: publicRoom(room, viewer) };
    },
    async tick() {
      if (stopped) return;
      return timerTask ??= tick().finally(() => { timerTask = undefined; });
    },
    async close() { stopped = true; await timerTask; await persist(); }
  };
}
