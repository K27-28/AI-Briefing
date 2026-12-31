import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { PreferencesStore } = require('../lib/preferences.js');
const { AiSettingsStore } = require('../lib/ai-settings.js');
const { SettingsService } = require('../lib/settings-service.js');
const {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_MS,
} = require('../lib/llm-config.js');

function makeSafeStorage(options = {}) {
  const state = {
    available: options.available !== false,
    failEncrypt: Boolean(options.failEncrypt),
    encryptCalls: 0,
    decryptCalls: 0,
  };
  // 用简单 XOR 模拟 DPAPI 密文：输出不等于明文，也不包含明文或 Base64(明文)。
  return {
    state,
    isEncryptionAvailable: () => state.available,
    encryptString: (plain) => {
      state.encryptCalls += 1;
      if (state.failEncrypt) throw new Error('encrypt failed');
      const bytes = Buffer.from(plain, 'utf8');
      const out = Buffer.alloc(3 + bytes.length);
      out[0] = 0x45;
      out[1] = 0x4e;
      out[2] = 0x43;
      for (let i = 0; i < bytes.length; i += 1) out[3 + i] = bytes[i] ^ 0x5a;
      return out;
    },
    decryptString: (buffer) => {
      state.decryptCalls += 1;
      const buf = Buffer.from(buffer);
      if (buf.length < 4 || buf[0] !== 0x45 || buf[1] !== 0x4e || buf[2] !== 0x43) {
        throw new Error('bad ciphertext');
      }
      const out = Buffer.alloc(buf.length - 3);
      for (let i = 3; i < buf.length; i += 1) out[i - 3] = buf[i] ^ 0x5a;
      return out.toString('utf8');
    },
  };
}

function collectFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(dir);
  return out;
}

