'use strict';

/**
 * LLM 配置校验与环境变量/设置合并（纯 Node，无 Electron 依赖）。
 *
 * 安全约束与 Java 端 OpenAiCompatibleClient 保持一致：
 * - Base URL 仅允许 https:；仅当主机为回环地址时允许 http:；
 * - 拒绝 userinfo、查询串、片段、缺失主机、非 http(s) 协议、空白/控制字符与超长值；
 * - 回环判断逐条复刻 OpenAiCompatibleClient.isLoopbackHost（不做 DNS 解析）；
 * - 错误信息固定，绝不回显 API Key 或环境变量的值。
 */

const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-chat';
const DEFAULT_TIMEOUT_MS = 20000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 120000;
const MAX_BASE_URL_LENGTH = 512;
const MAX_MODEL_LENGTH = 128;
const MAX_API_KEY_LENGTH = 512;

const INVALID_BASE_URL_MESSAGE = '请输入合法的 Base URL';
const INSECURE_BASE_URL_MESSAGE = 'Base URL 必须使用 HTTPS（仅本机回环地址允许 HTTP）';
const INVALID_MODEL_MESSAGE = '请输入模型名';
const INVALID_MODEL_CHARS_MESSAGE = '模型名包含不支持的字符';
const INVALID_MODEL_LENGTH_MESSAGE = '模型名不能超过 128 个字符';
const INVALID_TIMEOUT_MESSAGE = '请求超时需为 1000–120000 之间的整数（毫秒）';
const INVALID_API_KEY_MESSAGE = '请输入 API Key';
const INVALID_API_KEY_FORMAT_MESSAGE = 'API Key 格式无效';

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

// 空白 + C0/C1 控制字符。
const WHITESPACE_OR_CONTROL_RE = /[\s\u0000-\u001f\u007f-\u009f]/;

function isIpv4Loopback(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  let first = -1;
  for (let i = 0; i < 4; i += 1) {
    const part = parts[i];
    if (part.length === 0 || part.length > 3) return false;
    for (let j = 0; j < part.length; j += 1) {
      const code = part.charCodeAt(j);
      if (code < 0x30 || code > 0x39) return false;
    }
    const value = Number.parseInt(part, 10);
    if (value > 255) return false;
    if (i === 0) first = value;
  }
  return first === 127;
}

function parseIpv6Groups(part) {
  if (part === '') return [];
  const raw = part.split(':');
  const groups = [];
  for (const group of raw) {
    if (group.length === 0 || group.length > 4) return null;
    let value = 0;
    for (let i = 0; i < group.length; i += 1) {
      const ch = group[i];
      let digit;
      if (ch >= '0' && ch <= '9') digit = ch.charCodeAt(0) - 0x30;
      else if (ch >= 'a' && ch <= 'f') digit = ch.charCodeAt(0) - 0x57;
      else return null;
      value = (value << 4) | digit;
    }
    groups.push(value);
  }
  return groups;
}

function isIpv6Loopback(host) {
  if (host.includes('%')) return false; // 拒绝 zone id
  for (let i = 0; i < host.length; i += 1) {
    const ch = host[i];
    const allowed =
      (ch >= '0' && ch <= '9') ||
      (ch >= 'a' && ch <= 'f') ||
      ch === ':' ||
      ch === '.';
    if (!allowed) return false;
  }
  if (host.includes('.')) {
    const colon = host.lastIndexOf(':');
    if (colon < 0) return false;
    const prefix = host.slice(0, colon);
    const embeddedV4 = host.slice(colon + 1);
    const loopbackPrefix =
      prefix === '::ffff' || prefix === '0:0:0:0:0:ffff' || prefix === '::';
    return loopbackPrefix && isIpv4Loopback(embeddedV4);
  }
  const halves = host.split('::');
  if (halves.length > 2) return false;
  const left = parseIpv6Groups(halves[0]);
  const right = halves.length === 2 ? parseIpv6Groups(halves[1]) : [];
  if (left === null || right === null) return false;
  const groups = new Array(8).fill(0);
  if (halves.length === 1) {
    if (left.length !== 8) return false;
    for (let i = 0; i < 8; i += 1) groups[i] = left[i];
  } else {
    if (left.length + right.length > 7) return false; // "::" 至少压缩一组
    for (let i = 0; i < left.length; i += 1) groups[i] = left[i];
    const offset = 8 - right.length;
    for (let i = 0; i < right.length; i += 1) groups[offset + i] = right[i];
  }
  for (let i = 0; i < 7; i += 1) {
    if (groups[i] !== 0) return false;
  }
  return groups[7] === 1;
}

