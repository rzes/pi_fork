# Pi Web Frontend

一个用于学习 Pi agent harness 运行逻辑的简易 Web 对话前端。直接复用 Pi 的 RPC 模式
（从源码通过 tsx 启动，无需 build），通过 SSE 把 Pi 的执行事件和发给 LLM 的完整提示词
实时推送到浏览器的日志面板。

## 快速开始

```bash
# 在 pi 仓库根目录
./pi-web.sh                       # 默认端口 8765，初始工作目录 = pi 仓库根
./pi-web.sh 8080                  # 自定义端口
./pi-web.sh 8080 /path/to/project # 自定义端口 + 初始工作目录
```

然后浏览器打开 `http://127.0.0.1:8765`。

需要一个已配置的 LLM provider（和正常使用 `pi` 一样）。例如：

```bash
ANTHROPIC_API_KEY=sk-ant-... ./pi-web.sh
```

## 功能

- **工作目录显示与切换**：顶部输入框显示当前 cwd，点击「切换」会重启 Pi 子进程到新目录。
- **对话**：像 `pi` 一样对话，支持中止。
- **新建对话**：在当前工作目录下新建会话。
- **日志面板**（右侧可折叠，三个标签页）：
  - **执行时间线**：harness 每一步——`agent_start` → `turn_start` →
    `tool_execution_start/end` → `message_start/update/end` → `turn_end` →
    `agent_end`，以及 `before_agent_start`（组装系统提示词）、`before_provider_request`
    （发给 LLM）、`after_provider_response`（HTTP 响应）。
  - **LLM 提示词**：每次发给模型的完整内容，可展开查看：
    - `before_agent_start`：完整系统提示词 + 用户输入
    - `context`：转换前的内部消息历史（`AgentMessage[]`）
    - `before_provider_request`：发给 provider 的完整请求体（OpenAI / Anthropic 格式）
  - **原始事件**：所有后端事件的 JSON 原文。

## 架构

```
浏览器 (index.html + app.js)
  │  SSE  GET /sse/events                 server → browser
  │  POST /api/prompt /api/new-session …   browser → server
  ▼
web/server.mjs  (Node.js, 零依赖)
  │  JSONL over stdio                      server ↔ pi
  │  spawn: tsx …/cli.ts --mode rpc --extension web/extensions/web-logger.ts
  ▼
Pi RPC 子进程
  └─ web-logger 扩展 → POST /api/extension-event   (LLM payload 回传)
```

关键点：

- **不修改 Pi 任何核心代码**。所有可观测性通过 `web/extensions/web-logger.ts` 这个 Pi
  扩展实现，用 `--extension` 参数加载，**不会污染目标项目的 `.pi/extensions`**。
- RPC 事件流（`AgentSessionEvent`）覆盖 harness 的工具调用、消息流；扩展补充 RPC 流不
  暴露的 LLM 请求细节（系统提示词、provider payload）。
- 工作目录切换 = 重启 RPC 子进程（Pi 单进程的 cwd 在启动时固定）。

## 文件结构

```
pi-web.sh                       启动脚本（类似 pi-test.sh）
web/
├── server.mjs                  后端：HTTP + SSE + RPC 桥接
├── extensions/
│   └── web-logger.ts           Pi 扩展：捕获 LLM payload
└── public/
    ├── index.html
    ├── app.js                  前端逻辑
    └── style.css
```

## 故障排查

**Pi 进程启动失败 / `EPERM mkdir ...trust.json.lock`**

Pi 需要写入 `~/.pi/agent/`（存放 auth、settings、trust、sessions）。如果你的环境无法写
该目录，把 agent 配置目录指向任意可写位置即可：

```bash
PI_CODING_AGENT_DIR=./.pi-web-agent ./pi-web.sh
```

首次使用时把已有的 `~/.pi/agent/auth.json` 和 `settings.json` 复制过去（或在 Pi 交互模式
里重新配置 provider）。

**日志面板没有「LLM 提示词」标签内容**

说明 `web-logger` 扩展没被加载或无法回传。检查：
- 启动脚本是否传了 `--extension web/extensions/web-logger.ts`（`pi-web.sh` 默认已传）。
- 扩展通过 `PI_WEB_PORT` 环境变量回传给后端，由 `server.mjs` 自动设置，无需手动配置。

**切换工作目录后对话历史消失**

这是预期行为：切换 cwd 会重启 Pi 子进程，新目录使用独立的会话。旧会话仍保存在磁盘
（`~/.pi/agent/sessions/` 下），可用 `pi` 交互模式的会话选择器恢复。

## 关于学习 Pi 运行逻辑

建议结合源码阅读日志面板的输出：

| 日志面板内容 | 对应源码 |
|---|---|
| `before_agent_start` (系统提示词) | `packages/coding-agent/src/core/system-prompt.ts` |
| `context` (内部消息) | `packages/agent/src/harness/messages.ts` `convertToLlm` |
| `before_provider_request` (provider 请求) | `packages/agent/src/agent-loop.ts` `streamAssistantResponse` |
| `tool_execution_start/end` | `packages/agent/src/agent-loop.ts` `executeToolCalls` |
| `turn_start/turn_end` | `packages/agent/src/agent-loop.ts` `runLoop` |
| 整体 agent 生命周期 | `packages/agent/src/agent.ts` `Agent` |
| 会话管理 | `packages/coding-agent/src/core/agent-session.ts` |
