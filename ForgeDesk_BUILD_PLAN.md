# ForgeDesk 搭建与开发实施文档

> 版本：v1.1  
> 日期：2026-12-12  
> 项目代号：ForgeDesk  
> 产品定位：Windows 优先的本地 AI 编程工作台  
> 首期集成：OpenAI Codex CLI、Anthropic Claude Code CLI

---

## 1. 项目概述

### 1.1 项目目标

ForgeDesk 是一个本地优先（Local-first）的桌面 AI 编程工作台。它通过统一的桌面界面管理多个命令行 Agent，包括 Codex CLI 和 Claude Code CLI，同时保留各 CLI 自己的认证、模型配置、会话语义和权限机制。

ForgeDesk 不重新实现 Agent，也不自行代理模型 API。它负责：

- 管理项目、工作目录和 Git 状态。
- 启动、连接、停止和恢复 CLI 会话。
- 将不同 CLI 的事件转换为统一 UI 事件。
- 展示消息、工具执行、审批请求、任务状态和文件变更。
- 管理本地会话索引、运行状态和应用设置。
- 提供原生终端作为结构化交互之外的补充入口。

### 1.2 产品原则

1. **CLI 优先**：调用用户已安装的官方 CLI，不复制其 Agent 能力。
2. **协议优先**：优先使用官方结构化协议，不解析彩色终端文本作为主要数据源。
3. **数据归属清晰**：CLI 原生会话数据由 CLI 管理；ForgeDesk 只保存索引和 UI 元数据。
4. **本地优先**：项目文件、数据库和进程默认留在用户本机。
5. **权限透明**：不暗中扩大 CLI 权限，不默认启用绕过审批的模式。
6. **可恢复**：应用崩溃、进程退出、连接断开后，能够识别真实状态并安全恢复。
7. **适配器隔离**：Codex、Claude 和未来的 Agent 通过独立 Adapter 接入。

### 1.3 首期范围

**首期必须完成（MVP）**

- Windows 桌面安装与启动。
- Codex CLI 自动检测、版本检测和 App Server 接入。
- Claude Code CLI 自动检测、版本检测和结构化输出接入。
- 项目目录管理。
- 多会话列表、创建、恢复和删除。
- 流式消息展示。
- 工具调用展示；Codex 应用内审批；Claude 审批视能力而定，未验证时使用原生终端。
- 停止任务、异常状态提示。
- 内置终端。
- SQLite 持久化。
- 基础设置页和日志诊断。

**首期暂不做**

- 自建模型 API 网关或中转站。
- 自行实现模型鉴权。
- 自动修改用户现有 CLI 配置。
- 多 Agent 自动协商和复杂工作流。
- 云端同步、账号体系和团队协作。
- 自动执行高风险命令或自动批准所有操作。

---

## 2. 技术选型

| 层级 | 技术 | 说明 |
|---|---|---|
| 桌面容器 | Electron | Windows 优先，Node 子进程和 PTY 生态成熟 |
| 前端 | React + TypeScript | 页面与交互 |
| 构建工具 | Vite + electron-vite | 分开构建 Main、Preload 和 Renderer |
| UI | Tailwind CSS + shadcn/ui | 统一组件和主题 |
| 状态管理 | Zustand | 项目、会话、任务和设置状态 |
| 数据库 | SQLite + better-sqlite3 | 由主进程管理项目、会话索引、运行记录和设置 |
| 数据访问 | 显式 SQL + 版本化迁移 | 首版不引入 ORM；有实际需求再评估 Drizzle |
| 终端 | xterm.js + node-pty | 原生 CLI 交互终端 |
| 进程管理 | Node.js child_process | App Server 和 CLI 进程 |
| 日志 | electron-log | 主进程日志和诊断；不记录 CLI 原始输出、环境变量及认证信息 |
| 测试 | Vitest + Playwright | 单元测试和 UI 测试 |
| 打包 | electron-builder | Windows 安装包和 portable 包 |

### 2.1 为什么首选 Electron

本项目的核心难点不是普通 UI，而是长期运行的 CLI 子进程、标准输入输出、PTY、进程退出检测和恢复。Electron 的 Node.js 运行时和生态更适合第一版快速落地。

Tauri 可以作为未来备选，但不建议在 MVP 阶段同时维护两套桌面技术栈。

