# 文件存储 · 技术方案

> 负责人：EverSeen　更新：2026-12-20
> 对应需求：[spec.md](spec.md)
> 分层：接口契约 → [tech.api.md](tech.api.md)（本功能没有客户端页面，不设前端方案）
>
> 本文是「文件存储」的基线技术方案（概览 + 后端），细节增量于 [spec.md](spec.md)。

## 1. 概览

文件区是服务器本地的一个目录 `<cwd>/upload/`，没有数据库、没有索引，没有网页。进出它的一共三条路，全部在登录态之后：`FileController` 的四个 HTTP 接口（上传、下载、在线播放、信息）经 `FileService` 直接操作目录；语音回复由 `ResponseUser` 调 `LlmProvider.tts` 把音频写进 `upload/tts/`；语音转写由 `SpeechToText` 工具或 `POST /api/stt/transcribe` 调 `LlmProvider.stt` 从目录里读。终端取语音回复走第一条路（`play` 接口），带 cookie。

```mermaid
flowchart LR
    HTTP[HTTP 调用方] -- "upload · info · download · play（登录）" --> FC[FileController]
    CLI[CLI] -- "play tts/＜runId＞.mp3<br/>（cookie）" --> FC
    FC --> FS[FileService]
    FS --> DIR[(磁盘<br/>upload/)]
    RU[ResponseUser] --> TTS[LlmProvider.tts]
    TTS --> DIR
    STT[SpeechToText 工具<br/>SttController] --> STTR[LlmProvider.stt]
    STTR --> DIR
```

**不变量**

- 所有按文件名定位文件的读写都经 `resolveSafePath` 钉在 `upload/` 内：四个接口、`tts` 的写入、`stt` 的读取。`resolveSafePath` 的前缀比较带路径分隔符，基目录本身与同父目录的兄弟目录都不算在内。
- 上传在落盘前过大小与类型两道闸；文件名由 `generateId('file')` 生成，调用方给的 `dir` 也只当路径片段校验，原名一律不落盘。
- 文件区没有数据库状态：没有软删、没有文件表、没有删除接口；要删上服务器直接操作目录。
- 所有读取要求登录：`FileController` 没有任何 `@Public()` 路由，`mountStatic` 不直出 `upload/`——文件区不存在免登录的读取地址。
- 下载与播放都是流式输出（`createReadStream` → `res`），不把文件整个读进内存；`FileService.downloadFile()` 那个返回 Buffer 的版本没有调用方（§9）。

## 2. 决策与取舍

### 决策 1：文件区是磁盘目录，不入库、不上对象存储

- **备选**：文件表 + 本地路径；对象存储（MinIO / S3）。
- **为什么选它**：量级极小（服务器上目前不到 10 MB），文件只"落下、取走"，没有按元数据检索的需求；入库要多一张表和一份与磁盘的一致性，对象存储要多一个服务。
- **何时重新考虑**：需要按文件名以外的条件找文件，或多实例部署要共享文件。

### 决策 2：文件名用随机 id，丢弃原名

- **备选**：保留原名、重名加后缀；原名存库、磁盘用 id。
- **为什么选它**：原名一次带来三类问题——重名覆盖、非法字符、路径穿越——随机 id 全部消掉。读取的安全完全靠登录态（决策 5），地址难猜只是顺带。代价是目录里只能看 id。
- **何时重新考虑**：需要按原名找到文件（那时也得先有决策 1 的表）。

### 决策 3：上传限额与类型白名单只有一处常量

- **备选**：环境变量；配置片段（会话配置）。
- **为什么选它**：`DEFAULT_UPLOAD_CONFIG`（`src/shared/constants/upload.ts`）是服务端的唯一限额真相源；multer 限额与 `validateUpload` 都从它取。
- **何时重新考虑**：需要按部署调整限额。注意 `maxCount` 与注释里的「ConfigFragment / 客户端 picker」已无消费者（§9）。

### 决策 4：在线播放的允许清单与 Range 清单走环境变量，svg 不在内

