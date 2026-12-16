// Runs inside the MCP App sandbox. The host routes all tool calls over MCP.
const pending = new Map();
let sequence = 0;
let currentPage;
let instance;
const notice = document.getElementById('connection');

function call(method, params) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Codex 插件请求超时，请先核对操作结果'));
    }, 55000);
    pending.set(id, { resolve, reject, timeout });
    window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
  });
}

async function navigate(page, query = new URLSearchParams(), resume) {
  currentPage?.abort();
  const controller = currentPage = new AbortController();
  const { signal } = controller;
  const view = document.getElementById(page);
  document.getElementById('screen').replaceChildren(view.content.cloneNode(true));
  const request = async (path, body) => {
    signal.throwIfAborted();
    const result = await call('tools/call', { name: 'panel_request',
      arguments: { panel: instance.panel, path, ...(body !== undefined && { body }) } });
    signal.throwIfAborted();
    if (result.isError) throw new Error(result.content?.[0]?.text || '本机指挥中心无响应');
    const { data, status } = result._meta;
    if (status >= 400) throw Object.assign(new Error(data.message || data.error || '指挥中心操作失败'),
      { status, code: data.error });
    return data;
  };
  window.codexCommandCenter = { threadId: instance.threadId, target: instance.target, query, request, navigate, resume, listenerOptions: { signal } };
  const poll = (fn, ms) => {
    if (signal.aborted) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') fn();
    }, ms);
    signal.addEventListener('abort', () => clearInterval(timer), { once: true });
  };
  try {
    await (page === 'dashboard' ? dashboardView : discussionView)(poll);
  } catch (error) {
    if (signal.aborted) return;
    notice.textContent = error.message;
    notice.hidden = false;
  }
}

window.addEventListener('message', ({ source, data }) => {
  if (source !== window.parent || data?.jsonrpc !== '2.0') return;
  if (data.method === 'ui/notifications/tool-result') {
    const next = data.params?._meta;
    if (!next?.panel || instance?.panel === next.panel) return;
    instance = next;
    notice.hidden = true;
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
