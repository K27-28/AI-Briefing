import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  VoiceInputManager,
  DEFAULT_TIMEOUT_MS,
  MAX_TRANSCRIPT_LENGTH,
  ERROR_MESSAGES,
  sanitizeTranscript,
  parseEngineOutput,
  buildChildEnv,
} = require('../lib/voice-input.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, '..', 'lib', 'voice', 'sapi-recognize.ps1');
const FIXTURE_SCRIPT = path.resolve(__dirname, 'fixtures', 'voice-ok.ps1');

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killed = false;
  }
  kill() {
    this.killed = true;
    this.emit('close', null, 'SIGTERM');
    return true;
  }
}

function makeManager(overrides = {}) {
  const spawned = [];
  const logs = [];
  const spawnFn =
    overrides.spawn ||
    ((command, args, options) => {
      const child = new FakeChild();
      spawned.push({ command, args, options, child });
      return child;
    });
  // 显式注入的 PowerShell 路径（单测/调用方负责）；空值走失败关闭逻辑
  const manager = new VoiceInputManager({
    scriptPath: SCRIPT_PATH,
    powershellPath: 'powershell.exe',
    platform: 'win32',
    spawn: spawnFn,
    fs: { existsSync: () => true },
    logger: { warn: (msg) => logs.push(String(msg)) },
    ...overrides,
  });
  return { manager, spawned, logs };
}

test('voice-input: sanitizeTranscript 清洗空白/控制字符并按码点截断', () => {
  assert.equal(sanitizeTranscript('  写周报\n明天交\t'), '写周报 明天交');
  assert.equal(sanitizeTranscript('a\u0000b\u007fc'), 'a b c');
  assert.equal(sanitizeTranscript(''), '');
  assert.equal(sanitizeTranscript('   '), '');
  assert.equal(sanitizeTranscript(123), '');
  assert.equal(sanitizeTranscript(null), '');
  assert.equal(sanitizeTranscript('一二三四五六', 4), '一二三四');
  // emoji 不被代理对截断
  const withEmoji = 'a'.repeat(3) + '😀' + 'b'.repeat(5);
  const cut = sanitizeTranscript(withEmoji, 4);
  assert.equal(cut, 'aaa😀');
  assert.equal(Array.from(cut).length, 4);
  assert.equal(sanitizeTranscript('x'.repeat(600)).length, MAX_TRANSCRIPT_LENGTH);
});

test('voice-input: parseEngineOutput 解析成功/失败/警告前缀输出', () => {
  const ok = parseEngineOutput('{"ok":true,"text":"  写周报  ","confidence":0.8}');
  assert.deepEqual(ok, { ok: true, text: '写周报', confidence: 0.8 });

  // 前置 PowerShell 警告时取最后一个可解析 JSON 行
  const noisy = parseEngineOutput('\uFEFFwarning: something\r\n{"ok":true,"text":"整理会议纪要"}\r\n');
  assert.equal(noisy.ok, true);
  assert.equal(noisy.text, '整理会议纪要');
  assert.equal('confidence' in noisy, false);

  assert.deepEqual(parseEngineOutput('{"ok":true,"text":"   "}'), { ok: false, code: 'NO_SPEECH' });
  assert.deepEqual(parseEngineOutput('{"ok":false,"code":"NO_AUDIO_DEVICE"}'), {
    ok: false,
    code: 'NO_AUDIO_DEVICE',
  });
  assert.deepEqual(parseEngineOutput('not json'), { ok: false, code: 'ENGINE_ERROR' });
  assert.deepEqual(parseEngineOutput(''), { ok: false, code: 'ENGINE_ERROR' });
  assert.deepEqual(parseEngineOutput(null), { ok: false, code: 'ENGINE_ERROR' });
  assert.deepEqual(parseEngineOutput('[]'), { ok: false, code: 'ENGINE_ERROR' });
  assert.deepEqual(parseEngineOutput('{"ok":true,"text":123}'), { ok: false, code: 'NO_SPEECH' });
});