### 2.2 安全边界

- Electron `nodeIntegration` 必须关闭。
- `contextIsolation` 必须开启。
- Renderer 不得直接访问 Node API。
- Renderer 通过 Preload 暴露的窄接口调用主进程。
- IPC 每个方法都要校验参数、调用权限及来源；只接受预期窗口的主 frame，不暴露通用 IPC 转发。
- 不允许 Renderer 任意执行 shell 命令。
- API Key、令牌和环境变量不得写入普通日志。
- 本地服务默认只监听 loopback，不暴露到局域网。

---

## 3. 总体架构

```text
┌──────────────────────────────────────────────────────────┐
│                     ForgeDesk Renderer                    │
│  React UI / Project / Sessions / Chat / Terminal / Diff  │
└───────────────────────────┬──────────────────────────────┘
                            │ typed IPC
┌───────────────────────────▼──────────────────────────────┐
│                     Electron Preload                     │
│                 最小化、安全的 API 桥接                    │
└───────────────────────────┬──────────────────────────────┘
                            │
┌───────────────────────────▼──────────────────────────────┐
│                    Electron Main Process                 │
│                                                          │
│  ProjectService   SessionService   RecoveryService       │
│  AgentManager     EventNormalizer  ConfigService         │
│  ProcessManager   PtyManager       DatabaseService       │
└───────────────┬───────────────────────────┬──────────────┘
                │                           │
       ┌────────▼────────┐         ┌────────▼────────┐
       │  CodexAdapter   │         │ ClaudeAdapter   │
       │  app-server     │         │ CLI JSON stream │
       │  JSON-RPC/JSONL │         │ print/stream    │
       └────────┬────────┘         └────────┬────────┘
                │                           │
          codex CLI                    claude CLI
                │                           │
       ┌────────▼───────────────────────────▼────────┐
       │       用户本机项目目录 / Git / 工具链          │
       └─────────────────────────────────────────────┘

             SQLite：应用索引、元数据、运行记录
             xterm.js + node-pty：独立终端通道
```

### 3.1 核心模块职责

| 模块 | 职责 |
|---|---|
| AgentManager | 根据 Agent 类型创建和管理 Adapter |
| BaseAdapter | 定义统一的 Agent 生命周期接口 |
| CodexAdapter | 管理 `codex app-server` JSON-RPC 连接 |
| ClaudeAdapter | 管理 Claude Code CLI 结构化输出和会话 |
| ProcessManager | 启动、停止、监控子进程 |
| PtyManager | 管理独立终端会话 |
| EventNormalizer | 把各 CLI 原生事件转换成统一事件 |
| ProjectService | 项目目录、项目配置和 Git 信息 |
| SessionService | 会话索引、恢复、删除和列表 |
| RecoveryService | 应用重启后的进程与会话状态核对 |
| ConfigService | 应用配置、CLI 路径和环境配置 |
| DatabaseService | SQLite 初始化、迁移和事务 |

---

## 4. Agent 统一接口

不同 CLI 的能力并不完全一致。统一接口只抽象共同能力，不能为了接口整齐而丢失原生能力。

建议定义：

```ts
type AgentType = "codex" | "claude";

type AgentStatus =
  | "idle"
  | "starting"
  | "running"
  | "waiting_approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "unknown";

interface AgentSession {
  id: string;                 // ForgeDesk 内部 ID
  agentType: AgentType;
  nativeSessionId?: string;   // CLI 原生 Thread/Session ID
  projectId: string;
  cwd: string;
  status: AgentStatus;
  createdAt: number;
  updatedAt: number;
}

interface AgentAdapter {
  detect(): Promise<AgentInstallation>;
  startSession(options: StartSessionOptions): Promise<AgentSession>;
  resumeSession(options: ResumeSessionOptions): Promise<AgentSession>;
  sendMessage(sessionId: string, text: string): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  getStatus(sessionId: string): Promise<AgentStatus>;
  dispose(sessionId: string): Promise<void>;
  onEvent(callback: (event: AgentEvent) => void): () => void;
}
```

具体 Adapter 可以额外暴露原生能力，例如 Codex 的审批决策、线程分叉，或 Claude 的会话分叉。不要把所有原生参数塞进一个含糊的 `any` 字段。

---

