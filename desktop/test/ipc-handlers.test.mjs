import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  CHANNELS,
  NOTIFICATION_TITLE,
  NOTIFICATION_FALLBACK_BODY,
  registerIpcHandlers,
  buildReadyNotification,
  validateCreateTodoInput,
  validateTodoPatch,
  isValidDateString,
  isValidDueAtString,
} = require('../lib/ipc-handlers.js');

const INVOKE_CHANNELS = Object.values(CHANNELS).filter(
  (channel) =>
    channel !== CHANNELS.BACKEND_STATUS_EVENT &&
    channel !== CHANNELS.WINDOW_SHOWN_EVENT &&
    channel !== CHANNELS.TODO_REMINDER_ACKED_EVENT &&
    channel !== CHANNELS.VOICE_STATE_EVENT &&
    channel !== CHANNELS.SETTINGS_OPEN_EVENT &&
    channel !== CHANNELS.SETTINGS_CLOSE_EVENT,
);

function setup(overrides = {}) {
  const calls = {
    api: [],
    openExternal: [],
    notify: [],
    hideWindow: 0,
    retry: 0,
    openLogs: 0,
    getPreferences: 0,
    savePreferences: 0,
    recordClick: 0,
    voiceListen: 0,
    voiceFinish: 0,
    voiceCancel: 0,
    voiceState: [],
    settings: [],
  };
  const defaultApi = {
    getLatestBriefing: async (...args) => {
      calls.api.push(['getLatestBriefing', ...args]);
      return { ok: true, data: { briefing: null, is_stale: false, last_attempt: null } };
    },
    generateBriefing: async (...args) => {
      calls.api.push(['generateBriefing', ...args]);
      return { ok: true, data: { job_id: 42, status: 'queued' } };
    },
    getJob: async (...args) => {
      calls.api.push(['getJob', ...args]);
      return { ok: true, data: { id: args[0], status: 'running' } };
    },
    listTodos: async (...args) => {
      calls.api.push(['listTodos', ...args]);
      return { ok: true, data: [] };
    },
    createTodo: async (...args) => {
      calls.api.push(['createTodo', ...args]);
      return { ok: true, data: { id: 3, text: args[0] && args[0].text, done: false, due_date: null } };
    },
    updateTodo: async (...args) => {
      calls.api.push(['updateTodo', ...args]);
      return { ok: true, data: { id: args[0], ...args[1] } };
    },
    deleteTodo: async (...args) => {
      calls.api.push(['deleteTodo', ...args]);
      return { ok: true, data: { id: args[0], deleted: true } };
    },
  };

  const api = { ...defaultApi, ...(overrides.api || {}) };
  const backend = {
    status: { state: 'ready', message: '本地服务已就绪', seq: 3 },
    retry: async () => {
      calls.retry += 1;
      return { state: 'ready', message: '本地服务已就绪', seq: 7 };
    },
    ...(overrides.backend || {}),
  };

  const deps = {
    api,
    backend,
    openExternal: async (url) => {
      calls.openExternal.push(url);
      if (overrides.openExternalThrows) throw new Error('open failed');
    },
    showWindow: () => {},
    hideWindow: () => {
      calls.hideWindow += 1;
    },
    notify: async (note) => {
      calls.notify.push(note);
      if (overrides.notifyThrows) throw new Error('notify failed');
      return overrides.notifyResult !== undefined ? overrides.notifyResult : true;
    },
    openLogs: async () => {
      calls.openLogs += 1;
      if (overrides.openLogsThrows) throw new Error('open logs failed');
      return overrides.openLogsResult !== undefined ? overrides.openLogsResult : true;
    },
    getPreferences: () => {
      calls.getPreferences += 1;
      return {
        onboarded: false,
        topics: ['ai'],
        topicCatalog: [{ id: 'ai', label: 'AI 与大模型' }],
      };
    },
    savePreferences: (input) => {
      calls.savePreferences += 1;
      return { ok: true, data: { onboarded: true, topics: input.topics } };
    },
    recordNewsClick: (input) => {
      calls.recordClick += 1;
      return { ok: true, data: { recorded: Boolean(input && input.title) } };
    },
    voice:
      'voice' in overrides
        ? overrides.voice
        : {
            listen: async () => {
              calls.voiceListen += 1;
              return { ok: true, data: { text: '整理会议纪要', confidence: 0.8 } };
            },
            cancel: () => {
              calls.voiceCancel += 1;
              return overrides.voiceCancelResult !== undefined ? overrides.voiceCancelResult : true;
            },
            finish: () => {
              calls.voiceFinish += 1;
              return overrides.voiceFinishResult !== undefined ? overrides.voiceFinishResult : true;
            },
          },
    notifyVoiceState: (state) => {
      calls.voiceState.push(state);
      if (overrides.notifyVoiceStateThrows) throw new Error('SECRET_VOICE_STATE');
    },
    settings:
      'settings' in overrides
        ? overrides.settings
        : {
            getView: async () => {
              calls.settings.push(['getView']);
              return { ok: true, data: { preferences: { topics: ['ai'] }, clickStats: { count: 0 }, ai: {} } };
            },
            save: async (input) => {
              calls.settings.push(['save', input]);
              return { ok: true, data: { saved: true } };
            },
            testAiConnection: async (input) => {
              calls.settings.push(['testAiConnection', input]);
              return { ok: true, data: { latencyMs: 12, model: 'deepseek-chat', httpStatus: 200 } };
            },
            clearClickHistory: async () => {
              calls.settings.push(['clearClickHistory']);
              return { ok: true, data: { clickStats: { count: 0, bytes: 0, lastAt: null, exists: false } } };
            },
            setPanelOpen: async (open) => {
              calls.settings.push(['setPanelOpen', open]);
              if (overrides.setPanelOpenThrows) throw new Error('SECRET_SETTINGS_ERROR');
              return { ok: true, data: { open } };
            },
          },
    isTrusted:
      overrides.isTrusted ||
      ((event) => Boolean(event && event.sender === 'trusted')),
  };

  const ipcMain = {
    handlers: new Map(),
    handle(channel, listener) {
      this.handlers.set(channel, listener);
    },
  };
  registerIpcHandlers(ipcMain, deps);
  const invoke = (channel, ...args) => ipcMain.handlers.get(channel)({ sender: 'trusted' }, ...args);
  const invokeRaw = (channel, event, ...args) => ipcMain.handlers.get(channel)(event, ...args);
  return { calls, ipcMain, deps, invoke, invokeRaw };
}

