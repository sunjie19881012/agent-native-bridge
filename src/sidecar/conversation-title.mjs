import { cleanPairText, validHostId } from '../shared/pairing.mjs';

function parseCreateTime(value) {
  let time = value;
  if (typeof value === 'string') time = Date.parse(value);
  else if (value && typeof value === 'object') {
    const seconds = typeof value.seconds === 'string' && /^\d+$/.test(value.seconds) ? Number(value.seconds) : value.seconds;
    const nanos = value.nanos ?? 0;
    time = Number.isFinite(seconds) && Number.isInteger(nanos) && nanos >= 0 && nanos < 1e9
      ? seconds * 1000 + Math.floor(nanos / 1e6) : null;
  }
  return Number.isFinite(time) ? time : null;
}

async function queryConversations(method, body, { env = process.env, fetch = globalThis.fetch } = {}) {
  const { ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: csrf } = env;
  if (!address || !csrf) return null;
  try {
    const base = new URL('http://' + address);
    if (!['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname)
        || base.username || base.password || base.pathname !== '/' || base.hash || base.search) return null;
    const response = await fetch(new URL('/product.v1.ConversationService/' + method, base), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': csrf },
      body: JSON.stringify(body)
    });
    if (!response.ok) return null;
    return { payload: await response.json(), csrf };
  } catch { return null; }
}

function titleOf(conversation, csrf) {
  const clean = value => cleanPairText(typeof value === 'string' ? value.replaceAll(csrf, '[已遮盖]') : value, 80);
  return clean(conversation.annotations?.title) ?? clean(conversation.state?.summary) ?? clean(conversation.title);
}

export async function readConversationInfo(conversationId, options) {
  if (!validHostId(conversationId)) return null;
  const result = await queryConversations('GetConversation', { conversationId }, options);
  const conversation = result?.payload?.conversation ?? result?.payload;
  if (!conversation || typeof conversation !== 'object' || Array.isArray(conversation)) return null;
  if (conversation.conversationId && conversation.conversationId !== conversationId) return null;
  const runState = conversation.state?.runState;
  return { title: titleOf(conversation, result.csrf), createTime: parseCreateTime(conversation.metadata?.createTime),
    ...(['RUN_STATE_IDLE', 'RUN_STATE_RUNNING'].includes(runState) && { runState }) };
}

export async function readConversationTitle(conversationId, options) {
  return (await readConversationInfo(conversationId, options))?.title ?? null;
}

export async function listRunningConversations(options) {
  const result = await queryConversations('ListConversations', { pageSize: 20, includeArchived: false }, options);
  const conversations = result?.payload?.conversations;
  if (!Array.isArray(conversations)) return null;
  const running = [];
  for (const conversation of conversations) {
    if (conversation?.state?.runState !== 'RUN_STATE_RUNNING') continue;
    const { metadata, state } = conversation;
    const conversationId = [conversation.conversationId, conversation.id, metadata?.conversationId, metadata?.id].find(validHostId);
    if (!conversationId || conversationId === result.csrf) return null;
    const projectId = [conversation.projectId, metadata?.projectId, state.projectId].find(id => id !== result.csrf && validHostId(id));
    running.push({ conversationId, projectId, title: titleOf(conversation, result.csrf) });
  }
  return running;
}
