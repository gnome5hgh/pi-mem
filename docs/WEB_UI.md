# pi-mem Web 前端使用文档

pi-mem 的本地网页界面（仿 claude-mem 的 `localhost:37701` 前端），用于用浏览器浏览、搜索、管理 pi 的跨会话记忆。服务**进程内**运行：随 pi 会话启动/停止，只监听 `127.0.0.1`，URL 带随机 `?session=` token 门控。

---

## 1. 快速开始

### 1.1 安装前提

- 扩展源码 + `ui/` 目录已就位（`server.ts` 与 `ui/bundle.js` 随扩展分发）。
- `ui/bundle.js` 已构建（若缺失：`cd ui && npm install && npm run build`，然后重启 pi 或 `/reload`）。

### 1.2 打开页面

在 pi 对话框输入：

```
/mem web
```

- 自动调用系统浏览器打开页面；若自动打开失败，会提示手动访问 URL。
- URL 形如：`http://127.0.0.1:37702/?session=<随机token>`

停止服务：

```
/mem web off
```

> **每次 `/mem web`（重新）启动都会生成新的随机 token**；token 变化后，旧页面会失效（刷新后返回 403），需重新打开。

### 1.3 常见入口

| 入口 | 说明 |
|------|------|
| `/mem web` | 启动并打开 Web 前端 |
| `/mem web off` | 停止 Web 前端 |
| `settings.json` → `webEnabled: true` | 每个 pi 会话自动启动（不自动开浏览器，仅监听端口） |
| `webPort` / `PI_MEM_WEB_PORT` | 端口配置（默认 37702） |

---

## 2. 页面总览

### 2.1 顶部栏

- **标题** `pi-mem`
- **连接指示灯**：绿点 = SSE 实时连接正常；灰点 = 断开（EventSource 会自动重连）
- **项目下拉框**：`all projects` 或某个具体项目。作用于 Observations / Summaries / Search / Timeline / Activity（实时流按项目过滤）
- **端口**：当前服务端口

### 2.2 页签

`Activity` · `Observations` · `Summaries` · `Search` · `Timeline` · `Sessions` · `Projects` · `Settings` · `Logs`

---

## 3. 各页面使用说明

### 3.1 Activity（实时活动流）

实时展示**当前会话内尚未总结**的工具调用观察与最新会话总结，由 SSE 推送，无需刷新。

- 顶部黄色横幅说明一个重要机制：**原始观察在每次总结后会被自动清理**，所以这里只显示近期未总结的活动；持久历史在 Summaries / Timeline 页。
- 每条记录：类型徽标（工具名 / `session`）、时间、内容、所属项目；错误观察徽标为红色。
- 连接中断时横幅会提示"disconnected — reconnecting…"，EventSource 自动重连。
- 页面刚打开且当前无实时事件时，会显示最近若干条总结作为兜底。

**典型用法**：开着此页跑几个工具操作，观察实时滚动——用于"看着 pi 正在做什么"。

### 3.2 Observations（观察记录）

分页表格展示**当前数据库中尚未被总结清理的**原始工具调用（每页 50 条）。

| 列 | 内容 |
|----|------|
| Time | 本地时间 |
| Tool | 工具名徽标（绿=成功，红=报错） |
| Args | 工具参数（JSON 摘要，截断至 2048 字节） |
| Output | 输出摘要（截断至 2048 字节） |
| Project | 所属项目 |

- 底部翻页：`‹ Prev` / `Next ›`，并显示 `当前页 / 总页数 · 总行数`。
- 顶部项目下拉可只看某个项目。

> 注意：这条数据**短命**——每轮对话总结完成后会被清空（转入 Summaries）。要看完整历史请用 Summaries / Timeline / Search。

### 3.3 Summaries（会话总结）

分页卡片展示**持久的历史总结**（每页 20 条），这是记忆的"正文"。

- 卡片标题 = `request`（用户请求摘要），右侧显示时间 · 项目 · 模型。
- **点击卡片头部展开**，查看四个字段：
  - `investigated` 调研了什么
  - `learned` 学到的关键事实/决定
  - `completed` 完成了什么
  - `next_steps` 下一步
- 底部还有该总结对应的 `sessionFile`。

**典型用法**：隔天回来，浏览 Summaries 快速回顾这个项目之前做到哪了。

### 3.4 Search（全文搜索）

基于 SQLite FTS5 的全文搜索，同时覆盖观察与总结。

- 输入关键词，回车或点 **Search**。
- 结果按相关度（BM25）排序，每条带类型徽标（`observation` / `session`）、时间、匹配文本、项目。
- 顶部项目下拉可限定搜索范围；默认搜索全部项目。

**搜索技巧**：
- 用 2-4 个**具体名词**效果最好："auth token" 远强于 "那个东西怎么修的"。
- 空关键词返回空结果。

### 3.5 Timeline（时间线）

合并的**时间倒序**信息流：会话总结 + 近期观察（每页 30 条）。

- 每行：类型徽标（session=蓝，observation=绿/红）、时间、内容、项目。
- 顶部横幅再次说明：观察会被总结清理，时间线上持久的记录是会话总结。
- 翻页：`‹ Prev` / `Next ›`（只显示页码，无总数）。

