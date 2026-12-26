# 文档归档与检索 · 知识库改为 markdown 仓库 · 技术方案

> 负责人：EverSeen　更新：2026-12-26
> 需求：[2026-12-26-markdown-repo.spec.md](2026-12-26-markdown-repo.spec.md)（变更）
> 基线：[spec.md](../spec.md) @ 2026-12-20　｜　[tech.md](../tech.md) @ 2026-12-20
> 分层：本文（概览 + 后端）｜[接口契约](2026-12-26-markdown-repo.tech.api.md)｜[前端方案](2026-12-26-markdown-repo.tech.frontend.md)

## 变更概要

**改什么**：知识库的存储从 `documents` + `document_chunks` 两张表（pgvector + HNSW）换成一个 markdown 仓库。新增一个 `document_archive` 工具负责「写文件 + 一次提交」，检索改为 agent 在仓库目录上用既有的 `bash` 工具搜与读；分类从模型提取的标签变成仓库里的文件夹（最多三层），多归属写进 frontmatter 的 `alsoBelongs`；浏览改为把仓库目录静态挂出（`express.static`，不写页面）；向量、分块、元数据提取工具与文档页按 §11 的顺序退场。

**从哪开始**：先看本文 §2 的十条决策——它们把 spec §7 的十个问题逐条定了；§5 场景 A 是实现的主干，照着写代码即可。静态挂载的路径与状态码在 [接口契约](2026-12-26-markdown-repo.tech.api.md)，页面侧只有删除，见 [前端方案](2026-12-26-markdown-repo.tech.frontend.md)。

**现状（指向基线）**：向量与分块的落点见基线 tech.md §3 的代码地图、§4 的两张表、§5 的场景 A/B；邮件归档入口见基线 tech.md §5 场景 C 与 [邮件收件箱](../../email/tech.md)。基线未覆盖、本次要新写的：仓库目录的就绪检查与同步、并发归档的互斥、markdown 文件的命名与 frontmatter 约定、浏览接口。

## 1. 概览

两块新东西替掉三块旧东西。

**新**：`KnowledgeRepo`（仓库目录的就绪检查 / 同步 / 提交，唯一会动 git 的地方）、`DocumentArchiveTool`（agent 的归档工具，取锁 → 校验分类 → 图片落地 → 写文件 → 一次提交）、`BlobStore` + `ImageAssets`（S3 兼容对象存储客户端与图片落地：下载 → WebP → 内容寻址）、`src/server/index.ts` 里一段静态挂载（把仓库目录当文件发出去，浏览器访问 `.md` 渲染成 HTML，`/kb/assets/*` 转发到对象存储，前面加一道登录校验）。检索不新增代码：`bash` 工具在仓库目录上跑 `rg`，技能里钉死命令形状。

**旧**：`DocumentStoreTool` / `ContentChunkTool` / `EmbeddingGenerateTool` / `DocumentMetadataExtractTool` / `DocumentSearchTool`、`document` 限界上下文（控制器 / 服务 / 仓库 / 两张表）、`VectorIndexInitializer` 的 HNSW 补建、前端文档页——按 §11 的顺序退出，不是一次性删。

```mermaid
flowchart LR
    SK[document_archive 技能] --> AT[DocumentArchiveTool]
    AT --> KR[KnowledgeRepo]
    KR --> GR[(知识库仓库<br/>Gitea 私有仓 + 服务器副本)]
    SK --> BASH[bash 工具<br/>rg 在副本上搜]
    BASH --> GR
    EP[邮件页 归档按钮] --> ES[EmailService.archiveToConversation]
    ES --> SK
    WB[浏览器] --> ST[index.ts 静态挂载<br/>/kb/*]
    ST --> GR
```

**不变量**

- **正文以仓库为唯一真相，图片以对象存储为唯一真相**：服务端不保留正文的第二份副本；图片不进 git，链接里的内容哈希把两者对上，同一张图多篇引用只存一份、删文档不用管图片。`documents` 表在 §11 第 4 步之前只是待迁移的存量，不再写入。
- **一次归档 = 一次已推送的提交**：文件写入、同源旧文件删除、目录创建都在同一个 commit 里，推不上去就撤掉它。任何失败结束后，仓库的本地与远端都和归档前一致（工作区复位 + 本地提交回退）。
- **归档串行**：同一时刻只有一个归档持有 `langvis:docarchive` 锁；拿不到锁立即失败，不排队。
- **路径不出仓库**：分类路径与文件名在写之前归一化，任何 `..`、绝对路径、空段都被拒绝；解析后的绝对路径必须落在副本根之下。
- **分类目录最多三层**：超过三段的分类路径直接拒绝，不截断。
- **检索只读**：`bash` 在副本上只做读操作（`rg`、`cat`、`ls`）；副本上的任何改动只经 `DocumentArchiveTool`。
- **frontmatter 字段固定**：写出的字段就是 §4 表里的那几个，不增不减；`gray-matter` 负责序列化，不手拼 YAML。序列化关掉 js-yaml 的折叠（`lineWidth: -1`）：长 URL 否则会被写成 `>-` 块标量，值跑到下一行，技能里的 `rg '^sourceId: …'` 反查就搜不到。

## 2. 决策与取舍

### 决策 1：归档做成专用工具，检索留在 bash

- **结论**：新增 `DocumentArchiveTool`；检索不新增工具，技能里给出 `rg` 的命令形状。
- **备选**：两个都做成工具；两个都用 bash + 技能约定。
- **为什么选它**：归档侧有五条必须每次成立的约定（frontmatter 字段、命名、同源覆盖、原子提交、分类校验）和一条并发约束，交给模型每次拼 shell 命令必然漂移，且写-删-提交-推送要五次调用；检索侧只有「跟随软链、去重」两个坑——而软链方案已经取消，剩下的只是 `rg` 的一次调用，做成工具反而拿掉了模型换词重搜的灵活性。
- **何时重新考虑**：检索出现固定的多步套路（例如总要先按 frontmatter 过滤再搜正文），或 `rg` 在副本上的耗时而变得不可接受。