## 5. Codex CLI 接入方案

### 5.1 首选方式：Codex App Server

Codex App Server 是 Codex 面向富客户端集成的接口。首选通过本地子进程启动：

```powershell
codex app-server --listen stdio://
```

实际集成前，必须在目标 Codex CLI 版本上验证命令参数和协议版本。

主进程通过子进程的 stdin/stdout 与 App Server 通信，协议为 JSON-RPC 2.0 风格的 JSONL 消息。stderr 单独用于诊断日志，不得混入协议解析流。

### 5.2 连接生命周期

1. 启动 `codex app-server`。
2. 创建 stdin/stdout/stderr 管道。
3. 逐行读取 stdout，解析 JSON 消息。
4. 发送 `initialize` 请求，提供 ForgeDesk 客户端名称和版本。
5. 收到初始化响应后发送 `initialized` 通知。
6. 使用 `thread/start` 创建会话。
7. 使用 `turn/start` 发送用户任务。
8. 持续处理通知和服务端请求。
9. 使用 `turn/interrupt` 中断执行。
10. 使用 `thread/resume` 恢复已保存的 Thread。

### 5.3 必须支持的事件

至少处理：

- `thread/started`
- `turn/started`
- `turn/completed`
- `item/started`
- `item/completed`
- `item/agentMessage/delta`
- 命令执行进度
- 文件变更和 Diff 相关事件
- 审批请求
- 服务端错误通知

不要假设所有事件都按固定顺序到达。应按 `threadId`、`turnId`、`itemId` 维护事件上下文。

### 5.4 审批处理

App Server 可能向客户端发起服务端请求，要求用户批准命令执行或文件变更。

ForgeDesk 应：

- 在 UI 中显示命令、工作目录、风险信息和请求来源。
- 提供批准、拒绝和取消选项。
- 将用户选择按原生协议回复给 App Server。
- 将审批请求关联到正确的 Thread、Turn 和 Item。
- 未收到用户选择前，不应假设请求已经批准。

不要在第一版默认使用绕过审批的配置。

### 5.5 版本兼容

- 启动时记录 Codex CLI 版本。
- 协议消息解析采用可选字段策略。
- 对未知事件保留诊断日志，不应直接导致整个客户端崩溃。
- 将协议类型与 Adapter 实现分离。
- 提供协议能力探测和兼容性测试。
- 不要把某个模型 ID 写死在应用中。

官方参考：
- https://learn.chatgpt.com/docs/app-server
- https://github.com/openai/codex

---

## 6. Claude Code CLI 接入方案

### 6.1 首选方式：结构化 Print 模式

Claude Code CLI 支持程序化调用和结构化输出。第一版可以通过 `child_process.spawn` 启动 CLI，使用 Print 模式和流式 JSON 输出。

命令形式需要以本机安装版本的 `claude --help` 为准，概念示例：

```powershell
claude -p "分析当前项目结构" --output-format stream-json
```

应先通过实际测试确认所安装版本的参数组合、输入方式和输出事件格式，再将参数封装到 ClaudeAdapter。

### 6.2 会话恢复

Claude Code 将会话历史保存在本地。ForgeDesk 应保存 CLI 返回的原生 session ID，并通过 CLI 支持的 `--resume` 或 `--continue` 能力恢复会话。

不要自己修改 Claude 的 JSONL 历史文件，也不要将 ForgeDesk 内部 ID 当成 Claude 原生 session ID。

### 6.3 事件处理

根据实际 CLI 输出版本解析：

- system/init 类事件
- assistant 消息及内容增量
- tool_use / 工具调用
- tool_result / 工具结果
- result / 最终结果
- 错误和退出状态

必须保留原始事件样本用于协议适配测试。Claude 的结构化事件与 Codex App Server 事件并不相同，不要假设字段一一对应。

### 6.4 原生终端模式

结构化模式无法覆盖所有交互场景。ForgeDesk 还应提供独立的 PTY 终端：

```text
ClaudeAdapter（结构化模式） -> child_process
TerminalService（交互模式） -> node-pty -> xterm.js
```

两种模式应明确区分。不能把一个正在运行的交互 TUI 进程当作结构化 JSON 会话来解析。适配器显式声明应用内审批能力；工具事件不等于审批请求。Claude 未经实际版本验证前不提供应用内批准/拒绝；需要交互审批的任务应由用户在原生终端发起，不自动放行或重发。

