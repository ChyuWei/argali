# Argali Mobile

React Native / Expo 手机客户端，连接现有的 Argali 服务。通过 Tailscale 或局域网可查看会话、阅读消息和工具详情、发送指令及处理当前屏幕上的审批。

## 本地试用

以下命令在仓库根目录构建后端，并启动默认的隔离 Mock 服务。

```sh
npm install
npm run build
npm start
```

移动端开发服务器用另一个终端启动。

```sh
npm run dev:mobile
```

用支持 Expo SDK 54 的 Expo Go 打开开发服务器，或在 `packages/mobile` 目录运行 `npx expo run:ios` / `npx expo run:android` 生成原生开发版。设备需能访问开发服务器和 Argali 服务。

在 App 的连接页输入 Argali 服务地址。真机上使用宿主机的 Tailscale 地址，例如 `http://work-mac:4318`。本机 iOS 模拟器可用 `http://127.0.0.1:4318`，标准 Android 模拟器可用 `http://10.0.2.2:4318`。可用 `EXPO_PUBLIC_ARGALI_URL` 指定首次启动的默认连接地址。

## 验证与功能

```sh
npm run build:mobile
```

命令运行 TypeScript 检查，然后导出 iOS、Android 和 Web 包到 `packages/mobile/dist`。移动端支持会话状态、对话历史、按需工具详情、审批、多行输入和按会话本地保存的草稿。终端页面提供可刷新的文字快照和手动按键。仅从日志识别出的提问可查看，并可切到终端处理。