test('ipc: 注册全部业务通道，且不含事件推送通道', () => {
  const { ipcMain } = setup();
  const registered = [...ipcMain.handlers.keys()].sort();
  assert.equal(registered.length, 24);
  assert.deepEqual(registered, [...INVOKE_CHANNELS].sort());
  assert.ok(registered.includes(CHANNELS.OPEN_LOGS));
  assert.equal(CHANNELS.OPEN_LOGS, 'app:openLogs');
  assert.ok(registered.includes(CHANNELS.VOICE_START));
  assert.ok(registered.includes(CHANNELS.VOICE_FINISH));
  assert.ok(registered.includes(CHANNELS.VOICE_CANCEL));
  assert.equal(CHANNELS.VOICE_START, 'voice:start');
  assert.equal(CHANNELS.VOICE_FINISH, 'voice:finish');
  assert.equal(CHANNELS.VOICE_CANCEL, 'voice:cancel');
  assert.equal(registered.includes(CHANNELS.BACKEND_STATUS_EVENT), false);
  assert.equal(registered.includes(CHANNELS.WINDOW_SHOWN_EVENT), false);
});

test('ipc: 简报与任务通道透传 ApiClient 结果', async () => {
  const { calls, invoke } = setup();
  assert.deepEqual(await invoke(CHANNELS.LATEST), {
    ok: true,
    data: { briefing: null, is_stale: false, last_attempt: null },
  });
  assert.deepEqual(await invoke(CHANNELS.GENERATE), { ok: true, data: { job_id: 42, status: 'queued' } });
  assert.deepEqual(await invoke(CHANNELS.JOB, 42), { ok: true, data: { id: 42, status: 'running' } });
  assert.deepEqual(await invoke(CHANNELS.TODOS_LIST), { ok: true, data: [] });

  assert.deepEqual(calls.api, [
    ['getLatestBriefing'],
    ['generateBriefing'],
    ['getJob', 42],
    ['listTodos'],
  ]);
});

test('ipc: 受保护通道拒绝来自未知页面的调用', async () => {
  const { calls, invokeRaw } = setup();
  for (const channel of INVOKE_CHANNELS) {
    const foreign = await invokeRaw(channel, { sender: 'evil-webview' });
    assert.deepEqual(foreign, {
      ok: false,
      error: { code: 'FORBIDDEN', message: '拒绝来自未知页面的请求' },
    });
    const missing = await invokeRaw(channel, undefined);
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, 'FORBIDDEN');
  }
  assert.equal(calls.api.length, 0);
  assert.equal(calls.openExternal.length, 0);
  assert.equal(calls.notify.length, 0);
  assert.equal(calls.hideWindow, 0);
  assert.equal(calls.retry, 0);
  assert.equal(calls.openLogs, 0);
  assert.equal(calls.voiceListen, 0);
  assert.equal(calls.voiceCancel, 0);

  // isTrusted 自身抛错时同样拒绝
  const throwing = setup({
    isTrusted: () => {
      throw new Error('boom');
    },
  });
  const rejected = await throwing.invokeRaw(CHANNELS.LATEST, { sender: 'trusted' });
  assert.equal(rejected.error.code, 'FORBIDDEN');
});

