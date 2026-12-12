const agentProfiles = {
  'win-codex': ['约翰', 'Windows · Codex', 'gpt'], '101-codex': ['马克', '101 · Codex', 'gpt'],
  'cage-claude': ['克小姐', 'Cage · Claude', 'claude'], 'win-antigravity': ['吉米尼', 'Antigravity', 'gemini'],
  'win-dsh': ['大肥鱼', 'Windows · DSH', 'deepseek'], '101-dsh': ['小肥鱼', '101 · DSH', 'deepseek']
};
const validPanelId = value => typeof value === 'string' && value.length === 36
  && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);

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
