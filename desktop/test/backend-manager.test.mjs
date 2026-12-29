import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { BackendManager, TOKEN_RE } = require('../lib/backend-manager.js');

const JAR = path.join('C:', 'repo', 'server', 'target', 'briefing-server-0.1.0.jar');
const DATA_DIR = path.join(os.tmpdir(), 'briefing-manager-test');
const FIXTURES_DIR = path.join('C:', 'repo', 'data', 'fixtures');

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.pid = 4321;
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.killCalls = [];
    // 故意不提供 stdout/stderr：BackendManager 应跳过日志重定向
    this.stdout = null;
    this.stderr = null;
  }

  kill(signal) {
    this.killCalls.push(signal || 'SIGTERM');
    this.killed = true;
    this.exitCode = 0;
    queueMicrotask(() => this.emit('exit', 0, null));
    return true;
  }

  exitNow(code, signal) {
    this.exitCode = code;
    this.signalCode = signal || null;
    this.emit('exit', code, signal || null);
  }
}

function createHarness(overrides = {}) {
  const spawnCalls = [];
  const children = [];
  const existingPaths = new Set([JAR]);
  let tokenByte = 0xab;
  const harness = {
    spawnCalls,
    children,
    existingPaths,
    healthCalls: [],
    setTokenByte(value) {
      tokenByte = value;
    },
    spawn(cmd, args, opts) {
      spawnCalls.push({ cmd, args, opts });
      const child = new FakeChild();
      children.push(child);
      return child;
    },
    fs: {
      existsSync: (p) => existingPaths.has(p),
      mkdirSync: () => {},
    },
  };
  harness.manager = new BackendManager({
    port: 19001,
    dataDir: DATA_DIR,
    fixturesDir: FIXTURES_DIR,
    serverJar: JAR,
    offline: true,
    javaPath: 'java',
    cwd: path.join('C:', 'repo'),
    randomBytes: (n) => {
      assert.equal(n, 32);
      return Buffer.alloc(n, tokenByte);
    },
    spawn: harness.spawn,
    fs: harness.fs,
    healthCheck: async (port, timeoutMs) => {
      harness.healthCalls.push({ port, timeoutMs });
      return true;
    },
    startupTimeoutMs: 500,
    pollIntervalMs: 5,
    healthTimeoutMs: 100,
    ...overrides,
  });
  return harness;
}

test('backend-manager: 托管模式生成 64 位 hex 令牌并按契约启动 Java 子进程', async () => {
  const h = createHarness();
  const statuses = [];
  h.manager.on('status', (status) => statuses.push(status));

  const result = await h.manager.start();
  const expectedToken = 'ab'.repeat(32);

  assert.equal(result.state, 'ready');
  assert.equal(h.manager.status.state, 'ready');
  assert.equal(h.manager.getPort(), 19001);
  assert.equal(h.manager.getToken(), expectedToken);
  assert.match(h.manager.getToken(), TOKEN_RE);
  assert.equal(h.manager.getToken().length, 64);
  assert.equal(h.manager.getToken(), h.manager.getToken().toLowerCase());

  assert.equal(h.spawnCalls.length, 1);
  const call = h.spawnCalls[0];
  assert.equal(call.cmd, 'java');
  assert.deepEqual(call.args, ['-jar', JAR]);
  assert.equal(call.opts.cwd, path.join('C:', 'repo'));
  assert.equal(call.opts.windowsHide, true);
  assert.deepEqual(call.opts.stdio, ['ignore', 'pipe', 'pipe']);

  const env = call.opts.env;
  assert.equal(env.BRIEFING_LOCAL_TOKEN, expectedToken);
  assert.equal(env.BRIEFING_DATA_DIR, DATA_DIR);
  assert.equal(env.BRIEFING_FIXTURES_DIR, FIXTURES_DIR);
  assert.equal(env.BRIEFING_PORT, '19001');
  assert.equal(env.BRIEFING_OFFLINE, 'true');
  // 继承父进程环境（例如 PATH；Windows 下键名可能是 Path）
  assert.equal(env.Path ?? env.PATH, process.env.Path ?? process.env.PATH);

  assert.ok(h.healthCalls.length >= 1);
  assert.equal(h.healthCalls[0].port, 19001);

  // 状态事件顺序与 seq 单调递增
  const states = statuses.map((s) => s.state);
  assert.deepEqual(states, ['starting', 'ready']);
  assert.ok(statuses[1].seq > statuses[0].seq);

  // 状态快照与事件绝不泄露令牌或端口
  for (const snapshot of [h.manager.status, ...statuses]) {
    assert.deepEqual(Object.keys(snapshot).sort(), ['message', 'seq', 'state']);
    assert.equal(JSON.stringify(snapshot).includes(expectedToken), false);
  }

  // 重复 start 不会重复启动
  const again = await h.manager.start();
  assert.equal(again.state, 'ready');
  assert.equal(h.spawnCalls.length, 1);

  // stop 结束子进程并清除令牌
  await h.manager.stop();
  assert.equal(h.manager.status.state, 'stopped');
  assert.equal(h.manager.getToken(), null);
  assert.equal(h.children[0].killed, true);
  // 再次 stop 幂等
  await h.manager.stop();
  assert.equal(h.manager.status.state, 'stopped');
});

