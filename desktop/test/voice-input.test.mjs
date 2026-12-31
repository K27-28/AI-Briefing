import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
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
  TEMP_PREFIX,
  ERROR_MESSAGES,
  sanitizeTranscript,
  parseEngineOutput,
  buildChildEnv,
  cleanupStaleVoiceTempDirs,
} = require('../lib/voice-input.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.resolve(__dirname, '..', 'lib', 'voice', 'recognize.ps1');
const FIXTURE_SCRIPT = path.resolve(__dirname, 'fixtures', 'voice-ok.ps1');
const ENGINE_DIR = 'C:\\Program Files\\AI Briefing\\resources\\voice';
const TEMP_DIR = 'C:\\Temp\\briefing-voice-test';
const TEMP_WAV = path.join(TEMP_DIR, 'audio.wav');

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
  const removedTemps = [];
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
    engineDir: ENGINE_DIR,
    powershellPath: 'powershell.exe',
    platform: 'win32',
    spawn: spawnFn,
    fs: { existsSync: () => true },
    logger: { warn: (msg) => logs.push(String(msg)) },
    createTempWav: () => ({ dir: TEMP_DIR, wavPath: TEMP_WAV }),
    removeTempWav: (dir) => {
      removedTemps.push(dir);
      return true;
    },
    ...overrides,
  });
  return { manager, spawned, logs, removedTemps };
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

  // 就绪事件行（{"event":"ready"}）不影响最终结果解析
  const withReady = parseEngineOutput('{"event":"ready"}\n{"ok":true,"text":"买牛奶和鸡蛋"}');
  assert.equal(withReady.ok, true);
  assert.equal(withReady.text, '买牛奶和鸡蛋');
  assert.deepEqual(parseEngineOutput('{"event":"ready"}\n'), { ok: false, code: 'ENGINE_ERROR' });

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

