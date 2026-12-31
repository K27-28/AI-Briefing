'use strict';

/**
 * IPC 通道定义与处理函数（与 Electron 解耦，便于 Node 单测）。
 *
 * 所有通道统一返回 { ok: true, data } 或 { ok: false, error: { code, message } }。
 * 渲染进程只通过 preload 暴露的有限方法访问这里；main.js 负责注入 Electron 能力
 * （外链打开、通知、窗口显示/隐藏）并校验调用来源。
 */

const { checkExternalUrl } = require('./url-policy');

const CHANNELS = Object.freeze({
  LATEST: 'briefing:latest',
  GENERATE: 'briefing:generate',
  JOB: 'briefing:job',
  TODOS_LIST: 'todos:list',
  TODOS_CREATE: 'todos:create',
  TODOS_UPDATE: 'todos:update',
  TODOS_DELETE: 'todos:delete',
  VOICE_START: 'voice:start',
  VOICE_FINISH: 'voice:finish',
  VOICE_CANCEL: 'voice:cancel',
  OPEN_EXTERNAL: 'shell:openExternal',
  NOTIFY_READY: 'app:notifyReady',
  BACKEND_STATUS: 'app:getBackendStatus',
  RETRY_BACKEND: 'app:retryBackend',
  HIDE_WINDOW: 'app:hide',
  OPEN_LOGS: 'app:openLogs',
  PREFERENCES_GET: 'app:getPreferences',
  PREFERENCES_SET: 'app:savePreferences',
  RECORD_NEWS_CLICK: 'app:recordNewsClick',
  SETTINGS_GET: 'settings:get',
  SETTINGS_SAVE: 'settings:save',
  SETTINGS_TEST_AI: 'settings:testAiConnection',
  SETTINGS_CLEAR_CLICK_HISTORY: 'settings:clearClickHistory',
  SETTINGS_SET_PANEL_OPEN: 'settings:setPanelOpen',
  // 主进程 -> 渲染进程的推送通道
  BACKEND_STATUS_EVENT: 'backend:status',
  WINDOW_SHOWN_EVENT: 'app:shown',
  TODO_REMINDER_ACKED_EVENT: 'todos:reminderAcknowledged',
  VOICE_STATE_EVENT: 'voice:state',
  SETTINGS_OPEN_EVENT: 'settings:open',
  SETTINGS_CLOSE_EVENT: 'settings:close',
});

const NOTIFICATION_TITLE = '简报已更新';
const NOTIFICATION_FALLBACK_BODY = '最新简报已生成，点击查看。';
const NOTIFICATION_HEADLINE_MAX = 60;

function ok(data) {
  return { ok: true, data };
}

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidDateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

function isValidId(id) {
  return Number.isInteger(id) && id >= 1;
}

/**
 * 严格校验业务时区（Asia/Shanghai）的 ISO-8601 截止时间：
 * YYYY-MM-DDTHH:mm:ss(.fraction)?+08:00（必须带 +08:00 偏移，且日期/时间真实合法）。
 */