test('ipc: 待办创建校验（非空、字段白名单、日期合法）', async () => {
  const { calls, invoke } = setup();

  assert.deepEqual(await invoke(CHANNELS.TODOS_CREATE, { text: '  写周报  ' }), {
    ok: true,
    data: { id: 3, text: '写周报', done: false, due_date: null },
  });
  assert.deepEqual(calls.api.at(-1), ['createTodo', { text: '写周报' }]);
  assert.equal('due_date' in calls.api.at(-1)[1], false);

  await invoke(CHANNELS.TODOS_CREATE, { text: '带日期', due_date: '2026-12-29' });
  assert.deepEqual(calls.api.at(-1), ['createTodo', { text: '带日期', due_date: '2026-12-29' }]);

  await invoke(CHANNELS.TODOS_CREATE, { text: '清除日期', due_date: null });
  assert.deepEqual(calls.api.at(-1), ['createTodo', { text: '清除日期', due_date: null }]);

  await invoke(CHANNELS.TODOS_CREATE, {
    text: '限时待办',
    due_at: '2026-12-30T18:00:00.000+08:00',
  });
  assert.deepEqual(calls.api.at(-1), [
    'createTodo',
    { text: '限时待办', due_at: '2026-12-30T18:00:00.000+08:00' },
  ]);

  await invoke(CHANNELS.TODOS_CREATE, { text: '无截止时间', due_at: null });
  assert.deepEqual(calls.api.at(-1), ['createTodo', { text: '无截止时间', due_at: null }]);

  const before = calls.api.length;
  const invalidInputs = [
    undefined,
    null,
    '写周报',
    [],
    {},
    { text: '' },
    { text: '   ' },
    { text: 123 },
    { text: 'ok', done: false },
    { text: 'ok', done: true },
    { text: 'ok', extra: 1 },
    { text: 'ok', due_date: '2026-02-31' },
    { text: 'ok', due_date: '2026-13-01' },
    { text: 'ok', due_date: '2026/12/29' },
    { text: 'ok', due_date: 20261229 },
    { text: 'ok', due_date: '2026-12-29T00:00:00+08:00' },
    { text: 'ok', due_date: '' },
    { text: 'ok', due_at: '2026-12-30T18:00:00+09:00' },
    { text: 'ok', due_at: '2026-12-30T18:00:00Z' },
    { text: 'ok', due_at: '2026-12-30 18:00:00+08:00' },
    { text: 'ok', due_at: '2026-12-30T18:00+08:00' },
    { text: 'ok', due_at: '2026-02-30T18:00:00+08:00' },
    { text: 'ok', due_at: '2026-12-30T24:00:00+08:00' },
    { text: 'ok', due_at: '2026-12-30T18:60:00+08:00' },
    { text: 'ok', due_at: '2026-12-30T18:00:60+08:00' },
    { text: 'ok', due_at: '2026-12-30T18:00:00.abc+08:00' },
    { text: 'ok', due_at: '' },
    { text: 'ok', due_at: 20261230 },
    { text: 'ok', due_date: null, due_at: null },
    { text: 'ok', due_date: '2026-12-30', due_at: '2026-12-30T18:00:00+08:00' },
    { text: 'ok', reminder_mode: null },
    { text: 'ok', reminder_lead_minutes: -1 },
    { text: 'ok', reminder_lead_minutes: 1441 },
    { text: 'ok', reminder_lead_minutes: 1.5 },
    { text: 'ok', reminder_lead_minutes: '30' },
    { text: 'ok', reminder_interval_minutes: 14 },
    { text: 'ok', reminder_interval_minutes: 1441 },
  ];
  for (const input of invalidInputs) {
    const res = await invoke(CHANNELS.TODOS_CREATE, input);
    assert.equal(res.ok, false, `应拒绝 ${JSON.stringify(input)}`);
    assert.equal(res.error.code, 'INVALID_REQUEST');
  }
  assert.equal(calls.api.length, before, '非法输入不得触达后端');
});

test('ipc: 待办创建允许显式 null 提醒字段并原样透传', async () => {
  const { calls, invoke } = setup();

  const due = await invoke(CHANNELS.TODOS_CREATE, {
    text: '显式 null 提前提醒',
    due_at: '2026-12-30T18:00:00.000+08:00',
    reminder_mode: 'due',
    reminder_lead_minutes: null,
  });
  assert.equal(due.ok, true);
  assert.deepEqual(calls.api.at(-1), [
    'createTodo',
    {
      text: '显式 null 提前提醒',
      due_at: '2026-12-30T18:00:00.000+08:00',
      reminder_mode: 'due',
      reminder_lead_minutes: null,
    },
  ]);

  const interval = await invoke(CHANNELS.TODOS_CREATE, {
    text: '显式 null 间隔提醒',
    reminder_mode: 'interval',
    reminder_interval_minutes: null,
  });
  assert.equal(interval.ok, true);
  assert.deepEqual(calls.api.at(-1), [
    'createTodo',
    {
      text: '显式 null 间隔提醒',
      reminder_mode: 'interval',
      reminder_interval_minutes: null,
    },
  ]);

  const bothNull = await invoke(CHANNELS.TODOS_CREATE, {
    text: '两个 null 等价省略',
    reminder_lead_minutes: null,
    reminder_interval_minutes: null,
  });
  assert.equal(bothNull.ok, true);
  assert.deepEqual(calls.api.at(-1), [
    'createTodo',
    {
      text: '两个 null 等价省略',
      reminder_lead_minutes: null,
      reminder_interval_minutes: null,
    },
  ]);
});

