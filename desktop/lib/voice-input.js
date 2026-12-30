'use strict';

/**
 * 语音键入管理器（主进程能力，不依赖 Electron，便于单测）。
 *
 * 只做「语音 → 文本」录入：由 PowerShell 脚本用 Windows waveIn 录制默认麦克风、
 * 通过随应用分发的 sherpa-onnx + 中文 zipformer-ctc 模型在本机离线识别并返回一段
 * 文字；音频仅写入主进程创建的一次性临时目录，识别结束（含取消/超时/异常）后
 * 立即删除；不联网、不写日志，也不把识别文本写入日志或发送给后端。
 *
 * 所有结果统一为 { ok: true, data } 或 { ok: false, error: { code, message } }，
 * 与 IPC/API 包络一致；错误消息只使用固定中文文案，不泄露 PowerShell stderr
 * 或本机路径。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 20000;
const MAX_TRANSCRIPT_LENGTH = 500;
const MAX_STDOUT_CHARS = 64 * 1024;
const TEMP_PREFIX = 'briefing-voice-';
const TEMP_RETRY_DELAY_MS = 2000;
const STALE_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// 脚本在真正开始录音前输出的就绪标记行（主进程据此通知界面“正在聆听”）。
const READY_EVENT_MARKER = '{"event":"ready"}';

function defaultCreateTempWav() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
  return { dir, wavPath: path.join(dir, 'audio.wav') };
}

function defaultRemoveTempWav(dir) {
  if (typeof dir !== 'string' || !dir) return true;
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
  } catch {
    /* 可能仍被正在退出的子进程占用，由调用方安排重试 */
  }
  try {
    return !fs.existsSync(dir);
  } catch {
    return false;
  }
}

/**
 * 清理上次异常退出遗留的语音临时目录/文件（默认只清理 24 小时前的 `briefing-voice-*`）。
 * 仅操作 tmpDir 下带固定前缀的条目，失败时静默忽略。
 * @param {{tmpDir?: string, maxAgeMs?: number, fs?: object, now?: number}} [options]
 */
function cleanupStaleVoiceTempDirs(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const tmpDir = typeof opts.tmpDir === 'string' && opts.tmpDir ? opts.tmpDir : os.tmpdir();
  const maxAgeMs =
    Number.isFinite(opts.maxAgeMs) && opts.maxAgeMs >= 0 ? opts.maxAgeMs : STALE_TEMP_MAX_AGE_MS;
  const fsImpl = opts.fs || fs;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  let removed = 0;
  let entries = [];
  try {
    entries = fsImpl.readdirSync(tmpDir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (typeof name !== 'string' || !name.startsWith(TEMP_PREFIX)) continue;
    const full = path.join(tmpDir, name);
    try {
      const stat = fsImpl.statSync(full);
      if (!stat.isDirectory() && !stat.isFile()) continue;
      if (now - stat.mtimeMs < maxAgeMs) continue;
      fsImpl.rmSync(full, { recursive: stat.isDirectory(), force: true, maxRetries: 2, retryDelay: 100 });
      removed += 1;
    } catch {
      /* 忽略单个目录失败 */
    }
  }
  return removed;
}

// 传给识别子进程的最小环境变量白名单：不继承任何 API key、BRIEFING_* 或用户自定义密钥。
const CHILD_ENV_WHITELIST = new Set([
  'systemroot',
  'windir',
  'systemdrive',
  'path',
  'temp',
  'tmp',
  'userprofile',
  'appdata',
  'localappdata',
  'programfiles',
  'programfiles(x86)',
  'commonprogramfiles',
  'commonprogramfiles(x86)',
  'comspec',
  'pathext',
  'os',
  'number_of_processors',
  'processor_architecture',
  'homedrive',
  'homepath',
]);

function buildChildEnv(sourceEnv) {
  const source = sourceEnv && typeof sourceEnv === 'object' ? sourceEnv : {};
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value !== 'string') continue;
    if (CHILD_ENV_WHITELIST.has(key.toLowerCase())) env[key] = value;
  }
  return env;
}

