import { existsSync } from 'node:fs';
import path from 'node:path';
import { DshAdapter } from './dsh.mjs';
import { AntigravityAcp } from './antigravity-acp.mjs';
import { createAntigravityCliStore } from './antigravity-cli-store.mjs';
import { CageClaude } from './cage-claude.mjs';
import { RemoteCodex } from './remote-codex.mjs';
import { WinCodex } from './win-codex.mjs';
import { antigravityTarget, cageTargets, dshTargets } from '../shared/targets.mjs';
import { createAntigravityCatalog } from '../sidecar/antigravity-catalog.mjs';

export function createAdapters(config, env = process.env) {
  const agy = env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
  return Object.assign(
    { 'win-codex': new WinCodex(config, { env }), '101-codex': new RemoteCodex(config) },
    Object.fromEntries(dshTargets.filter(target => config.dsh?.[target]).map(target => [target, new DshAdapter(target, config)])),
    Object.fromEntries(cageTargets.filter(target => config.cage?.[target]).map(target => [target, new CageClaude(config.cage[target], { env })])),
    agy && existsSync(agy) ? { [antigravityTarget]: new AntigravityAcp({ program: agy, catalog: createAntigravityCatalog({ env }),
      cli: createAntigravityCliStore({ env }) }) } : {}
  );
}
