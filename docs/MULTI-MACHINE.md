# 办公室与家里电脑配置

## 从旧插件切换到 Agent指挥中心

以下步骤在获准切换的维护窗口执行。旧插件安装目录和状态目录可保留用于回滚。

1. 在源码目录运行 `node bin/install.mjs --dry-run` 确认目标为 `%USERPROFILE%\.gemini\config\plugins\agent-native-bridge`，然后运行 `pwsh -File .\scripts\install.ps1`。安装器会在默认新状态目录尚不存在时复制旧配置和偏好。
2. 在 Cage 工作台解锁后，以所有者身份签发一个仅限 myWork 的桥接凭据。以下为 Windows PowerShell 示例。输出文件需使用尚未存在的路径，并留在 WSL 私有目录。

~~~powershell
wsl --distribution Ubuntu-26.04 --exec mkdir -p -m 700 /home/jay/.claude-cage-wsl/private
'{"project":"/home/jay/cage/projects/myWork"}' |
  wsl --distribution Ubuntu-26.04 --exec /home/jay/.claude-cage-wsl/bin/cage agent request POST /api/agent/bridge/credentials --scope local --config /home/jay/.claude-cage-wsl/config.json --input - --output /home/jay/.claude-cage-wsl/private/agent-native-bridge.json
~~~

3. 把 [配置模板](../configs/config.example.json) 中的 `cage.cage-claude` 合并到新状态目录的 `config.json`，按实际 WSL 发行版、项目和凭据路径调整。若宿主仍设置了旧的 `AGY_NATIVE_BRIDGE_HOME`，为新插件与新 Hook 设置统一的 `AGENT_NATIVE_BRIDGE_HOME` 并指向新状态目录。
4. 如果已安装 Codex 用户级管道 Hook，运行 `pwsh -File .\scripts\install-codex-hook.ps1` 更新其指向，随后在 Codex 信任新路径。该命令保留其他 Hook 并备份旧配置。
5. 在 Antigravity 禁用旧插件注册并启用 `agent-native-bridge`，再重载插件。两个插件都注册 `native-bridge`，应在同一次切换中只启用新版。
6. 用 `bridge_list(target="all", fresh=true)` 核对原目标和 `cage-claude`。在桥接专用会话验证空会话派单和网页上的拒绝、允许。若需回滚，切回旧插件注册，再恢复原 Codex Hook 备份及旧状态目录的环境变量。

两台电脑分别配置本机 Codex、Antigravity 和 SSH。只要连接的是同一个 101 用户，两台电脑看到的是同一组 101 原生会话。Windows 会话、星标、隐藏和 Sidecar 缓存保存在各自电脑。

## 并排打开 Cage 和独立看板

