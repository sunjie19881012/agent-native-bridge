# Agent 指挥中心

在一个本地看板里管理 Codex、Claude Code（Super-Cage）、DeepSeek Harness 和 Antigravity 的会话。可以直接派单，也可以让多个 Agent 先讨论，再把结论交给其中一个执行。

## 快速启动

安装 Node.js 22.13 或更高版本，在仓库根目录运行以下命令。

```sh
npm ci --ignore-scripts
node bin/dashboard.mjs --open
```

浏览器会打开[本机看板](http://127.0.0.1:17788/?dashboard=1)。接入其他客户端或远程 Linux 主机，请看[安装与配置](docs/GUIDE.md)和[多机指南](docs/MULTI-MACHINE.md)。

## 会话看板

按工作区或标题找会话，查看剩余额度、任务进度和回复。以下截图用模拟会话演示离线搜索项目。Codex 完成任务后，结果会排队等 Claude 空闲，再自动送回原对话。

![会话看板中的运行状态、主会话和回推队列](docs/images/dashboard.png)

## 讨论室

从会话卡片点「拉讨论组」。本机成员首轮独立作答，随后可用 `@成员` 追问。按 Ctrl + Enter 发送，Enter 换行。

![三位成员讨论离线搜索范围，右侧显示主持人纪要](docs/images/discussion.png)

## 结论转派单

点「结论转派单」，对照纪要核对按负责人生成的草稿。可以逐项修改，选择已有会话或新建会话，再单独或批量确认发送。

![左侧查看讨论纪要，右侧勾选并编辑两位负责人的离线搜索任务](docs/images/dispatch.png)
