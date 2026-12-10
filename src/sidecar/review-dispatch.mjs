import { createHash } from 'node:crypto';

export function reviewDispatch({ operationId, reviewedTitle, reviewedWorkspace, reviewers, parent, stage = 1 }) {
  if (!operationId || stage < 1 || stage > 2 || !reviewers || !parent) return null;
  const id = 'review-' + createHash('sha256').update(operationId + ':' + stage).digest('hex').slice(0, 32);
  return {
    target: reviewers.target, source: parent,
    input: { sessionId: reviewers.sessionId, expectedWorkspace: reviewers.workspacePath, mode: 'queue', operationId: id,
      prompt: ['请做只读交叉审查，不修改文件、不提交、不推送。',
        '原任务：' + (reviewedTitle || operationId), '目标工作区：' + reviewedWorkspace,
        '如果可访问此工作区，请核对本轮 diff 和相关测试，按影响列出可核实的问题、文件位置和复现条件。',
        '若无法核对代码，请明确说明。若未发现问题，请说明检查范围。发现交回发起会话分诊。'].join('\n') },
    notice: { operationId: id, workspacePath: reviewers.workspacePath, autoReadOnFinish: true,
      reviewOf: operationId, reviewRound: stage }
  };
}
