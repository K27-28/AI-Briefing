import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { ReminderManager, DEFAULT_INTERVAL_MS } = require('../lib/reminder-manager.js');

const flush = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTodo(id, text = '整理周报') {
  return {
    id,
    text,
    done: false,
    due_date: null,
    due_at: '2026-12-30T18:00:00.000+08:00',
    reminder_at: '2026-12-30T17:45:00.000+08:00',
  };
}

function createHarness(overrides = {}) {
  const calls = { list: 0, ack: [], notify: [] };
  const api = {
    listDueReminders: async () => {
      calls.list += 1;
      return { ok: true, data: [] };
    },
    ackReminder: async (id) => {
      calls.ack.push(id);
      return { ok: true, data: { id, acknowledged: true } };
    },
    ...(overrides.api || {}),
  };
  const notify =
    overrides.notify ||
    (async (todo) => {
      calls.notify.push(todo.id);
      return true;
    });
  const logs = [];
  const logger = overrides.logger || { warn: (message) => logs.push(String(message)) };
  const intervals = [];
  const cleared = [];
  const setIntervalFn =
    overrides.setIntervalFn ||
    ((fn, ms) => {
      const handle = { id: intervals.length + 1, fn, ms };
      intervals.push(handle);
      return handle;
    });
  const clearIntervalFn =
    overrides.clearIntervalFn ||
    ((handle) => {
      cleared.push(handle);
    });
  const manager = new ReminderManager({
    api,
    notify,
    logger,
    setIntervalFn,
    clearIntervalFn,
    ...(typeof overrides.onAcknowledged === 'function' ? { onAcknowledged: overrides.onAcknowledged } : {}),
    ...(overrides.intervalMs !== undefined ? { intervalMs: overrides.intervalMs } : {}),
  });
  return { manager, api, calls, logs, intervals, cleared };
}

test('reminder-manager: 到期提醒逐条通知并在 notify 为真时 ack', async () => {
  const todos = [makeTodo(1), makeTodo(2)];
  const { manager, calls, logs } = createHarness({
    api: {
      listDueReminders: async () => {
        calls.list += 1;
        return { ok: true, data: todos };
      },
    },
  });

  const result = await manager.poll();
  assert.equal(result, true);
  assert.equal(calls.list, 1);
  assert.deepEqual(calls.notify, [1, 2]);
  assert.deepEqual(calls.ack, [1, 2]);
  assert.deepEqual(logs, []);
  assert.equal(manager.polling, false);
});

test('reminder-manager: ack 成功后才触发 onAcknowledged 回调；回调抛错不影响后续提醒', async () => {
  const acknowledged = [];
  const { manager, calls, logs } = createHarness({
    api: {
      listDueReminders: async () => ({ ok: true, data: [makeTodo(1), makeTodo(2), makeTodo(3)] }),
      ackReminder: async (id) => {
        calls.ack.push(id);
        if (id === 2) return { ok: false, error: { code: 'INTERNAL_ERROR', message: 'ack failed' } };
        return { ok: true, data: { id, acknowledged: true } };
      },
    },
    onAcknowledged: (todo) => {
      acknowledged.push(todo.id);
      if (todo.id === 1) throw new Error('renderer event failed');
    },
  });

  assert.equal(await manager.poll(), true);
  assert.deepEqual(calls.ack, [1, 2, 3]);
  assert.deepEqual(acknowledged, [1, 3], '仅 ack 成功的提醒触发刷新回调');
  assert.equal(manager.polling, false);
  assert.ok(logs.some((line) => line.includes('界面通知失败')));
  assert.equal(logs.some((line) => line.includes('ack failed') || line.includes('renderer event failed')), false);
});

test('reminder-manager: notify 返回假值或抛错时不 ack，下次轮询重试', async () => {
  const todo = makeTodo(7);
  let attempt = 0;
  const ackCalls = [];
  const { manager } = createHarness({
    api: {
      listDueReminders: async () => ({ ok: true, data: [todo] }),
      ackReminder: async (id) => {
        ackCalls.push(id);
        return { ok: true, data: { id, acknowledged: true } };
      },
    },
    notify: async () => {
      attempt += 1;
      if (attempt === 1) return false;
      if (attempt === 2) throw new Error('notification failed');
      return true;
    },
  });

  await manager.poll();
  assert.deepEqual(ackCalls, []);
  await manager.poll();
  assert.deepEqual(ackCalls, []);
  await manager.poll();
  assert.deepEqual(ackCalls, [7]);
});

test('reminder-manager: ack 失败/抛错不崩溃，并继续处理后续提醒', async () => {
  const todos = [makeTodo(1), makeTodo(2)];
  const ackCalls = [];
  const { manager, logs } = createHarness({
    api: {
      listDueReminders: async () => ({ ok: true, data: todos }),
      ackReminder: async (id) => {
        ackCalls.push(id);
        if (id === 1) throw new Error('network token=should-not-log');
        if (id === 2) return { ok: false, error: { code: 'INTERNAL_ERROR', message: '秘密消息' } };
        return { ok: true, data: { id, acknowledged: true } };
      },
    },
  });

  const result = await manager.poll();
  assert.equal(result, true);
  assert.deepEqual(ackCalls, [1, 2]);
  assert.equal(manager.polling, false);
  assert.ok(logs.length >= 2);
  for (const line of logs) {
    assert.equal(line.includes('should-not-log'), false);
    assert.equal(line.includes('秘密消息'), false);
    assert.equal(line.includes('整理周报'), false);
  }
});

