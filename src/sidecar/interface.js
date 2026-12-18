function versionControl(page, capture) {
  const get = id => document.getElementById(id);
  const toggle = get('cc-version'), info = get('cc-build-info'), note = get('cc-update-note'), reload = get('cc-reload');
  const native = window.codexCommandCenter;
  const key = 'agent-command-center.update.' + page;
  let resume = native?.resume;
  if (!native) {
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(key));
      window.sessionStorage.removeItem(key);
      if (saved?.expires > Date.now()) resume = saved;
    } catch { /* 有些宿主禁用会话存储 */ }
  }
  let installed;
  if (!toggle || !info) return { update() {} };
  info.textContent = '当前面板  ' + panelBuild + '\n正在读取服务版本…';
  const stuck = resume?.from === panelBuild;
  if (stuck) {
    note.textContent = '客户端仍在使用旧页面，请重新打开指挥中心侧栏。';
    get('cc-build').showPopover?.();
  }
  reload.onclick = async () => {
    if (reload.disabled || !installed || installed === panelBuild) return;
    const state = capture();
    if (typeof state === 'string') { note.textContent = state; return; }
    const saved = { ...state, page, from: panelBuild, expires: Date.now() + 300000 };
    reload.disabled = true;
    if (native) {
      const screen = get('screen');
      if (screen) screen.inert = true;
      note.textContent = '正在加载新版面板…';
      try {
        const receipt = await native.request('/panel/resume', saved);
        if (!receipt?.saved) throw new Error();
        await native.update(installed, saved);
      } catch {
        reload.disabled = false;
        note.textContent = '未能加载新版，已保留当前页面。请先保存草稿，再在本对话重新打开指挥中心。';
      } finally {
        if (screen) screen.inert = false;
      }
      return;
    }
    try {
      window.sessionStorage.setItem(key, JSON.stringify(saved));
    } catch {
      reload.disabled = false;
      note.textContent = '无法暂存当前页面，已取消更新。请先保存草稿。';
      return;
    }
    try { window.location.reload(); }
    catch { note.textContent = '客户端禁止自动重载，请在当前对话重新打开侧栏。'; }
  };
  return { resume, update(versions) {
    if (!versions) return;
    installed = Object.hasOwn(versions, 'installed') ? versions.installed : versions.ui;
    const next = Boolean(installed && installed !== panelBuild);
    toggle.dataset.update = next ? 'yes' : 'no';
    toggle.textContent = next ? '更新 ↑' : 'ⓘ';
    toggle.title = next ? '发现新版本，点击更新' : '版本信息';
    toggle.setAttribute('aria-label', toggle.title);
    info.textContent = '当前面板  ' + panelBuild + '\n本端已安装  ' + (installed || '未确认')
      + '\n指挥中心服务  ' + versions.server + (next ? '\n发现新版本' : '');
    reload.hidden = !next;
  } };
}

const agentProfiles = {
  'win-codex': ['约翰', 'Windows · Codex', 'gpt'], '101-codex': ['马克', '101 · Codex', 'gpt'],
  'cage-claude': ['克小姐', 'Cage · Claude', 'claude'], 'win-antigravity': ['吉米尼', 'Antigravity', 'gemini'],
  'win-dsh': ['大肥鱼', 'Windows · DSH', 'deepseek'], '101-dsh': ['小肥鱼', '101 · DSH', 'deepseek']
};
const validPanelId = value => typeof value === 'string' && value.length === 36
  && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);

function approvalLabel(mode) {
  return ({ auto: 'Auto · 自动审核', default: '默认审批', 'workspace-write': '工作区写入',
    'codex-auto': '帮我批准', 'codex-user': '本人审批', 'codex-custom': '自定义审批',
    'codex-full': '完全访问', 'codex-never': '不请求审批', 'codex-unknown': '审批未核实',
    'accept-edits': '自动接受编辑', plan: '规划模式', custom: '自定义审批', 'danger-full-access': '完全访问' })[mode] || mode;
}

function codexWarningLabel(mode) {
  return (mode === 'codex-unknown' ? '' : '启动时') + approvalLabel(mode);
}

function codexApprovalNotice(mode) {
  if (!mode?.startsWith('codex-')) return '';
  if (mode === 'codex-unknown') return '未读到本轮审批设置，请在 Codex 中核对。';
  return '本轮启动时为「' + approvalLabel(mode) + '」。' + (mode === 'codex-auto'
    ? '后续切换以 Codex 为准。' : '如需「帮我批准」，请在 Codex 原会话中切换。');
}

