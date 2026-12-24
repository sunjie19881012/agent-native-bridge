import { dshTargets } from '../shared/targets.mjs';

function cacheTime(value, now) {
  const at = Date.parse(value);
  if (!Number.isFinite(at) || at > now) return null;
  return { cached: true, cachedAt: new Date(at).toISOString(), ageSeconds: Math.floor((now - at) / 1000) };
}

// Only expose quota fields. A dashboard refresh is not a new provider sample.
export async function quotaReport(snapshot, target, now, cage) {
  const report = { checkedAt: new Date(now).toISOString(), targets: {} };
  const selected = id => target === 'all' || target === id;
  for (const [id, info] of Object.entries(snapshot.targets)) {
    if (!selected(id) || dshTargets.includes(id)) continue;
    const limits = info.rateLimits;
    const windows = {};
    for (const [name, reading] of Object.entries(limits?.windows ?? {})) {
      if (!Number.isFinite(reading?.remainingPercent)) continue;
      const time = cacheTime(reading.observedAt ?? limits.sampledAt, now);
      const reset = reading.resetsAt;
      const resetMs = Number.isFinite(reset) ? (reset < 1e12 ? reset * 1000 : reset) : null;
      if (!time || (resetMs !== null && (resetMs <= now || !Number.isFinite(new Date(resetMs).getTime())))) continue;
      windows[name] = { remainingPercent: reading.remainingPercent,
        resetsAt: resetMs === null ? null : new Date(resetMs).toISOString(),
        ...time, stale: Boolean(reading.stale || info.quotaError || info.reachable === false) };
    }
    report.targets[id] = { windows, ...(info.reachable === false && { offline: true }),
      ...((info.quotaError || !Object.keys(windows).length) && { message: info.quotaError || '暂无有效额度读数' }) };
  }
  // Both DSH entries display the same balance and local usage ledger.
  if (snapshot.dshUsage && (target === 'all' || dshTargets.includes(target))) {
    const { cachedAt, source, balance, todayUsage, todayCalls, currency, usageCurrency } = snapshot.dshUsage;
    const time = cacheTime(cachedAt, now);
    report.dshUsage = time && [balance, todayUsage, todayCalls].some(Number.isFinite)
      ? { ...time, source, balance, currency, todayUsage, usageCurrency: usageCurrency ?? currency, todayCalls,
        scope: '两端共享读数，今日消耗和次数来自本地账本。cachedAt 为指挥中心读取时间，账本原始采样时间未知。' }
      : { message: '暂无有效余额或用量读数' };
  }
  if (target !== 'all' && !report.targets[target] && !report.dshUsage) report.message = '暂无该客户端的额度读数';
  if (selected('cage-claude') && cage?.dispatchUsage) {
    try { report.cageDispatch = await cage.dispatchUsage(); }
    catch { report.cageDispatch = { message: '无法读取指挥中心派单计数' }; }
  }
  return report;
}
