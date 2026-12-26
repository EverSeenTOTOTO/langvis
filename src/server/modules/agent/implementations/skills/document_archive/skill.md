---
name: 文档归档与检索
description: Archive web pages and emails into the personal knowledge base (a markdown git repo organised by category folders), and search it by keyword. Use when the user wants to save, archive, or store web content or emails, mentions archiving documents, saving links, building a knowledge base, or asks what was archived about a topic.
group: documents
---

## 这个知识库是什么

知识库是一个 markdown 仓库：服务器上有一份工作副本，目录路径在环境变量 `LANGVIS_DOCUMENT_REPO_DIR` 里。**分类就是文件夹**（最多三层），**一篇文档就是一个 markdown 文件**（开头一段 frontmatter，之后是原文全文）。浏览页直接读这份副本，用户也会去仓库界面翻它——所以文件名要是人看得懂的标题，目录要是人看得懂的分类。

资料从哪来：网页是 `web_fetch` 抓到的正文；邮件是收件箱里清洗过的正文；也可能是一段文本。归档完的内容以后靠 **关键词搜索** 找回——没有向量、没有语义检索，模型记得不算数，只有仓库里有才算有。所以归档时想清楚「以后我会用什么词来找它」，比想摘要更有用。

## 关键规则

1. **原文必须是全文**，绝不是摘要、链接简介或你自己的概括。`web_fetch` 的 Observation 被系统落盘时（看到 `[offloaded to file <文件名>]`），把那个**文件名**作为 `rawFile` 传给 `document_archive`，不要用 bash 把原文读回上下文。
2. **一份内容一个文件**。从邮件提取多个链接时，每个链接单独走「抓取 → 归档」，不要把几个链接的内容混进一个文件。
3. **优先复用现有分类**。归档前先看目录树（下面「选分类」），现有分类里有装得下的就用，哪怕只是近似。只有所有现有分类都明显不合适时才新建，新建前确认没有同义的分类（「技术」「技术文章」「技术开发」是同一个）。新建必须在 `newCategoryReason` 里说明为什么现有分类都装不下——用户靠它核对分类有没有膨胀。
4. **同一来源只有一个文件**：`sourceId` 相同就覆盖（网页用规范化 URL，邮件用邮件 id）。
5. **分类最多三层**；一篇文档只属于一个分类（它所在的文件夹）。除主分类外还归属别的分类，写进 `alsoBelongs`，不要建第二个文件。
6. **大内容用 `rawFile` 透传文件名**，短内容才用 `content` 传完整字符串。

## 选分类

用 bash 看一眼现有目录树（只读，不会改任何东西）：

```bash
find "$LANGVIS_DOCUMENT_REPO_DIR" -maxdepth 3 -type d -not -path '*/.git*'
```

按这条树选分类：先定顶层（互斥的大类），再往下细分。`document_archive` 在分类不存在而没给 `newCategoryReason` 时会把完整分类树回给你，照着重选即可。

## 网页归档

用户给一个网址要保存：

1. `web_fetch` 取全文（要 markdown 正文；抓不到完整内容就不归档，不要用摘要或页面简介代替）。
2. 选分类（见上）。
3. `document_archive`：

```json
{
  "title": "<文章标题>",
  "rawFile": "<落盘文件名；内容短则改用 content 传全文>",
  "sourceType": "web",
  "sourceId": "<规范化后的 URL>",
  "sourceUrl": "<原始 URL>",
  "originalTime": "<发布时间，ISO 8601；拿不到就省略>",
  "category": "技术/前端"
}
```

归档的确认由工具的审批门承担（default 档位会弹给用户），不要再单独问一次「归档此网页？」。

## 邮件归档

用户在对话里给出邮件内容时，先 `ask_user` 三选一：

```json
{
  "type": "object",
  "properties": {
    "action": {
      "type": "string",
      "enum": [
        { "label": "归档邮件全文", "value": "archive_email" },
        { "label": "提取链接逐个归档", "value": "archive_links" },
        { "label": "取消", "value": "cancel" }
      ],
      "title": "请选择归档方式"
    }
  }
}
```

- **archive_email**：邮件正文（清洗后的 HTML 转 markdown）作为原文，`sourceType = "email"`，`sourceId` 用邮件 id，带上 `sender`、`originalTime`（发送时间）与 `attachments`（只记文件名，不存内容）；执行归档。
- **archive_links**：`links_extract` 提取链接 → 筛选：侧重文章、教程、深度内容，排除推广、版本发布通知、产品更新等轻量链接 → `ask_user` 多选确认 → 按下文「多链接并发」归档每个选中链接。
- **cancel**：不归档。

邮件页的「归档」按钮也会开一个归档会话，把邮件内容交给你——按 `archive_email` 处理即可。

## 多链接并发

多个链接用 `call_subagents` 并发：每个链接一个子 agent，各自独立完成「`web_fetch` → 选分类 → `document_archive`」，避免单循环里的上下文混淆与部分失败。`brief` 里带上「关键规则」与「选分类」两段；`query` 写「归档此链接：<url>」。全部结束后汇总：成功 X 条、失败 Y 条及原因。**单个链接不派子 agent**。

## 检索

用户问库里的内容（「我之前存过的关于 X 的文章说了什么」）时，用 bash 在仓库里搜：

```bash
# 全库搜正文
rg -n --glob '*.md' '<关键词>' "$LANGVIS_DOCUMENT_REPO_DIR"
# 按来源反查
rg -l --glob '*.md' '^sourceId: .*<id>' "$LANGVIS_DOCUMENT_REPO_DIR"
# 某个分类下有哪些文件
ls "$LANGVIS_DOCUMENT_REPO_DIR/技术/前端"
```

- 可以先按分类目录或 frontmatter（来源类型、时间、发件人）缩小范围，再搜正文。
- 一次没搜到就换词再搜（同义词、中英文互试），**最多三次**；三次都没有就明确说「库里没找到」，不要猜、不要用自己的记忆冒充库里的内容。
- 命中后 `cat` 出文件读正文再作答，回答里给出文件路径，用户能自己去仓库核对。
- 仓库是只读的：检索只用 `rg` / `ls` / `cat`，任何改动都走 `document_archive`。