test('backend-manager: 真实 crypto 生成的令牌是随机的 64 位小写 hex', async () => {
  const spawn = () => new FakeChild();
  const fs = { existsSync: () => true, mkdirSync: () => {} };
  const base = {
    port: 19002,
    dataDir: DATA_DIR,
    fixturesDir: FIXTURES_DIR,
    serverJar: JAR,
    spawn,
    fs,
    healthCheck: async () => true,
    startupTimeoutMs: 200,
    pollIntervalMs: 5,
  };
  const first = new BackendManager(base);
  const second = new BackendManager(base);
  await first.start();
  await second.start();
  const tokenA = first.getToken();
  const tokenB = second.getToken();
  assert.match(tokenA, TOKEN_RE);
  assert.match(tokenB, TOKEN_RE);
  assert.notEqual(tokenA, tokenB);
  await first.stop();
  await second.stop();
});

test('backend-manager: 外部模式不启动子进程，令牌必须来自环境且格式合法', async () => {
  const token = 'c'.repeat(64);
  const h = createHarness({ external: true, externalToken: token, port: 18080 });
  const result = await h.manager.start();
  assert.equal(result.state, 'ready');
  assert.equal(h.spawnCalls.length, 0);
  assert.equal(h.manager.getToken(), token);
  assert.equal(h.manager.getPort(), 18080);

  for (const badToken of [null, undefined, '', 'XYZ', 'c'.repeat(63), 'C'.repeat(64), 'g'.repeat(64)]) {
    const bad = createHarness({ external: true, externalToken: badToken });
    const status = await bad.manager.start();
    assert.equal(status.state, 'failed', `token=${String(badToken)} 应失败`);
    assert.match(status.message, /BRIEFING_LOCAL_TOKEN/);
    assert.equal(bad.spawnCalls.length, 0);
    assert.equal(bad.healthCalls.length, 0);
  }
});

test('backend-manager: jar 不存在时快速失败并给出明确原因', async () => {
  const h = createHarness();
  h.existingPaths.delete(JAR);
  const result = await h.manager.start();
  assert.equal(result.state, 'failed');
  assert.match(result.message, /未找到后端程序/);
  assert.ok(result.message.includes(JAR));
  assert.equal(h.spawnCalls.length, 0);
  assert.equal(h.healthCalls.length, 0);
  // 失败前仍不泄露令牌
  assert.equal(result.message.includes(h.manager.getToken() || 'ab'.repeat(32)), false);
});