官方参考：
- https://code.claude.com/docs/en/cli-reference
- https://code.claude.com/docs/en/how-claude-code-works

---

## 7. 统一事件模型

建议统一为以下事件类型：

```ts
type AgentEvent =
  | { type: "session.started"; sessionId: string }
  | { type: "turn.started"; sessionId: string; turnId?: string }
  | { type: "message.delta"; sessionId: string; itemId?: string; text: string }
  | { type: "message.completed"; sessionId: string; itemId?: string; text?: string }
  | { type: "tool.started"; sessionId: string; toolId: string; name: string; input?: unknown }
  | { type: "tool.updated"; sessionId: string; toolId: string; output?: unknown }
  | { type: "tool.completed"; sessionId: string; toolId: string; output?: unknown }
  | { type: "approval.required"; sessionId: string; approvalId: string; details: unknown }
  | { type: "file.changed"; sessionId: string; path: string; changeType: string }
  | { type: "turn.completed"; sessionId: string; status: AgentStatus }
  | { type: "agent.error"; sessionId: string; message: string; code?: string };
```

设计要求：

- 所有事件都携带 ForgeDesk 内部 session ID。
- 原生 ID 有则保存，没有则不伪造。
- 原始事件可在调试模式下落日志。
- 消息增量需要合并，避免每个 token 都触发昂贵的数据库写入。
- 事件必须具备幂等处理策略，避免重连或重复通知造成重复消息。
- UI 展示层不得直接依赖某个 CLI 的原生 JSON 结构。

---

## 8. 会话与任务状态机

建议状态：

```text
IDLE
  |
  v
STARTING
  |
  v
RUNNING <----------------------+
  |                            |
  +--> WAITING_APPROVAL -------+
  |
  +--> COMPLETED
  +--> FAILED
  +--> CANCELLED
  +--> INTERRUPTED
  +--> UNKNOWN
```

### 8.1 状态规则

- `STARTING`：正在启动 CLI 或建立协议连接。
- `RUNNING`：Agent 正在处理任务。
- `WAITING_APPROVAL`：等待用户批准。
- `COMPLETED`：Agent 正常结束当前 Turn。
- `FAILED`：Agent 明确返回失败。
- `CANCELLED`：用户主动取消且收到确认。
- `INTERRUPTED`：进程或连接意外中断，尚未确认最终结果。
- `UNKNOWN`：无法可靠判断真实状态。

**重要：应用重启时，不允许把数据库中所有 RUNNING 直接改成 IDLE。** 首版承诺恢复原生会话历史并允许用户发起下一轮，不承诺重新连接崩溃前基于 stdio 的任务。PID 存活或历史可读都不代表旧连接可用；不得自动重发上一条请求。

RecoveryService 应核对：

1. 记录的子进程是否仍存在。
2. 子进程是否属于当前 ForgeDesk 实例。
3. 协议连接能否恢复。
4. 原生会话能否读取或恢复。
5. 最后一条事件是否为完成事件。
6. 项目目录是否仍然存在。

只有得到可靠证据后才能更新状态。证据不足时保留 `INTERRUPTED` 或 `UNKNOWN`，交给用户决定恢复、重新启动或删除。

### 8.2 进程标识

持久化 PID 时同时保存：

- PID
- 进程启动时间
- 可执行文件路径
- 启动参数摘要（敏感参数脱敏）
- 工作目录
- Agent 类型
- ForgeDesk 实例标识

Windows PID 可能被复用，不能仅凭 PID 判断进程仍然属于原任务。

---

## 9. SQLite 数据库设计

首期建议使用以下表：

### projects

| 字段 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | 内部项目 ID |
| name | TEXT | 项目名称 |
| path | TEXT UNIQUE | 绝对路径 |
| created_at | INTEGER | 创建时间 |
| updated_at | INTEGER | 更新时间 |

### sessions

| 字段 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | ForgeDesk 内部 ID |
| project_id | TEXT FK | 所属项目 |
| agent_type | TEXT | codex / claude |
| native_session_id | TEXT NULL | 原生 Thread/Session ID |
| title | TEXT | 会话标题 |
| cwd | TEXT | 工作目录 |
| status | TEXT | 当前状态 |
| created_at | INTEGER | 创建时间 |
| updated_at | INTEGER | 更新时间 |

