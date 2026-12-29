const rail = byId('views');
const detail = byId('session-info');
const narrowBoard = window.matchMedia('(max-width:1100px)');
let activeView = 'all';
let reader;
let grouped = false;
try { grouped = window.localStorage.getItem('agent-native-bridge.grouped') === 'true'; } catch { /* optional */ }

function syncLayout() {
  for (const panel of [rail, detail]) {
    if (narrowBoard.matches) panel.setAttribute('popover', 'auto');
    else panel.removeAttribute('popover');
  }
  if (narrowBoard.matches && reader && !byId('direct-message').open) detail.showPopover();
}
detail.addEventListener('toggle', event => {
  if (event.newState === 'closed' && narrowBoard.matches && reader && !byId('direct-message').open && !detail.matches(':popover-open')) closeReader();
});
byId('direct-message').addEventListener('close', syncLayout, nativePanel?.listenerOptions);
syncLayout();
narrowBoard.addEventListener('change', syncLayout, nativePanel?.listenerOptions);
setupGallery(byId('album'));
byId('filters').addEventListener('toggle', event => {
  if (event.newState !== 'open') return;
  const bounds = byId('filter').getBoundingClientRect();
  const panel = event.target;
  panel.style.left = Math.max(0, bounds.right - panel.offsetWidth) + 'px';
  panel.style.top = Math.max(0, Math.min(bounds.bottom + 4, window.innerHeight - panel.offsetHeight)) + 'px';
});
byId('group-mode').onclick = () => {
  if (reader) closeReader();
  grouped = !grouped;
  activeView = 'all';
  try { window.localStorage.setItem('agent-native-bridge.grouped', String(grouped)); } catch { /* optional */ }
  byId('filters').hidePopover();
  render();
};
function chooseView(view, target = 'all') {
  activeView = view;
  selectedTarget = target;
  reader = undefined;
  if (narrowBoard.matches) rail.hidePopover();
  byId('targets').scrollTop = 0;
  render();
}

function sessionRows(configured, currentId, onlyCurrent) {
  const queue = new Map();
  for (const job of state.dispatchQueue ?? []) {
    if (!job.returnFor) continue;
    queue.set(job.returnFor, job);
    const destination = job.target + ':' + job.sessionId;
    if (!queue.has(destination)) queue.set(destination, job);
  }
  const entries = [];
  for (const target of configured) {
    const info = state.targets[target];
    const monitored = new Map(info.sessions.map(row => [row.sessionId, row]));
    for (const row of mergedSessions(info, monitored).values()) {
      const key = target + ':' + row.sessionId;
      const pref = state.prefs.sessions[key] ?? {};
      const current = isCurrentSession(pref, currentId);
      if (onlyCurrent && (!current || pref.hidden)) continue;
      const [person, client] = agentProfiles[target];
      if (searchQuery && !matchesQuery({ ...row, title: [row.title, person, client, target].join(' ') }, searchQuery)) continue;
      const watched = monitored.has(row.sessionId);
      const code = cardState(row, info.reachable, watched);
      const fresh = hasNewReply(row, code);
      const priority = Number(current) * 16 + Number(code === 'waiting_approval') * 8
        + Number(code === 'active') * 4 + (fresh ? 2 : 0) + (pref.starred ? 1 : 0);
      entries.push({ row, info, watched, key, current, pref, code, fresh, queued: queue.get(key), priority });
    }
  }
  return entries.sort((a,b) => b.priority - a.priority || (Date.parse(b.row.updatedAt) || 0) - (Date.parse(a.row.updatedAt) || 0));
}

