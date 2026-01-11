const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const pty = require('node-pty');
const qrcode = require('qrcode-terminal');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
const net = require('net');

const BASE_PORT = parseInt(process.env.PORT) || 3000;
const MAX_PORT_ATTEMPTS = 10; // 最多尝试 10 个端口
let currentPort = BASE_PORT;
const WORK_DIR = process.cwd(); // 使用启动时的当前目录作为工作目录

// === 检测端口是否可用 ===
function isPortAvailable(port) {
  return new Promise((resolve) => {
    const tester = net.createServer()
      .once('error', () => resolve(false))
      .once('listening', () => {
        tester.close(() => resolve(true));
      })
      .listen(port);
  });
}

// === 查找可用端口 ===
async function findAvailablePort(startPort) {
  for (let i = 0; i < MAX_PORT_ATTEMPTS; i++) {
    const port = startPort + i;
    if (await isPortAvailable(port)) {
      return port;
    }
    console.log(`[Server] Port ${port} is in use, trying ${port + 1}...`);
  }
  throw new Error(`No available port found after ${MAX_PORT_ATTEMPTS} attempts`);
}

// === 查找 claude 命令路径 ===
function findClaudePath() {
  const fs = require('fs');
  
  // 常见安装路径（优先检查）
  const commonPaths = [
    path.join(os.homedir(), '.local/bin/claude'),
    '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude',
    path.join(os.homedir(), '.claude/local/claude'),
  ];

  for (const p of commonPaths) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      console.log(`[PTY] Found claude at: ${p}`);
      return p;
    } catch (e) {
      // 路径不存在或不可执行
    }
  }

  // 尝试用 which 找到 claude 路径
  try {
    const extendedPath = `${process.env.PATH}:${os.homedir()}/.local/bin:/usr/local/bin:/opt/homebrew/bin`;
    const claudePath = execSync('which claude', { 
      encoding: 'utf8',
      env: { ...process.env, PATH: extendedPath }
    }).trim();
    if (claudePath && fs.existsSync(claudePath)) {
      console.log(`[PTY] Found claude via which: ${claudePath}`);
      return claudePath;
    }
  } catch (e) {
    // which 失败
  }

  console.error('[PTY] ⚠️  Claude not found! Please install Claude Code CLI.');
  return null;
}

// === 获取局域网 IP ===
function getLanIP() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      // 忽略 127.0.0.1 和非 IPv4 地址
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return '127.0.0.1';
}

// === Express 服务器 ===
const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);

// === WebSocket 服务器 ===
const wss = new WebSocket.Server({ server });

// === PTY 进程管理 ===
let ptyProcess = null;
let currentYoloMode = false;
let currentModel = 'sonnet';
let claudePath = null;

function spawnClaude(yoloMode = false) {
  // 杀死现有进程
  if (ptyProcess) {
    console.log('[PTY] Killing existing process...');
    try {
      ptyProcess.kill();
    } catch (e) {
      console.log('[PTY] Kill error (ignored):', e.message);
    }
    ptyProcess = null;
  }

  currentYoloMode = yoloMode;

  // 查找 claude 路径（首次）
  if (!claudePath) {
    claudePath = findClaudePath();
  }

  if (!claudePath) {
    console.error('[PTY] Cannot spawn: claude command not found');
    broadcast({ 
      type: 'TERM', 
      payload: `\r\n\x1b[31m错误: 找不到 claude 命令\x1b[0m\r\n请安装 Claude Code CLI: npm install -g @anthropic-ai/claude-code\r\n` 
    });
    return;
  }

  // 构建命令参数
  const args = [];
  if (yoloMode) {
    args.push('--dangerously-skip-permissions');
  }

  console.log(`[PTY] Spawning: ${claudePath} ${args.join(' ')} (YOLO: ${yoloMode})`);
  console.log(`[PTY] Working directory: ${WORK_DIR}`);

  try {
    ptyProcess = pty.spawn(claudePath, args, {
      name: 'xterm-256color',
      cols: process.stdout.columns || 80,
      rows: process.stdout.rows || 24,
      cwd: WORK_DIR,
      env: {
        ...process.env,
        PATH: `${os.homedir()}/.local/bin:/usr/local/bin:/opt/homebrew/bin:${process.env.PATH}`
      }
    });

    // PTY 输出 -> 广播到客户端 + 输出到服务端终端
    ptyProcess.onData((data) => {
      broadcast({ type: 'TERM', payload: data });
      process.stdout.write(data); // 同时输出到服务端终端
    });

    ptyProcess.onExit(({ exitCode, signal }) => {
      console.log(`\n[PTY] Process exited (code: ${exitCode}, signal: ${signal})`);
      ptyProcess = null;
      
      // 恢复终端设置
      if (process.stdin.isTTY && stdinSetup) {
        process.stdin.setRawMode(false);
        stdinSetup = false;
      }
      
      broadcast({ type: 'SYS_STATUS', yoloMode: currentYoloMode, model: currentModel, exited: true });
      
      console.log('[Server] Press Enter to restart Claude, or Ctrl+C to exit.');
      waitForStartInput();
    });

    // 服务端终端输入 -> PTY
    setupStdinForPty();

  } catch (e) {
    console.error('[PTY] Failed to spawn claude:', e.message);
    broadcast({ 
      type: 'TERM', 
      payload: `\r\n\x1b[31m错误: 无法启动 claude\x1b[0m\r\n${e.message}\r\n` 
    });
    return;
  }

  // 广播状态更新
  broadcast({ type: 'SYS_STATUS', yoloMode: currentYoloMode, model: currentModel });
}

