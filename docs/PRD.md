# 项目名称: Claude Code Remote Deck (MVP)

## PART 1: 产品需求文档 (PRD)

### 1. 项目背景

开发一个基于 Web (H5) 的移动端"遥控器"，用于通过局域网远程控制电脑端的 `claude code` 命令行工具。旨在为开发者提供一个带有物理手感（拟物化 UI + 震动反馈）的第二屏控制器，实现"电脑干活，手机指挥"。

### 2. 核心用户流程

1. **启动**：用户在电脑终端运行 `node server.js`，终端显示二维码。
2. **连接**：用户用手机扫描二维码，打开 Web 控制台。
3. **监控**：手机屏幕实时镜像显示电脑端 Claude 的终端输出（支持 ANSI 颜色）。
4. **交互**：
   - 通过大按钮进行"接受"、"拒绝"或"输入建议"。
   - **YOLO 模式**：通过红色物理开关切换"狂暴模式"（自动批准权限）。
   - **旋钮控制**：
     - **LOGS 模式**：旋转旋钮，回看手机上的历史日志（本地滚动）。
     - **MODELS 模式**：旋转旋钮，切换 Claude 模型（通过 `/model` 命令）。

### 3. 功能列表 (Feature List)

| **模块** | **功能点** | **详细描述**                                                 | **优先级** |
| -------- | ---------- | ------------------------------------------------------------ | ---------- |
| **连接** | 自动发现   | 服务端自动获取本机局域网 IP 并生成终端二维码。               | P0         |
| **显示** | 终端镜像   | 使用 xterm.js 渲染电脑端传来的 PTY 数据流，支持 ANSI 颜色。  | P0         |
| **控制** | 基础指令   | 按钮映射：Enter (接受), Ctrl+C (拒绝/中断), 上下箭头 (菜单选择)。 | P0         |
| **控制** | YOLO 模式  | 切换开关。开启时，服务端重启 Claude 进程并附加 `--dangerously-skip-permissions` 参数。UI 变红警告。 | P0         |
| **控制** | Slash 命令 | 支持 Claude Code 官方 Slash 命令：`/rewind` (回滚), `/compact` (压缩对话), `/cost` (查看成本), `/model` (切换模型) | P0         |
| **控制** | 多功能旋钮 | **模式切换推杆**：在 LOGS 和 MODELS 之间切换。 **旋转交互**： 1. LOGS: 控制 xterm.js 本地滚动条。 2. MODELS: 旋转切换模型，防抖 500ms 后发送 `/model <name>\r`。 | P1         |
| **体验** | 触觉反馈   | 所有按钮点击、旋钮转动均触发 `navigator.vibrate`。           | P2         |

### 4. UI 设计规范