test('ipc: 待办更新校验（ID、空补丁、字段类型与白名单）', async () => {
  const { calls, invoke } = setup();

  assert.deepEqual(await invoke(CHANNELS.TODOS_UPDATE, 5, { done: true }), {
    ok: true,
    data: { id: 5, done: true },
  });
  assert.deepEqual(calls.api.at(-1), ['updateTodo', 5, { done: true }]);

  await invoke(CHANNELS.TODOS_UPDATE, 5, { text: '  新标题  ' });
  assert.deepEqual(calls.api.at(-1), ['updateTodo', 5, { text: '新标题' }]);

  await invoke(CHANNELS.TODOS_UPDATE, 5, { due_date: null });
  assert.deepEqual(calls.api.at(-1), ['updateTodo', 5, { due_date: null }]);

  await invoke(CHANNELS.TODOS_UPDATE, 5, { text: '全部', done: false, due_date: '2026-12-30' });
  assert.deepEqual(calls.api.at(-1), ['updateTodo', 5, { text: '全部', done: false, due_date: '2026-12-30' }]);

  await invoke(CHANNELS.TODOS_UPDATE, 5, { due_at: '2026-12-30T18:00:00+08:00' });
  assert.deepEqual(calls.api.at(-1), ['updateTodo', 5, { due_at: '2026-12-30T18:00:00+08:00' }]);

  await invoke(CHANNELS.TODOS_UPDATE, 5, { due_at: '2026-12-30T18:00:00.123456789+08:00' });
  assert.deepEqual(calls.api.at(-1), [
    'updateTodo',
    5,
    { due_at: '2026-12-30T18:00:00.123456789+08:00' },
  ]);

  await invoke(CHANNELS.TODOS_UPDATE, 5, { due_at: null });
  assert.deepEqual(calls.api.at(-1), ['updateTodo', 5, { due_at: null }]);

  await invoke(CHANNELS.TODOS_UPDATE, 5, { text: '改内容并清空时间', due_at: null });
  assert.deepEqual(calls.api.at(-1), ['updateTodo', 5, { text: '改内容并清空时间', due_at: null }]);

  const before = calls.api.length;
  for (const badId of [0, -1, 1.5, '5', null, undefined, NaN]) {
    const res = await invoke(CHANNELS.TODOS_UPDATE, badId, { done: true });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'INVALID_REQUEST');
  }
  for (const badPatch of [
    undefined,
    null,
    [],
    'done',
    {},
    { unknown: 1 },
    { text: '' },
    { text: '   ' },
    { text: 5 },
    { text: null },
    { done: 'true' },
    { done: 1 },
    { done: null },
    { due_date: '2026-02-30' },
    { due_date: 'tomorrow' },
    { due_date: 123 },
    { text: 'ok', extra: true },
    { due_date: null, unknown: 1 },
    { due_at: '2026-12-30T18:00:00' },
    { due_at: '2026-12-30T18:00:00+00:00' },
    { due_at: '2026-12-30T18:00:00+08:00 ' },
    { due_at: '2026-12-30T18:00:00.123+0800' },
    { due_at: '2026-12-30T18:00:00.1234567890+08:00' },
    { due_at: 20261230 },
    { due_at: null, due_date: null },
    { due_at: '2026-12-30T18:00:00+08:00', due_date: null },
    { text: 'ok', due_at: '2026-12-30T18:00:00+08:00', due_date: '2026-12-30' },
  ]) {
    const res = await invoke(CHANNELS.TODOS_UPDATE, 5, badPatch);
    assert.equal(res.ok, false, `应拒绝补丁 ${JSON.stringify(badPatch)}`);
    assert.equal(res.error.code, 'INVALID_REQUEST');
  }
  assert.equal(calls.api.length, before, '非法更新不得触达后端');
});

test('ipc: 待办删除校验 ID', async () => {
  const { calls, invoke } = setup();
  assert.deepEqual(await invoke(CHANNELS.TODOS_DELETE, 9), { ok: true, data: { id: 9, deleted: true } });
  assert.deepEqual(calls.api.at(-1), ['deleteTodo', 9]);
  const before = calls.api.length;
  for (const badId of [0, -3, 2.5, '9', null, undefined]) {
    const res = await invoke(CHANNELS.TODOS_DELETE, badId);
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'INVALID_REQUEST');
  }
  assert.equal(calls.api.length, before);
});