1. 在运行 Cage 和 Windows Codex 的机器上，用 PowerShell 打开插件目录，运行 `pwsh -File .\scripts\start-dashboard.ps1 -Open`。固定入口为 [127.0.0.1:17788](http://127.0.0.1:17788/?dashboard=1)，可用 `-Status` 查询 PID 和地址，用 `-Stop` 停止独立实例。Antigravity 的后台连接等待独立看板启动，不占用看板端口。需要更换书签端口时，在启动独立看板的环境中设置 `AGENT_NATIVE_BRIDGE_PORT`。
2. 保持 Cage 工作台打开。在 Edge 的「设置及其他 → 更多工具 → 应用」安装当前站点，或在 Chrome 的「更多 → 投放、保存和分享」安装当前网页。把两个窗口并排放置。浏览器应用窗口只负责显示，关掉窗口后看板后台仍会继续监控。 [Edge 安装说明](https://support.microsoft.com/en-us/edge/install-manage-or-uninstall-apps-in-microsoft-edge) · [Chrome 安装说明](https://support.google.com/chrome/answer/9658361)
3. 从克小姐或吉米尼所在的会话派单。执行会话卡片会显示最后一次成功派单的发起方。遇到待审批，到执行会话的原生窗口处理。
4. Cage MCP 用会话标记验证发起方，回推进入克小姐的同一条已授权会话。项目已启用回推且 Cage 版本支持项目默认设置时，从工作台新建或重开的普通 Claude 终端默认用 Auto 并登记回推，已有 Manual 会话沿用 Manual。正在运行的会话在下次接续时加载新配置。传 `autoReadOnFinish: false` 可关闭本次回推。

发起会话回推需要新版 Super-Cage 控制端与 Agent指挥中心。WSL 下保留原 `~/.local/bin/agent-native-bridge-mcp`，把 `scripts/wsl-origin-mcp.sh` 安装为 `~/.local/bin/agent-native-bridge-mcp-origin`。在 Cage 项目为 `native-bridge` MCP 配置 `scripts/cage-origin-mcp.sh`（可用 `/bin/sh` 加脚本的容器内绝对路径）。保留其余 MCP 条目。重新打开需自动回推的 Cage 终端以重新启动 MCP。

`native-bridge` 的配置同时传入 `"env": { "CAGE_BRIDGE_ORIGIN": "${CAGE_BRIDGE_ORIGIN:-unavailable}" }`。会话凭证由 Cage 在启动时签发，配置文件只保存变量引用。[Claude Code 的 MCP 环境变量展开规则](https://code.claude.com/docs/en/mcp#environment-variable-expansion-in-mcpjson)

## 配置与安装

1. 在两台电脑各自的 `%USERPROFILE%\.ssh\config` 中配置相同别名。办公室可使用内网地址，家里使用已可达的远程内网（如 Tailscale / WireGuard）地址。首次连接请核对远端主机的 SSH 公钥指纹，并为各台电脑配置免密公钥认证。

   ~~~sshconfig
   Host codex-101
       HostName 192.0.2.101
       User your-linux-user
       IdentityFile ~/.ssh/id_ed25519
       IdentitiesOnly yes
   ~~~

2. 用 `ssh -T -o BatchMode=yes codex-101 true` 检查非交互登录。在 101 保持相同用户的 Codex 桌面进程运行。默认传输 `desktop-pipe` 会发现最新存活的桌面 Socket，并从该用户的 Codex 历史提取真实调用会话 UUID。
3. 在每台电脑的 `%USERPROFILE%\.gemini\config\agent-native-bridge\config.json` 中填本机配置。可以从 [配置模板](../configs/config.example.json) 复制并调整 `win.sessionsRoot`、`remote.sshTarget`。删除未使用的 DSH 配置项，也可省略整个 `dsh`。`workspaces` 按目标记录会话 ID 和对应的绝对工作区路径。
4. 待验收允许安装后，在各台电脑的项目目录运行 `pwsh -File .\scripts\install.ps1`，重载 Antigravity，再运行 `pwsh -File .\scripts\doctor.ps1`。远端的一次性守望程序由插件按需启动。

## 101 微信提醒

在 101 上用编辑器写入当前 SSH 用户的 `~/.sct-key`，只填 Server酱 SendKey，并用 `chmod 600 ~/.sct-key` 限制文件权限。守望程序优先读取非交互 SSH 进程已有的 `SCT_KEY`，其次读 `~/.sct-key`，最后才读可选的 `remote.notifyKeyPath`（101 上的绝对路径）。配置里只放可选路径。旧的 `SCTxxx...` 占位值会跳过。

对 `101-codex` 派发时可传 `notifyOnFinish: true`。`notifyWatcher.started` 表示后台守望已启动。实际能否推送还取决于 101 本机的 SendKey 和 Server酱连通性。守望每 15 秒只读检查目标轮次，等待审批时最多提醒一次，完成、失败、中断或超时时发最终状态并退出。`remote.watcherTimeoutMs` 默认 4 小时，上限 8 小时。微信内容只含状态及任务标识。

## 可选 DSH

从 0.2.0 起，`dsh-agent-command-center` 自己提供会话控制接口。Windows 桌面版安装到 desktop 配置，101 Web 版安装到 web 配置。两端都保留 DSH Bridge 和 Better Sidebar，无需原协作台。

1. 在指挥中心用户配置的 `dsh` 中按目标端填写 `baseUrl`（Bridge 根地址）、`id`（主机 ID）、`environmentId`。首次配置可保留示例的 `token` 占位值。仅在 Bridge 开启访问认证时设置 `bridgeToken`。跨机连接使用受信 HTTPS 或私有隧道。
2. 在运行指挥中心的电脑执行 `node scripts/pair-dsh.mjs win-dsh win-dsh.json --rotate`。101 改用 `node scripts/pair-dsh.mjs 101-dsh 101-dsh.json --rotate`。首次启用或轮换令牌时使用 `--rotate`，仅补发配对文件时省略。每次只更新所选目标的令牌。
3. 将对应 JSON 放到各端 DSH 运行用户的 `~/.dsh/agent-command-center/`，保留文件名且仅本人可写。配对文件只含身份和令牌的 SHA-256 校验值。令牌本身只保存在指挥中心配置中。配对文件与配置均不可提交到仓库。
4. 空闲时重启相应 DSH 和指挥中心，用 `bridge_list` 指定目标和 `fresh=true` 验证可达，再读取已有会话的状态和公开消息。未配置的端不会出现在侧栏和 `bridge_list(target="all")` 中。

## 主会话与本地接力

每条执行会话的主会话记录保存在本机。客户端侧栏按所在对话筛选，独立看板按最近一次已识别的发起对话筛选。结果只回发起方一次。

如果实现和评审会话都运行在同一 Linux 主机，可以直接在那台主机上运行有界接力。见 [本地双会话接力](LOCAL-RELAY.md) 和 [平台分工](PLATFORM-BOUNDARY.md)。

## 排错

- 101 离线时先核对 SSH 别名、免密和进程归属。Node 不在远端非交互 `PATH` 时会搜索 nvm，也可用 `remote.nodeBin` 指定绝对路径。`remote.socketPath`、`remote.callerThreadId` 可显式固定；该 UUID 必须对应 101 上真实存在的会话。仅无桌面且明确配置 `daemon` 时才走旧控制 Socket。
- DSH 列表不可达时，检查 Bridge 根地址、指挥中心插件版本、配对文件的主机和环境，以及两层认证配置。`DSH_NOT_CONFIGURED` 表示本机用户配置缺少该目标。
- 新建 Codex 桌面会话时，请先在原窗口添加对应的本地项目。当前桌面工具若要求首条消息而未传 `prompt`，回执为 `not_sent / initial_prompt_required`。DSH 新建要求目标工作区有可见的原生会话作为定位依据。
- 收到 `unknown` 时，按回执给出的会话或操作标识去原窗口核对。守望启动失败时，原派发的 `accepted` 回执仍然有效。
