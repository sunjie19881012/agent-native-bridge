import { lstat, realpath } from 'node:fs/promises';
import { win32 } from 'node:path';
import { redact } from '../shared/conversation.mjs';

// Never infer a permission from a tool's display title. Keep case for WSL.
function absolutePath(value) {
  if (typeof value !== 'string' || value.length > 2048 || redact(value) !== value) return;
  const path = value.replaceAll('/', '\\');
  const root = /^(?:[A-Za-z]:\\|\\\\wsl\.localhost\\[A-Za-z0-9][\w.-]*\\)/.exec(path)?.[0];
  if (!root || path.slice(root.length).split('\\').some(part => !part || /[ .]$/.test(part)
      || /[<>:"|?*\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(part)
      || /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))) return;
  return path;
}

export function readRequest({ toolCall: call, options }) {
  if (call?.name !== 'read_file' || call.kind !== 'read' || call.locations?.length !== 1
      || call.content?.length || call.diff || options.length !== 2
      || !options.some(o => o.optionId === 'allow' && o.kind === 'allow_once')
      || !options.some(o => o.optionId === 'deny' && o.kind === 'reject_once')) return;
  const file = absolutePath(call.locations[0]?.path);
  if (!file) return;
  for (const input of [call.args, call.rawInput]) {
    if (absolutePath(input?.Path) !== file || Object.keys(input).some(key => key !== 'Path'
        && (!['StartLine', 'EndLine'].includes(key) || !Number.isSafeInteger(input[key])))) return;
  }
  const directory = win32.dirname(file);
  return { file, directory: directory !== win32.parse(file).root ? directory : undefined };
}

async function verifyPath(file) {
  // Do not traverse a junction or symlink, even one pointing back into the grant.
  const root = win32.parse(file).root;
  let current = root;
  for (const part of file.slice(root.length).split('\\')) {
    current = win32.join(current, part);
    const stat = await lstat(current);
    if (stat.isSymbolicLink() || !(current === file ? stat.isFile() : stat.isDirectory())) return false;
  }
  return await realpath(file) === file;
}

export async function regularFile(file) {
  if (process.platform !== 'win32') return false;
  // An unavailable WSL share must not block the native one-time choices.
  let timer;
  try {
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, 3000, false); });
    return await Promise.race([verifyPath(file), timeout]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function coversRead(grant, file) {
  return grant.scope === 'file' ? file === grant.path
    : grant.scope === 'directory' && file.startsWith(grant.path + '\\');
}
