# Sessions Manager 设计文档（pi-mem Web UI 新增 Sessions 页签）

日期：2026-08-04
状态：已获用户批准（2026-08-04）

## 目标

在 pi-mem Web UI 中新增 `Sessions` 页签，按项目（工作目录）分类展示 pi agent 的全部历史会话记录，支持：
- 预览会话内容（分栏交互）
- 复制恢复命令（`pi --session <path>`）
- 复制删除命令（`trash <path>` 或 `rm <path>`）

**明确不做**：按钮直接恢复、按钮直接删除、修改/分叉会话、导出。删除与恢复的执行权完全留给用户在自己的终端里操作。

## 数据来源

- 会话文件：`~/.pi/agent/sessions/--<path>--/<timestamp>_<uuid>.jsonl`（pi 官方存储格式，见 pi docs/session-format.md）
- 目录名 `<path>` 为工作目录，`/` → `-` 编码
- **不读写** pi-mem 自己的 mem.db，只读会话文件系统
- 排除 `subagent/` 子目录（子代理会话，非用户会话）

## 后端设计

### 新增 `sessions.ts`（独立模块，无 pi 运行时依赖，可独立测试）

```
listAgentSessions(opts: { sessionDir?: string; currentSessionFile?: string })
  → { projects: Array<{ path: string; name: string; sessions: SessionMeta[] }> }
```

- 扫描 `sessionDir`（默认 `~/.pi/agent/sessions/`），子目录 = 项目；每个目录内收 `*.jsonl`（排除 `subagent/`）
- 每个文件解析：
  - 首行 header（`{ type: "session", id, timestamp, cwd }`）：项目路径优先用 `header.cwd`，缺失时解码目录名（去首尾 `--`，`-` → `/`）
  - 摘要：首个 user 消息文本，截断 120 字符；无 user 消息则空
  - 消息数：非 header 行数
  - 大小：`statSync` 字节数
  - 时间戳：header.timestamp（ISO），缺失时用文件 mtime
  - 恢复命令：`pi --session <quoted-path>`（路径用单引号包裹，内部 `'` 转义为 `'\''`）
  - 删除命令：`trash <quoted-path>`（检测到 `trash` CLI 时）否则 `rm <quoted-path>`；**每次调用检测一次** `command -v trash`
  - `isCurrent`：`file === currentSessionFile`
- 排序：项目按 `path` 字典序；组内会话按时间戳倒序
- 健壮性：目录不存在 → 空列表；JSON 解析失败的坏文件 → 跳过该文件（不崩溃）；只读每个文件前 ~2 行（列表接口不得全量读大文件）

```
buildPreview(file: string) → { entries: PreviewEntry[] }
```

- 全量读取并解析 JSONL（预览按需调用）
- `PreviewEntry`：`{ role, timestamp, text?, model?, toolName?, args?, output? }`
  - `user`：content 字符串或 text 块拼接
  - `assistant`：text 块拼接 + `model`；`thinking` 块跳过；`toolCall` 块 → `{ role: "tool", toolName, args: JSON 摘要截断 200 }`
  - `toolResult`：→ `{ role: "tool-result", toolName, output: 文本截断 300 }`
  - `bashExecution`（role: "bashExecution"）：→ `{ role: "tool", toolName: "bash", args: command 截断 200 }`
  - 损坏行：跳过并记录；文件不存在 → 抛错（HTTP 404）
- 解析顺序：按文件行序（树结构无需重建——预览是线性浏览，够用）

### server.ts 新增路由（沿用 token 门控与错误处理）

| 路由 | 行为 |
|------|------|
| `GET /api/agent-sessions` | 返回 `{ ok: true, data: { projects: [...] } }`（listAgentSessions 结果） |
| `GET /api/agent-sessions/preview?file=<path>` | 返回 `{ ok: true, data: { file, entries } }`；文件不存在 → 404 |

- 会话目录路径：新增 `getAgentSessionsDir()` 到 config.ts（默认 `join(homedir(), ".pi", "agent", "sessions")`，支持环境变量 `PI_AGENT_SESSIONS_DIR` 覆盖，便于测试）
- `MemWebHandle` 增加 `setCurrentSessionFile(file: string | undefined)`：存储当前会话路径，供 listAgentSessions 标记 `isCurrent`

### index.ts 接线

- `session_start` 处理器中：`web?.setCurrentSessionFile(ctx.sessionManager.getSessionFile())`（session_start 覆盖 startup/new/resume/fork 全部切换场景）
- 其余不动

## 前端设计（ui/app.jsx）

- `TABS` 增加 `["sessions", "Sessions"]`（位于 Projects 之前）
- 新增 `SessionsTab` 组件，左右分栏：
  - **左栏**（~340px，可滚动）：项目分组标题（项目名 + 会话数）；组内会话条目：时间（本地化）+ 首条消息摘要（截断）+ `current` 徽标（isCurrent）；点击选中，选中高亮；加载失败显示 ErrorBanner
  - **右栏**：选中会话后请求 preview：
    - 顶部：会话文件路径（截断显示）+ 两个操作按钮
      - `Copy resume cmd` → 剪贴板写 `resumeCmd`，成功显示 `✓` 2 秒
      - `Copy delete cmd` → 剪贴板写 `deleteCmd`，成功显示 `✓` 2 秒
    - 正文：消息流，每条：时间戳（muted）+ 角色标签
      - user：普通文本块
      - assistant：文本块，附模型名（muted）
      - tool / tool-result：等宽字体单行 `[工具名] 摘要...`（muted 背景），截断
    - 空状态：未选中 → "Select a session to preview"
  - 数据获取：进入页签时拉 `GET /api/agent-sessions`；选中会话时拉 preview（切换会话时取消旧请求）
- 复制用 `navigator.clipboard.writeText`（localhost + 用户手势，权限 OK；失败时 fallback `document.execCommand("copy")` 提示手动复制）

## 测试

新增到 `test.ts`（node:test，零依赖）：
1. `listAgentSessions`：构造临时目录 + 假 .jsonl（header + user/assistant/toolResult 行）→ 断言项目分组、排序、摘要、消息数、命令生成（含引号包裹）、`isCurrent`
2. `listAgentSessions`：坏文件跳过、subagent 排除、空目录 → 空结果
3. `buildPreview`：解析 user/assistant/tool/tool-result/bashExecution 各角色、截断、损坏行跳过、文件不存在抛错
4. server 路由：两个新端点 token 门控、200 返回、preview 404

## 边界与错误处理

- 会话目录不存在 → 列表空、页面空状态
- 文件被并发写入/删除 → 读失败跳过（列表）或 404（预览）
- 路径参数注入：`file` 参数来自前端点击（仅本机 token 门控），仍校验 `path.basename` 安全性与存在性
- 大文件：预览接口按需全读（单个会话文件一般 < 5MB，可接受；列表接口绝不读全文）

## 变更文件清单

- 新增 `src/sessions.ts`（列表 + 预览 + 命令生成）
- `src/config.ts`：+`getAgentSessionsDir()`
- `src/server.ts`：+2 路由、+`setCurrentSessionFile`
- `src/index.ts`：session_start 接线
- `ui/app.jsx`：+SessionsTab、TABS 注册
- `test.ts`：+新测试
- `docs/README.md`、`docs/WEB_UI.md`：补 Sessions 页说明（界面保持英文，文档中文）
