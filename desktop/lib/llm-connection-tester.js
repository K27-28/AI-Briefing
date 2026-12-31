'use strict';

/**
 * LLM 连通性测试（Node 原生 http/https，无 Electron/第三方依赖）。
 *
 * 安全约束：
 * - 端点必须通过 llm-config.validateBaseUrl（HTTPS，或回环主机 HTTP）；
 * - 不跟随重定向、TLS 证书校验保持开启、总超时、响应体 256 KiB 上限；
 * - 只发送固定探测消息（不发送任何用户数据），Key 仅进入内存中的 Authorization 头；
 * - 所有错误使用固定文案（可含 HTTP 状态码/耗时），绝不返回 Key、Authorization、
 *   上游响应体、完整 URL 或原始异常消息；不写日志。
 */

const http = require('node:http');
const https = require('node:https');
const { urlToHttpOptions } = require('node:url');
const {
  validateBaseUrl,
  validateModel,
  validateTimeoutMs,
  validateApiKey,
  buildEndpoint,
} = require('./llm-config');

const MAX_RESPONSE_BYTES = 256 * 1024;

const MESSAGES = Object.freeze({
  missingKey: '请先填写 API Key 或配置环境变量',
  invalidResponse: '服务返回了无法解析的响应，请确认接口兼容 /chat/completions',
  redirect: '服务返回了重定向响应，请检查 Base URL',
  responseTooLarge: '服务返回的响应过大',
  timeout: '连接超时，请检查网络、代理或 Base URL',
  tlsError: 'TLS 证书校验失败，请检查网络环境',
  networkError: '无法连接到服务',
  cancelled: '已取消测试连接',
});

function fail(code, message, extra) {
  const error = { code, message };
  if (extra && extra.httpStatus !== undefined) error.httpStatus = extra.httpStatus;
  if (extra && extra.latencyMs !== undefined) error.latencyMs = extra.latencyMs;
  return { ok: false, error };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mapHttpStatus(status) {
  if (status === 401 || status === 403) {
    return { code: 'TEST_AUTH_FAILED', message: `认证失败（HTTP ${status}）：请检查 API Key` };
  }
  if (status === 404) {
    return {
      code: 'TEST_NOT_FOUND',
      message: '接口或模型不存在（HTTP 404）：请检查 Base URL 与模型名',
    };
  }
  if (status === 429) {
    return { code: 'TEST_RATE_LIMITED', message: '请求过于频繁或额度不足（HTTP 429）' };
  }
  if (status >= 500 && status <= 599) {
    return { code: 'TEST_SERVER_ERROR', message: `服务暂时不可用（HTTP ${status}）` };
  }
  return { code: 'TEST_HTTP_ERROR', message: `服务返回错误（HTTP ${status}）` };
}

function isTlsError(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  if (code.startsWith('ERR_TLS_') || code.startsWith('ERR_SSL_')) return true;
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|HOSTNAME_MISMATCH/.test(code)) {
    return true;
  }
  if (code === 'EPROTO') return true;
  const message = err && typeof err.message === 'string' ? err.message : '';
  return /certificate|self[- ]signed|\btls\b|\bssl\b|altname|handshake/i.test(message);
}

function classifyTransportError(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || code === 'ERR_SOCKET_CONNECTION_TIMEOUT') {
    return { code: 'TEST_TIMEOUT', message: MESSAGES.timeout };
  }
  if (isTlsError(err)) return { code: 'TEST_TLS_ERROR', message: MESSAGES.tlsError };
  return { code: 'TEST_NETWORK_ERROR', message: MESSAGES.networkError };
}

function isValidCompletionPayload(value) {
  if (!isPlainObject(value)) return false;
  const choices = value.choices;
  if (!Array.isArray(choices) || choices.length === 0) return false;
  const first = choices[0];
  if (!isPlainObject(first)) return false;
  if (isPlainObject(first.message) && typeof first.message.content === 'string') return true;
  if (typeof first.text === 'string') return true;
  return false;
}

function parseSuccessBody(text) {
  try {
    return isValidCompletionPayload(JSON.parse(text));
  } catch {
    return false;
  }
}

/**
 * 对草稿配置执行一次最小化 OpenAI 兼容 chat/completions 探测请求。
 * @param {object} options
 * @param {string} options.baseUrl
 * @param {string} options.model
 * @param {string} options.apiKey
 * @param {number|string|null} [options.timeoutMs]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ok: true, data: {latencyMs: number, model: string, httpStatus: number}} | {ok: false, error: {code: string, message: string, httpStatus?: number, latencyMs?: number}}>}
 */