test('reminder-manager: API 错误、异常结果与空列表不抛出', async () => {
  let mode = 'error';
  const notifyCalls = [];
  const logs = [];
  const secretError = { code: 'UNAUTHORIZED', message: 'token=leak-me' };
  const { manager } = createHarness({
    api: {
      listDueReminders: async () => {
        if (mode === 'error') return { ok: false, error: secretError };
        if (mode === 'throw') throw new Error('boom token=leak-me');
        if (mode === 'invalid') return { ok: true, data: 'not-array' };
        if (mode === 'null') return null;
        return { ok: true, data: [] };
      },
    },
    notify: async (todo) => {
      notifyCalls.push(todo);
      return true;
    },
    logger: { warn: (message) => logs.push(String(message)) },
  });

  for (const next of ['error', 'throw', 'invalid', 'null', 'empty']) {
    mode = next;
    const result = await manager.poll();
    assert.equal(result, next === 'empty', `mode=${next}`);
    assert.equal(manager.polling, false);
  }
  assert.deepEqual(notifyCalls, []);
  for (const line of logs) {
    assert.equal(line.includes('leak-me'), false);
    assert.equal(line.includes('整理周报'), false);
  }
});

test('reminder-manager: poll 防重入（第一次未完成时忽略并发调用）', async () => {
  const gate = deferred();
  const todo = makeTodo(3);
  const calls = { list: 0, notify: 0, ack: 0 };
  const { manager } = createHarness({
    api: {
      listDueReminders: async () => {
        calls.list += 1;
        await gate.promise;
        return { ok: true, data: [todo] };
      },
      ackReminder: async () => {
        calls.ack += 1;
        return { ok: true, data: { id: 3, acknowledged: true } };
      },
    },
    notify: async () => {
      calls.notify += 1;
      return true;
    },
  });

  const first = manager.poll();
  assert.equal(manager.polling, true);
  const second = await manager.poll();
  assert.equal(second, false);
  assert.equal(calls.list, 1);
  gate.resolve();
  assert.equal(await first, true);
  assert.deepEqual(calls, { list: 1, notify: 1, ack: 1 });
  assert.equal(manager.polling, false);

  // 完成后可再次轮询
  await manager.poll();
  assert.equal(calls.list, 2);
});

test('reminder-manager: start 立即 poll 并启动定时器，重复 start 不重复', async () => {
  const { manager, calls, intervals } = createHarness({
    api: {
      listDueReminders: async () => {
        calls.list += 1;
        return { ok: true, data: [] };
      },
    },
  });

  assert.equal(manager.start(), true);
  assert.equal(calls.list, 1, 'start 应立即执行一次 poll');
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].ms, DEFAULT_INTERVAL_MS);
  assert.equal(intervals[0].ms, 20000);
  assert.equal(manager.started, true);

  assert.equal(manager.start(), false);
  await flush();
  assert.equal(calls.list, 1, '已启动时不应再次 poll');
  assert.equal(intervals.length, 1, '已启动时不应重复注册定时器');

  // 手动触发定时器回调会再次 poll
  intervals[0].fn();
  await flush();
  assert.equal(calls.list, 2);
  manager.stop();
});

test('reminder-manager: stop 清理定时器且可重新 start；默认 20s，可覆盖间隔', async () => {
  const { manager, calls, intervals, cleared } = createHarness({
    api: {
      listDueReminders: async () => {
        calls.list += 1;
        return { ok: true, data: [] };
      },
    },
  });
  assert.equal(DEFAULT_INTERVAL_MS, 20000);

  manager.start();
  const timer = intervals[0];
  assert.equal(intervals.length, 1);
  await flush();
  manager.stop();
  assert.deepEqual(cleared, [timer]);
  assert.equal(manager.timer, null);
  assert.equal(manager.started, false);

  // stop 幂等
  manager.stop();
  assert.equal(cleared.length, 1);

  // 重新启动可再次立即 poll 并注册定时器
  manager.start();
  assert.equal(calls.list, 2);
  assert.equal(intervals.length, 2);
  manager.stop();

  const custom = createHarness({ intervalMs: 5000 });
  custom.manager.start();
  assert.equal(custom.intervals[0].ms, 5000);
  custom.manager.stop();

  for (const bad of [0, -1, NaN, '1000', null, undefined]) {
    const managerBad = new ReminderManager({
      api: { listDueReminders: async () => ({ ok: true, data: [] }), ackReminder: async () => ({ ok: true }) },
      notify: () => true,
      intervalMs: bad,
      setIntervalFn: (fn, ms) => ({ fn, ms }),
      clearIntervalFn: () => {},
      logger: { warn: () => {} },
    });
    assert.equal(managerBad.intervalMs, 20000, `非法间隔 ${String(bad)} 应回退默认 20s`);
  }
});
