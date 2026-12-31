'use strict';

/**
 * AI 设置存储（仅主进程使用，不依赖 Electron）：
 * - <dataDir>/settings.json：非敏感字段（enabled / baseUrl / model / timeoutMs），原子写；
 * - <dataDir>/secrets/llm-key.dat：API Key 密文（版本头 + safeStorage.encryptString 输出），
 *   原子写临时文件后 rename，临时文件只含密文；明文 Key 不落盘、不进日志/错误消息。
 *
 * safeStorage 通过构造注入 adapter（{ isEncryptionAvailable, encryptString, decryptString }），
 * Node 单测可传假实现；不可用/加密失败时拒绝保存 Key，绝不降级明文。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_MS,
  validateBaseUrl,
  validateModel,
  validateTimeoutMs,
  validateApiKey,
} = require('./llm-config');

const SETTINGS_VERSION = 1;
const KEY_FILE_HEADER = 'BRIEFING-LLM-KEY-V1\n';
const KEY_FILE_HEADER_BUF = Buffer.from(KEY_FILE_HEADER, 'utf8');

const DEFAULT_LLM = Object.freeze({
  enabled: true,
  baseUrl: DEFAULT_BASE_URL,
  model: DEFAULT_MODEL,
  timeoutMs: DEFAULT_TIMEOUT_MS,
});

const SETTINGS_KEYS = Object.freeze(['enabled', 'baseUrl', 'model', 'timeoutMs']);
const ENCRYPTION_UNAVAILABLE_MESSAGE =
  '当前系统无法安全加密保存 API Key，请配置环境变量或稍后重试';

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function randomSuffix() {
  return `${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}`;
}

function writeFileAtomic(filePath, content, options = {}) {
  const dir = path.dirname(filePath);
  const tempPath = path.join(dir, `.${path.basename(filePath)}.${randomSuffix()}.tmp`);
  const modeOptions = typeof options.mode === 'number' ? { mode: options.mode } : {};
  try {
    if (typeof content === 'string') {
      fs.writeFileSync(tempPath, content, { ...modeOptions, encoding: 'utf8' });
    } else {
      fs.writeFileSync(tempPath, content, modeOptions);
    }
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      /* ignore cleanup failure */
    }
    throw err;
  }
}

