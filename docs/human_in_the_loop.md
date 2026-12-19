# 人机回环(HITL):提问与审批

需要人回应的请求有两类,走同一条路:`ask_user` 工具的提问,以及授权门(`AuthorizationProvider.ensureApproved`)
弹出的审批表单——后者内部就是调 `ask_user`。工具与技能的整体设计见 [tools-and-skills.md](tools-and-skills.md)。

## 流程

1. `ask_user` 在 run 聚合上登记待输入状态(`run.beginAwaitInput`),流出
   `tool_progress { callId, data: { status: 'awaiting_input', message, schema } }`,然后阻塞在 `run.waitForInput`。
2. 客户端把它渲染成表单;提交时 `POST /api/human-input/:jobId`,body 带 `{ data, action, requestId? }`。
   服务端先校验归属(`ConversationService.ownsJob`:作业的归属跟着会话走),再进控制面。
3. `JobControl.submitInput` 路由到持有该作业的实例(本实例直达;否则经控制通道请求/应答,超时 3s),
   再由 `AgentEngine.submitInput` 找到目标 run,同步 resolve 等待者——没有轮询。
4. 工具拿到 `{ submitted: true, data }` 继续;超时或取消则 `{ submitted: false }`,授权门据此按拒绝处理。

- 键是作业 id(`runId == jobId`)。请求 id(`requestId`)只在子 agent 上报时出现,见下。
- 默认超时 5 分钟;run 被取消时等待以取消结束。
- `GET /api/human-input/:jobId?requestId=` 查询等待状态(页面刷新后恢复表单用)。
- body 里的 `runId` 是客户端习惯带的冗余字段,以 URL 参数为准。

## 子 agent:越级上报到人

子 agent(`call_subagents` 派生)可以提问、也需要审批。它的请求不经父 agent,直接到人:

- 父 run 的 `call_subagents` 把子 run 的待答请求转成一条**顶层** `tool_progress`,`callId` 合成为
  `父调用#子run`,`data` 带 `source: { childRunId, brief }`,消息末尾注明"来自子任务「…」"。
  (不能沿用父调用的 callId:客户端对 `call_subagents` 自己的 callId 是静默的。)
- `AgentRunExecutor` 登记这个请求 id → 子 run(`registerEscalation`);答案带着 `requestId` 回来时,
  `resolveInputTarget` 据此落到子 run。子 agent 与父同进程,跨实例只需按父作业路由。
- 并行的子任务可以同时有多条待答;`call_subagents` 结束时释放全部登记。

## 契约

- 终态前 `awaiting_input` 必须先于阻塞流出;作业流按引擎顺序落盘,续传不丢不重。
- 重复提交 → `already_submitted`(400);作业不在跑、租约过期或无人应答 → `not_found`(404)。
- 作业不是本人的,与作业不存在回同一个 404(响应体一致),提交与查询都一样——不泄漏别人的作业是否存在。
- 取消必须真的走取消:客户端放弃表单时发 `action: 'cancel'`,服务端把它当"用户拒绝",
  而不是一份空答案。
- 审批的 grant 只落 `edit-path`(路径键可复用),真相源是 `<workDir>/.langvis/grants.json`,跨 run、跨子 agent 继承。

## 测试

`AskUser` 与授权门:`authorization.provider.test.ts`、`Bash/index.test.ts`。上报路由:`CallSubagents/index.test.ts`、
`agent-run-executor.launch.test.ts`、`job-control.test.ts`、`HumanInputController.test.ts`。
CLI fork:`packages/core-shell/src/langvis/agent-protocol.test.ts`(提交与取消都带 `requestId`)。

时序图见 [sequences/human-input.md](sequences/human-input.md):授权门、提交、作答之后、子 agent 越级上报各一张。
