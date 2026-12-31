import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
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
} = require('../lib/llm-config.js');

const INVALID_BASE_URL_MSG = '请输入合法的 Base URL';
const INSECURE_BASE_URL_MSG = 'Base URL 必须使用 HTTPS（仅本机回环地址允许 HTTP）';
const INVALID_TIMEOUT_MSG = '请求超时需为 1000–120000 之间的整数（毫秒）';

test('llm-config: 导出默认值与上限常量', () => {
  assert.equal(DEFAULT_BASE_URL, 'https://api.deepseek.com');
  assert.equal(DEFAULT_MODEL, 'deepseek-chat');
  assert.equal(DEFAULT_TIMEOUT_MS, 20000);
  assert.equal(MIN_TIMEOUT_MS, 1000);
  assert.equal(MAX_TIMEOUT_MS, 120000);
  assert.equal(MAX_BASE_URL_LENGTH, 512);
  assert.equal(MAX_MODEL_LENGTH, 128);
  assert.equal(MAX_API_KEY_LENGTH, 512);
});

test('llm-config: buildEndpoint 追加 /chat/completions 并容忍末尾斜杠', () => {
  assert.equal(buildEndpoint('https://api.deepseek.com'), 'https://api.deepseek.com/chat/completions');
  assert.equal(buildEndpoint('https://api.openai.com/v1'), 'https://api.openai.com/v1/chat/completions');
  assert.equal(buildEndpoint('http://127.0.0.1:8000/v1/'), 'http://127.0.0.1:8000/v1/chat/completions');
});

test('llm-config: validateBaseUrl 接受 HTTPS 并规范化首尾空白与末尾斜杠', () => {
  const okCases = [
    ['https://api.deepseek.com', 'https://api.deepseek.com'],
    ['  https://api.deepseek.com  ', 'https://api.deepseek.com'],
    ['https://api.deepseek.com/', 'https://api.deepseek.com'],
    ['https://api.deepseek.com/v1/', 'https://api.deepseek.com/v1'],
    ['https://api.openai.com/v1', 'https://api.openai.com/v1'],
    ['https://api.openai.com/v1///', 'https://api.openai.com/v1'],
    ['https://api.openai.com:8443/v1/', 'https://api.openai.com:8443/v1'],
    ['\thttps://example.com/v1/deep/path/ \n', 'https://example.com/v1/deep/path'],
  ];
  for (const [input, expected] of okCases) {
    const result = validateBaseUrl(input);
    assert.equal(result.ok, true, `应接受 ${JSON.stringify(input)}`);
    assert.equal(result.value, expected);
  }
  // 带路径前缀的根地址与大小写保留
  assert.equal(validateBaseUrl('HTTPS://API.Example.com/v1/').ok, true);
  assert.equal(validateBaseUrl('HTTPS://API.Example.com/v1/').value, 'HTTPS://API.Example.com/v1');
  // 边界长度（512）通过，超过拒绝
  const prefix = 'https://example.com/';
  const exact = prefix + 'a'.repeat(MAX_BASE_URL_LENGTH - prefix.length);
  assert.equal(exact.length, MAX_BASE_URL_LENGTH);
  assert.equal(validateBaseUrl(exact).ok, true);
  assert.equal(validateBaseUrl(`${exact}a`).ok, false);
});

test('llm-config: validateBaseUrl 仅对回环主机放行 HTTP', () => {
  const loopbackHttp = [
    'http://localhost',
    'http://LOCALHOST:11434/v1',
    'http://localhost:8080/',
    'http://127.0.0.1',
    'http://127.0.0.1:8080',
    'http://127.1.2.3:9000',
    'http://127.255.255.254/v1',
    'http://[::1]:8000',
    'http://[::1]',
    'http://[0:0:0:0:0:0:0:1]:8000',
    'http://[0000:0000:0000:0000:0000:0000:0000:0001]/v1',
    'http://[::ffff:127.0.0.1]:8000',
    'http://[::FFFF:127.0.0.1]:8000',
    'http://[0:0:0:0:0:ffff:127.0.0.1]',
    'http://[::ffff:127.1.2.3]',
    '  http://localhost:9000/v1/  ',
  ];
  for (const url of loopbackHttp) {
    const result = validateBaseUrl(url);
    assert.equal(result.ok, true, `回环 HTTP 应通过：${url}`);
  }
  assert.equal(validateBaseUrl('  http://localhost:9000/v1/  ').value, 'http://localhost:9000/v1');

  const nonLoopbackHttp = [
    'http://api.deepseek.com',
    'http://api.deepseek.com/v1',
    'http://example.com',
    'http://localhost.evil.com',
    'http://localhost.',
    'http://127.0.0.1.evil.com',
    'http://127.0.0.1.',
    'http://127.1',
    'http://128.0.0.1',
    'http://0.0.0.0',
    'http://[::2]',
    'http://[::ffff:128.0.0.1]',
    'http://[1:0:0:0:0:0:0:1]',
    'http://2130706433',
  ];
  for (const url of nonLoopbackHttp) {
    const result = validateBaseUrl(url);
    assert.equal(result.ok, false, `非回环 HTTP 应拒绝：${url}`);
    assert.equal(result.error.code, 'INSECURE_BASE_URL', url);
    assert.equal(result.error.message, INSECURE_BASE_URL_MSG);
  }
});

