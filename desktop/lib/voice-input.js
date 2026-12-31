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
const { spawn, spawnSync } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 20000;
const MAX_TRANSCRIPT_LENGTH = 500;
const MAX_STDOUT_CHARS = 64 * 1024;
const TEMP_PREFIX = 'briefing-voice-';
// 临时目录清理的有界重试退避（被子进程短暂占用时：finish 首次尝试 + close 尝试 + 这些定时重试）。
const DEFAULT_TEMP_RETRY_DELAYS_MS = Object.freeze([2000, 4000, 8000]);
const STALE_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
// 脚本在真正开始录音前输出的就绪标记行（主进程据此通知界面“正在聆听”）。
const READY_EVENT_MARKER = '{"event":"ready"}';

function defaultCreateTempWav() {
  // 目录名带主进程 PID：下次启动时可就地区分死亡进程遗留与仍存活实例的临时目录。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEMP_PREFIX}${process.pid}-`));
  return {
    dir,
    wavPath: path.join(dir, 'audio.wav'),
    finishFlagPath: path.join(dir, 'finish.flag'),
  };
}

function defaultIsProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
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
 * 清理语音临时条目（只处理 tmpDir 下以 `briefing-voice-` 开头的文件/目录，失败静默忽略）：
 * - 带主进程 PID 前缀 `briefing-voice-<pid>-*` 的条目：所属进程已退出则立即清理，仍存活则跳过；
 * - 其它同前缀条目（旧格式遗留或脚本回退 WAV）：mtime 超过 maxAgeMs 才清理（maxAgeMs=0 立即清理）。
 * @param {{tmpDir?: string, maxAgeMs?: number, fs?: object, now?: number, isPidAlive?: (pid: number) => boolean, ownPid?: number}} [options]
 */
function cleanupStaleVoiceTempDirs(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const tmpDir = typeof opts.tmpDir === 'string' && opts.tmpDir ? opts.tmpDir : os.tmpdir();
  const maxAgeMs =
    Number.isFinite(opts.maxAgeMs) && opts.maxAgeMs >= 0 ? opts.maxAgeMs : STALE_TEMP_MAX_AGE_MS;
  const fsImpl = opts.fs || fs;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const isPidAlive = typeof opts.isPidAlive === 'function' ? opts.isPidAlive : defaultIsProcessAlive;
  const ownPid = Number.isInteger(opts.ownPid) && opts.ownPid > 0 ? opts.ownPid : process.pid;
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
    const pidMatch = /^briefing-voice-(\d+)-/.exec(name);
    try {
      const stat = fsImpl.statSync(full);
      if (!stat.isDirectory() && !stat.isFile()) continue;
      if (pidMatch) {
        const pid = Number(pidMatch[1]);
        if (pid === ownPid) continue; // 本进程仍可能在用/清理中
        let alive = false;
        try {
          alive = Boolean(isPidAlive(pid));
        } catch {
          alive = true; // 无法判断时保守跳过
        }
        if (alive) continue;
      } else if (maxAgeMs > 0 && now - stat.mtimeMs < maxAgeMs) {
        continue;
      }
      fsImpl.rmSync(full, { recursive: stat.isDirectory(), force: true, maxRetries: 2, retryDelay: 100 });
      removed += 1;
    } catch {
      /* 忽略单个条目失败 */
    }
  }
  return removed;
}

function hasVoiceTempEntries(tmpDir) {
  try {
    return fs.readdirSync(tmpDir).some((name) => typeof name === 'string' && name.startsWith(TEMP_PREFIX));
  } catch {
    return false;
  }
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
  VOICE_TEMP_PATH_UNSUPPORTED:
    '当前系统临时目录无法被语音引擎读取，且应用安装目录不可写；请将应用安装到用户目录或手动输入',
  VOICE_NO_AUDIO: '未检测到可用的麦克风，请检查系统录音设备',
  VOICE_NO_SPEECH: '没有听到清楚的内容，请重试',
  VOICE_TIMEOUT: '语音输入超时，请重试',
  VOICE_CANCELLED: '已取消语音输入',
  VOICE_BUSY: '语音输入正在进行中',
  VOICE_FAILED: '语音识别失败，请重试或手动输入',
});