### 3.6 Sessions（pi 会话管理）

管理 pi agent 的历史会话记录（读取 `~/.pi/agent/sessions/` 下的会话文件，**不涉及** pi-mem 记忆库）。

- 左栏：按项目（工作目录）分组的会话列表，组内按时间倒序；每条显示时间、首条用户消息摘要、消息数、文件大小；当前正在使用的会话带 `current` 徽标。
- 右栏：点击会话后分栏预览内容 —— 用户消息、AI 回复（附模型名）、工具调用与结果（折叠为单行）。
- 操作（只复制命令，不直接执行）：
  - **Copy resume cmd**：复制 `pi --session '<文件路径>'` 到剪贴板，在终端执行即可恢复该会话。
  - **Copy delete cmd**：复制删除命令（检测到 `trash` CLI 时用 `trash`，否则 `rm`）到剪贴板。
- 排除 `subagent/` 子目录；损坏的会话文件自动跳过。

### 3.7 Projects（项目）

所有项目的记忆统计表：

| 列 | 内容 |
|----|------|
| Project | 项目名（git 根目录名） |
| Observations | 当前未总结的观察数 |
| Summaries | 历史总结数 |

记忆按项目隔离——项目 A 的记忆不会污染项目 B。

### 3.8 Settings（设置）

可视化编辑 `~/.pi-mem/settings.json`，点 **Save** 保存，成功后显示"Saved HH:MM:SS"，校验失败显示红色错误。

| 字段 | 说明 |
|------|------|
| enabled | 是否自动注入历史记忆（`/mem search` 工具仍可用） |
| webEnabled | 每个 pi 会话是否自动启动 Web 前端 |
| summaryModel | 总结用模型；留空 = 当前会话模型 |
| maxSummariesInjected | 每次注入的会话总结条数（0-50） |
| maxObservationsInjected | 每次注入的相关观察条数（0-50） |
| webPort | Web 前端端口（1024-65535） |

> 保存 `webPort` 后需重启服务才生效：`/mem web off` 再 `/mem web`。

### 3.9 Logs（日志）

滚动查看 `~/.pi-mem/logs/pi-mem.log` 末尾 300 行。

- **Refresh**：手动刷新。
- **auto-refresh 2s**：勾选后每 2 秒自动刷新（调试实时问题用）。

---

## 4. 配置

配置文件 `~/.pi-mem/settings.json`：

```json
{
  "summaryModel": "",
  "maxSummariesInjected": 5,
  "maxObservationsInjected": 5,
  "enabled": true,
  "webPort": 37702,
  "webEnabled": false
}
```

| 键 | 默认值 | 含义 |
|----|--------|------|
| `webPort` | `37702` | 前端端口。claude-mem 占用了 37701 |
| `webEnabled` | `false` | `true` 时每个 pi 会话自动启动前端（不自动开浏览器） |

端口优先级：环境变量 `PI_MEM_WEB_PORT` > `settings.json` 的 `webPort` > 默认 `37702`。

**端口被占用时**：会自动回退到随机端口（如多个 pi 会话同时运行时），实际 URL 会在 `/mem web` 的通知里给出。

---

## 5. 安全说明

- 只监听 `127.0.0.1`（localhost），不对外网暴露。
- 每个服务实例生成随机 `?session=<token>`，**所有路由**（页面、bundle.js、API、SSE）都校验该 token。
- token 每次启动变化，旧页面自动失效。
- 页面渲染全部走 JSX 自动转义，观察/总结内容即使含 `<script>` 也按纯文本显示，无 XSS 注入面。

---

## 6. 常见问题 / 限制

| 现象 | 原因与处理 |
|------|-----------|
| 页面 403 "Invalid session" | token 失效（服务重启过）。回到 pi 重新 `/mem web` |
| Activity / Observations 是空的 | 观察已被总结清理，属正常。看 Summaries / Timeline / Search |
| 页面提示 bundle.js 404 | `ui/` 未构建或未拷贝。`cd ui && npm install && npm run build`，重启 pi |
| 端口被占 | 自动回退随机端口；或设 `webPort` / `PI_MEM_WEB_PORT` |
| 换了个端口/URL | 服务重新启动过；以 `/mem web` 通知的 URL 为准 |
| 关闭 pi 会话后页面打不开 | **预期行为**：服务随 pi 会话存活。重新开 pi + `/mem web` |
| 保存 webPort 后不生效 | 需 `/mem web off` 再 `/mem web` 重启 |

**与 claude-mem 的差异**：无 Prompts 页（pi-mem 没有 prompts 表）；进程内、仅 localhost、随 pi 会话结束而停止；端口默认 37702。

---

## 7. 与命令行的配合

Web 前端是只读浏览/管理界面，日常操作仍可用 `/mem` 命令：

- `/mem search <关键词>` — 在终端里快速搜索
- `/mem status` — 记忆库状态
- `/mem clear` / `/mem clear all` — 清空记忆
- `/mem disable` / `/mem enable` — 注入开关
