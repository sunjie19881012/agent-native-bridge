# Agent 指挥中心使用指南

[返回项目首页](../README.md) · [独立看板](#独立看板) · [Codex 插件](#安装-codex-插件) · [Antigravity 插件](#安装-antigravity-插件) · [本机配置](#本机配置) · [MCP 工具](#工具) · [侧栏与体检](#侧栏与体检)

## Windows 桌面会话联动

DSH 桌面端使用 Better Sidebar 的原生右栏。DSH 0.3.0-rc.2 可配 Better Sidebar 0.35.1，旧版 0.33.0 适用于 DSH 0.2.2 系列。升级客户端后如果右栏只剩内置工具，先核对 Better Sidebar 的兼容范围。先更新本机 17788 看板，再在 `plugins/dsh` 中用 `npm pack` 打包，使用 DSH 的 desktop 配置安装本地包。插件随会话打开单例标签，可以从侧栏的加号菜单重新打开。只允许 `dsh-app://app` 嵌入专用页面。普通看板仍拒绝嵌入。

Codex 使用本地插件 **Agent 指挥中心**。在目标对话中打开插件的对话面板。每条对话有自己的面板实例，入口由用户打开，插件不会强制展开右栏。派单来源取自 Codex 调用的 `_meta.threadId`。缺少线程 ID 时只能查看，不能使用最近派单的会话代替。看板和讨论室打包成一个 MCP App 资源，面板通过本地 stdio 服务访问 17788，页面不持有看板令牌。

这两个入口按会话 ID 筛选。新会话填写首条消息后选择「创建并绑定」，已有会话点开阅读面板，选择「直接发消息 → 发送并绑定」。看板先通过本机适配器核实来源 ID 和工作区，再派单。结果在来源空闲后回推，绑定信息不作为 MCP 身份凭证。没有首条消息时只创建。

### 安装 Codex 插件

先更新本机指挥中心。旧版不支持对话绑定，插件会提示先更新。在项目目录中将插件生成到一个专用的本地市场目录，保留该目录供后续更新。需要 Node.js 22.13 以上版本。

~~~powershell
npm run build:codex -- ..\..\tmp\command-center-market
codex plugin marketplace add ..\..\tmp\command-center-market
codex plugin add agent-command-center@command-center-local
~~~

在 Codex 插件列表确认已启用。验收时分别打开两条对话的面板，核对页头和“仅看当前对话”。选择测试会话派单，确认结果只回到发起线程。普通看板的“最近派单来源”不表示当前窗口。旧的 `--codex-link` 仅用于排查独立页面。

更新时一起核对本地市场和 Codex 已安装目录中的 `panel.html`、`server.mjs`。插件按页面内容生成资源地址，例如 `ui://command-center/panel-<SHA256 前 16 位>.html`。旧标签的地址仍可读取。首次从固定地址升级时，正在运行的旧插件需要重新加载。若关闭侧栏再打开仍显示旧界面，先保存工作，完全退出并重新打开 Codex。看板上的刷新只更新会话数据。

验收时在 Codex 侧栏确认当前对话卡片显示“当前会话”且无法点击，再打开另一条会话，确认有“返回”和“隐藏”。仅核对磁盘文件不能确认已打开的页面版本。

### 101 的对话面板

101 Web 版 DSH 在 Windows 通过原快捷方式打开，使用 `http://127.0.0.1:3081`。把 `plugins/dsh` 打包安装到 101 的 web 配置，已适配 Better Sidebar 0.28.2。面板只接受与入口匹配的父窗口，来源为 `101-dsh`。Windows 桌面版继续使用 `win-dsh`。

101 Codex 通过 `npm run build:codex -- <市场目录> /home/<用户名>` 单独生成 Linux 安装包，随后在 101 本地注册市场和安装插件。它使用 DSH 自带的 Node.js，来源为 `101-codex`。

经确认后，在 101 用户的 `~/.local/share/agent-command-center` 准备权限为 700 的目录。在 Windows 指挥中心配置的 `remote` 中增加 `panelHome`，值为该用户的绝对主目录。看板重启时通过已有的 `sshTarget` 连接，转发到 101 的私有 Unix 套接字。该账号能使用本机看板的操作权限。连接中断后每 15 秒重连，未配置时关闭此功能。101 两端可派单和收回执，讨论室成员范围保持不变。

## 独立看板

在源码目录或已安装的插件目录中运行以下任一命令。PowerShell 脚本在后台启动看板，可关闭启动终端。

~~~powershell
pwsh -File .\scripts\start-dashboard.ps1 -Open
# 也可在当前终端前台运行
node bin/dashboard.mjs --open
node bin/dashboard.mjs --status
node bin/dashboard.mjs --stop
~~~

新建会话、派单和讨论室都从目标端读取可选模型。已有会话优先显示实际回报的模型和思考强度。切换模型后，强度列表会跟着更新。若客户端未提供可选项，控件会置灰并说明原因。

讨论中点空闲成员的头像，选择模型和强度，再点「调整并重报」。只有该成员会重新确认设置，讨论轮次和历史消息保留。吉米尼只提供当前模型的强度列表。首次切到尚未回报强度的模型时，先选模型并重报，再打开头像选择强度。已有主持会话和已启动的 Cage 会话请在原客户端调整后点「沿用当前设置并重报」。DSH 专用会话可直接调整，设置只作用于所选会话。

讨论室只邀请本机成员，默认给主持人和其他成员各开专用会话。点「拉讨论组」会带入所选端和工作区。需要沿用原对话时，在「主持会话」中选「选现有会话」。确认模型后，成员首轮独立作答，后续可以用 `@成员` 或 `@All` 追问。结束时可将纪要转成派单，派单目标也可以是远程会话。

**结论接收方**默认选中面板能识别的当前主会话，也可以另选或选择「不回传，仅保存纪要」。从 Cage 的 MCP 创建讨论时默认回传给发起者，沿用发起会话主持时不重复回传。一间讨论只设一个接收方，一个主会话可以接收多间讨论。收尾前可在「讨论设置」中更换或解除，移交主持人不影响接收方。

收尾后，指挥中心按队列顺序回传最终摘要、讨论室 ID 和可用的纪要路径。主持人未单独写摘要时，取纪要前约 4,000 字。主会话忙碌、等待审批或暂时离线时最多等 24 小时，重启后继续排队。工作区变化会停止投递。回传失败可在「纪要」中重试，回执不明时先去主会话核对，系统不会自动重发。回传不改变普通派单的绑定。

**讨论列表**默认折叠「已归档」和「已隐藏」。历史已结束讨论自动归档，不补发总结。新讨论收尾后无须回传或回传成功即可归档。审批、异常及回传排队优先显示。点「⋯ → 隐藏讨论室」只整理列表，讨论继续运行。在「已隐藏」中打开原房间可取消隐藏。窄版点顶部标题打开同一列表，支持搜索历史讨论和「仅看当前主会话」。从会话的「基本信息」可查看关联讨论室。

在已结束的房间点「⋯ → 发起续会」，补充本次议题后创建。新房间带入上次纪要、成员及可用设置，使用新的专用会话。原记录、纪要与附件保留在原房间。

讨论室默认使用「精简」视图，收起历史轮次的成员发言，保留老板的补充和系统提醒。消息超过 8 行时先显示约 6 行，点「展开全文」查看原文。切到「完整」可展开所有轮次和全文。自动刷新会保留手动展开的内容和阅读位置。

展开「参与情况」可查看每位成员的发言次数、最近发言轮次和当前状态。点成员行只看其发言，再点一次返回。回复人数按每轮发言成员去重，就绪确认和背景摘要不计入发言。历史轮次无法确定当时的成员总数时，只显示实际回复人数。

会话阅读面板和讨论室打开时显示最新消息。停在底部会跟随新消息，往上翻时保留阅读位置，点「↓ 回到最新」恢复跟随。

吉米尼的后台 CLI 会话会优先显示当前连接的执行和审批状态。断开后，如果记录停在本次开机前，或能核实本轮执行进程已退出，看板会显示「已中断」。只有旧的运行标记、无法核对进程时显示「状态待核实」，请先确认进度再派单。

吉米尼等待审批期间，指挥中心会暂停本轮执行和讨论室的超时计时。处理完最后一项审批后继续计时。重载讨论室会话时会核对已确认的审批模式。遇到旧版遗留的失败任务，可以在原房间点「召回」或直接 @吉米尼。指挥中心先核对原回复和执行状态，确认原轮已结束且没有收到答复时才重新投递，并附上老板或主持人点名补充的要求。

吉米尼请求工具权限时，审批区固定在会话阅读面板的标签下方。当前讨论轮次的审批也会显示在讨论室顶部和成员卡。核对工具或文件后选择 Antigravity 提供的操作，同一条请求在一处处理即可。

吉米尼用内置工具读取文件时，指挥中心核实读取类型和完整路径后，可选「允许一次」「本会话读此文件」或「本会话读此目录及子目录」。目录授权从当前文件所在的文件夹开始，同一会话后续读取范围内的文件时自动通过。写入、删除、命令、其他工具及无法核实路径的请求仍按原审批流程处理。

点击讨论室里的吉米尼成员卡，或打开看板会话顶部的「读取授权」，在对应路径旁选择「撤销授权」。撤销对后续请求生效。授权只保存在当前连接的内存中，连接断开或指挥中心服务重启后失效。

讨论室自动新建的会话默认收进看板的 **讨论室会话**，可按讨论标题搜索。待审批和异常会话仍会出现在普通列表。手动拉入的会话和发起讨论的原会话保留原位置。

Windows Codex 支持侧栏分组时，新建的专用会话会移入「讨论室」。收尾保存纪要后，仅在会话仍在原分组、空闲且最后一轮与讨论记录一致时尝试归档。星标、已绑定主会话或仍有派单的会话会保留。旧会话只在指挥中心分类，Cage、DSH 和 Antigravity 的原生会话列表不变。

在讨论室右上角打开 **⋯ → 讨论设置**。就绪、讨论中和暂停时都可以调整，进入收尾后锁定。暂停时保存设置不会自动继续讨论。

- **轮数和消息上限**最多为 40 轮、300 条消息。调低上限时要为已开始的轮次和待收回复留出空间。
- **主力和参与方**可以互换。主力跟进讨论进展，参与方在首轮后按点名回复。
- **移交主持人**时，把接任者的角色改为「主持人」，再点「保存并移交」。原主持人默认转为主力，也可以改成参与方。已有会话保留，历史消息保留发言时的角色。新主持人负责后续追问和纪要。
- **添加成员**时选择本机端、工作区和角色，每间最多 12 人。首轮开始前增员，由主持人重新核对就绪名单。讨论中增员，只需核对新成员的模型并点「确认加入」。新人在首轮独立作答，从第二轮起加入时会收到原议题、纪要和讨论记录。新人确认加入后才可以接任主持人。

成员卡的「已回复」只统计本轮实际发言。显示「等待新发言」时，房间仍然开放。需要确认请明确写 `@成员名` 或 `@All`，只写「两位请回复」不会点名。讨论已有结论时，点 **⋯ → 结束讨论** 生成纪要。

**按人点名**时，主持人会看到各成员上次发言的轮次和已经处理到的消息编号。请从该位置往后核对，只概括影响对方任务的决定、变化和未决问题。每人另起一段，例如

> @约翰
>
> 摘要：搜索范围已确定为本地下载的文章。
>
> 问题：如何避免索引尚未下载完整的正文？

成员收到自己的段落和 @All 的共同问题。直接点名无需等待主持人补写摘要。主力与主持人未被点名时仍会收到近期进展。普通追问的正文预算为参与方约 4,000 字符、主力和主持人约 8,000 字符。超长内容显示节选和消息编号。

被点名或收到 `@All` 后，成员即使没有补充也会在讨论室留下「无补充（回应 #17）」这样的确认，计入该轮发言并通知主持人。旁听时返回的 `[无需补充]` 仍会静默处理。

临时 Markdown 文件保存在指挥中心所在机器的系统临时目录中。按编号查阅缺少的原文即可。文件含对应时段的其他发言和附件路径，不含原生会话的私有历史。主持人可追溯至最早尚需补充背景的成员。临时文件可能被系统清理，原始消息仍保存在讨论室。

浏览器固定入口为 [127.0.0.1:17788](http://127.0.0.1:17788/?dashboard=1)。如需更换端口，设置 `AGENT_NATIVE_BRIDGE_PORT`，也可在启动时传 `--port` 或 PowerShell 的 `-Port`。Antigravity 在右栏的 Plugins 菜单提供一个「Agent指挥中心」入口。它与其他客户端共用独立进程的会话、讨论室和派单队列，看板停机时等待重连，不接管端口。更新入口后需重新加载插件，单独重连 MCP 只会刷新会话工具。

各端共用主会话记录。卡片显示发起时间最近且已获受理的派单来源。开启「仅看当前对话」后，Codex、DSH 和 Cage 按所在对话筛选，独立看板按最近一次已识别的发起对话筛选。

「吉米尼 · Antigravity」的桌面会话和后台 CLI 分开显示。AGY 桌面插件已连接、工作区可核对且会话空闲时，标有「桌面 · 可派单」的会话可以直接接收消息。派单前会再次核对原会话状态。模型、思考强度和审批沿用 AGY 原窗口设置。桌面消息含任务编号和 Git 摘要最多 12,000 个 UTF-16 代码单元，旧版插件为 4,000。超限时请精简消息或取消附带 Git 摘要。

「桌面 · 仅可查看」仍可从本机记录读取最近一轮公开问答。连接中断后如提示送达未知，先核对原会话，避免重复派单。后台 CLI 会话继续通过 ACP 接收任务和审批。

Cage 分组显示该桥接凭据可访问的托管或显式绑定会话。个人会话请在 Cage 工作台查看，工具审批也在原窗口完成。

Windows 看板每分钟读取一次 agy-capsule 的本机额度快照。请在 agy-capsule 设置中开启「导出配额 JSON 供外部工具」，文件位于 `%USERPROFILE%\.gemini\config\agy-capsule\quota-export.json`。看板按原采样时间计算，超过 10 分钟或已重置的窗口不再显示。缺少快照时将鼠标移到额度格查看原因。看板不会为了查额度启动 AGY CLI，手动使用 CLI 和正常软件更新不受影响。

通过指挥中心新建 Antigravity、Windows DSH 和 101 DSH 会话时，客户端支持 Auto 就默认选择「Auto · 自动审核」。DSH 的 Auto 允许访问工作区外的文件，由原生审核器评估操作风险，必要时仍会请求确认。希望限制写入范围时可选「工作区写入」。客户端未提供 Auto 时沿用原生设置。

已有会话保留原审批模式。在会话卡「直接发消息」、讨论室成员设置或派单页选择新模式后，发送或重报时才切换。若客户端未确认所选模式，指挥中心会停止本次投递。切换不会自动批准已经弹出的请求，也不会改变其他会话的设置。

Windows 和 101 Codex 的审批设置由原生客户端决定。指挥中心按会话、工作区和轮次核对已跟踪任务启动时的审批模式。与「帮我批准」不一致时，会话卡和讨论室成员卡会提示，读不到对应记录时显示「审批未核实」。执行中切换模式以 Codex 原会话为准，下一轮重新核对。核验不修改权限，也不会拦截发送。

从获授权的 Cage 会话或 Antigravity 对话派单后，完成、失败、中断和待审批提醒回到发起方。Cage 发起会话忙时，回推按派单顺序排队。回推和讨论室消息不占用主动派单的 5 小时限额。审批请在出现请求的原生窗口处理。

如需把看板放到 Cage 窗口旁边，在 Edge 的「更多工具 → 应用」选「将此站点安装为应用」，或在 Chrome 的「投放、保存和分享」选「将网页安装为应用」。详细配置见 [多端使用指南](MULTI-MACHINE.md)。

## 离线验收

在项目目录用 Node.js 22.13 或更高版本运行。首次准备依赖需要 npm registry 或事先缓存的 ws 包。

~~~powershell
npm ci --ignore-scripts
npm test
~~~

测试使用模拟的 Windows 管道、101 桌面管道和 Daemon WebSocket，并覆盖 MCP stdio、DSH Bridge 认证、Server酱请求、Sidecar 状态及 Markdown 渲染。

## 安装 Antigravity 插件

1. 在 Windows、macOS 或 Linux 执行 `npx -y github:sunjie19881012/agent-native-bridge`。本地检出也可用 `node bin/install.mjs` 或 PowerShell 7 的 `pwsh -File .\scripts\install.ps1`。默认写入 `~/.gemini/config/plugins/agent-native-bridge`，Antigravity 从 `mcp_config.json` 启动 stdio Server，后台连接负责会话查询和消息回推。
2. Windows 本机与 101 均支持免 Hook 自动发现：Windows 直接扫描活动 `\\.\pipe\codex-app-tools-*` 管道与最新 rollout 会话，重载 Antigravity 后即可开箱即用。
3. **可选（多窗口固定提示）**：若同时开启多个 Codex 桌面窗口并希望按窗口写提示文件，可执行 `pwsh -File .\scripts\install-codex-hook.ps1`（合并用户级 `hooks.json` 并自动备份，用 `-Action Uninstall` 卸载），然后在 Codex 桌面端启用并信任该 Hook 即可写入 `win-codex-pipe.json`（若指向旧管道会自动回退到活动管道）。
4. 重载 Antigravity 后，可在独立看板或通过 `bridge_list`、`bridge_status`、`bridge_read` 查看会话。真机派发与中断只使用用户指定的专用测试会话。

Codex 用户级 Hook 的文件路径和信任流程见 [Codex Hooks 文档](https://developers.openai.com/codex/hooks)。

安装器支持 `--dir <path>`，也可用 `ANTIGRAVITY_PLUGIN_DIR` 设置目标目录。`--dry-run` 预览，`--skip-npm` 跳过依赖安装，`--uninstall` 卸载插件。升级和卸载保留 `~/.gemini/config/agent-native-bridge/` 下的配置和偏好。

## 本机配置

状态目录默认是 `%USERPROFILE%\.gemini\config\agent-native-bridge`。`AGENT_NATIVE_BRIDGE_HOME` 优先，兼容旧的 `AGY_NATIVE_BRIDGE_HOME`。Hook、MCP 和 Sidecar 需使用同一目录。首次安装时，默认新状态目录缺失才会从旧目录复制 `config.json`、`prefs.json` 和 `preferences.json`。旧插件和旧状态目录可用于回滚。

下面列出可覆盖的字段。`workspaces` 用于固定指定会话的工作区。

~~~json
{
  "win": {
    "sessionsRoot": "C:/Users/YourWindowsUser/.codex/sessions",
    "requestTimeoutMs": 15000
  },
  "remote": {
    "sshTarget": "codex-101",
    "transport": "desktop-pipe",
    "requestTimeoutMs": 15000
  },
  "workspaces": {
    "win-codex": {},
    "101-codex": {}
  }
}
~~~

下文的 101 指远程 Linux 主机。示例使用 SSH 别名 `codex-101`，按实际环境修改 `remote.sshTarget`。

Windows 的 `sessionsRoot` 默认取 `CODEX_HOME` 下的 `sessions`，省略 `CODEX_HOME` 时取用户目录下的 `.codex/sessions`。可选填写 `win.callerThreadId` 指定固定调用会话 UUID；未填写且无 `win-codex-pipe.json` 时，自动扫描 `\\.\pipe\codex-app-tools-*` 与 `sessionsRoot` 下最新 `rollout-*.jsonl` 提取会话 UUID。

101 需要免密 OpenSSH 和已信任的主机密钥。`sshTarget` 可填 `~/.ssh/config` 中的主机别名。可用 `remote.nodeBin` 指定 Node 的绝对路径。省略时先查非交互 SSH 的 `PATH`，再从 `~/.nvm/versions/node` 中选取最新可运行版本。默认用 101 的最新 rollout 文件名取真实会话 UUID 来查询会话列表和额度，也可把 101 上已存在的会话 UUID 填入 `remote.callerThreadId`。

省略 remote.transport 或设为 desktop-pipe 时，SSH 从 /tmp/codex-app-tools-当前用户UID/ 中按修改时间降序选用第一个能连接的 .sock。也可以用 remote.socketPath 固定桌面管道绝对路径。连接失败时直接报告，只有无桌面服务器显式设置 remote.transport 为 daemon 才连接 Daemon。旧配置若留有 app-server-control.sock，切到桌面模式时请移除 remote.socketPath，使其自动发现桌面管道。

显式 daemon 模式下，remote.socketPath 默认取 /home/user/.codex/app-server-control/app-server-control.sock。

### Cage Claude

Windows 需要能通过 WSL 访问已更新并解锁的 Super-Cage。`cage.cage-claude` 是可选配置。凭据由 Cage 工作台所有者按项目签发，只授予对应项目的桥接托管会话访问权。留空或省略 `cage` 时无需 WSL。

多个项目可填在 `cage.cage-claude.workspaces` 中。键是 WSL 项目绝对路径，值是该项目的专用凭据 JSON 绝对路径。原有的 `workspacePath` 和 `credentialPath` 配置仍可使用，也可和 `workspaces` 一起写。

```json
{
  "cage": {
    "cage-claude": {
      "workspaces": {
        "/home/user/projects/alpha": "/home/user/.config/cage/alpha-bridge.json",
        "/home/user/projects/beta": "/home/user/.config/cage/beta-bridge.json"
      }
    }
  }
}
```

在 Cage 控制端的配置目录中，`bridge-native-mcp-workspace` 每行登记一个项目绝对路径，沿用原有私有文件权限。已登记项目的新建和重开会话会加载项目 `.mcp.json`，支持默认 stdio、HTTP 和 SSE。`native-bridge` 由 Cage 注入，以便任务结果返回发起派单的原会话。

- `wslDistro` 可指定发行版。省略时使用 WSL 默认发行版。
- `cageBin` 默认 `/home/jay/.claude-cage-wsl/bin/cage`。单次请求超时默认 20 秒。
- `maxSendsPer5h` 限制主动派单，默认 10 次，可设置 1 至 200。自动回推单独排队，发送编号仍保存在本机状态目录的 `cage-dispatch.sqlite` 中用于去重。
- 回执丢失后，指挥中心先用原请求编号核对投递状态。确认未送达时按退避时间重试，仍无法确认时在卡片上保留提示。「刷新」和「重置 Cage 限额」都可以再次核对，「重置 Cage 限额」同时清空主动派单的 5 小时计数。
- 未知回执的底层错误码和请求编号写入 Sidecar 日志，并在同一 SQLite 文件的 `receipt_events` 表保留最近 256 条。
- `killSwitchPath` 可指向 Windows 或 WSL 的绝对路径。文件存在时阻止桥接写操作。
- `approvalTimeoutMs` 默认 15 分钟。超时提醒一次并停止该轮的高频详情轮询和自动跟进。

配置模板见 [config.example.json](../configs/config.example.json)。启用步骤见 [办公室与家里电脑配置](MULTI-MACHINE.md)。

## 工具

| 工具 | 使用方法 |
|---|---|
| bridge_list | target 省略时返回全部已启用目标。单端默认 30 条。缓存有效期为两个心跳周期，最多 10 分钟。fresh=true 强制实探。实探失败时若回显旧列表，结果带 stale=true 和 cacheAgeMs。 |
| bridge_status | 传 target 和 sessionId，实时查看状态、当前轮次、待审批标记和工作区。有可用的额度缓存时附带 rateLimits。 |
| bridge_read | 传 target 和 sessionId，默认读取最近 3 条公开消息，上限 20 条及 24,000 个字符。用 nextCursor 继续，pageTruncated 表示本页内容存在裁剪。 |
| bridge_send | 必填 expectedWorkspace。默认使用 queue 模式。看板队列可用时，忙碌会话的任务会排队，空闲后依次投递。未接入队列时，忙碌会话可返回 not_sent / queue_waiting_for_idle。Windows 和 101 默认桌面管道回传 beforeTurnId。显式 daemon 模式的 steer 绑定当前轮次，成功后返回 turnId。 |
| bridge_interrupt | 必填 expectedWorkspace 和 expectedTurnId。显式 daemon 模式能停止仍处于 active 且匹配的轮次。Windows 和 101 默认桌面管道返回 delivery_mode_unsupported。 |
| bridge_create | 传 target、workspacePath 和 title，可选 prompt。桌面 Codex 需要唯一匹配的本地项目，部分版本要求首条消息。DSH 需要同工作区已有会话。新建后在原窗口核对模型、思考强度和审批策略。 |

目标为 `win-codex`、`101-codex` 以及已配置的 `win-dsh`、`101-dsh`、`cage-claude`、`win-antigravity`。默认列表包含全部已启用目标。显式调用未配置的可选目标会返回 `DSH_NOT_CONFIGURED` 或 `CAGE_NOT_CONFIGURED`。

Cage 新建会话可省略首条消息，可指定启动模型和思考强度。向已有 Cage 会话派单时沿用原设置。`receipt` 的 `accepted`、`received` 和 `completed` 分别表示 Cage 已受理、消息已进入原会话、该轮已结束。`waiting_approval` 交给用户在 Cage 网页处理。收到 `unknown` 时用 `bridge_read` 核对 `operationId` 或 `requestId`。

`bridge_create` 和 `bridge_send` 支持可选的 `thinking`、`model`。桌面 Codex 拒绝当前接口不支持的参数。Antigravity 的可选值取决于 ACP 会话提供的选项。

会话卡的「直接发消息」和纪要派单共用选择器。新建时优先显示目标端配置，已有会话保持原设置，只提交改动项。模型不在该端目录时仍可沿用，强度只列当前模型报告的档位。两端 DSH 需要新版协作插件，模型 ID 包含服务商前缀。WSL Cage 需要新版控制端和客机助手，且当前授权项目已有可核对账号的会话，才能读取 Claude 模型目录。目录不可用时仍可沿用原生设置。

派发返回 unknown 时保留 operationId，用 bridge_read 在同一会话的用户消息中查找 [AGY_BRIDGE_OP:operationId]。显式 daemon 模式的历史若提供 clientId，会映射为 operationId。该模式也可在项目目录用以下只读命令核对：

~~~powershell
@'
import { RemoteCodex } from './src/adapters/remote-codex.mjs';
import { readConfig } from './src/shared/config.mjs';
const [sessionId, operationId] = process.argv.slice(2);
console.log(await new RemoteCodex(await readConfig()).reconcile(sessionId, operationId));
'@ | node --input-type=module - '专用测试会话的 ID' '派发返回的 operationId'
~~~

reconcile 只在原生用户消息中查找完全相同的 clientId。历史未命中仍属于 unknown，请在原窗口确认。派发超时和中途断开均只提交一次。

`101-codex` 派发可传 `notifyOnFinish: true`。收到原生 `accepted` 后，插件在 101 后台启动一次性只读守望。`notifyWatcher` 单独报告启动结果，派发回执仍然有效。守望读取 101 本机的 Server酱 SendKey。多机配置、微信提醒和 DSH 排错见 [办公室与家里电脑配置](MULTI-MACHINE.md)。

## 主会话与回推

派单受理后，执行会话卡片显示发起方。新建会话时，首条消息获受理且能识别发起方时才登记主会话。直接在原生窗口交办的轮次照常监控，回推只处理能通过轮次 ID 或派单编号核对的轮次。

待审批提醒每轮一次。完成、失败或中断时，Sidecar 按原生轮次读取脱敏的公开问答（含引用最多 4,000 字符），把回执送给发起该轮的对话。后来的派单更新卡片归属，先前的轮次继续回给原发起方。工具参数 `autoReadOnFinish: false` 可关闭本轮回推。待跟踪轮次保留 24 小时，超时后卡片提示到原会话查看。无法确认回推回执时，在原生会话按操作编号核对。

升级到 0.1.1 时，旧版手动绑定、预绑定和手动自动读取偏好会在加载时清理一次。星标、隐藏、主题及已登记的派单归属继续保留。后续由实际派单登记主会话。

常驻 Antigravity MCP 优先使用宿主提供的对话 ID。缺少该字段时，借助运行中的对话识别。存在多个候选而无法确定发起方时，继续跟踪执行状态。多会话接力由独立模块负责。

### 执行会话主动联系主会话

执行中需要确认需求或汇报进展时，在 Codex、DSH 或 Cage 的指挥中心顶部点「联系主会话」，核对收件人，输入消息后按 Ctrl + Enter 发送。只有当前会话已有派单归属时才显示入口。执行端也可以调用 `bridge_notify_main`，只需填写 `message`（最多 3000 字符），无需填写对方的会话 ID。Antigravity 后台 CLI 在新建或重新载入会话时获得这个工具。

主会话空闲时直接发送，忙碌、等待审批或暂时离线时按顺序排队，最长保留 24 小时。队列在指挥中心重启后恢复。若排队期间执行会话接到新的绑定派单，或收件会话工作区发生变化，旧消息停止投递。主动消息保留原派单归属，不触发自动回推，不占用 Cage 主动派单额度。

工具返回 `accepted` 表示对端已受理，`queued` 表示仍在排队。收到 `unknown` 时先核对主会话记录。重试同一条消息要沿用原 `operationId` 和原文，避免重复发送。

## Linux 本地接力

在同一 Linux 主机上可从命令行串联实现与评审会话。接力使用本机 Unix Socket，按返工次数、单轮时限和总时限停止，微信通知可选。配置与运行见 [本地双会话接力](LOCAL-RELAY.md)，与中心化协作服务的适用范围见 [平台分工](PLATFORM-BOUNDARY.md)。

## 侧栏与体检

顶栏铃铛右侧的主题按钮支持跟随系统、深色和浅色，默认跟随系统。主题保存在本机侧栏偏好中，重新打开时先使用本地缓存，随后与 Sidecar 同步。

打开独立看板或客户端侧栏。指挥中心监控刚派发的任务、`workspaces` 中固定的会话、当前活动会话和星标会话。已配置多个目标端时，可通过 Tab 筛选。仅看当前对话时直接展示跨端配对会话。

常规列表显示其他主会话下的执行会话。可以按标题、工作区路径或 `sessionId` 模糊搜索。每端直接展示 8 条近期会话，可复制引用或展开。其余会话可打开「更多近期会话」查看。

点「+ 新建」后选择目标和工作区。Codex 需要首条消息，可显式指定思考强度。DSH 的首条消息可留空。顶栏在 Codex Tab 显示配额和重置时间，在 DSH Tab 显示北京时间峰谷价和账本或余额。已配置 DSH 时，后台按需刷新余额，失败时保留本地账本。

历史目录中未打开加载的会话显示为「未加载」，已派发待核对的任务显示为「待确认」。卡片支持：
- **星标**：收藏置顶并纳入心跳长期盯梢；
- **当前会话**　侧栏会将所在会话置灰并标注「当前会话」，不能点开或操作。其他会话仍可正常使用。独立看板不会把最近派单的来源当成当前会话。
- **返回 / 隐藏**　点阅读面板右上角的「← 返回」回到列表。点「隐藏」只改变看板显示，可在「已隐藏」里恢复。
- **会话记录**　点选会话后，右侧显示近期公开问答。普通会话最多读取 6 条，后台 CLI 最多 20 条，合计最多 12,000 字符。超过范围请到原会话查看。点「重新读取」可获取最新消息。「基本信息」中可以查看完整工作区路径、模型、思考强度和会话 ID。
- **直接发消息**　在阅读面板底部打开，按端分组时从卡片「···」打开。确认接收方和回推方后点「发送并绑定」。目标忙时先排队，受理后绑定发起会话，完成后回推。独立看板没有当前对话，Cage 会话之间也暂不支持回推，这两种情况显示「仅发送」。
- **引用**　左键复制定位 JSON，包含 `target`、`sessionId`、`expectedWorkspace`，有当前轮次时附带 `expectedTurnId`。右键复制只读查看提示词。两种操作都不会发送消息或改变绑定。
- **读会话**　按端分组时，点此按钮展开最近一轮的公开问答，再点「收起内容」折叠。终态卡片的「新回复」在已读或超过 15 分钟后清除。两种视图都支持标题、列表、引用、代码、表格和 HTTP(S) 链接等 Markdown 内容，原始 HTML 按文字显示。

心跳空闲时每 5 分钟同步，运行或等待审批时每 30 秒同步。某个客户端同步失败后，指挥中心会单独重试，间隔从 15 秒开始逐次翻倍，最长 10 分钟。成功后恢复正常。暂停心跳时仍可手动刷新，桌面通知默认关闭。

打开客户端侧栏，或在同步失败后切回侧栏，会提前检查该端，15 秒内重复打开只触发一次。Windows Codex 断连后，指挥中心还会每 4 秒检查一次本机管道，发现变化就尝试重连。看板保留上次的会话列表，用「连接中」或「同步失败」提示连接状态。只有客户端明确报告会话离线时，卡片才显示「离线」。

每个 MCP 进程在 60 秒内拦截对同一目标、同一会话、同一正文的重复提交。明确返回 `not_sent` 的尝试可按原因修正后再次提交。回执未知时先查原会话。

在项目目录运行以下只读体检命令，检查 Node.js、Windows 桌面管道、101 SSH 与桌面管道及 MCP stdio 握手：

~~~powershell
pwsh -File .\scripts\doctor.ps1
~~~