test('ipc: 外链只放行 http/https，其他协议返回失败且不调用系统打开', async () => {
  const { calls, invoke } = setup();
  const blocked = [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'file:///C:/Windows/System32/calc.exe',
    'ms-msdt:/id PCWDiagnostic',
    'data:text/html,<h1>x</h1>',
    'mailto:a@b.com',
    'ftp://example.com/x',
    'vbscript:msgbox(1)',
    'about:blank',
    'chrome://settings',
    '\\\\server\\share\\file',
    '',
    '   ',
    null,
    undefined,
    123,
    {},
  ];
  for (const url of blocked) {
    const res = await invoke(CHANNELS.OPEN_EXTERNAL, url);
    assert.deepEqual(
      res,
      { ok: false, error: { code: 'INVALID_URL', message: '出于安全考虑，仅支持打开 http 或 https 链接' } },
      `应拒绝 ${String(url)}`,
    );
  }
  assert.equal(calls.openExternal.length, 0);

  const okHttps = await invoke(CHANNELS.OPEN_EXTERNAL, 'https://example.com/news/desktop-notes');
  assert.deepEqual(okHttps, { ok: true, data: { opened: true } });
  const okHttp = await invoke(CHANNELS.OPEN_EXTERNAL, '  HTTP://EXAMPLE.COM/Path?q=1  ');
  assert.deepEqual(okHttp, { ok: true, data: { opened: true } });
  assert.deepEqual(calls.openExternal, ['https://example.com/news/desktop-notes', 'http://example.com/Path?q=1']);
});

test('ipc: shell.openExternal 异常时返回 OPEN_FAILED', async () => {
  const { invoke } = setup({ openExternalThrows: true });
  const res = await invoke(CHANNELS.OPEN_EXTERNAL, 'https://example.com/');
  assert.deepEqual(res, { ok: false, error: { code: 'OPEN_FAILED', message: '无法打开链接' } });
});

test('ipc: 系统通知标题固定为“简报已更新”，正文简短且无 headline 时有兜底', async () => {
  const { calls, invoke } = setup();
  assert.equal(NOTIFICATION_TITLE, '简报已更新');
  assert.equal(NOTIFICATION_FALLBACK_BODY, '最新简报已生成，点击查看。');

  const plain = await invoke(CHANNELS.NOTIFY_READY, undefined);
  assert.deepEqual(plain, { ok: true, data: { shown: true } });
  assert.deepEqual(calls.notify.at(-1), {
    title: '简报已更新',
    body: '最新简报已生成，点击查看。',
  });

  await invoke(CHANNELS.NOTIFY_READY, { headline: '  早报：开源工具与\n AI 应用迎来更新  ' });
  assert.deepEqual(calls.notify.at(-1), {
    title: '简报已更新',
    body: '最新简报：早报：开源工具与 AI 应用迎来更新',
  });

  await invoke(CHANNELS.NOTIFY_READY, { headline: 123 });
  assert.equal(calls.notify.at(-1).body, NOTIFICATION_FALLBACK_BODY);

  const longHeadline = '长'.repeat(100);
  const built = buildReadyNotification({ headline: longHeadline });
  assert.equal(built.title, '简报已更新');
  assert.ok(built.body.startsWith('最新简报：'));
  assert.ok(built.body.endsWith('…'));
  assert.ok(built.body.length <= '最新简报：'.length + 61);

  const hidden = setup({ notifyResult: false });
  assert.deepEqual(await hidden.invoke(CHANNELS.NOTIFY_READY, { headline: 'x' }), {
    ok: true,
    data: { shown: false },
  });

  const failing = setup({ notifyThrows: true });
  const failed = await failing.invoke(CHANNELS.NOTIFY_READY, { headline: 'x' });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'INTERNAL_ERROR');
});

test('ipc: 后端状态、重试与隐藏窗口通道', async () => {
  const { calls, invoke } = setup();
  assert.deepEqual(await invoke(CHANNELS.BACKEND_STATUS), {
    ok: true,
    data: { state: 'ready', message: '本地服务已就绪', seq: 3 },
  });
  assert.deepEqual(await invoke(CHANNELS.RETRY_BACKEND), {
    ok: true,
    data: { state: 'ready', message: '本地服务已就绪', seq: 7 },
  });
  assert.equal(calls.retry, 1);
  assert.deepEqual(await invoke(CHANNELS.HIDE_WINDOW), { ok: true, data: { hidden: true } });
  assert.equal(calls.hideWindow, 1);
});

test('ipc: 本地内容偏好与点击记录通道', async () => {
  const { calls, invoke } = setup();
  assert.deepEqual(await invoke(CHANNELS.PREFERENCES_GET), {
    ok: true,
    data: {
      onboarded: false,
      topics: ['ai'],
      topicCatalog: [{ id: 'ai', label: 'AI 与大模型' }],
    },
  });
  assert.deepEqual(await invoke(CHANNELS.PREFERENCES_SET, { topics: ['ai', 'dev'] }), {
    ok: true,
    data: { onboarded: true, topics: ['ai', 'dev'] },
  });
  assert.deepEqual(await invoke(CHANNELS.RECORD_NEWS_CLICK, { title: '标题' }), {
    ok: true,
    data: { recorded: true },
  });
  assert.equal(calls.getPreferences, 1);
  assert.equal(calls.savePreferences, 1);
  assert.equal(calls.recordClick, 1);
});

