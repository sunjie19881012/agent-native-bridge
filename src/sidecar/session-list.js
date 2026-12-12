const rail = byId('views');
const detail = byId('session-info');
const narrowBoard = window.matchMedia('(max-width:1100px)');
let activeView = 'all';
let selectedSession;
let grouped = false;
try { grouped = window.localStorage.getItem('agent-native-bridge.grouped') === 'true'; } catch { /* optional */ }

function syncLayout() {
  for (const panel of [rail, detail]) {
    if (narrowBoard.matches) panel.setAttribute('popover', 'auto');
    else panel.removeAttribute('popover');
  }
}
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
  grouped = !grouped;
  activeView = 'all';
  try { window.localStorage.setItem('agent-native-bridge.grouped', String(grouped)); } catch { /* optional */ }
  byId('filters').hidePopover();
  render();
};
function chooseView(view, target = 'all') {
  activeView = view;
  selectedTarget = target;
  selectedSession = undefined;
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
  const control = button('', () => {
    selectedSession = key;
    render();
    if (narrowBoard.matches) detail.showPopover();
  }, selected);
  control.className = 'session-item' + (current ? ' paired' : '');
  const title = el('strong', '', row.title || row.sessionId);
  title.title = title.textContent;
  if (pref.starred) title.append(el('span', 'star', ' ★'));
  const directory = row.workspacePath?.split(/[\\/]+/).filter(Boolean).at(-1);
  const source = [person, client, row.cli && '后台 CLI'].filter(Boolean).join(' · ');
  const subtitle = el('span', 'session-source', source + (directory ? ' / ' + directory : ''));
  subtitle.title = row.workspacePath || source;
  const status = queued && code !== 'waiting_approval' ? 'queued' : code;
  const badge = el('span', 'badge ' + status, (status === 'queued' ? '回推排队' : labels[code] || '待确认') + (fresh ? ' · 新回复' : ''));
  control.append(portrait(row.target), title, subtitle, badge, el('time', '', shortTime(row.updatedAt)));
  const reply = summaries.get(key)?.messages?.findLast(m => m.role === 'assistant')?.text;
  const preview = row.question?.summary || pref.returnError || (queued && '回推排队中 · 第 ' + queued.position + ' 位')
    || pref.returnNotice || reply || (pref.mainSession && '主会话：' + mainSessionLabel(pref.mainSession))
    || [row.runtime?.model, row.runtime?.thinking, row.runtime?.stage].filter(Boolean).join(' · ') || row.workspacePath;
  if (preview) control.append(el('span', 'session-preview', preview));
  return control;
}

function sessionDetail(item) {
  if (!item) {
    detail.replaceChildren();
    if (narrowBoard.matches) detail.hidePopover();
    return;
  }
  const { row, info, watched, key } = item;
  const [person, client] = agentProfiles[row.target];
  const identity = el('div', 'detail-header');
  const close = button('×', () => detail.hidePopover());
  close.setAttribute('aria-label', '关闭会话详情');
  identity.append(portrait(row.target), el('strong', '', person), el('small', '', client), close);
  const content = info.readOnly ? compactSession(row, info.reachable, state.prefs.sessions, watched, true)
    : card(row, info.reachable, state.prefs.sessions, watched);
  const focused = detail.contains(document.activeElement) ? document.activeElement : null;
  const dispatch = content.querySelector('details.workspace');
  const old = detail.dataset.key === key && detail.querySelector('details.workspace');
  // Keep an unsent follow-up (including reviewer selection) through heartbeat updates.
  if (dispatch && old && dispatch.dataset.binding === old.dataset.binding && (old.open || old.querySelector('textarea').value)) dispatch.replaceWith(old);
  if (detail.dataset.key !== key) detail.scrollTop = 0;
  detail.dataset.key = key;
  detail.replaceChildren(identity, content);
  if (focused?.isConnected) focused.focus({ preventScroll: true });
}

function renderSessions(configured, currentId, onlyCurrent) {
  const list = byId('targets');
  const nav = byId('view-list');
  const clients = byId('target-tabs');
  const rows = sessionRows(configured, currentId, onlyCurrent);
  const visible = rows.filter(item => !item.pref.hidden);
  const filters = [
    ['all', '全部会话', 'grid', visible],
    ['approval', '等你确认', 'help', visible.filter(i => i.code === 'waiting_approval')],
    ['active', '运行中', 'bolt', visible.filter(i => i.code === 'active')],
    ['queued', '回推排队', 'clock', visible.filter(i => i.queued)],
    ['starred', '我的星标', 'star', visible.filter(i => i.pref.starred)],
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
    if (!matches.length && !selected && id === 'hidden') continue;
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
    const count = info.reachable ? String(matches.length) : info.sampledAt ? '离线' : '待同步';
    tab.append(portrait(target), el('span', '', label), el('small', '', count));
    tab.title = info.error?.message || target;
    clients.append(tab);
    if (shownTarget === target) { title.textContent = label; results = matches; }
  }
  renderUsage(shownTarget);
  const selected = results.find(i => i.key === selectedSession) ?? results[0];
  selectedSession = selected?.key;
  for (const item of results) list.append(sessionButton(item, item === selected));
  if (!results.length) {
    const empty = el('div', 'empty-scope');
    empty.append(el('p', 'muted', state.targets[shownTarget]?.error?.message ||
      (onlyCurrent ? '当前对话暂无匹配会话' : '暂无匹配会话')), button('显示全部会话', showAllSessions));
    list.append(empty);
  }
  sessionDetail(selected);
}