function sessionButton(item, selected) {
  const { row, key, code, fresh, pref, queued, current } = item;
  const [person, client] = agentProfiles[row.target];
  const own = isOwnSession(row);
  const control = own ? el('button') : button('', () => {
    if (reader?.key !== key) {
      reader = { key, tab: 'messages', scroll: 0, follow: true };
      void loadRecord(item);
    }
    if (narrowBoard.matches) detail.showPopover();
  }, selected);
  control.className = 'session-item' + (own ? ' own-session' : current ? ' paired' : '');
  if (own) {
    control.type = 'button';
    control.disabled = true;
    control.setAttribute('aria-current', 'true');
  }
  const title = el('strong', '', row.title || row.sessionId);
  title.title = title.textContent;
  if (row.roomCount) title.append(el('span', 'muted', ' · ' + row.roomCount + ' 间讨论'));
  if (pref.starred) title.append(el('span', 'star', ' ★'));
  const directory = row.workspacePath?.split(/[\\/]+/).filter(Boolean).at(-1);
  const source = [row.temporary && temporaryLabel(row), row.discussion && discussionLabel(row, true), person, client, desktopLabel(row), row.cli && '后台 CLI'].filter(Boolean).join(' · ');
  const mode = row.runtime?.approvalMode;
  const notice = codexApprovalNotice(mode);
  const subtitle = el('span', 'session-source', source + (directory ? ' / ' + directory : ''));
  if (!own && notice && mode !== 'codex-auto') {
    const warning = el('span', 'codex-approval-warning', codexWarningLabel(mode) + ' · ');
    warning.title = notice;
    subtitle.prepend(warning);
  }
  subtitle.title = [row.discussion && discussionLabel(row), row.workspacePath || source].filter(Boolean).join('\n');
  const status = queued && code !== 'waiting_approval' ? 'queued' : code;
  const label = status === 'queued' ? '回推排队' : code === 'waiting_approval' && row.question ? '待审批' : labels[code] || '待确认';
  const badge = own ? ownSessionBadge(row) : el('span', 'badge ' + status, label + (fresh ? ' · 新回复' : ''));
  control.append(portrait(row.target), title, subtitle, badge, el('time', '', shortTime(row.updatedAt)));
  if (own) return control;
  const reply = summaries.get(key)?.messages?.findLast(m => m.role === 'assistant')?.text;
  const preview = row.question?.summary || row.bridgeIssue || pref.returnError || (queued && '回推排队中 · 第 ' + queued.position + ' 位')
    || pref.returnNotice || backgroundWarning(row) || reply || (pref.mainSession && '主会话：' + mainSessionLabel(pref.mainSession))
    || [row.runtime?.model, row.runtime?.thinking, (!notice || mode === 'codex-auto') && approvalLabel(mode), row.runtime?.stage].filter(Boolean).join(' · ') || row.workspacePath;
  if (preview) {
    const warning = preview === row.bridgeIssue;
    const line = el('span', warning ? 'session-preview bridge-warning' : 'session-preview', preview);
    if (warning) line.title = preview;
    control.append(line);
  }
  return control;
}

function closeReader() {
  reader = undefined;
  render();
}

function recordVersion(row) {
  return JSON.stringify([row.latestTurn?.id, row.latestTurn?.status, row.state, row.updatedAt]);
}

// Only the explicitly opened reader can follow new turns and mark them read.
async function loadRecord({ row, info, key }) {
  const current = reader;
  if (current?.key !== key || current.loading || isOwnSession(row)) return;
  current.tab = 'messages';
  current.loading = true;
  current.version = recordVersion(row);
  current.error = '';
  render();
  if (!info.readOnly && info.reachable) {
    const params = new URLSearchParams({ target: row.target, sessionId: row.sessionId, view: 'reader' });
    try {
      const result = await request('/api/summary?' + params);
      if (reader !== current) return;
      current.result = { ...result, checkedAt: Date.now() };
      current.history = null;
      if (row.unread) void readState();
    } catch {
      if (reader !== current) return;
      current.error = '读取失败，请重试';
    }
  }
  current.loading = false;
  render();
}

function readerInfo({ row, pref }) {
  const meta = el('dl', 'reader-info');
  if (row.roomCount) {
    const rooms = el('dd', '');
    rooms.append(button('查看关联讨论室 · ' + row.roomCount, () => openDiscussions(new URLSearchParams({
      dashboard: '1', mainTarget: row.target, mainSession: row.sessionId
    }))));
    meta.append(el('dt', '', '结论接收'), rooms);
  }
  const runtime = row.runtime ?? {};
  for (const [label, value] of [
    ['工作区', row.workspacePath], ['主会话', mainSessionLabel(pref.mainSession)],
    ['模型', runtime.model], ['思考强度', runtime.thinking], ['审批模式', codexApprovalNotice(runtime.approvalMode) || approvalLabel(runtime.approvalMode)], ['阶段', runtime.stage],
    ['耗时', elapsedTime(runtime)], ['Token', Number.isFinite(runtime.tokens) ? runtime.tokens.toLocaleString() : ''],
    ['最后活动', row.updatedAt && new Date(row.updatedAt).toLocaleString('zh-CN')],
    ['客户端', row.target], ['会话 ID', row.sessionId]
  ]) {
    if (value) meta.append(el('dt', '', label), el('dd', '', value));
  }
  return meta;
}

