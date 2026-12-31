'use strict';

/**
 * Preload：唯一向渲染进程暴露能力的桥。
 *
 * 安全约束：
 * - 渲染进程开启 contextIsolation、关闭 nodeIntegration；
 * - 这里只暴露有限的业务方法与固定事件订阅，不暴露 ipcRenderer、令牌、
 *   任意路径、任意 HTTP 或任意 IPC 通道；
 * - 所有方法都经 ipcRenderer.invoke 交给主进程处理与校验。
 */

const { contextBridge, ipcRenderer } = require('electron');

function invoke(channel, ...args) {
  return ipcRenderer.invoke(channel, ...args);
}

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => {
    try {
      callback(payload);
    } catch {
      /* 渲染层回调异常不应影响主进程推送 */
    }
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const briefingApi = {
  // 简报与生成任务
  getLatestBriefing: () => invoke('briefing:latest'),
  refresh: () => invoke('briefing:generate'),
  getJob: (jobId) => invoke('briefing:job', jobId),

  // 待办
  listTodos: () => invoke('todos:list'),
  createTodo: (input) => invoke('todos:create', input),
  updateTodo: (id, patch) => invoke('todos:update', id, patch),
  deleteTodo: (id) => invoke('todos:delete', id),

  // 外链与系统通知（外链协议由主进程再校验一次）
  openExternal: (url) => invoke('shell:openExternal', url),
  notifyReady: (payload) => invoke('app:notifyReady', payload),

  // 语音键入（仅录音→文字填入待办输入框，不保存音频、不自动创建待办）
  startVoiceInput: () => invoke('voice:start'),
  finishVoiceInput: () => invoke('voice:finish'),
  cancelVoiceInput: () => invoke('voice:cancel'),

  // 后台状态、重试、日志与窗口
  getBackendStatus: () => invoke('app:getBackendStatus'),
  retryBackend: () => invoke('app:retryBackend'),
  openLogs: () => invoke('app:openLogs'),
  hideWindow: () => invoke('app:hide'),

  // 本地内容偏好与点击记录（仅写入本地数据目录）
  getPreferences: () => invoke('app:getPreferences'),
  savePreferences: (preferences) => invoke('app:savePreferences', preferences),
  recordNewsClick: (payload) => invoke('app:recordNewsClick', payload),

  // 设置页（聚合视图脱敏，API Key 永不回传；保存/测试连接/清空点击历史/面板状态）
  getSettings: () => invoke('settings:get'),
  saveSettings: (payload) => invoke('settings:save', payload),
  testAiConnection: (payload) => invoke('settings:testAiConnection', payload),
  clearClickHistory: () => invoke('settings:clearClickHistory'),
  setSettingsPanelOpen: (open) => invoke('settings:setPanelOpen', open),

  // 主进程推送：后端状态变化（starting / ready / failed / stopped）
  onBackendStatus: (callback) => subscribe('backend:status', callback),
  // 主进程推送：窗口重新显示
  onWindowShown: (callback) => subscribe('app:shown', callback),
  // 主进程推送：提醒成功确认后待办已变化（仅传 id，渲染层重新拉取 todos）
  onTodoReminderAcknowledged: (callback) => subscribe('todos:reminderAcknowledged', callback),
  // 主进程推送：语音识别就绪（{ state: 'listening' }），仅表示麦克风已开始录音
  onVoiceState: (callback) => subscribe('voice:state', callback),
  // 主进程推送：托盘“设置…”打开设置面板
  onOpenSettings: (callback) => subscribe('settings:open', callback),
  // 主进程推送：窗口被显式隐藏/关闭时强制关闭设置面板并丢弃未保存草稿
  onCloseSettings: (callback) => subscribe('settings:close', callback),
};

contextBridge.exposeInMainWorld('briefing', Object.freeze(briefingApi));