test('ipc: openLogs 只调用主进程日志能力，失败统一为 LOG_OPEN_FAILED', async () => {
  const okCase = setup();
  assert.deepEqual(await okCase.invoke(CHANNELS.OPEN_LOGS), { ok: true, data: { opened: true } });
  assert.equal(okCase.calls.openLogs, 1);

  const throwing = setup({ openLogsThrows: true });
  assert.deepEqual(await throwing.invoke(CHANNELS.OPEN_LOGS), {
    ok: false,
    error: { code: 'LOG_OPEN_FAILED', message: '无法打开日志文件' },
  });
  assert.equal(throwing.calls.openLogs, 1);

  const falsy = setup({ openLogsResult: false });
  assert.deepEqual(await falsy.invoke(CHANNELS.OPEN_LOGS), {
    ok: false,
    error: { code: 'LOG_OPEN_FAILED', message: '无法打开日志文件' },
  });

  // 未受信任来源被拦截，不会触发主进程打开日志
  const forbidden = await throwing.invokeRaw(CHANNELS.OPEN_LOGS, { sender: 'evil' });
  assert.deepEqual(forbidden, {
    ok: false,
    error: { code: 'FORBIDDEN', message: '拒绝来自未知页面的请求' },
  });
  assert.equal(throwing.calls.openLogs, 1);

  // 未注入能力时安全失败
  const base = setup();
  const ipcMain = {
    handlers: new Map(),
    handle(channel, listener) {
      this.handlers.set(channel, listener);
    },
  };
  registerIpcHandlers(ipcMain, { ...base.deps, openLogs: undefined });
  const res = await ipcMain.handlers.get(CHANNELS.OPEN_LOGS)({ sender: 'trusted' });
  assert.deepEqual(res, { ok: false, error: { code: 'LOG_OPEN_FAILED', message: '无法打开日志文件' } });
});

test('ipc: 语音键入通道返回统一包络，取消结果布尔归一化，缺失/异常能力安全失败', async () => {
  {
    const { calls, invoke } = setup();
    assert.deepEqual(await invoke(CHANNELS.VOICE_START), {
      ok: true,
      data: { text: '整理会议纪要', confidence: 0.8 },
    });
    assert.equal(calls.voiceListen, 1);
    assert.deepEqual(await invoke(CHANNELS.VOICE_FINISH), { ok: true, data: { finished: true } });
    assert.equal(calls.voiceFinish, 1);
    assert.deepEqual(await invoke(CHANNELS.VOICE_CANCEL), { ok: true, data: { cancelled: true } });
    assert.equal(calls.voiceCancel, 1);

    const notCancelled = setup({ voiceCancelResult: false });
    assert.deepEqual(await notCancelled.invoke(CHANNELS.VOICE_CANCEL), { ok: true, data: { cancelled: false } });
    const notFinished = setup({ voiceFinishResult: false });
    assert.deepEqual(await notFinished.invoke(CHANNELS.VOICE_FINISH), { ok: true, data: { finished: false } });
  }
  {
    const { invoke } = setup({
      voice: {
        listen: async () => ({ ok: false, error: { code: 'VOICE_NO_SPEECH', message: '没有听到清楚的内容，请重试' } }),
        cancel: () => true,
      },
    });
    assert.deepEqual(await invoke(CHANNELS.VOICE_START), {
      ok: false,
      error: { code: 'VOICE_NO_SPEECH', message: '没有听到清楚的内容，请重试' },
    });
  }
  {
    const { invoke } = setup({
      voice: {
        listen: async () => ({ ok: false, error: { code: '', message: '' } }),
        cancel: () => true,
      },
    });
    assert.deepEqual(await invoke(CHANNELS.VOICE_START), {
      ok: false,
      error: { code: 'VOICE_FAILED', message: '语音识别失败，请重试或手动输入' },
    });
  }
  {
    const { invoke } = setup({ voice: null });
    assert.deepEqual(await invoke(CHANNELS.VOICE_START), {
      ok: false,
      error: { code: 'VOICE_UNAVAILABLE', message: '语音输入暂不可用，请稍后重试或手动输入' },
    });
    assert.deepEqual(await invoke(CHANNELS.VOICE_CANCEL), { ok: true, data: { cancelled: false } });
    assert.deepEqual(await invoke(CHANNELS.VOICE_FINISH), { ok: true, data: { finished: false } });
  }
  {
    const { invoke } = setup({
      voice: {
        listen: async () => {
          throw new Error('SECRET_VOICE_ERROR');
        },
        cancel: () => {
          throw new Error('SECRET_CANCEL_ERROR');
        },
      },
    });
    const failed = await invoke(CHANNELS.VOICE_START);
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, 'INTERNAL_ERROR');
    assert.equal(JSON.stringify(failed).includes('SECRET'), false);
    assert.deepEqual(await invoke(CHANNELS.VOICE_CANCEL), { ok: true, data: { cancelled: false } });
  }
  {
    // 语音管理器在真正开始录音时通过 onReady 通知，IPC 只推送固定 'listening' 状态
    const { calls, invoke } = setup({
      voice: {
        listen: async (options) => {
          assert.equal(typeof options.onReady, 'function');
          options.onReady();
          return { ok: true, data: { text: '明天交周报' } };
        },
        cancel: () => true,
      },
    });
    assert.deepEqual(await invoke(CHANNELS.VOICE_START), { ok: true, data: { text: '明天交周报' } });
    assert.deepEqual(calls.voiceState, ['listening']);
    assert.equal(CHANNELS.VOICE_STATE_EVENT, 'voice:state');

    // 状态推送抛错不影响识别结果
    const throwing = setup({
      notifyVoiceStateThrows: true,
      voice: {
        listen: async (options) => {
          options.onReady();
          return { ok: true, data: { text: '买牛奶' } };
        },
        cancel: () => true,
      },
    });
    assert.deepEqual(await throwing.invoke(CHANNELS.VOICE_START), { ok: true, data: { text: '买牛奶' } });
    assert.deepEqual(throwing.calls.voiceState, ['listening']);
  }
});