let readerSize;
function sessionDetail(item) {
  readerSize?.disconnect();
  if (!item) {
    reader = undefined;
    detail.replaceChildren();
    if (narrowBoard.matches && detail.matches(':popover-open')) detail.hidePopover();
    return;
  }
  const { row, info, key, pref, code } = item;
  const [person, client] = agentProfiles[row.target];
  const head = el('div', 'reader-head');
  const identity = el('div', 'detail-header');
  const author = el('div', 'reader-author');
  author.append(el('strong', '', person), el('small', '', client));
  identity.append(portrait(row.target), author);
  const close = button('← 返回', closeReader);
  close.className = 'reader-back';
  close.setAttribute('aria-label', '返回会话列表');
  const title = el('h2', '', row.title || row.sessionId);
  title.title = title.textContent;
  const meta = el('div', 'reader-meta');
  meta.append(sessionBadge(row, code, info.reachable));
  if (row.backgroundIssue) meta.append(el('span', 'pair-badge', backgroundWarning(row)));
  if (row.desktop) meta.append(el('span', 'pair-badge', desktopLabel(row)));
  if (row.temporary) meta.append(el('span', 'pair-badge', temporaryLabel(row)));
  if (row.discussion) meta.append(el('span', 'pair-badge', discussionLabel(row)));
  const model = [row.runtime?.model, row.runtime?.thinking, approvalLabel(row.runtime?.approvalMode)].filter(Boolean).join(' · ');
  if (model) {
    const engine = el('span', 'reader-model', model);
    engine.title = model;
    meta.append(engine);
  }
  if (row.workspacePath) {
    const folder = el('span', 'reader-folder', row.workspacePath.split(/[\\/]+/).filter(Boolean).at(-1) || row.workspacePath);
    folder.title = row.workspacePath;
    meta.append(folder);
  }
  const duration = elapsedTime(row.runtime);
  if (duration) meta.append(el('span', '', duration));
  head.append(identity, title, meta);
  if (row.bridgeIssue) head.append(el('div', 'bridge-warning', row.bridgeIssue));
  const notice = codexApprovalNotice(row.runtime?.approvalMode);
  if (notice && row.runtime.approvalMode !== 'codex-auto') head.append(el('div', 'codex-approval-warning', notice));
  const footer = el('footer', 'reader-footer');
  if (!info.readOnly) {
    const { primary, secondary } = sessionActions(row, key, pref, info.reachable, code, true);
    identity.append(secondary);
    footer.append(primary);
  } else footer.append(el('span', 'muted', '此端仅提供会话目录'));
  identity.append(close);

  const tabs = el('div', 'reader-tabs');
  const grants = info.readOnly ? [] : row.cli?.readGrants ?? [];
  const pages = [['messages', '会话记录'], ['info', '基本信息']];
  if (grants.length) pages.push(['grants', '读取授权 ' + grants.length]);
  else if (reader.tab === 'grants') reader.tab = 'messages';
  for (const [tab, label] of pages) {
    tabs.append(button(label, () => {
      if (reader.tab === tab) return;
      reader.tab = tab;
      render();
    }, reader.tab === tab));
  }
  if (!info.readOnly && reader.tab === 'messages') {
    const reload = button(reader.loading ? '读取中…' : '重新读取', () => loadRecord(item));
    reload.disabled = reader.loading || !info.reachable;
    tabs.append(reload);
  }
  head.append(tabs);

  const view = el('div', 'reader-view');
  if (!info.readOnly && code === 'waiting_approval') view.append(approvalBox(row));
  const body = el('div', 'reader-body');
  view.append(body);
  const reading = reader.tab === 'messages';
  if (reading) {
    if (!info.readOnly) {
      appendActivity(body, row, key, pref, code, reader);
      appendReturnStatus(body, row, key, pref);
    }
    const notice = info.readOnly ? '此端暂不支持读取对话' : !info.reachable ? labels[connectionState(info)] + '，连接恢复后可重新读取'
      : reader.error || (reader.loading && !reader.result ? '正在读取最近的对话…' : '');
    if (notice) body.append(el('p', 'reader-notice', notice));
    if (reader.result) {
      reader.history ??= summaryContent(reader.result, person);
      body.append(reader.history);
    }
  } else if (reader.tab === 'grants') {
    for (const grant of grants) {
      const line = el('div', 'actions');
      const scope = grant.scope === 'directory' ? '本会话可读目录及子目录' : '本会话可读文件';
      const revoke = button('撤销授权', async () => {
        revoke.disabled = true;
        try {
          await request('/api/agy-cli', { action: 'revoke-read', sessionId: row.sessionId,
            expectedWorkspace: row.workspacePath, grantId: grant.id });
          feedback('已撤销读取授权');
        } catch (error) { feedback(error.message); }
        finally { await refresh(); revoke.disabled = false; }
      });
      line.append(el('span', 'workspace', scope + ' · ' + grant.path), revoke);
      body.append(line);
    }
  } else body.append(readerInfo(item));
  detail.replaceChildren(head, view, footer);
  if (reading) {
    const current = reader;
    const changed = () => !row.cli && current.result && !current.loading && info.reachable && !info.readOnly
      && current.version !== recordVersion(row);
    const latest = button('↓ 回到最新', () => {
      body.scrollTop = body.scrollHeight;
      current.follow = true;
      latest.hidden = true;
      if (changed()) void loadRecord(item);
    });
    latest.className = 'reader-latest';
    latest.hidden = current.follow;
    view.append(latest);
    const restore = () => {
      if (reader !== current || !body.isConnected) return;
      body.scrollTop = current.follow ? body.scrollHeight : current.scroll;
    };
    restore();
    body.onscroll = () => {
      if (reader !== current || !body.isConnected) return;
      current.scroll = body.scrollTop;
      current.follow = body.scrollHeight - body.clientHeight - current.scroll < 44;
      latest.hidden = current.follow;
      if (current.follow && changed()) void loadRecord(item);
    };
    if (typeof ResizeObserver !== 'undefined') {
      readerSize = new ResizeObserver(restore);
      readerSize.observe(body);
    }
    if (current.follow && changed()) queueMicrotask(() => {
      if (reader === current && current.tab === 'messages' && body.isConnected && changed()) void loadRecord(item);
    });
  }
}

