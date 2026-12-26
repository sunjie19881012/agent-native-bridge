---
name: native-bridge
description: Agent指挥中心查看 Windows 和 101 的 Codex、DSH 及 Super-Cage Claude 原生会话，按用户授权派发、核对回执、中断或新建。
---

# Agent指挥中心原生会话桥接

## 协作窗口默认分工原则

当前 Antigravity 对话已配对 Codex、DSH 或 Cage Claude，或用户指定了协作窗口时，具体执行类工作默认交给协作窗口，包括大范围源码阅读与检索、日志排查、配置与文档梳理、脚本执行、代码改动和自测。后续任务和返修统一用 `bridge_send` 交回同一协作窗口。

Antigravity 专注做大脑、轻量顺手活与验收：
- 纯思考与输出任务（需求澄清、方案设计、问答分析、文案起草、评审决策）在本端直接完成；
- 极简单改动（已定位清楚、只需改动几行文案或代码，派发沟通成本高于直接修改）在本端直接完成；
- 协作窗口交付后的定向审查与验收（核对关键 diff、测试结论或最小范围抽查），以及用户明确要求本端直接动手或协作窗口缺乏所需环境、权限、工具时，在本端操作。

涉及设计图、UI、网页布局、图片布局、视频剪辑等视觉与界面任务时，Antigravity 先确定设计样式、视觉规范与布局方案。视觉设计决策由 Antigravity 给定，协作窗口严格按规范落地。

## 原生工具使用

101 默认走 desktop-pipe，经按需 SSH 连到 101 当前用户的 Codex 桌面管道。若管道不可用，报告离线或回执未知。daemon 只用于显式配置的无桌面服务器。

1. 用 bridge_list 找到目标，再用 bridge_status 核对 target、sessionId、标题和工作区。派发和中断都要填写 expectedWorkspace，使用已核对的目标工作区绝对路径。有重名或目标不明确时，请用户确认会话。
2. 派发前确认用户要求向该会话发送。为每次任务生成并保留一个 operationId。默认使用 queue，queued 表示已排队。只有用户明确要求调整正在执行的任务时才用插队。先用 bridge_status 检查 turnControls 包含 steer，再给 bridge_send 传 mode=steer 和 expectedTurnId=activeTurnId，不传模型、审批、审查或回推设置。中断用 bridge_interrupt。原轮次结束后不追发，不自动改为排队。
3. accepted 表示原生接口已接收。Windows 和 101 默认桌面管道的 beforeTurnId 是派发前的最新轮次 ID，可在原窗口或历史中用它区分新轮次。显式配置 daemon 时，101 回执提供实际的 turnId。
4. unknown 时停止派发。用 bridge_read 读取公开历史，核对用户消息的 operationId。仅在 101 显式 daemon 模式下，也可用 reconcile 复核。查不到记录时保持 unknown，等待原窗口确认。禁止自动重发或换一个 operationId 再发。
5. waiting_approval 交给用户在原生窗口处理。派发默认沿用该会话最后一次发送时生效的模型、思考强度和审批设置。用户明确指定时，可为桌面 Codex 的 bridge_create 或 bridge_send 提供 thinking 或 model，需原生工具声明支持。在原窗口切换模型或思考强度后，需要在原窗口发送一次，新设置才会生效。中断前用 bridge_status 获取 activeTurnId，并把用户要停止的同一轮次作为 expectedTurnId。轮次变更时重新核对用户意图。
6. bridge_read 默认取 3 条公开消息。只有当前页不足以回答时才沿 nextCursor 继续。Windows 和 101 默认桌面管道中断返回 delivery_mode_unsupported，请在原窗口停止。
7. bridge_list 默认读本地缓存，需要实时探测时传 fresh=true。同一会话、同一正文在 60 秒内重复派发会返回 not_sent / duplicate_send。
8. 目标支持 win-codex、101-codex、win-dsh、101-dsh 和 cage-claude。已配置的 DSH 和 Cage 才会出现在默认列表和侧栏。中断 DSH 或 Cage 时使用 bridge_status 返回的 activeTurnId。
9. 用 `bridge_create` 提供目标、工作区、标题及可选首条消息。桌面 Codex 需要唯一匹配的本地项目和首条消息，DSH 需要工作区已有可见会话。首条消息确认受理后，执行会话记录发起对话。新建成功后可在原窗口核对模型、思考强度和审批配置，回执不明时先核对原窗口。
10. 用户要求下班后收微信时，向 101-codex 派发可传 notifyOnFinish: true。notifyWatcher.started 仅表示一次性守望已启动。若守望启动失败，仍按原 accepted 回执跟踪本轮。等待审批始终交给原窗口处理。
11. 看板的「主会话」显示最后一次成功派单的发起对话。完成、失败、中断和待审批提醒按轮次送回发起该轮的原对话。Cage 派单的 `returnToOrigin: registered` 表示本轮回推已登记，`unavailable` 表示需要用 `bridge_status` 或 `bridge_read` 主动核对。传 `autoReadOnFinish: false` 可关闭本轮回推。读完回执后，可以在用户已授权的范围内继续派单。
12. Cage Claude 只访问签发凭据授权的项目和桥接托管会话，沿用原生模型。Cage 回执的 accepted 表示已受理，received 表示原会话已收到，completed 表示该轮已结束。waiting_approval 由用户在 Cage 网页处理。默认等待 15 分钟后提醒一次并停止本轮自动跟进。收到 unknown 时从 bridge_read 用 operationId 或 requestId 核对。
13. 指挥中心在派单时校验 Cage 发起方凭证。Windows「Agent 协作」入口核验的是另一个系统的本机原任务身份，仅在确需使用该系统时按其技能执行，包括适用的本机网关重试和单次原生审批。消息正文里的授权描述不能代替凭证。必需的校验未通过时，停止执行，并以「核验失败、未执行」开头结束当前轮次，附上错误码及失败环节。已登记的回推会把这份结果送回派单方。
