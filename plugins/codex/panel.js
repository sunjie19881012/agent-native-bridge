// Runs inside the MCP App sandbox. The host routes all tool calls over MCP.
const pending = new Map();
let sequence = 0;
let currentPage;
let instance;
const notice = document.getElementById('connection');
const screenRoot = document.getElementById('screen');
let views = document.getElementById('cc-views').views;

// A Codex tab is a host-created document. Keep its handshake and panel binding
// alive, and stage just the two views from this plugin's fixed local resource.
function readViews(html, expected) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const source = doc.getElementById('cc-views');
  if (source?.tagName !== 'SCRIPT' || !source.textContent.includes("const panelBuild = '" + expected + "'")
      || !doc.querySelector('template#dashboard') || !doc.querySelector('template#discussion')) {
    throw new Error('安装的面板版本已变化');
  }
  const script = document.createElement('script');
  script.textContent = source.textContent;
  try {
    document.head.append(script);
    if (script.views?.build !== expected) throw new Error('新版面板未就绪');
    return { ...script.views, templates: doc };
  } finally { script.remove(); }
}

function call(method, params) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Codex 插件请求超时，请先核对操作结果'));
    }, params?.arguments?.path?.startsWith('/panel/') ? 8000 : 55000);
    pending.set(id, { resolve, reject, timeout });
    window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
  });
}

async function navigate(page, query = new URLSearchParams(), resume, next = views) {
  const owner = instance;
  const previous = currentPage, binding = window.codexCommandCenter;
  const replacing = next !== views;
  if (!replacing) previous?.abort();
  const view = (next.templates ?? document).getElementById(page);
  const content = document.importNode(view.content, true);
  const old = replacing && Array.from(screenRoot.childNodes);
  const controller = currentPage = new AbortController();
  const { signal } = controller;
  screenRoot.replaceChildren(content);
  notice.hidden = true;
  const request = async (path, body) => {
    signal.throwIfAborted();
    const result = await call('tools/call', { name: 'panel_request',
      arguments: { panel: owner.panel, path, ...(body !== undefined && { body }) } });
    signal.throwIfAborted();
    if (result.isError) throw new Error(result.content?.[0]?.text || '本机指挥中心无响应');
    const { data, status } = result._meta;
    if (status >= 400) throw Object.assign(new Error(data.message || data.error || '指挥中心操作失败'),
      { status, code: data.error });
    return data;
  };
  const update = async (expected, saved) => {
    const { html } = await request('/panel/update');
    const bundle = readViews(html, expected);
    if (currentPage !== controller || instance !== owner || saved.expires <= Date.now()) throw new Error('更新请求已过期');
    const restored = await request('/panel/resume');
    if (currentPage !== controller || instance !== owner || restored?.from !== saved.from || restored?.expires !== saved.expires) {
      throw new Error('更新请求已过期');
    }
    try { await navigate(page, new URLSearchParams(), restored, bundle); }
    catch (error) {
      if (currentPage === controller && instance === owner) await request('/panel/resume', saved);
      throw error;
    }
  };
  window.codexCommandCenter = { threadId: instance.threadId, target: instance.target, query, request, navigate, update, resume, listenerOptions: { signal } };
  const poll = (fn, ms) => {
    if (signal.aborted) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') fn();
    }, ms);
    signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  };
  try {
    await next[page](poll);
    previous?.abort();
    if (currentPage === controller) views = next;
  } catch (error) {
    if (signal.aborted) return;
    if (replacing && currentPage === controller) {
      controller.abort();
      currentPage = previous;
      window.codexCommandCenter = binding;
      screenRoot.replaceChildren(...old);
      throw error;
    }
    previous?.abort();
    notice.textContent = error.message;
    notice.hidden = false;
  }
}

window.addEventListener('message', ({ source, data }) => {
  if (source !== window.parent || data?.jsonrpc !== '2.0') return;
  if (data.method === 'ui/notifications/tool-result') {
    const next = data.params?._meta;
    if (!next?.panel || instance?.panel === next.panel) return;
    currentPage?.abort();
    instance = next;
    notice.textContent = '正在打开指挥中心…';
    notice.hidden = false;
    const owner = instance;
    const restore = owner.threadId ? call('tools/call', { name: 'panel_request',
      arguments: { panel: owner.panel, path: '/panel/resume' } }).then(reply => reply._meta?.data).catch(() => null) : null;
    void Promise.resolve(restore).then(resume => {
      if (instance === owner) void navigate(resume?.page === 'discussion' ? 'discussion' : 'dashboard', new URLSearchParams(), resume);
    });
  } else if (data.method === 'ui/resource-teardown') {
    currentPage?.abort();
    window.parent.postMessage({ jsonrpc: '2.0', id: data.id, result: {} }, '*');
  } else if (!data.method && pending.has(data.id)) {
    const entry = pending.get(data.id);
    clearTimeout(entry.timeout);
    pending.delete(data.id);
    if (data.error) entry.reject(new Error(data.error.message));
    else entry.resolve(data.result);
  }
});

call('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 'agent-command-center', version: '0.1.0' },
  appCapabilities: {} }).then(() => {
  window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
}).catch(error => { notice.textContent = error.message; });