- **风格**：复古工业风 / 赛博朋克 (Retro Industrial / Cyberpunk)。
- **配色**：深灰背景 (#1a1a1a), 霓虹绿字 (#00ff00), 红色警告 (#8b0000)
- **布局**：
  - **Top (35%)**: OLED 风格屏幕（xterm 容器），黑底绿字，显示任务、进度、模型、状态。
  - **Middle (40%)**: 实体按键区。
    - 左侧: MODEL HIGH/LOW 箭头控制
    - 中间: 接受更改 (✓)、批准操作 (👍)、YOLO 模式开关
    - 底部: 丢弃、重试、麦克风、建议提示、进入、打开聊天
  - **Right (25%)**: MODELS/LOGS 模式推杆 + MODEL SWITCHER 旋钮。

### 5. Claude Code CLI 命令参考

根据官方文档 (https://code.claude.com/docs/en/slash-commands)，支持以下交互命令：

| **命令** | **功能** | **映射按钮** |
| -------- | -------- | ------------ |
| `/rewind` | 回滚到之前的状态 | REWIND (黄色) |
| `/compact` | 压缩对话历史 | COMPACT (蓝色) |
| `/cost` | 显示当前会话成本 | GET COST |
| `/model <name>` | 切换模型 (sonnet/opus/haiku) | 旋钮 MODEL 模式 |
| `/clear` | 清除对话历史 | - |

**按键映射：**
- `\r` (Enter): 接受/确认
- `\x03` (Ctrl+C): 中断/拒绝
- 箭头键: 菜单导航

------

## PART 2: 技术设计文档 (TDD)

### 1. 系统架构

- **架构模式**: Client-Server (B/S 架构)。
- **Host 端 (PC)**: Node.js + `node-pty` (伪终端管理) + WebSocket Server (实时通信) + Express (静态资源托管)。
- **Client 端 (Mobile)**: 原生 HTML5/CSS3 + Vanilla JS + `xterm.js` + `xterm-addon-fit`。

### 2. 技术栈选型

- **Runtime**: Node.js (v18+)
- **核心库**:
  - `node-pty`: 处理 CLI 进程交互。
  - `ws`: WebSocket 通信。
  - `qrcode-terminal`: 终端二维码生成。
  - `express`: 静态资源服务。
- **前端库**:
  - `xterm.js`: 终端渲染。
  - `xterm-addon-fit`: 自适应尺寸。

### 3. 数据协议 (WebSocket Protocol)

通信格式均为 JSON。

#### A. 服务端 -> 客户端 (S2C)

```json
// 1. 终端数据流 (高频)
{
  "type": "TERM",
  "payload": "\u001b[31mError...\u001b[0m" // ANSI 字符串
}

// 2. 系统状态通知
{
  "type": "SYS_STATUS",
  "yoloMode": false,
  "model": "sonnet"
}
```

#### B. 客户端 -> 服务端 (C2S)

```json
// 1. 输入指令 (按键/命令)
{
  "action": "INPUT",
  "data": "\r"  // 或 "/compact\r", "\x03" (Ctrl+C)
}

// 2. 重启进程 (YOLO 模式切换)
{
  "action": "RESTART",
  "yoloMode": true  // or false
}

// 3. 模型切换 (旋钮触发，通过 /model 命令)
{
  "action": "MODEL_SWITCH",
  "model": "opus"  // sonnet, opus, haiku
}
```

### 4. 关键逻辑实现

#### 4.1 旋钮逻辑 (Client 端)

- **状态机**: 维护 `currentKnobMode` (LOGS/MODELS)。
- **LOGS 模式**: 监听 `touchmove` 计算 delta 角度 -> 调用 `term.scrollLines(n)`。**不发送网络请求**。
- **MODELS 模式**: 监听 `touchmove` -> 累积 delta 角度 -> 超过阈值(如 30度) -> 震动 -> 更新本地 UI 显示 -> **防抖 500ms** -> 发送 `/model <name>\r` 到服务端。

#### 4.2 PTY 进程管理 (Host 端)

- 单例模式：同一时间只能有一个 `ptyProcess`。
- **YOLO 模式切换**：收到 `RESTART` 指令时，先 `process.kill()`，再重新 `pty.spawn()` 带上 `--dangerously-skip-permissions` 参数。
- **模型切换**：收到 `MODEL_SWITCH` 指令时，**不重启进程**，直接向 PTY stdin 写入 `/model <name>\r`。

#### 4.3 WebSocket 处理器

```javascript
// INPUT: 直接写入 PTY
ws.on('message', (msg) => {
  const { action, data, yoloMode, model } = JSON.parse(msg);
  
  switch(action) {
    case 'INPUT':
      ptyProcess.write(data);  // 写入原始文本 (\r, \x03, /compact\r 等)
      break;
    case 'RESTART':
      spawnClaude(yoloMode);   // 杀死并重启进程
      break;
    case 'MODEL_SWITCH':
      ptyProcess.write(`/model ${model}\r`);  // 发送 slash 命令
      break;
  }
});
```

### 5. 文件结构

```
claude_code_remote_desk/
├── server.js           # Node.js 服务端
├── package.json        # 依赖配置
├── public/
│   └── index.html      # 前端单页应用
└── docs/
    ├── PRD.md          # 产品需求文档
    └── UI.png          # UI 设计稿
```