test('llm-config: validateBaseUrl 拒绝非法形式（userinfo/查询串/片段/缺失主机/协议/空白/超长）', () => {
  const invalidInputs = [
    '',
    '   ',
    '\t\n',
    null,
    undefined,
    123,
    true,
    {},
    ['https://example.com'],
    'https://',
    'http://',
    'https:///path',
    'https://:443',
    'https://:443/v1',
    'https://user:pass@example.com',
    'https://user@example.com',
    'http://user:pass@127.0.0.1',
    'http://user@localhost:8000',
    'https://api.deepseek.com?x=1',
    'https://api.deepseek.com/v1?x=1',
    'https://api.deepseek.com/?',
    'https://api.deepseek.com#frag',
    'https://api.deepseek.com/v1#frag',
    'https://api.deepseek.com/#',
    'ftp://example.com',
    'file:///C:/secret.txt',
    'ws://localhost:8000',
    'wss://example.com',
    'javascript:alert(1)',
    '//example.com',
    'example.com',
    'https:/example.com',
    'https://api. deepseek.com',
    'https://api.deepseek.com/v 1',
    'https://api.deepseek.com/\nnext',
    'https://api.deepseek.com/\u0000',
    'https://api.deepseek.com/\u007f',
    'https://api.deepseek.com\\path',
    'https://api.deepseek.com:abc',
    'https://api.deepseek.com:0',
    'https://api.deepseek.com:65536',
    'https://api.deepseek.com:',
    'https://[::1]x',
    'https://[::1]:',
    'https://[fe80::1%25eth0]',
    // 末尾斜杠被去掉后会变成空主机/无路径的畸形地址
    'https:///',
    `https://example.com/${'a'.repeat(MAX_BASE_URL_LENGTH)}`,
  ];
  for (const input of invalidInputs) {
    const result = validateBaseUrl(input);
    assert.equal(result.ok, false, `应拒绝 ${JSON.stringify(input)}`);
    assert.equal(result.error.code, 'INVALID_BASE_URL', JSON.stringify(input));
    assert.equal(result.error.message, INVALID_BASE_URL_MSG);
  }
});

test('llm-config: isLoopbackHost 与 Java OpenAiCompatibleClient 规则逐条一致', () => {
  const loopback = [
    'localhost',
    'LOCALHOST',
    ' localhost ',
    '[::1]',
    '::1',
    '[0:0:0:0:0:0:0:1]',
    '0:0:0:0:0:0:0:1',
    '0000:0000:0000:0000:0000:0000:0000:0001',
    '::ffff:127.0.0.1',
    '::FFFF:127.0.0.1',
    '0:0:0:0:0:ffff:127.0.0.1',
    '::ffff:127.1.2.3',
    '127.0.0.1',
    '127.0.0.0',
    '127.255.255.255',
    '127.1.2.3',
    '[localhost]',
  ];
  for (const host of loopback) {
    assert.equal(isLoopbackHost(host), true, `应为回环：${JSON.stringify(host)}`);
  }
  const nonLoopback = [
    null,
    undefined,
    '',
    ' ',
    123,
    'localhost.',
    'localhost.evil.com',
    'evillocalhost',
    '127.0.0.256',
    '127.0.0',
    '127.0.0.1.2',
    '127.0.0.1.',
    '0127.0.0.1',
    '127.1',
    '128.0.0.1',
    '0.0.0.0',
    '::',
    '::2',
    '::1:0',
    '1::',
    '1:0:0:0:0:0:0:1',
    '::ffff:128.0.0.1',
    '::ffff:127.0.0.1%1',
    '::1%eth0',
    '[::1',
    '::1]',
    '::ffff:7f00:1',
    '::127.0.0.1',
    '0:0:0:0:0:0:0:0',
  ];
  for (const host of nonLoopback) {
    assert.equal(isLoopbackHost(host), false, `不应为回环：${JSON.stringify(host)}`);
  }
});