- **备选**：常量；按 `mime-types` 全放开。
- **为什么选它**：浏览器能内联显示什么、反向代理对 Range 的要求，都随部署环境变（nginx 对 mp4 要 Range 才能拖动），所以 `FILE_INLINE_EXTENSIONS` / `FILE_RANGE_EXTENSIONS` 留在 `.env`。清单为空等于全部拒绝。svg 有意不在清单里：它以 `image/svg+xml` 内联返回时，浏览器会在应用源上执行其中的脚本。
- **何时重新考虑**：清单稳定后收回常量。

### 决策 5：读取全部走登录态接口，没有静态直出

- **备选**：保留 `/upload` 的 `express.static`，前面挂一个校验 session 的中间件；或维持公开读取、靠地址难猜。
- **为什么选它**：鉴权只在 `AuthGuard` 一处，不为静态目录再造一套；终端本来就用带 cookie 的 `authedFetch`，浏览器同源请求也带 cookie，没有调用方需要免登录地址。dev 下 Vite 的静态服务以项目根为根、会直出 `upload/`，用 `server.fs.deny` 挡掉；prod 没有 Vite，带扩展名的路径被 SSR catch-all 回 404。代价：上传响应里的 `url` 在没登录的浏览器里打开是 401。`play` 的 `Cache-Control` 是 `private`——登录才可读的响应不能让共享缓存替别的请求方复用。
- **何时重新考虑**：出现必须免登录取文件的调用方（比如外部系统拉附件）——那时给那一类文件单独开带签名的地址，而不是把整个目录公开。

### 决策 6：语音回复直接写 `upload/tts/`，不过上传的闸

- **备选**：经 `FileService.saveFile` 走一遍大小与类型校验。
- **为什么选它**：合成产物不是调用方上传的文件，类型固定是 mp3、大小由服务商决定，闸没有意义；文件名固定为这一轮的 run id，一轮回复一个文件，同一轮重合成覆盖同名文件。
- **何时重新考虑**：一轮里要产出多段音频（那时文件名要带序号）。

### 决策 7：`stt` 读文件与文件接口共用 `resolveSafePath`

- **备选**：在 DTO 上加正则限制 `filePath` 的形状。
- **为什么选它**：DTO 只约束形状，`..`、URL 编码变体、反斜杠这些由 `resolveSafePath` 统一处理；`SpeechToText` 的入参来自模型，根本不过 DTO——正则只能保护 HTTP 那一半。
- **何时重新考虑**：不需要。

### 决策 8：没有调用方的上传、转写、信息接口先留着

- **备选**：一并删除。
- **为什么选它**：拍板——它们的调用方（网页附件入口、语音输入）已不存在，以后做终端附件 / 语音入口时会再用到；接口本身有测试盖着，留着只是空转不是风险。
- **何时重新考虑**：长期没有调用方，或 attack surface 需要收缩时。

## 3. 代码地图

