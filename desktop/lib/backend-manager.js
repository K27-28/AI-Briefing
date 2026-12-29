'use strict';

/**
 * Java 后端进程管理（仅主进程使用）。
 *
 * 职责：
 * - 打包/默认模式：生成 32 字节随机令牌 → 端口预检 → 启动 `java -jar` → 轮询就绪；
 * - 外部模式（BRIEFING_EXTERNAL_SERVER=1）：不启动子进程，令牌/端口来自环境变量；
 * - 启动超时、端口占用、进程异常退出时进入 failed 状态并给出可展示的中文原因；
 * - 重试时重新生成令牌并重启子进程；
 * - 健康检查除了公开的 /api/health，还会用本次令牌探测受保护接口，避免把占用端口的其它服务误判为就绪；
 * - 子进程输出按行脱敏后追加到 <dataDir>/logs/server.log；
 * - 令牌只保存在本模块和子进程环境变量中，不写入日志/状态快照。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { ApiClient } = require('./api-client');

const TOKEN_RE = /^[0-9a-f]{64}$/;
const DEFAULT_STARTUP_TIMEOUT_MS = 30000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_HEALTH_TIMEOUT_MS = 1500;
const PORT_CHECK_HOST = '127.0.0.1';
const MAX_STDERR_TAIL = 32 * 1024;
const PATH_PLACEHOLDER = '<path>';

// JVM 24+ 的受限方法/native-access 警告通常带本机路径，整行丢弃。
const LOG_NOISE_RE = /restricted method|native[- ]access/i;

const PORT_CONFLICT_PATTERNS = [
  /Port\s+\d+\s+was\s+already\s+in\s+use/i,
  /Address already in use/i,
  /Web server failed to start/i,
  /PortInUseException/i,
];

// 路径脱敏（按行应用）：
// - file:/...、jar:file:/...、jar:nested:/... 形式的本地 URI
// - Windows 盘符绝对路径（含常见带空格目录，如 C:\Program Files\...）
// - UNC 路径 \\server\share\...
// 盘符路径前的负向断言避免把 https:// 这类 URL 误当成本地路径。
const PATH_CONTINUATION =
  '(?:[ \\t]+(?=[^\\s"\'<>|()\\[\\],;:]*(?:[\\\\/]|\\.[A-Za-z0-9]{1,8}(?:$|[\\s,;:!?)\\]])))[^\\s"\'<>|()\\[\\],;:]+)*';
const URI_PATH_RE = new RegExp(
  `(?<![A-Za-z0-9])(?:jar:nested:|jar:file:|file:)[^\\s"\'<>|()\\[\\],;]+${PATH_CONTINUATION}`,
  'gi',
);
const WIN_PATH_RE = new RegExp(
  `(?<![A-Za-z0-9])[A-Za-z]:[\\\\/][^\\s"\'<>|()\\[\\],;:]+${PATH_CONTINUATION}`,
  'g',
);
const UNC_PATH_RE = new RegExp(`\\\\\\\\[^\\s"\'<>|()\\[\\],;:]+${PATH_CONTINUATION}`, 'g');

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

function portBusyMessage(port) {
  return `端口 ${port} 已被占用，请关闭占用该端口的程序，或通过 BRIEFING_PORT 换一个端口`;
}

/**
 * 检查 127.0.0.1 上指定端口能否绑定（立即释放）。
 * @param {number} port
 * @returns {Promise<{available: boolean, code?: string}>}
 */
function defaultCheckPort(port) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let server;
    try {
      server = net.createServer();
    } catch (err) {
      finish({ available: false, code: err && err.code });
      return;
    }
    server.once('error', (err) => {
      finish({ available: false, code: err && err.code });
    });
    try {
      server.listen({ port, host: PORT_CHECK_HOST, exclusive: true }, () => {
        server.close(() => finish({ available: true }));
      });
    } catch (err) {
      finish({ available: false, code: err && err.code });
    }
  });
}

/**
 * 就绪检查：公开 health + 用本次令牌访问受保护轻量接口，确认端口上的服务属于本次启动。
 * @param {number} port
 * @param {number} timeoutMs
 * @param {string} token
 * @returns {Promise<boolean>}
 */
