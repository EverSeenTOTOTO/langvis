# 架构图景

> 写给维护者的一页地图:棋盘长什么样、子允许怎么走、现状哪些子下歪了。
> 规则的同源机器版(依赖断言)见 `dependency-cruiser` 配置;本文是人类版。

## 一、意图分层(棋盘)

```
client (src/client)                ←→ 仅经 src/shared 契约与 server 通信
─────────────────────────────────────────────────────────────
server
  composition root   index.ts / app.module / load-env / tracing / infra.module
      │ 只装配:路由挂载、port↔impl 绑定、进程生命周期。零业务。
      ▼
  interface          controllers / guards / filters / middleware / terminal(WS)
      │ 只做:协议翻译(HTTP/WS→命令查询)、输入校验、鉴权。零业务规则。
      ▼
  application        command/query handlers、application services、hooks/stages
      │ 只做:编排(load aggregate→调方法→persist→publish event)。
      ▼
  domain             聚合(AgentRun 事件溯源)、VO、port 接口、domain errors
      │ 纯逻辑零 IO;不 import 任何上层。
      ▲
  infrastructure     adapters:DB/LLM/workspace/auth/PTY——实现 domain ports,
                     经 DI token 注入,上层只见 port。

shared kernels       src/shared(前后端契约) / src/server/shared(prompt·context
                     框架) / src/server/utils(真·横切工具)
                     被所有层引用,反向依赖业务模块 = 0。
```

业务模块(BC):**agent**(对话无关执行内核)、**conversation**(会话/turn)、user、settings、document、email、file。BC 之间只经 **contracts(事件/命令)/ di-tokens** 两条桥,不许直穿内部。

### 依赖铁律(① 的规则来源)

1. domain 不 import application / infrastructure / interface(含 type)
2. application 只经 port/token 消费 infrastructure,不见具体 adapter 类名
3. interface 同上;控制器不自构 infra 对象
4. shared kernels 不反向 import `modules/*`
5. 跨 BC 只走 contracts/di-tokens
6. 组合根零业务;横切工具放 `server/utils` 而非组合根
7. BC 内部不许出现静态依赖环(动态 import 切 TDZ 不算解环)

## 二、现状体检(2026-10-04 全仓扫描 + 人工核验;同日清理批次 A/B/C 落地)

**体检通过**:domain 零 IO、shared kernel 零反向、client/server 零穿透、组合根零业务、BC 桥真实在用。

**2026-10-04 清理批次已清零**:

- port 纪律统一为一档:Auth(含 handler 透传)/ModelRegistry/Workspace 全部 port+token 化,
  `infra.module` 只导出 token;implementations 层漏网的 3 处 Workspace 直注一并改道
- 全仓唯一 domain→application(react-message)降入 domain;llm.port/types 升 shared kernel
- 横切件归位:trace-context/otel → server/utils;formatTools → agent application;
  error-code → agent domain/errors;llm-text → agent domain/model
- 跨 BC 值依赖与 type-only 内部引用全部经 contracts/di-tokens(AgentPromptPort/
  ToolCatalogPort/configSchema/ConversationConfig/AgentRunRepositoryPort 均由桥导出)
- SSE transport 工厂 token 化;孤儿(9 文件)清除;文档工具持久化下沉 document BC(repo port 扩
  saveDocumentWithChunks/searchChunks,工具不再触碰 manager/SQL)

**agent BC 第四层:implementations/**(工具/skill 实现,41 文件)——可依赖本 BC 的
application/domain 与 shared;application 反向仅经受戒缝:

- `application/service/tool.service.ts` →(动态 import)`implementations/tools/registry`(工具登记)
- `agent.module.ts` TOOL_DEPS(装配)与 `authorization.provider` → AskUser(审批门)

**记录在案的灰区**(接受现状,新增代码不许加重):config-fragment 为双 BC 事实共享模型
(经 contracts 类型桥);`src/shared/entities` 带 TypeORM 装饰器进 client;auth-proxy 经 AUTH_PORT 的 handler 成员直通 better-auth(工具侧持久化已全部下沉
document BC 的 DOCUMENT_REPOSITORY,事务走 TRANSACTION_PORT ambient)。

## 三、处置原则

- 破坏铁律的新代码 → depcruise 红,不许进
- 存量违例 → 按批次清理(见 git log,不一次性大迁移);清不掉的写进灰区
- 每次结构性重构后更新本文