### 决策 2：仓库目录必须事先就绪，服务端不克隆、不兜底

- **结论**：`LANGVIS_DOCUMENT_REPO_DIR`（缺省 `<cwd>/../langvis-knowledge`，即服务器上的 `~/repos/langvis-knowledge`）与 `LANGVIS_DOCUMENT_REPO_BRANCH`（缺省 `main`）。**没有克隆地址这个变量**：仓库由运维在服务器上克隆一次（与 langvis、langvis-cli 同一套部署纪律），服务端只做就绪检查——目录存在、有 `.git`、有远端 `origin`、当前分支正确。任一条不满足即 `repo_unavailable`，归档失败。**设计前提是仓库侧正常**：这些检查只为 fail fast，不为异常仓库设计恢复路径——任何异常都意味着归档做不了，修好再归档。
- **备选**：服务端首次归档时自动克隆（要处理克隆地址、凭据、半克隆状态）；把地址写进系统设置；放数据库里按用户配置。
- **为什么选它**：自动克隆把「部署期的事」搬到了运行期——克隆失败、凭据缺失、克隆到一半都会变成运行时故障，而且掩盖了配置错误。仓库目录与 langvis、langvis-cli 并列，克隆一次就绪，之后服务端对它只读写着走，出问题一眼能看出来是部署没做完。
- **何时重新考虑**：出现第二个知识库（多仓），或需要按用户切仓。

### 决策 3：一次归档全有或全无——本地与远端要么都落地，要么都不变

- **结论**：归档流程是「取锁 → 就绪检查 → 工作区必须干净 → `git pull --rebase` → 写 → `commit` → `push` → 放锁」。`pull` 失败（网络、认证、冲突）、`push` 失败，一律**归档失败**：`pull --rebase` 冲突时 `git rebase --abort` 复位，`push` 失败时 `git reset --hard <归档前的 HEAD>` 撤掉本地提交。任何失败结束后，仓库本地与远端都和归档前一模一样。
- **备选**：网络故障先本地提交、下次补推（会有「本地积压未推送」这个中间状态）；失败时排队重试。
- **为什么选它**：spec §5 要求「仓库不可达时归档明确失败，不降级为先存本地稍后补」。「已本地提交、未推送」是一个除了服务器没人看得见的中间状态——浏览页看得到、Gitea 上看不到，出问题时先得分辨它属于哪一边。归档失败就重来一次（重抓一次网页的成本），换掉一整类状态与它的排查成本。
- **何时重新考虑**：归档单价高到不能重来（例如每次都要跑一个昂贵的抓取），那时再考虑保留本地提交。

### 决策 4：Redis 锁串行化归档，拿不到就拒绝

- **结论**：`SET langvis:docarchive <token> NX PX 600000`；拿不到锁立即抛错（不等待、不排队）；释放用「比对 token 再 DEL」的 Lua 脚本；TTL 只为防持有者崩溃后锁永不释放（10 分钟，覆盖最慢的一次归档）。
- **备选**：Postgres advisory lock（会话级，项目里已有先例）；文件锁；排队等待。
- **为什么选它**：归档互斥的临界区是 git 操作，不跨数据库事务，advisory lock 的「随事务释放」在这里没有意义；文件锁在多实例部署下失效（副本只在主实例上）；排队会让 agent 的工具调用悬住——直接失败让模型看到「有人在归档」比静默等待诚实。
- **何时重新考虑**：多实例部署且副本不在共享盘上（那时要重新决定副本归属，不是换锁）。

### 决策 5：文件名取标题，同源覆盖靠 frontmatter 反查

- **结论**：文件名 = 标题归一化（去标点、空白折叠、限 80 字符、保留中文）；写之前遍历仓库里的 `.md`（只读每个文件开头 4 KB 解析 frontmatter）查 `sourceId` 相同的文件——命中则删掉旧文件（同一次提交），标题变了就等于重命名。
- **备选**：文件名直接用来源标识（URL 哈希 / 邮件 id）——天然唯一，但人不可读；维护一份 `sourceId → 路径` 的索引文件。
- **为什么选它**：仓库是给人翻的，文件名必须是标题；同源覆盖是 spec 的硬规则（§4.3「同一来源再次归档覆盖同一个文件」），用反查满足它。反查自己遍历而不是起 `rg`：写路径不多一个外部依赖，上千个文件只读开头也在百毫秒级。
- **何时重新考虑**：仓库大到遍历反查明显变慢（那时建索引，而不是改文件名）。

### 决策 6：git 操作直接起子进程，不引第三方库

- **结论**：`execFile('git', […], { cwd: 副本根 })`，参数数组传递（不经 shell），超时 30 秒；`GIT_TERMINAL_PROMPT=0` 禁交互。
- **备选**：`simple-git`；`isomorphic-git`（纯 JS，无需系统 git）。
- **为什么选它**：需要的 git 命令只有六条（clone / status / pull --rebase / add / commit / push / rebase --abort），子进程零依赖、行为与命令行一致、排障时用户可以照着敲一遍；`isomorphic-git` 要自己处理凭据与 ssh，反而更重。
- **何时重新考虑**：需要在无系统 git 的运行时里跑（容器精简到没有 git）。

### 决策 7：归档的确认由审批门承担，技能里不再单独问一次