test('voice-input: 禁用/非 Windows/脚本缺失时直接返回错误且不 spawn', async () => {
  const disabled = makeManager({ disabled: true });
  assert.deepEqual(await disabled.manager.listen(), {
    ok: false,
    error: { code: 'VOICE_DISABLED', message: ERROR_MESSAGES.VOICE_DISABLED },
  });
  assert.equal(disabled.spawned.length, 0);

  const mac = makeManager({ platform: 'darwin' });
  assert.equal((await mac.manager.listen()).error.code, 'VOICE_UNSUPPORTED');
  assert.equal(mac.spawned.length, 0);

  const missing = makeManager({ fs: { existsSync: () => false } });
  assert.equal((await missing.manager.listen()).error.code, 'VOICE_UNAVAILABLE');
  assert.equal(missing.spawned.length, 0);

  const emptyPath = makeManager({ scriptPath: '' });
  assert.equal((await emptyPath.manager.listen()).error.code, 'VOICE_UNAVAILABLE');

  // 找不到可信 System32 PowerShell 时失败关闭，不回退 PATH 查找
  const noPowerShell = makeManager({ powershellPath: null });
  assert.equal((await noPowerShell.manager.listen()).error.code, 'VOICE_UNAVAILABLE');
  assert.equal(noPowerShell.spawned.length, 0);

  // 未显式注入 PowerShell 路径时同样失败关闭（类本身不默认回退 PATH 的 powershell.exe）
  let defaultSpawnCalled = false;
  const noInjected = new VoiceInputManager({
    scriptPath: SCRIPT_PATH,
    platform: 'win32',
    fs: { existsSync: () => true },
    spawn: () => {
      defaultSpawnCalled = true;
    },
    logger: { warn: () => {} },
  });
  assert.equal((await noInjected.listen()).error.code, 'VOICE_UNAVAILABLE');
  assert.equal(defaultSpawnCalled, false);
});