| 位置                                                                   | 职责                                                                                                                              |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/modules/file/file.controller.ts`                           | 四个接口：上传（`FileInterceptor`，内存存储，限 10 MB）、下载、播放、信息；流式输出自持 `res`；无 `@Public()`                     |
| `src/server/modules/file/file.service.ts`                              | 落盘、stat、流；`validateUpload` 两道闸；校验失败抛 `FileValidationError` → 400                                                   |
| `src/server/utils/pathSafety.ts`                                       | `validateFilename` + `resolveSafePath`：拒绝 `..`、绝对路径、反斜杠、控制字符（原串与解码后各一次），前缀比较带分隔符钉在基目录内 |
| `src/shared/constants/upload.ts`                                       | `DEFAULT_UPLOAD_CONFIG`：10 MB、四类类型、`maxCount`（无人用）                                                                    |
| `src/shared/dto/controller/file.dto.ts`                                | 上传的请求 / 响应类型与 DTO schema                                                                                                |
| `src/server/infrastructure/llm/llm.provider.ts`                        | `tts` 写 `upload/tts/<reqId>.mp3`；`stt` 经 `resolveSafePath` 读 `upload/<filePath>`                                              |
| `src/server/index.ts` `mountStatic`                                    | 只挂 `dist` 与 `/assets`；文件区不直出                                                                                            |
| `src/server/guards/auth.guard.ts`                                      | 全局鉴权；`@Public()` 标 `/api/auth/*` 透传、收信 webhook、健康探针                                                               |
| `src/server/middleware/ssr.ts`                                         | dev 的 Vite 中间件 `fs.deny` 掉 `upload/`——开发态同样没有免登录直出                                                               |
| `src/server/modules/agent/stt.controller.ts`                           | `POST /api/stt/transcribe` → `LlmPort.stt`（无调用方，见决策 8）                                                                  |
| `src/server/modules/agent/implementations/tools/TextToSpeech/index.ts` | 合成工具：调 `ctx.llm.tts`，`voice` 组；必须给 `voice`                                                                            |
| `src/server/modules/agent/implementations/tools/SpeechToText/index.ts` | 转写工具：调 `ctx.llm.stt`，`voice` 组；入参 `filePath` 来自模型                                                                  |
| `src/server/modules/agent/implementations/tools/ResponseUser/index.ts` | 带 `voice` 时 `synthesizeAudio` → `ctx.llm.tts`，流出 `audio` 事件；失败只告警                                                    |
| `src/client/store/modules/file.ts`                                     | 客户端的接口声明（`upload` / `stt`），当前无组件调用                                                                              |

**约定**：文件 id `file_` 前缀（`generateId`，8 位十六进制）；所有路径参数一律相对 `upload/`；文件接口的错误体是 `{ error }`，DTO 校验错误与 401 除外；`upload/*` 在 `.gitignore` 里，目录不存在时由写入方 `mkdir -p`；语音文件与上传文件共用一个目录，靠子目录 `tts/` 区分。

## 4. 数据模型

没有表。数据是目录布局：

| 路径                   | 内容                                      | 谁写                   | 谁读                     |
| ---------------------- | ----------------------------------------- | ---------------------- | ------------------------ |
| `<cwd>/upload/`        | 上传根目录（`dir` 为空时的落点）          | `FileService.saveFile` | download / play / info   |
| `<cwd>/upload/<dir>/…` | 上传时指定的子目录，任意层级，自动创建    | `FileService.saveFile` | 同上                     |
| `<cwd>/upload/tts/`    | 语音回复 `<runId>.mp3`，一轮一个          | `LlmProvider.tts`      | play（终端带 cookie 取） |
| `<cwd>/upload/stt/`    | 网页语音输入录的 webm；没有写入方与读取方 | —                      | —                        |

文件没有独立的元数据：大小与修改时间来自 `fs.stat`，类型来自扩展名（`mime-types`）。没有目录清单接口——要看目录里有什么，上服务器。

## 5. 核心流程

### 场景 A：上传（spec §4.1）

触发：登录的调用方 `POST /api/files/upload`。multer 用内存存储，文件先整体进内存再 `writeFile`——10 MB 上限就是这个含义。

```mermaid
sequenceDiagram
    autonumber
    participant C as 调用方
    participant Guard as AuthGuard
    participant Ctrl as FileController
    participant Multer as FileInterceptor<br/>multer
    participant Svc as FileService
    participant Disk as 磁盘<br/>upload/

    C->>Guard: POST /api/files/upload（multipart，cookie）
    Guard->>Ctrl: session 有效，放行
    Ctrl->>Multer: 解析 multipart（限 10 MB）
    alt 超过 10 MB
        Multer-->>C: 413 File too large（经异常过滤器）
    else 解析完成
        Multer-->>Ctrl: file（内存中的 buffer）+ dir / agent
        Ctrl->>Ctrl: DtoValidationPipe 校验 dir / agent
        Ctrl->>Svc: saveFile(file, dir)
        Svc->>Svc: validateUpload：大小、类型两道闸
        Svc->>Svc: resolveSafePath(＜dir＞/file_＜id＞.＜ext＞)
        Svc->>Disk: mkdir -p 子目录，writeFile
        Disk-->>Svc: 完成
        Svc-->>Ctrl: { filename, url, size, mimeType }
        Ctrl-->>C: 200
    end
```

**要点**：multer 的限额与 `validateUpload` 的大小闸取同一个常量，实际调用方看到的是 413；服务端那道 400 只在两者不一致时才会出现（防御纵深，单测盖着）。`writeFile` 不是原子的：写到一半进程退出会留下一个截断的文件，读取方会读到残缺内容——没有临时文件 + rename。`url` 的前缀取 `PUBLIC_URL`（未配置则为相对地址）。

**异常**：`validateUpload` 抛 `FileValidationError` → 400；`dir` 跳出文件区 → `resolveSafePath` 抛普通 Error → 500 `Failed to save file`（不是 400，调用方只能看日志）；磁盘满 → 500 同上；未登录 → `AuthGuard` 401（`redirect: /login`）。

### 场景 B：在线播放（spec §4.2）

触发：登录的调用方 `GET /api/files/play/<path>`，可带 `Range`。下载接口（`download`）流程相同，只是不做扩展名检查、`Content-Disposition` 为 `attachment`、任何类型都支持 `Range`。

```mermaid
sequenceDiagram
    autonumber
    participant C as 浏览器 / 终端
    participant Guard as AuthGuard
    participant Ctrl as FileController
    participant Svc as FileService
    participant Disk as 磁盘<br/>upload/

    C->>Guard: GET /api/files/play/＜path＞（cookie，可带 Range）
    Guard->>Ctrl: session 有效，放行
    Ctrl->>Ctrl: 扩展名 ∈ FILE_INLINE_EXTENSIONS？
    alt 不在允许清单
        Ctrl-->>C: 403 + allowedExtensions
    else 在允许清单
        Ctrl->>Svc: getFileStats(path)
        Svc->>Svc: resolveSafePath 钉在 upload/ 内
        Svc->>Disk: stat
        alt 不存在，或是文件夹
            Svc-->>Ctrl: null
            Ctrl-->>C: 404 File not found
        else 存在且是文件
            Svc-->>Ctrl: { size, mtime }
            alt 带 Range 且扩展名 ∈ FILE_RANGE_EXTENSIONS
                Ctrl->>Svc: createReadStream(path, { start, end })
                Svc-->>Ctrl: Readable
                Ctrl-->>C: 206 + Content-Range，stream.pipe(res)
            else 无 Range
                Ctrl->>Svc: createReadStream(path)
                Svc-->>Ctrl: Readable
                Ctrl-->>C: 200 + private 缓存头，stream.pipe(res)
            end
        end
    end
```

**要点**：扩展名检查在存在性检查之前——不在清单的类型即使文件不存在也回 403。`getFileStats` 对文件夹返回 null，所以路径指向目录与文件不存在走同一条 404。`play` 不做 304 协商：浏览器带 `If-None-Match` 来，照样回 200 全量；靠 `max-age=31536000` 让浏览器根本不来问。`Range` 的起点 / 终点超出文件大小 → 416 并带 `Content-Range: bytes */<size>`。

**异常**：未登录 → 401；路径非法（穿越、反斜杠、控制字符）→ `resolveSafePath` 抛错 → 500 `Internal server error`；流中途读失败 → 连接中断，没有补偿。

### 场景 C：语音回复落盘与终端取回（spec §4.2）

触发：agent 调 `response_user` 时带了 `voice`。

```mermaid
sequenceDiagram
    autonumber
    participant RU as ResponseUser
    participant LLM as LlmProvider
    participant TTS as 语音服务商<br/>（外部）
    participant Disk as 磁盘<br/>upload/tts
    participant Runner as JobRunner<br/>→ 作业流 → SSE
    participant CLI as CLI
    participant Ctrl as FileController

    RU->>LLM: tts(modelId, { text, reqId: runId, voice })
    LLM->>TTS: POST 合成请求
    TTS-->>LLM: base64 音频
    LLM->>Disk: writeFile ＜runId＞.mp3
    LLM-->>RU: { voice, filePath: tts/＜runId＞.mp3 }
    RU-)Runner: audio { filePath, voice }（经 AgentRunExecutor 透传）
    Runner-->>CLI: SSE 帧 audio
    CLI->>Ctrl: GET /api/files/play/tts/＜runId＞.mp3（authedFetch 带 cookie）
    Ctrl-->>CLI: 200 字节（AuthGuard 放行后走场景 B）