test('voice-input: 禁用/非 Windows/脚本缺失/引擎目录缺失时不 spawn', async () => {
  const disabled = makeManager({ disabled: true });
  assert.deepEqual(await disabled.manager.listen(), {
    ok: false,
    error: { code: 'VOICE_DISABLED', message: ERROR_MESSAGES.VOICE_DISABLED },
  });
  assert.equal(disabled.spawned.length, 0);
  assert.equal(disabled.removedTemps.length, 0);

  const mac = makeManager({ platform: 'darwin' });
  assert.equal((await mac.manager.listen()).error.code, 'VOICE_UNSUPPORTED');
  assert.equal(mac.spawned.length, 0);

  const missing = makeManager({ fs: { existsSync: () => false } });
  assert.equal((await missing.manager.listen()).error.code, 'VOICE_UNAVAILABLE');
  assert.equal(missing.spawned.length, 0);

  const emptyPath = makeManager({ scriptPath: '' });
  assert.equal((await emptyPath.manager.listen()).error.code, 'VOICE_UNAVAILABLE');

  // 缺少本地识别引擎目录时失败关闭，不启动子进程
  const noEngine = makeManager({ engineDir: '' });
  assert.equal((await noEngine.manager.listen()).error.code, 'VOICE_UNAVAILABLE');
  assert.equal(noEngine.spawned.length, 0);

  // 找不到可信 System32 PowerShell 时失败关闭，不回退 PATH 查找
  const noPowerShell = makeManager({ powershellPath: null });
  assert.equal((await noPowerShell.manager.listen()).error.code, 'VOICE_UNAVAILABLE');
  assert.equal(noPowerShell.spawned.length, 0);

  // 未显式注入 PowerShell 路径时同样失败关闭（类本身不默认回退 PATH 的 powershell.exe）
  let defaultSpawnCalled = false;
  const noInjected = new VoiceInputManager({
    scriptPath: SCRIPT_PATH,
    engineDir: ENGINE_DIR,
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

test('voice-input: 无法创建临时目录时返回 VOICE_FAILED 且不 spawn', async () => {
  const { manager, spawned } = makeManager({
    createTempWav: () => {
      throw new Error('mkdtemp failed: SECRET_PATH');
    },
  });
  const res = await manager.listen();
  assert.equal(res.error.code, 'VOICE_FAILED');
  assert.equal(res.error.message.includes('SECRET'), false);
  assert.equal(spawned.length, 0);

  const badShape = makeManager({ createTempWav: () => ({ dir: '', wavPath: '' }) });
  assert.equal((await badShape.manager.listen()).error.code, 'VOICE_FAILED');
  assert.equal(badShape.spawned.length, 0);
});

test('voice-input: 成功路径启动 PowerShell 识别脚本、传入引擎与临时 WAV 参数并清理临时目录', async () => {
  const { manager, spawned, removedTemps } = makeManager();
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
  assert.equal(args[args.indexOf('-EngineDir') + 1], ENGINE_DIR);
  assert.equal(args[args.indexOf('-TempWavPath') + 1], TEMP_WAV);
  assert.equal(args[args.indexOf('-FinishFlagPath') + 1], path.join(TEMP_DIR, 'finish.flag'));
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
  assert.deepEqual(removedTemps, [TEMP_DIR]);

  // 可注入 PowerShell 绝对路径（主进程传入 System32 路径）
  const custom = makeManager({ powershellPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' });
  const customPending = custom.manager.listen();
  assert.equal(custom.spawned[0].command, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  custom.spawned[0].child.stdout.write('{"ok":true,"text":"ok"}');
  custom.spawned[0].child.stdout.end();
  custom.spawned[0].child.emit('close', 0);
  assert.equal((await customPending).ok, true);
  assert.deepEqual(custom.removedTemps, [TEMP_DIR]);
});

test('voice-input: 脚本输出就绪标记时回调 onReady 一次，回调异常不影响识别', async () => {
  {
    const { manager, spawned } = makeManager();
    let ready = 0;
    const pending = manager.listen({
      onReady: () => {
        ready += 1;
      },
    });
    const child = spawned[0].child;
    // 标记跨 chunk 到达也能识别
    child.stdout.write('{"event":');
    assert.equal(ready, 0);
    child.stdout.write('"ready"}\n');
    assert.equal(ready, 1);
    child.stdout.write('{"event":"ready"}\n');
    assert.equal(ready, 1, '同一会话只回调一次');
    child.stdout.write('{"ok":true,"text":"写周报"}');
    child.stdout.end();
    child.emit('close', 0);
    const res = await pending;
    assert.equal(res.ok, true);
    assert.equal(ready, 1);
  }
  {
    const { manager, spawned } = makeManager();
    let ready = 0;
    const pending = manager.listen({
      onReady: () => {
        ready += 1;
        throw new Error('SECRET_READY_ERROR');
      },
    });
    spawned[0].child.stdout.write('{"event":"ready"}\n{"ok":true,"text":"买牛奶"}');
    spawned[0].child.stdout.end();
    spawned[0].child.emit('close', 0);
    const res = await pending;
    assert.equal(ready, 1);
    assert.deepEqual(res, { ok: true, data: { text: '买牛奶' } });
  }
});

test('voice-input: 引擎错误码映射为固定中文文案，不泄露 stderr，且清理临时目录', async () => {
  const cases = [
    ['MODEL_MISSING', 'VOICE_MODEL_MISSING'],
    ['TEMP_PATH_UNSUPPORTED', 'VOICE_TEMP_PATH_UNSUPPORTED'],
    ['NO_AUDIO_DEVICE', 'VOICE_NO_AUDIO'],
    ['NO_SPEECH', 'VOICE_NO_SPEECH'],
    ['ENGINE_ERROR', 'VOICE_FAILED'],
    ['SOMETHING_UNKNOWN', 'VOICE_FAILED'],
  ];
  for (const [engineCode, expectedCode] of cases) {
    const { manager, spawned, removedTemps } = makeManager();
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
    assert.deepEqual(removedTemps, [TEMP_DIR], `引擎错误 ${engineCode} 后应清理临时目录`);
  }
});

test('voice-input: 异常退出/畸形输出/spawn 失败/子进程 error 统一为 VOICE_FAILED、日志脱敏并清理临时目录', async () => {
  {
    const { manager, spawned, logs, removedTemps } = makeManager();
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
    assert.deepEqual(removedTemps, [TEMP_DIR]);
  }
  {
    const { manager, spawned, removedTemps } = makeManager();
    const pending = manager.listen();
    spawned[0].child.stdout.write('<html>bad</html>');
    spawned[0].child.stdout.end();
    spawned[0].child.emit('close', 0);
    assert.equal((await pending).error.code, 'VOICE_FAILED');
    assert.deepEqual(removedTemps, [TEMP_DIR]);
  }
  {
    const { manager, removedTemps } = makeManager({
      spawn: () => {
        throw new Error('spawn ENOENT');
      },
    });
    const res = await manager.listen();
    assert.equal(res.error.code, 'VOICE_FAILED');
    assert.equal(res.error.message.includes('ENOENT'), false);
    assert.deepEqual(removedTemps, [TEMP_DIR], 'spawn 抛错时也要清理临时目录');
  }
  {
    const { manager, removedTemps } = makeManager({
      spawn: () => null,
    });
    const res = await manager.listen();
    assert.equal(res.error.code, 'VOICE_FAILED');
    assert.deepEqual(removedTemps, [TEMP_DIR]);
  }
  {
    const { manager, spawned, logs, removedTemps } = makeManager();
    const pending = manager.listen();
    spawned[0].child.emit('error', new Error('SECRET_ERROR'));
    const res = await pending;
    assert.equal(res.error.code, 'VOICE_FAILED');
    assert.equal(res.error.message.includes('SECRET'), false);
    assert.ok(logs.every((line) => line.startsWith('[voice]') && !line.includes('SECRET')));
    assert.deepEqual(removedTemps, [TEMP_DIR]);
  }
});

test('voice-input: 取消时终止进程树，临时目录首删失败会在 close 时重试清理', async () => {
  let calls = 0;
  const removed = [];
  const treeKilled = [];
  const { manager, spawned } = makeManager({
    terminateProcessTree: (child) => treeKilled.push(child),
    removeTempWav: (dir) => {
      calls += 1;
      removed.push(dir);
      return calls >= 2;
    },
  });
  const pending = manager.listen();
  assert.equal(manager.cancel(), true);
  const res = await pending;
  assert.equal(res.error.code, 'VOICE_CANCELLED');
  assert.equal(spawned[0].child.killed, true);
  assert.equal(treeKilled.length, 1, '取消时必须请求终止整个进程树（含引擎子进程）');
  assert.equal(treeKilled[0], spawned[0].child);
  assert.ok(calls >= 2, '取消后应在 close 时再次尝试清理临时目录');
  assert.ok(removed.every((dir) => dir === TEMP_DIR));
});

test('voice-input: finish 写入结束哨兵但保留录音，后续正常识别并清理；重复请求幂等', async () => {
  const written = [];
  const treeKilled = [];
  const { manager, spawned, removedTemps } = makeManager({
    fs: {
      existsSync: () => true,
      writeFileSync: (file, data) => written.push({ file, data }),
    },
    terminateProcessTree: (child) => treeKilled.push(child),
  });
  const pending = manager.listen();
  const child = spawned[0].child;

  assert.equal(manager.finish(), true);
  assert.equal(written.length, 1);
  assert.equal(written[0].file, path.join(TEMP_DIR, 'finish.flag'));
  assert.equal(manager.finish(), true, '重复 finish 应返回 true 但不重复写哨兵');
  assert.equal(written.length, 1);
  assert.equal(child.killed, false, 'finish 不应杀死录音/识别子进程');
  assert.equal(treeKilled.length, 0);

  child.stdout.write('{"event":"ready"}\n{"ok":true,"text":"明天上午十点提交周报"}');
  child.stdout.end();
  child.emit('close', 0);
  assert.deepEqual(await pending, { ok: true, data: { text: '明天上午十点提交周报' } });
  assert.equal(manager.isActive(), false);
  assert.equal(manager.finish(), false, '会话结束后 finish 返回 false');
  assert.deepEqual(removedTemps, [TEMP_DIR]);
});

test('voice-input: finish 写哨兵失败时返回 false，不误报已结束，仍可取消', async () => {
  const { manager, spawned } = makeManager({
    fs: {
      existsSync: () => true,
      writeFileSync: () => {
        throw new Error('write failed: SECRET_PATH');
      },
    },
  });
  const pending = manager.listen();
  assert.equal(manager.finish(), false);
  assert.equal(spawned[0].child.killed, false);
  assert.equal(manager.cancel(), true);
  assert.equal((await pending).error.code, 'VOICE_CANCELLED');
  assert.equal(spawned[0].child.killed, true);
});

test('voice-input: 临时目录连续删除失败时按退避序列重试并在成功后停止', async () => {
  let calls = 0;
  const { manager, spawned } = makeManager({
    tempRetryDelaysMs: [10, 20, 40],
    removeTempWav: () => {
      calls += 1;
      return calls >= 4;
    },
  });
  const pending = manager.listen();
  const child = spawned[0].child;
  child.stdout.write('{"ok":true,"text":"写周报"}');
  child.stdout.end();
  child.emit('close', 0);
  assert.deepEqual(await pending, { ok: true, data: { text: '写周报' } });
  // close 首次尝试(#1) + finish 尝试(#2) 均失败 → 第 3 次调用(#3, 10ms 后)失败 → 第 4 次(20ms 后)成功
  assert.equal(calls, 2, '同步阶段仅 close 与 finish 各尝试一次，其余由定时器异步重试');
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(calls, 4, '定时器重试到成功后应停止后续重试');
});

test('voice-input: 重试退避全部用尽后停止重试（有界清理）', async () => {
  let calls = 0;
  const { manager, spawned } = makeManager({
    tempRetryDelaysMs: [10, 20],
    removeTempWav: () => {
      calls += 1;
      return false;
    },
  });
  const pending = manager.listen();
  const child = spawned[0].child;
  child.stdout.write('{"ok":true,"text":"写周报"}');
  child.stdout.end();
  child.emit('close', 0);
  await pending;
  await new Promise((resolve) => setTimeout(resolve, 250));
  // close(#1) + finish(#2) + 2 次定时重试 = 4，不再无限重试
  assert.equal(calls, 4);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(calls, 4);
});

test('voice-input: 超时/取消优先使用 System32 taskkill.exe /T /F 终止进程树', async () => {
  const spawnSyncCalls = [];
  const fakeSpawnSync = (...args) => {
    spawnSyncCalls.push(args);
    return { status: 0 };
  };
  {
    const { manager, spawned } = makeManager({
      timeoutMs: 25,
      taskkillPath: 'C:\\Windows\\System32\\taskkill.exe',
      spawnSync: fakeSpawnSync,
    });
    const pending = manager.listen();
    spawned[0].child.pid = 4321;
    const res = await pending;
    assert.equal(res.error.code, 'VOICE_TIMEOUT');
    assert.equal(spawnSyncCalls.length, 1);
    assert.equal(spawnSyncCalls[0][0], 'C:\\Windows\\System32\\taskkill.exe');
    assert.deepEqual(spawnSyncCalls[0][1], ['/PID', '4321', '/T', '/F']);
    assert.equal(spawnSyncCalls[0][2].windowsHide, true);
    assert.equal(spawnSyncCalls[0][2].stdio, 'ignore');
    assert.equal(spawnSyncCalls[0][2].timeout, 2000);
    assert.equal(spawned[0].child.killed, true);
  }
  {
    spawnSyncCalls.length = 0;
    const { manager, spawned } = makeManager({
      taskkillPath: 'C:\\Windows\\System32\\taskkill.exe',
      spawnSync: fakeSpawnSync,
    });
    const pending = manager.listen();
    spawned[0].child.pid = 5555;
    manager.cancel();
    await pending;
    assert.equal(spawnSyncCalls.length, 1);
    assert.deepEqual(spawnSyncCalls[0][1], ['/PID', '5555', '/T', '/F']);
  }
  // 没有 pid 或 taskkill 抛错时回退 child.kill，不抛出
  {
    spawnSyncCalls.length = 0;
    const { manager, spawned } = makeManager({
      taskkillPath: 'C:\\Windows\\System32\\taskkill.exe',
      spawnSync: () => {
        throw new Error('taskkill failed');
      },
    });
    const pending = manager.listen();
    spawned[0].child.pid = 6666;
    manager.cancel();
    const res = await pending;
    assert.equal(res.error.code, 'VOICE_CANCELLED');
    assert.equal(spawned[0].child.killed, true);
  }
});

test('voice-input: 会话结束时同步兜底清理引擎目录中的 briefing-voice-* 回退 WAV', async () => {
  const engineDir = fs.mkdtempSync(path.join(os.tmpdir(), 'briefing-voice-engine-test-'));
  try {
    const fallbackWav = path.join(engineDir, 'briefing-voice-abc123.wav');
    fs.writeFileSync(fallbackWav, 'x');
    const keepFile = path.join(engineDir, 'recognize.ps1');
    fs.writeFileSync(keepFile, 'x');
    const { manager, spawned } = makeManager({ engineDir });
    const pending = manager.listen();
    spawned[0].child.stdout.write('{"ok":true,"text":"写周报"}');
    spawned[0].child.stdout.end();
    spawned[0].child.emit('close', 0);
    const res = await pending;
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(fallbackWav), false, '引擎目录中的回退 WAV 应被清理');
    assert.equal(fs.existsSync(keepFile), true, '引擎目录其它文件不应被删除');
  } finally {
    fs.rmSync(engineDir, { recursive: true, force: true });
  }
});

test('voice-input: stdout 过大时终止并返回 VOICE_FAILED 且清理临时目录', async () => {
  const { manager, spawned, removedTemps } = makeManager();
  const pending = manager.listen();
  const child = spawned[0].child;
  child.stdout.write('x'.repeat(70 * 1024));
  const res = await pending;
  assert.equal(res.error.code, 'VOICE_FAILED');
  assert.equal(child.killed, true);
  assert.deepEqual(removedTemps, [TEMP_DIR]);
});

test('voice-input: 取消当前会话返回 VOICE_CANCELLED、杀死子进程、清理临时目录且可重新开始', async () => {
  const { manager, spawned, removedTemps } = makeManager();
  assert.equal(manager.cancel(), false, '没有会话时 cancel 返回 false');
  const pending = manager.listen();
  assert.equal(manager.cancel(), true);
  assert.equal(spawned[0].child.killed, true);
  const res = await pending;
  assert.equal(res.error.code, 'VOICE_CANCELLED');
  assert.equal(res.error.message, ERROR_MESSAGES.VOICE_CANCELLED);
  assert.equal(manager.isActive(), false);
  assert.equal(manager.cancel(), false, '重复 cancel 返回 false');
  assert.deepEqual(removedTemps, [TEMP_DIR]);

  const next = manager.listen();
  assert.equal(spawned.length, 2);
  spawned[1].child.stdout.write('{"ok":true,"text":"第二次"}');
  spawned[1].child.stdout.end();
  spawned[1].child.emit('close', 0);
  assert.deepEqual(await next, { ok: true, data: { text: '第二次' } });
  assert.equal(removedTemps.length, 2);
});

test('voice-input: 同一时间只允许一个会话，超时杀进程、清理临时目录并返回 VOICE_TIMEOUT', async () => {
  {
    const { manager, spawned, removedTemps } = makeManager();
    const first = manager.listen();
    const second = await manager.listen();
    assert.equal(second.error.code, 'VOICE_BUSY');
    assert.equal(spawned.length, 1);
    // 忙时拒绝的请求不应创建或清理临时目录
    assert.equal(removedTemps.length, 0);
    manager.cancel();
    await first;
    assert.deepEqual(removedTemps, [TEMP_DIR]);
  }
  {
    const { manager, spawned, removedTemps } = makeManager({ timeoutMs: 30 });
    const pending = manager.listen();
    const res = await pending;
    assert.equal(res.error.code, 'VOICE_TIMEOUT');
    assert.equal(res.error.message, ERROR_MESSAGES.VOICE_TIMEOUT);
    assert.equal(spawned[0].child.killed, true);
    assert.equal(manager.isActive(), false);
    assert.deepEqual(removedTemps, [TEMP_DIR]);
  }
});

test('voice-input: 清理遗留条目按 PID 存活状态与期限处理，仅匹配 briefing-voice-* 前缀', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'briefing-voice-cleanup-test-'));
  try {
    const now = Date.now();
    const oldTime = new Date(now - 2 * 60 * 60 * 1000);
    const liveDir = path.join(base, `${TEMP_PREFIX}4242-live`); // 存活 PID，即使过期也保留
    const deadDir = path.join(base, `${TEMP_PREFIX}9999-dead`); // 已退出 PID，即使新鲜也清理
    const deadFile = path.join(base, `${TEMP_PREFIX}9999-dead.wav`);
    const ownDir = path.join(base, `${TEMP_PREFIX}1111-own`); // 本进程 PID，保留
    const legacyOldDir = path.join(base, `${TEMP_PREFIX}legacy-old`);
    const legacyNewDir = path.join(base, `${TEMP_PREFIX}legacy-new`);
    const legacyOldFile = path.join(base, `${TEMP_PREFIX}old.wav`);
    const legacyNewFile = path.join(base, `${TEMP_PREFIX}new.wav`);
    const otherOldDir = path.join(base, 'other-prefix-old');
    const otherOldFile = path.join(base, 'other-file.wav');
    for (const dir of [liveDir, deadDir, ownDir, legacyOldDir, legacyNewDir, otherOldDir]) fs.mkdirSync(dir);
    for (const file of [deadFile, legacyOldFile, legacyNewFile, otherOldFile]) fs.writeFileSync(file, 'x');
    fs.writeFileSync(path.join(legacyOldDir, 'audio.wav'), 'x');
    for (const entry of [liveDir, legacyOldDir, otherOldDir, legacyOldFile, otherOldFile]) {
      fs.utimesSync(entry, oldTime, oldTime);
    }

    const removed = cleanupStaleVoiceTempDirs({
      tmpDir: base,
      maxAgeMs: 60 * 60 * 1000,
      now,
      ownPid: 1111,
      isPidAlive: (pid) => pid === 4242,
    });
    // deadDir + deadFile + legacyOldDir + legacyOldFile
    assert.equal(removed, 4);
    assert.equal(fs.existsSync(deadDir), false, '已退出进程的 PID 前缀目录应立即清理');
    assert.equal(fs.existsSync(deadFile), false, '已退出进程的 PID 前缀文件应立即清理');
    assert.equal(fs.existsSync(legacyOldDir), false, '超过 1 小时的旧式同前缀目录应被删除');
    assert.equal(fs.existsSync(legacyOldFile), false, '超过 1 小时的旧式同前缀文件应被删除');
    assert.equal(fs.existsSync(liveDir), true, '存活 PID 的目录即使过期也不应删除');
    assert.equal(fs.existsSync(ownDir), true, '本进程 PID 的目录不应被启动清理删除');
    assert.equal(fs.existsSync(legacyNewDir), true, '未超时的旧式目录不应删除');
    assert.equal(fs.existsSync(legacyNewFile), true, '未超时的旧式文件不应删除');
    assert.equal(fs.existsSync(otherOldDir), true, '非 briefing-voice- 前缀目录不应删除');
    assert.equal(fs.existsSync(otherOldFile), true, '非 briefing-voice- 前缀文件不应删除');

    // maxAgeMs=0：引擎目录等已知无活跃会话的位置立即清理全部同前缀条目，但仍尊重 PID 存活/本进程判断
    const removedAll = cleanupStaleVoiceTempDirs({
      tmpDir: base,
      maxAgeMs: 0,
      now,
      ownPid: 1111,
      isPidAlive: (pid) => pid === 4242,
    });
    assert.equal(removedAll, 2); // legacyNewDir + legacyNewFile
    assert.equal(fs.existsSync(legacyNewDir), false);
    assert.equal(fs.existsSync(legacyNewFile), false);
    assert.equal(fs.existsSync(liveDir), true);
    assert.equal(fs.existsSync(ownDir), true);

    // isPidAlive 抛异常时保守跳过（不误删可能仍存活的进程目录）
    const removedOnProbeError = cleanupStaleVoiceTempDirs({
      tmpDir: base,
      maxAgeMs: 0,
      now,
      ownPid: 1111,
      isPidAlive: () => {
        throw new Error('probe failed');
      },
    });
    assert.equal(removedOnProbeError, 0);
    assert.equal(fs.existsSync(liveDir), true);

    // 无效/不存在的目录静默返回 0
    assert.equal(cleanupStaleVoiceTempDirs({ tmpDir: path.join(base, 'missing') }), 0);
    assert.equal(
      cleanupStaleVoiceTempDirs({ tmpDir: base, fs: { readdirSync: () => { throw new Error('denied'); } } }),
      0,
    );
    assert.equal(cleanupStaleVoiceTempDirs(null), 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('voice-input: 脚本与准备脚本为纯 ASCII（PowerShell 5.1 编码安全）', () => {
  const files = [
    SCRIPT_PATH,
    path.resolve(__dirname, '..', 'scripts', 'prepare-voice.ps1'),
    FIXTURE_SCRIPT,
  ];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(/^[\x00-\x7f]*$/.test(text), true, `${path.basename(file)} 必须为纯 ASCII`);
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
    BRIEFING_VOICE_ENGINE_DIR: 'C:\\evil-engine',
    BRIEFING_DISABLE_VOICE: '0',
    RANDOM_USER_VAR: 'x',
  });
  assert.equal(env.SystemRoot, 'C:\\Windows');
  assert.equal(env.PATH, 'C:\\Windows\\System32');
  assert.equal(env.TEMP, 'C:\\Temp');
  for (const key of [
    'DEEPSEEK_API_KEY',
    'BRIEFING_LLM_API_KEY',
    'BRIEFING_VOICE_SCRIPT',
    'BRIEFING_VOICE_ENGINE_DIR',
    'BRIEFING_DISABLE_VOICE',
    'RANDOM_USER_VAR',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(env, key), false, `${key} 不应传给识别子进程`);
  }
  assert.deepEqual(buildChildEnv(null), {});
  assert.deepEqual(buildChildEnv({ A: 1, SystemRoot: 'C:\\Windows' }), { SystemRoot: 'C:\\Windows' });
});

test('voice-input: 真实 PowerShell 测试脚本端到端识别与临时目录清理（不依赖麦克风/引擎，仅 Windows）', { skip: process.platform !== 'win32' }, async () => {
  assert.equal(fs.existsSync(FIXTURE_SCRIPT), true);
  const before = new Set(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(TEMP_PREFIX)));
  const manager = new VoiceInputManager({
    scriptPath: FIXTURE_SCRIPT,
    engineDir: ENGINE_DIR,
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
  let readyCount = 0;
  let finishAccepted = false;
  const startedAt = Date.now();
  const res = await manager.listen({
    onReady: () => {
      readyCount += 1;
      // 真正通过 finish() 写哨兵结束录音，而不是等 fixture 的 3.5 秒兜底超时。
      finishAccepted = manager.finish();
    },
  });
  assert.equal(res.ok, true, `应识别成功：${JSON.stringify(res)}`);
  assert.equal(res.data.text, '语音录入测试待办');
  assert.equal(res.data.confidence, 0.9);
  assert.equal(readyCount, 1, '测试脚本输出的就绪标记应触发 onReady 一次');
  assert.equal(finishAccepted, true, '就绪后调用 finish 应成功写入结束哨兵');
  assert.ok(Date.now() - startedAt < 3000, 'finish 哨兵应立即结束测试脚本，而不是等 3.5 秒超时');
  const leftovers = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith(TEMP_PREFIX) && !before.has(name));
  assert.deepEqual(leftovers, [], '识别结束后不应遗留 briefing-voice-* 临时目录');
});

test('voice-input: 识别脚本通过 PowerShell AST 语法解析（仅 Windows）', { skip: process.platform !== 'win32' }, () => {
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

test('voice-input: 识别脚本为纯 ASCII、使用本地 sherpa-onnx 与 waveIn、无网络调用且清理临时 WAV', () => {
  const script = fs.readFileSync(SCRIPT_PATH, 'utf8');
  assert.equal(/^[\x00-\x7f]*$/.test(script), true, '脚本必须为 ASCII，避免 Windows PowerShell 5.1 编码问题');
  assert.match(script, /sherpa-onnx-offline\.exe/);
  assert.match(script, /--zipformer-ctc-model=/);
  assert.match(script, /model\.int8\.onnx/);
  assert.match(script, /tokens\.txt/);
  assert.match(script, /waveInOpen/);
  assert.match(script, /WAVE_MAPPER/);
  assert.match(script, /InitialSilenceTimeoutMs = 5000/);
  assert.match(script, /MaxRecordMs = 8000/);
  assert.match(script, /FinishFlagPath/);
  assert.match(script, /File\.Exists\(finishFlagPath\)/);
  assert.match(script, /Remove-Item -LiteralPath \$tempWav -Force/);
  assert.match(script, /Remove-Item -LiteralPath \$engineTempWav -Force/);
  assert.match(script, /Test-Path -LiteralPath \$p/);
  assert.match(script, /Test-Path -LiteralPath \$wavPath/);
  assert.equal(script.includes('Remove-Item -Path'), false, '删除临时 WAV 必须使用 -LiteralPath');
  assert.match(script, /Push-Location -LiteralPath \$enginePath/);
  assert.match(script, /Write-Ready/);
  assert.ok(script.includes('{"event":"ready"}'), '脚本应在完成设备打开/噪声校准后输出就绪标记行');
  assert.match(script, /\[System\.Action\]\{ Write-Ready \}/);
  assert.match(script, /--tokens=model\\tokens\.txt/);
  assert.match(script, /--zipformer-ctc-model=model\\model\.int8\.onnx/);
  assert.match(script, /TEMP_PATH_UNSUPPORTED/);
  assert.match(script, /finally \{/);
  assert.equal(script.includes('System.Speech'), false, '不应再使用旧版 SAPI 引擎');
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
    'http://',
    'https://',
  ]) {
    assert.equal(script.includes(forbidden), false, `脚本不应包含 ${forbidden}`);
  }
});

test('voice-input: 默认超时常量与错误文案表完整', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 20000);
  assert.equal(MAX_TRANSCRIPT_LENGTH, 500);
  assert.equal(Object.keys(ERROR_MESSAGES).length, 11);
  assert.ok(ERROR_MESSAGES.VOICE_MODEL_MISSING);
  assert.ok(ERROR_MESSAGES.VOICE_TEMP_PATH_UNSUPPORTED);
  assert.equal('VOICE_NO_RECOGNIZER' in ERROR_MESSAGES, false);
  for (const message of Object.values(ERROR_MESSAGES)) {
    assert.ok(typeof message === 'string' && message.length > 0);
  }
});
