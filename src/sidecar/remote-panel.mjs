import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';

// The remote plugin reads "current" on every call. Publish only once sshd has
// confirmed the forward. A fresh name avoids reusing a stale socket after sleep.
export function startRemotePanel(server, port, remote, launch = spawn) {
  if (!remote.panelHome) return;
  if (!/^\/home\/[a-z_][a-z0-9_-]{0,30}$/.test(remote.panelHome)) {
    console.warn('101 面板用户目录无效，跳过反向连接');
    return;
  }
  const directory = remote.panelHome + '/.local/share/agent-command-center';
  let child, timer, closed = false;
  function connect() {
    const socket = 'panel-' + randomBytes(8).toString('hex') + '.sock';
    const publish = 'umask 077; cd ' + directory + ' && test "$(stat -c %u:%a .)" = "$(id -u):700"'
      + ' && test -S ' + socket + ' && echo ' + socket + ' > current && cat >/dev/null';
    child = launch('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6',
      '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2', '-o', 'ExitOnForwardFailure=yes',
      '-R', directory + '/' + socket + ':127.0.0.1:' + port, remote.sshTarget, publish],
    { windowsHide: true, stdio: ['pipe', 'ignore', 'inherit'] });
    child.once('error', error => console.warn('101 指挥中心连接失败', error.code));
    child.once('close', () => {
      if (!closed) timer = setTimeout(connect, 15000);
    });
  }
  server.once('close', () => {
    closed = true;
    clearTimeout(timer);
    child?.stdin?.end();
  });
  connect();
}