const ERROR_MESSAGES = Object.freeze({
  VOICE_DISABLED: '语音输入已禁用',
  VOICE_UNSUPPORTED: '当前系统不支持语音输入，可使用 Windows 语音键入（Win+H）',
  VOICE_UNAVAILABLE: '语音输入暂不可用，请稍后重试或手动输入',
  VOICE_MODEL_MISSING: '语音识别模型缺失，请重新安装应用或手动输入',
  VOICE_NO_AUDIO: '未检测到可用的麦克风，请检查系统录音设备',
  VOICE_NO_SPEECH: '没有听到清楚的内容，请重试',
  VOICE_TIMEOUT: '语音输入超时，请重试',
  VOICE_CANCELLED: '已取消语音输入',
  VOICE_BUSY: '语音输入正在进行中',
  VOICE_FAILED: '语音识别失败，请重试或手动输入',
});

const ENGINE_FAILURE_CODES = Object.freeze({
  MODEL_MISSING: 'VOICE_MODEL_MISSING',
  NO_AUDIO_DEVICE: 'VOICE_NO_AUDIO',
  NO_SPEECH: 'VOICE_NO_SPEECH',
  ENGINE_ERROR: 'VOICE_FAILED',
});

function failure(code) {
  const safeCode = Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, code) ? code : 'VOICE_FAILED';
  return { ok: false, error: { code: safeCode, message: ERROR_MESSAGES[safeCode] } };
}

function success(text, confidence) {
  const data = { text };
  if (typeof confidence === 'number' && Number.isFinite(confidence)) {
    data.confidence = confidence;
  }
  return { ok: true, data };
}

/**
 * 清洗识别文本：控制字符→空格、空白折叠、去掉首尾空白，按码点截断（避免拆开 emoji）。
 * @param {unknown} value
 * @param {number} [maxLength]
 */
function sanitizeTranscript(value, maxLength = MAX_TRANSCRIPT_LENGTH) {
  if (typeof value !== 'string') return '';
  const limit =
    Number.isInteger(maxLength) && maxLength > 0 ? maxLength : MAX_TRANSCRIPT_LENGTH;
  let text = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  const chars = Array.from(text);
  if (chars.length > limit) {
    text = chars.slice(0, limit).join('').trim();
  }
  return text;
}

/**
 * 解析 PowerShell 脚本的 stdout。脚本正常输出单行 JSON；为容忍前置警告，
 * 从后往前寻找最后一个可解析的 JSON 对象。
 * @param {unknown} stdout
 */
function parseEngineOutput(stdout) {
  if (typeof stdout !== 'string') return { ok: false, code: 'ENGINE_ERROR' };
  const lines = stdout
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    if (parsed.ok === true) {
      const text = sanitizeTranscript(parsed.text);
      if (!text) return { ok: false, code: 'NO_SPEECH' };
      if (typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)) {
        return { ok: true, text, confidence: parsed.confidence };
      }
      return { ok: true, text };
    }
    if (parsed.ok === false && typeof parsed.code === 'string') {
      return { ok: false, code: parsed.code };
    }
  }
  return { ok: false, code: 'ENGINE_ERROR' };
}

function engineFailureToEnvelope(code) {
  const mapped = ENGINE_FAILURE_CODES[code] || 'VOICE_FAILED';
  return failure(mapped);
}

