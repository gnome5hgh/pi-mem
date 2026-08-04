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
| `/mem status` | 查看记忆库状态（观察/总结数量、库大小） |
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

在本地起一个进程内 HTTP 服务（随 pi 会话启停），用浏览器浏览/搜索记忆，仿 claude-mem 的 `localhost:37701` 前端：

- 使用：pi 里输入 `/mem web` → 自动打开浏览器 `http://127.0.0.1:<webPort>/?session=<token>`；`/mem web off` 停止。
- 端口：默认 `37702`（`webPort` 或环境变量 `PI_MEM_WEB_PORT` 覆盖）；端口被占用时自动回退到随机端口。
- 页面：**Activity**（实时 SSE 流）、**Observations**、**Summaries**、**Sessions**（pi 会话管理：按项目分组、分栏预览、复制恢复/删除命令）、**Search**、**Timeline**、**Projects**、**Settings**、**Logs**。
- 安全：只监听 `127.0.0.1`，URL 带随机 `?session=` token，所有路由校验。
- 注意：**原始观察在每次总结后会被自动清理**，所以 Activity 只显示"当前未总结的近期活动"；持久历史在 **Summaries / Timeline** 页。
- 与 claude-mem 的差异：无 Prompts 页（pi-mem 没有 prompts 表）；进程内、仅 localhost、随 pi 会话结束而停止；端口默认 37702。

> 📖 各页面逐条使用说明见 [WEB_UI.md](WEB_UI.md)。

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
node --test test.ts        # 15 个测试：store 数据访问 + server 路由/SSE + 会话管理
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
├── app.jsx       # React 应用（9 个 tab）
├── api.js        # fetch 封装（自动带 token）
├── sse.js        # EventSource 实时流 hook
└── bundle.js     # 构建产物（esbuild，提交随扩展分发）
```
