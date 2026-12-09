import { DshAdapter } from './dsh.mjs';
import { CageClaude } from './cage-claude.mjs';
import { RemoteCodex } from './remote-codex.mjs';
import { WinCodex } from './win-codex.mjs';
import { cageTargets, dshTargets } from '../shared/targets.mjs';

export function createAdapters(config, env = process.env) {
  return Object.assign(
    { 'win-codex': new WinCodex(config, { env }), '101-codex': new RemoteCodex(config) },
    Object.fromEntries(dshTargets.filter(target => config.dsh?.[target]).map(target => [target, new DshAdapter(target, config)])),
    Object.fromEntries(cageTargets.filter(target => config.cage?.[target]).map(target => [target, new CageClaude(config.cage[target], { env })]))
  );
}
