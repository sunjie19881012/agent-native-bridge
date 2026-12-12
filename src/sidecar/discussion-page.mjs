// Both the HTTP page and the offline Codex panel need the same inline, DOM-only
// renderer as the standalone dashboard. No runtime script loads are allowed.
export function discussionPage(dashboard, template) {
  const renderer = dashboard.match(/\/\/ BEGIN shared Markdown\b([\s\S]*?)\/\/ END shared Markdown\b/)?.[1];
  const marker = '// INCLUDE shared Markdown';
  if (!renderer || !template.includes(marker)) throw new Error('缺少讨论室 Markdown 渲染模块');
  return template.replace(marker, () => renderer);
}