### executions

| 字段 | 类型 | 说明 |
|---|---|---|
| id | TEXT PK | 执行记录 ID |
| session_id | TEXT FK | 所属会话 |
| native_turn_id | TEXT NULL | 原生 Turn ID |
| status | TEXT | 执行状态 |
| pid | INTEGER NULL | 子进程 PID |
| process_started_at | INTEGER NULL | 进程启动时间 |
| started_at | INTEGER | 开始时间 |
| ended_at | INTEGER NULL | 结束时间 |
| exit_code | INTEGER NULL | 退出码 |

### app_settings

| 字段 | 类型 | 说明 |
|---|---|---|
| key | TEXT PK | 配置键 |
| value | TEXT | 配置值 |
| updated_at | INTEGER | 更新时间 |

### event_logs（可选）

保存必要的事件索引、错误摘要和诊断信息。不要默认永久保存所有完整工具输入输出，以免数据库膨胀或泄露敏感信息。

### 9.1 数据原则

- 数据库使用迁移机制，禁止随意删除重建。
- 会话记录和原生会话数据分开管理。
- 删除 ForgeDesk 会话索引，不应默认删除 CLI 原生会话。
- 对项目路径建立唯一约束。
- 对执行记录建立事务和状态更新规则。
- 定期清理过期诊断日志，但不擅自清理用户会话。

---

## 10. UI 页面规划

### 10.1 主窗口

采用三栏式开发工作台：

```text
┌────────────────────────────────────────────────────────────┐
│ ForgeDesk       Project: xxx       Codex / Claude    Settings│
├─────────────┬────────────────────────────┬─────────────────┤
│ 项目列表     │ 会话与聊天                  │ 工作区面板       │
│             │                            │                 │
│ 项目 A       │ 用户消息                    │ 文件变更         │
│  ├ Codex 1   │ Agent 回复                  │ Git Diff        │
│  ├ Claude 1  │ 工具执行                    │ 文件树           │
│             │ 审批请求                    │ 运行状态         │
│ 项目 B       │                            │                 │
│             ├────────────────────────────┤                 │
│             │ 输入任务...                 │                 │
├─────────────┴────────────────────────────┴─────────────────┤
│ Terminal / Logs / Diagnostics                               │
└────────────────────────────────────────────────────────────┘
```

### 10.2 页面清单

1. **工作台**：项目、会话、消息、工具事件和工作区状态。
2. **项目管理**：添加目录、移除项目、打开文件夹、Git 状态。
3. **会话管理**：新建、恢复、重命名、删除。
4. **终端**：多终端标签页、工作目录、复制粘贴和进程退出状态。
5. **Diff**：查看工作区变更，不自动覆盖用户文件。
6. **设置**：CLI 路径、版本、主题、日志级别和默认工作目录。
7. **诊断**：环境检测、版本信息、进程状态、协议连接状态和日志导出。

### 10.3 交互要求

- Codex 和 Claude 用明显标识区分。
- 每个会话清晰展示 Agent、项目、模型（可获取时）和状态。
- 审批请求必须醒目，不能被普通消息淹没。
- 长任务提供停止按钮。
- 会话切换不能意外杀死后台任务。
- 关闭窗口时，明确区分隐藏到托盘、退出应用和终止任务。
- 窄窗口下允许折叠右侧工作区面板。

---

## 11. 项目目录结构