async function defaultHealthCheck(port, timeoutMs, token) {
  if (typeof token !== 'string' || token.length === 0) return false;
  const client = new ApiClient({ port, token, timeoutMs });
  const health = await client.checkHealth({ timeoutMs });
  if (
    !health.ok ||
    !health.data ||
    health.data.status !== 'ready' ||
    health.data.api_version !== 1
  ) {
    return false;
  }
  // 归属确认：health 免令牌，不能证明服务由本次启动；受保护接口必须用本次令牌成功返回合法数据。
  const probe = await client.listTodos();
  if (!probe.ok || !Array.isArray(probe.data)) return false;
  return true;
}

/**
 * 子进程 stderr 是否包含端口占用相关的 Spring/Tomcat 启动失败信息。
 * @param {string} text
 * @returns {boolean}
 */
function stderrIndicatesPortConflict(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  return PORT_CONFLICT_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * 日志行脱敏：替换本机路径占位符；JVM 受限方法/native-access 警告行返回 null（丢弃）。
 * @param {string} line
 * @returns {string | null}
 */
function sanitizeLogLine(line) {
  if (typeof line !== 'string') return '';
  if (LOG_NOISE_RE.test(line)) return null;
  let out = line;
  if (/jar:nested:|jar:file:|file:/i.test(out)) {
    out = out.replace(URI_PATH_RE, PATH_PLACEHOLDER);
  }
  if (/[A-Za-z]:[\\/]/.test(out)) {
    out = out.replace(WIN_PATH_RE, PATH_PLACEHOLDER);
  }
  if (out.includes('\\\\')) {
    out = out.replace(UNC_PATH_RE, PATH_PLACEHOLDER);
  }
  return out;
}

class BackendManager extends EventEmitter {
  /**
   * @param {object} options
   * @param {number} options.port
   * @param {boolean} [options.external]
   * @param {string|null} [options.externalToken]
   * @param {string} options.dataDir
   * @param {string} options.fixturesDir
   * @param {string} options.serverJar
   * @param {boolean} [options.offline]
   * @param {string} [options.javaPath]
   * @param {string} [options.cwd]
   * @param {number} [options.startupTimeoutMs]
   * @param {number} [options.pollIntervalMs]
   * @param {number} [options.healthTimeoutMs]
   * @param {Function} [options.spawn]          依赖注入（单测）
   * @param {object} [options.fs]               依赖注入（单测）
   * @param {Function} [options.randomBytes]    依赖注入（单测）
   * @param {Function} [options.healthCheck]    依赖注入（单测），签名 (port, timeoutMs, token)
   * @param {Function} [options.checkPort]      依赖注入（单测），返回 {available: boolean}
   */
  constructor(options = {}) {
    super();
    this.port = options.port;
    this.external = Boolean(options.external);
    this.dataDir = options.dataDir;
    this.fixturesDir = options.fixturesDir;
    this.serverJar = options.serverJar;
    this.offline = options.offline !== false;
    this.javaPath = options.javaPath || 'java';
    this.cwd = options.cwd;
    this.startupTimeoutMs = Number.isFinite(options.startupTimeoutMs)
      ? options.startupTimeoutMs
      : DEFAULT_STARTUP_TIMEOUT_MS;
    this.pollIntervalMs = Number.isFinite(options.pollIntervalMs)
      ? options.pollIntervalMs
      : DEFAULT_POLL_INTERVAL_MS;
    this.healthTimeoutMs = Number.isFinite(options.healthTimeoutMs)
      ? options.healthTimeoutMs
      : DEFAULT_HEALTH_TIMEOUT_MS;

    this._spawn = typeof options.spawn === 'function' ? options.spawn : spawn;
    this._fs = options.fs || fs;
    this._randomBytes = typeof options.randomBytes === 'function' ? options.randomBytes : crypto.randomBytes;
    this._healthCheck = typeof options.healthCheck === 'function' ? options.healthCheck : defaultHealthCheck;
    this._checkPort = typeof options.checkPort === 'function' ? options.checkPort : defaultCheckPort;

    this._token = this.external ? (options.externalToken || null) : null;
    this._child = null;
    this._logStates = new Map();
    this._childDiagnostics = new Map();
    this._lastExitedChild = null;
    this._lastExitWasGeneric = false;
    this._state = 'idle';
    this._message = '';
    this._seq = 0;
    this._attempt = 0;
    this._startingPromise = null;
  }

  /** 可安全发给渲染进程的状态快照（不含令牌/端口）。seq 单调递增，用于丢弃过期事件。 */
  get status() {
    return { state: this._state, message: this._message, seq: this._seq };
  }

  getPort() {
    return this.port;
  }

  /** 仅供主进程 ApiClient 使用，绝不通过 IPC 暴露。 */
  getToken() {
    return this._token;
  }

  get pid() {
    return this._child ? this._child.pid : null;
  }

  _setState(state, message) {
    if (this._state === state && this._message === message) return;
    this._state = state;
    this._message = message;
    this._seq += 1;
    this.emit('status', this.status);
  }

  /**
   * 启动后端并等待就绪。重复调用会复用进行中的启动。
   * @returns {Promise<{state: string, message: string}>}
   */
  start() {
    if (this._startingPromise) return this._startingPromise;
    if (this._state === 'ready' && (this.external || this._child)) {
      return Promise.resolve(this.status);
    }
    const attempt = ++this._attempt;
    const promise = this._doStart(attempt).finally(() => {
      if (this._startingPromise === promise) this._startingPromise = null;
    });
    this._startingPromise = promise;
    return promise;
  }

  /** 停止当前后端（如有）并重新启动。 */
  async retry() {
    if (this._state === 'starting' && this._startingPromise) {
      return this._startingPromise;
    }
    await this.stop();
    return this.start();
  }

  /** 停止子进程并使进行中的启动失效。可重复调用。 */
  async stop() {
    this._attempt += 1;
    this._startingPromise = null;
    this._lastExitedChild = null;
    this._lastExitWasGeneric = false;
    if (!this.external) {
      this._token = null;
    }
    const child = this._child;
    this._child = null;
    if (child) {
      try {
        child.kill();
      } catch {
        /* 进程可能已退出 */
      }
      await this._waitForExit(child, 600);
      if (typeof child.exitCode !== 'number' && !child.signalCode) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }
      this._closeLogsFor(child, false);
      this._forgetDiagnostics(child);
    }
    this._setState('stopped', '本地服务已停止');
  }

  async _doStart(attempt) {
    this._setState('starting', '正在启动本地服务…');
    this._lastExitedChild = null;
    this._lastExitWasGeneric = false;

    try {
      this._fs.mkdirSync(this.dataDir, { recursive: true });
    } catch {
      /* 目录创建失败会在后续步骤暴露 */
    }

    if (this.external) {
      if (!TOKEN_RE.test(this._token || '')) {
        this._setState('failed', '外部服务模式缺少有效的 BRIEFING_LOCAL_TOKEN（需 64 位小写十六进制）');
        return this.status;
      }
    } else {
      // 每次启动都生成新的 32 字节随机令牌（64 位小写 hex）。
      this._token = this._randomBytes(32).toString('hex');
      let jarExists = false;
      try {
        jarExists = this._fs.existsSync(this.serverJar);
      } catch {
        jarExists = false;
      }
      if (!jarExists) {
        this._setState('failed', `未找到后端程序：${this.serverJar}`);
        return this.status;
      }

      // 托管模式：spawn 前先检查端口；被占用时无需启动 Java。
      let portCheck;
      try {
        portCheck = await this._checkPort(this.port);
      } catch {
        portCheck = { available: false };
      }
      if (this._attempt !== attempt) return this.status;
      if (!portCheck || portCheck.available !== true) {
        this._setState('failed', portBusyMessage(this.port));
        return this.status;
      }

      if (!this._launchChild(attempt)) {
        return this.status;
      }
    }

    const timeoutMs = this.startupTimeoutMs;
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      if (this._attempt !== attempt) return this.status;
      if (!this.external) {
        if (!this._child) return this.status; // 退出/启动失败已由监听器置为 failed
        if (!this._childIsAlive(this._child)) {
          this._fail(attempt, this._deadChildStartMessage(this._child));
          return this.status;
        }
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const seconds = Math.max(1, Math.round(timeoutMs / 1000));
        this._fail(attempt, `本地服务启动超时（${seconds} 秒）`);
        return this.status;
      }

      let healthy = false;
      try {
        healthy = Boolean(
          await this._healthCheck(
            this.port,
            Math.min(this.healthTimeoutMs, Math.max(200, remaining)),
            this._token,
          ),
        );
      } catch {
        healthy = false;
      }

      if (this._attempt !== attempt) return this.status;
      if (!this.external) {
        if (!this._child) return this.status;
        if (!this._childIsAlive(this._child)) {
          // 健康检查期间子进程已退出：即使探测结果看似成功也不能判 ready。
          this._fail(attempt, this._deadChildStartMessage(this._child));
          return this.status;
        }
      }

      if (healthy) {
        this._setState('ready', '本地服务已就绪');
        return this.status;
      }

      const wait = Math.min(this.pollIntervalMs, Math.max(0, deadline - Date.now()));
      if (wait > 0) await delay(wait);
    }
  }

  _childIsAlive(child) {
    if (!child) return false;
    if (typeof child.exitCode === 'number' || child.signalCode || child.killed) return false;
    return true;
  }

  _deadChildStartMessage(child) {
    if (child && child.signalCode) return `后端进程启动失败（信号 ${child.signalCode}）`;
    if (child && typeof child.exitCode === 'number') {
      return `后端进程启动失败（退出码 ${child.exitCode}）`;
    }
    return '后端进程启动失败';
  }

  /** 启动阶段失败：设置 failed 并结束本尝试启动的子进程。 */
  _fail(attempt, message) {
    if (this._attempt !== attempt) return;
    if (this._state === 'failed' || this._state === 'stopped') return;
    this._setState('failed', message);
    if (!this.external) this._killChild();
  }

  _launchChild(attempt) {
    this._lastExitedChild = null;
    this._lastExitWasGeneric = false;

    const env = {
      ...process.env,
      BRIEFING_LOCAL_TOKEN: this._token,
      BRIEFING_DATA_DIR: this.dataDir,
      BRIEFING_FIXTURES_DIR: this.fixturesDir,
      BRIEFING_PORT: String(this.port),
      BRIEFING_OFFLINE: this.offline ? 'true' : 'false',
    };

    let child;
    try {
      child = this._spawn(this.javaPath, ['-jar', this.serverJar], {
        cwd: this.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      this._setState('failed', `无法启动 Java 后端：${err && err.message ? err.message : '未知错误'}`);
      return null;
    }
    if (!child) {
      this._setState('failed', '无法启动 Java 后端');
      return null;
    }

    this._child = child;
    this._attachLogs(child);

    if (typeof child.once === 'function') {
      child.once('error', (err) => {
        const portConflict = this._childHasPortConflict(child);
        if (this._child === child) this._child = null;
        this._closeLogsFor(child, false);
        if (this._attempt !== attempt) return;
        const reason =
          err && err.code === 'ENOENT'
            ? '未找到 java 命令，请确认已安装 Java 并加入 PATH'
            : (err && err.message) || '进程启动失败';
        if (this._state === 'starting' || this._state === 'ready') {
          this._setState(
            'failed',
            portConflict ? portBusyMessage(this.port) : `无法启动 Java 后端：${reason}`,
          );
        }
      });

      child.once('exit', (code, signal) => {
        const portConflict = this._childHasPortConflict(child);
        if (this._child === child) this._child = null;
        this._closeLogsFor(child, false);
        if (this._attempt !== attempt) return;
        if (this._state !== 'starting' && this._state !== 'ready') return;
        if (portConflict) {
          this._lastExitWasGeneric = false;
          this._setState('failed', portBusyMessage(this.port));
          return;
        }
        const wasStarting = this._state === 'starting';
        const reason = signal ? `信号 ${signal}` : `退出码 ${code}`;
        this._lastExitedChild = child;
        this._lastExitWasGeneric = true;
        this._setState(
          'failed',
          wasStarting ? `后端进程启动失败（${reason}）` : `后端进程已退出（${reason}）`,
        );
      });

      // 真实子进程在 stdio 完全关闭后触发 close：此时才释放 stderr 诊断缓冲，
      // 这样即使端口占用信息晚于 exit 事件到达，也能升级提示文案。
      child.once('close', () => {
        this._forgetDiagnostics(child);
      });
    }
    return child;
  }

  _attachLogs(child) {
    if (!child) return;
    const stdout = child.stdout;
    const stderr = child.stderr;
    const hasOut = Boolean(stdout && typeof stdout.on === 'function');
    const hasErr = Boolean(stderr && typeof stderr.on === 'function');
    if (!hasOut && !hasErr) return;

    // 诊断缓冲：stdout/stderr 原文仅保留在内存中（有限长度），用于端口占用识别。
    this._childDiagnostics.set(child, { outputTail: '', portConflict: false });

    let stream = null;
    try {
      const logsDir = path.join(this.dataDir, 'logs');
      this._fs.mkdirSync(logsDir, { recursive: true });
      stream = this._fs.createWriteStream(path.join(logsDir, 'server.log'), { flags: 'a' });
      if (stream && typeof stream.on === 'function') stream.on('error', () => {});
    } catch {
      stream = null;
    }

    const state = {
      stream,
      closed: false,
      out: { decoder: new StringDecoder('utf8'), pending: '', flushed: false },
      err: { decoder: new StringDecoder('utf8'), pending: '', flushed: false },
    };
    this._logStates.set(child, state);

    const onData = (key) => (chunk) => {
      let buffer;
      if (Buffer.isBuffer(chunk)) buffer = chunk;
      else if (typeof chunk === 'string') buffer = Buffer.from(chunk, 'utf8');
      else if (chunk instanceof Uint8Array) buffer = Buffer.from(chunk);
      else return;

      // Spring Boot 的启动失败日志通常经 Logback 写到 stdout，Tomcat/JVM 也可能写 stderr；
      // 两路都进入同一有限诊断缓冲，仅用于识别端口占用，不会改变写入日志文件的内容。
      this._recordOutput(child, buffer.toString('utf8'));
      if (!state.stream || state.closed) return;
      const text = state[key].decoder.write(buffer);
      if (text) this._pushLogText(state, key, text);
    };

    if (hasOut) stdout.on('data', onData('out'));
    if (hasErr) stderr.on('data', onData('err'));
  }

  _recordOutput(child, text) {
    const diag = this._childDiagnostics.get(child);
    if (!diag) return;
    diag.outputTail = `${diag.outputTail}${text}`.slice(-MAX_STDERR_TAIL);
    if (!diag.portConflict && stderrIndicatesPortConflict(diag.outputTail)) {
      diag.portConflict = true;
      // 端口占用信息晚于 exit 事件到达时，把普通的“退出码”提示升级为可理解的端口占用提示。
      if (this._lastExitedChild === child && this._state === 'failed' && this._lastExitWasGeneric) {
        this._lastExitWasGeneric = false;
        this._setState('failed', portBusyMessage(this.port));
      }
    }
  }

  _childHasPortConflict(child) {
    const diag = this._childDiagnostics.get(child);
    return Boolean(diag && (diag.portConflict || stderrIndicatesPortConflict(diag.outputTail)));
  }

  _forgetDiagnostics(child) {
    this._childDiagnostics.delete(child);
  }

  _pushLogText(state, key, text) {
    if (!state.stream || state.closed) return;
    const part = state[key];
    part.pending += text;
    let index;
    while ((index = part.pending.indexOf('\n')) !== -1) {
      const line = part.pending.slice(0, index);
      part.pending = part.pending.slice(index + 1);
      this._writeSanitizedLogLine(state, line);
    }
  }

  _writeSanitizedLogLine(state, rawLine) {
    if (!state.stream || state.closed) return;
    let line = rawLine;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    const sanitized = sanitizeLogLine(line);
    if (sanitized === null) return;
    try {
      state.stream.write(`${sanitized}\n`);
    } catch {
      /* ignore */
    }
  }

  _flushLogState(child) {
    const state = this._logStates.get(child);
    if (!state || state.closed) return;
    for (const key of ['out', 'err']) {
      const part = state[key];
      if (!part.flushed) {
        part.flushed = true;
        let tail = '';
        try {
          tail = part.decoder.end();
        } catch {
          tail = '';
        }
        if (tail) part.pending += tail;
      }
      if (part.pending.length > 0) {
        const rest = part.pending;
        part.pending = '';
        this._writeSanitizedLogLine(state, rest);
      }
    }
  }

  _closeLogsFor(child, destroy) {
    const state = this._logStates.get(child);
    if (!state) return;
    this._flushLogState(child);
    this._logStates.delete(child);
    state.closed = true;
    const stream = state.stream;
    state.stream = null;
    if (!stream) return;
    try {
      if (destroy) stream.destroy();
      else stream.end();
    } catch {
      /* ignore */
    }
  }

  _killChild() {
    const child = this._child;
    if (!child) return;
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }

  _waitForExit(child, ms) {
    if (!child || typeof child.once !== 'function') return Promise.resolve();
    if (typeof child.exitCode === 'number' || child.signalCode) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      if (typeof timer.unref === 'function') timer.unref();
      child.once('exit', finish);
    });
  }
}

module.exports = {
  BackendManager,
  TOKEN_RE,
  DEFAULT_STARTUP_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  defaultCheckPort,
  defaultHealthCheck,
  portBusyMessage,
  sanitizeLogLine,
  stderrIndicatesPortConflict,
};