test('backend-manager: 健康检查超时进入 failed 并结束子进程', async () => {
  const h = createHarness({
    startupTimeoutMs: 70,
    pollIntervalMs: 10,
    healthCheck: async () => false,
  });
  const started = Date.now();
  const result = await h.manager.start();
  assert.equal(result.state, 'failed');
  assert.match(result.message, /本地服务启动超时/);
  assert.ok(Date.now() - started < 1000);
  assert.equal(h.children.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(h.children[0].killed, true);
});

test('backend-manager: 子进程在启动阶段退出 → failed（退出码）', async () => {
  const h = createHarness({
    spawn: (cmd, args, opts) => {
      h.spawnCalls.push({ cmd, args, opts });
      const child = new FakeChild();
      h.children.push(child);
      queueMicrotask(() => child.exitNow(1, null));
      return child;
    },
    healthCheck: async () => false,
  });
  const result = await h.manager.start();
  assert.equal(result.state, 'failed');
  assert.match(result.message, /后端进程启动失败（退出码 1）/);
  assert.equal(h.manager.pid, null);
});

test('backend-manager: spawn 同步抛错或触发 error 事件时给出可读失败信息', async () => {
  const throwing = createHarness({
    spawn: () => {
      throw new Error('boom');
    },
  });
  const thrown = await throwing.manager.start();
  assert.equal(thrown.state, 'failed');
  assert.match(thrown.message, /无法启动 Java 后端：boom/);

  const enoent = createHarness({
    spawn: (cmd, args, opts) => {
      enoent.spawnCalls.push({ cmd, args, opts });
      const child = new FakeChild();
      enoent.children.push(child);
      queueMicrotask(() => {
        const err = new Error('spawn java ENOENT');
        err.code = 'ENOENT';
        child.emit('error', err);
      });
      return child;
    },
    healthCheck: async () => false,
  });
  const errored = await enoent.manager.start();
  assert.equal(errored.state, 'failed');
  assert.match(errored.message, /未找到 java 命令/);
});

test('backend-manager: 就绪后子进程退出 → failed（退出码/信号）', async () => {
  const h = createHarness();
  await h.manager.start();
  assert.equal(h.manager.status.state, 'ready');
  h.children[0].exitNow(2, null);
  assert.equal(h.manager.status.state, 'failed');
  assert.match(h.manager.status.message, /后端进程已退出（退出码 2）/);
  assert.equal(h.manager.pid, null);

  const h2 = createHarness();
  await h2.manager.start();
  h2.children[0].exitNow(null, 'SIGTERM');
  assert.equal(h2.manager.status.state, 'failed');
  assert.match(h2.manager.status.message, /后端进程已退出（信号 SIGTERM）/);
});

test('backend-manager: retry 重新生成令牌、重启子进程并恢复 ready', async () => {
  const h = createHarness();
  h.existingPaths.delete(JAR);
  h.setTokenByte(0x11);
  const failed = await h.manager.start();
  assert.equal(failed.state, 'failed');
  const tokenAfterFail = h.manager.getToken();
  assert.equal(tokenAfterFail, '11'.repeat(32));

  // 模拟构建完成后重试
  h.existingPaths.add(JAR);
  h.setTokenByte(0x22);
  const ready = await h.manager.retry();
  assert.equal(ready.state, 'ready');
  assert.equal(h.manager.getToken(), '22'.repeat(32));
  assert.notEqual(h.manager.getToken(), tokenAfterFail);
  assert.equal(h.spawnCalls.length, 1);
  assert.equal(h.children.length, 1);
  assert.equal(h.spawnCalls[0].opts.env.BRIEFING_LOCAL_TOKEN, '22'.repeat(32));

  // 就绪状态下 retry：旧子进程被结束，新子进程带新令牌启动
  h.setTokenByte(0x33);
  const restarted = await h.manager.retry();
  assert.equal(restarted.state, 'ready');
  assert.equal(h.manager.getToken(), '33'.repeat(32));
  assert.equal(h.spawnCalls.length, 2);
  assert.equal(h.children.length, 2);
  assert.equal(h.children[0].killed, true);
  assert.equal(h.children[1].killed, false);
  assert.equal(h.spawnCalls[1].opts.env.BRIEFING_LOCAL_TOKEN, '33'.repeat(32));
  assert.equal(h.manager.status.state, 'ready');
});

test('backend-manager: 并发 start 复用同一启动过程', async () => {
  let healthResolve;
  let healthCalls = 0;
  const h = createHarness({
    healthCheck: () => {
      healthCalls += 1;
      return new Promise((resolve) => {
        healthResolve = resolve;
      });
    },
  });
  const p1 = h.manager.start();
  const p2 = h.manager.start();
  assert.equal(p1, p2);
  // 等待健康检查被调用
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(h.spawnCalls.length, 1);
  assert.equal(h.manager.status.state, 'starting');
  healthResolve(true);
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.state, 'ready');
  assert.equal(r2.state, 'ready');
  assert.equal(h.spawnCalls.length, 1);
  assert.equal(healthCalls, 1);
});

test('backend-manager: stop 会使进行中的启动失效', async () => {
  const h = createHarness({
    startupTimeoutMs: 5000,
    pollIntervalMs: 20,
    healthCheck: async () => false,
  });
  const startPromise = h.manager.start();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(h.manager.status.state, 'starting');
  await h.manager.stop();
  const result = await startPromise;
  assert.equal(result.state, 'stopped');
  assert.equal(h.manager.status.state, 'stopped');
  assert.equal(h.children[0].killed, true);
  assert.equal(h.manager.getToken(), null);
});

test('backend-manager: offline=false 时传递 BRIEFING_OFFLINE=false', async () => {
  const h = createHarness({ offline: false });
  await h.manager.start();
  assert.equal(h.spawnCalls[0].opts.env.BRIEFING_OFFLINE, 'false');
  await h.manager.stop();
});