```text
ForgeDesk/
├─ package.json
├─ pnpm-lock.yaml
├─ electron-builder.yml
├─ tsconfig.json
├─ vite.config.ts
├─ src/
│  ├─ main/
│  │  ├─ index.ts
│  │  ├─ ipc/
│  │  │  ├─ project.ipc.ts
│  │  │  ├─ session.ipc.ts
│  │  │  ├─ terminal.ipc.ts
│  │  │  └─ settings.ipc.ts
│  │  ├─ agents/
│  │  │  ├─ AgentManager.ts
│  │  │  ├─ BaseAdapter.ts
│  │  │  ├─ CodexAdapter.ts
│  │  │  ├─ ClaudeAdapter.ts
│  │  │  └─ EventNormalizer.ts
│  │  ├─ process/
│  │  │  ├─ ProcessManager.ts
│  │  │  └─ PtyManager.ts
│  │  ├─ services/
│  │  │  ├─ ProjectService.ts
│  │  │  ├─ SessionService.ts
│  │  │  ├─ RecoveryService.ts
│  │  │  └─ ConfigService.ts
│  │  └─ database/
│  │     ├─ index.ts
│  │     ├─ schema.ts
│  │     └─ migrations/
│  ├─ preload/
│  │  └─ index.ts
│  ├─ renderer/
│  │  ├─ App.tsx
│  │  ├─ components/
│  │  ├─ pages/
│  │  ├─ stores/
│  │  ├─ hooks/
│  │  └─ styles/
│  └─ shared/
│     ├─ types/
│     ├─ events/
│     └─ constants/
├─ tests/
│  ├─ unit/
│  ├─ integration/
│  └─ fixtures/
└─ resources/
```

---

## 12. 开发环境搭建

### 12.1 前置条件

Windows 10/11 x64，安装：

- Node.js LTS
- pnpm
- Git
- Visual Studio Build Tools（仅在原生依赖需要编译时安装）
- Codex CLI
- Claude Code CLI

检查：

```powershell
node -v
npm -v
pnpm -v
git --version
codex --version
claude --version
```

CLI 未安装时，ForgeDesk 仍应允许启动，但对应 Agent 显示为未安装，不应阻止整个应用运行。

### 12.2 初始化项目

在现有工作区按锁文件安装依赖，不要重新生成或混用其他脚手架：

```powershell
pnpm install --frozen-lockfile
pnpm bootstrap:electron
pnpm dev
```

阶段 0 使用锁定依赖自带的 Windows x64 原生预编译产物。升级 Electron 或原生依赖时，重新测试 SQLite 与 PTY，不能以系统 Node 下的测试结果代替；没有匹配预编译产物时再评估原生重建。

### 12.3 开发命令建议

```json
{
  "scripts": {
    "dev": "启动开发环境",
    "build": "构建生产版本",
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "test:watch": "vitest",
    "dist:smoke": "构建 Windows x64 解包产物",
    "test:smoke": "对解包产物运行 Playwright 测试"
  }
}
```

阶段 0 已定义上述脚本；带签名的正式安装版和 Portable 发布命令在阶段 5 落地。

---

## 13. 分阶段开发计划

### 阶段 0：工程骨架

目标：

- Electron + React + TypeScript 启动。
- Preload 和 IPC 安全边界。
- SQLite 初始化和迁移。
- 基础窗口、主题和日志。
- CLI 检测页面；区分原生 `.exe` 和 npm 的 `.cmd` 启动器。只探测明确支持的入口，不把 `.cmd` 当原生可执行文件，也不全局启用 shell。

验收：

- Windows 本地可启动。
- Renderer 无法直接访问 Node。
- 数据库可以创建、升级和重新打开。
- CLI 不存在时页面仍正常运行。

### 阶段 1：Codex Adapter

目标：

- 启动 App Server。
- 完成 JSONL 消息解析。
- 完成 initialize 握手。
- 创建和恢复 Thread。
- 发送 Turn。
- 展示流式消息和工具事件。
- 支持审批和中断。

验收：

- 新建 Codex 会话。
- 发送任务并看到流式输出。
- 应用重启后能够恢复历史。
- 打包后的应用能完成批准、拒绝与中断；未批准的操作不会被客户端擅自放行。

实现与验收记录（2026-12-12）：

- 阶段 1 已实现。适配器使用本机 Codex CLI 0.174.0 生成的协议类型核对字段。Windows 解包版已验证真实握手、新建和空会话重启恢复；Codex 在首轮提交前可能不写入历史，只有存在明确的未提交证据才重新绑定空会话。
- 使用可控 JSONL 协议样本验证流式回复、命令输出和 Diff、仅本次审批、拒绝、中断以及应用重启后恢复有内容的历史。任务状态未知时不自动重发。只处理所支持的操作审批，沿用用户原生沙箱和配置。
- 待验收：在真实已登录 CLI 上提交模型任务，核对流式输出、原生审批及有内容的历史恢复；在干净 Windows 环境复验解包版。正式安装包仍不在本阶段范围。

### 阶段 2：Claude Adapter

目标：

