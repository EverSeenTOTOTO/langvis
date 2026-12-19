# 文件存储 · 接口契约

> 负责人：EverSeen　更新：2026-12-20
> 所属方案：[tech.md](tech.md)
>
> 这是前后端（及所有调用方）之间的握手：先定契约，两侧再并行开发。基线写完整契约；变更只写新增或变化的接口，写变更后的完整定义。不复述 spec，不写实现。小节标题就是接口清单，不另设摘要。每个接口都有全量字段的出入参示例，不省略。文件接口的错误体是 `{ "error": string }`，没有领域错误码；只有 DTO 校验错误与 401 沿用 Nest 的 `statusCode / message / error` 形状。

## 1. 接口定义

### 1.1 POST /api/files/upload

- **用途**：把一个文件放进文件区
- **鉴权**：登录（全局 AuthGuard）
- **幂等**：否——每次调用都生成新的随机文件名
- **模式**：同步（落盘后才回）
- **调用方**：当前没有页面或终端调用（spec §7）；HTTP 调用方

**请求**：`multipart/form-data`（全部字段）

| 字段  | 类型           | 位置 | 必填 | 约束                                    | 说明                                                     |
| ----- | -------------- | ---- | ---- | --------------------------------------- | -------------------------------------------------------- |
| file  | binary         | 文件 | 是   | ≤ 10 MB；类型限图片 / 音频 / PDF / 文本 | 文件内容；类型按调用方声明的 Content-Type 判定，不看内容 |
| dir   | string \| null | 字段 | 否   | 相对文件区的子目录，不能跳出文件区      | 缺省放根下；多级子目录自动创建                           |
| agent | string \| null | 字段 | 否   |                                         | 历史字段，服务端忽略                                     |

```text
POST /api/files/upload
Content-Type: multipart/form-data; boundary=----x

------x
Content-Disposition: form-data; name="dir"

screenshots
------x
Content-Disposition: form-data; name="file"; filename="shot.png"
Content-Type: image/png

<二进制内容>
------x--
```

**响应**：200（全部字段）

| 字段     | 类型    | 说明                                                                     |
| -------- | ------- | ------------------------------------------------------------------------ |
| filename | string  | 相对文件区的文件名（含子目录时为 `<dir>/<文件名>`）                      |
| url      | string  | 在线播放地址 `<部署前缀>/api/files/play/<filename>`；前缀取 `PUBLIC_URL` |
| size     | integer | 字节数                                                                   |
| mimeType | string  | 调用方声明的类型                                                         |

```json
{
  "filename": "screenshots/file_a1b2c3d4.png",
  "url": "https://<公开地址>/api/files/play/screenshots/file_a1b2c3d4.png",
  "size": 204800,
  "mimeType": "image/png"
}
```

**错误**

| HTTP | 何时                                       | 调用方该怎么办                       |
| ---- | ------------------------------------------ | ------------------------------------ |
| 400  | 没有文件字段                               | 检查 multipart 的字段名必须是 `file` |
| 413  | 文件超过 10 MB（解析层拦截，服务端不落盘） | 压缩或裁剪后重传                     |
| 400  | 类型不在四类之内（服务端第二道闸，不落盘） | 换类型或放弃                         |
| 400  | `dir` / `agent` 不是字符串                 | 修正表单字段                         |
| 401  | 未登录                                     | 先登录（body 同 §1.2）               |
| 500  | 落盘失败、磁盘满、`dir` 跳出文件区         | 不重试；查服务端日志                 |

```json
{ "error": "No file uploaded" }
```

```json
{ "statusCode": 413, "message": "File too large", "error": "Payload Too Large" }
```

```json
{
  "error": "File type application/zip not allowed. Allowed types: image/*, audio/*, application/pdf, text/*"
}
```

```json
{ "statusCode": 400, "message": "<ajv 校验错误文本>", "error": "Bad Request" }
```

```json
{ "error": "Failed to save file" }
```

### 1.2 GET /api/files/download/\{path\}

- **用途**：以附件形式下载一个文件；支持断点续传
- **鉴权**：登录
- **幂等**：是
- **模式**：同步（流式输出）
- **调用方**：拿到地址的登录调用方

**请求**：路径参数 `path`（多段，相对文件区的路径，URL 编码）；无 body。可选请求头 `Range: bytes=<start>-<end>`。

```json
{ "path": "screenshots/file_a1b2c3d4.png" }
```

**响应**：200（无 `Range`）——头如下，正文是文件字节

| 头                  | 值                                                  |
| ------------------- | --------------------------------------------------- |
| Content-Type        | 按扩展名推断，推断不出为 `application/octet-stream` |
| Content-Length      | 文件字节数                                          |
| Content-Disposition | `attachment; filename="<文件名>"`                   |
| Last-Modified       | 文件最后修改时间（UTC）                             |
| Accept-Ranges       | `bytes`                                             |

206（带合法 `Range`）——额外带 `Content-Range: bytes <start>-<end>/<size>`，`Content-Length` 为区间字节数。

```text
HTTP/1.1 206 Partial Content
Content-Range: bytes 0-1023/204800
Accept-Ranges: bytes
Content-Length: 1024
Content-Type: image/png
Content-Disposition: attachment; filename="file_a1b2c3d4.png"
Last-Modified: Sat, 20 Dec 2026 02:11:30 GMT
```

**错误**