function makeHarness(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'briefing-settings-service-'));
  const env = { ...(options.env || {}) };
  // 兼容既有用例：显式指定 offline 时通过环境变量 BRIEFING_OFFLINE 模拟部署模式（高优先级）。
  if (options.offline !== undefined && env.BRIEFING_OFFLINE === undefined) {
    env.BRIEFING_OFFLINE = options.offline ? 'true' : 'false';
  }
  const prefs = new PreferencesStore(dir);
  const safeStorage = options.safeStorage === undefined ? makeSafeStorage() : options.safeStorage;
  const ai = new AiSettingsStore(dir, { safeStorage });
  const calls = {
    retry: 0,
    retryArgs: [],
    testAi: [],
    logs: [],
    panelOpen: [],
    envAtRetry: null,
    offlineAtRetry: null,
  };
  const retrySequence = Array.isArray(options.retrySequence) ? options.retrySequence.slice() : null;
  const backend =
    options.backend !== undefined
      ? options.backend
      : {
          retry: async () => {
            calls.retry += 1;
            let result = options.retryResult || { state: 'ready', message: '本地服务已就绪' };
            if (retrySequence && retrySequence.length > 0) {
              result = retrySequence.shift();
            }
            if (result instanceof Error) throw result;
            return result;
          },
        };
  let latestStatus = options.generating ? 'running' : 'succeeded';
  let sequenceIndex = 0;
  const api = {
    getLatestBriefing: async () => {
      const status = Array.isArray(options.generatingSequence)
        ? options.generatingSequence[Math.min(sequenceIndex++, options.generatingSequence.length - 1)]
        : latestStatus;
      return {
        ok: true,
        data: { briefing: null, is_stale: false, last_attempt: { status } },
      };
    },
  };
  let service;
  const fakeTestAi =
    options.testAiConnection ||
    (async (opts) => {
      calls.testAi.push(opts);
      return { ok: true, data: { latencyMs: 12, model: opts.model, httpStatus: 200 } };
    });
  service = new SettingsService({
    dataDir: dir,
    preferencesStore: prefs,
    aiSettingsStore: ai,
    getPreferencesView: () => prefs.read(),
    getEnv: () => env,
    isExternal: () => Boolean(options.external),
    getApi: () => api,
    getBackend: () => backend,
    testAiConnection: fakeTestAi,
    onPanelOpenChange: (open) => calls.panelOpen.push(open),
    logger: { warn: (msg) => calls.logs.push(String(msg)) },
  });
  // 模拟初始 Java 后端已就绪，记录实际生效的初始运行模式。
  if (options.autoReady !== false) service.markBackendReady();
  // 让在线托管测试可观测重启时注入的环境（实际由 BackendManager 在 spawn 前调用 provider）。
  if (options.backend === undefined && backend && typeof backend.retry === 'function') {
    const originalRetry = backend.retry;
    backend.retry = async (...args) => {
      calls.retryArgs.push(args);
      calls.envAtRetry = service.getChildLlmEnv();
      calls.offlineAtRetry = service.isOfflineEffective();
      return originalRetry(...args);
    };
  }
  return {
    dir,
    env,
    prefs,
    ai,
    safeStorage,
    service,
    calls,
    setGenerating: (value) => {
      latestStatus = value ? 'running' : 'succeeded';
      // 显式设置后关闭预设序列，后续检查统一使用最新状态。
      if (Array.isArray(options.generatingSequence)) options.generatingSequence = null;
    },
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function validSaveInput(overrides = {}) {
  const base = {
    preferences: { topics: ['ai', 'dev'], clickPersonalization: true },
    ai: {
      enabled: true,
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      timeoutMs: 20000,
      apiKeyAction: 'keep',
    },
  };
  return { ...base, ...overrides };
}

test('settings-service: 默认视图脱敏且反映默认值/点击个性化开启', () => {
  const h = makeHarness();
  try {
    const res = h.service.getView();
    assert.equal(res.ok, true);
    const view = res.data;
    assert.equal(view.preferences.onboarded, false);
    assert.deepEqual(view.preferences.topics, ['ai', 'dev', 'product']);
    assert.equal(view.preferences.clickPersonalization, true);
    assert.ok(Array.isArray(view.preferences.topicCatalog));
    assert.deepEqual(view.clickStats, { count: 0, bytes: 0, lastAt: null, exists: false });
    assert.equal(view.storage.dataDir, h.dir);
    assert.equal(view.storage.preferencesFile, 'preferences.json');
    assert.equal(view.storage.interactionsFile, 'interactions.jsonl');
    assert.equal(view.storage.settingsFile, 'settings.json');
    assert.equal(view.storage.keyFile, 'secrets/llm-key.dat');
    assert.deepEqual(view.ai.stored, {
      enabled: true,
      baseUrl: DEFAULT_BASE_URL,
      model: DEFAULT_MODEL,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
    assert.deepEqual(view.ai.effective, view.ai.stored);
    assert.deepEqual(view.ai.sources, {
      enabled: 'default',
      baseUrl: 'default',
      model: 'default',
      timeoutMs: 'default',
      apiKey: 'none',
    });
    assert.deepEqual(view.ai.overrides, {
      enabled: false,
      baseUrl: false,
      model: false,
      timeoutMs: false,
      apiKey: false,
    });
    assert.deepEqual(view.ai.apiKey, {
      hasSavedKey: false,
      keyState: 'none',
      encryptionAvailable: true,
      source: 'none',
      envKeyName: null,
    });
    assert.equal(view.ai.offline, true);
    assert.deepEqual(view.ai.offlineSetting, {
      stored: true,
      effective: true,
      target: true,
      pendingRestart: false,
      source: 'default',
      envOverride: false,
      backendStopped: false,
      effectiveKnown: true,
      externalBackend: false,
    });
    assert.equal(view.ai.externalBackend, false);
    assert.equal(view.ai.settingsExists, false);
    assert.equal(view.ai.settingsWarning, null);
    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes('sk-'), false);
    assert.equal(serialized.includes('ciphertext'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(view.ai, 'apiKeyValue'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(view.ai.effective, 'apiKey'), false);
  } finally {
    h.cleanup();
  }
});

test('settings-service: 环境变量覆盖优先级（字段/Key）、测试连接按生效值且视图不泄露 Key', async () => {
  const env = {
    BRIEFING_LLM_ENABLED: 'false',
    BRIEFING_LLM_BASE_URL: 'https://env.example.com/v1/',
    BRIEFING_LLM_MODEL: 'env-model',
    BRIEFING_LLM_TIMEOUT_MS: '15000',
    BRIEFING_LLM_API_KEY: 'env-secret-123',
  };
  const h = makeHarness({ env });
  try {
    const res = h.service.getView();
    const view = res.data;
    assert.equal(view.ai.effective.enabled, false);
    assert.equal(view.ai.effective.baseUrl, 'https://env.example.com/v1');
    assert.equal(view.ai.effective.model, 'env-model');
    assert.equal(view.ai.effective.timeoutMs, 15000);
    assert.deepEqual(view.ai.sources, {
      enabled: 'env',
      baseUrl: 'env',
      model: 'env',
      timeoutMs: 'env',
      apiKey: 'env:BRIEFING_LLM_API_KEY',
    });
    assert.deepEqual(view.ai.overrides, {
      enabled: true,
      baseUrl: true,
      model: true,
      timeoutMs: true,
      apiKey: true,
    });
    assert.equal(view.ai.apiKey.source, 'env:BRIEFING_LLM_API_KEY');
    assert.equal(view.ai.apiKey.envKeyName, 'BRIEFING_LLM_API_KEY');
    assert.equal(JSON.stringify(res).includes('env-secret-123'), false);
    const childEnv = h.service.getChildLlmEnv();
    assert.equal(childEnv.BRIEFING_LLM_API_KEY, 'env-secret-123');
    assert.equal(childEnv.DEEPSEEK_API_KEY, null);
    assert.equal(childEnv.BRIEFING_LLM_ENABLED, 'false');
    assert.equal(childEnv.BRIEFING_LLM_BASE_URL, 'https://env.example.com/v1');
    assert.equal(childEnv.BRIEFING_LLM_MODEL, 'env-model');
    assert.equal(childEnv.BRIEFING_LLM_TIMEOUT_MS, '15000');
    assert.deepEqual(view.ai.warnings, []);

    // 环境变量覆盖 + 未编辑的设置页默认值：测试连接必须使用生效的环境变量 Base URL/模型/超时/Key，
    // 不能把环境变量 Key 发往设置页里的默认端点。
    const envTest = await h.service.testAiConnection({
      baseUrl: DEFAULT_BASE_URL,
      model: DEFAULT_MODEL,
      timeoutMs: String(DEFAULT_TIMEOUT_MS),
    });
    assert.equal(envTest.ok, true, JSON.stringify(envTest));
    assert.equal(h.calls.testAi.length, 1);
    assert.equal(h.calls.testAi[0].baseUrl, 'https://env.example.com/v1');
    assert.equal(h.calls.testAi[0].model, 'env-model');
    assert.equal(h.calls.testAi[0].timeoutMs, 15000);
    assert.equal(h.calls.testAi[0].apiKey, 'env-secret-123');
    assert.equal(JSON.stringify(envTest).includes('env-secret-123'), false);

    // 用户显式修改草稿字段时，测试连接使用草稿（Key 为空仍回退环境变量 Key）。
    await h.service.testAiConnection({
      baseUrl: 'https://draft.example.com/v1',
      model: 'draft-model',
      timeoutMs: '9000',
      apiKey: 'draft-key',
    });
    assert.equal(h.calls.testAi[1].baseUrl, 'https://draft.example.com/v1');
    assert.equal(h.calls.testAi[1].model, 'draft-model');
    assert.equal(h.calls.testAi[1].timeoutMs, 9000);
    assert.equal(h.calls.testAi[1].apiKey, 'draft-key');
    // 草稿 Key 场景不应触发已保存 Key 解密（此环境变量场景下也无已保存文件）
    assert.equal(h.safeStorage.state.decryptCalls, 0);

    // 仅 DEEPSEEK_API_KEY 时回退来源标注
    delete h.env.BRIEFING_LLM_API_KEY;
    h.env.DEEPSEEK_API_KEY = 'deepseek-secret-456';
    const view2 = h.service.getView().data;
    assert.equal(view2.ai.apiKey.source, 'env:DEEPSEEK_API_KEY');
    assert.equal(view2.ai.apiKey.envKeyName, 'DEEPSEEK_API_KEY');
    assert.equal(JSON.stringify(h.service.getView()).includes('deepseek-secret-456'), false);
    assert.equal(h.service.getChildLlmEnv().BRIEFING_LLM_API_KEY, 'deepseek-secret-456');
  } finally {
    h.cleanup();
  }
});

test('settings-service: 环境变量超时超出设置页范围时测试连接安全钳制到 1000–120000', async () => {
  for (const [raw, expected] of [
    ['300000', 120000],
    ['500', 1000],
  ]) {
    const h = makeHarness({
      env: { BRIEFING_LLM_API_KEY: 'env-key', BRIEFING_LLM_TIMEOUT_MS: raw },
    });
    try {
      const res = await h.service.testAiConnection({
        baseUrl: DEFAULT_BASE_URL,
        model: DEFAULT_MODEL,
        timeoutMs: String(DEFAULT_TIMEOUT_MS),
      });
      assert.equal(res.ok, true, `${raw}: ${JSON.stringify(res)}`);
      assert.equal(h.calls.testAi[0].timeoutMs, expected, raw);
      assert.equal(h.service.getView().data.ai.effective.timeoutMs, Number(raw));
    } finally {
      h.cleanup();
    }
  }
});

test('settings-service: 离线保存写入偏好/settings/密文且明文 Key 不落盘不进返回/日志', async () => {
  const h = makeHarness();
  const key = 'sk-test-secret-key-987654';
  try {
    const res = await h.service.save({
      preferences: { topics: ['ai', 'finance'], clickPersonalization: false },
      ai: {
        enabled: false,
        baseUrl: 'https://api.openai.com/v1/',
        model: 'gpt-4o-mini',
        timeoutMs: 30000,
        apiKeyAction: 'replace',
        apiKey: key,
      },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.saved, true);
    assert.equal(res.data.preferencesChanged, true);
    assert.equal(res.data.aiChanged, true);
    assert.equal(res.data.aiBlocked, false);
    assert.equal(res.data.apply.state, 'deferred-offline');
    assert.match(res.data.apply.message, /当前离线模式/);
    assert.match(res.data.apply.message, /开启在线模式/);
    assert.equal(h.calls.retry, 0, '离线模式不应重启后端');
    assert.equal(JSON.stringify(res).includes(key), false);

    const prefsFile = JSON.parse(fs.readFileSync(path.join(h.dir, 'preferences.json'), 'utf8'));
    assert.deepEqual(prefsFile.topics, ['ai', 'finance']);
    assert.equal(prefsFile.onboarded, true);
    assert.equal(prefsFile.click_personalization, false);
    const settingsFile = JSON.parse(fs.readFileSync(path.join(h.dir, 'settings.json'), 'utf8'));
    assert.equal(settingsFile.version, 1);
    assert.deepEqual(settingsFile.llm, {
      enabled: false,
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      timeoutMs: 30000,
    });
    assert.equal(typeof settingsFile.updated_at, 'string');

    const keyPath = path.join(h.dir, 'secrets', 'llm-key.dat');
    assert.equal(fs.existsSync(keyPath), true);
    const keyBytes = fs.readFileSync(keyPath);
    assert.equal(keyBytes.toString('utf8').includes(key), false);
    assert.equal(keyBytes.toString('utf8').includes(Buffer.from(key).toString('base64')), false);
    assert.equal(keyBytes.toString('utf8').startsWith('BRIEFING-LLM-KEY-V1\n'), true);

    // 全目录扫描无明文 Key
    for (const file of collectFiles(h.dir)) {
      const content = fs.readFileSync(file);
      assert.equal(content.includes(Buffer.from(key, 'utf8')), false, `${file} 不应含明文 Key`);
    }

    const view = res.data.view;
    assert.equal(view.ai.stored.enabled, false);
    assert.equal(view.ai.stored.baseUrl, 'https://api.openai.com/v1');
    assert.equal(view.ai.stored.model, 'gpt-4o-mini');
    assert.equal(view.ai.stored.timeoutMs, 30000);
    assert.equal(view.ai.apiKey.hasSavedKey, true);
    assert.equal(view.ai.apiKey.keyState, 'saved');
    assert.equal(view.ai.apiKey.source, 'settings');
    assert.equal(view.preferences.clickPersonalization, false);
    assert.equal(JSON.stringify(view).includes(key), false);

    // 点击个性化关闭：点击不再计数
    const click = h.prefs.recordClick({ title: '标题', summary: '摘要', source: '来源' });
    assert.deepEqual(click, { ok: true, data: { recorded: false } });
    assert.equal(h.prefs.getInteractionStats().count, 0);

    // 日志只含固定安全文案
    assert.ok(h.calls.logs.length >= 1);
    for (const line of h.calls.logs) {
      assert.match(line, /^\[settings\] saved /);
      assert.equal(line.includes(key), false);
      assert.equal(line.includes('gpt-4o-mini'), false);
      assert.equal(line.includes('openai'), false);
    }
  } finally {
    h.cleanup();
  }
});

test('settings-service: 在线+托管保存 AI 配置后重启后端并在重启时注入新配置，重复保存不重启', async () => {
  const h = makeHarness({ offline: false });
  const key = 'sk-online-secret-111';
  try {
    // 模拟启动时注入基线（默认配置）
    const baseline = h.service.getChildLlmEnv();
    assert.equal(baseline.BRIEFING_LLM_ENABLED, 'true');
    assert.equal(baseline.BRIEFING_LLM_API_KEY, null);

    const payload = {
      preferences: { topics: ['ai', 'dev', 'product'], clickPersonalization: true },
      ai: {
        enabled: true,
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen-max',
        timeoutMs: 25000,
        apiKeyAction: 'replace',
        apiKey: key,
      },
    };
    const res = await h.service.save(payload);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.aiChanged, true);
    assert.equal(res.data.apply.state, 'restarted');
    assert.equal(res.data.apply.message, '设置已保存并生效');
    assert.equal(h.calls.retry, 1);
    assert.deepEqual(h.calls.retryArgs[0][0], { force: true }, '设置页保存应强制重启，避免复用旧启动 Promise');
    assert.equal(h.calls.envAtRetry.BRIEFING_LLM_BASE_URL, 'http://127.0.0.1:11434/v1');
    assert.equal(h.calls.envAtRetry.BRIEFING_LLM_MODEL, 'qwen-max');
    assert.equal(h.calls.envAtRetry.BRIEFING_LLM_TIMEOUT_MS, '25000');
    assert.equal(h.calls.envAtRetry.BRIEFING_LLM_API_KEY, key);
    assert.equal(h.calls.envAtRetry.DEEPSEEK_API_KEY, null);
    assert.equal(JSON.stringify(res).includes(key), false);

    // 相同配置再次保存（keep，不带 apiKey 字段）：apply unchanged、不再重启
    const aiKeep = { ...payload.ai, apiKeyAction: 'keep' };
    delete aiKeep.apiKey;
    const res2 = await h.service.save({ ...payload, ai: aiKeep });
    assert.equal(res2.ok, true, JSON.stringify(res2));
    assert.equal(res2.data.aiChanged, false);
    assert.equal(res2.data.apply.state, 'unchanged');
    assert.equal(h.calls.retry, 1);

    // 仅改模型 → 重启；清空 Key → 重启且新 env 不再含 Key
    const aiClear = { ...payload.ai, model: 'qwen-plus', apiKeyAction: 'clear' };
    delete aiClear.apiKey;
    const res3 = await h.service.save({
      preferences: payload.preferences,
      ai: aiClear,
    });
    assert.equal(res3.ok, true, JSON.stringify(res3));
    assert.equal(res3.data.aiChanged, true);
    assert.equal(res3.data.apply.state, 'restarted');
    assert.equal(h.calls.retry, 2);
    assert.equal(h.calls.envAtRetry.BRIEFING_LLM_MODEL, 'qwen-plus');
    assert.equal(h.calls.envAtRetry.BRIEFING_LLM_API_KEY, null);
    assert.equal(res3.data.view.ai.apiKey.hasSavedKey, false);
    assert.equal(res3.data.view.ai.apiKey.keyState, 'none');
    assert.equal(fs.existsSync(path.join(h.dir, 'secrets', 'llm-key.dat')), false);
  } finally {
    h.cleanup();
  }
});

test('settings-service: 后端重启失败时保留已保存设置并返回明确 failed 提示', async () => {
  const h = makeHarness({
    offline: false,
    retryResult: { state: 'failed', message: '端口 18080 已被占用，请关闭占用该端口的程序' },
  });
  try {
    h.service.getChildLlmEnv();
    const res = await h.service.save({
      preferences: { topics: ['ai'], clickPersonalization: true },
      ai: {
        enabled: true,
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        timeoutMs: 20000,
        apiKeyAction: 'replace',
        apiKey: 'sk-restart-fail',
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.data.saved, true);
    assert.equal(res.data.apply.state, 'failed');
    assert.equal(res.data.apply.message.includes('设置已保存，但本地服务重启失败：'), true);
    assert.equal(res.data.apply.message.includes('端口 18080 已被占用'), true);
    assert.equal(res.data.apply.message.includes('sk-restart-fail'), false);
    const settingsFile = JSON.parse(fs.readFileSync(path.join(h.dir, 'settings.json'), 'utf8'));
    assert.equal(settingsFile.llm.model, 'deepseek-chat');
    assert.equal(fs.existsSync(path.join(h.dir, 'secrets', 'llm-key.dat')), true);
    // 新视图仍显示已保存有效值
    assert.equal(res.data.view.ai.apiKey.hasSavedKey, true);
  } finally {
    h.cleanup();
  }
});

test('settings-service: 外部后端模式不重启，离线/外部 apply 状态正确', async () => {
  const external = makeHarness({ offline: false, external: true });
  try {
    external.service.getChildLlmEnv();
    const res = await external.service.save({
      preferences: { topics: ['ai', 'dev', 'product'], clickPersonalization: true },
      ai: {
        enabled: false,
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        timeoutMs: 20000,
        apiKeyAction: 'keep',
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.data.apply.state, 'external-not-applied');
    assert.equal(res.data.apply.message.includes('外部后端模式'), true);
    assert.equal(external.calls.retry, 0);
    assert.equal(res.data.view.ai.externalBackend, true);
  } finally {
    external.cleanup();
  }
});

test('settings-service: 生成任务进行中时跳过 AI 保存/重启，但内容偏好仍保存', async () => {
  const h = makeHarness({ offline: false, generating: true });
  const key = 'sk-blocked-key-333';
  try {
    h.service.getChildLlmEnv();
    const res = await h.service.save({
      preferences: { topics: ['science', 'life'], clickPersonalization: true },
      ai: {
        enabled: true,
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-reasoner',
        timeoutMs: 20000,
        apiKeyAction: 'replace',
        apiKey: key,
      },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.saved, true);
    assert.equal(res.data.preferencesChanged, true);
    assert.equal(res.data.aiChanged, false);
    assert.equal(res.data.aiBlocked, true);
    assert.equal(res.data.apply.state, 'blocked-generating');
    assert.equal(res.data.apply.message, '正在生成简报，请稍后再保存需重启本地服务的设置');
    assert.equal(h.calls.retry, 0);
    assert.deepEqual(h.prefs.read().topics, ['science', 'life']);
    assert.equal(fs.existsSync(path.join(h.dir, 'settings.json')), false, '被阻止时不应写 AI 设置');
    assert.equal(fs.existsSync(path.join(h.dir, 'secrets', 'llm-key.dat')), false, '被阻止时不应保存 Key');
    assert.equal(res.data.view.ai.stored.model, DEFAULT_MODEL);
    assert.equal(JSON.stringify(res).includes(key), false);

    // 生成结束后重试，正常保存并重启
    h.setGenerating(false);
    const res2 = await h.service.save({
      preferences: { topics: ['science', 'life'], clickPersonalization: true },
      ai: {
        enabled: true,
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-reasoner',
        timeoutMs: 20000,
        apiKeyAction: 'replace',
        apiKey: key,
      },
    });
    assert.equal(res2.ok, true, JSON.stringify(res2));
    assert.equal(res2.data.aiBlocked, false);
    assert.equal(res2.data.aiChanged, true);
    assert.equal(res2.data.apply.state, 'restarted');
    assert.equal(h.calls.retry, 1);
  } finally {
    h.cleanup();
  }
});

test('settings-service: 保存入参严格校验，失败时不写任何文件', async () => {
  const h = makeHarness({ offline: true });
  const baseAi = {
    enabled: true,
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    timeoutMs: 20000,
    apiKeyAction: 'keep',
  };
  const basePrefs = { topics: ['ai', 'dev', 'product'], clickPersonalization: true };
  const cases = [
    [null, 'INVALID_REQUEST'],
    [{ preferences: basePrefs }, 'INVALID_REQUEST'],
    [{ ...validSaveInput(), extra: true }, 'INVALID_REQUEST'],
    [{ preferences: { ...basePrefs, extra: 1 }, ai: baseAi }, 'INVALID_REQUEST'],
    [{ preferences: { ...basePrefs, topics: [] }, ai: baseAi }, 'INVALID_REQUEST'],
    [{ preferences: { ...basePrefs, topics: ['unknown-topic'] }, ai: baseAi }, 'INVALID_REQUEST'],
    [{ preferences: { ...basePrefs, topics: 'ai' }, ai: baseAi }, 'INVALID_REQUEST'],
    [{ preferences: { ...basePrefs, clickPersonalization: 'yes' }, ai: baseAi }, 'INVALID_REQUEST'],
    [{ preferences: basePrefs, ai: { ...baseAi, extra: true } }, 'INVALID_REQUEST'],
    [{ preferences: basePrefs, ai: { ...baseAi, enabled: 'true' } }, 'INVALID_REQUEST'],
    [{ preferences: basePrefs, ai: { ...baseAi, baseUrl: 'http://api.deepseek.com' } }, 'INSECURE_BASE_URL'],
    [{ preferences: basePrefs, ai: { ...baseAi, baseUrl: 'https://user:pass@api.deepseek.com' } }, 'INVALID_BASE_URL'],
    [{ preferences: basePrefs, ai: { ...baseAi, baseUrl: 'https://api.deepseek.com?x=1' } }, 'INVALID_BASE_URL'],
    [{ preferences: basePrefs, ai: { ...baseAi, model: '' } }, 'INVALID_MODEL'],
    [{ preferences: basePrefs, ai: { ...baseAi, model: 'bad model' } }, 'INVALID_MODEL'],
    [{ preferences: basePrefs, ai: { ...baseAi, timeoutMs: 999 } }, 'INVALID_TIMEOUT'],
    [{ preferences: basePrefs, ai: { ...baseAi, timeoutMs: 120001 } }, 'INVALID_TIMEOUT'],
    [{ preferences: basePrefs, ai: { ...baseAi, timeoutMs: 1500.5 } }, 'INVALID_TIMEOUT'],
    [{ preferences: basePrefs, ai: { ...baseAi, apiKeyAction: 'replace' } }, 'INVALID_API_KEY'],
    [{ preferences: basePrefs, ai: { ...baseAi, apiKeyAction: 'replace', apiKey: '   ' } }, 'INVALID_API_KEY'],
    [{ preferences: basePrefs, ai: { ...baseAi, apiKeyAction: 'clear', apiKey: 'sk-should-not-pass' } }, 'INVALID_REQUEST'],
    [{ preferences: basePrefs, ai: { ...baseAi, apiKeyAction: 'unknown' } }, 'INVALID_REQUEST'],
  ];
  try {
    for (const [input, expectedCode] of cases) {
      const res = await h.service.save(input);
      assert.equal(res.ok, false, JSON.stringify(input));
      assert.equal(res.error.code, expectedCode, JSON.stringify(input));
      assert.equal(typeof res.error.message, 'string');
      assert.ok(res.error.message.length > 0);
      assert.equal(res.error.message.includes('sk-should-not-pass'), false);
    }
    const emptyTopics = await h.service.save({ preferences: { ...basePrefs, topics: [] }, ai: baseAi });
    assert.equal(emptyTopics.error.message, '请至少选择一项内容偏好');
    assert.equal(fs.existsSync(path.join(h.dir, 'preferences.json')), false);
    assert.equal(fs.existsSync(path.join(h.dir, 'settings.json')), false);
    assert.equal(fs.existsSync(path.join(h.dir, 'secrets', 'llm-key.dat')), false);
  } finally {
    h.cleanup();
  }
});

test('settings-service: safeStorage 不可用/加密失败时拒绝保存 Key、不回退明文，非敏感字段仍保存', async () => {
  {
    const storage = makeSafeStorage({ available: false });
    const h = makeHarness({ offline: true, safeStorage: storage });
    try {
      const res = await h.service.save({
        preferences: { topics: ['ai', 'science'], clickPersonalization: true },
        ai: {
          enabled: false,
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini',
          timeoutMs: 20000,
          apiKeyAction: 'replace',
          apiKey: 'sk-unavailable-secret',
        },
      });
      // 非敏感字段已保存 + Key 失败：返回结构化 partial 结果，不误报整体失败
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.data.saved, true);
      assert.equal(res.data.partial, true);
      assert.deepEqual(res.data.savedParts, { preferences: true, settings: true, key: false });
      assert.equal(res.data.keyError.code, 'ENCRYPTION_UNAVAILABLE');
      assert.equal(
        res.data.keyError.message,
        '当前系统无法安全加密保存 API Key，请配置环境变量或稍后重试',
      );
      assert.equal(res.data.apply.state, 'failed');
      assert.equal(res.data.apply.message.includes('API Key 未保存'), true);
      assert.equal(res.data.apply.message.includes('当前系统无法安全加密保存 API Key'), true);
      assert.equal(JSON.stringify(res).includes('sk-unavailable-secret'), false);
      // 非敏感字段已保存
      const settingsFile = JSON.parse(fs.readFileSync(path.join(h.dir, 'settings.json'), 'utf8'));
      assert.equal(settingsFile.llm.model, 'gpt-4o-mini');
      assert.equal(settingsFile.llm.enabled, false);
      const prefsFile = JSON.parse(fs.readFileSync(path.join(h.dir, 'preferences.json'), 'utf8'));
      assert.deepEqual(prefsFile.topics, ['ai', 'science']);
      // 无明文/密文 Key 文件
      assert.equal(fs.existsSync(path.join(h.dir, 'secrets', 'llm-key.dat')), false);
      for (const file of collectFiles(h.dir)) {
        assert.equal(fs.readFileSync(file).includes(Buffer.from('sk-unavailable-secret')), false);
      }
      const view = res.data.view;
      assert.equal(view.ai.apiKey.encryptionAvailable, false);
      assert.equal(view.ai.apiKey.keyState, 'unavailable');
      assert.equal(view.ai.apiKey.hasSavedKey, false);
      assert.equal(view.ai.stored.model, 'gpt-4o-mini');
      assert.equal(view.preferences.topics.includes('science'), true);
    } finally {
      h.cleanup();
    }
  }
  {
    const storage = makeSafeStorage({ failEncrypt: true });
    const h = makeHarness({ offline: true, safeStorage: storage });
    try {
      const res = await h.service.save({
        preferences: { topics: ['ai', 'dev', 'product'], clickPersonalization: true },
        ai: {
          enabled: true,
          baseUrl: 'https://api.deepseek.com',
          model: 'deepseek-chat',
          timeoutMs: 20000,
          apiKeyAction: 'replace',
          apiKey: 'sk-encrypt-throw-secret',
        },
      });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.data.partial, true);
      assert.equal(res.data.keyError.code, 'ENCRYPTION_UNAVAILABLE');
      assert.equal(res.data.savedParts.settings, true);
      assert.equal(res.data.savedParts.key, false);
      assert.equal(fs.existsSync(path.join(h.dir, 'secrets', 'llm-key.dat')), false);
      assert.equal(JSON.stringify(res).includes('sk-encrypt-throw-secret'), false);
    } finally {
      h.cleanup();
    }
  }
});

test('settings-service: AI 设置保存失败但偏好已保存时返回 partial 结果与最新视图', async () => {
  const h = makeHarness({ offline: true });
  try {
    h.ai.saveSettings = () => ({
      ok: false,
      error: { code: 'SETTINGS_SAVE_FAILED', message: '保存 AI 设置失败' },
    });
    const res = await h.service.save({
      preferences: { topics: ['ai', 'life'], clickPersonalization: true },
      ai: {
        enabled: true,
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        timeoutMs: 20000,
        apiKeyAction: 'keep',
      },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.partial, true);
    assert.equal(res.data.preferencesChanged, true);
    assert.equal(res.data.aiChanged, false);
    assert.deepEqual(res.data.savedParts, { preferences: true, settings: false, key: false });
    assert.equal(res.data.apply.state, 'failed');
    assert.equal(res.data.apply.message, '内容偏好已保存，但 AI 设置保存失败：保存 AI 设置失败');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.dir, 'preferences.json'), 'utf8')).topics, [
      'ai',
      'life',
    ]);
    assert.equal(res.data.view.preferences.topics.includes('life'), true);
    assert.equal(fs.existsSync(path.join(h.dir, 'settings.json')), false);
  } finally {
    h.cleanup();
  }
});

test('settings-service: 在线托管保存时生成任务在重启前出现则跳过重启并明确提示', async () => {
  const h = makeHarness({ offline: false, generatingSequence: ['succeeded', 'running'] });
  try {
    h.service.getChildLlmEnv();
    const res = await h.service.save({
      preferences: { topics: ['ai', 'dev', 'product'], clickPersonalization: true },
      ai: {
        enabled: true,
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-reasoner',
        timeoutMs: 20000,
        apiKeyAction: 'replace',
        apiKey: 'sk-race-secret',
      },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.aiChanged, true);
    assert.equal(res.data.apply.state, 'failed');
    assert.equal(res.data.apply.message.includes('正在生成简报，未重启本地服务'), true);
    assert.equal(h.calls.retry, 0, '竞态复核发现生成中时不得重启后端');
    assert.match(res.data.apply.message, /重新保存设置重试重启/);
    // 设置已保存
    assert.equal(JSON.parse(fs.readFileSync(path.join(h.dir, 'settings.json'), 'utf8')).llm.model, 'deepseek-reasoner');
    assert.equal(fs.existsSync(path.join(h.dir, 'secrets', 'llm-key.dat')), true);

    // 生成结束后在同一面板再次保存相同配置：AI 配置未生效（指纹仍为旧值），应重试重启
    h.setGenerating(false);
    const payload = {
      preferences: { topics: ['ai', 'dev', 'product'], clickPersonalization: true },
      ai: { ...res.data.view.ai.stored, apiKeyAction: 'replace', apiKey: 'sk-race-secret' },
    };
    const retryRes = await h.service.save(payload);
    assert.equal(retryRes.ok, true, JSON.stringify(retryRes));
    assert.equal(retryRes.data.aiChanged, true, '竞态失败后相同 AI 配置再次保存应重试重启');
    assert.equal(retryRes.data.apply.state, 'restarted');
    assert.equal(h.calls.retry, 1);
    const again = await h.service.save(payload);
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.data.aiChanged, false);
    assert.equal(again.data.apply.state, 'unchanged');
    assert.equal(h.calls.retry, 1);
  } finally {
    h.cleanup();
  }
});

test('settings-service: 重启失败时已保存的 AI 配置不记为已生效，再次保存同配置会重试重启', async () => {
  const h = makeHarness({
    offline: false,
    retryResult: { state: 'failed', message: '启动超时' },
  });
  try {
    h.service.getChildLlmEnv();
    const payload = validSaveInput({
      ai: {
        enabled: true,
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-reasoner',
        timeoutMs: 20000,
        apiKeyAction: 'keep',
      },
    });
    const res = await h.service.save(payload);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.aiChanged, true);
    assert.equal(res.data.apply.state, 'failed');
    assert.match(res.data.apply.message, /可重新保存设置重试重启本地服务/);
    assert.equal(h.calls.retry, 1);

    // 相同配置再次保存：spawn 失败/超时未提升已生效指纹，应再次触发重启
    const res2 = await h.service.save(payload);
    assert.equal(res2.ok, true, JSON.stringify(res2));
    assert.equal(res2.data.aiChanged, true, '重启失败后不可把已保存配置误记为已生效');
    assert.equal(res2.data.apply.state, 'failed');
    assert.equal(h.calls.retry, 2);
  } finally {
    h.cleanup();
  }
});

test('settings-service: 密文损坏视为 undecryptable，环境变量 Key 仍可兜底，重输可恢复', async () => {
  const env = { DEEPSEEK_API_KEY: 'env-fallback-key' };
  const h = makeHarness({ env });
  try {
    const keyPath = path.join(h.dir, 'secrets', 'llm-key.dat');
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    fs.writeFileSync(keyPath, 'BRIEFING-LLM-KEY-V1\ncorrupted-bytes', 'utf8');
    const view = h.service.getView().data;
    assert.equal(view.ai.apiKey.hasSavedKey, true);
    assert.equal(view.ai.apiKey.keyState, 'undecryptable');
    assert.equal(view.ai.apiKey.source, 'env:DEEPSEEK_API_KEY');
    assert.equal(h.service.getChildLlmEnv().BRIEFING_LLM_API_KEY, 'env-fallback-key');

    const res = await h.service.save({
      preferences: { topics: ['ai', 'dev', 'product'], clickPersonalization: true },
      ai: {
        enabled: true,
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        timeoutMs: 20000,
        apiKeyAction: 'replace',
        apiKey: 'sk-recovered-key',
      },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.view.ai.apiKey.keyState, 'saved');
    // 环境变量 Key 仍优先
    assert.equal(res.data.view.ai.apiKey.source, 'env:DEEPSEEK_API_KEY');
    assert.equal(h.service.getChildLlmEnv().BRIEFING_LLM_API_KEY, 'env-fallback-key');
  } finally {
    h.cleanup();
  }
});

test('settings-service: 清空点击历史幂等且不影响偏好/引导', async () => {
  const h = makeHarness();
  try {
    h.prefs.save({ topics: ['ai', 'finance'], clickPersonalization: true });
    h.prefs.recordClick({ title: '新闻一', summary: '摘要', source: '来源' });
    h.prefs.recordClick({ title: '新闻二', summary: '摘要', source: '来源' });
    assert.equal(h.prefs.getInteractionStats().count, 2);

    const res = h.service.clearClickHistory();
    assert.equal(res.ok, true);
    assert.equal(res.data.clickStats.count, 0);
    assert.equal(res.data.clickStats.exists, false);
    assert.equal(res.data.clickStats.bytes, 0);
    assert.equal(fs.existsSync(path.join(h.dir, 'interactions.jsonl')), false);
    const prefsFile = JSON.parse(fs.readFileSync(path.join(h.dir, 'preferences.json'), 'utf8'));
    assert.deepEqual(prefsFile.topics, ['ai', 'finance']);
    assert.equal(prefsFile.onboarded, true);
    assert.equal(h.prefs.read().onboarded, true);

    // 重复清空幂等成功
    const again = h.service.clearClickHistory();
    assert.equal(again.ok, true);
    assert.equal(again.data.clickStats.count, 0);
  } finally {
    h.cleanup();
  }
});

test('settings-service: 测试连接合并草稿/有效 Key/超时，校验失败不发请求，可取消与单飞', async () => {
  {
    const h = makeHarness({
      env: { BRIEFING_LLM_API_KEY: 'env-key', BRIEFING_LLM_TIMEOUT_MS: '15000' },
    });
    try {
      const ok = await h.service.testAiConnection({
        baseUrl: 'https://api.openai.com/v1/',
        model: ' gpt-4o-mini ',
      });
      assert.equal(ok.ok, true);
      assert.equal(h.calls.testAi.length, 1);
      const opts = h.calls.testAi[0];
      assert.equal(opts.baseUrl, 'https://api.openai.com/v1');
      assert.equal(opts.model, 'gpt-4o-mini');
      assert.equal(opts.apiKey, 'env-key');
      assert.equal(opts.timeoutMs, 15000);
      assert.ok(opts.signal instanceof AbortSignal);
      assert.equal(JSON.stringify(ok).includes('env-key'), false);

      // 草稿 Key 优先
      await h.service.testAiConnection({
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'draft-key',
        timeoutMs: '8000',
      });
      assert.equal(h.calls.testAi[1].apiKey, 'draft-key');
      assert.equal(h.calls.testAi[1].timeoutMs, 8000);
      // 空白草稿 Key 回退有效 Key
      await h.service.testAiConnection({
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiKey: '   ',
      });
      assert.equal(h.calls.testAi[2].apiKey, 'env-key');

      const before = h.calls.testAi.length;
      assert.equal((await h.service.testAiConnection({ baseUrl: 'http://api.openai.com', model: 'm' })).error.code, 'TEST_INVALID_URL');
      assert.equal((await h.service.testAiConnection({ baseUrl: 'https://api.openai.com', model: '' })).error.code, 'TEST_INVALID_MODEL');
      assert.equal((await h.service.testAiConnection({ baseUrl: 'https://api.openai.com', model: 'm', timeoutMs: 10 })).error.code, 'TEST_INVALID_TIMEOUT');
      assert.equal((await h.service.testAiConnection({ baseUrl: 'https://api.openai.com', model: 'm', extra: 1 })).error.code, 'INVALID_REQUEST');
      assert.equal((await h.service.testAiConnection({ baseUrl: 'https://api.openai.com', model: 'm', apiKey: 'bad key' })).error.code, 'TEST_INVALID_API_KEY');
      assert.equal(h.calls.testAi.length, before, '校验失败不应发起测试请求');
    } finally {
      h.cleanup();
    }
  }
  {
    // 无 Key 时提示先配置
    const h = makeHarness();
    try {
      const res = await h.service.testAiConnection({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' });
      assert.equal(res.ok, false);
      assert.equal(res.error.code, 'TEST_MISSING_KEY');
      assert.equal(res.error.message, '请先填写 API Key 或配置环境变量');
      assert.equal(h.calls.testAi.length, 0);
    } finally {
      h.cleanup();
    }
  }
  {
    // 已保存 Key 在未输入草稿时使用（主进程解密后仅内存传递）；传入草稿 Key 时不解密已保存密文
    const h = makeHarness();
    try {
      h.ai.saveKey('sk-saved-key-001');
      h.safeStorage.state.decryptCalls = 0;
      const draftRes = await h.service.testAiConnection({
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        apiKey: 'sk-draft-key-002',
      });
      assert.equal(draftRes.ok, true);
      assert.equal(h.calls.testAi[0].apiKey, 'sk-draft-key-002');
      assert.equal(h.safeStorage.state.decryptCalls, 0, '有草稿 Key 时不应解密已保存 Key');

      h.safeStorage.state.decryptCalls = 0;
      const res = await h.service.testAiConnection({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' });
      assert.equal(res.ok, true);
      assert.equal(h.calls.testAi[1].apiKey, 'sk-saved-key-001');
      assert.equal(JSON.stringify(res).includes('sk-saved-key-001'), false);
      assert.equal(h.safeStorage.state.decryptCalls, 1, '回退已保存 Key 只应解密一次');
    } finally {
      h.cleanup();
    }
  }
  {
    // 取消/单飞：关闭面板取消在途请求；新请求取消上一次；setPanelOpen 校验 boolean
    let captured = [];
    const h = makeHarness({
      testAiConnection: (opts) =>
        new Promise((resolve) => {
          const item = { opts, resolve };
          captured.push(item);
          opts.signal.addEventListener('abort', () =>
            resolve({ ok: false, error: { code: 'TEST_CANCELLED', message: '已取消测试连接' } }),
          );
        }),
      env: { BRIEFING_LLM_API_KEY: 'env-key' },
    });
    try {
      const first = h.service.testAiConnection({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' });
      await Promise.resolve();
      assert.equal(captured.length, 1);
      const second = h.service.testAiConnection({ baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' });
      await Promise.resolve();
      assert.equal(captured.length, 2);
      const firstRes = await first;
      assert.equal(firstRes.ok, false);
      assert.equal(firstRes.error.code, 'TEST_CANCELLED');
      assert.equal(captured[0].opts.signal.aborted, true);

      const panelClose = h.service.setPanelOpen(false);
      assert.equal(panelClose.ok, true);
      assert.deepEqual(panelClose.data, { open: false });
      const secondRes = await second;
      assert.equal(secondRes.error.code, 'TEST_CANCELLED');
      assert.equal(captured[1].opts.signal.aborted, true);
      assert.deepEqual(h.calls.panelOpen, [false]);
      assert.equal(h.service.setPanelOpen(true).ok, true);
      assert.deepEqual(h.calls.panelOpen, [false, true]);
      assert.equal(h.service.setPanelOpen('yes').error.code, 'INVALID_REQUEST');
      assert.equal(h.service.setPanelOpen(true).data.open, true);
    } finally {
      h.cleanup();
    }
  }
});

test('settings-service: 运行模式保存后按需强制重启本地服务，再次保存相同模式不重启', async () => {
  const h = makeHarness();
  try {
    assert.equal(h.service.isOfflineEffective(), true);
    assert.equal(h.service.getChildLlmEnv().BRIEFING_LLM_MODEL, DEFAULT_MODEL);

    const online = await h.service.save(validSaveInput({ mode: { offline: false } }));
    assert.equal(online.ok, true, JSON.stringify(online));
    assert.equal(online.data.modeChanged, true);
    assert.equal(online.data.aiChanged, false);
    assert.equal(online.data.apply.state, 'restarted');
    assert.equal(online.data.apply.message, '设置已保存并生效');
    assert.equal(h.calls.retry, 1, '切换在线应重启本地服务');
    assert.deepEqual(h.calls.retryArgs[0][0], { force: true });
    assert.equal(h.calls.offlineAtRetry, false, '重启时已按新设置注入在线模式');
    assert.equal(online.data.view.ai.offline, false);
    assert.deepEqual(online.data.view.ai.offlineSetting, {
      stored: false,
      effective: false,
      target: false,
      pendingRestart: false,
      source: 'settings',
      envOverride: false,
      backendStopped: false,
      effectiveKnown: true,
      externalBackend: false,
    });
    const onDisk = JSON.parse(fs.readFileSync(path.join(h.dir, 'settings.json'), 'utf8'));
    assert.equal(onDisk.offline, false);
    assert.equal(h.service.isOfflineEffective(), false);

    // 相同模式再次保存：不重启
    const same = await h.service.save(validSaveInput({ mode: { offline: false } }));
    assert.equal(same.ok, true, JSON.stringify(same));
    assert.equal(same.data.modeChanged, false);
    assert.equal(same.data.apply.state, 'unchanged');
    assert.equal(h.calls.retry, 1);

    // 切回离线：同样强制重启并注入 BRIEFING_OFFLINE=true
    const offline = await h.service.save(validSaveInput({ mode: { offline: true } }));
    assert.equal(offline.ok, true, JSON.stringify(offline));
    assert.equal(offline.data.modeChanged, true);
    assert.equal(offline.data.apply.state, 'restarted');
    assert.equal(h.calls.retry, 2);
    assert.deepEqual(h.calls.retryArgs[1][0], { force: true });
    assert.equal(h.calls.offlineAtRetry, true);
    assert.equal(offline.data.view.ai.offline, true);
    assert.deepEqual(offline.data.view.ai.offlineSetting, {
      stored: true,
      effective: true,
      target: true,
      pendingRestart: false,
      source: 'settings',
      envOverride: false,
      backendStopped: false,
      effectiveKnown: true,
      externalBackend: false,
    });
  } finally {
    h.cleanup();
  }
});

test('settings-service: 环境变量 BRIEFING_OFFLINE 优先于设置页运行模式且不触发重启', async () => {
  const h = makeHarness({ env: { BRIEFING_OFFLINE: 'false' } });
  try {
    assert.equal(h.service.isOfflineEffective(), false);
    const before = h.service.getView().data;
    assert.equal(before.ai.offline, false);
    assert.deepEqual(before.ai.offlineSetting, {
      stored: true,
      effective: false,
      target: false,
      pendingRestart: false,
      source: 'env',
      envOverride: true,
      backendStopped: false,
      effectiveKnown: true,
      externalBackend: false,
    });

    const res = await h.service.save(validSaveInput({ mode: { offline: true } }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.modeChanged, false, '环境变量覆盖下模式未变化，不应重启');
    assert.equal(res.data.apply.state, 'unchanged');
    assert.equal(h.calls.retry, 0);
    const onDisk = JSON.parse(fs.readFileSync(path.join(h.dir, 'settings.json'), 'utf8'));
    assert.equal(onDisk.offline, true, '设置页偏好仍可保存，但受环境变量覆盖不生效');
    assert.equal(res.data.view.ai.offline, false);
    assert.deepEqual(res.data.view.ai.offlineSetting, {
      stored: true,
      effective: false,
      target: false,
      pendingRestart: false,
      source: 'env',
      envOverride: true,
      backendStopped: false,
      effectiveKnown: true,
      externalBackend: false,
    });

    // 仅非 false 的非空值表示离线
    h.env.BRIEFING_OFFLINE = '0';
    assert.equal(h.service.isOfflineEffective(), true);
  } finally {
    h.cleanup();
  }
});

test('settings-service: 运行模式切换在生成中/竞态/外部后端与非法入参时的处理', async () => {
  // 生成中：阻止模式保存与重启，偏好仍保存
  {
    const h = makeHarness({ generating: true });
    try {
      const res = await h.service.save(
        validSaveInput({
          preferences: { topics: ['ai', 'finance'], clickPersonalization: false },
          mode: { offline: false },
        }),
      );
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.data.apply.state, 'blocked-generating');
      assert.equal(res.data.aiBlocked, true);
      assert.equal(res.data.savedParts.preferences, true);
      assert.equal(res.data.savedParts.settings, false);
      assert.equal(h.calls.retry, 0);
      assert.equal(fs.existsSync(path.join(h.dir, 'settings.json')), false);
      const prefs = JSON.parse(fs.readFileSync(path.join(h.dir, 'preferences.json'), 'utf8'));
      assert.deepEqual(prefs.topics, ['ai', 'finance']);
      assert.equal(res.data.view.ai.offline, true);
    } finally {
      h.cleanup();
    }
  }
  // 离线模式下生成中保存 AI 配置：不重启，无需阻止（仅保存并在切到在线后生效）
  {
    const h = makeHarness({ generating: true });
    try {
      const res = await h.service.save(
        validSaveInput({
          ai: {
            enabled: true,
            baseUrl: 'https://api.deepseek.com',
            model: 'deepseek-reasoner',
            timeoutMs: 20000,
            apiKeyAction: 'replace',
            apiKey: 'sk-offline-generating-001',
          },
        }),
      );
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.data.aiBlocked, false);
      assert.equal(res.data.aiChanged, true);
      assert.equal(res.data.apply.state, 'deferred-offline');
      assert.equal(h.calls.retry, 0);
      const onDisk = JSON.parse(fs.readFileSync(path.join(h.dir, 'settings.json'), 'utf8'));
      assert.equal(onDisk.llm.model, 'deepseek-reasoner');
    } finally {
      h.cleanup();
    }
  }
  // 写入后、重启前出现生成任务：不重启并明确提示；视图显示“已保存但尚未生效”，再次保存相同模式会重试重启
  {
    const h = makeHarness({ generatingSequence: ['succeeded', 'running'] });
    try {
      const res = await h.service.save(validSaveInput({ mode: { offline: false } }));
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.data.modeChanged, true);
      assert.equal(res.data.apply.state, 'failed');
      assert.match(res.data.apply.message, /正在生成简报，未重启本地服务/);
      assert.equal(h.calls.retry, 0);
      assert.equal(res.data.view.ai.offline, true, '未重启时实际生效仍是离线');
      assert.deepEqual(res.data.view.ai.offlineSetting, {
        stored: false,
        effective: true,
        target: false,
        pendingRestart: true,
        source: 'settings',
        envOverride: false,
        backendStopped: false,
        effectiveKnown: true,
        externalBackend: false,
      });
      const onDisk = JSON.parse(fs.readFileSync(path.join(h.dir, 'settings.json'), 'utf8'));
      assert.equal(onDisk.offline, false);

      // 生成结束后再次保存相同模式（设置页草稿仍是关闭离线=在线）：必须重试并真正重启
      h.setGenerating(false);
      const retryRes = await h.service.save(validSaveInput({ mode: { offline: false } }));
      assert.equal(retryRes.ok, true, JSON.stringify(retryRes));
      assert.equal(retryRes.data.modeChanged, true, '应与实际生效模式比较而不是与已保存文件比较');
      assert.equal(retryRes.data.apply.state, 'restarted');
      assert.equal(h.calls.retry, 1);
      assert.equal(h.calls.offlineAtRetry, false);
      assert.equal(retryRes.data.view.ai.offline, false);
      assert.deepEqual(retryRes.data.view.ai.offlineSetting, {
        stored: false,
        effective: false,
        target: false,
        pendingRestart: false,
        source: 'settings',
        envOverride: false,
        backendStopped: false,
        effectiveKnown: true,
        externalBackend: false,
      });
    } finally {
      h.cleanup();
    }
  }
  // 重启失败：同样保留实际生效模式并在再次保存时重试
  {
    const h = makeHarness({
      retryResult: { state: 'failed', message: '启动超时' },
    });
    try {
      const res = await h.service.save(validSaveInput({ mode: { offline: false } }));
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.data.apply.state, 'failed');
      assert.equal(res.data.view.ai.offline, true);
      assert.equal(res.data.view.ai.offlineSetting.pendingRestart, true);
      assert.equal(res.data.view.ai.offlineSetting.stored, false);
      assert.equal(res.data.view.ai.offlineSetting.target, false);
      const res2 = await h.service.save(validSaveInput({ mode: { offline: false } }));
      assert.equal(res2.ok, true, JSON.stringify(res2));
      assert.equal(res2.data.modeChanged, true);
      assert.equal(res2.data.apply.state, 'failed');
      assert.equal(h.calls.retry, 2, '失败后再次保存应重试重启');
    } finally {
      h.cleanup();
    }
  }
  // 离线优先：外部后端 + 离线时仅修改 AI 配置仍返回 deferred-offline；在线时外部后端返回 external-not-applied
  {
    const h = makeHarness({ external: true });
    try {
      const res = await h.service.save(validSaveInput({ ai: { enabled: true, baseUrl: 'https://api.deepseek.com', model: 'deepseek-reasoner', timeoutMs: 20000, apiKeyAction: 'keep' } }));
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.data.apply.state, 'deferred-offline');
      assert.match(res.data.apply.message, /当前离线模式/);
      assert.equal(h.calls.retry, 0);
    } finally {
      h.cleanup();
    }
  }
  // 环境变量 BRIEFING_OFFLINE=true 强制离线：保存 AI 配置的 deferred-offline 提示应指向环境变量而非设置页开关
  {
    const h = makeHarness({ env: { BRIEFING_OFFLINE: 'true' } });
    try {
      const prepared = h.ai.saveSettings(
        { enabled: true, baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', timeoutMs: 20000 },
        { offline: false },
      );
      assert.equal(prepared.ok, true);
      const res = await h.service.save(validSaveInput({ ai: { enabled: true, baseUrl: 'https://api.deepseek.com', model: 'deepseek-reasoner', timeoutMs: 20000, apiKeyAction: 'keep' }, mode: { offline: false } }));
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.data.apply.state, 'deferred-offline');
      assert.match(res.data.apply.message, /BRIEFING_OFFLINE/);
      assert.equal(res.data.apply.message.includes('在设置页开启在线模式'), false);
      assert.equal(h.calls.retry, 0);
    } finally {
      h.cleanup();
    }
  }
  // 外部后端：模式变化只保存并提示，不重启
  {
    const h = makeHarness({ external: true });
    try {
      const res = await h.service.save(validSaveInput({ mode: { offline: false } }));
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.data.modeChanged, true);
      assert.equal(res.data.apply.state, 'external-not-applied');
      assert.match(res.data.apply.message, /外部后端模式/);
      assert.equal(h.calls.retry, 0);
    } finally {
      h.cleanup();
    }
  }
  // 外部后端：切换模式只保存不跟踪 pending；重复保存/仅改偏好均不误报 external-not-applied
  {
    const h = makeHarness({ external: true });
    try {
      h.service.markBackendReady(true);
      const res = await h.service.save(validSaveInput({ mode: { offline: false } }));
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.data.apply.state, 'external-not-applied');
      assert.equal(res.data.modeChanged, true);
      assert.equal(res.data.view.ai.offlineSetting.stored, false);
      assert.equal(res.data.view.ai.offlineSetting.effective, false);
      assert.equal(res.data.view.ai.offlineSetting.pendingRestart, false);
      const res2 = await h.service.save(validSaveInput({ mode: { offline: false } }));
      assert.equal(res2.ok, true, JSON.stringify(res2));
      assert.equal(res2.data.modeChanged, false);
      assert.equal(res2.data.apply.state, 'unchanged');
      const res3 = await h.service.save(
        validSaveInput({
          preferences: { topics: ['ai', 'finance'], clickPersonalization: false },
          mode: { offline: false },
        }),
      );
      assert.equal(res3.ok, true, JSON.stringify(res3));
      assert.equal(res3.data.modeChanged, false);
      assert.equal(res3.data.apply.state, 'unchanged');
      assert.equal(res3.data.view.ai.offlineSetting.pendingRestart, false);
      assert.equal(h.calls.retry, 0);
    } finally {
      h.cleanup();
    }
  }
  // 初始启动竞态：实际启动的旧子进程就绪时按 markBackendReady(actual) 记录旧模式，而非读取已改为在线的设置目标
  {
    const h = makeHarness();
    try {
      const saved = h.ai.saveSettings(
        { enabled: true, baseUrl: DEFAULT_BASE_URL, model: DEFAULT_MODEL, timeoutMs: DEFAULT_TIMEOUT_MS },
        { offline: false },
      );
      assert.equal(saved.ok, true);
      h.service.markBackendReady(true);
      let view = h.service.getView().data;
      assert.equal(view.ai.offline, true, '实际运行的旧进程仍是离线');
      assert.deepEqual(view.ai.offlineSetting, {
        stored: false,
        effective: true,
        target: false,
        pendingRestart: true,
        source: 'settings',
        envOverride: false,
        backendStopped: false,
        effectiveKnown: true,
        externalBackend: false,
      });

      // 生成中再次保存在线模式：阻止重启，保留 pending
      h.setGenerating(true);
      const blocked = await h.service.save(validSaveInput({ mode: { offline: false } }));
      assert.equal(blocked.ok, true, JSON.stringify(blocked));
      assert.equal(blocked.data.apply.state, 'blocked-generating');
      assert.equal(blocked.data.view.ai.offline, true);
      assert.equal(blocked.data.view.ai.offlineSetting.pendingRestart, true);
      assert.equal(h.calls.retry, 0);

      // 生成完成后重试成功：记录实际生效在线
      h.setGenerating(false);
      const retried = await h.service.save(validSaveInput({ mode: { offline: false } }));
      assert.equal(retried.ok, true, JSON.stringify(retried));
      assert.equal(retried.data.apply.state, 'restarted');
      assert.equal(h.calls.retry, 1);
      view = retried.data.view;
      assert.equal(view.ai.offline, false);
      assert.equal(view.ai.offlineSetting.pendingRestart, false);
      assert.equal(view.ai.offlineSetting.effective, false);
      assert.equal(view.ai.offlineSetting.target, false);
    } finally {
      h.cleanup();
    }
  }
  // 严格入参校验
  {
    const h = makeHarness();
    try {
      for (const mode of [null, {}, { offline: 'false' }, { offline: false, extra: 1 }]) {
        const res = await h.service.save(validSaveInput({ mode }));
        assert.equal(res.ok, false, JSON.stringify(mode));
        assert.equal(res.error.code, 'INVALID_REQUEST', JSON.stringify(mode));
      }
      assert.equal(h.calls.retry, 0);
      assert.equal(fs.existsSync(path.join(h.dir, 'settings.json')), false);
    } finally {
      h.cleanup();
    }
  }
});

test('settings-service: 重启失败停掉旧后端后切回原模式仍强制重启并显示待重启', async () => {
  const h = makeHarness({
    retrySequence: [
      { state: 'failed', message: '启动超时' },
      { state: 'ready', message: '本地服务已就绪' },
    ],
  });
  try {
    const onlinePayload = validSaveInput({ mode: { offline: false } });
    const failed = await h.service.save(onlinePayload);
    assert.equal(failed.ok, true, JSON.stringify(failed));
    assert.equal(failed.data.modeChanged, true);
    assert.equal(failed.data.apply.state, 'failed');
    assert.equal(h.calls.retry, 1);
    assert.deepEqual(h.calls.retryArgs[0][0], { force: true });
    const failedView = failed.data.view.ai.offlineSetting;
    assert.equal(failedView.stored, false);
    assert.equal(failedView.target, false);
    assert.equal(failedView.backendStopped, true, '旧后端停掉/重启失败后应标记后端未运行');
    assert.equal(failedView.pendingRestart, true);
    assert.equal(failedView.effectiveKnown, false);
    assert.equal(failedView.effective, true, '兼容字段保留上次已知模式，但 effectiveKnown=false');
    assert.equal(failed.data.view.ai.offline, true);

    // 切回原模式离线：旧后端已停掉，必须再次强制重启而不能返回 unchanged
    const offline = await h.service.save(validSaveInput({ mode: { offline: true } }));
    assert.equal(offline.ok, true, JSON.stringify(offline));
    assert.notEqual(offline.data.apply.state, 'unchanged');
    assert.equal(offline.data.modeChanged, true);
    assert.equal(offline.data.apply.state, 'restarted');
    assert.equal(h.calls.retry, 2);
    assert.deepEqual(h.calls.retryArgs[1][0], { force: true });
    assert.equal(h.calls.offlineAtRetry, true, '切回离线重启时应注入离线模式');
    assert.deepEqual(offline.data.view.ai.offlineSetting, {
      stored: true,
      effective: true,
      target: true,
      pendingRestart: false,
      source: 'settings',
      envOverride: false,
      backendStopped: false,
      effectiveKnown: true,
      externalBackend: false,
    });

    // 成功后清除待重启，再次保存相同模式不再重启
    const same = await h.service.save(validSaveInput({ mode: { offline: true } }));
    assert.equal(same.ok, true, JSON.stringify(same));
    assert.equal(same.data.modeChanged, false);
    assert.equal(same.data.apply.state, 'unchanged');
    assert.equal(h.calls.retry, 2);
  } finally {
    h.cleanup();
  }
});

test('settings-service: 后端停止后仅改偏好或相同配置也重试重启，重试异常同样记录停止', async () => {
  {
    const h = makeHarness({
      retrySequence: [
        { state: 'failed', message: '启动超时' },
        { state: 'failed', message: '端口 18080 已被占用' },
        { state: 'ready', message: '本地服务已就绪' },
      ],
    });
    try {
      const onlinePayload = validSaveInput({ mode: { offline: false } });
      const failed = await h.service.save(onlinePayload);
      assert.equal(failed.ok, true, JSON.stringify(failed));
      assert.equal(failed.data.apply.state, 'failed');
      assert.equal(h.calls.retry, 1);
      assert.equal(failed.data.view.ai.offlineSetting.backendStopped, true);

      // 仅改偏好（模式/AI 配置相同）也必须重试重启，不能 unchanged
      const prefOnly = await h.service.save(
        validSaveInput({
          preferences: { topics: ['ai', 'finance'], clickPersonalization: false },
          mode: { offline: false },
        }),
      );
      assert.equal(prefOnly.ok, true, JSON.stringify(prefOnly));
      assert.equal(prefOnly.data.preferencesChanged, true);
      assert.notEqual(prefOnly.data.apply.state, 'unchanged');
      assert.equal(prefOnly.data.apply.state, 'failed');
      assert.equal(h.calls.retry, 2);
      assert.deepEqual(h.calls.retryArgs[1][0], { force: true });
      assert.equal(prefOnly.data.view.ai.offlineSetting.backendStopped, true);
      assert.equal(prefOnly.data.view.ai.offlineSetting.pendingRestart, true);

      // 相同配置再次保存也必须重试，成功后清除停止状态
      const same = await h.service.save(
        validSaveInput({
          preferences: { topics: ['ai', 'finance'], clickPersonalization: false },
          mode: { offline: false },
        }),
      );
      assert.equal(same.ok, true, JSON.stringify(same));
      assert.equal(same.data.preferencesChanged, false);
      assert.equal(same.data.apply.state, 'restarted');
      assert.equal(h.calls.retry, 3);
      assert.deepEqual(h.calls.retryArgs[2][0], { force: true });
      assert.equal(same.data.view.ai.offlineSetting.backendStopped, false);
      assert.equal(same.data.view.ai.offlineSetting.pendingRestart, false);
      assert.equal(same.data.view.ai.offlineSetting.effectiveKnown, true);
    } finally {
      h.cleanup();
    }
  }
  {
    // retry 抛异常：同样记录后端停止并失效指纹，之后相同配置重试成功
    const h = makeHarness({
      retrySequence: [new Error('spawn crashed'), { state: 'ready', message: '本地服务已就绪' }],
    });
    try {
      const onlinePayload = validSaveInput({ mode: { offline: false } });
      const failed = await h.service.save(onlinePayload);
      assert.equal(failed.ok, true, JSON.stringify(failed));
      assert.equal(failed.data.apply.state, 'failed');
      assert.match(failed.data.apply.message, /本地服务重启失败：未知原因/);
      assert.equal(failed.data.view.ai.offlineSetting.backendStopped, true);
      assert.equal(failed.data.view.ai.offlineSetting.pendingRestart, true);
      assert.equal(failed.data.view.ai.offlineSetting.effectiveKnown, false);

      const retry = await h.service.save(onlinePayload);
      assert.equal(retry.ok, true, JSON.stringify(retry));
      assert.notEqual(retry.data.apply.state, 'unchanged');
      assert.equal(retry.data.apply.state, 'restarted');
      assert.equal(h.calls.retry, 2);
      assert.equal(retry.data.view.ai.offlineSetting.backendStopped, false);
      assert.equal(retry.data.view.ai.offlineSetting.pendingRestart, false);
    } finally {
      h.cleanup();
    }
  }
});

test('settings-service: 初始未就绪与后端停止状态可区分，ready 清除；外部后端不纳入停止跟踪', async () => {
  {
    const h = makeHarness({ autoReady: false });
    try {
      const initial = h.service.getView().data;
      assert.equal(initial.ai.offlineSetting.backendStopped, false);
      assert.equal(initial.ai.offlineSetting.pendingRestart, false);
      assert.equal(initial.ai.offlineSetting.effectiveKnown, true);

      h.service.markBackendStopped();
      const stopped = h.service.getView().data;
      assert.equal(stopped.ai.offlineSetting.backendStopped, true);
      assert.equal(stopped.ai.offlineSetting.pendingRestart, true);
      assert.equal(stopped.ai.offlineSetting.effectiveKnown, false);

      h.service.markBackendReady(true);
      const ready = h.service.getView().data;
      assert.equal(ready.ai.offlineSetting.backendStopped, false);
      assert.equal(ready.ai.offlineSetting.pendingRestart, false);
      assert.equal(ready.ai.offlineSetting.effectiveKnown, true);
    } finally {
      h.cleanup();
    }
  }
  {
    const h = makeHarness({ external: true });
    try {
      h.service.markBackendStopped();
      const view = h.service.getView().data;
      assert.equal(view.ai.externalBackend, true);
      assert.deepEqual(view.ai.offlineSetting, {
        stored: true,
        effective: true,
        target: true,
        pendingRestart: false,
        source: 'default',
        envOverride: false,
        backendStopped: false,
        effectiveKnown: false,
        externalBackend: true,
      });
      const res = await h.service.save(validSaveInput());
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.data.apply.state, 'unchanged');
      assert.equal(h.calls.retry, 0);
    } finally {
      h.cleanup();
    }
  }
});