- 检测 Claude CLI。
- 结构化输出解析。
- 新建、继续和恢复会话。
- 处理工具事件和最终结果。
- 兼容 CLI 版本差异。

验收：

- 能完成一次真实任务。
- 能正确显示消息和工具调用。
- 能恢复已有原生会话。
- CLI 退出或输出异常时应用不崩溃。

实现与验证记录（2026-12-13）：

- 对话页可切换 Codex 和 Claude，分别保留草稿和会话索引。Claude 首次运行前由应用确认工作目录信任，认证与配置仍由本机 CLI 管理。
- 使用 Print 模式和流式 JSON，并按 CLI 能力开启文本增量。保存原生会话 ID 并使用 `--resume` 续聊；历史预览只读，恢复失败不自动重发或新建。
- 只展示工具摘要。Claude 不提供应用内审批，需要交互审批时使用原生终端。中断终止本轮 CLI 进程，不撤销已执行操作，也不保证结束所有子进程。
- 本机 Claude Code `2.1.337` 已通过隔离配置的 loopback 冒烟，覆盖流式回复、重启后的历史预览与续聊和中断。真实账户任务、原生审批及干净 Windows 环境的验收仍待完成。

会话管理补充实现（2026-12-13）：

- 侧栏支持按标题和工作目录搜索、重命名与删除，Codex 和 Claude 分别管理。
- 确认删除后只移除 ForgeDesk 的会话索引与对应执行记录，不触碰 CLI 原生历史。此前归档的会话会重新显示在历史列表中。会话索引数据库位于 `%APPDATA%\forgedesk\forgedesk.sqlite3`；完整对话正文由对应 CLI 管理。

### 阶段 3：项目与多会话

目标：

- 项目列表和项目目录管理。
- 每个项目多个 Codex/Claude 会话。
- 会话搜索、重命名、删除。
- 项目 Git 状态。
- 后台任务状态显示。

验收：

- 多个项目之间切换不串目录。
- 会话不会错误关联到其他项目。
- 多个 Agent 会话可以独立运行。

### 阶段 4：终端、Diff 和恢复

目标：

- xterm.js + node-pty。
- 多终端标签页。
- Git Diff 展示。
- 应用重启后的进程核对。
- 异常退出诊断。

验收：

- 可运行 PowerShell。
- 可正常停止终端进程。
- Diff 不修改工作区文件。
- 进程状态无法确认时显示 UNKNOWN/INTERRUPTED，而不是假装任务已结束。

### 阶段 5：打包与发布

目标：

- Windows 安装版。
- Portable 版本。
- 应用数据目录管理。
- 自动更新机制（后续）。
- 日志导出和诊断报告。

验收：

- 干净 Windows 环境可安装。
- 不要求用户把 CLI 安装在固定目录。
- 用户数据不会因升级被覆盖。
- 卸载应用时明确告知用户数据保留策略。

---

## 14. 测试计划

### 单元测试

- JSONL 分片读取和粘包处理。
- JSON-RPC request/response 匹配。
- 事件归一化。
- 状态机合法转换。
- 数据库迁移。
- CLI 路径检测。
- 参数转义和环境变量脱敏。

### 集成测试

- Codex App Server 启动和握手。
- Codex Thread 创建、恢复和中断。
- Claude 结构化输出解析。
- Claude 会话恢复。
- 进程异常退出。
- stdout/stderr 分流。
- 数据库写入和重启恢复。

### 故障测试

- 用户关闭窗口。
- CLI 被任务管理器结束。
- 子进程启动失败。
- stdout 输出半截 JSON。
- CLI 升级导致事件字段变化。
- 项目目录被移动或删除。
- 数据库写入失败。
- 应用运行时电脑休眠或关机。

---

## 15. 安全和可靠性要求

1. 默认使用 CLI 自己的认证，不读取或复制不必要的令牌。
2. 不把 API Key、Cookie、Authorization Header 写入日志。
3. 不默认使用 `--dangerously-skip-permissions` 或类似绕过权限的参数。
4. 命令审批界面展示完整命令和工作目录。
5. 不通过拼接字符串构造 shell 命令；优先使用 `spawn(executable, args, { shell: false })`。
6. 对用户指定的 CLI 路径进行存在性和可执行性检查。
7. 进程终止要区分优雅中断和强制终止。
8. 不因 UI 关闭而默认杀掉所有 Agent 进程。
9. 数据库更新使用事务。
10. 事件处理失败时隔离错误，不影响其他会话。
11. 日志设置大小上限和轮转。
12. 远程调试端口默认关闭。
13. 对本地 IPC 请求校验来源和参数。
14. 任何自动恢复操作都不能猜测执行结果。