class VoiceInputManager {
  /**
   * @param {object} options
   * @param {string} options.scriptPath           PowerShell 识别脚本绝对路径
   * @param {string} [options.engineDir]           本地识别引擎目录（含 bin/ 与 model/）
   * @param {string} [options.powershellPath]       powershell.exe 路径（默认从 PATH 查找；主进程传入 System32 绝对路径）
   * @param {string} [options.platform]
   * @param {boolean} [options.disabled]           BRIEFING_DISABLE_VOICE=1
   * @param {number} [options.timeoutMs]
   * @param {Function} [options.spawn]
   * @param {object} [options.fs]
   * @param {{warn?: Function}|null} [options.logger]
   * @param {() => {dir: string, wavPath: string}} [options.createTempWav]
   * @param {(dir: string) => boolean} [options.removeTempWav]
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.scriptPath = typeof opts.scriptPath === 'string' ? opts.scriptPath : '';
    this.engineDir =
      typeof opts.engineDir === 'string' && opts.engineDir.trim().length > 0
        ? opts.engineDir.trim()
        : '';
    // 必须由主进程显式注入可信 PowerShell 绝对路径；未提供/null/空值时失败关闭，不回退 PATH。
    this.powershellPath =
      typeof opts.powershellPath === 'string' && opts.powershellPath.trim().length > 0
        ? opts.powershellPath.trim()
        : null;
    this.platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
    this.disabled = Boolean(opts.disabled);
    this.timeoutMs =
      Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
    this.spawn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
    this.fs = opts.fs || fs;
    this.logger = opts.logger || null;
    this.childEnv =
      opts.childEnv && typeof opts.childEnv === 'object' ? opts.childEnv : buildChildEnv(process.env);
    this.createTempWav = typeof opts.createTempWav === 'function' ? opts.createTempWav : defaultCreateTempWav;
    this.removeTempWav = typeof opts.removeTempWav === 'function' ? opts.removeTempWav : defaultRemoveTempWav;
    this.child = null;
    this._active = null;
  }

  _cleanupTemp(tempDir) {
    if (!tempDir) return true;
    try {
      return this.removeTempWav(tempDir) !== false;
    } catch {
      return false;
    }
  }

  _scheduleTempCleanup(tempDir) {
    try {
      const timer = setTimeout(() => {
        this._cleanupTemp(tempDir);
      }, TEMP_RETRY_DELAY_MS);
      if (typeof timer.unref === 'function') timer.unref();
    } catch {
      /* 忽略定时器失败 */
    }
  }

  _logFixed(message) {
    try {
      const logger = this.logger || (typeof console !== 'undefined' ? console : null);
      if (logger && typeof logger.warn === 'function') {
        logger.warn(message);
      }
    } catch {
      /* 日志失败不影响语音流程 */
    }
  }

  isActive() {
    return Boolean(this._active);
  }

  /**
   * 开始一次语音识别并等待结果。同一时间只允许一个会话。
   * @param {{onReady?: () => void}} [options] onReady：识别脚本真正开始录音时回调一次
   * @returns {Promise<{ok: true, data: {text: string, confidence?: number}} | {ok: false, error: {code: string, message: string}}>}
   */
  listen(options = {}) {
    if (this.disabled) return Promise.resolve(failure('VOICE_DISABLED'));
    if (this.platform !== 'win32') return Promise.resolve(failure('VOICE_UNSUPPORTED'));
    if (!this.scriptPath) return Promise.resolve(failure('VOICE_UNAVAILABLE'));
    let exists = false;
    try {
      exists = this.fs.existsSync(this.scriptPath);
    } catch {
      exists = false;
    }
    if (!exists) return Promise.resolve(failure('VOICE_UNAVAILABLE'));
    if (!this.powershellPath) return Promise.resolve(failure('VOICE_UNAVAILABLE'));
    if (!this.engineDir) return Promise.resolve(failure('VOICE_UNAVAILABLE'));
    if (this._active) return Promise.resolve(failure('VOICE_BUSY'));

    let temp = null;
    try {
      temp = this.createTempWav();
    } catch {
      temp = null;
    }
    if (!temp || typeof temp.dir !== 'string' || typeof temp.wavPath !== 'string' || !temp.dir) {
      return Promise.resolve(failure('VOICE_FAILED'));
    }

    return new Promise((resolve) => {
      let child;
      try {
        child = this.spawn(
          this.powershellPath,
          [
            '-NoLogo',
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            this.scriptPath,
            '-EngineDir',
            this.engineDir,
            '-TempWavPath',
            temp.wavPath,
          ],
          { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: this.childEnv },
        );
      } catch {
        this._cleanupTemp(temp.dir);
        resolve(failure('VOICE_FAILED'));
        return;
      }
      if (!child || typeof child.on !== 'function') {
        this._cleanupTemp(temp.dir);
        resolve(failure('VOICE_FAILED'));
        return;
      }

      const listenOptions = options && typeof options === 'object' ? options : {};
      const active = {
        child,
        settled: false,
        stdout: '',
        timer: null,
        finish: null,
        tempDir: temp.dir,
        tempRetryScheduled: false,
        onReady: typeof listenOptions.onReady === 'function' ? listenOptions.onReady : null,
        readyEmitted: false,
      };

      const finish = (envelope) => {
        if (active.settled) return;
        active.settled = true;
        if (active.timer) {
          clearTimeout(active.timer);
          active.timer = null;
        }
        if (this._active === active) this._active = null;
        if (this.child === child) this.child = null;
        // 正常/异常/超时/取消统一清理一次性临时目录；被子进程占用时安排延迟重试。
        if (!this._cleanupTemp(active.tempDir) && !active.tempRetryScheduled) {
          active.tempRetryScheduled = true;
          this._scheduleTempCleanup(active.tempDir);
        }
        resolve(envelope);
      };
      active.finish = finish;

      this.child = child;
      this._active = active;

      const toStringChunk = (chunk) => {
        if (typeof chunk === 'string') return chunk;
        try {
          return Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        } catch {
          return '';
        }
      };

      if (child.stdout && typeof child.stdout.on === 'function') {
        if (typeof child.stdout.setEncoding === 'function') child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          if (active.settled) return;
          active.stdout += toStringChunk(chunk);
          if (active.onReady && !active.readyEmitted && active.stdout.includes(READY_EVENT_MARKER)) {
            active.readyEmitted = true;
            try {
              active.onReady();
            } catch {
              /* 就绪回调异常不影响识别流程 */
            }
          }
          if (active.stdout.length > MAX_STDOUT_CHARS) {
            this._logFixed('[voice] recognition output too large');
            finish(failure('VOICE_FAILED'));
            try {
              child.kill();
            } catch {
              /* ignore */
            }
          }
        });
      }
      if (child.stderr && typeof child.stderr.on === 'function') {
        // 丢弃 stderr 内容：可能包含本机路径或引擎细节，不记录、不返回渲染进程。
        if (typeof child.stderr.resume === 'function') child.stderr.resume();
        child.stderr.on('data', () => {});
      }

      child.on('error', () => {
        this._logFixed('[voice] failed to start recognizer');
        finish(failure('VOICE_FAILED'));
      });

      child.on('close', (code) => {
        // 子进程退出后再尝试清理一次（超时/取消时文件句柄此时已释放）。
        if (active.tempRetryScheduled) this._cleanupTemp(active.tempDir);
        if (active.settled) return;
        if (code !== 0 && !active.stdout.trim()) {
          this._logFixed('[voice] recognizer exited unexpectedly');
          finish(failure('VOICE_FAILED'));
          return;
        }
        const parsed = parseEngineOutput(active.stdout);
        if (parsed.ok) {
          finish(success(parsed.text, parsed.confidence));
          return;
        }
        finish(engineFailureToEnvelope(parsed.code));
      });

      active.timer = setTimeout(() => {
        if (active.settled) return;
        finish(failure('VOICE_TIMEOUT'));
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      }, this.timeoutMs);
    });
  }

  /**
   * 取消/停止当前识别会话。若没有进行中的会话返回 false。
   * @returns {boolean}
   */
  cancel() {
    const active = this._active;
    if (!active) return false;
    if (typeof active.finish === 'function') active.finish(failure('VOICE_CANCELLED'));
    try {
      if (active.child && typeof active.child.kill === 'function') active.child.kill();
    } catch {
      /* ignore */
    }
    return true;
  }
}

module.exports = {
  VoiceInputManager,
  DEFAULT_TIMEOUT_MS,
  MAX_TRANSCRIPT_LENGTH,
  TEMP_PREFIX,
  ERROR_MESSAGES,
  sanitizeTranscript,
  parseEngineOutput,
  engineFailureToEnvelope,
  buildChildEnv,
  cleanupStaleVoiceTempDirs,
};
