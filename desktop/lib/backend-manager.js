'use strict';

/**
 * Java 后端进程管理（仅主进程使用）。
 *
 * 职责：
 * - 打包/默认模式：生成 32 字节随机令牌 → 启动 `java -jar` → 轮询 /api/health 直到就绪；
 * - 外部模式（BRIEFING_EXTERNAL_SERVER=1）：不启动子进程，令牌/端口来自环境变量；
 * - 启动超时、进程异常退出时进入 failed 状态并给出可展示的中文原因；
 * - 重试时重新生成令牌并重启子进程；
 * - 令牌只保存在本模块和子进程环境变量中，不写入日志/状态快照。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { ApiClient } = require('./api-client');

const TOKEN_RE = /^[0-9a-f]{64}$/;
const DEFAULT_STARTUP_TIMEOUT_MS = 30000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_HEALTH_TIMEOUT_MS = 1500;

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

async function defaultHealthCheck(port, timeoutMs) {
  const client = new ApiClient({ port, timeoutMs });
  const result = await client.checkHealth({ timeoutMs });
  return Boolean(result.ok && result.data && result.data.status === 'ready');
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
   * @param {Function} [options.healthCheck]    依赖注入（单测）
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

    this._token = this.external ? (options.externalToken || null) : null;
    this._child = null;
    this._logStreams = new Map();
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
    }
    this._setState('stopped', '本地服务已停止');
  }

  async _doStart(attempt) {
    this._setState('starting', '正在启动本地服务…');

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
      if (!this._launchChild(attempt)) {
        return this.status;
      }
    }

    const timeoutMs = this.startupTimeoutMs;
    const deadline = Date.now() + timeoutMs;
    let lastError = false;

    for (;;) {
      if (this._attempt !== attempt) return this.status;
      if (!this.external && !this._child) return this.status; // 退出/启动失败已由监听器置为 failed

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const seconds = Math.max(1, Math.round(timeoutMs / 1000));
        this._fail(attempt, `本地服务启动超时（${seconds} 秒）`);
        return this.status;
      }

      let healthy = false;
      try {
        healthy = Boolean(
          await this._healthCheck(this.port, Math.min(this.healthTimeoutMs, Math.max(200, remaining))),
        );
      } catch {
        healthy = false;
      }

      if (this._attempt !== attempt) return this.status;
      if (!this.external && !this._child) return this.status;

      if (healthy) {
        this._setState('ready', '本地服务已就绪');
        return this.status;
      }

      const wait = Math.min(this.pollIntervalMs, Math.max(0, deadline - Date.now()));
      if (wait > 0) await delay(wait);
    }
  }

  /** 启动阶段失败：设置 failed 并结束本尝试启动的子进程。 */
  _fail(attempt, message) {
    if (this._attempt !== attempt) return;
    if (this._state === 'failed' || this._state === 'stopped') return;
    this._setState('failed', message);
    if (!this.external) this._killChild();
  }

  _launchChild(attempt) {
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
        if (this._child === child) this._child = null;
        this._closeLogsFor(child, false);
        if (this._attempt !== attempt) return;
        const reason = err && err.code === 'ENOENT' ? '未找到 java 命令，请确认已安装 Java 并加入 PATH' : (err && err.message) || '进程启动失败';
        if (this._state === 'starting' || this._state === 'ready') {
          this._setState('failed', `无法启动 Java 后端：${reason}`);
        }
      });

      child.once('exit', (code, signal) => {
        if (this._child === child) this._child = null;
        this._closeLogsFor(child, false);
        if (this._attempt !== attempt) return;
        if (this._state !== 'starting' && this._state !== 'ready') return;
        const reason = signal ? `信号 ${signal}` : `退出码 ${code}`;
        this._setState(
          'failed',
          this._state === 'starting' ? `后端进程启动失败（${reason}）` : `后端进程已退出（${reason}）`,
        );
      });
    }
    return child;
  }

  _attachLogs(child) {
    if (!child || !child.stdout || !child.stderr) return;
    let stream = null;
    try {
      const logsDir = path.join(this.dataDir, 'logs');
      this._fs.mkdirSync(logsDir, { recursive: true });
      stream = this._fs.createWriteStream(path.join(logsDir, 'server.log'), { flags: 'a' });
      stream.on('error', () => {});
      this._logStreams.set(child, stream);
    } catch {
      stream = null;
    }
    if (!stream) return;

    const forward = (chunk) => {
      try {
        stream.write(chunk);
      } catch {
        /* ignore */
      }
    };
    if (typeof child.stdout.on === 'function') child.stdout.on('data', forward);
    if (typeof child.stderr.on === 'function') child.stderr.on('data', forward);
  }

  _closeLogsFor(child, destroy) {
    const stream = this._logStreams.get(child);
    if (!stream) return;
    this._logStreams.delete(child);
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
};