test('llm-config: validateModel 校验空值/长度/控制字符/内部空白并允许常见模型标识', () => {
  const valid = [
    ['deepseek-chat', 'deepseek-chat'],
    ['openai/gpt-4o-mini', 'openai/gpt-4o-mini'],
    ['  qwen-max  ', 'qwen-max'],
    ['anthropic/claude-3.5-sonnet:beta', 'anthropic/claude-3.5-sonnet:beta'],
    ['accounts/fireworks/models/llama-v3p1@latest', 'accounts/fireworks/models/llama-v3p1@latest'],
    ['my_model.v2-beta', 'my_model.v2-beta'],
    ['a'.repeat(MAX_MODEL_LENGTH), 'a'.repeat(MAX_MODEL_LENGTH)],
  ];
  for (const [input, expected] of valid) {
    const result = validateModel(input);
    assert.equal(result.ok, true, `应接受 ${JSON.stringify(input)}`);
    assert.equal(result.value, expected);
  }

  for (const input of ['', '   ', '\t\n', null, undefined, 123, {}, []]) {
    const result = validateModel(input);
    assert.equal(result.ok, false);
    assert.deepEqual(result.error, { code: 'INVALID_MODEL', message: '请输入模型名' });
  }
  const tooLong = validateModel('a'.repeat(MAX_MODEL_LENGTH + 1));
  assert.equal(tooLong.ok, false);
  assert.deepEqual(tooLong.error, { code: 'INVALID_MODEL', message: '模型名不能超过 128 个字符' });

  for (const input of ['deep seek', 'gpt\n4', 'gpt\t4', 'model\u0000x', 'model\u007f', '模型 名']) {
    const result = validateModel(input);
    assert.equal(result.ok, false, `应拒绝 ${JSON.stringify(input)}`);
    assert.deepEqual(result.error, { code: 'INVALID_MODEL', message: '模型名包含不支持的字符' });
  }
});

test('llm-config: validateTimeoutMs 接受默认值/整数/数字字符串并拒绝越界与小数', () => {
  for (const input of [undefined, null, '', '   ']) {
    assert.deepEqual(validateTimeoutMs(input), { ok: true, value: DEFAULT_TIMEOUT_MS });
  }
  const valid = [
    [1000, 1000],
    [120000, 120000],
    [20000, 20000],
    ['1000', 1000],
    [' 120000 ', 120000],
    ['001000', 1000],
  ];
  for (const [input, expected] of valid) {
    assert.deepEqual(validateTimeoutMs(input), { ok: true, value: expected });
  }
  const invalid = [
    0,
    -1,
    999,
    120001,
    1000.5,
    120000.5,
    '0',
    '-1000',
    '999',
    '120001',
    '1000.5',
    '1e3',
    '+1000',
    'abc',
    '1000ms',
    true,
    false,
    {},
    [],
    NaN,
    Infinity,
  ];
  for (const input of invalid) {
    const result = validateTimeoutMs(input);
    assert.equal(result.ok, false, `应拒绝 ${String(input)}`);
    assert.deepEqual(result.error, { code: 'INVALID_TIMEOUT', message: INVALID_TIMEOUT_MSG });
  }
});

