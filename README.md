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

按成员、工作区或标题找会话。点开会话可阅读近期 Markdown 消息、答复审批。底部「直接发消息」可绑定当前对话并接收回复，「引用」只复制会话信息。窄屏点左上角的下拉箭头切换视图。以下截图使用模拟数据。

![会话看板中的剩余额度、会话列表和审批选项](docs/images/dashboard.png)

## 讨论室

选中会话，点「拉讨论组」。本机成员首轮独立作答，随后可用 `@成员` 追问。按 Ctrl + Enter 发送，Enter 换行。

![四位成员讨论离线搜索范围，右侧显示主持人纪要](docs/images/discussion.png)

## 结论转派单

点「结论转派单」，对照纪要核对按负责人生成的草稿。讨论未结束时也能提取主持人列在「已确认任务」下的分工。可以逐项修改，选择已有会话或新建会话，再单独或批量确认发送。

![左侧查看讨论纪要，右侧勾选并编辑两位负责人的离线搜索任务](docs/images/dispatch.png)