function approvalPicker(model, target, catalog, runtime, reason, option) {
  if (!['win-antigravity', 'win-dsh', '101-dsh'].includes(target)) {
    if (model.approval) {
      model.approval.parentElement.remove();
      delete model.approval;
    }
    return;
  }
  if (!model.approval) {
    const label = document.createElement('label');
    label.className = 'approval-field';
    label.textContent = '审批模式';
    const field = document.createElement('select');
    field.setAttribute('aria-label', '审批模式');
    if (model.name === 'model') field.name = 'approvalMode';
    label.append(field);
    const anchor = model.closest('label,span,.create-row') ?? model;
    anchor.after(label);
    model.approval = field;
  }
  const field = model.approval;
  const modes = catalog?.approvalModes ?? [];
  const current = catalog?.session?.approvalMode || runtime?.approvalMode;
  field.original = catalog?.existing ? current || '' : '';
  const selected = catalog?.existing ? current : catalog?.defaultApprovalMode;
  field.disabled = !!reason || !modes.length;
  const fallback = reason || (current ? approvalLabel(current) + ' · 保持不变'
    : catalog?.existing ? '保持原会话设置' : '沿用客户端设置');
  field.replaceChildren(...(!modes.includes(selected) ? [option('', fallback)] : []),
    ...modes.map(value => option(value, approvalLabel(value))));
  field.value = modes.includes(selected) ? selected : '';
  field.title = !modes.length ? fallback : target.endsWith('-dsh')
    ? 'DSH Auto 可访问工作区外的文件，由原生审核器评估风险，必要时仍会请求确认'
    : 'Auto 由 Antigravity 自动审核，必要时仍会请求确认';
}

// Each panel uses the same native catalog. A missing catalog never implies
// that all effort levels are supported.
function modelPicker(model, thinking, target, catalog, runtime = {}, reason = '') {
  const option = (value, text = value) => Object.assign(document.createElement('option'), { value, textContent: text });
  const actual = value => value && value !== '未报告' ? value : '';
  approvalPicker(model, target, catalog, runtime, reason, option);
  const models = catalog?.models ?? [];
  const existing = !!catalog?.existing;
  const current = actual(catalog?.session?.model) || actual(runtime?.model) || (!existing && catalog?.defaultModel) || '';
  const currentEffort = actual(catalog?.session?.thinking) || (current === actual(runtime?.model) && actual(runtime?.thinking))
    || (!existing && current === catalog?.defaultModel ? catalog?.defaultThinking : '');
  const unavailable = reason || (existing && target === 'cage-claude' ? '请在 Cage 中调整' : '')
    || (!models.length || catalog?.supportsModel === false ? '未取得模型列表，沿用原生设置' : '');
  model.original = existing ? current : '';
  thinking.original = existing ? currentEffort : '';
  const disabled = (field, value, message) => {
    const text = value ? value + ' · ' + message : message;
    field.replaceChildren(option('', text));
    field.value = '';
    field.title = text;
    field.disabled = true;
  };
  model.onchange = null;
  if (unavailable) {
    disabled(model, current, unavailable);
    disabled(thinking, currentEffort, unavailable);
    return;
  }
  const inputs = catalog.inputs ?? catalog.capabilities?.create;
  const selected = models.find(item => item.id === current);
  model.disabled = false;
  model.title = '';
  model.replaceChildren(option('', current && !selected ? current + ' · 目录未列出，沿用设置' : existing ? '保持原会话模型' : '沿用原生设置'),
    ...models.map(item => option(item.id, item.label || item.id)));
  model.value = selected?.id ?? '';
  model.onchange = () => {
    const choice = models.find(item => item.id === model.value);
    const efforts = choice?.efforts ?? [];
    const initial = (choice?.id ?? current) === current ? currentEffort : choice?.defaultThinking;
    if (inputs?.thinking === false) {
      disabled(thinking, initial, '当前接口不支持调整强度');
      return;
    }
    if (!efforts.length) {
      disabled(thinking, initial, !choice ? existing ? '保持原会话强度' : '沿用原生设置' : target === 'win-antigravity'
        ? '该模型尚未回报可选强度' : '客户端未提供可选强度');
      return;
    }
    thinking.disabled = false;
    thinking.title = '';
    thinking.replaceChildren(option('', existing && choice.id === current ? '保持原会话强度' : '沿用原生设置'), ...efforts.map(value => option(value)));
    thinking.value = efforts.includes(initial) ? initial : '';
  };
  model.onchange();
  if (inputs?.model === false) {
    disabled(model, selected?.label || current, '当前接口不支持切换模型');
    model.onchange = null;
  }
}