// 广播消息到所有客户端
function broadcast(message) {
  const data = JSON.stringify(message);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data);
    }
  });
}

// === WebSocket 连接处理 ===
wss.on('connection', (ws) => {
  console.log('[WS] Client connected');

  // 如果进程还没启动，现在启动
  if (!ptyProcess) {
    console.log('[WS] Starting Claude process...');
    spawnClaude(currentYoloMode);
  }

  // 发送当前状态
  ws.send(JSON.stringify({
    type: 'SYS_STATUS',
    yoloMode: currentYoloMode,
    model: currentModel
  }));

  // 消息处理
  ws.on('message', (message) => {
    try {
      const msg = JSON.parse(message.toString());
      console.log('[WS] Received:', msg);

      switch (msg.action) {
        case 'INPUT':
          // 直接写入 PTY (支持 \r, \x03, /command\r 等)
          if (ptyProcess && msg.data) {
            ptyProcess.write(msg.data);
          }
          break;

        case 'COMMAND':
          // 发送 slash 命令并自动回车
          if (ptyProcess && msg.cmd) {
            ptyProcess.write(msg.cmd + '\r');
          }
          break;

        case 'RESTART':
          // 重启进程 (YOLO 模式切换)
          spawnClaude(msg.yoloMode);
          break;

        case 'MODEL_SWITCH':
          // 模型切换：发送 /model 命令，不重启进程
          if (ptyProcess && msg.model) {
            currentModel = msg.model;
            ptyProcess.write(`/model ${msg.model}`);
            setTimeout(() => {
              if (ptyProcess) ptyProcess.write('\r');
            }, 50);
            broadcast({ type: 'SYS_STATUS', yoloMode: currentYoloMode, model: currentModel });
          }
          break;

        case 'RESIZE':
          // 调整 PTY 尺寸
          if (ptyProcess && msg.cols && msg.rows) {
            ptyProcess.resize(msg.cols, msg.rows);
          }
          break;

        default:
          console.log('[WS] Unknown action:', msg.action);
      }
    } catch (err) {
      console.error('[WS] Error parsing message:', err);
    }
  });

  ws.on('close', () => {
    console.log('[WS] Client disconnected');
  });
});

// === 启动服务器（支持端口自动切换）===
async function startServer() {
  try {
    currentPort = await findAvailablePort(BASE_PORT);
  } catch (err) {
    console.error(`[Server] ${err.message}`);
    process.exit(1);
  }

  server.listen(currentPort, () => {
    const lanIP = getLanIP();
    const url = `http://${lanIP}:${currentPort}`;

    console.log('\n');
    console.log('╔══════════════════════════════════════════════════════════╗');
    console.log('║       CLAUDE CODE REMOTE DECK                            ║');
    console.log('╠══════════════════════════════════════════════════════════╣');
    console.log(`║  Server running at: ${url.padEnd(36)} ║`);
    console.log('╚══════════════════════════════════════════════════════════╝');
    console.log('\n📱 Scan this QR code with your phone:\n');

    qrcode.generate(url, { small: false }, (qr) => {
      console.log(qr);
    });

    console.log('\n');

    // 延迟启动 Claude 进程，等待客户端连接或终端输入
    console.log(`[Server] Working directory: ${WORK_DIR}`);
    console.log('[Server] Waiting for client connection to start Claude...');
    console.log('[Server] Or press Enter to start Claude now (type "yolo" for YOLO mode).\n');
    
    waitForStartInput();
  });
}

startServer();

// === 服务端终端输入处理 ===
let stdinSetup = false;

function setupStdinForPty() {
  if (stdinSetup) return;
  stdinSetup = true;

  // 设置原始模式，直接传递输入到 PTY
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
  }
  process.stdin.resume();
  process.stdin.removeAllListeners('data');

  process.stdin.on('data', (data) => {
    const str = data.toString();
    
    // 双击 Ctrl+C 强制退出服务器
    if (str === '\x03') {
      if (global.lastCtrlC && Date.now() - global.lastCtrlC < 500) {
        console.log('\n[Server] Force exit...');
        if (process.stdin.isTTY) {
          process.stdin.setRawMode(false);
        }
        process.exit(0);
      }
      global.lastCtrlC = Date.now();
    }
    
    if (ptyProcess) {
      ptyProcess.write(str);
    }
  });
}

// 启动前的输入处理
function waitForStartInput() {
  process.stdin.setEncoding('utf8');
  process.stdin.once('data', (data) => {
    const input = data.trim().toLowerCase();
    if (!ptyProcess) {
      spawnClaude(input === 'yolo');
    }
  });
}

// === 终端尺寸变化 ===
process.stdout.on('resize', () => {
  if (ptyProcess) {
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;
    ptyProcess.resize(cols, rows);
  }
});

// === 优雅退出 ===
process.on('SIGINT', () => {
  console.log('\n[Server] Shutting down...');
  if (ptyProcess) {
    ptyProcess.kill();
  }
  // 恢复终端设置
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(false);
  }
  process.exit(0);
});