```

**要点**：`audio` 不在 `PERSISTED_EVENT_TYPES` 里——只进作业流，不进事件日志，重连后终端拿不到这一帧（语音是附加产物，spec §5）。TTS 失败只告警，文字回复照常交付（`ResponseUser.synthesizeAudio` 的 try/catch）。终端侧拼地址只有一处：`langvisFileReadPath(filePath)`（`/api/files/play/<filePath>`，fork 的 `core-shell/src/langvis/client.ts`），本地播放（`playLangvisAudio`）与宿主场景打印的可点击链接（`langvisFileUrl`）都从它来——链接在浏览器里打开要先登录。

**异常**：服务商报错 → `tts` 抛错 → `synthesizeAudio` 捕获 → 日志 warn，无音频帧；磁盘不可写 → 同样被捕获；`tts/` 不存在 → `mkdir -p` 自动建；终端取回 401（cookie 过期）→ 终端 warn 一条、不播放。

## 6. 非功能性设计

**性能与容量**：上传走内存存储，单文件 ≤ 10 MB，并发上传各占一份内存；下载与播放流式，不占内存。TTS 音频整段 base64 解码后一次写入，单文件几 MB 以内。

**缓存**：`play` 一年私有缓存 + ETag（`<mtime>-<size>`），文件名不复用所以长缓存安全，`private` 让共享缓存不碰登录才可读的响应；同一轮重合成会覆盖同名 mp3，浏览器缓存可能给出旧音频——终端每次新拉，不受影响。`download` 走 ETag / Last-Modified 协商缓存。

**一致性与并发**：没有事务。`writeFile` 非原子（场景 A 要点）；正在流式读取时被服务器上的人 `rm`，Linux 上已打开的 fd 继续可读到 EOF，读取方无感；两个上传并发 `mkdir -p` 同一子目录是幂等的。

**可用性与降级**：磁盘满 → 上传 / TTS 写入 500（TTS 只丢音频）；`upload/` 不存在 → 读取 404、上传自动建目录；文件区整体不可用不影响对话与文档库。

**安全**：路径钉定（不变量 1）；上传闸按调用方声明的 MIME 判定，不是内容嗅探——任何文件都能以 `image/png` 的名义进来，真正的防线是「download 一律 attachment」+「play 只放允许清单且 svg 不在内」（§9）；所有读取要求登录（决策 5）。

**兼容**：无存量数据问题——目录布局自始未变。

## 7. 可观测性与运维

- **日志**：控制器在非 404 错误上记 `Error in downloadFile:` / `playFile` / `getFileInfo` / `uploadFile`（error 级，带堆栈）；路径非法的拒绝也走这里，是排查穿越尝试的唯一痕迹。
- **指标与告警**：没有。
- **开关与配置**：`FILE_INLINE_EXTENSIONS`（允许内联的扩展名，逗号分隔，空 = 全部拒绝；svg 不在内）、`FILE_RANGE_EXTENSIONS`（允许 Range 的扩展名）、`PUBLIC_URL`（上传响应里 `url` 的前缀）。三者都在 `.env`，缺省值见 `.env.example`。
- **运维**：`upload/` 在 `.gitignore` 里、不在数据库备份里——丢盘即丢上传文件（语音回复可重新合成）。全新部署没有这个目录，要等第一次写入（上传与 TTS 都会 `mkdir -p`）。要看目录、删文件，上服务器：`ls ~/repos/langvis/upload/tts`，`rm` 掉不要的 mp3。

## 8. 测试范围

- **必须覆盖**：

| 场景 / 规则                                                                                     | 测试                                                                                                         |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `resolveSafePath` 拒绝穿越变体：raw、URL 编码、反斜杠、控制字符、基目录本身、同父目录的兄弟目录 | `tests/server/utils/pathSafety.test.ts`                                                                      |
| download / play / info 三个入口上的穿越拒绝；读取接口不标 `@Public()`（鉴权契约）               | `tests/server/controller/FileController.security.test.ts`                                                    |
| 上传两道闸：超限、非许可类型、通配匹配——抛 `FileValidationError` 且不落盘                       | `tests/server/modules/file/file.service.test.ts`                                                             |
| 路径指向文件夹按不存在处理（场景 B 要点）                                                       | `tests/server/modules/file/file.service.test.ts`                                                             |
| 流式：无 Range 全量、有 Range 206、越界 416                                                     | `tests/server/modules/file/file.service.streaming.test.ts`、`tests/server/controller/FileController.test.ts` |
| `play` 的缓存头是 `private`                                                                     | `tests/server/controller/FileController.test.ts`                                                             |
| `LlmProvider.stt` 的路径钉定：穿越在读文件之前被拒、合法路径解析到 `upload/` 下                 | `tests/server/infrastructure/llm.provider.test.ts`                                                           |

- **不测与原因**：multer 的 413（Nest / multer 的行为，不是本模块的代码）；`AuthGuard` 的 401（全局 guard，有自己的测试）；TTS 写盘（`llm.provider.test.ts` 已 mock 掉 fs）；终端侧的地址拼接（fork 仓）。

## 9. 风险与待确认

- **R1 类型白名单信任客户端声明**：`validateUpload` 看的是 multipart 部件的 Content-Type，任何字节都能以 `image/png` 的名义进来。不做内容嗅探——文件名沿用原扩展名，而渲染只发生在 `play` 的允许清单内（位图 / PDF / 文本 / 音视频，浏览器不会把它们当 HTML 执行），`download` 一律 attachment。重新考虑条件：出现按内容拦截的需求（如恶意软件扫描）。
- **R2 无自动清理（spec §7 已拍板做清理作业）**：待办——作业按 mtime 删 `tts/` 下超过 N 天的文件；不碰用户上传的文件；设计时走 jobs 模块的作业骨架。落地前磁盘增长只能人工处理。
- **R3 空转接口与死代码**（spec §7 已拍板，见决策 8）：`POST /api/files/upload`、`GET /api/files/info`、`POST /api/stt/transcribe`、`SpeechToText` 工具、客户端 `fileStore` 的 `upload` / `stt` 没有调用方；`FileService.downloadFile()`（Buffer 版）、`DEFAULT_UPLOAD_CONFIG.maxCount` 与 `upload.ts` 注释里的 ConfigFragment / picker、上传表单的 `agent` 字段是死代码。长期无调用方时一并清。
- **R4 终端取语音回复走登录态接口**：fork 侧 `langvisFileReadPath` 拼的是 `/api/files/play/<filePath>` 并带 cookie。待 live 验一次（让 agent 用 `gf` 技能做一次语音回复）。
- **R5 宿主场景的可点击链接要浏览器登录**：`langvisFileUrl` 打出的地址在没登录的浏览器里是 401——这是决策 5 的代价，不是缺陷。
- **R6 写文件非原子**：上传与 TTS 都是直接 `writeFile`，中途崩溃留截断文件；没有校验能发现。量级小，接受；重新考虑条件：出现读到残缺音频 / 图片的实际案例。

| 问题                   | 影响                     | 负责人   | 状态                       |
| ---------------------- | ------------------------ | -------- | -------------------------- |
| 清理作业（R2）         | 语音回复文件只增不减     | EverSeen | 已确认要做，待设计         |
| 终端语音回放（R4）     | 语音回复能否在终端播出来 | EverSeen | 待 live 验                 |
| 空转接口与死代码（R3） | 空转代码与攻击面         | EverSeen | 已确认（决策 8），长期再清 |
