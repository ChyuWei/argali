# Argali

[English](README.md) · **简体中文**

**Argali**（盘羊）是一个架在 [`herdr-core`](https://github.com/herdrdev/herdr-core) 之上的**轻量、零侵入 Agent GUI 壳层**（Mobile-First H5 / PWA & 桌面浏览器通用）。

核心目标很简单：**不动原生 CLI、不装侵入式 Hooks、不绑死工作流**——直接观察托管在 `herdr-core` 中的原生 Coding Agent（当前支持 **Claude Code**、**Codex CLI**、**Pi** 与 **Antigravity CLI (`agy`)**），提供舒展的对话阅读流、一键审批卡片与随时可切回的实时终端逃生舱。

---

## 1. 核心特性

* **直连 `herdr-core`（Framed Mode, `observe: true`）**：实时订阅原始 VT 流、OSC 7501 状态与前台进程事件，绝不反推前端尺寸破坏远程 PTY 布局。
* **VT + 只读 JSONL 双轨解析（服务端解析，前端纯渲染）**：
  * **只读 JSONL 对话历史**：纯只读读取 Claude Code (`~/.claude/projects`)、Codex CLI (`~/.codex/sessions`)、Pi (`~/.pi/agent/sessions`) 与 Antigravity (`~/.gemini/antigravity-cli/presence` + `brain`) 会话日志，支持 Markdown 渲染、轻量工具步骤摘要、按需懒加载 `Detail`（含着色 Diff）以及结构化 `Ask` 提问提取。
  * **实时 VT 网格解析**：宿主机 `@xterm/headless` 提取底部权限审批/选择/确认原语（`choice` / `confirm` / `text_input` / `fallback`），附带 `snapshotHash` 乐观锁防误触。
* **白名单门控 & 常驻逃生舱**：非白名单前台进程（如 `zsh`、`vim`）直接返回 `terminal_only` 不乱弹窗；实时 `xterm.js` 终端 + 虚拟按键栏始终一键可达。
* **状态追踪与未读提醒**：结合 `herdr-core` 的 `status` / `turn` / `status_ms` 实时展示 `待确认`、`运行中`、`已完成`、`待命`、`异常`，并对后台新完成/新阻塞的会话显示未读圆点与角标。
* **手机友好 H5 / PWA**：单行顶栏 + 侧滑会话抽屉 + 浮动圆角输入卡 + 可视化目录选择器（`/api/folders`）+ 旁路只读 Git Diff。
* **绝不触碰宿主机默认 `herdr-core`**：默认以隔离 Mock Core 启动；连真实 `herdr-core` 需显式指定 `HC_SOCKET`。

---

## 2. 仓库结构

```text
.
├── packages/
│   ├── protocol/                 # @argali/protocol：前后端共享协议类型
│   ├── parsers/                  # @argali/parsers：纯函数零 IO 解析包（VT 适配器 + JSONL 解析器）
│   ├── server/                   # @argali/server：herdr-core Framed 客户端、VT/JSONL 服务、HTTP/WS、Mock Core
│   ├── web/                      # @argali/web：Mobile-First H5 / PWA 前端
│   └── mobile/                   # @argali/mobile：iOS 和 Android 的 React Native 客户端
└── .github/workflows/ci.yml      # 单测 + 真实 Claude Code / Pi 回归 CI
```

---

## 3. 快速开始

```sh
# 安装依赖并构建服务端和 H5 前端
npm install
npm run build

# 运行协议编解码、VT/JSONL 解析、目录浏览与 Unix Socket E2E 测试
npm test

# 跑真实 Claude Code / Pi 隔离回归测试（零 API 费用，完全隔离临时 HOME）
npm run test:claude-ci
npm run test:pi-ci
```

启动服务（默认隔离 Mock 模式，单端口同时提供 API / WS / H5，打开 `http://127.0.0.1:4318`，局域网/Tailscale 手机也可直接访问）：

```sh
npm start
```

React Native 客户端的运行方式见[移动端说明](packages/mobile/README.md)。

连接你的真实 `herdr-core` 实例（只读观察，不干扰现有会话）：

```sh
HC_SOCKET=/path/to/your.sock npm start
```