test('llm-config: validateApiKey 去首尾空白且错误中不包含 Key', () => {
  assert.deepEqual(validateApiKey('  sk-test-abc  '), { ok: true, value: 'sk-test-abc' });
  const flexible = validateApiKey('not-prefixed_key.123');
  assert.deepEqual(flexible, { ok: true, value: 'not-prefixed_key.123' });
  assert.equal(validateApiKey('k'.repeat(MAX_API_KEY_LENGTH)).ok, true);

  for (const input of [undefined, null, '', '   ', '\t\n', 123, true, {}, []]) {
    const result = validateApiKey(input);
    assert.equal(result.ok, false);
    assert.deepEqual(result.error, { code: 'INVALID_API_KEY', message: '请输入 API Key' });
  }
  const secret = 'sk-super-secret-value-123456';
  const badFormatInputs = [
    `${secret} tail`,
    `${secret}\nnext`,
    `${secret}\u0000`,
    `${secret}\u007f`,
    'k'.repeat(MAX_API_KEY_LENGTH + 1),
  ];
  for (const input of badFormatInputs) {
    const result = validateApiKey(input);
    assert.equal(result.ok, false);
    assert.deepEqual(result.error, { code: 'INVALID_API_KEY', message: 'API Key 格式无效' });
    assert.equal(JSON.stringify(result).includes(secret), false);
    assert.equal(result.error.message.includes(secret), false);
  }
});

test('llm-config: resolveEffectiveAiConfig 无 env/设置时返回内置默认与来源', () => {
  const result = resolveEffectiveAiConfig({ env: {}, stored: {}, storedKey: null, keyState: 'none' });
  assert.deepEqual(result, {
    enabled: true,
    baseUrl: DEFAULT_BASE_URL,
    model: DEFAULT_MODEL,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    apiKey: null,
    sources: {
      enabled: 'default',
      baseUrl: 'default',
      model: 'default',
      timeoutMs: 'default',
      apiKey: 'none',
    },
    overrides: {
      enabled: false,
      baseUrl: false,
      model: false,
      timeoutMs: false,
      apiKey: false,
    },
    envKeyName: null,
    warnings: [],
  });
});

test('llm-config: 环境变量优先于设置页，来源/覆盖标记正确', () => {
  const stored = {
    enabled: false,
    baseUrl: 'https://settings.example.com/v1',
    model: 'settings-model',
    timeoutMs: 15000,
  };
  const env = {
    BRIEFING_LLM_ENABLED: '  TRUE ',
    BRIEFING_LLM_BASE_URL: ' https://env.example.com/v1/ ',
    BRIEFING_LLM_MODEL: ' env-model ',
    BRIEFING_LLM_TIMEOUT_MS: ' 45000 ',
    BRIEFING_LLM_API_KEY: '  sk-env-primary  ',
    DEEPSEEK_API_KEY: 'sk-env-fallback',
  };
  const result = resolveEffectiveAiConfig({ env, stored, storedKey: 'sk-stored', keyState: 'saved' });
  assert.equal(result.enabled, true);
  assert.equal(result.baseUrl, 'https://env.example.com/v1');
  assert.equal(result.model, 'env-model');
  assert.equal(result.timeoutMs, 45000);
  assert.equal(result.apiKey, 'sk-env-primary');
  assert.deepEqual(result.sources, {
    enabled: 'env',
    baseUrl: 'env',
    model: 'env',
    timeoutMs: 'env',
    apiKey: 'env:BRIEFING_LLM_API_KEY',
  });
  assert.deepEqual(result.overrides, {
    enabled: true,
    baseUrl: true,
    model: true,
    timeoutMs: true,
    apiKey: true,
  });
  assert.equal(result.envKeyName, 'BRIEFING_LLM_API_KEY');
  assert.deepEqual(result.warnings, []);
});

test('llm-config: 无环境变量时使用设置页保存值；Key 仅在可解密/未标记失败时使用', () => {
  const stored = {
    enabled: false,
    baseUrl: 'https://settings.example.com/v1/',
    model: ' settings-model ',
    timeoutMs: 15000,
  };
  for (const keyState of ['saved', undefined, null]) {
    const result = resolveEffectiveAiConfig({
      env: {},
      stored,
      storedKey: ' sk-stored ',
      keyState,
    });
    assert.equal(result.enabled, false);
    assert.equal(result.baseUrl, 'https://settings.example.com/v1');
    assert.equal(result.model, 'settings-model');
    assert.equal(result.timeoutMs, 15000);
    assert.equal(result.apiKey, 'sk-stored');
    assert.deepEqual(result.sources, {
      enabled: 'settings',
      baseUrl: 'settings',
      model: 'settings',
      timeoutMs: 'settings',
      apiKey: 'settings',
    });
    assert.equal(result.overrides.apiKey, false);
    assert.equal(result.envKeyName, null);
  }

  for (const keyState of ['undecryptable', 'unavailable', 'none']) {
    const result = resolveEffectiveAiConfig({
      env: {},
      stored,
      storedKey: 'sk-stored',
      keyState,
    });
    assert.equal(result.apiKey, null);
    assert.equal(result.sources.apiKey, 'none');
    assert.equal(result.envKeyName, null);
    assert.equal(result.overrides.apiKey, false);
  }

  const emptyStored = resolveEffectiveAiConfig({
    env: {},
    stored,
    storedKey: '',
    keyState: 'saved',
  });
  assert.equal(emptyStored.apiKey, null);
  assert.equal(emptyStored.sources.apiKey, 'none');
});

