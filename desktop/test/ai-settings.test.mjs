import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  AiSettingsStore,
  KEY_FILE_HEADER,
} = require('../lib/ai-settings.js');
const {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_MS,
} = require('../lib/llm-config.js');

const ENCRYPTION_UNAVAILABLE_MESSAGE =
  '当前系统无法安全加密保存 API Key，请配置环境变量或稍后重试';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'briefing-ai-settings-'));
}

function createFakeSafeStorage(config = {}) {
  const state = {
    available: config.available !== false,
    isAvailableThrows: config.isAvailableThrows === true,
    encryptThrows: false,
    decryptThrows: false,
    encryptReturnSet: false,
    encryptReturn: undefined,
    decryptReturn: undefined,
    encryptedCalls: [],
    decryptedCalls: [],
  };
  const adapter = {
    isEncryptionAvailable() {
      if (state.isAvailableThrows) throw new Error('availability boom');
      return state.available;
    },
    encryptString(plain) {
      state.encryptedCalls.push(plain);
      if (state.encryptThrows) throw new Error(`encrypt boom ${plain}`);
      if (state.encryptReturnSet) return state.encryptReturn;
      const bytes = Buffer.from(plain, 'utf8');
      const out = Buffer.alloc(bytes.length + 2);
      out[0] = 0xa5;
      out[1] = 0x5a;
      for (let i = 0; i < bytes.length; i += 1) out[i + 2] = bytes[i] ^ 0x5a;
      return out;
    },
    decryptString(buffer) {
      state.decryptedCalls.push(Buffer.isBuffer(buffer) ? Buffer.from(buffer) : buffer);
      if (state.decryptThrows) throw new Error('decrypt boom');
      if (state.decryptReturn !== undefined) return state.decryptReturn;
      const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
      if (buf.length < 2 || buf[0] !== 0xa5 || buf[1] !== 0x5a) {
        throw new Error('bad cipher');
      }
      const out = Buffer.alloc(buf.length - 2);
      for (let i = 2; i < buf.length; i += 1) out[i - 2] = buf[i] ^ 0x5a;
      return out.toString('utf8');
    },
  };
  return { adapter, state };
}

function collectFiles(dir) {
  const result = [];
  if (!fs.existsSync(dir)) return result;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...collectFiles(full));
    else result.push(full);
  }
  return result;
}

function assertNoPlaintextInDir(dir, plaintext) {
  const needle = Buffer.from(plaintext, 'utf8');
  for (const file of collectFiles(dir)) {
    const content = fs.readFileSync(file);
    assert.equal(
      content.includes(needle),
      false,
      `${path.relative(dir, file)} 不应包含明文 Key`,
    );
  }
}

const FIXED_NOW = new Date('2026-12-31T02:03:04.000Z');
const SECRET_KEY = 'sk-test-secret-key-1234567890abcdef';

