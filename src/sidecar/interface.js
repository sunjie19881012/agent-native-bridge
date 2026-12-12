const agentProfiles = {
  'win-codex': ['约翰', 'Windows · Codex', 'gpt'], '101-codex': ['马克', '101 · Codex', 'gpt'],
  'cage-claude': ['克小姐', 'Cage · Claude', 'claude'], 'win-antigravity': ['吉米尼', 'Antigravity', 'gemini'],
  'win-dsh': ['大肥鱼', 'Windows · DSH', 'deepseek'], '101-dsh': ['小肥鱼', '101 · DSH', 'deepseek']
};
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