/**
 * 回环主机判断，逐条复刻 Java OpenAiCompatibleClient.isLoopbackHost。
 * @param {unknown} rawHost
 * @returns {boolean}
 */
function isLoopbackHost(rawHost) {
  if (typeof rawHost !== 'string') return false;
  // 与 Java String.trim() 一致：仅去除首尾 <= U+0020 的字符。
  let host = rawHost.replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, '').toLowerCase();
  if (host.startsWith('[') && host.endsWith(']') && host.length > 2) {
    host = host.slice(1, -1);
  }
  if (host === 'localhost') return true;
  if (host.includes(':')) return isIpv6Loopback(host);
  return isIpv4Loopback(host);
}

/**
 * 校验并规范化 Base URL。
 * @param {unknown} value
 * @returns {{ok: true, value: string} | {ok: false, error: {code: string, message: string}}}
 */
function validateBaseUrl(value) {
  const invalid = fail('INVALID_BASE_URL', INVALID_BASE_URL_MESSAGE);
  if (typeof value !== 'string') return invalid;
  const trimmed = value.trim();
  if (trimmed.length === 0) return invalid;
  if (trimmed.length > MAX_BASE_URL_LENGTH) return invalid;
  if (WHITESPACE_OR_CONTROL_RE.test(trimmed)) return invalid;
  if (trimmed.includes('\\')) return invalid;
  if (trimmed.includes('?') || trimmed.includes('#')) return invalid;
  if (/%(?![0-9A-Fa-f]{2})/.test(trimmed)) return invalid;

  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(trimmed);
  if (!schemeMatch) return invalid;
  const scheme = schemeMatch[1].toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') return invalid;

  // 去除末尾多余斜杠（与 Java resolveEndpoint 的 while 循环一致）。
  let normalized = trimmed;
  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  const afterScheme = normalized.slice(schemeMatch[0].length);
  if (!afterScheme) return invalid;

  const slashIndex = afterScheme.indexOf('/');
  const authority = slashIndex === -1 ? afterScheme : afterScheme.slice(0, slashIndex);
  if (!authority) return invalid;
  if (authority.includes('@')) return invalid; // 拒绝 userinfo

  let rawHost;
  let portPart = null;
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close === -1) return invalid;
    rawHost = authority.slice(0, close + 1);
    const rest = authority.slice(close + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return invalid;
      portPart = rest.slice(1);
    }
  } else {
    const colon = authority.indexOf(':');
    if (colon !== -1) {
      if (authority.indexOf(':', colon + 1) !== -1) return invalid;
      rawHost = authority.slice(0, colon);
      portPart = authority.slice(colon + 1);
    } else {
      rawHost = authority;
    }
  }
  if (!rawHost) return invalid;
  if (portPart !== null) {
    if (!/^\d{1,5}$/.test(portPart)) return invalid;
    const portNumber = Number.parseInt(portPart, 10);
    if (portNumber < 1 || portNumber > 65535) return invalid;
  }

  // 主机字符限制（与 Java URI.getHost 的保守范围对齐，拒绝非 ASCII / zone id / 百分号编码主机）。
  if (rawHost.startsWith('[')) {
    if (!rawHost.endsWith(']')) return invalid;
    const inner = rawHost.slice(1, -1);
    if (inner.length === 0 || !/^[0-9A-Fa-f:.]+$/.test(inner)) return invalid;
  } else if (!/^[A-Za-z0-9.-]+$/.test(rawHost)) {
    return invalid;
  }

  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== `${scheme}:`) return invalid;
    if (!parsed.hostname) return invalid;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return invalid;
  } catch {
    return invalid;
  }

  if (scheme === 'http' && !isLoopbackHost(rawHost)) {
    return fail('INSECURE_BASE_URL', INSECURE_BASE_URL_MESSAGE);
  }
  return { ok: true, value: normalized };
}

/**
 * 校验模型名。
 * @param {unknown} value
 * @returns {{ok: true, value: string} | {ok: false, error: {code: string, message: string}}}
 */
function validateModel(value) {
  if (typeof value !== 'string') return fail('INVALID_MODEL', INVALID_MODEL_MESSAGE);
  const trimmed = value.trim();
  if (trimmed.length === 0) return fail('INVALID_MODEL', INVALID_MODEL_MESSAGE);
  if (trimmed.length > MAX_MODEL_LENGTH) {
    return fail('INVALID_MODEL', INVALID_MODEL_LENGTH_MESSAGE);
  }
  if (WHITESPACE_OR_CONTROL_RE.test(trimmed)) {
    return fail('INVALID_MODEL', INVALID_MODEL_CHARS_MESSAGE);
  }
  return { ok: true, value: trimmed };
}