// An untouched selection must never overwrite an existing session on send.
function modelOverrides(model, thinking) {
  const changed = !model.disabled && model.value && model.value !== model.original;
  const approval = model.approval;
  return {
    ...(approval && !approval.disabled && approval.value && approval.value !== approval.original && { approvalMode: approval.value }),
    ...(changed && { model: model.value }),
    ...(!thinking.disabled && thinking.value && (changed || thinking.value !== thinking.original) && { thinking: thinking.value })
  };
}

// Both pages receive the host identity directly. Never infer it from the latest dispatch.
function watchPanelSource(embed, onSource) {
  if (embed === 'dsh' || embed === '101-dsh') {
    const origin = embed === '101-dsh' ? 'http://127.0.0.1:3081' : 'dsh-app://app';
    let pinned;
    window.addEventListener('message', event => {
      if (event.source !== window.parent || event.origin !== origin || event.data?.kind !== 'dsh-conversation') return;
      const { sessionId } = event.data;
      if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 200) return;
      // DSH mounts a new frame on tab change. Do not move a draft between owners.
      if (pinned && pinned !== sessionId) return;
      pinned = sessionId;
      window.parent.postMessage({ kind: 'bridge-panel-ready', sessionId }, origin);
      onSource({ target: embed === '101-dsh' ? '101-dsh' : 'win-dsh', sessionId });
    });
  } else {
    window.chrome?.webview?.addEventListener('message', ({ data }) => {
      if (data?.kind !== 'cage-wsl-conversation' || (data.sessionId !== null && !validPanelId(data.sessionId))) return;
      onSource({ target: 'cage-claude', sessionId: data.sessionId?.toLowerCase() ?? null });
    });
  }
}

function matchesPanelSource(row, source) {
  return Boolean(source?.sessionId && row.target === source.target && row.sessionId === source.sessionId);
}

function portrait(target) {
  const image = document.createElement('img');
  image.alt = '';
  image.className = 'portrait';
  image.src = portraitLibrary[agentProfiles[target][2]].src;
  return image;
}
function shortTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(+date)) return '';
  const today = new Date();
  const options = date.toDateString() === today.toDateString()
    ? { hour: '2-digit', minute: '2-digit', hour12: false } : { month: 'numeric', day: 'numeric' };
  return date.toLocaleString('zh-CN', options);
}
function setupGallery(control) {
  const modal = document.createElement('dialog');
  modal.className = 'album';
  modal.setAttribute('aria-label', 'AI 娘头像库');
  control.after(modal);
  const title = document.createElement('h2');
  const close = document.createElement('button');
  close.textContent = '×';
  close.type = 'button';
  close.setAttribute('aria-label', '关闭');
  close.className = 'album-close';
  close.onclick = () => modal.close();
  const list = () => {
    title.textContent = 'AI 娘头像库';
    modal.replaceChildren(title, close);
    for (const core of [true, false]) {
      const label = document.createElement('h3');
      label.textContent = core ? '正在使用' : '备用头像';
      const grid = document.createElement('div');
      grid.className = 'gallery' + (core ? ' core' : '');
      for (const [key, { name, src }] of Object.entries(portraitLibrary)) {
        if (core !== Object.values(agentProfiles).some(profile => profile[2] === key)) continue;
        const entry = document.createElement('button');
        entry.type = 'button';
        const photo = document.createElement('img');
        photo.src = src;
        photo.alt = '';
        entry.append(photo, name);
        entry.onclick = () => {
          title.textContent = name;
          const back = document.createElement('button');
          back.textContent = '‹ 返回头像库';
          back.onclick = list;
          const full = photo.cloneNode();
          full.className = 'full-portrait';
          modal.replaceChildren(title, close, full, back);
          back.focus();
        };
        grid.append(entry);
      }
      modal.append(label, grid);
    }
  };
  control.onclick = () => { list(); modal.showModal(); };
}