function renderSessions(configured, currentId, onlyCurrent) {
  const list = byId('targets');
  const nav = byId('view-list');
  const clients = byId('target-tabs');
  const rows = sessionRows(configured, currentId, onlyCurrent);
  const available = rows.filter(item => !item.pref.hidden);
  const includeDiscussions = onlyCurrent || Boolean(searchQuery.trim());
  const visible = available.filter(i => (!i.row.discussion && !i.row.temporary) || includeDiscussions
    || activeDiscussion(i.row) || (i.row.discussion && i.pref.starred) || i.queued || i.pref.returnError || discussionAlert(i.row, i.code));
  const filters = [
    ['all', '全部会话', 'grid', visible],
    ['approval', '等你确认', 'help', visible.filter(i => i.code === 'waiting_approval')],
    ['active', '运行中', 'bolt', visible.filter(i => i.code === 'active')],
    ['queued', '回推排队', 'clock', visible.filter(i => i.queued)],
    ['starred', '我的星标', 'star', available.filter(i => i.pref.starred)],
    ['discussions', '讨论室会话', 'folder', available.filter(i => i.row.discussion)],
    ['temporary', '临时会话', 'folder', available.filter(i => i.row.temporary)],
    ['hidden', '已隐藏', 'folder', rows.filter(i => i.pref.hidden)]
  ];
  nav.replaceChildren();
  clients.hidden = false;
  clients.replaceChildren(el('h3', '', '客户端'));
  const title = byId('view-title');
  let results;
  shownTarget = configured.includes(selectedTarget) ? selectedTarget : 'all';
  for (const [id, label, icon, matches] of filters) {
    const selected = shownTarget === 'all' && activeView === id;
    if (!matches.length && !selected && ['hidden', 'discussions', 'temporary'].includes(id)) continue;
    const tab = button('', () => chooseView(id), selected);
    tab.append(byId('icon-' + icon).content.cloneNode(true), el('span', '', label), el('small', '', String(matches.length)));
    nav.append(tab);
    if (selected) { title.textContent = label; results = matches; }
  }
  for (const target of configured) {
    const [, label] = agentProfiles[target];
    const matches = visible.filter(i => i.row.target === target);
    const tab = button('', () => chooseView('all', target), shownTarget === target);
    const info = state.targets[target];
    const count = info.reachable ? String(matches.length) : labels[connectionState(info)];
    tab.append(portrait(target), el('span', '', label), el('small', '', count));
    tab.title = info.error?.message || target;
    clients.append(tab);
    if (shownTarget === target) { title.textContent = label; results = matches; }
  }
  renderUsage(shownTarget);
  const selected = results.find(i => i.key === reader?.key && !isOwnSession(i.row));
  byId('board').classList.toggle('reading', Boolean(selected));
  const groupRooms = activeView === 'all' && !includeDiscussions;
  const discussions = groupRooms ? results.filter(i => activeDiscussion(i.row)) : [];
  if (discussions.length) {
    list.append(el('h3', 'catalog-scope', '讨论室 · ' + discussions.length));
    for (const item of discussions) list.append(sessionButton(item, item === selected));
    if (results.length > discussions.length) list.append(el('h3', 'catalog-scope', '日常会话'));
  }
  for (const item of results) {
    if (!groupRooms || !activeDiscussion(item.row)) list.append(sessionButton(item, item === selected));
  }
  if (!results.length) {
    const empty = el('div', 'empty-scope');
    empty.append(el('p', 'muted', state.targets[shownTarget]?.error?.message ||
      (onlyCurrent ? '当前对话暂无匹配会话' : '暂无匹配会话')), button('显示全部会话', showAllSessions));
    list.append(empty);
  }
  sessionDetail(selected);
}