test('ipc: 设置页通道透传统一包络，缺失/异常服务安全失败且来源校验生效', async () => {
  {
    const { calls, invoke } = setup();
    assert.equal(CHANNELS.SETTINGS_GET, 'settings:get');
    assert.equal(CHANNELS.SETTINGS_SAVE, 'settings:save');
    assert.equal(CHANNELS.SETTINGS_TEST_AI, 'settings:testAiConnection');
    assert.equal(CHANNELS.SETTINGS_CLEAR_CLICK_HISTORY, 'settings:clearClickHistory');
    assert.equal(CHANNELS.SETTINGS_SET_PANEL_OPEN, 'settings:setPanelOpen');
    assert.equal(CHANNELS.SETTINGS_OPEN_EVENT, 'settings:open');
    assert.equal(CHANNELS.SETTINGS_CLOSE_EVENT, 'settings:close');

    const payload = { preferences: { topics: ['ai'], clickPersonalization: true }, ai: { enabled: true } };
    assert.deepEqual(await invoke(CHANNELS.SETTINGS_GET), {
      ok: true,
      data: { preferences: { topics: ['ai'] }, clickStats: { count: 0 }, ai: {} },
    });
    assert.deepEqual(await invoke(CHANNELS.SETTINGS_SAVE, payload), { ok: true, data: { saved: true } });
    assert.deepEqual(await invoke(CHANNELS.SETTINGS_TEST_AI, { baseUrl: 'https://api.deepseek.com' }), {
      ok: true,
      data: { latencyMs: 12, model: 'deepseek-chat', httpStatus: 200 },
    });
    assert.deepEqual(await invoke(CHANNELS.SETTINGS_CLEAR_CLICK_HISTORY), {
      ok: true,
      data: { clickStats: { count: 0, bytes: 0, lastAt: null, exists: false } },
    });
    assert.deepEqual(await invoke(CHANNELS.SETTINGS_SET_PANEL_OPEN, true), { ok: true, data: { open: true } });
    assert.deepEqual(calls.settings, [
      ['getView'],
      ['save', payload],
      ['testAiConnection', { baseUrl: 'https://api.deepseek.com' }],
      ['clearClickHistory'],
      ['setPanelOpen', true],
    ]);
  }
  {
    // 未经信任的来源被拒绝，不触发服务方法
    const { calls, invokeRaw } = setup();
    const forbidden = await invokeRaw(CHANNELS.SETTINGS_SAVE, { sender: 'evil' }, {});
    assert.equal(forbidden.ok, false);
    assert.equal(forbidden.error.code, 'FORBIDDEN');
    assert.deepEqual(calls.settings, []);
  }
  {
    // 未注入或缺少方法时返回固定 SETTINGS_UNAVAILABLE
    const { invoke } = setup({ settings: null });
    for (const channel of [
      CHANNELS.SETTINGS_GET,
      CHANNELS.SETTINGS_SAVE,
      CHANNELS.SETTINGS_TEST_AI,
      CHANNELS.SETTINGS_CLEAR_CLICK_HISTORY,
      CHANNELS.SETTINGS_SET_PANEL_OPEN,
    ]) {
      const res = await invoke(channel, {});
      assert.deepEqual(res, { ok: false, error: { code: 'SETTINGS_UNAVAILABLE', message: '设置暂不可用' } });
    }
    const partial = setup({ settings: { getView: async () => ({ ok: true, data: { ok: 1 } }) } });
    assert.deepEqual(await partial.invoke(CHANNELS.SETTINGS_SAVE, {}), {
      ok: false,
      error: { code: 'SETTINGS_UNAVAILABLE', message: '设置暂不可用' },
    });
  }
  {
    // 服务抛错/返回非法结构时固定脱敏 INTERNAL_ERROR；合法错误包络原样保留
    const throwing = setup({
      setPanelOpenThrows: true,
      voice: null,
    });
    assert.deepEqual(await throwing.invoke(CHANNELS.SETTINGS_SET_PANEL_OPEN, true), {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: '操作失败，请稍后重试' },
    });
    const custom = setup({
      settings: {
        save: async () => ({ ok: false, error: { code: 'GENERATION_IN_PROGRESS', message: '正在生成简报，请稍后再保存 AI 设置' } }),
        getView: async () => ({ ok: false, error: { code: '', message: '' } }),
      },
    });
    assert.deepEqual(await custom.invoke(CHANNELS.SETTINGS_SAVE, {}), {
      ok: false,
      error: { code: 'GENERATION_IN_PROGRESS', message: '正在生成简报，请稍后再保存 AI 设置' },
    });
    assert.deepEqual(await custom.invoke(CHANNELS.SETTINGS_GET), {
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: '操作失败，请稍后重试' },
    });
  }
});