| HTTP | 何时                                                                 | 调用方该怎么办                     |
| ---- | -------------------------------------------------------------------- | ---------------------------------- |
| 400  | 路径为空                                                             | 不重试                             |
| 401  | 未登录                                                               | 先登录再取；终端用带 cookie 的请求 |
| 404  | 文件不存在，或路径指向文件夹                                         | 刷新来源列表，不重试               |
| 416  | `Range` 起点或终点超出文件大小（带 `Content-Range: bytes */<size>`） | 丢掉本地已下载的部分，从 0 重下    |
| 500  | 路径非法（含 `..`、绝对路径、反斜杠、控制字符）、读失败              | 不重试；路径非法时服务端日志有记录 |

```json
{
  "statusCode": 401,
  "message": "Authentication required",
  "error": "Unauthorized",
  "redirect": "/login"
}
```

```json
{ "error": "File not found" }
```

```json
{ "error": "Range Not Satisfiable" }
```

```json
{ "error": "Internal server error" }
```

### 1.3 GET /api/files/play/\{path\}

- **用途**：在线播放 / 查看（内联返回），只对允许清单内的类型开放；语音回复的取用地址
- **鉴权**：登录
- **幂等**：是
- **模式**：同步（流式输出）
- **调用方**：终端取语音回复（`langvisFileReadPath`）；上传响应里的 `url` 指向这里；浏览器直接打开

**请求**：路径参数 `path` 同 §1.2；无 body。可选请求头 `Range`（只对 Range 清单内的类型生效）。

```json
{ "path": "tts/req_a1b2c3d4.mp3" }
```

**响应**：200（无 `Range`，或类型不在 Range 清单内）——头如下，正文是文件字节

| 头                  | 值                               |
| ------------------- | -------------------------------- |
| Content-Type        | 按扩展名推断                     |
| Content-Length      | 文件字节数                       |
| Content-Disposition | `inline; filename="<文件名>"`    |
| Cache-Control       | `private, max-age=31536000`      |
| ETag                | `"<修改时间毫秒>-<字节数>"`      |
| Last-Modified       | 文件最后修改时间（UTC）          |
| Accept-Ranges       | `bytes`（仅 Range 清单内的类型） |

206（`Range` 且类型在 Range 清单内）——额外带 `Content-Range`，`Content-Length` 为区间字节数。不做 304 协商：带 `If-None-Match` 也回 200。

```text
HTTP/1.1 200 OK
Content-Type: audio/mpeg
Content-Length: 634080
Content-Disposition: inline; filename="req_a1b2c3d4.mp3"
Cache-Control: private, max-age=31536000
ETag: "1771021380000-634080"
Last-Modified: Mon, 20 Dec 2026 02:11:30 GMT
Accept-Ranges: bytes
```

**错误**

| HTTP | 何时                                                     | 调用方该怎么办             |
| ---- | -------------------------------------------------------- | -------------------------- |
| 400  | 路径为空                                                 | 不重试                     |
| 401  | 未登录                                                   | 先登录再取（body 同 §1.2） |
| 403  | 扩展名不在允许清单内（`allowedExtensions` 回显当前清单） | 改走下载接口（§1.2）       |
| 404  | 文件不存在，或路径指向文件夹                             | 刷新来源列表，不重试       |
| 416  | `Range` 超出文件大小                                     | 从 0 重取                  |
| 500  | 路径非法、读失败                                         | 不重试                     |

```json
{
  "error": "File type not allowed for inline viewing",
  "allowedExtensions": [
    ".jpg",
    ".jpeg",
    ".png",
    ".gif",
    ".webp",
    ".pdf",
    ".txt",
    ".json",
    ".mp4",
    ".mp3",
    ".wav",
    ".ogg",
    ".webm",
    ".avi",
    ".mov"
  ]
}
```

### 1.4 GET /api/files/info/\{path\}

- **用途**：取一个文件的大小、修改时间与类型
- **鉴权**：登录
- **幂等**：是
- **模式**：同步
- **调用方**：当前没有调用方（spec §7：先留着）

**请求**：路径参数 `path` 同 §1.2；无 body。

```json
{ "path": "screenshots/file_a1b2c3d4.png" }
```

**响应**：200（全部字段）

| 字段     | 类型             | 说明         |
| -------- | ---------------- | ------------ |
| filename | string           | 回显路径     |
| size     | integer          | 字节数       |
| mtime    | string (ISO8601) | 最后修改时间 |
| mimeType | string           | 按扩展名推断 |

```json
{
  "filename": "screenshots/file_a1b2c3d4.png",
  "size": 204800,
  "mtime": "2026-12-20T02:11:30.000Z",
  "mimeType": "image/png"
}
```

**错误**：400 `{"error":"Filename is required"}`（路径为空）、401（body 同 §1.2）、404 `{"error":"File not found"}`（含路径指向文件夹）、500 `{"error":"Internal server error"}`（路径非法、读失败）。

## 2. 通用约定

- **鉴权与权限**：四个接口全部要求登录（全局 AuthGuard，`@Public()` 一个都不标）；文件区没有静态直出的地址，`/upload` 不存在。不按用户隔离，任何登录用户可读（spec §2）。
- **路径参数**：一律是相对文件区的路径。`..`、绝对路径、反斜杠、控制字符在原串与 URL 解码后各检查一次，命中即拒绝——文件接口回 500（不区分原因）；路径指向文件夹按不存在处理。
- **类型判定**：全部按扩展名推断（`mime-types`），不看内容；上传的类型闸按调用方声明的 Content-Type。
- **缓存**：`play` 一年私有缓存 + ETag（`private`——响应要登录才可读，不让共享缓存替别的请求方复用）；`download` 协商缓存。文件名不复用，长缓存安全。
- **删除**：没有接口。要删上服务器直接操作目录（spec §2）。