- **结论**：`DocumentArchiveTool` 走 `ensureApproved(ctx, 'edit-path', <仓库相对路径>, …)`，审批提示里带标题、分类路径、是否新建分类；技能里的网页归档**不再**单独 `ask_user`「归档此网页？」。邮件归档的「存全文 / 提取链接 / 取消」三选一保留（那是选择，不是确认）。
- **备选**：技能里 `ask_user` 确认 + 工具再过一次审批（默认档位下用户被问两次）；工具不走审批门（绕过授权纪律）。
- **为什么选它**：审批提示本来就带路径与内容预览，信息量比一句「确认归档？」大；两次确认是纯粹的噪音。不走审批门则破坏「写操作必过门」的纪律，且默认档位下用户会失去对归档的否决机会。
- **何时重新考虑**：审批档位语义变化（例如新增「归档免问」档），或 spec 要求确认必须发生在工具调用之前。

### 决策 8：技能保留并重写，工具描述只讲调用契约

- **结论**：`document_archive/skill.md` 保留，重写为三段——资料从哪来（网页抓取、邮件清洗后的正文）、归档的东西以后怎么被找回（`rg` 搜正文与 frontmatter）、分类复用与「新建要说明理由」的判断依据。归档前用 `bash` 的 `ls` 看副本根的分类树（技能里给出路径与命令）；工具校验失败时在错误信息里回带完整分类树。工具自身的 `description` 只写调用契约，不承担背景。
- **备选**：不要技能，全靠工具描述自解释；技能只列步骤（现状）。
- **为什么选它**：「这封该不该存、放哪个分类」是判断，判断要有背景——工具描述是给模型看的调用说明，塞进背景会让每次工具列表都变长；而只列步骤的技能正是这次要改掉的东西（模型不知道自己在给谁建库）。分类树用 `ls` 而不是专门工具，因为它只是一次只读命令，且失败时工具会兜底回带全树。
- **何时重新考虑**：技能正文长到明显挤占上下文（那时把背景拆成按需加载的资料），或分类树大到 `ls` 输出不可读（那时给树做压缩或分层展开）。

### 决策 9：浏览用静态挂载，不写页面也不渲染 markdown

- **结论**：`app.use('/kb', 登录校验, .md 渲染, 资产转发, 目录列表, express.static(仓库目录, { index: false, extensions: ['md'], dotfiles: 'ignore' }))`。目录列表是一段约 40 行的中间件（只生成标题与条目链接）；浏览器（`Accept` 带 `text/html`）访问 `.md` 用 `marked` 渲染成 HTML——重新考虑条件已触发：图片本地化后不渲染就看不见；命令行工具拿到的是 markdown 原文。不写前端代码、不引新依赖（`marked` 本就是依赖）。
- **登录校验不能省**：仓库里是邮件这类私内容，而 `express.static` 本身不认 cookie——`index.ts` 里已经因为同样的理由不把 `upload/` 静态直出（文件区一律走带登录态的接口）。校验是一段中间件：读会话 cookie → 复用既有的会话校验 → 不通过即 401，通过才交给 `serve-index` 与 `express.static`。
- **备选**：`serve-index`（现成的目录列表中间件——为一个列表页引一个依赖不值，且 lockfile 上还压着别的改动）；一个 React 页面 + 两个 JSON 接口（目录树、文件内容）；在服务端用 `marked` 把 `.md` 渲染成 HTML；不做登录校验、靠 nginx 再挡一层（等于两套登录）。
- **为什么选它**：浏览的目的只是「翻目录、点开能读」，静态挂载一行就够；专门的页面要写组件、store、接口、加载态与错误态，维护成本与它提供的信息量不成比例。markdown 渲染同理——原始文本已经能读，`marked` 虽是现成依赖，但多一层渲染就多一类「渲染结果与原文不一致」的问题。
- **何时重新考虑**：原始 markdown 的阅读体验被明确嫌弃（那时加一段 `marked` 中间件，约 15 行，不需要前端代码）；或需要在网页上做删除（那时才考虑页面）。

### 决策 10：图片进对象存储，内容寻址，WebP 由 ffmpeg 压

- **结论**：网页归档时正文里的图片下载落地：`ffmpeg` 子进程转 WebP（q=80；svg/gif 原样，转不了或转完不更小保留原字节），按 `sha1(字节)` 前 12 位命名存进 S3 兼容对象存储（`assets/<sha12>.<ext>`），正文链接改成 `/kb/assets/<sha12>.<ext>`，浏览时由 `/kb` 挂载从对象存储取。客户端用 `aws4fetch`（只做 sigv4 签名，请求自己发）。单张 5 MB、单篇合计 20 MB 上限；单张失败保留远端链接，不算归档失败。邮件不下载图片。
- **备选**：图片进 git 仓库（几百 MB 二进制进历史收不回来，克隆/拉取/备份全变重）；git LFS（每个克隆端要装 git-lfs、Gitea 要开 LFS）；不压缩原图存 OSS（截图 1–5 MB，云主机出口带宽吃紧）；`sharp` 做 Node 原生压缩（多一个 ~30 MB 的原生依赖；服务器已有 ffmpeg 就不必）；对象存储走 HTTP API 而非 S3（多一种协议要维护）。
- **为什么选它**：OSS 已经在跑（`~/oss` 的 RustFS 容器），以后 `upload/` 也要迁过去，图片先走这条路零新增基础设施；内容寻址让链接自带身份，换域名不漂、去重免费；ffmpeg 服务器和本机都有，起子进程不引依赖。回填实锤：150 篇里 408 处远端图片引用，只有 26 张还活着（97 个 404、26 个 403——GitHub 下线的 camo 代理），其余源站早已删图，所以单张失败必须容忍。
- **何时重新考虑**：对象存储要换协议（那时只换 `BlobStoreService`）；图片多到 OSS 成本可见（那时才考虑压缩率或分级存储）。

> spec §4.1 已按本决策回写：确认落在工具的审批门上，档位为 default 时弹出，`auto` / `yolo` 按档位放行。

## 3. 代码地图