const ENGINE_FAILURE_CODES = Object.freeze({
  MODEL_MISSING: 'VOICE_MODEL_MISSING',
  TEMP_PATH_UNSUPPORTED: 'VOICE_TEMP_PATH_UNSUPPORTED',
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
   * @param {() => {dir: string, wavPath: string, finishFlagPath?: string}} [options.createTempWav]
   * @param {(dir: string) => boolean} [options.removeTempWav]
   * @param {number[]} [options.tempRetryDelaysMs]  临时目录清理失败后的退避序列（默认 [2000, 4000, 8000]）
   * @param {string|null} [options.taskkillPath]     System32 下 taskkill.exe 绝对路径（用于终止子进程树）
   * @param {(child: object) => void} [options.terminateProcessTree] 可注入的进程树终止实现（单测用）
   * @param {Function} [options.spawnSync]           可注入的 spawnSync（单测用）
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
    this.taskkillPath =
      typeof opts.taskkillPath === 'string' && opts.taskkillPath.trim().length > 0
        ? opts.taskkillPath.trim()
        : null;
    this.platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
    this.disabled = Boolean(opts.disabled);
    this.timeoutMs =
      Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
    this.spawn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
    this._spawnSync = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;
    this.fs = opts.fs || fs;
    this.logger = opts.logger || null;
    this.childEnv =
      opts.childEnv && typeof opts.childEnv === 'object' ? opts.childEnv : buildChildEnv(process.env);
    this.createTempWav = typeof opts.createTempWav === 'function' ? opts.createTempWav : defaultCreateTempWav;
    this.removeTempWav = typeof opts.removeTempWav === 'function' ? opts.removeTempWav : defaultRemoveTempWav;
    const retryDelays = Array.isArray(opts.tempRetryDelaysMs)
      ? opts.tempRetryDelaysMs.filter((n) => Number.isFinite(n) && n >= 0)
      : [];
    this.tempRetryDelaysMs = retryDelays.length > 0 ? retryDelays.slice() : DEFAULT_TEMP_RETRY_DELAYS_MS.slice();
    this.terminateProcessTree =
      typeof opts.terminateProcessTree === 'function' ? opts.terminateProcessTree : null;
    this.child = null;
    this._active = null;
  }

  /**
   * 终止识别子进程及其派生的引擎进程。Windows 下 Node 的 child.kill() 只杀 PowerShell 本身，
   * 因此优先用可信 System32 taskkill.exe /T /F 结束整个进程树，再调用 child.kill() 兜底。
   */
  _killChild(child) {
    if (!child) return;
    try {
      if (this.terminateProcessTree) {
        this.terminateProcessTree(child);
      } else if (this.taskkillPath && Number.isInteger(child.pid) && child.pid > 0) {
        this._spawnSync(this.taskkillPath, ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 2000,
        });
      }
    } catch {
      /* ignore */
    }
    try {
      if (typeof child.kill === 'function') child.kill();
    } catch {
      /* ignore */
    }
  }

  /**
   * 尝试清理一次性临时目录，同时兜底清理引擎目录中脚本非 ASCII 回退创建的同前缀文件
   * （同一时间只允许一个会话，会话结束/关闭时引擎目录中的 briefing-voice-* 均属遗留）。
   * 只有临时目录与引擎目录都无残留时才返回 true，否则由调用方安排 close/退避重试。
   */
  _cleanupTemp(tempDir) {
    let removed = true;
    if (tempDir) {
      try {
        removed = this.removeTempWav(tempDir) !== false;
      } catch {
        removed = false;
      }
    }
    let engineClean = true;
    try {
      if (this.engineDir) {
        cleanupStaleVoiceTempDirs({ tmpDir: this.engineDir, maxAgeMs: 0 });
        engineClean = !hasVoiceTempEntries(this.engineDir);
      }
    } catch {
      engineClean = false;
    }
    return removed && engineClean;
  }

  _clearTempRetries(active) {
    if (!active || !Array.isArray(active.tempTimers)) return;
    for (const timer of active.tempTimers) {
      try {
        clearTimeout(timer);
      } catch {
        /* ignore */
      }
    }
    active.tempTimers = [];
  }

  /** 成功清理后停止所有重试；失败则按 tempRetryDelaysMs 依次安排有界退避重试。 */
  _handleTempCleanup(active) {
    if (!active) return true;
    if (active.tempCleaned) return true;
    if (this._cleanupTemp(active.tempDir)) {
      active.tempCleaned = true;
      this._clearTempRetries(active);
      return true;
    }
    return false;
  }

  _scheduleTempRetries(active) {
    if (!active || active.tempCleaned || active.tempRetryChainStarted) return;
    active.tempRetryChainStarted = true;
    const scheduleNext = () => {
      if (active.tempCleaned) return;
      const index = active.tempRetryIndex;
      if (index >= this.tempRetryDelaysMs.length) return;
      active.tempRetryIndex += 1;
      let timer = null;
      try {
        timer = setTimeout(() => {
          active.tempTimers = active.tempTimers.filter((item) => item !== timer);
          if (active.tempCleaned) return;
          if (!this._handleTempCleanup(active)) scheduleNext();
        }, this.tempRetryDelaysMs[index]);
        if (typeof timer.unref === 'function') timer.unref();
        active.tempTimers.push(timer);
      } catch {
        /* 忽略定时器失败 */
      }
    };
    scheduleNext();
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
    const finishFlagPath =
      typeof temp.finishFlagPath === 'string' && temp.finishFlagPath
        ? temp.finishFlagPath
        : path.join(temp.dir, 'finish.flag');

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
            '-FinishFlagPath',
            finishFlagPath,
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
        finishFlagPath,
        finishRequested: false,
        tempCleaned: false,
        tempRetryChainStarted: false,
        tempRetryIndex: 0,
        tempTimers: [],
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
        // 正常/异常/超时/取消统一清理一次性临时目录；仍被占用时按退避序列重试（close 时也会立即再试）。
        if (!this._handleTempCleanup(active)) this._scheduleTempRetries(active);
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
            this._killChild(child);
            this._handleTempCleanup(active);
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
        this._handleTempCleanup(active);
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
        this._killChild(child);
        this._handleTempCleanup(active);
      }, this.timeoutMs);
    });
  }

  /**
   * 请求结束当前录音，但保留已经录下的声音并继续识别。
   * 通过一次性会话目录中的哨兵文件通知 PowerShell 录音循环；重复请求幂等。
   * @returns {boolean} 当前有可结束的会话时返回 true
   */
  finish() {
    const active = this._active;
    if (!active || active.settled) return false;
    if (active.finishRequested) return true;
    try {
      if (!active.finishFlagPath || typeof this.fs.writeFileSync !== 'function') return false;
      this.fs.writeFileSync(active.finishFlagPath, 'finish', 'utf8');
      active.finishRequested = true;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 取消当前识别会话并丢弃录音（不计入“结束录音并识别”，后者用 finish()）。
   * 若没有进行中的会话返回 false。
   * @returns {boolean}
   */
  cancel() {
    const active = this._active;
    if (!active) return false;
    if (typeof active.finish === 'function') active.finish(failure('VOICE_CANCELLED'));
    this._killChild(active.child);
    this._handleTempCleanup(active);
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