/**
 * 校验超时（毫秒）。
 * @param {unknown} value
 * @returns {{ok: true, value: number} | {ok: false, error: {code: string, message: string}}}
 */
function validateTimeoutMs(value) {
  const invalid = fail('INVALID_TIMEOUT', INVALID_TIMEOUT_MESSAGE);
  if (value === null || value === undefined) {
    return { ok: true, value: DEFAULT_TIMEOUT_MS };
  }
  let numeric;
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) return invalid;
    numeric = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return { ok: true, value: DEFAULT_TIMEOUT_MS };
    if (!/^\d+$/.test(trimmed)) return invalid;
    numeric = Number(trimmed);
  } else {
    return invalid;
  }
  if (!Number.isInteger(numeric)) return invalid;
  if (numeric < MIN_TIMEOUT_MS || numeric > MAX_TIMEOUT_MS) return invalid;
  return { ok: true, value: numeric };
}

/**
 * 校验 API Key（去首尾空白；错误中绝不包含值）。
 * @param {unknown} value
 * @returns {{ok: true, value: string} | {ok: false, error: {code: string, message: string}}}
 */
function validateApiKey(value) {
  if (typeof value !== 'string') return fail('INVALID_API_KEY', INVALID_API_KEY_MESSAGE);
  const trimmed = value.trim();
  if (trimmed.length === 0) return fail('INVALID_API_KEY', INVALID_API_KEY_MESSAGE);
  if (trimmed.length > MAX_API_KEY_LENGTH || WHITESPACE_OR_CONTROL_RE.test(trimmed)) {
    return fail('INVALID_API_KEY', INVALID_API_KEY_FORMAT_MESSAGE);
  }
  return { ok: true, value: trimmed };
}

/**
 * 拼接 chat/completions 端点。
 * @param {string} baseUrl
 * @returns {string}
 */
function buildEndpoint(baseUrl) {
  const normalized = String(baseUrl == null ? '' : baseUrl).replace(/\/+$/, '');
  return `${normalized}/chat/completions`;
}

const TRUE_TOKENS = new Set(['true', 'on', 'yes', '1']);
const FALSE_TOKENS = new Set(['false', 'off', 'no', '0']);

function parseEnabledEnv(raw) {
  if (raw === undefined || raw === null) return { state: 'unset' };
  if (typeof raw !== 'string') return { state: 'invalid' };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { state: 'unset' };
  const lowered = trimmed.toLowerCase();
  // 与 Spring StringToBooleanConverter 对齐：true/on/yes/1 与 false/off/no/0（忽略大小写/空白）。
  if (TRUE_TOKENS.has(lowered)) return { state: 'valid', value: true };
  if (FALSE_TOKENS.has(lowered)) return { state: 'valid', value: false };
  return { state: 'invalid' };
}

function parseBaseUrlEnv(raw) {
  if (raw === undefined || raw === null) return { state: 'unset' };
  if (typeof raw !== 'string') return { state: 'invalid', value: '' };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { state: 'unset' };
  const checked = validateBaseUrl(raw);
  if (!checked.ok) return { state: 'invalid', value: trimmed };
  return { state: 'valid', value: checked.value };
}

function parseModelEnv(raw) {
  if (raw === undefined || raw === null) return { state: 'unset' };
  if (typeof raw !== 'string') return { state: 'invalid', value: '' };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { state: 'unset' };
  const checked = validateModel(raw);
  if (!checked.ok) return { state: 'invalid', value: trimmed };
  return { state: 'valid', value: checked.value };
}

function parseTimeoutEnv(raw) {
  if (raw === undefined || raw === null) return { state: 'unset' };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return { state: 'unset' };
    if (!/^\d+$/.test(trimmed)) return { state: 'invalid' };
    const numeric = Number(trimmed);
    if (!Number.isSafeInteger(numeric) || numeric <= 0) return { state: 'invalid' };
    return { state: 'valid', value: numeric };
  }
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) return { state: 'invalid' };
    return { state: 'valid', value: raw };
  }
  return { state: 'invalid' };
}

