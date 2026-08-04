# pi-mem 使用指南

pi-mem 是为 pi 开发的跨会话记忆扩展（源自 [claude-mem](https://github.com/thedotmack/claude-mem) 的核心设计），零 npm 依赖。

## 功能简介

由 5 个环节构成：

| 环节 | 说明 |
|------|------|
| 📝 **观察记录** | 每次工具调用（参数+输出摘要）自动存入 SQLite，按项目隔离，毫秒级无感 |
| 🧠 **会话总结** | 每轮对话结束后由 LLM 增量总结（做了什么/学到了什么/下一步），总结后自动清理原始观察 |
| 💉 **上下文注入** | 每次发消息时自动注入最近 5 个会话总结 + 与当前问题相关的历史观察（~1-2KB） |
| 🔍 **记忆搜索** | LLM 可自主调用 `mem_search` 工具；也可以手动 `/mem search` |
| 🌐 **Web 前端** | `/mem web` 打开本地网页，浏览/搜索/时间线/项目/设置/日志，并可管理 pi agent 会话记录（预览、复制恢复/删除命令） |

**核心价值**：换会话、隔天继续，pi 依然"记得"这个项目之前做过什么、决定过什么。

## 安装方法

### 首次安装

将 `src/` 下的 `.ts` 文件复制到 pi 全局扩展目录，并构建/拷贝 `ui/` 前端：

```bash
# Windows
Copy-Item "E:/Desk/dev/pi-mem/src/*.ts" "$env:USERPROFILE/.pi/agent/extensions/pi-mem/"
# ui 前端（需要 Node >= 18，构建产物 bundle.js 会被拷贝，运行期零依赖）
cd ui; npm install; npm run build; cd ..
Copy-Item "E:/Desk/dev/pi-mem/ui" "$env:USERPROFILE/.pi/agent/extensions/pi-mem/" -Recurse

# Linux/macOS
mkdir -p ~/.pi/agent/extensions/pi-mem
cp src/*.ts ~/.pi/agent/extensions/pi-mem/
cd ui && npm install && npm run build && cd ..
cp -r ui ~/.pi/agent/extensions/pi-mem/
```

然后在 pi 中执行 `/reload` 热加载。

**运行期零依赖**：`ui/` 只在构建时需要 npm（react/esbuild），构建产物 `bundle.js` 直接随扩展运行，pi 会话内不需要 `npm install`（Node 内置 sqlite，Node >= 23.6）。

> `ui/` 目录含 `package.json` 但**不含 `pi` 字段**，pi 的扩展发现机制不会把它当作扩展加载，安全。

### 更新（源码变更后）

```bash
# 同步源码到安装目录，然后 /reload
Copy-Item "E:/Desk/dev/pi-mem/src/*.ts" "$env:USERPROFILE/.pi/agent/extensions/pi-mem/"
```

> 注意：安装副本是**复制**关系，不是链接。修改源码后需手动同步。`ui/` 源码变更后需重新 `npm run build` 并拷贝 `ui/bundle.js`（web 服务器每次请求实时读盘，无需重启即可看到新构建）。

### 快速试用（不安装）

```bash
pi -e ./src/index.ts
```

## 使用方法

### ① 命令（在 pi 对话框输入）

| 命令 | 功能 |
|------|------|
| `/mem search <关键词>` | 手动搜索历史记忆（FTS5 全文搜索，2-4 个关键词效果最好） |
| `/mem status` | 查看记忆库状态（总结数量、库大小） |
| `/mem clear` | 清空当前项目的记忆（二次确认） |
| `/mem clear all` | 清空所有项目的记忆 |
| `/mem disable` / `/mem enable` | 开关"自动注入"（搜索工具仍可用） |
| `/mem web` | 启动 Web 前端（本地网页）并自动打开浏览器 |
| `/mem web off` | 停止 Web 前端 |

### ② 自动行为（无需操作）

- **注入**：每次发消息自动带上前情提要；不想要可在 `settings.json` 设 `"enabled": false`
- **总结**：每轮对话结束自动总结（不阻塞继续输入）
- **搜索**：当任务涉及历史（"上次怎么改的"、"之前决定过什么"），LLM 会自己调 `mem_search`

### ③ 配置（`~/.pi-mem/settings.json`）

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
| `summaryModel` | `""` | 总结用模型；空 = 当前会话模型；可指定如 `"deepseek/deepseek-v4-flash"` 省钱 |
| `maxSummariesInjected` | `5` | 每次注入的会话总结条数 |
| `maxObservationsInjected` | `5` | 每次注入的相关观察条数 |
| `enabled` | `true` | 注入开关 |
| `webPort` | `37702` | Web 前端端口（claude-mem 占用了 37701） |
| `webEnabled` | `false` | 设为 `true` 时每个 pi 会话自动启动 Web 前端（`/mem web` 不受此开关影响） |

### ④ Web 前端（web UI）

在本地起一个进程内 HTTP 服务（随 pi 会话启停），用浏览器浏览/搜索记忆、管理会话，仿 claude-mem 的 `localhost:37701` 前端。

- 使用：pi 里输入 `/mem web` → 自动打开浏览器 `http://127.0.0.1:<webPort>/?session=<token>`；`/mem web off` 停止。
- 端口：默认 `37702`（`webPort` 或环境变量 `PI_MEM_WEB_PORT` 覆盖）；端口被占用时自动回退到随机端口。
- 安全：只监听 `127.0.0.1`，URL 带随机 `?session=` token，所有路由（页面/bundle.js/API/SSE）均校验；token 每次启动变化，旧页面刷新后返回 403，需重新 `/mem web`。
- 注意：**原始观察在每次总结后会被自动清理**，所以 Activity 只显示"当前未总结的近期活动"；持久历史在 **Summaries / Timeline** 页。

**顶部栏**：连接指示灯（绿 = SSE 在线，灰 = 断开自动重连）· 项目下拉框（`all projects` 或具体项目，作用于 Summaries / Search / Timeline / Sessions / Activity）· 当前端口。

**页签**：`Activity` · `Summaries` · `Sessions` · `Search` · `Timeline` · `Projects` · `Settings` · `Logs`

#### Activity（实时活动流）

实时展示**当前会话内尚未总结**的工具调用观察与最新会话总结（SSE 推送，无需刷新）。原始观察在每次总结后自动清理，所以这里只显示近期未总结的活动；持久历史在 Summaries / Timeline 页。错误观察红色徽标；断线自动重连。**典型用法**：开着此页跑工具操作，观察 pi 正在做什么。

#### Summaries（会话总结）

分页卡片展示**持久的历史总结**（每页 20 条）——记忆的"正文"。卡片标题 = 用户请求摘要（时间 · 项目 · 模型）；点击展开查看四字段：`investigated` 调研了什么 / `learned` 关键事实与决定 / `completed` 完成了什么 / `next_steps` 下一步。展开底部有 **Copy delete cmd**：复制精确删除该条总结的命令（`sqlite3 ... DELETE FROM sessions WHERE id=<id>`，FTS 索引由触发器同步清理），终端执行后该记忆从 Summaries / 搜索 / 注入中消失。**典型用法**：隔天回来快速回顾项目进度。

#### Sessions（pi 会话管理）

管理 pi agent 的历史会话记录（读取 `~/.pi/agent/sessions/` 下的会话文件，**不涉及** pi-mem 记忆库）。

- 左栏：按项目（工作目录）分组的会话列表，组内时间倒序；每条显示时间、首条用户消息摘要、消息数、文件大小；当前会话带 `current` 徽标；顶部项目下拉可过滤。
- 右栏：点击会话分栏预览 —— 用户消息、AI 回复（附模型名）、工具调用与结果（折叠单行）。
- 操作（只复制命令，不直接执行）：
  - **Copy resume cmd**：复制 `pi --session '<文件路径>'`，终端执行即可恢复该会话。
  - **Copy delete cmd**：复制删除命令，**同时清理记忆库** —— 先删会话文件（有 `trash` 则用 `trash`，否则 `rm`），再经 `sqlite3` 删除 `mem.db` 中该会话的总结与观察（FTS 自动同步），"删会话即痕迹消失"；无 `sqlite3` CLI 时退化为仅删文件（记忆保留）。
- 排除 `subagent/` 子目录；损坏的会话文件自动跳过。

#### Search（全文搜索）

基于 SQLite FTS5，同时覆盖观察与总结。结果按 BM25 相关度排序，每条带类型徽标、时间、匹配文本、项目；顶部项目下拉可限定范围（默认全部）。**技巧**：用 2-4 个具体名词效果最好（"auth token" 远强于 "那个东西怎么修的"）。

#### Timeline（时间线）

合并的**时间倒序**信息流：会话总结 + 近期观察（每页 30 条）。观察会被总结清理，时间线上持久的记录是会话总结。

#### Projects（项目）

各项目记忆统计表（项目名 = git 根目录名；Observations = 未总结观察数；Summaries = 总结数）。记忆按项目隔离——项目 A 的记忆不会污染项目 B。

#### Settings（设置）

可视化编辑 `~/.pi-mem/settings.json`（enabled / webEnabled / summaryModel / maxSummariesInjected / maxObservationsInjected / webPort），点 Save 保存；保存 `webPort` 后需 `/mem web off` 再 `/mem web` 重启生效。

#### Logs（日志）

滚动查看 `~/.pi-mem/logs/pi-mem.log` 末尾 300 行；Refresh 手动刷新，auto-refresh 2s 自动刷新。

**常见问题**：

| 现象 | 原因与处理 |
|------|-----------|
| 页面 403 "Invalid session" | token 失效（服务重启过）。回到 pi 重新 `/mem web` |
| Activity 是空的 | 观察已被总结清理，属正常。看 Summaries / Timeline / Search |
| 页面提示 bundle.js 404 | `ui/` 未构建或未拷贝。`cd ui && npm install && npm run build`，重启 pi |
| 端口被占 | 自动回退随机端口；或设 `webPort` / `PI_MEM_WEB_PORT` |
| 关闭 pi 会话后页面打不开 | **预期行为**：服务随 pi 会话存活。重新开 pi + `/mem web` |

与 claude-mem 的差异：无 Prompts 页；进程内、仅 localhost、随 pi 会话结束而停止；端口默认 37702。

### ⑤ 记忆隔离规则

按项目（git 根目录名）隔离——项目 A 的记忆不会污染项目 B。

## 数据存储

| 路径 | 内容 |
|------|------|
| `~/.pi-mem/mem.db` | SQLite 记忆数据库（observations + sessions 表 + FTS5 全文索引） |
| `~/.pi-mem/settings.json` | 配置 |
| `~/.pi-mem/logs/pi-mem.log` | 运行日志 |
| `扩展目录/ui/bundle.js` | Web 前端构建产物（静态资源，随扩展分发） |

## 小提示

- 搜索用**具体名词**效果好："auth token" 比 "那个东西怎么修的" 强
- 不想留痕：`/mem clear` 一键清空
- 记忆数据都在本地 `~/.pi-mem/`，可随时删库重来

## 快速体验

开一个新会话（`/new`），问"我们之前在这个项目里做过什么"——pi 会从记忆里告诉你之前的开发历程。

## 开发与测试

运行测试（`node:test`，零依赖）：

```bash
node --test test.ts        # 17 个测试：store 数据访问 + server 路由/SSE + 会话管理
```

源码结构：

```
src/
├── index.ts      # 扩展入口：事件接线、mem_search 工具、/mem 命令（含 /mem web）
├── store.ts      # SQLite 存储层（node:sqlite + FTS5；分页/项目统计/时间线/插入返回行）
├── server.ts     # Web 前端 HTTP 服务（node:http + SSE + token 门控，零依赖）
├── sessions.ts   # pi agent 会话文件只读访问（列表摘要 + 预览解析，零依赖）
├── summarize.ts  # 增量会话总结（防并发、时间截点清理、失败重试）
├── inject.ts     # 上下文注入构建
├── search.ts     # FTS5 查询构建 + 结果格式化
├── llm.ts        # LLM 总结调用（默认当前模型，可配置覆盖）
├── config.ts     # 配置读取 + 日志（含 webPort/webEnabled）
└── test.ts       # node:test 回归测试（store + server）
ui/
├── index.html    # SPA 外壳（内联 CSS）
├── app.jsx       # React 应用（8 个 tab）
├── api.js        # fetch 封装（自动带 token）
├── sse.js        # EventSource 实时流 hook
└── bundle.js     # 构建产物（esbuild，提交随扩展分发）
```