test('ai-settings: 无设置文件时 readSettings 返回默认值且不抛错', () => {
  const dir = tempDir();
  try {
    const store = new AiSettingsStore(dir, { now: () => FIXED_NOW });
    const settings = store.readSettings();
    assert.deepEqual(settings, {
      version: 1,
      llm: {
        enabled: true,
        baseUrl: DEFAULT_BASE_URL,
        model: DEFAULT_MODEL,
        timeoutMs: DEFAULT_TIMEOUT_MS,
      },
      offline: true,
      updated_at: null,
      exists: false,
      warning: null,
    });
    // 返回的是副本，修改不影响后续读取
    settings.llm.baseUrl = 'https://mutated.example.com';
    assert.equal(store.readSettings().llm.baseUrl, DEFAULT_BASE_URL);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ai-settings: saveSettings 校验、规范化并原子写入 settings.json', () => {
  const dir = tempDir();
  try {
    const store = new AiSettingsStore(dir, { now: () => FIXED_NOW });
    const result = store.saveSettings({
      enabled: false,
      baseUrl: '  https://api.openai.com/v1/  ',
      model: '  openai/gpt-4o-mini  ',
      timeoutMs: null,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.data, {
      version: 1,
      llm: {
        enabled: false,
        baseUrl: 'https://api.openai.com/v1',
        model: 'openai/gpt-4o-mini',
        timeoutMs: DEFAULT_TIMEOUT_MS,
      },
      offline: true,
      updated_at: FIXED_NOW.toISOString(),
      exists: true,
      warning: null,
    });

    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'));
    assert.deepEqual(onDisk, {
      version: 1,
      llm: {
        enabled: false,
        baseUrl: 'https://api.openai.com/v1',
        model: 'openai/gpt-4o-mini',
        timeoutMs: DEFAULT_TIMEOUT_MS,
      },
      offline: true,
      updated_at: FIXED_NOW.toISOString(),
    });
    assert.equal(JSON.stringify(onDisk).toLowerCase().includes('apikey'), false);
    assert.equal(JSON.stringify(onDisk).includes('apiKey'), false);
    // 不留下临时文件
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.includes('.tmp')),
      [],
    );

    const savedWithNumber = store.saveSettings({
      enabled: true,
      baseUrl: 'http://127.0.0.1:8000/v1/',
      model: 'deepseek-chat',
      timeoutMs: '45000',
    });
    assert.equal(savedWithNumber.ok, true);
    assert.equal(savedWithNumber.data.llm.baseUrl, 'http://127.0.0.1:8000/v1');
    assert.equal(savedWithNumber.data.llm.timeoutMs, 45000);
    assert.equal(savedWithNumber.data.offline, true, '省略 offline 时保留当前已保存模式');

    // 运行模式持久化：显式 offline=false；后续省略 offline 时保留 false
    const online = store.saveSettings(
      {
        enabled: true,
        baseUrl: 'http://127.0.0.1:8000/v1',
        model: 'deepseek-chat',
        timeoutMs: 45000,
      },
      { offline: false },
    );
    assert.equal(online.ok, true);
    assert.equal(online.data.offline, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).offline, false);
    const stillOnline = store.saveSettings({
      enabled: true,
      baseUrl: 'http://127.0.0.1:8000/v1',
      model: 'deepseek-chat',
      timeoutMs: 20000,
    });
    assert.equal(stillOnline.ok, true);
    assert.equal(stillOnline.data.offline, false);
    assert.equal(store.readSettings().offline, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ai-settings: saveSettings 拒绝非纯对象/未知字段/非法字段且不改文件', () => {
  const dir = tempDir();
  try {
    const store = new AiSettingsStore(dir, { now: () => FIXED_NOW });
    const initial = store.saveSettings({
      enabled: true,
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      timeoutMs: 20000,
    });
    assert.equal(initial.ok, true);
    const before = fs.readFileSync(path.join(dir, 'settings.json'), 'utf8');

    const valid = {
      enabled: true,
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      timeoutMs: 20000,
    };
    const invalidRequestInputs = [
      null,
      undefined,
      'x',
      [],
      new Date(),
      { ...valid, unknown: 1 },
      { ...valid, apiKey: 'sk-should-not-be-accepted' },
      { ...valid, enabled: 'true' },
      { ...valid, enabled: undefined },
      { baseUrl: valid.baseUrl, model: valid.model, timeoutMs: valid.timeoutMs },
      Object.assign(Object.create({ inherited: 1 }), valid),
    ];
    for (const input of invalidRequestInputs) {
      const result = store.saveSettings(input);
      assert.equal(result.ok, false, `应拒绝 ${String(input)}`);
      assert.deepEqual(result.error, { code: 'INVALID_REQUEST', message: 'AI 设置请求格式无效' });
    }

    for (const options of [null, 'x', [], { offline: 'false' }, { offline: false, extra: 1 }]) {
      if (options === null || typeof options !== 'object' || Array.isArray(options)) {
        // 非对象 options 由 saveSettings 归一化为空对象（保留现有模式），不是非法请求
        continue;
      }
      const result = store.saveSettings(valid, options);
      assert.equal(result.ok, false, `应拒绝 options=${JSON.stringify(options)}`);
      assert.deepEqual(result.error, { code: 'INVALID_REQUEST', message: 'AI 设置请求格式无效' });
    }

    const badBase = store.saveSettings({ ...valid, baseUrl: 'http://api.deepseek.com' });
    assert.equal(badBase.ok, false);
    assert.equal(badBase.error.code, 'INSECURE_BASE_URL');
    assert.equal(badBase.error.message, 'Base URL 必须使用 HTTPS（仅本机回环地址允许 HTTP）');

    const badUrl = store.saveSettings({ ...valid, baseUrl: 'ftp://example.com' });
    assert.equal(badUrl.ok, false);
    assert.equal(badUrl.error.code, 'INVALID_BASE_URL');
    assert.equal(badUrl.error.message, '请输入合法的 Base URL');

    const badModel = store.saveSettings({ ...valid, model: 'bad model' });
    assert.equal(badModel.ok, false);
    assert.deepEqual(badModel.error, { code: 'INVALID_MODEL', message: '模型名包含不支持的字符' });

    const emptyModel = store.saveSettings({ ...valid, model: '   ' });
    assert.equal(emptyModel.ok, false);
    assert.deepEqual(emptyModel.error, { code: 'INVALID_MODEL', message: '请输入模型名' });

    for (const timeoutMs of [0, 999, 120001, 1000.5, 'abc', -1]) {
      const badTimeout = store.saveSettings({ ...valid, timeoutMs });
      assert.equal(badTimeout.ok, false, `timeoutMs=${timeoutMs}`);
      assert.deepEqual(badTimeout.error, {
        code: 'INVALID_TIMEOUT',
        message: '请求超时需为 1000–120000 之间的整数（毫秒）',
      });
    }

    assert.equal(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ai-settings: readSettings 对损坏/未知版本/单字段非法回退并设 warning', () => {
  const dir = tempDir();
  try {
    const store = new AiSettingsStore(dir);
    const settingsPath = path.join(dir, 'settings.json');

    fs.writeFileSync(settingsPath, '{broken', 'utf8');
    let data = store.readSettings();
    assert.equal(data.warning, 'corrupt');
    assert.equal(data.exists, true);
    assert.equal(data.updated_at, null);
    assert.deepEqual(data.llm, {
      enabled: true,
      baseUrl: DEFAULT_BASE_URL,
      model: DEFAULT_MODEL,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });

    for (const raw of ['null', '[]', '"text"', '123', '{}']) {
      fs.writeFileSync(settingsPath, raw, 'utf8');
      data = store.readSettings();
      assert.equal(data.warning, 'corrupt', `raw=${raw}`);
      assert.equal(data.exists, true);
      assert.deepEqual(data.llm, {
        enabled: true,
        baseUrl: DEFAULT_BASE_URL,
        model: DEFAULT_MODEL,
        timeoutMs: DEFAULT_TIMEOUT_MS,
      });
    }

    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        version: 2,
        llm: { enabled: false, baseUrl: 'https://x.example.com', model: 'x', timeoutMs: 5000 },
        updated_at: '2026-01-01T00:00:00.000Z',
      }),
      'utf8',
    );
    data = store.readSettings();
    assert.equal(data.warning, 'unsupported-version');
    assert.equal(data.exists, true);
    assert.deepEqual(data.llm, {
      enabled: true,
      baseUrl: DEFAULT_BASE_URL,
      model: DEFAULT_MODEL,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });

    // 单字段非法：仅非法字段回退默认，warning 保持 null
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        version: 1,
        llm: {
          enabled: 'yes',
          baseUrl: 'http://api.deepseek.com',
          model: 'good-model',
          timeoutMs: 5,
        },
        updated_at: '2026-01-02T00:00:00.000Z',
      }),
      'utf8',
    );
    data = store.readSettings();
    assert.equal(data.warning, null);
    assert.equal(data.exists, true);
    assert.equal(data.updated_at, '2026-01-02T00:00:00.000Z');
    assert.equal(data.offline, true, '旧版 setting 无 offline 字段时回退默认离线');
    assert.deepEqual(data.llm, {
      enabled: true,
      baseUrl: DEFAULT_BASE_URL,
      model: 'good-model',
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });

    // 非法 offline 字段回退默认离线；显式 false 保留
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        version: 1,
        llm: { enabled: true, baseUrl: DEFAULT_BASE_URL, model: DEFAULT_MODEL, timeoutMs: 20000 },
        offline: 'false',
        updated_at: '2026-01-03T00:00:00.000Z',
      }),
      'utf8',
    );
    assert.equal(store.readSettings().offline, true);
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        version: 1,
        llm: { enabled: true, baseUrl: DEFAULT_BASE_URL, model: DEFAULT_MODEL, timeoutMs: 20000 },
        offline: false,
        updated_at: '2026-01-03T00:00:00.000Z',
      }),
      'utf8',
    );
    assert.equal(store.readSettings().offline, false);

    // llm 缺失/非对象视为整体损坏
    for (const raw of [
      JSON.stringify({ version: 1, llm: 'oops' }),
      JSON.stringify({ version: 1, llm: [] }),
      JSON.stringify({ version: 1 }),
    ]) {
      fs.writeFileSync(settingsPath, raw, 'utf8');
      data = store.readSettings();
      assert.equal(data.warning, 'corrupt', `raw=${raw}`);
      assert.equal(data.exists, true);
      assert.equal(data.updated_at, null);
      assert.deepEqual(data.llm, {
        enabled: true,
        baseUrl: DEFAULT_BASE_URL,
        model: DEFAULT_MODEL,
        timeoutMs: DEFAULT_TIMEOUT_MS,
      });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ai-settings: saveSettings 写失败返回 SETTINGS_SAVE_FAILED 并清理临时文件', () => {
  const dir = tempDir();
  try {
    const store = new AiSettingsStore(dir, { now: () => FIXED_NOW });
    // 用同名目录让原子 rename 必然失败（跨平台）
    const settingsDir = path.join(dir, 'settings.json');
    fs.mkdirSync(settingsDir);
    const result = store.saveSettings({
      enabled: true,
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      timeoutMs: 20000,
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.error, { code: 'SETTINGS_SAVE_FAILED', message: '保存 AI 设置失败' });
    assert.equal(fs.statSync(settingsDir).isDirectory(), true);
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name !== 'settings.json'),
      [],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ai-settings: 无 safeStorage 或加密不可用时拒绝保存 Key、不落明文', () => {
  const dir = tempDir();
  try {
    const state = createFakeSafeStorage({ available: false });

    // 1) 无 adapter
    const noAdapter = new AiSettingsStore(dir, { safeStorage: null });
    assert.deepEqual(noAdapter.getKeyInfo(), {
      encryptionAvailable: false,
      hasSavedKey: false,
      keyState: 'unavailable',
    });
    assert.deepEqual(noAdapter.getSavedKey(), {
      key: null,
      keyState: 'unavailable',
      hasSavedKey: false,
      encryptionAvailable: false,
    });
    let save = noAdapter.saveKey(SECRET_KEY);
    assert.equal(save.ok, false);
    assert.deepEqual(save.error, {
      code: 'ENCRYPTION_UNAVAILABLE',
      message: ENCRYPTION_UNAVAILABLE_MESSAGE,
    });
    assert.equal(fs.existsSync(path.join(dir, 'secrets')), false);
    assertNoPlaintextInDir(dir, SECRET_KEY);

    // 2) isEncryptionAvailable() === false
    const unavailable = new AiSettingsStore(dir, { safeStorage: state.adapter });
    assert.deepEqual(unavailable.getKeyInfo(), {
      encryptionAvailable: false,
      hasSavedKey: false,
      keyState: 'unavailable',
    });
    save = unavailable.saveKey(SECRET_KEY);
    assert.equal(save.ok, false);
    assert.equal(save.error.code, 'ENCRYPTION_UNAVAILABLE');
    assert.equal(save.error.message, ENCRYPTION_UNAVAILABLE_MESSAGE);
    assert.equal(JSON.stringify(save).includes(SECRET_KEY), false);
    assert.equal(fs.existsSync(path.join(dir, 'secrets')), false);
    assertNoPlaintextInDir(dir, SECRET_KEY);

    // 3) isEncryptionAvailable() 抛错
    const throwing = createFakeSafeStorage({ isAvailableThrows: true });
    const throwingStore = new AiSettingsStore(dir, { safeStorage: throwing.adapter });
    assert.deepEqual(throwingStore.getKeyInfo(), {
      encryptionAvailable: false,
      hasSavedKey: false,
      keyState: 'unavailable',
    });
    save = throwingStore.saveKey(SECRET_KEY);
    assert.equal(save.ok, false);
    assert.equal(save.error.code, 'ENCRYPTION_UNAVAILABLE');
    assert.equal(fs.existsSync(path.join(dir, 'secrets')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ai-settings: saveKey 校验输入且错误不包含 Key', () => {
  const dir = tempDir();
  try {
    const fake = createFakeSafeStorage();
    const store = new AiSettingsStore(dir, { safeStorage: fake.adapter });

    for (const [input, expected] of [
      [undefined, { code: 'INVALID_API_KEY', message: '请输入 API Key' }],
      [null, { code: 'INVALID_API_KEY', message: '请输入 API Key' }],
      ['', { code: 'INVALID_API_KEY', message: '请输入 API Key' }],
      ['   ', { code: 'INVALID_API_KEY', message: '请输入 API Key' }],
      [123, { code: 'INVALID_API_KEY', message: '请输入 API Key' }],
      [`${SECRET_KEY} extra`, { code: 'INVALID_API_KEY', message: 'API Key 格式无效' }],
      [`${SECRET_KEY}\n`, null],
      [`${SECRET_KEY}\u0000`, { code: 'INVALID_API_KEY', message: 'API Key 格式无效' }],
      ['k'.repeat(513), { code: 'INVALID_API_KEY', message: 'API Key 格式无效' }],
    ]) {
      const result = store.saveKey(input);
      if (input === `${SECRET_KEY}\n`) {
        // 首尾空白被 trim，等价于合法 Key
        assert.equal(result.ok, true);
        assert.equal(store.getSavedKey().key, SECRET_KEY);
        continue;
      }
      assert.equal(result.ok, false, `应拒绝 ${JSON.stringify(input)}`);
      assert.deepEqual(result.error, expected);
      assert.equal(JSON.stringify(result).includes(SECRET_KEY), false);
    }
    assert.equal(fake.state.encryptedCalls.includes(`${SECRET_KEY} extra`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ai-settings: saveKey 加密落盘（带版本头）、可解密、可替换且不留明文/临时文件', () => {
  const dir = tempDir();
  try {
    const fake = createFakeSafeStorage();
    const store = new AiSettingsStore(dir, { safeStorage: fake.adapter, now: () => FIXED_NOW });
    assert.deepEqual(store.getKeyInfo(), {
      encryptionAvailable: true,
      hasSavedKey: false,
      keyState: 'none',
    });
    assert.deepEqual(store.getSavedKey(), {
      key: null,
      keyState: 'none',
      hasSavedKey: false,
      encryptionAvailable: true,
    });

    const save = store.saveKey(`  ${SECRET_KEY}  `);
    assert.deepEqual(save, {
      ok: true,
      data: { hasSavedKey: true, keyState: 'saved', encryptionAvailable: true },
    });
    assert.deepEqual(fake.state.encryptedCalls, [SECRET_KEY]);

    const keyPath = path.join(dir, 'secrets', 'llm-key.dat');
    const fileBuffer = fs.readFileSync(keyPath);
    const headerBuf = Buffer.from(KEY_FILE_HEADER, 'utf8');
    assert.equal(KEY_FILE_HEADER, 'BRIEFING-LLM-KEY-V1\n');
    assert.equal(fileBuffer.subarray(0, headerBuf.length).equals(headerBuf), true);
    const cipherPayload = fileBuffer.subarray(headerBuf.length);
    assert.ok(cipherPayload.length > 0);
    assert.equal(fileBuffer.includes(Buffer.from(SECRET_KEY, 'utf8')), false);
    assert.equal(
      fileBuffer.includes(Buffer.from(Buffer.from(SECRET_KEY, 'utf8').toString('base64'), 'utf8')),
      false,
    );
    // decryptString 收到的是去掉版本头后的密文 Buffer
    assert.deepEqual(store.getKeyInfo(), {
      encryptionAvailable: true,
      hasSavedKey: true,
      keyState: 'saved',
    });
    assert.equal(fake.state.decryptedCalls.length, 1);
    assert.equal(fake.state.decryptedCalls[0].equals(cipherPayload), true);
    assert.deepEqual(store.getSavedKey(), {
      key: SECRET_KEY,
      keyState: 'saved',
      hasSavedKey: true,
      encryptionAvailable: true,
    });

    // 替换 Key
    const secondKey = 'sk-second-replacement-key-0000';
    const replaced = store.saveKey(secondKey);
    assert.equal(replaced.ok, true);
    assert.equal(store.getSavedKey().key, secondKey);
    assert.equal(fs.readFileSync(keyPath).includes(Buffer.from(secondKey, 'utf8')), false);

    // 保存非敏感设置后，整个数据目录无明文 Key 与临时文件
    const savedSettings = store.saveSettings({
      enabled: true,
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      timeoutMs: 20000,
    });
    assert.equal(savedSettings.ok, true);
    assertNoPlaintextInDir(dir, SECRET_KEY);
    assertNoPlaintextInDir(dir, secondKey);
    const files = collectFiles(dir).map((file) => path.relative(dir, file));
    assert.equal(files.some((file) => file.endsWith('.tmp')), false);
    assert.deepEqual(files.sort(), [path.join('secrets', 'llm-key.dat'), 'settings.json'].sort());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ai-settings: saveKey 接受 Uint8Array 密文并安全转换', () => {
  const dir = tempDir();
  try {
    const fake = createFakeSafeStorage();
    const original = fake.adapter.encryptString;
    fake.adapter.encryptString = (plain) => new Uint8Array(original(plain));
    const store = new AiSettingsStore(dir, { safeStorage: fake.adapter });
    const result = store.saveKey(SECRET_KEY);
    assert.equal(result.ok, true);
    assert.equal(store.getSavedKey().key, SECRET_KEY);
    assertNoPlaintextInDir(dir, SECRET_KEY);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ai-settings: 加密抛错/返回非二进制时拒绝保存且不覆盖旧密文、不落明文', () => {
  const dir = tempDir();
  try {
    const fake = createFakeSafeStorage();
    const store = new AiSettingsStore(dir, { safeStorage: fake.adapter });
    const keyPath = path.join(dir, 'secrets', 'llm-key.dat');
    assert.equal(store.saveKey(SECRET_KEY).ok, true);
    const before = fs.readFileSync(keyPath);

    // 加密抛错
    fake.state.encryptThrows = true;
    const nextKey = 'sk-new-key-encrypt-throw';
    const thrown = store.saveKey(nextKey);
    assert.equal(thrown.ok, false);
    assert.deepEqual(thrown.error, {
      code: 'ENCRYPTION_UNAVAILABLE',
      message: ENCRYPTION_UNAVAILABLE_MESSAGE,
    });
    assert.equal(JSON.stringify(thrown).includes(nextKey), false);
    assert.equal(JSON.stringify(thrown).includes(SECRET_KEY), false);
    assert.equal(fs.readFileSync(keyPath).equals(before), true);
    assert.equal(store.getSavedKey().key, SECRET_KEY);
    assertNoPlaintextInDir(dir, nextKey);
    fake.state.encryptThrows = false;

    // 返回非二进制（字符串 / null / undefined / 对象 / 空 Buffer）
    for (const badReturn of ['plain-text-output', null, undefined, {}, Buffer.alloc(0)]) {
      fake.state.encryptReturnSet = true;
      fake.state.encryptReturn = badReturn;
      const result = store.saveKey(nextKey);
      assert.equal(result.ok, false, `badReturn=${String(badReturn)}`);
      assert.equal(result.error.code, 'ENCRYPTION_UNAVAILABLE');
      assert.equal(JSON.stringify(result).includes(nextKey), false);
      assert.equal(fs.readFileSync(keyPath).equals(before), true);
      assertNoPlaintextInDir(dir, nextKey);
    }
    fake.state.encryptReturnSet = false;
    fake.state.encryptReturn = undefined;

    // 写文件失败（secrets/llm-key.dat 是目录）→ KEY_SAVE_FAILED 并清理临时文件
    fs.rmSync(keyPath);
    fs.mkdirSync(keyPath);
    const writeFailKey = 'sk-write-fail-key-999';
    const failed = store.saveKey(writeFailKey);
    assert.deepEqual(failed, {
      ok: false,
      error: { code: 'KEY_SAVE_FAILED', message: '保存 API Key 失败' },
    });
    assert.equal(JSON.stringify(failed).includes(writeFailKey), false);
    assert.equal(fs.statSync(keyPath).isDirectory(), true);
    assert.deepEqual(fs.readdirSync(path.dirname(keyPath)), ['llm-key.dat']);
    assertNoPlaintextInDir(dir, writeFailKey);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ai-settings: 密文损坏/版本头错误/解密失败标记 undecryptable 且不删除文件', () => {
  const dir = tempDir();
  try {
    const fake = createFakeSafeStorage();
    const store = new AiSettingsStore(dir, { safeStorage: fake.adapter });
    const keyPath = path.join(dir, 'secrets', 'llm-key.dat');
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    const headerBuf = Buffer.from(KEY_FILE_HEADER, 'utf8');

    const corruptFiles = [
      Buffer.from('garbage', 'utf8'),
      Buffer.from('WRONG-HEADER\nabcdef', 'utf8'),
      headerBuf,
      Buffer.concat([headerBuf, Buffer.from('not-decryptable-bytes', 'utf8')]),
    ];
    for (const content of corruptFiles) {
      fs.writeFileSync(keyPath, content);
      assert.deepEqual(store.getKeyInfo(), {
        encryptionAvailable: true,
        hasSavedKey: true,
        keyState: 'undecryptable',
      });
      const saved = store.getSavedKey();
      assert.equal(saved.key, null);
      assert.equal(saved.keyState, 'undecryptable');
      assert.equal(saved.hasSavedKey, true);
      assert.equal(saved.encryptionAvailable, true);
      assert.equal(fs.existsSync(keyPath), true);
    }

    // 解密返回空字符串或非字符串也视为不可解密
    const goodFile = Buffer.concat([headerBuf, Buffer.from([0xa5, 0x5a, 0x00])]);
    fs.writeFileSync(keyPath, goodFile);
    for (const badDecrypt of ['', '   ', null, 123, {}]) {
      fake.state.decryptReturn = badDecrypt;
      assert.equal(store.getKeyInfo().keyState, 'undecryptable');
      assert.equal(store.getSavedKey().key, null);
      assert.equal(fs.existsSync(keyPath), true);
    }
    fake.state.decryptReturn = undefined;

    // 解密抛错
    fake.state.decryptThrows = true;
    assert.equal(store.getKeyInfo().keyState, 'undecryptable');
    assert.equal(store.getSavedKey().key, null);
    assert.equal(fs.existsSync(keyPath), true);
    fake.state.decryptThrows = false;

    // 加密不可用但密文文件存在：hasSavedKey=true, keyState=undecryptable
    fake.state.available = false;
    assert.deepEqual(store.getKeyInfo(), {
      encryptionAvailable: false,
      hasSavedKey: true,
      keyState: 'undecryptable',
    });
    assert.deepEqual(store.getSavedKey(), {
      key: null,
      keyState: 'undecryptable',
      hasSavedKey: true,
      encryptionAvailable: false,
    });
    assert.equal(fs.existsSync(keyPath), true);

    // 重新输入保存可覆盖修复
    fake.state.available = true;
    assert.equal(store.saveKey(SECRET_KEY).ok, true);
    assert.equal(store.getKeyInfo().keyState, 'saved');
    assert.equal(store.getSavedKey().key, SECRET_KEY);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ai-settings: clearKey 幂等成功、失败返回 KEY_CLEAR_FAILED 且不改文件', () => {
  const dir = tempDir();
  try {
    const fake = createFakeSafeStorage();
    const store = new AiSettingsStore(dir, { safeStorage: fake.adapter });
    const keyPath = path.join(dir, 'secrets', 'llm-key.dat');

    // 不存在也成功
    const first = store.clearKey();
    assert.deepEqual(first, {
      ok: true,
      data: {
        cleared: false,
        encryptionAvailable: true,
        hasSavedKey: false,
        keyState: 'none',
      },
    });

    assert.equal(store.saveKey(SECRET_KEY).ok, true);
    const cleared = store.clearKey();
    assert.deepEqual(cleared, {
      ok: true,
      data: {
        cleared: true,
        encryptionAvailable: true,
        hasSavedKey: false,
        keyState: 'none',
      },
    });
    assert.equal(fs.existsSync(keyPath), false);

    const again = store.clearKey();
    assert.equal(again.ok, true);
    assert.equal(again.data.cleared, false);
    assert.equal(again.data.hasSavedKey, false);
    assert.equal(again.data.keyState, 'none');

    // 失败：目标路径是目录，unlink 失败
    fs.mkdirSync(keyPath, { recursive: true });
    const failed = store.clearKey();
    assert.deepEqual(failed, {
      ok: false,
      error: { code: 'KEY_CLEAR_FAILED', message: '清除 API Key 失败' },
    });
    assert.equal(fs.statSync(keyPath).isDirectory(), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ai-settings: 构造函数要求有效数据目录', () => {
  for (const bad of ['', '   ', null, undefined, 123]) {
    assert.throws(() => new AiSettingsStore(bad));
  }
});