test('llm-config: DEEPSEEK_API_KEY 作为回退且环境变量 Key 优先于已保存 Key', () => {
  const stored = { enabled: true, baseUrl: 'https://s.example.com', model: 'm', timeoutMs: 20000 };
  const withFallback = resolveEffectiveAiConfig({
    env: { BRIEFING_LLM_API_KEY: '   ', DEEPSEEK_API_KEY: '  sk-deepseek  ' },
    stored,
    storedKey: 'sk-stored',
    keyState: 'saved',
  });
  assert.equal(withFallback.apiKey, 'sk-deepseek');
  assert.equal(withFallback.sources.apiKey, 'env:DEEPSEEK_API_KEY');
  assert.equal(withFallback.envKeyName, 'DEEPSEEK_API_KEY');
  assert.equal(withFallback.overrides.apiKey, true);

  const primaryWins = resolveEffectiveAiConfig({
    env: { BRIEFING_LLM_API_KEY: 'sk-primary', DEEPSEEK_API_KEY: 'sk-deepseek' },
    stored,
    storedKey: 'sk-stored',
    keyState: 'saved',
  });
  assert.equal(primaryWins.apiKey, 'sk-primary');
  assert.equal(primaryWins.sources.apiKey, 'env:BRIEFING_LLM_API_KEY');
  assert.equal(primaryWins.envKeyName, 'BRIEFING_LLM_API_KEY');

  const storedUsed = resolveEffectiveAiConfig({
    env: { BRIEFING_LLM_API_KEY: '', DEEPSEEK_API_KEY: '  ' },
    stored,
    storedKey: 'sk-stored',
    keyState: 'saved',
  });
  assert.equal(storedUsed.apiKey, 'sk-stored');
  assert.equal(storedUsed.sources.apiKey, 'settings');
});

test('llm-config: BRIEFING_LLM_ENABLED 对齐 Spring 布尔绑定（true/on/yes/1 与 false/off/no/0）', () => {
  for (const raw of ['true', 'TRUE', ' on ', 'Yes', '1']) {
    const result = resolveEffectiveAiConfig({ env: { BRIEFING_LLM_ENABLED: raw }, stored: { enabled: false } });
    assert.equal(result.enabled, true, raw);
    assert.equal(result.sources.enabled, 'env');
    assert.equal(result.overrides.enabled, true);
    assert.deepEqual(result.warnings, []);
  }
  for (const raw of ['false', 'FALSE', ' off ', 'No', '0']) {
    const result = resolveEffectiveAiConfig({ env: { BRIEFING_LLM_ENABLED: raw }, stored: { enabled: true } });
    assert.equal(result.enabled, false, raw);
    assert.equal(result.sources.enabled, 'env');
    assert.equal(result.overrides.enabled, true);
    assert.deepEqual(result.warnings, []);
  }
  for (const raw of ['maybe', '2', 'enabled']) {
    const result = resolveEffectiveAiConfig({ env: { BRIEFING_LLM_ENABLED: raw }, stored: { enabled: false } });
    assert.equal(result.enabled, false, raw);
    assert.equal(result.sources.enabled, 'settings');
    assert.equal(result.overrides.enabled, false);
    assert.deepEqual(result.warnings, ['IGNORED_ENV:BRIEFING_LLM_ENABLED']);
  }
});