test('voice-input: 成功路径启动 PowerShell 识别脚本并返回清洗后的文本', async () => {
  const { manager, spawned } = makeManager();
  const pending = manager.listen();
  assert.equal(manager.isActive(), true);
  assert.equal(spawned.length, 1);
  const { command, args, options, child } = spawned[0];
  assert.equal(command, 'powershell.exe');
  assert.ok(args.includes('-NoProfile'));
  assert.ok(args.includes('-NonInteractive'));
  assert.ok(args.includes('-ExecutionPolicy'));
  assert.ok(args.includes('Bypass'));
  assert.equal(args[args.indexOf('-File') + 1], SCRIPT_PATH);
  assert.equal(options.windowsHide, true);
  assert.equal(typeof options.env, 'object');
  assert.equal(Object.prototype.hasOwnProperty.call(options.env, 'DEEPSEEK_API_KEY'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(options.env, 'BRIEFING_LLM_API_KEY'), false);
  assert.equal(manager.child, child);

  child.stdout.write('{"ok":true,"text":"  写周报\\n明天交  ","confidence":0.75}');
  child.stdout.end();
  child.emit('close', 0);

  const result = await pending;
  assert.deepEqual(result, { ok: true, data: { text: '写周报 明天交', confidence: 0.75 } });
  assert.equal(manager.isActive(), false);
  assert.equal(manager.child, null);

  // 可注入 PowerShell 绝对路径（主进程传入 System32 路径）
  const custom = makeManager({ powershellPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' });
  const customPending = custom.manager.listen();
  assert.equal(custom.spawned[0].command, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  custom.spawned[0].child.stdout.write('{"ok":true,"text":"ok"}');
  custom.spawned[0].child.stdout.end();
  custom.spawned[0].child.emit('close', 0);
  assert.equal((await customPending).ok, true);
});

test('voice-input: 引擎错误码映射为固定中文文案，不泄露 stderr', async () => {
  const cases = [
    ['NO_ZH_RECOGNIZER', 'VOICE_NO_RECOGNIZER'],
    ['NO_AUDIO_DEVICE', 'VOICE_NO_AUDIO'],
    ['NO_SPEECH', 'VOICE_NO_SPEECH'],
    ['ENGINE_ERROR', 'VOICE_FAILED'],
    ['SOMETHING_UNKNOWN', 'VOICE_FAILED'],
  ];
  for (const [engineCode, expectedCode] of cases) {
    const { manager, spawned } = makeManager();
    const pending = manager.listen();
    const child = spawned[0].child;
    child.stderr.write('SECRET_STDERR C:\\Users\\someone\\private');
    child.stdout.write(JSON.stringify({ ok: false, code: engineCode }));
    child.stdout.end();
    child.emit('close', 0);
    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(res.error.code, expectedCode, engineCode);
    assert.equal(res.error.message, ERROR_MESSAGES[expectedCode]);
    assert.equal(res.error.message.includes('SECRET_STDERR'), false);
    assert.equal(res.error.message.includes('C:\\'), false);
  }
});

test('voice-input: 异常退出/畸形输出/spawn 失败/子进程 error 统一为 VOICE_FAILED 且日志脱敏', async () => {
  {
    const { manager, spawned, logs } = makeManager();
    const pending = manager.listen();
    spawned[0].child.stdout.write('SECRET_TRANSCRIPT_写周报');
    spawned[0].child.stdout.end();
    spawned[0].child.stderr.write('SECRET_STDERR');
    spawned[0].child.emit('close', 1);
    const res = await pending;
    assert.equal(res.error.code, 'VOICE_FAILED');
    assert.equal(res.error.message, ERROR_MESSAGES.VOICE_FAILED);
    for (const line of logs) {
      assert.equal(line.includes('SECRET'), false);
      assert.equal(line.includes('写周报'), false);
    }
  }
  {
    const { manager, spawned } = makeManager();
    const pending = manager.listen();
    spawned[0].child.stdout.write('<html>bad</html>');
    spawned[0].child.stdout.end();
    spawned[0].child.emit('close', 0);
    assert.equal((await pending).error.code, 'VOICE_FAILED');
  }
  {
    const { manager } = makeManager({
      spawn: () => {
        throw new Error('spawn ENOENT');
      },
    });
    const res = await manager.listen();
    assert.equal(res.error.code, 'VOICE_FAILED');
    assert.equal(res.error.message.includes('ENOENT'), false);
  }
  {
    const { manager, spawned, logs } = makeManager();
    const pending = manager.listen();
    spawned[0].child.emit('error', new Error('SECRET_ERROR'));
    const res = await pending;
    assert.equal(res.error.code, 'VOICE_FAILED');
    assert.equal(res.error.message.includes('SECRET'), false);
    assert.ok(logs.every((line) => line.startsWith('[voice]') && !line.includes('SECRET')));
  }
});

test('voice-input: stdout 过大时终止并返回 VOICE_FAILED', async () => {
  const { manager, spawned } = makeManager();
  const pending = manager.listen();
  const child = spawned[0].child;
  child.stdout.write('x'.repeat(70 * 1024));
  const res = await pending;
  assert.equal(res.error.code, 'VOICE_FAILED');
  assert.equal(child.killed, true);
});

test('voice-input: 取消当前会话返回 VOICE_CANCELLED、杀死子进程且可重新开始', async () => {
  const { manager, spawned } = makeManager();
  assert.equal(manager.cancel(), false, '没有会话时 cancel 返回 false');
  const pending = manager.listen();
  assert.equal(manager.cancel(), true);
  assert.equal(spawned[0].child.killed, true);
  const res = await pending;
  assert.equal(res.error.code, 'VOICE_CANCELLED');
  assert.equal(res.error.message, ERROR_MESSAGES.VOICE_CANCELLED);
  assert.equal(manager.isActive(), false);
  assert.equal(manager.cancel(), false, '重复 cancel 返回 false');

  const next = manager.listen();
  assert.equal(spawned.length, 2);
  spawned[1].child.stdout.write('{"ok":true,"text":"第二次"}');
  spawned[1].child.stdout.end();
  spawned[1].child.emit('close', 0);
  assert.deepEqual(await next, { ok: true, data: { text: '第二次' } });
});

test('voice-input: 同一时间只允许一个会话，超时杀进程并返回 VOICE_TIMEOUT', async () => {
  {
    const { manager, spawned } = makeManager();
    const first = manager.listen();
    const second = await manager.listen();
    assert.equal(second.error.code, 'VOICE_BUSY');
    assert.equal(spawned.length, 1);
    manager.cancel();
    await first;
  }
  {
    const { manager, spawned } = makeManager({ timeoutMs: 30 });
    const pending = manager.listen();
    const res = await pending;
    assert.equal(res.error.code, 'VOICE_TIMEOUT');
    assert.equal(res.error.message, ERROR_MESSAGES.VOICE_TIMEOUT);
    assert.equal(spawned[0].child.killed, true);
    assert.equal(manager.isActive(), false);
  }
});

test('voice-input: 子进程环境白名单不继承 API key 或 BRIEFING_* 变量', () => {
  const env = buildChildEnv({
    SystemRoot: 'C:\\Windows',
    PATH: 'C:\\Windows\\System32',
    TEMP: 'C:\\Temp',
    DEEPSEEK_API_KEY: 'secret-deepseek',
    BRIEFING_LLM_API_KEY: 'secret-llm',
    BRIEFING_VOICE_SCRIPT: 'C:\\evil.ps1',
    BRIEFING_DISABLE_VOICE: '0',
    RANDOM_USER_VAR: 'x',
  });
  assert.equal(env.SystemRoot, 'C:\\Windows');
  assert.equal(env.PATH, 'C:\\Windows\\System32');
  assert.equal(env.TEMP, 'C:\\Temp');
  for (const key of ['DEEPSEEK_API_KEY', 'BRIEFING_LLM_API_KEY', 'BRIEFING_VOICE_SCRIPT', 'BRIEFING_DISABLE_VOICE', 'RANDOM_USER_VAR']) {
    assert.equal(Object.prototype.hasOwnProperty.call(env, key), false, `${key} 不应传给识别子进程`);
  }
  assert.deepEqual(buildChildEnv(null), {});
  assert.deepEqual(buildChildEnv({ A: 1, SystemRoot: 'C:\\Windows' }), { SystemRoot: 'C:\\Windows' });
});

test('voice-input: 真实 PowerShell 测试脚本端到端识别（不依赖麦克风，仅 Windows）', { skip: process.platform !== 'win32' }, async () => {
  assert.equal(fs.existsSync(FIXTURE_SCRIPT), true);
  const manager = new VoiceInputManager({
    scriptPath: FIXTURE_SCRIPT,
    powershellPath: path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    ),
    platform: 'win32',
    timeoutMs: 15000,
    logger: { warn: () => {} },
  });
  const res = await manager.listen();
  assert.equal(res.ok, true, `应识别成功：${JSON.stringify(res)}`);
  assert.equal(res.data.text, '语音录入测试待办');
  assert.equal(res.data.confidence, 0.9);
});

test('voice-input: SAPI 脚本通过 PowerShell AST 语法解析（仅 Windows）', { skip: process.platform !== 'win32' }, () => {
  const ps = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const escaped = SCRIPT_PATH.replace(/'/g, "''");
  const command =
    `$t=$null;$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${escaped}',[ref]$t,[ref]$e);` +
    `if($e.Count -gt 0){ $e | ForEach-Object { [Console]::Error.WriteLine($_.Message) }; exit 1 }`;
  const res = spawnSync(
    ps,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
    { encoding: 'utf8', timeout: 15000, windowsHide: true },
  );
  assert.equal(res.status, 0, `PowerShell 语法解析失败：${res.stderr || (res.error && res.error.message)}`);
});

test('voice-input: SAPI 脚本为纯 ASCII、仅调用本地 System.Speech、无网络/落盘调用', () => {
  const script = fs.readFileSync(SCRIPT_PATH, 'utf8');
  assert.equal(/^[\x00-\x7f]*$/.test(script), true, '脚本必须为 ASCII，避免 Windows PowerShell 5.1 编码问题');
  assert.match(script, /Add-Type -AssemblyName System\.Speech/);
  assert.match(script, /SetInputToDefaultAudioDevice/);
  assert.match(script, /DictationGrammar/);
  assert.match(script, /InitialSilenceTimeoutMs = 5000/);
  assert.match(script, /BabbleTimeoutMs = 4000/);
  for (const forbidden of [
    'Invoke-WebRequest',
    'Invoke-RestMethod',
    'Invoke-Expression',
    'System.Net',
    'WebClient',
    'DownloadFile',
    'SetOutputToWaveFile',
    'Start-Process',
    'Start-BitsTransfer',
    'Out-File',
    'Set-Content',
    'Add-Content',
    'System.IO.File',
    'http://',
    'https://',
  ]) {
    assert.equal(script.includes(forbidden), false, `脚本不应包含 ${forbidden}`);
  }
});

test('voice-input: 默认超时常量与错误文案表完整', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 12000);
  assert.equal(MAX_TRANSCRIPT_LENGTH, 500);
  assert.equal(Object.keys(ERROR_MESSAGES).length, 10);
  for (const message of Object.values(ERROR_MESSAGES)) {
    assert.ok(typeof message === 'string' && message.length > 0);
  }
});