---

## 16. 未来扩展

适配器接口稳定后，可以增加：

- Gemini CLI
- 其他兼容 JSON/JSONL 的 Agent CLI
- MCP Server 管理
- Git Worktree 管理
- Agent 并行执行
- 一个 Agent 实现、另一个 Agent Review
- 任务模板和自动化流程
- Token 与成本统计（仅在 CLI 能可靠提供数据时）
- 插件系统

多 Agent 协作应放在基础会话和恢复机制稳定之后，不应作为 MVP 的前置条件。

---

## 17. 首版验收清单

- [ ] ForgeDesk 能在 Windows 启动。
- [ ] 自动检测 Codex CLI 和 Claude Code CLI。
- [ ] 能添加和管理多个项目目录。
- [ ] 能创建 Codex 会话并流式显示消息。
- [ ] 能恢复 Codex 原生 Thread。
- [ ] 能创建 Claude 会话并解析结构化输出。
- [ ] 能恢复 Claude 原生 Session。
- [ ] 两种 Agent 的会话相互隔离。
- [ ] 能展示工具调用，并在支持审批的适配器中提供应用内审批；Claude 未验证审批时仅保留原生终端交互。
- [ ] 能中断正在执行的任务。
- [ ] 能打开独立终端。
- [ ] 能展示 Git Diff。
- [ ] SQLite 保存项目、会话索引和执行记录。
- [ ] 应用重启后能正确识别未完成任务。
- [ ] 不会把未知状态误判为已完成。
- [ ] 日志不会泄露 API Key。
- [ ] 能生成 Windows 安装包和 Portable 包。

---

## 18. 给 AI 编程 Agent 的项目启动指令

将本文件放在项目根目录，命名为 `BUILD_PLAN.md`。然后在 Codex CLI 或 Claude Code CLI 中执行以下任务：

```text
请先完整阅读 BUILD_PLAN.md。

你现在负责实现 ForgeDesk，一个 Windows 优先的 Electron + React + TypeScript
本地 AI 编程工作台，首期接入 Codex CLI 和 Claude Code CLI。

执行要求：
1. 先检查当前目录和本机 Node、pnpm、Codex、Claude 环境。
2. 先输出实施计划和技术风险，不要一次性生成全部代码。
3. 按阶段 0 开始实现工程骨架。
4. 每完成一个模块都运行类型检查和测试。
5. 不要伪造 CLI 协议字段；先通过本机 CLI help 和官方文档确认。
6. 不要自行修改用户现有 Codex/Claude 认证配置。
7. 不要默认绕过 Agent 的权限审批。
8. 保持 Main、Preload、Renderer 的安全边界。
9. 每个阶段完成后汇报修改文件、运行命令、测试结果和未解决问题。
10. 未经确认，不要删除用户数据或覆盖已有项目文件。

第一阶段只完成工程骨架、数据库、IPC 安全边界、CLI 环境检测和 Windows 解包产物冒烟验证。
完成后等待验收，再进入 Codex Adapter。
```

---

## 19. 官方参考资料

- Codex App Server：<https://learn.chatgpt.com/docs/app-server>
- OpenAI Codex 源码：<https://github.com/openai/codex>
- Claude Code CLI Reference：<https://code.claude.com/docs/en/cli-reference>
- Claude Code 工作机制：<https://code.claude.com/docs/en/how-claude-code-works>
- Electron 安全指南：<https://www.electronjs.org/docs/latest/tutorial/security>
- Electron 官方文档：<https://www.electronjs.org/docs/latest/>
- React：<https://react.dev/>
- Vite：<https://vite.dev/>
- xterm.js：<https://xtermjs.org/>
- node-pty：<https://github.com/microsoft/node-pty>

> 文档中的命令和协议字段属于实施参考。正式开发时应以用户本机安装的 CLI 版本和官方最新文档为准，尤其要为结构化输出建立真实样本测试。