test('llm-config: 非法环境变量处理（enabled/timeout 忽略，baseUrl/model 保持显式覆盖不回退默认）并记录不含值的 warnings', () => {
  const secret = 'sk-should-not-appear-in-warning';
  const env = {
    BRIEFING_LLM_ENABLED: 'maybe',
    BRIEFING_LLM_BASE_URL: 'http://remote.example.com',
    BRIEFING_LLM_MODEL: 'bad model',
    BRIEFING_LLM_TIMEOUT_MS: '0',
  };
  const stored = {
    enabled: false,
    baseUrl: 'https://settings.example.com/v1',
    model: 'settings-model',
    timeoutMs: 30000,
  };
  const result = resolveEffectiveAiConfig({ env, stored, storedKey: null, keyState: 'none' });
  assert.equal(result.enabled, false);
  assert.equal(result.sources.enabled, 'settings');
  // 非法 baseUrl/model 环境变量仍显式覆盖（避免把 Key 发往默认/旧端点；测试连接与 Java 会拒绝该值）
  assert.equal(result.baseUrl, 'http://remote.example.com');
  assert.equal(result.model, 'bad model');
  assert.equal(result.timeoutMs, 30000);
  assert.deepEqual(result.sources, {
    enabled: 'settings',
    baseUrl: 'env',
    model: 'env',
    timeoutMs: 'settings',
    apiKey: 'none',
  });
  assert.equal(result.overrides.enabled, false);
  assert.equal(result.overrides.baseUrl, true);
  assert.equal(result.overrides.model, true);
  assert.equal(result.overrides.timeoutMs, false);
  assert.deepEqual(result.warnings, [
    'IGNORED_ENV:BRIEFING_LLM_ENABLED',
    'INVALID_ENV:BRIEFING_LLM_BASE_URL',
    'INVALID_ENV:BRIEFING_LLM_MODEL',
    'IGNORED_ENV:BRIEFING_LLM_TIMEOUT_MS',
  ]);
  const warningText = JSON.stringify(result.warnings);
  assert.equal(warningText.includes(secret), false);
  assert.equal(warningText.includes('remote.example.com'), false);
  assert.equal(warningText.includes('bad model'), false);

  // 非法环境变量 + 无有效设置：enabled 合法别名 1 生效 true；baseUrl 保持无效覆盖值；model 空白视为未设置回退默认
  const fallback = resolveEffectiveAiConfig({
    env: {
      BRIEFING_LLM_ENABLED: '1',
      BRIEFING_LLM_BASE_URL: 'not a url',
      BRIEFING_LLM_MODEL: '   ',
      BRIEFING_LLM_TIMEOUT_MS: '-5',
    },
    stored: { enabled: 'false', baseUrl: 'ftp://x', model: '', timeoutMs: 999 },
    storedKey: null,
    keyState: 'none',
  });
  assert.equal(fallback.enabled, true);
  assert.equal(fallback.sources.enabled, 'env');
  assert.equal(fallback.baseUrl, 'not a url');
  assert.equal(fallback.sources.baseUrl, 'env');
  assert.equal(fallback.model, DEFAULT_MODEL);
  assert.equal(fallback.timeoutMs, DEFAULT_TIMEOUT_MS);
  assert.deepEqual(fallback.sources, {
    enabled: 'env',
    baseUrl: 'env',
    model: 'default',
    timeoutMs: 'default',
    apiKey: 'none',
  });
  // model 为纯空白 -> 视为未设置，不产生 warning；其余非法值产生 warning（不包含值）
  assert.deepEqual(fallback.warnings, [
    'INVALID_ENV:BRIEFING_LLM_BASE_URL',
    'IGNORED_ENV:BRIEFING_LLM_TIMEOUT_MS',
  ]);
});

test('llm-config: hasStoredKey 可在不解密明文的情况下标记 apiKey 来源为设置页', () => {
  const result = resolveEffectiveAiConfig({
    env: {},
    stored: {},
    storedKey: null,
    keyState: 'saved',
    hasStoredKey: true,
  });
  assert.equal(result.apiKey, null);
  assert.equal(result.sources.apiKey, 'settings');
  assert.equal(result.overrides.apiKey, false);
  const corrupt = resolveEffectiveAiConfig({
    env: {},
    stored: {},
    storedKey: null,
    keyState: 'undecryptable',
    hasStoredKey: true,
  });
  assert.equal(corrupt.sources.apiKey, 'none');
});

