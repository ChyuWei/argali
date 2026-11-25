# Herdr Lens

一个架在 `herdr-core` 之上的**零侵入 Agent GUI 架子**（桌面 & 手机通用）。

核心目标很简单：**不动原生 CLI、不绑死工作流**——直接托管终端里的原生 Agent（当前主攻 **Claude Code** 与 **Pi**），把 TUI 里反人类的选项菜单、确认框和输入框实时抽成顺手的 GUI 控件；同时保留实时终端作为随时可用的逃生舱，识别不到的前台进程（如 `zsh`、`vim`）直接只给纯 Terminal。

---

## 1. 做什么 & 不做什么

**我们只把底层架子打磨扎实：**
* **连接 `herdr-core`**：通过 Framed Unix Socket (`observe: true`) 实时接收原始 VT 流、OSC 7501 状态与前台进程事件，默认对齐 `herdr-core` 原生 headless 尺寸（`200 × 120`，可通过 `FIXED_COLS`/`FIXED_ROWS` 覆盖，避免窄屏折行破坏 TUI）。
* **纯黑盒交互提取**：宿主机用 `@xterm/headless` 维护完整 Cell 样式网格，只从底部活动窗口提取四类原语（`choice` / `confirm` / `text_input` / `fallback`），附带 `snapshotHash` 乐观锁防误触，再通过 `herdr-core` 的 `terminal.keys` / `terminal.send` 注入按键。
* **白名单门控**：依托 `herdr-core` 的 `foreground` 进程检测，不在支持范围内的程序直接返回 `terminal_only`，不瞎弹窗。
* **常驻逃生舱**：实时终端始终可见并带虚拟快捷键栏，任何未识别交互都能直接接管，永不死锁。
* **全端共用 TS 协议**：Server、Web 与后续手机 App 共享 `@herdr-lens/protocol`。

**我们明确不做：**
* **不做重型编排**：不替你管 Git Worktree 调度、分支合并或复杂审批流引擎——工作流怎么搭交给用户自己（后续如有工作流，也只作为可选外挂，绝不写死在架子里）。
* **绝不触碰宿主机默认 `herdr-core`**：默认以隔离 Mock Core 启动；连真实 `herdr-core` 必须显式指定独立 `HC_SOCKET`。

---

## 2. 立足点：为什么直接托管原生 Terminal？

很多同类工具通过 **厂商 SDK、ACP、侵入式 Hooks 或强注入 Skill/MCP** 获取结构化交互。我们刻意避开这四条路：

| 常见路线 | 相比直接托管原生 Terminal 的硬伤 |
| :--- | :--- |
| **厂商 SDK / Headless 模式**（如 Claude Code SDK） | 新特性与原生交互（Plan、Slash 命令、热切权限）永远滞后；常强绑 API 按量计费，难以复用原生订阅；遇到未封装交互直接死锁，无终端逃生舱。 |
| **ACP**（Agent Client Protocol） | 落入“最小公分母陷阱”，社区适配器滞后丢特性；不支持 ACP 的 CLI 无法接入。 |
| **侵入式 Hooks**（改 `~/.claude/` 配置） | 污染用户全局/仓库配置，与个人或团队 Hook 冲突；各家 CLI 规格碎片化且覆盖不了全部 TUI 弹窗。 |
| **强注入 Skill / 私有 MCP / Prompt** | 破坏原厂 Prompt Caching、产生持续 Token 税，并干扰模型注意力。 |

直接托管原生 Terminal + 关键帧网格提取 = **100% 复用原厂满血体验与订阅、零配置污染、跨 CLI 通用、随时可掀开终端接管**。

---

## 3. 仓库结构

```text
.
├── herdr-core/                   # 官方 herdr-core 源码（只读参考）
├── packages/
│   ├── protocol/                 # @herdr-lens/protocol：前后端 & 手机端共享类型
│   ├── parsers/                  # @herdr-lens/parsers：独立模块化解析包（Claude / Pi / Codex 适配器 + 注册表）
│   ├── server/                   # @herdr-lens/server：Framed 客户端、VT 网格、HTTP/WS、Mock Core
│   └── web/                      # @herdr-lens/web：双栏调试页（实时终端 + 交互卡片 / JSON / Capture）
└── .github/workflows/ci.yml      # 单测 + 真实 Claude Code / Pi 自动回归 CI
```

---

## 4. 快速开始

```sh
# 安装 & 构建
npm install
npm run build

# 跑协议编解码、规则单测与 Unix Socket E2E
npm test

# 跑真实 Claude Code + 本地 Dummy Anthropic SSE Provider 回归测试
# （零 API 费用，完全隔离临时 HOME / CLAUDE_CONFIG_DIR，自动验收 Trust / API Key / Bash / Write / AskUserQuestion）
npm run test:claude-ci
```

启动本地调试服务（默认使用隔离 Mock Core，打开 `http://127.0.0.1:4318`，局域网手机也可访问）：

```sh
npm -w @herdr-lens/server run start
```

连接你自己独立隔离的 `herdr-core` 测试实例（建议配合独立 `HC_SESSION`）：

```sh
HC_SOCKET=/path/to/your-isolated.sock FIXED_COLS=200 FIXED_ROWS=120 npm -w @herdr-lens/server run start
```