async function testAiConnection(options) {
  const opts = options && typeof options === 'object' ? options : {};

  const baseCheck = validateBaseUrl(opts.baseUrl);
  if (!baseCheck.ok) return fail('TEST_INVALID_URL', baseCheck.error.message);
  const modelCheck = validateModel(opts.model);
  if (!modelCheck.ok) return fail('TEST_INVALID_MODEL', modelCheck.error.message);
  const timeoutCheck = validateTimeoutMs(opts.timeoutMs);
  if (!timeoutCheck.ok) return fail('TEST_INVALID_TIMEOUT', timeoutCheck.error.message);

  if (typeof opts.apiKey !== 'string' || opts.apiKey.trim().length === 0) {
    return fail('TEST_MISSING_KEY', MESSAGES.missingKey);
  }
  const keyCheck = validateApiKey(opts.apiKey);
  if (!keyCheck.ok) return fail('TEST_INVALID_API_KEY', keyCheck.error.message);

  const baseUrl = baseCheck.value;
  const model = modelCheck.value;
  const timeoutMs = timeoutCheck.value;
  const apiKey = keyCheck.value;
  const signal = opts.signal;

  if (signal && signal.aborted) return fail('TEST_CANCELLED', MESSAGES.cancelled);

  let endpointUrl;
  try {
    endpointUrl = new URL(buildEndpoint(baseUrl));
  } catch {
    return fail('TEST_INVALID_URL', '请输入合法的 Base URL');
  }
  if (endpointUrl.protocol !== 'http:' && endpointUrl.protocol !== 'https:') {
    return fail('TEST_INVALID_URL', '请输入合法的 Base URL');
  }
  const isHttps = endpointUrl.protocol === 'https:';
  const transport = isHttps ? https : http;

  const bodyBuffer = Buffer.from(
    JSON.stringify({
      model,
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
      stream: false,
    }),
    'utf8',
  );
  const startedAt = process.hrtime.bigint();
  const elapsedMs = () => {
    const ns = process.hrtime.bigint() - startedAt;
    const rounded = Math.round(Number(ns) / 1e6);
    return Number.isFinite(rounded) && rounded > 0 ? rounded : 0;
  };

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let req = null;
    let res = null;
    let aborted = false;
    let timedOut = false;
    let responseStatus = null;

    const buildError = (code, message, includeStatus) => {
      const extra = { latencyMs: elapsedMs() };
      if (includeStatus && responseStatus !== null) extra.httpStatus = responseStatus;
      return fail(code, message, extra);
    };

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal && typeof signal.removeEventListener === 'function') {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          /* ignore */
        }
      }
      if (res) {
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
      }
      if (req) {
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const finishCancelled = () => {
      finish(buildError('TEST_CANCELLED', MESSAGES.cancelled, responseStatus !== null));
    };

    function onAbort() {
      if (settled) return;
      aborted = true;
      finishCancelled();
    }

    if (signal && typeof signal.addEventListener === 'function') {
      try {
        signal.addEventListener('abort', onAbort, { once: true });
      } catch {
        /* ignore */
      }
    }
    if (signal && signal.aborted) {
      onAbort();
      return;
    }

    const requestOptions = {
      ...urlToHttpOptions(endpointUrl),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'Content-Length': bodyBuffer.length,
      },
      agent: false,
    };
    if (isHttps) {
      requestOptions.rejectUnauthorized = true;
    }

    try {
      req = transport.request(requestOptions);
    } catch {
      finish(buildError('TEST_NETWORK_ERROR', MESSAGES.networkError, false));
      return;
    }

    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      finish(buildError('TEST_TIMEOUT', MESSAGES.timeout, responseStatus !== null));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const handleTransportError = (err) => {
      if (settled) return;
      if (aborted || (signal && signal.aborted)) {
        finishCancelled();
        return;
      }
      if (timedOut) {
        finish(buildError('TEST_TIMEOUT', MESSAGES.timeout, responseStatus !== null));
        return;
      }
      const mapped = classifyTransportError(err);
      finish(buildError(mapped.code, mapped.message, responseStatus !== null));
    };

    req.on('error', handleTransportError);

    req.on('response', (incoming) => {
      if (settled) {
        try {
          incoming.destroy();
        } catch {
          /* ignore */
        }
        return;
      }
      res = incoming;
      const status = typeof incoming.statusCode === 'number' ? incoming.statusCode : 0;
      responseStatus = status;

      const onResponseError = (err) => handleTransportError(err);
      incoming.on('error', onResponseError);
      incoming.on('aborted', () => {
        if (settled) return;
        finish(buildError('TEST_NETWORK_ERROR', MESSAGES.networkError, true));
      });

      // 不跟随重定向：3xx 直接失败，不向 Location 发请求。
      if (status >= 300 && status <= 399) {
        finish(buildError('TEST_REDIRECT', MESSAGES.redirect, true));
        return;
      }
      if (status < 200 || status >= 300) {
        const mapped = mapHttpStatus(status);
        finish(buildError(mapped.code, mapped.message, true));
        return;
      }

      const declared = incoming.headers ? incoming.headers['content-length'] : undefined;
      if (declared !== undefined) {
        const declaredLength = Number(declared);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
          finish(buildError('TEST_RESPONSE_TOO_LARGE', MESSAGES.responseTooLarge, true));
          return;
        }
      }

      const chunks = [];
      let total = 0;
      let tooLarge = false;

      incoming.on('data', (chunk) => {
        if (settled || tooLarge) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > MAX_RESPONSE_BYTES) {
          tooLarge = true;
          finish(buildError('TEST_RESPONSE_TOO_LARGE', MESSAGES.responseTooLarge, true));
          return;
        }
        chunks.push(buffer);
      });

      incoming.on('end', () => {
        if (settled || tooLarge) return;
        const text = Buffer.concat(chunks, total).toString('utf8');
        if (!parseSuccessBody(text)) {
          finish(buildError('TEST_INVALID_RESPONSE', MESSAGES.invalidResponse, true));
          return;
        }
        finish({
          ok: true,
          data: { latencyMs: elapsedMs(), model, httpStatus: status },
        });
      });
    });

    try {
      req.end(bodyBuffer);
    } catch {
      finish(buildError('TEST_NETWORK_ERROR', MESSAGES.networkError, false));
    }
  });
}

module.exports = {
  testAiConnection,
  MAX_RESPONSE_BYTES,
};