test('llm-config: 空环境变量视为未设置且不产生 warning；超时 env 允许超出 UI 范围的正整数', () => {
  const empty = resolveEffectiveAiConfig({
    env: {
      BRIEFING_LLM_ENABLED: '   ',
      BRIEFING_LLM_BASE_URL: '',
      BRIEFING_LLM_MODEL: '  ',
      BRIEFING_LLM_TIMEOUT_MS: '',
    },
    stored: {},
  });
  assert.equal(empty.baseUrl, DEFAULT_BASE_URL);
  assert.equal(empty.model, DEFAULT_MODEL);
  assert.equal(empty.timeoutMs, DEFAULT_TIMEOUT_MS);
  assert.deepEqual(empty.warnings, []);

  for (const value of ['300000', '1', '9007199254740991']) {
    const result = resolveEffectiveAiConfig({
      env: { BRIEFING_LLM_TIMEOUT_MS: value },
      stored: { timeoutMs: 20000 },
    });
    assert.equal(result.timeoutMs, Number(value));
    assert.equal(result.sources.timeoutMs, 'env');
    assert.equal(result.overrides.timeoutMs, true);
    assert.deepEqual(result.warnings, []);
  }
  for (const value of ['0', '-1', '1.5', 'abc', '1e3', '999999999999999999999']) {
    const result = resolveEffectiveAiConfig({
      env: { BRIEFING_LLM_TIMEOUT_MS: value },
      stored: { timeoutMs: 20000 },
    });
    assert.equal(result.timeoutMs, 20000);
    assert.equal(result.sources.timeoutMs, 'settings');
    assert.deepEqual(result.warnings, ['IGNORED_ENV:BRIEFING_LLM_TIMEOUT_MS']);
  }
});

test('llm-config: resolveEffectiveOffline 优先级（非空 env > 设置页 > 默认离线）与 env 语义', () => {
  assert.deepEqual(resolveEffectiveOffline(), { offline: true, source: 'default', envOverride: false });
  assert.deepEqual(resolveEffectiveOffline({}), { offline: true, source: 'default', envOverride: false });
  assert.deepEqual(
    resolveEffectiveOffline({ storedOffline: false }),
    { offline: false, source: 'settings', envOverride: false },
  );
  assert.deepEqual(
    resolveEffectiveOffline({ storedOffline: true }),
    { offline: true, source: 'settings', envOverride: false },
  );
  // 环境变量：仅显式 false（忽略大小写/空白）= 在线；其它非空值 = 离线；空/空白视为未设置
  for (const raw of ['false', ' FALSE ', 'False']) {
    assert.deepEqual(
      resolveEffectiveOffline({ env: { BRIEFING_OFFLINE: raw }, storedOffline: true }),
      { offline: false, source: 'env', envOverride: true },
      raw,
    );
  }
  for (const raw of ['true', '1', '0', 'offline', 'yes', '   x  ']) {
    assert.deepEqual(
      resolveEffectiveOffline({ env: { BRIEFING_OFFLINE: raw }, storedOffline: false }),
      { offline: true, source: 'env', envOverride: true },
      raw,
    );
  }
  for (const raw of ['', '   ', null, undefined, 123]) {
    assert.deepEqual(
      resolveEffectiveOffline({ env: { BRIEFING_OFFLINE: raw }, storedOffline: false }),
      { offline: false, source: 'settings', envOverride: false },
      String(raw),
    );
  }
});

test('llm-config: buildChildLlmEnv 生成子进程 env 并在无 Key 时用 null 表示删除', () => {
  const withKey = buildChildLlmEnv({
    enabled: false,
    baseUrl: 'https://api.openai.com/v1',
    model: 'openai/gpt-4o-mini',
    timeoutMs: 30000,
    apiKey: 'sk-test-child',
  });
  assert.deepEqual(withKey, {
    BRIEFING_LLM_ENABLED: 'false',
    BRIEFING_LLM_BASE_URL: 'https://api.openai.com/v1',
    BRIEFING_LLM_MODEL: 'openai/gpt-4o-mini',
    BRIEFING_LLM_TIMEOUT_MS: '30000',
    BRIEFING_LLM_API_KEY: 'sk-test-child',
    DEEPSEEK_API_KEY: null,
  });

  const withoutKey = buildChildLlmEnv({
    enabled: true,
    baseUrl: DEFAULT_BASE_URL,
    model: DEFAULT_MODEL,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    apiKey: null,
  });
  assert.deepEqual(withoutKey, {
    BRIEFING_LLM_ENABLED: 'true',
    BRIEFING_LLM_BASE_URL: DEFAULT_BASE_URL,
    BRIEFING_LLM_MODEL: DEFAULT_MODEL,
    BRIEFING_LLM_TIMEOUT_MS: '20000',
    BRIEFING_LLM_API_KEY: null,
    DEEPSEEK_API_KEY: null,
  });
});
