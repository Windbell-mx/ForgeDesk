# ForgeDesk

Windows 优先的本地 Agent 工作台。当前为阶段 2：在同一对话页使用本机 Codex CLI 或 Claude Code CLI。两者支持流式输出、工具摘要、会话恢复和中断；只有 Codex 提供受支持操作的应用内审批。

ForgeDesk 的会话索引、标题、工作目录和状态保存在 `%APPDATA%\forgedesk\forgedesk.sqlite3`。Codex 与 Claude 的对话正文由各自 CLI 保存在本机原生历史中；移除 ForgeDesk 的会话索引不会删除 CLI 原生历史。

## 便携版更新

在「设置 → 软件更新」中查看当前版本、手动检查更新或关闭自动检测。默认在启动后和运行期间每 6 小时，通过系统代理设置读取 [官方 Releases 订阅源](https://github.com/Windbell-mx/ForgeDesk/releases.atom)。只在标题栏提示新版本，不会自动下载安装。下载后请按包内的 [更新说明](./更新说明.txt) 备份数据并替换程序目录。

发布时请让应用版本与 Release 标签一致，例如 `0.1.1` 对应 `v0.1.1`。检测会比较订阅源中符合语义化版本格式的标签（包括预发布版），不会把普通提交或单独推送的 Git 标签当作新版本。

## 本地开发

在 Windows x64 上使用 Node.js 24 和 pnpm 12：

```powershell
pnpm install --frozen-lockfile
pnpm bootstrap:electron
pnpm dev
```

`bootstrap:electron` 下载锁定的 Electron 运行时。本阶段使用锁定的 Windows x64 原生预编译包；修改 Electron 或原生依赖版本后，必须重新执行解包测试。应用识别 PATH 中的原生 EXE、常见的用户安装目录和已知的 npm 启动器布局，不通过 shell 执行 `.cmd`。缺失或暂不支持的 CLI 不影响应用启动。

## 使用 Codex 会话

1. 在左侧栏底部打开「环境诊断」，确认 Codex CLI 可用。本阶段在 Windows x64 的 Codex CLI `0.174.0` 上验证；App Server 需要可直接启动的原生二进制。真实任务使用本机已有的 Codex 配置与认证，ForgeDesk 不用自己的登录或改写用户配置。
2. 点击左侧「新建会话」或输入框下方的「选择工作目录」。示例任务只填入草稿；按 Enter 发送，Shift + Enter 换行。可折叠侧栏，窄窗口用左上角按钮展开。向上翻阅时不会跟随新消息，点击向下箭头回到最新消息。当前同一时间只执行一轮；会话页展示最近最多 100 项记录，较长内容可能截断。
3. Codex 发出支持的命令或文件审批请求时，可以仅本次批准、拒绝或取消。客户端不自动批准，也不提供永久放行。缺少操作详情的请求、命令网络访问和扩大目录权限等请求不能在此界面批准。Codex 未发出审批请求的操作仍由其原生配置及沙箱处理。
4. 「中断任务」发送请求，收到 Codex 结束事件才显示「已中断」。重启后在侧栏「历史会话」中点击原会话，原生历史由 Codex 提供，SQLite 只保存索引和状态。连接丢失的执行标为「上次执行结果未知」，不接回旧进程、不自动重发。在 Codex 尚未写入空会话且本地从未提交过任务时，重新打开会在同一目录创建新线程。

## 使用 Claude 会话

1. 在对话页顶部将助手切换为「Claude」，点击「新建会话」并选择工作目录，确认信任提示后发送任务。Codex 和 Claude 各自保留草稿及历史；同一时间只运行一个任务。
2. ForgeDesk 使用本机 Claude Code CLI 的配置和认证，不会改写登录设置。Claude 的工具事件不是审批请求；需要交互审批时，请在原生终端手动发起，不会自动批准或重发。
3. 重启后，在 Claude 的「历史会话」点击原会话。历史预览只读；即使预览不可用，发送下一条消息时仍会按保存的 Claude 原生会话 ID 续聊。续聊失败不会自动开启新会话。
4. 「中断任务」会终止本轮 Claude CLI 进程。它不会撤销已经执行的操作，也不保证结束所有子进程。

## 会话管理

新建会话时可以选择工作目录，默认定位到当前会话的目录。切换历史会话后，点击右上角的终端图标，会在所选会话的工作目录打开新的 Windows PowerShell 窗口。已打开的终端不会跟随切换。代码块、命令、执行输出和审批内容旁的「复制」只复制对应区域当前显示的文本，不会执行命令或批准请求。

在侧栏搜索框中按标题或工作目录筛选会话。每条会话可重命名或删除；确认删除后，ForgeDesk 会移除会话索引与对应的执行记录，不会删除 CLI 原生历史。此前归档的会话会重新显示在普通历史列表中。

## 外观设置

在右上角打开「设置」，可选择浅色、深色或跟随系统（默认）。主题会同步应用到 Windows 标题栏和聊天界面，重启后保留。右上角的太阳或月亮用于快速切换，会将「跟随系统」改为手动选择。

## 验证

```powershell
pnpm typecheck
pnpm test
pnpm dist:smoke
pnpm test:smoke
```

每次打包都会覆盖同一个未签名应用 `release/win-unpacked/ForgeDesk.exe`，不是安装包。冒烟测试直接运行解包应用，使用临时数据目录，检查 SQLite 持久化、IPC 来源隔离、缺失 CLI 提示和 PTY 启动。协议样本用 Windows .NET Framework 4.x 编译器构建测试专用 CLI，端到端覆盖流式输出、批准、拒绝、中断和有内容的历史恢复；无编译器时跳过该项。设置 `$env:FORGEDESK_SMOKE_REAL_CLI = '1'` 后再执行 `pnpm test:smoke`，可额外探测两个本机 CLI，并用独立 Codex 目录验证真实握手、新建与空会话重启恢复。冒烟测试不发真实模型任务。正式签名和安装包留到后续阶段。

打包默认复用依赖中已安装的 Electron。如需手动指定运行时，可以将**同一锁定版本、已核验 SHA-256** 的 Windows x64 Electron 发行包解开，再执行 `pnpm run dist:smoke --config.electronDist=<已解包运行时的绝对路径>`。校验值来自已安装 Electron 包中的 `checksums.json`。本机冒烟通过不等同于干净 Windows 机器验收。

使用 `$env:FORGEDESK_SMOKE_CLAUDE_LOOPBACK = '1'` 启用 Claude 冒烟测试。它用本机 Claude Code（已验证版本 `2.1.337`）、隔离配置和本机模拟服务，覆盖流式输出、切换助手、重启、原生续聊和中断，不使用真实账户或发送付费请求。

更多阶段与范围见 [构建计划](./ForgeDesk_BUILD_PLAN.md)。