function nonEmptyTrimmed(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 合并环境变量 > 设置页保存值 > 内置默认值。
 * @param {object} [input]
 * @param {Record<string, unknown>} [input.env]
 * @param {{enabled?: unknown, baseUrl?: unknown, model?: unknown, timeoutMs?: unknown}|null} [input.stored]
 * @param {unknown} [input.storedKey]
 * @param {string|null} [input.keyState]
 */
function resolveEffectiveAiConfig(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const env =
    opts.env && typeof opts.env === 'object'
      ? opts.env
      : opts.env === undefined
        ? process.env || {}
        : {};
  const storedContainer =
    opts.stored && typeof opts.stored === 'object' ? opts.stored : {};
  const stored =
    storedContainer.llm &&
    typeof storedContainer.llm === 'object' &&
    !Array.isArray(storedContainer.llm)
      ? storedContainer.llm
      : storedContainer;
  const storedKey = opts.storedKey;
  const keyState = opts.keyState;
  const warnings = [];
  const sources = {};
  const overrides = {
    enabled: false,
    baseUrl: false,
    model: false,
    timeoutMs: false,
    apiKey: false,
  };

  // enabled
  let enabled = true;
  const envEnabled = parseEnabledEnv(env.BRIEFING_LLM_ENABLED);
  if (envEnabled.state === 'valid') {
    enabled = envEnabled.value;
    sources.enabled = 'env';
    overrides.enabled = true;
  } else {
    if (envEnabled.state === 'invalid') warnings.push('IGNORED_ENV:BRIEFING_LLM_ENABLED');
    if (typeof stored.enabled === 'boolean') {
      enabled = stored.enabled;
      sources.enabled = 'settings';
    } else {
      enabled = true;
      sources.enabled = 'default';
    }
  }

  // baseUrl：非法但非空的环境变量仍作为显式覆盖值使用（不回退到默认地址，避免把 Key 发往错误端点）；
  // 测试连接会因其校验失败而拒绝发请求，后端也会拒绝不合法地址。
  let baseUrl = DEFAULT_BASE_URL;
  const envBaseUrl = parseBaseUrlEnv(env.BRIEFING_LLM_BASE_URL);
  if (envBaseUrl.state === 'valid') {
    baseUrl = envBaseUrl.value;
    sources.baseUrl = 'env';
    overrides.baseUrl = true;
  } else if (envBaseUrl.state === 'invalid' && envBaseUrl.value) {
    baseUrl = envBaseUrl.value;
    sources.baseUrl = 'env';
    overrides.baseUrl = true;
    warnings.push('INVALID_ENV:BRIEFING_LLM_BASE_URL');
  } else {
    if (envBaseUrl.state === 'invalid') warnings.push('IGNORED_ENV:BRIEFING_LLM_BASE_URL');
    const storedBaseUrl = validateBaseUrl(stored.baseUrl);
    if (storedBaseUrl.ok) {
      baseUrl = storedBaseUrl.value;
      sources.baseUrl = 'settings';
    } else {
      baseUrl = DEFAULT_BASE_URL;
      sources.baseUrl = 'default';
    }
  }

  // model：非法但非空的环境变量同样保持显式覆盖，测试连接会拒绝。
  let model = DEFAULT_MODEL;
  const envModel = parseModelEnv(env.BRIEFING_LLM_MODEL);
  if (envModel.state === 'valid') {
    model = envModel.value;
    sources.model = 'env';
    overrides.model = true;
  } else if (envModel.state === 'invalid' && envModel.value) {
    model = envModel.value;
    sources.model = 'env';
    overrides.model = true;
    warnings.push('INVALID_ENV:BRIEFING_LLM_MODEL');
  } else {
    if (envModel.state === 'invalid') warnings.push('IGNORED_ENV:BRIEFING_LLM_MODEL');
    const storedModel = validateModel(stored.model);
    if (storedModel.ok) {
      model = storedModel.value;
      sources.model = 'settings';
    } else {
      model = DEFAULT_MODEL;
      sources.model = 'default';
    }
  }

  // timeoutMs
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  const envTimeout = parseTimeoutEnv(env.BRIEFING_LLM_TIMEOUT_MS);
  if (envTimeout.state === 'valid') {
    timeoutMs = envTimeout.value;
    sources.timeoutMs = 'env';
    overrides.timeoutMs = true;
  } else {
    if (envTimeout.state === 'invalid') warnings.push('IGNORED_ENV:BRIEFING_LLM_TIMEOUT_MS');
    const hasStoredTimeout =
      stored.timeoutMs !== undefined &&
      stored.timeoutMs !== null &&
      !(typeof stored.timeoutMs === 'string' && stored.timeoutMs.trim().length === 0);
    const storedTimeout = hasStoredTimeout ? validateTimeoutMs(stored.timeoutMs) : { ok: false };
    if (storedTimeout.ok) {
      timeoutMs = storedTimeout.value;
      sources.timeoutMs = 'settings';
    } else {
      timeoutMs = DEFAULT_TIMEOUT_MS;
      sources.timeoutMs = 'default';
    }
  }

  // apiKey: BRIEFING_LLM_API_KEY > DEEPSEEK_API_KEY > storedKey
  let apiKey = null;
  let envKeyName = null;
  const primaryKey = nonEmptyTrimmed(env.BRIEFING_LLM_API_KEY);
  const fallbackKey = nonEmptyTrimmed(env.DEEPSEEK_API_KEY);
  if (primaryKey) {
    apiKey = primaryKey;
    envKeyName = 'BRIEFING_LLM_API_KEY';
    sources.apiKey = 'env:BRIEFING_LLM_API_KEY';
    overrides.apiKey = true;
  } else if (fallbackKey) {
    apiKey = fallbackKey;
    envKeyName = 'DEEPSEEK_API_KEY';
    sources.apiKey = 'env:DEEPSEEK_API_KEY';
    overrides.apiKey = true;
  } else {
    const stateAllowsStored =
      keyState === undefined || keyState === null || keyState === 'saved';
    const usableStoredKey = stateAllowsStored ? nonEmptyTrimmed(storedKey) : null;
    const hasStored = opts.hasStoredKey === true && stateAllowsStored;
    if (usableStoredKey || hasStored) {
      apiKey = usableStoredKey;
      sources.apiKey = 'settings';
    } else {
      apiKey = null;
      sources.apiKey = 'none';
    }
  }

  return {
    enabled,
    baseUrl,
    model,
    timeoutMs,
    apiKey,
    sources,
    overrides,
    envKeyName,
    warnings,
  };
}

/**
 * 生成传给 Java 子进程的 LLM 环境变量增量；null 表示从子进程环境删除该键。
 * @param {object} effective resolveEffectiveAiConfig 的结果
 * @returns {{BRIEFING_LLM_ENABLED: string, BRIEFING_LLM_BASE_URL: string, BRIEFING_LLM_MODEL: string, BRIEFING_LLM_TIMEOUT_MS: string, BRIEFING_LLM_API_KEY: string|null, DEEPSEEK_API_KEY: null}}
 */
function buildChildLlmEnv(effective) {
  const cfg = effective && typeof effective === 'object' ? effective : {};
  const enabled = typeof cfg.enabled === 'boolean' ? cfg.enabled : true;
  const baseUrl =
    typeof cfg.baseUrl === 'string' && cfg.baseUrl.length > 0 ? cfg.baseUrl : DEFAULT_BASE_URL;
  const model =
    typeof cfg.model === 'string' && cfg.model.length > 0 ? cfg.model : DEFAULT_MODEL;
  const timeoutMs = Number.isInteger(cfg.timeoutMs) && cfg.timeoutMs > 0
    ? cfg.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const apiKey =
    typeof cfg.apiKey === 'string' && cfg.apiKey.trim().length > 0 ? cfg.apiKey.trim() : null;
  return {
    BRIEFING_LLM_ENABLED: enabled ? 'true' : 'false',
    BRIEFING_LLM_BASE_URL: baseUrl,
    BRIEFING_LLM_MODEL: model,
    BRIEFING_LLM_TIMEOUT_MS: String(timeoutMs),
    BRIEFING_LLM_API_KEY: apiKey,
    DEEPSEEK_API_KEY: null,
  };
}

/**
 * 解析有效运行模式（离线/在线）。优先级：非空环境变量 BRIEFING_OFFLINE > 设置页保存值 > 默认离线。
 * 环境变量语义与既有 isOfflineMode 保持一致：仅显式 false（忽略大小写/空白）表示在线，其它非空值均为离线。
 * @param {{env?: Record<string, unknown>, storedOffline?: boolean}} [input]
 * @returns {{offline: boolean, source: 'env'|'settings'|'default', envOverride: boolean}}
 */
function resolveEffectiveOffline(input = {}) {
  const opts = input && typeof input === 'object' ? input : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : {};
  const raw = typeof env.BRIEFING_OFFLINE === 'string' ? env.BRIEFING_OFFLINE.trim() : '';
  if (raw.length > 0) {
    return { offline: raw.toLowerCase() !== 'false', source: 'env', envOverride: true };
  }
  if (typeof opts.storedOffline === 'boolean') {
    return { offline: opts.storedOffline, source: 'settings', envOverride: false };
  }
  return { offline: true, source: 'default', envOverride: false };
}

module.exports = {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MAX_BASE_URL_LENGTH,
  MAX_MODEL_LENGTH,
  MAX_API_KEY_LENGTH,
  isLoopbackHost,
  validateBaseUrl,
  validateModel,
  validateTimeoutMs,
  validateApiKey,
  buildEndpoint,
  resolveEffectiveAiConfig,
  buildChildLlmEnv,
  resolveEffectiveOffline,
};