test('ipc: 处理函数抛错或返回非法结构时兜底为 INTERNAL_ERROR', async () => {
  const throwing = setup({
    api: {
      listTodos: async () => {
        throw new Error('unexpected');
      },
      getLatestBriefing: async () => undefined,
      generateBriefing: async () => ({ ok: true }),
      getJob: async () => ({ ok: false, error: { code: '' } }),
      updateTodo: async () => ({ ok: false, error: { code: 'GENERATION_IN_PROGRESS', message: '冲突' } }),
    },
  });
  assert.equal((await throwing.invoke(CHANNELS.TODOS_LIST)).error.code, 'INTERNAL_ERROR');
  assert.equal((await throwing.invoke(CHANNELS.LATEST)).error.code, 'INTERNAL_ERROR');
  assert.deepEqual(await throwing.invoke(CHANNELS.GENERATE), { ok: true, data: null });
  assert.equal((await throwing.invoke(CHANNELS.JOB, 1)).error.code, 'INTERNAL_ERROR');
  assert.deepEqual(await throwing.invoke(CHANNELS.TODOS_UPDATE, 1, { done: true }), {
    ok: false,
    error: { code: 'GENERATION_IN_PROGRESS', message: '冲突' },
  });
});

test('ipc: 校验辅助函数', () => {
  assert.equal(isValidDateString('2026-12-29'), true);
  assert.equal(isValidDateString('2024-02-29'), true);
  assert.equal(isValidDateString('2026-02-29'), false);
  assert.equal(isValidDateString('2026-02-31'), false);
  assert.equal(isValidDateString('2026-00-10'), false);
  assert.equal(isValidDateString('2026-12-00'), false);
  assert.equal(isValidDateString('2026-12-32'), false);
  assert.equal(isValidDateString('2026-1-1'), false);
  assert.equal(isValidDateString('0000-01-01'), false);
  assert.equal(isValidDateString(20261229), false);
  assert.equal(isValidDateString(null), false);

  assert.equal(isValidDueAtString('2026-12-30T18:00:00+08:00'), true);
  assert.equal(isValidDueAtString('2026-12-30T18:00:00.000+08:00'), true);
  assert.equal(isValidDueAtString('2026-12-30T23:59:59.123456789+08:00'), true);
  assert.equal(isValidDueAtString('2026-12-30T23:59:59.1234567890+08:00'), false);
  assert.equal(isValidDueAtString('2024-02-29T00:00:00+08:00'), true);
  assert.equal(isValidDueAtString('2026-02-29T00:00:00+08:00'), false);
  assert.equal(isValidDueAtString('2026-12-30T24:00:00+08:00'), false);
  assert.equal(isValidDueAtString('2026-12-30T18:00:60+08:00'), false);
  assert.equal(isValidDueAtString('2026-12-30T18:00:00+08:00\n'), false);
  assert.equal(isValidDueAtString('2026-12-30T18:00:00z'), false);
  assert.equal(isValidDueAtString(null), false);

  assert.equal(Boolean(validateCreateTodoInput({ text: '  x ' }).value), true);
  assert.equal(validateCreateTodoInput({ text: '  x ' }).value.text, 'x');
  assert.equal(
    validateCreateTodoInput({ text: 'x', due_at: '2026-12-30T18:00:00+08:00' }).value.due_at,
    '2026-12-30T18:00:00+08:00',
  );
  assert.equal(Boolean(validateTodoPatch({ done: true }).value), true);
  assert.equal(validateTodoPatch({ due_date: null }).value.due_date, null);
  assert.equal(validateTodoPatch({ due_at: null }).value.due_at, null);
  assert.equal(validateTodoPatch({ due_at: null, due_date: null }).error.error.code, 'INVALID_REQUEST');
  assert.equal(Boolean(validateTodoPatch({}).error), true);
  const reminderCreate = validateCreateTodoInput({
    text: '预约体检',
    reminder_mode: 'interval',
    reminder_interval_minutes: 240,
  });
  assert.equal(reminderCreate.value.reminder_mode, 'interval');
  assert.equal(reminderCreate.value.reminder_interval_minutes, 240);
  assert.equal(Boolean(validateCreateTodoInput({ text: 'x', reminder_mode: 'sometimes' }).error), true);
  assert.equal(Boolean(validateCreateTodoInput({ text: 'x', reminder_interval_minutes: 10 }).error), true);
  assert.equal(validateTodoPatch({ reminder_snooze_minutes: 10 }).value.reminder_snooze_minutes, 10);
  assert.equal(Boolean(validateTodoPatch({ reminder_snooze_minutes: 0 }).error), true);
});
