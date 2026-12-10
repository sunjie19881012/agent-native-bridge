export const codexTargets = ['win-codex', '101-codex'];
export const dshTargets = ['win-dsh', '101-dsh'];
export const cageTargets = ['cage-claude'];
export const antigravityTarget = 'win-antigravity';
export const optionalTargets = [...dshTargets, ...cageTargets, antigravityTarget];
export const toolTargets = [...codexTargets, ...optionalTargets];

export function windowsTarget(target) {
  return target === 'win-codex' || target === 'win-dsh' || target === antigravityTarget;
}