function isValidDueAtString(value) {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?\+08:00$/.exec(value);
  if (!match) return false;
  if (!isValidDateString(match[1])) return false;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = Number(match[4]);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

const REMINDER_MODES = new Set(['none', 'due', 'interval']);

function isValidReminderInteger(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function validateCreateTodoInput(input) {
  if (!isPlainObject(input)) {
    return { error: fail('INVALID_REQUEST', '请求格式无效') };
  }
  for (const key of Object.keys(input)) {
    if (
      key !== 'text' &&
      key !== 'due_date' &&
      key !== 'due_at' &&
      key !== 'reminder_mode' &&
      key !== 'reminder_lead_minutes' &&
      key !== 'reminder_interval_minutes'
    ) {
      return { error: fail('INVALID_REQUEST', '请求包含不支持的字段') };
    }
  }
  if (hasOwn(input, 'due_date') && hasOwn(input, 'due_at')) {
    return { error: fail('INVALID_REQUEST', '截止日期与截止时间不能同时提交') };
  }
  if (typeof input.text !== 'string' || input.text.trim().length === 0) {
    return { error: fail('INVALID_REQUEST', '待办内容不能为空') };
  }
  const value = { text: input.text.trim() };
  if (hasOwn(input, 'due_date')) {
    if (input.due_date !== null && !isValidDateString(input.due_date)) {
      return { error: fail('INVALID_REQUEST', '截止日期格式应为 YYYY-MM-DD') };
    }
    value.due_date = input.due_date;
  }
  if (hasOwn(input, 'due_at')) {
    if (input.due_at !== null && !isValidDueAtString(input.due_at)) {
      return { error: fail('INVALID_REQUEST', '截止时间格式应为 YYYY-MM-DDTHH:mm:ss+08:00') };
    }
    value.due_at = input.due_at;
  }
  if (hasOwn(input, 'reminder_mode')) {
    if (typeof input.reminder_mode !== 'string' || !REMINDER_MODES.has(input.reminder_mode)) {
      return { error: fail('INVALID_REQUEST', '提醒方式无效') };
    }
    value.reminder_mode = input.reminder_mode;
  }
  if (hasOwn(input, 'reminder_lead_minutes')) {
    if (
      input.reminder_lead_minutes !== null &&
      !isValidReminderInteger(input.reminder_lead_minutes, 0, 1440)
    ) {
      return { error: fail('INVALID_REQUEST', '提前提醒分钟数应为 0–1440 的整数') };
    }
    value.reminder_lead_minutes = input.reminder_lead_minutes;
  }
  if (hasOwn(input, 'reminder_interval_minutes')) {
    if (
      input.reminder_interval_minutes !== null &&
      !isValidReminderInteger(input.reminder_interval_minutes, 15, 1440)
    ) {
      return { error: fail('INVALID_REQUEST', '提醒间隔应为 15–1440 分钟的整数') };
    }
    value.reminder_interval_minutes = input.reminder_interval_minutes;
  }
  return { value };
}

function validateTodoPatch(patch) {
  if (!isPlainObject(patch)) {
    return { error: fail('INVALID_REQUEST', '请求格式无效') };
  }
  const keys = Object.keys(patch);
  if (keys.length === 0) {
    return { error: fail('INVALID_REQUEST', '至少需要修改一项内容') };
  }
  if (hasOwn(patch, 'due_date') && hasOwn(patch, 'due_at')) {
    return { error: fail('INVALID_REQUEST', '截止日期与截止时间不能同时提交') };
  }
  const value = {};
  for (const key of keys) {
    if (key === 'text') {
      if (typeof patch.text !== 'string' || patch.text.trim().length === 0) {
        return { error: fail('INVALID_REQUEST', '待办内容不能为空') };
      }
      value.text = patch.text.trim();
    } else if (key === 'done') {
      if (typeof patch.done !== 'boolean') {
        return { error: fail('INVALID_REQUEST', 'done 必须是布尔值') };
      }
      value.done = patch.done;
    } else if (key === 'due_date') {
      if (patch.due_date !== null && !isValidDateString(patch.due_date)) {
        return { error: fail('INVALID_REQUEST', '截止日期格式应为 YYYY-MM-DD') };
      }
      value.due_date = patch.due_date;
    } else if (key === 'due_at') {
      if (patch.due_at !== null && !isValidDueAtString(patch.due_at)) {
        return { error: fail('INVALID_REQUEST', '截止时间格式应为 YYYY-MM-DDTHH:mm:ss+08:00') };
      }
      value.due_at = patch.due_at;
    } else if (key === 'reminder_mode') {
      if (typeof patch.reminder_mode !== 'string' || !REMINDER_MODES.has(patch.reminder_mode)) {
        return { error: fail('INVALID_REQUEST', '提醒方式无效') };
      }
      value.reminder_mode = patch.reminder_mode;
    } else if (key === 'reminder_lead_minutes') {
      if (patch.reminder_lead_minutes !== null && !isValidReminderInteger(patch.reminder_lead_minutes, 0, 1440)) {
        return { error: fail('INVALID_REQUEST', '提前提醒分钟数应为 0–1440 的整数') };
      }
      value.reminder_lead_minutes = patch.reminder_lead_minutes;
    } else if (key === 'reminder_interval_minutes') {
      if (
        patch.reminder_interval_minutes !== null &&
        !isValidReminderInteger(patch.reminder_interval_minutes, 15, 1440)
      ) {
        return { error: fail('INVALID_REQUEST', '提醒间隔应为 15–1440 分钟的整数') };
      }
      value.reminder_interval_minutes = patch.reminder_interval_minutes;
    } else if (key === 'reminder_snooze_minutes') {
      if (!isValidReminderInteger(patch.reminder_snooze_minutes, 1, 1440)) {
        return { error: fail('INVALID_REQUEST', '稍后提醒分钟数应为 1–1440 的整数') };
      }
      value.reminder_snooze_minutes = patch.reminder_snooze_minutes;
    } else {
      return { error: fail('INVALID_REQUEST', '请求包含不支持的字段') };
    }
  }
  return { value };
}

/**
 * 生成通知标题与简短正文。标题固定为“简报已更新”。
 * @param {unknown} payload
 */
function buildReadyNotification(payload) {
  let headline = '';
  if (isPlainObject(payload) && typeof payload.headline === 'string') {
    headline = payload.headline.replace(/\s+/g, ' ').trim();
  }
  if (headline.length > NOTIFICATION_HEADLINE_MAX) {
    headline = `${headline.slice(0, NOTIFICATION_HEADLINE_MAX)}…`;
  }
  return {
    title: NOTIFICATION_TITLE,
    body: headline ? `最新简报：${headline}` : NOTIFICATION_FALLBACK_BODY,
  };
}

/**
 * 创建通道处理函数表（不依赖 Electron）。
 * @param {object} deps
 * @param {object} deps.api                 ApiClient 实例
 * @param {{status: object, retry: () => Promise<object>}} deps.backend
 * @param {(url: string) => Promise<void>} deps.openExternal
 * @param {() => void} deps.showWindow
 * @param {() => void} deps.hideWindow
 * @param {(note: {title: string, body: string}) => Promise<boolean>|boolean} deps.notify
 * @param {() => Promise<boolean|void>|boolean|void} deps.openLogs 打开固定的后端日志文件（路径不出主进程）
 * @param {() => object} deps.getPreferences 读取本地内容偏好与话题目录
 * @param {(input: unknown) => object} deps.savePreferences 保存本地内容偏好
 * @param {(input: unknown) => object} deps.recordNewsClick 追加本地新闻点击记录
 * @param {{listen: (options?: {onReady?: () => void}) => Promise<object>, cancel: () => boolean}} [deps.voice] 语音键入管理器（返回统一包络）
 * @param {(state: 'listening') => void} [deps.notifyVoiceState] 语音状态推送（仅固定字符串）
 * @param {{getView: Function, save: Function, testAiConnection: Function, clearClickHistory: Function, setPanelOpen: Function}} [deps.settings] 设置页主进程服务
 */
function createIpcHandlers(deps) {
  const {
    api,
    backend,
    openExternal,
    showWindow,
    hideWindow,
    notify,
    openLogs,
    getPreferences,
    savePreferences,
    recordNewsClick,
    voice,
    notifyVoiceState,
    settings,
  } = deps;

  async function callSettings(method, ...args) {
    if (!settings || typeof settings[method] !== 'function') {
      return fail('SETTINGS_UNAVAILABLE', '设置暂不可用');
    }
    try {
      const result = await settings[method](...args);
      if (result && typeof result === 'object' && typeof result.ok === 'boolean') {
        if (result.ok) {
          return { ok: true, data: result.data === undefined ? null : result.data };
        }
        if (
          result.error &&
          typeof result.error.code === 'string' &&
          result.error.code.length > 0 &&
          typeof result.error.message === 'string' &&
          result.error.message.length > 0
        ) {
          return result;
        }
      }
    } catch {
      /* 兜底为固定错误，不泄露异常详情 */
    }
    return fail('INTERNAL_ERROR', '操作失败，请稍后重试');
  }

  return {
    [CHANNELS.LATEST]: () => api.getLatestBriefing(),

    [CHANNELS.GENERATE]: () => api.generateBriefing(),

    [CHANNELS.JOB]: (jobId) => api.getJob(jobId),

    [CHANNELS.TODOS_LIST]: () => api.listTodos(),

    [CHANNELS.TODOS_CREATE]: (input) => {
      const validated = validateCreateTodoInput(input);
      if (validated.error) return validated.error;
      return api.createTodo(validated.value);
    },

    [CHANNELS.TODOS_UPDATE]: (id, patch) => {
      if (!isValidId(id)) return fail('INVALID_REQUEST', '无效的待办 ID');
      const validated = validateTodoPatch(patch);
      if (validated.error) return validated.error;
      return api.updateTodo(id, validated.value);
    },

    [CHANNELS.TODOS_DELETE]: (id) => {
      if (!isValidId(id)) return fail('INVALID_REQUEST', '无效的待办 ID');
      return api.deleteTodo(id);
    },

    [CHANNELS.VOICE_START]: async () => {
      if (!voice || typeof voice.listen !== 'function') {
        return fail('VOICE_UNAVAILABLE', '语音输入暂不可用，请稍后重试或手动输入');
      }
      const onReady = () => {
        if (typeof notifyVoiceState !== 'function') return;
        try {
          notifyVoiceState('listening');
        } catch {
          /* 状态推送失败不影响识别 */
        }
      };
      const result = await voice.listen({ onReady });
      if (result && typeof result === 'object' && typeof result.ok === 'boolean') {
        if (result.ok) return result;
        if (
          result.error &&
          typeof result.error.code === 'string' &&
          result.error.code.length > 0 &&
          typeof result.error.message === 'string' &&
          result.error.message.length > 0
        ) {
          return result;
        }
      }
      return fail('VOICE_FAILED', '语音识别失败，请重试或手动输入');
    },

    [CHANNELS.VOICE_CANCEL]: () => {
      let cancelled = false;
      try {
        cancelled = Boolean(voice && typeof voice.cancel === 'function' && voice.cancel());
      } catch {
        cancelled = false;
      }
      return ok({ cancelled });
    },

    [CHANNELS.VOICE_FINISH]: () => {
      let finished = false;
      try {
        finished = Boolean(voice && typeof voice.finish === 'function' && voice.finish());
      } catch {
        finished = false;
      }
      return ok({ finished });
    },

    [CHANNELS.OPEN_EXTERNAL]: async (url) => {
      const checked = checkExternalUrl(url);
      if (!checked.ok) {
        return fail('INVALID_URL', '出于安全考虑，仅支持打开 http 或 https 链接');
      }
      try {
        await openExternal(checked.href);
      } catch {
        return fail('OPEN_FAILED', '无法打开链接');
      }
      return ok({ opened: true });
    },

    [CHANNELS.NOTIFY_READY]: async (payload) => {
      const note = buildReadyNotification(payload);
      const shown = await notify(note);
      return ok({ shown: Boolean(shown) });
    },

    [CHANNELS.BACKEND_STATUS]: () => ok(backend.status),

    [CHANNELS.RETRY_BACKEND]: async () => {
      const status = await backend.retry();
      return ok(status);
    },

    [CHANNELS.HIDE_WINDOW]: () => {
      hideWindow();
      return ok({ hidden: true });
    },

    [CHANNELS.PREFERENCES_GET]: () => {
      try {
        return ok(getPreferences());
      } catch {
        return fail('INTERNAL_ERROR', '读取内容偏好失败');
      }
    },

    [CHANNELS.PREFERENCES_SET]: (input) => {
      try {
        return savePreferences(input);
      } catch {
        return fail('INTERNAL_ERROR', '保存内容偏好失败');
      }
    },

    [CHANNELS.RECORD_NEWS_CLICK]: (input) => {
      try {
        return recordNewsClick(input);
      } catch {
        return fail('INTERNAL_ERROR', '记录点击失败');
      }
    },

    [CHANNELS.SETTINGS_GET]: () => callSettings('getView'),

    [CHANNELS.SETTINGS_SAVE]: (input) => callSettings('save', input),

    [CHANNELS.SETTINGS_TEST_AI]: (input) => callSettings('testAiConnection', input),

    [CHANNELS.SETTINGS_CLEAR_CLICK_HISTORY]: () => callSettings('clearClickHistory'),

    [CHANNELS.SETTINGS_SET_PANEL_OPEN]: (open) => callSettings('setPanelOpen', open),

    [CHANNELS.OPEN_LOGS]: async () => {
      try {
        if (typeof openLogs !== 'function') {
          return fail('LOG_OPEN_FAILED', '无法打开日志文件');
        }
        const result = await openLogs();
        if (result === false) {
          return fail('LOG_OPEN_FAILED', '无法打开日志文件');
        }
        return ok({ opened: true });
      } catch {
        return fail('LOG_OPEN_FAILED', '无法打开日志文件');
      }
    },
  };
}

/**
 * 注册到 ipcMain，统一做来源校验、异常兜底和返回值归一化。
 * @param {{handle: (channel: string, listener: Function) => void}} ipcMain
 * @param {object} deps   createIpcHandlers 的参数，另加 isTrusted(event)
 */
function registerIpcHandlers(ipcMain, deps) {
  const handlers = createIpcHandlers(deps);
  const isTrusted = typeof deps.isTrusted === 'function' ? deps.isTrusted : () => true;

  for (const [channel, handler] of Object.entries(handlers)) {
    ipcMain.handle(channel, async (event, ...args) => {
      let trusted = false;
      try {
        trusted = Boolean(isTrusted(event));
      } catch {
        trusted = false;
      }
      if (!trusted) {
        return fail('FORBIDDEN', '拒绝来自未知页面的请求');
      }
      try {
        const result = await handler(...args);
        if (result && typeof result === 'object' && typeof result.ok === 'boolean') {
          if (result.ok) {
            return { ok: true, data: result.data === undefined ? null : result.data };
          }
          if (result.error && typeof result.error.code === 'string' && typeof result.error.message === 'string') {
            return result;
          }
        }
        return fail('INTERNAL_ERROR', '内部处理错误');
      } catch {
        return fail('INTERNAL_ERROR', '操作失败，请稍后重试');
      }
    });
  }
  return handlers;
}

module.exports = {
  CHANNELS,
  NOTIFICATION_TITLE,
  NOTIFICATION_FALLBACK_BODY,
  createIpcHandlers,
  registerIpcHandlers,
  buildReadyNotification,
  validateCreateTodoInput,
  validateTodoPatch,
  isValidDateString,
  isValidDueAtString,
};