class AiSettingsStore {
  /**
   * @param {string} dataDir
   * @param {object} [options]
   * @param {{isEncryptionAvailable: Function, encryptString: Function, decryptString: Function}|null} [options.safeStorage]
   * @param {() => Date} [options.now]
   */
  constructor(dataDir, options = {}) {
    if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
      throw new Error('AiSettingsStore requires a data directory');
    }
    const opts = options && typeof options === 'object' ? options : {};
    this.dataDir = dataDir;
    this.settingsPath = path.join(dataDir, 'settings.json');
    this.secretsDir = path.join(dataDir, 'secrets');
    this.keyPath = path.join(this.secretsDir, 'llm-key.dat');
    this.safeStorage = opts.safeStorage || null;
    this.now = typeof opts.now === 'function' ? opts.now : () => new Date();
  }

  _defaultSettings(exists, warning) {
    return {
      version: SETTINGS_VERSION,
      llm: { ...DEFAULT_LLM },
      offline: true,
      updated_at: null,
      exists,
      warning,
    };
  }

  /**
   * 读取并归一化设置；文件缺失/损坏/未知版本时回退默认值并标记 warning，绝不抛错。
   * @returns {{version: number, llm: {enabled: boolean, baseUrl: string, model: string, timeoutMs: number}, offline: boolean, updated_at: string|null, exists: boolean, warning: 'corrupt'|'unsupported-version'|null}}
   */
  readSettings() {
    let exists = false;
    try {
      exists = fs.existsSync(this.settingsPath);
    } catch {
      exists = false;
    }
    if (!exists) return this._defaultSettings(false, null);

    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'));
    } catch {
      return this._defaultSettings(true, 'corrupt');
    }
    if (!isPlainObject(raw)) return this._defaultSettings(true, 'corrupt');
    if (raw.version !== SETTINGS_VERSION) {
      return this._defaultSettings(
        true,
        raw.version === undefined ? 'corrupt' : 'unsupported-version',
      );
    }

    if (!isPlainObject(raw.llm)) return this._defaultSettings(true, 'corrupt');
    const llmRaw = raw.llm;
    const enabled =
      typeof llmRaw.enabled === 'boolean' ? llmRaw.enabled : DEFAULT_LLM.enabled;
    const baseChecked = validateBaseUrl(llmRaw.baseUrl);
    const baseUrl = baseChecked.ok ? baseChecked.value : DEFAULT_LLM.baseUrl;
    const modelChecked = validateModel(llmRaw.model);
    const model = modelChecked.ok ? modelChecked.value : DEFAULT_LLM.model;
    const timeoutChecked = validateTimeoutMs(llmRaw.timeoutMs);
    const timeoutMs = timeoutChecked.ok ? timeoutChecked.value : DEFAULT_LLM.timeoutMs;
    const updatedAt = typeof raw.updated_at === 'string' ? raw.updated_at : null;
    // 运行模式：缺省/非布尔回退默认离线（兼容旧 settings.json）。
    const offline = typeof raw.offline === 'boolean' ? raw.offline : true;

    return {
      version: SETTINGS_VERSION,
      llm: { enabled, baseUrl, model, timeoutMs },
      offline,
      updated_at: updatedAt,
      exists: true,
      warning: null,
    };
  }

  /**
   * 校验并原子保存非敏感 AI 设置与运行模式。
   * @param {{enabled: boolean, baseUrl: string, model: string, timeoutMs?: number|string|null}} llm
   * @param {{offline?: boolean}} [options] offline 省略时保留当前已保存模式（缺省离线 true）
   */
  saveSettings(llm, options = {}) {
    const invalidRequest = () => fail('INVALID_REQUEST', 'AI 设置请求格式无效');
    if (!isPlainObject(llm)) return invalidRequest();
    for (const key of Object.keys(llm)) {
      if (!SETTINGS_KEYS.includes(key)) return invalidRequest();
    }
    if (typeof llm.enabled !== 'boolean') return invalidRequest();
    const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
    for (const key of Object.keys(opts)) {
      if (key !== 'offline') return invalidRequest();
    }
    if (opts.offline !== undefined && typeof opts.offline !== 'boolean') return invalidRequest();

    const base = validateBaseUrl(llm.baseUrl);
    if (!base.ok) return fail(base.error.code, base.error.message);
    const model = validateModel(llm.model);
    if (!model.ok) return fail(model.error.code, model.error.message);
    const timeout = validateTimeoutMs(llm.timeoutMs);
    if (!timeout.ok) return fail(timeout.error.code, timeout.error.message);

    const offline =
      typeof opts.offline === 'boolean' ? opts.offline : this.readSettings().offline === true;

    try {
      const record = {
        version: SETTINGS_VERSION,
        llm: {
          enabled: llm.enabled,
          baseUrl: base.value,
          model: model.value,
          timeoutMs: timeout.value,
        },
        offline,
        updated_at: this.now().toISOString(),
      };
      fs.mkdirSync(this.dataDir, { recursive: true });
      writeFileAtomic(this.settingsPath, `${JSON.stringify(record, null, 2)}\n`);
    } catch {
      return fail('SETTINGS_SAVE_FAILED', '保存 AI 设置失败');
    }
    return { ok: true, data: this.readSettings() };
  }

  _isEncryptionAvailable() {
    const adapter = this.safeStorage;
    if (!adapter || (typeof adapter !== 'object' && typeof adapter !== 'function')) return false;
    if (typeof adapter.isEncryptionAvailable !== 'function') return false;
    try {
      return Boolean(adapter.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  _readKeyFile() {
    try {
      const buffer = fs.readFileSync(this.keyPath);
      return { exists: true, buffer };
    } catch (err) {
      if (err && err.code === 'ENOENT') return { exists: false, buffer: null };
      let exists = false;
      try {
        exists = fs.existsSync(this.keyPath);
      } catch {
        exists = false;
      }
      return { exists, buffer: null };
    }
  }

  _inspectKey(options = {}) {
    const verify = options.verify !== false;
    const encryptionAvailable = this._isEncryptionAvailable();
    const file = this._readKeyFile();
    const hasSavedKey = file.exists;
    if (!encryptionAvailable) {
      return {
        encryptionAvailable: false,
        hasSavedKey,
        keyState: hasSavedKey ? 'undecryptable' : 'unavailable',
        key: null,
      };
    }
    if (!hasSavedKey) {
      return { encryptionAvailable: true, hasSavedKey: false, keyState: 'none', key: null };
    }
    if (!file.buffer) {
      return {
        encryptionAvailable: true,
        hasSavedKey: true,
        keyState: 'undecryptable',
        key: null,
      };
    }
    try {
      if (file.buffer.length <= KEY_FILE_HEADER_BUF.length) throw new Error('invalid key file');
      const header = file.buffer.subarray(0, KEY_FILE_HEADER_BUF.length);
      if (!header.equals(KEY_FILE_HEADER_BUF)) throw new Error('invalid key header');
      const payload = file.buffer.subarray(KEY_FILE_HEADER_BUF.length);
      if (payload.length === 0) throw new Error('empty key payload');
      if (!verify) {
        // 仅做元数据检查：不调用 decryptString，不产生明文 Key；状态为暂定 saved（仅在不需要取明文时使用）。
        return { encryptionAvailable: true, hasSavedKey: true, keyState: 'saved', key: null };
      }
      if (!this.safeStorage || typeof this.safeStorage.decryptString !== 'function') {
        throw new Error('decrypt unavailable');
      }
      const decrypted = this.safeStorage.decryptString(Buffer.from(payload));
      if (typeof decrypted !== 'string' || decrypted.trim().length === 0) {
        throw new Error('invalid decrypted key');
      }
      return { encryptionAvailable: true, hasSavedKey: true, keyState: 'saved', key: decrypted };
    } catch {
      return {
        encryptionAvailable: true,
        hasSavedKey: true,
        keyState: 'undecryptable',
        key: null,
      };
    }
  }

  /** @returns {{encryptionAvailable: boolean, hasSavedKey: boolean, keyState: 'none'|'saved'|'undecryptable'|'unavailable'}} */
  getKeyInfo(options = {}) {
    try {
      const inspected = this._inspectKey(options && typeof options === 'object' ? options : {});
      return {
        encryptionAvailable: inspected.encryptionAvailable,
        hasSavedKey: inspected.hasSavedKey,
        keyState: inspected.keyState,
      };
    } catch {
      return { encryptionAvailable: false, hasSavedKey: false, keyState: 'unavailable' };
    }
  }

  /** 仅供主进程内存使用；失败/不可用/损坏时 key=null。 */
  getSavedKey() {
    try {
      const inspected = this._inspectKey();
      return {
        key: inspected.keyState === 'saved' && typeof inspected.key === 'string' ? inspected.key : null,
        keyState: inspected.keyState,
        hasSavedKey: inspected.hasSavedKey,
        encryptionAvailable: inspected.encryptionAvailable,
      };
    } catch {
      return { key: null, keyState: 'unavailable', hasSavedKey: false, encryptionAvailable: false };
    }
  }

  /**
   * 加密保存 API Key；失败时不写任何明文，错误中不含 Key。
   * @param {unknown} plain
   */
  saveKey(plain) {
    const checked = validateApiKey(plain);
    if (!checked.ok) return fail(checked.error.code, checked.error.message);
    const encryptionUnavailable = () =>
      fail('ENCRYPTION_UNAVAILABLE', ENCRYPTION_UNAVAILABLE_MESSAGE);
    if (!this._isEncryptionAvailable()) return encryptionUnavailable();

    let encrypted;
    try {
      if (!this.safeStorage || typeof this.safeStorage.encryptString !== 'function') {
        throw new Error('encrypt unavailable');
      }
      encrypted = this.safeStorage.encryptString(checked.value);
    } catch {
      return encryptionUnavailable();
    }

    let cipherBuffer;
    if (Buffer.isBuffer(encrypted)) {
      cipherBuffer = encrypted;
    } else if (encrypted instanceof Uint8Array) {
      cipherBuffer = Buffer.from(encrypted);
    } else {
      return encryptionUnavailable();
    }
    if (cipherBuffer.length === 0) return encryptionUnavailable();

    try {
      fs.mkdirSync(this.secretsDir, { recursive: true });
      const fileBuffer = Buffer.concat([KEY_FILE_HEADER_BUF, cipherBuffer]);
      writeFileAtomic(this.keyPath, fileBuffer, { mode: 0o600 });
    } catch {
      return fail('KEY_SAVE_FAILED', '保存 API Key 失败');
    }
    return {
      ok: true,
      data: { hasSavedKey: true, keyState: 'saved', encryptionAvailable: true },
    };
  }

  /** 删除密文文件；不存在也视为成功。 */
  clearKey() {
    let cleared = false;
    try {
      fs.unlinkSync(this.keyPath);
      cleared = true;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        return fail('KEY_CLEAR_FAILED', '清除 API Key 失败');
      }
    }
    const info = this.getKeyInfo();
    return { ok: true, data: { cleared, ...info } };
  }
}

module.exports = {
  AiSettingsStore,
  SETTINGS_VERSION,
  KEY_FILE_HEADER,
};
