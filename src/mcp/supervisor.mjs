import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { stateDirectory } from '../shared/config.mjs';
import { BridgeError } from '../shared/errors.mjs';

const queries = new Set(['bridge_list', 'bridge_status', 'bridge_read']);
const phases = new Set(['switch', 'detail', 'stop', 'accepted', 'notified', 'notify_failed']);
const outcomes = new Set(['accepted', 'created', 'queued', 'unknown', 'not_sent']);

// 诊断只记录固定字段。不要写入输入参数、会话内容、环境变量或原始 stderr。
function record(event) {
  try {
    const directory = stateDirectory();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    appendFileSync(path.join(directory, 'mcp-worker.log'), JSON.stringify({
      time: new Date().toISOString(), hostPid: process.pid, node: process.version, ...event
    }) + '\n', { mode: 0o600 });
  } catch { /* 日志不可写时仍保持宿主连接。 */ }
}

function lostWrite(name, args) {
  const interrupt = name === 'bridge_interrupt';
  return { result: 'unknown', code: 'UNKNOWN_OUTCOME', reason: 'worker_response_lost',
    ...(args.operationId && { operationId: args.operationId }),
    ...(interrupt && { expectedTurnId: args.expectedTurnId }),
    message: interrupt ? '中断回执丢失，请用 bridge_status 核对原轮次。不要重复中断或中断下一轮。'
      : '桥接进程退出，无法确认操作结果。请核对原会话和派单记录，不要重复提交。' };
}

// AGY 的 stdio 和握手始终留在父进程。每代子进程只负责自己的请求，旧回执不能串到下一代。
export function createSupervisor({ excludedTargets = new Set(), log = record,
  start = () => fork(new URL('./worker.mjs', import.meta.url), [...excludedTargets], {
    windowsHide: true, execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc']
  }), delays = [250, 1000, 4000], cooldownMs = 30_000, startupMs = 10_000
} = {}) {
  let current, restart, blockedUntil = 0, failures = 0, sequence = 0, closing = false;

  function launch() {
    if (closing || current || restart) return;
    const slot = { ready: Promise.withResolvers(), pending: new Map(), started: Date.now() };
    current = slot;

    function failed(code, signal) {
      if (current !== slot) return;
      clearTimeout(slot.timeout);
      clearTimeout(slot.disconnectTimer);
      current = undefined;
      slot.disconnected?.resolve();
      slot.ready.resolve(null);
      for (const call of slot.pending.values()) call.resolve(null);
      if (closing) return;
      const uptimeMs = Date.now() - slot.started;
      if (uptimeMs >= 60_000) failures = 0;
      const delay = delays[failures++];
      log({ event: 'worker_exit', pid: slot.child?.pid, signal, uptimeMs,
        exitCode: Number.isInteger(code) ? '0x' + (code >>> 0).toString(16).padStart(8, '0') : null,
        fault: slot.fault, last: slot.last, interrupt: slot.interrupt, pending: [...slot.pending.values()].slice(-8).map(call => call.info),
        restartMs: delay ?? null });
      if (delay === undefined) {
        blockedUntil = Date.now() + cooldownMs;
        return;
      }
      const resume = Promise.withResolvers();
      restart = { resume, timer: setTimeout(() => {
        restart = undefined;
        launch();
        resume.resolve();
      }, delay) };
    }

    let child;
    try { child = start(); slot.child = child; }
    catch { slot.fault = 'spawn'; failed(); return; }
    child.on('error', () => { slot.fault = 'process_error'; });
    child.once('close', failed);
    child.once('disconnect', () => {
      if (current !== slot || closing) return;
      // 进程通常紧接着关闭。若仍有未完成的原生调用，不能一直等其退出才恢复连接。
      slot.disconnected = Promise.withResolvers();
      slot.disconnectTimer = setTimeout(() => {
        slot.fault ??= 'ipc_disconnected';
        failed(child.exitCode, child.signalCode);
      }, 500);
    });
    child.stderr?.on('data', chunk => {
      const line = chunk.toString();
      if (/heap out of memory/i.test(line)) slot.fault = 'out_of_memory';
      else if (/assertion failed|assertion .* failed/i.test(line)) slot.fault = 'assertion';
      else if (/fatal error/i.test(line)) slot.fault = 'fatal_error';
    });
    slot.timeout = setTimeout(() => {
      slot.fault = 'startup_timeout';
      child.kill();
    }, startupMs);
    child.on('message', packet => {
      if (current !== slot || !packet) return;
      if (packet.ready) {
        clearTimeout(slot.timeout);
        slot.ready.resolve(slot);
        if (failures) log({ event: 'worker_recovered', pid: child.pid });
        return;
      }
      // 中断结果先交给宿主，异步登记稍后完成。即使随后退出，也能区分这两个阶段。
      if (slot.interrupt && packet.id === slot.interrupt.id && ['notified', 'notify_failed'].includes(packet.phase)) {
        slot.interrupt.phase = packet.phase;
        log({ event: 'interrupt_notice', pid: child.pid, phase: packet.phase, id: packet.id });
        return;
      }
      const call = slot.pending.get(packet.id);
      if (!call) return;
      if (phases.has(packet.phase)) {
        call.info.phase = packet.phase;
        return;
      }
      slot.pending.delete(packet.id);
      slot.last = { ...call.info, completedAt: Date.now(), result: packet.error ? 'error'
        : outcomes.has(packet.value?.result) ? packet.value.result : 'returned' };
      if (call.info.tool === 'bridge_interrupt') {
        slot.interrupt = { id: packet.id, ...slot.last };
        log({ event: 'interrupt', pid: child.pid, ...slot.interrupt });
      }
      call.resolve(packet);
    });
  }

  async function invoke(name, args) {
    const query = queries.has(name);
    if (['bridge_send', 'bridge_notify_main'].includes(name) && !args.operationId) args = { ...args, operationId: randomUUID() };
    for (let attempt = 0; attempt <= (query ? 1 : 0); attempt++) {
      if (restart) await restart.resume.promise;
      if (closing || Date.now() < blockedUntil) break;
      if (!current) launch();
      const slot = await current?.ready.promise;
      if (slot?.disconnected) await slot.disconnected.promise;
      if (!slot || current !== slot || !slot.child.connected) continue;
      const id = ++sequence;
      const reply = await new Promise(resolve => {
        slot.pending.set(id, { resolve, info: { tool: name, target: args.target, startedAt: Date.now() } });
        const onSend = error => {
          if (!error || !slot.pending.delete(id)) return;
          slot.fault ??= 'ipc_send';
          resolve(null);
        };
        try { slot.child.send({ id, name, args }, onSend); }
        catch (error) { onSend(error); }
      });
      if (reply?.error) throw new BridgeError(reply.error.code, reply.error.message);
      if (reply) return reply.value;
      if (!query) return lostWrite(name, args);
    }
    throw new BridgeError('MCP_WORKER_UNAVAILABLE', query
      ? '桥接查询暂不可用，请稍后再查。' : '桥接进程尚未就绪，本次操作未提交。');
  }

  function close() {
    closing = true;
    if (restart) {
      clearTimeout(restart.timer);
      restart.resume.resolve();
    }
    if (current?.child?.connected) current.child.disconnect();
  }
  return { invoke, close };
}