| 位置                                                                                              | 职责                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/infrastructure/knowledge-repo/knowledge-repo.service.ts`（新建）                      | 唯一会动 git 的地方：`assertReady()`（目录 / 仓库 / 远端 / 分支）、`assertClean()`、`pull()`、`commit()`、`push()`、`restore(head)`（失败复位：工作区 + 本地提交）；每条命令 `execFile` 起 git，带超时与 `GIT_TERMINAL_PROMPT=0`  |
| `src/server/infrastructure/knowledge-repo/knowledge-repo.port.ts`（新建）                         | `KNOWLEDGE_REPO_PORT` + 接口 + `KnowledgeRepoError`（失败类别）；工具层只能碰 `*.port.ts`（`.dependency-cruiser` 的 `app-via-port` 强制），所以错误类也住这里                                                                     |
| `src/server/infrastructure/knowledge-repo/archive-lock.ts`（新建）                                | Redis 锁：`acquire()` / `release(token)`；`SET NX PX` + 比对 token 的 Lua 释放。只被 `KnowledgeRepoService` 注入，工具经端口的 `acquireLock` / `releaseLock` 用它                                                                 |
| `src/server/modules/agent/implementations/tools/DocumentArchive/`（新建）                         | `index.ts`（工具实现）、`config.ts`（入参/出参 schema 与描述）、`markdown.ts`（路径归一化、文件名派生、frontmatter 序列化——工具侧的纯函数）；`ToolIds.DOCUMENT_ARCHIVE`、`group: 'documents'`、`kind: 'write'`                    |
| `src/server/infrastructure/knowledge-base/knowledge-base.mount.ts`（新建）                        | `/kb` 挂载四段：登录校验 → `.md` 浏览器渲染（`marked`，按 `Accept` 头判定）→ `/kb/assets/*` 转发对象存储 → 目录列表（约 40 行）→ `express.static`；另有目录缺失时只回 503 的占位挂载                                              |
| `src/server/infrastructure/blob-store/blob-store.{port,service}.ts`（新建）                       | `BLOB_PORT`：`put` / `get`，aws4fetch 签名，路径风格，启动时 `ensureBucket` 幂等；以后 `upload/` 迁移复用                                                                                                                         |
| `src/server/infrastructure/blob-store/image-assets.{port,service}.ts`、`image-convert.ts`（新建） | `IMAGE_ASSETS_PORT.storeImage(url)`：下载（可走代理，5 MB 上限）→ `toWebp`（ffmpeg 子进程，stdin/stdout 不落盘）→ 内容哈希 → `blob.put`；任何失败返回 null                                                                        |
| `src/server/utils/fetch-with-proxy.ts`（新建，WebFetch 改用）                                     | 带浏览器 UA 与可选代理的 fetch；走代理时用 undici 自己的 fetch（项目 undici 8 ≠ Node 内置 6，外来 ProxyAgent 会报 `invalid onRequestStart method`），并排掉 zstd（Node 22.14 没有 `createZstdDecompress`，undici 8 遇到会崩进程） |
| `…/tools/DocumentArchive/images.ts`（新建）                                                       | 纯函数：抽 markdown 图片引用、改链接、`localizeImages`（并发 4、单篇字节上限、失败记账）                                                                                                                                          |
| `src/server/index.ts`（改）                                                                       | `mountStatic` 之后、`nestApp.init()` 之前挂 `/kb`（要抢在 SSR catch-all 前）；鉴权端口延迟到首个请求再取                                                                                                                          |
| `src/server/modules/agent/implementations/skills/document_archive/skill.md`（重写）               | 技能正文：资料来源与归档来龙去脉、分类复用规则、`rg` 命令形状、多链接并发；删掉向量与元数据提取相关段落                                                                                                                           |
| `src/server/utils/htmlToMarkdown.ts`（既有）                                                      | 邮件正文（清洗后的 HTML）转 markdown；网页侧由 `WebFetch` 直接产出 markdown，不经此函数                                                                                                                                           |
| `src/server/infrastructure/redis/redis.port.ts`（既有）                                           | `RedisPort.command`——锁用它，`SET` / `EVAL` 都是非阻塞命令                                                                                                                                                                        |
| `src/server/modules/agent/infrastructure/authorization.provider.ts`（既有）                       | 归档的审批门：`ensureApproved('edit-path', …)`；`auto` 档位文件读写直放，`default` 弹 AskUser                                                                                                                                     |
| `src/server/modules/email/application/service/email.service.ts`（既有）                           | `archiveToConversation`：不变，仍是邮件页的归档入口                                                                                                                                                                               |
| `src/shared/constants/index.ts`（改）                                                             | 新增 `DOCUMENT_ARCHIVE`；§11 第 4 步删 `DOCUMENT_STORE` / `DOCUMENT_SEARCH` / `DOCUMENT_METADATA_EXTRACT` / `CONTENT_CHUNK` / `EMBEDDING_GENERATE`                                                                                |
| `src/shared/constants/tool-presets.ts`（改）                                                      | `documents` 分组的成员随上条变化；`document_archive` 进 `documents` 组                                                                                                                                                            |
| `src/server/infrastructure/infra.module.ts`（改）                                                 | 注册 `KnowledgeRepoService`（提供 `KNOWLEDGE_REPO_PORT`）与 `ArchiveLock`                                                                                                                                                         |
| `.env.example`（改）                                                                              | 三个 `LANGVIS_DOCUMENT_REPO_*` 变量的样例与注释                                                                                                                                                                                   |

**约定**：`KnowledgeRepo` 只被 `DocumentArchiveTool` 与 `KnowledgeBaseService` 消费，且后者只读；工具间复用走 `ToolService.resolve(ToolIds.X)`；时间戳在应用层 `new Date()`（`archivedAt`）。

## 4. 数据模型

**知识库里的一个文件**

```markdown
---
title: React 19 的 useOptimistic 怎么用
sourceType: web
sourceId: https://example.com/react-19-useoptimistic
sourceUrl: https://example.com/react-19-useoptimistic
originalTime: 2026-11-02T08:00:00.000Z
archivedAt: 2026-12-26T03:12:44.910Z
alsoBelongs:
  - 技术/前端
---

<原文正文，markdown>
```

| 字段           | 类型                       | 必填 | 说明                                                          |
| -------------- | -------------------------- | ---- | ------------------------------------------------------------- |
| `title`        | string                     | 是   | 标题；文件名由它派生                                          |
| `sourceType`   | `web` \| `email` \| `text` | 是   | 来源类型；浏览页按它显示标签                                  |
| `sourceId`     | string                     | 是   | 来源标识：网页用规范化 URL，邮件用邮件 id。**同源覆盖的判据** |
| `sourceUrl`    | string                     | 否   | 原始链接（`sourceType=web` 时等于 `sourceId`；邮件可空）      |
| `originalTime` | string（ISO 8601）         | 否   | 内容的原始时间：网页的发布时间、邮件的发送时间                |
| `archivedAt`   | string（ISO 8601）         | 是   | 归档时刻，应用层生成                                          |
| `sender`       | string                     | 否   | 邮件发件人                                                    |
| `attachments`  | string[]                   | 否   | 邮件附件文件名（只记名字，不存内容）                          |
| `alsoBelongs`  | string[]                   | 否   | 除所在分类外的其他归属，每项是一条分类路径                    |

**路径**

```text
<分类 1>/<分类 2>/<分类 3>/<标题>.md      # 分类最多三层，可只有一层
```

- 分类路径段：中文/字母/数字/空格，空格在目录名里保留；不允许 `.`、`..`、斜杠、控制字符。
- 文件名：标题归一化后 ≤ 80 字符；同一分类内重名时追加 `-<sourceId 的 sha1 前 6 位>`。

**仓库目录（服务器上的工作副本，由运维克隆，不入库）**

| 项       | 值                                                                                            |
| -------- | --------------------------------------------------------------------------------------------- |
| 路径     | `LANGVIS_DOCUMENT_REPO_DIR`，缺省 `<cwd>/../langvis-knowledge`                                |
| 分支     | `LANGVIS_DOCUMENT_REPO_BRANCH`，缺省 `main`                                                   |
| 就绪条件 | 目录存在、是 git 仓库、有远端 `origin`、当前分支与配置一致；任一条不满足即 `repo_unavailable` |
| 凭据     | 服务器上的部署钥匙（与拉 langvis 同一把），克隆时用 ssh 形式的地址                            |
| 工作区   | 归档前必须干净；有未提交改动时中止并报错                                                      |
| 体积     | 只放纯文本，不引入大文件存储（spec §2 的不做项）；上千封在几十 MB 量级                        |

**图片对象（对象存储）**

| 项       | 值                                                                                                                                   |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 桶       | `LANGVIS_OSS_BUCKET`（缺省 `langvis-knowledge`），服务启动时幂等建                                                                   |
| 键       | `assets/<sha1(落地字节) 前 12>.<ext>`——同一张图多篇引用只存一份                                                                      |
| 站内路径 | `/kb/assets/<sha12>.<ext>`，markdown 正文里写这个；浏览时由挂载转发到对象存储（长缓存，内容寻址）                                    |
| 格式     | WebP（ffmpeg q=80）；svg/gif/转不了的保留原格式                                                                                      |
| 配置     | `LANGVIS_OSS_ENDPOINT` / `_REGION` / `_BUCKET` / `_ACCESS_KEY` / `_SECRET_KEY`；服务器 `127.0.0.1:9000`，本地经隧道 `localhost:9000` |
| 不配     | 归档照常，图片保留远端链接（工具输出里 `images.failed` 列出）                                                                        |

**Redis 锁**

| 键                   | 值         | TTL       | 说明                                   |
| -------------------- | ---------- | --------- | -------------------------------------- |
| `langvis:docarchive` | 随机 token | 600 000ms | 同一时刻只有一个持有者；释放比对 token |

## 5. 核心流程

### 场景 A：归档（网页 / 邮件正文 / 单个链接）

工具入参里 `content` 与 `rawFile` 二选一；`rawFile` 是被系统落盘的原文文件名（见基线 tech.md §5 场景 A 的落盘约定），工具自己读，不把全文读回上下文。

```mermaid
sequenceDiagram
    autonumber
    participant M as 模型
    participant T as DocumentArchiveTool
    participant L as ArchiveLock
    participant R as KnowledgeRepo
    participant G as git 子进程
    participant I as ImageAssetsService
    participant G2 as OSS + ffmpeg
    participant A as AuthorizationProvider

    M->>T: document_archive(title, rawFile, category, …)
    T->>A: ensureApproved('edit-path', 分类/文件.md)
    A-->>T: 放行（或 AskUser 后放行）
    T->>L: acquire()
    alt 已被占用
        L-->>T: 拒绝
        T-->>M: 错误：另一归档进行中
    end
    T->>R: assertReady()
    R->>G: rev-parse --abbrev-ref HEAD（+ 远端检查）
    G-->>R: 目录缺失 / 非仓库 / 分支不符 → 抛错，归档失败
    T->>R: assertClean()
    R->>G: status --porcelain
    G-->>R: 非空 → 抛错，中止并提示用户
    T->>R: pull()
    R->>G: pull --rebase
    G-->>R: 失败或冲突 → rebase --abort，抛错交回用户
    opt sourceType = web
        T->>I: storeImage(url) ×N（并发 4）
        I->>G2: 下载 → ffmpeg → put
        G2-->>I: /kb/assets/<sha12>.webp 或 null
        I-->>T: 改链接后的正文 + 失败清单
    end
    rect rgba(128, 128, 128, 0.15)
        T->>R: 反查 sourceId → 旧文件
        T->>R: 写文件（含 frontmatter）+ 删旧文件
        T->>R: commit()
        R->>G: add -A && commit
        G-->>R: COMMIT
    end
    T->>R: push()
    R->>G: push
    G-->>R: 失败 → restore(归档前 HEAD)，抛错
    T->>L: release(token)
    T-->>M: { path, commit, categoryTree, images }
```

**要点**

- 反查与写入在同一临界区内：锁覆盖「反查 → 写 → 提交 → 推送」全程，避免两个归档同时反查同一来源而写出两份。
- `category` 指向不存在的目录时，`newCategoryReason` 为空即报错，错误信息里带完整分类树，让模型重新选。
- 提交信息固定三行：`archive(web): <标题>`、空行、`source: <sourceId>`——便于在仓库历史里按来源找。
- 失败的两种复位：提交前失败 → `git checkout -- .` + `git clean -fd <本次路径>`；提交后（推送）失败 → `git reset --hard <归档前 HEAD>`。两种都不留痕迹。
- 图片在取锁之后、写文件之前落地，**不在复位范围内**：对象是内容寻址的，归档失败留下的图无害（下一篇引用同一张图直接命中），所以不做对象存储的回滚。
- 图片失败不是归档失败：`images.failed` 列出 URL，正文保留远端链接，报告里转告用户。
- 远端地址不配置：日志与错误信息里需要时用 `git remote get-url origin` 现查。

### 场景 B：检索

不新增代码。技能里给出的命令形状：

```bash
rg -n --glob '*.md' '<关键词>' "$LANGVIS_DOCUMENT_REPO_DIR"                 # 全库搜正文
rg -l --glob '*.md' '^sourceId: .*<id>' "$LANGVIS_DOCUMENT_REPO_DIR"        # 按来源反查
find "$LANGVIS_DOCUMENT_REPO_DIR" -maxdepth 3 -type d -not -path '*/.git*'  # 看分类树（归档前选分类用）
ls "$LANGVIS_DOCUMENT_REPO_DIR/技术/前端"                                   # 列某分类下的文件
```

**要点**

- 仓库目录由 `KnowledgeRepoService` 在构造时写回 `LANGVIS_DOCUMENT_REPO_DIR`（未配置即缺省值），bash 继承 `process.env`，技能里直接用这个变量——模型不需要知道路径。
- 换词重搜的上限（spec §4.4 的三次）由技能约束，不由代码强制——检索没有副作用，模型多搜一次的代价只是时间。
- `bash` 工具在副本上只做读操作；写操作即使模型 attempted，也会因为分类路径校验与锁而不经过 `KnowledgeRepo` 的路径——**但 bash 的写不在归档纪律内**，见 §12 R3。

## 6. 异步与定时任务

本次不新增定时任务。仓库的同步只发生在归档流程内（决策 3）；浏览读的是工作副本的当前状态，不做后台拉取。

归档失败即复位，不存在「本地已提交、远端没有」的中间状态，因此没有补推任务（见 §12 R4 的另一件事：浏览可能短暂落后于远端）。

## 7. 非功能性设计

- **原子性**：写入与删除在同一次 `git commit`；提交前任何一步失败都 `git checkout -- .` 与 `git clean -fd <本次路径>`，工作区回到归档前；推送失败则 `git reset --hard <归档前 HEAD>` 撤掉本地提交。本地与远端始终一致。
- **并发**：Redis 锁串行化（决策 4）；`pull --rebase` 保证本地提交始终在远端之上，推送是 fast-forward。
- **超时**：单条 git 命令 30 秒；整个归档受工具调用的 abort signal 约束；锁 TTL 10 分钟兜底（持有者崩溃后自动释放）。
- **失败分类**（工具错误信息里区分，模型据此决定重试还是报告用户）：
  | 类别 | 触发 | 模型该做什么 |
  | --- | --- | --- |
  | `repo_unavailable` | 目录缺失、没有 `.git`、没有远端 `origin`、分支不符 | 报告用户：仓库侧没准备好（见 §10），不重试 |
  | `repo_unreachable` | `pull` 或 `push` 失败（网络、认证） | 报告用户检查网络与凭据，不重试；仓库已复位 |
  | `repo_dirty` | 工作区有未提交改动 | 报告用户处理，不重试 |
  | `rebase_conflict` | `pull --rebase` 冲突（已 `rebase --abort`） | 报告用户解决冲突，不重试 |
  | `archive_busy` | 拿不到锁 | 稍后重试一次，仍失败则报告 |
  | `invalid_category` | 路径非法、超过三层、目录不存在且无理由 | 按错误里的分类树重选，重试 |
  | `no_content` | `content` 与 `rawFile` 都空 | 不重试，报告内容缺失 |

  图片下载 / 转换 / 存储失败**不在此表**：它不是归档失败，只在输出 `images.failed` 里记账。

## 8. 可观测性与运维

- 归档是一次工具调用，`run_tool_calls` 自动记到它的成败与耗时（既有写侧，无需新增）——spec §5 的可观测要求由此满足。
- `KnowledgeRepo` 每条 git 命令打一条 debug 日志（命令、耗时、退出码）；失败打 warn 并带 stderr 尾部 500 字符。
- 对象存储：服务器 `~/oss/docker-compose.yml` 起的 RustFS 容器（`127.0.0.1:9000`，数据 `~/oss/data`，凭据 `~/oss/.env` 600）；本地经 ssh 隧道 `LocalForward 9000` 访问同一个实例。MinIO 2025 年起不再发行社区镜像（quay 404、`dl.min.io` 410），所以是 RustFS。
- 图片落地失败先看三样：`LANGVIS_OSS_*` 配没配、`which ffmpeg`、工具输出里的 `images.failed`（404/403 多为源站已删图——GitHub 2025 下线了 `camo.githubusercontent.com`，周刊里的图大量死链）。
- 运维：仓库侧默认是正常的。目录缺失、没有 `.git`、分支不对都算部署没做完——错误信息里带 `LANGVIS_DOCUMENT_REPO_DIR` 与 `git remote get-url origin` 的结果，照着修即可；服务端不提供恢复路径。
- 浏览接口的 404 与 403 计入既有请求日志，不单独打点。

## 9. 测试范围

| 规则 / 场景                                                                                                      | 测试                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 路径归一化：`..`、空段、超三层、非法字符、控制字符被拒；前导斜杠视为从根起算                                     | `tests/server/modules/agent/implementations/tools/markdown.test.ts`                                    |
| 文件名派生：标点去除、长度截断、同分类重名加稳定后缀                                                             | 同上                                                                                                   |
| frontmatter 序列化：字段齐全、空值不写、数组字段                                                                 | 同上                                                                                                   |
| 同源覆盖：反查命中 → 旧文件删除 + 新文件写入在同一次提交                                                         | `tests/server/modules/agent/implementations/tools/document-archive.test.ts`                            |
| 工具流程：锁序、rawFile 自读、no_content 不占锁、invalid_category 带树、推送失败复位、repo_dirty、archive_busy   | 同上（仓库 / 锁 / 审批都是假实现，只断言调用序与失败类别）                                             |
| 锁：拿不到立即失败；释放比对 token；TTL                                                                          | `tests/server/infrastructure/knowledge-repo/archive-lock.test.ts`                                      |
| git 真实行为：目录缺失 / 缺 .git / 分支不符、工作区脏、pull 快进、rebase 冲突复位、restore、同源反查、分类树三层 | `tests/server/infrastructure/knowledge-repo/knowledge-repo.service.test.ts`（临时目录 + 裸远端真实跑） |
| 静态挂载：未登录 401、会话无效 401、目录列表、`.md` 的 content-type、省略扩展名、`.git` 与越界 404、目录缺失 503 | `tests/server/infrastructure/knowledge-base/knowledge-base.mount.test.ts`                              |
| 技能：不再引用被删工具；`rg` 命令形状与副本根注入                                                                | 技能快照测试（既有机制）                                                                               |
| 图片：抽引用/改链接（只碰 http(s) markdown 图片）、单张失败记账、整篇字节上限、并发上限                          | `tests/server/modules/agent/implementations/tools/images.test.ts`                                      |
| 网页归档下载图片改链接 / 邮件不下载                                                                              | `document-archive.test.ts`                                                                             |
| WebP：png→webp 更小、svg/gif 原样、ffmpeg 转不了保留原字节                                                       | `tests/server/infrastructure/blob-store/image-convert.test.ts`（无 ffmpeg 则跳过）                     |
| 图片落地：内容寻址同图同键、404/超 5 MB/网络错误返回 null、真图以 webp 入库                                      | `image-assets.service.test.ts`                                                                         |
| S3 客户端：ensureBucket 幂等、put/get 往返、不存在为 null                                                        | `blob-store.service.test.ts`（对着真实对象存储跑，未配置则整组跳过）                                   |
| `/kb`：浏览器渲染 `.md`（frontmatter 成表、图片成 img、返回上级链接编码）、`/kb/assets/*` 200/404/401            | `knowledge-base.mount.test.ts`                                                                         |

**不测**：`rg` 本身的行为（外部工具）；git 的内部行为（外部工具，测试里用真实 git 但只断言我们的调用序列与结果状态）；模型是否遵守分类复用规则（提示词约束，靠 §12 R1 的观测手段而非测试）。

## 10. 上线准备

| 事项                                                                                     | 负责人   | 完成标志                                                     |
| ---------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------ |
| 在 TSS 的 Gitea 上建私有仓 `langvis-knowledge`，默认分支 `main`                          | EverSeen | 仓库存在、可见性为私有                                       |
| 服务器上的部署钥匙对该仓有写权限                                                         | EverSeen | 在服务器上 `git push` 一次成功                               |
| 在服务器上把仓库克隆到 `~/repos/langvis-knowledge`（ssh 地址，与 langvis 同一把钥匙）    | EverSeen | 目录存在、`git remote get-url origin` 指向 Gitea             |
| 服务器 `.env` 视需要加 `LANGVIS_DOCUMENT_REPO_DIR`（用缺省则不加）                       | EverSeen | 重启后 `assertReady()` 通过                                  |
| 仓库目录可写、磁盘余量足够（预留 1 GB）                                                  | EverSeen | `df -h` 确认                                                 |
| `rg` 在服务器上可用（bash 工具的检索依赖它）                                             | EverSeen | `which rg` 有输出                                            |
| 存量文档的迁移脚本跑完并人工抽查 5 篇                                                    | EverSeen | 抽查的 5 篇正文与 frontmatter 正确                           |
| 服务器对象存储可用：`~/oss` 的 RustFS 容器在跑，桶 `langvis-knowledge` 建好              | EverSeen | 已完成（2026-12-26，RustFS 经镜像源拉取，`127.0.0.1:9000`）  |
| 服务器 `.env` 与本地 `.env.development` 配 `LANGVIS_OSS_*`；本地隧道 `LocalForward 9000` | EverSeen | 已完成（凭据在服务器 `~/oss/.env`，`make tunnel` 已带 9000） |
| 服务器有 ffmpeg（含 libwebp）                                                            | EverSeen | 已完成（`/bin/ffmpeg` 6.1.1，用户安装）                      |

## 11. 迁移、灰度与回滚

**顺序**（每步可独立上线、可观测）

1. **新增，不动旧的**：`KnowledgeRepo` + `DocumentArchiveTool` + 技能重写 + `/kb` 静态挂载。旧工具、旧表、旧页面全部还在。完成标志：一次网页归档在仓库里产出文件并推送成功，`/kb` 下能看到它。
2. **切入口**：技能的归档管线指向新工具；`tool-presets` 的 `documents` 组换成 `document_archive`（旧工具仍在代码里，但不再进任何预设）。完成标志：新归档 100% 落在仓库，`documents` 表无新增行。
3. **迁存量**：`scripts/migrate-documents.ts`——用 `sql.mjs --json` 把 `documents` 表导成 json，脚本按 §4 的格式写进仓库，一次提交。分类按旧枚举映射到中文目录（`tech_blog`→`技术/博客`、`other`→`其他`……），`archivedAt` 保留旧库的入库时间；邮件正文（旧库存的是清洗后的 HTML）经 `htmlToMarkdown` 转换，**按 `sourceType` 判断而不按内容探测**——网页正文有 85/151 篇内嵌 HTML 片段，整篇过 turndown 会把 markdown 语法当文本毁掉；旧库同一 URL 存了两条的（标题一原文一中文）合并为一个文件。完成标志：仓库文件数 = 表里的唯一来源数（152 行 → 150 个），抽查通过。
4. **删旧**：`documents` / `document_chunks` 两张表与 HNSW 索引、`document` 限界上下文、五个旧工具、`VectorIndexInitializer` 的补建钩子、前端文档页与 store、`/api/documents` 三个接口。删表走迁移 `1788134400016-DropDocumentTables`（`migrationsRun: true`，部署即生效；`down` 只重建空表结构，正文不会跟着回来）。`LlmProvider.embed()` 与 `ModelType` 的 `embedding` 保留——那是通用的模型能力，不属于文档系统。完成标志：迁移已跑、`make lint` 与 `make test` 绿。

3.5 **图片回填**（可与第 4 步并行）：`scripts/backfill-images.ts` 扫仓库里 `sourceType=web` 的文件，把还活着的远端图片落地、改链接、一次提交；死链保留原链接并列出。`--dry-run` 只统计。完成标志：跑完一次、抽查 3 篇在 `/kb` 里能看到图。

**灰度**：第 1–2 步之间可以无限期停留——新旧并存，检索仍可同时用两套（技能里说明何时用哪个）。第 4 步不可逆（删表），必须等第 3 步的人工抽查通过。

**回滚**：第 1–3 步任何时候回滚 = 把 `tool-presets` 与技能改回旧工具，`documents` 表仍在；第 4 步之后回滚 = 从版本历史恢复旧代码 + 用仓库里的 markdown 重新灌库（原文完整保留在仓库里，正是为此）。

## 12. 风险与待确认

- **R1 分类漂移不可测**：「优先复用分类」只写在技能里，模型仍可能新建近义目录。缓解：新建分类必须填 `newCategoryReason`，报告里可见；定期人工看目录树（spec §8 的待确认项）。
- **R2 网络或凭据长期异常时归档全盘失败**：没有本地兜底，仓库不可达就是归档不可用。缓解：这是有意的——失败信息里带 `git remote get-url origin` 的地址与失败类别，用户一眼知道该修哪一层。
- **R3 bash 绕过归档纪律**：模型理论上可以用 `bash` 直接改副本（`>` 重定向写文件），不走工具、不取锁、不提交。缓解：副本不在会话工作目录下，`bash` 的写操作需要越出 workDir 的授权（默认档位会弹审批）；技能里明写「副本只读，写入只经归档工具」。
- **R4 工作副本落后于远端**：`pull` 只在归档时发生，用户在 Gitea 网页上删了文件而服务器长期不归档时，浏览页仍显示旧状态。缓解：接受（下次归档即同步）；浏览页显示最后同步时间（`syncedAt`）。
- **R6 对象存储是图片的单点**：容器停了正文仍在、图片 404；恢复即好。缓解：RustFS `restart: unless-stopped`，数据目录在 `~/oss/data`，与仓库分开备份。
- **R7 undici 与 Node 版本错位**：项目的 undici 8 与 Node 22.14 内置的 6 不兼容（外来 ProxyAgent 报 `invalid onRequestStart method`；`content-encoding: zstd` 调 `createZstdDecompress` 崩进程）。已修：走代理用 undici 自己的 fetch、请求头排掉 zstd。升 Node ≥22.15 后第二道可撤。
- **R5 迁移脚本的保真度**：实锤两处——旧库邮件的 `rawContent` 是 HTML 不是 markdown（按 `sourceType` 转换已处理）；旧库的 `sourceUrl` 可能是空串而非 null（`??` 兜不住，空串会被当成 `sourceId`，反查失手产生重复文件——改成 `?.trim() || id`）。人工抽查仍要覆盖每个来源类型。

## 附录 · 对基线的影响

- [ ] 基线 §1 概览：整节替换为本文 §1
- [ ] 基线 §2 决策与取舍：删除决策 1（向量模型选型）、决策 2（分块策略）、决策 3（分块与向量在 DocumentStore 内）、决策 5（元数据提取）、决策 6（HNSW 补建）、决策 7（阈值后过滤）；保留决策 4（大原文走落盘文件）；追加本文 §2 的决策 1–10
- [ ] 基线 §3 代码地图：整节替换为本文 §3
- [ ] 基线 §4 数据模型：整节替换为本文 §4（两张表 → 一个文件 + 副本 + 锁）
- [ ] 基线 §5 核心流程：场景 A（入库）整节替换为本文 §5 场景 A；场景 B（语义检索）整节替换为本文 §5 场景 B；场景 C（邮件页归档 → 会话 → agent）不变
- [ ] 基线 §6 非功能性设计：整节替换为本文 §7
- [ ] 基线 §7 测试范围：整节替换为本文 §9
- [ ] 基线 §8 风险与待确认：整节替换为本文 §12
