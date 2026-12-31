'use strict';

/**
 * AI 简报桌面卡片 —— Electron 主进程入口。
 *
 * 说明：
 * - 渲染进程永远不直接访问网络或令牌；所有后端调用都经 preload → IPC → 本进程
 *   的 ApiClient（Node 原生 http，无 Origin 头）转发给本地 Java 服务；
 * - 本进程负责生成/持有令牌、启动和重启 Java 子进程、托盘与窗口生命周期。
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  ipcMain,
  screen,
  shell,
  Notification,
  nativeImage,
  nativeTheme,
  safeStorage,
} = require('electron');

const { ApiClient } = require('./lib/api-client');
const { BackendManager, DEFAULT_STARTUP_TIMEOUT_MS, isOfflineMode } = require('./lib/backend-manager');
const { getAutoStart, setAutoStart, isAutoStartSupported } = require('./lib/autostart');
const { PreferencesStore } = require('./lib/preferences');
const { AiSettingsStore } = require('./lib/ai-settings');
const { SettingsService } = require('./lib/settings-service');
const { CHANNELS, registerIpcHandlers } = require('./lib/ipc-handlers');
const { resolveRuntimePaths } = require('./lib/runtime-paths');
const { ReminderManager, DEFAULT_INTERVAL_MS: DEFAULT_REMINDER_POLL_MS } = require('./lib/reminder-manager');
const { VoiceInputManager, cleanupStaleVoiceTempDirs } = require('./lib/voice-input');
const {
  getHolidayForDate,
  holidayBackgroundColor,
  msUntilNextShanghaiMidnight,
} = require('./renderer/holiday.js');

const APP_NAME = 'briefing-card';
const APP_USER_MODEL_ID = 'com.aibriefing.briefingcard';
const APP_TITLE = 'AI 简报';
const WINDOW_WIDTH = 420;
const WINDOW_HEIGHT = 680;
const WINDOW_MARGIN = 12;
const WINDOW_BLUR_TOGGLE_GUARD_MS = 250;
const DEFAULT_PORT = 18080;
const WINDOW_BG_LIGHT = '#F7F5EF';
const WINDOW_BG_DARK = '#1B1A18';

const RENDERER_INDEX = path.join(__dirname, 'renderer', 'index.html');
const ASSETS_DIR = path.join(__dirname, 'assets');
const TRAY_ICON_PATH = path.join(ASSETS_DIR, 'tray.png');
const APP_ICON_PATH = path.join(ASSETS_DIR, 'icon.png');
const DEV_ROOT = path.join(__dirname, '..');

/** @type {BrowserWindow | null} */
let mainWindow = null;
/** @type {Tray | null} */
let tray = null;
/** @type {BackendManager | null} */
let backendManager = null;
/** @type {ApiClient | null} */
let apiClient = null;
/** @type {ReminderManager | null} */
let reminderManager = null;
/** @type {VoiceInputManager | null} */
let voiceInput = null;
/** @type {AiSettingsStore | null} */
let aiSettingsStore = null;
/** @type {SettingsService | null} */
let settingsService = null;
let settingsPanelOpen = false;
let isQuitting = false;
let lastBlurHideAt = 0;
const activeNotifications = new Set();

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

function envFlag(name) {
  const value = process.env[name];
  return value === '1' || value === 'true';
}

function parsePort(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function parsePositiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

/**
 * 运行时资源路径：开发期使用仓库内 server/target、data/fixtures、prompts 与 PATH 中的 java；
 * 打包期默认使用 process.resourcesPath 下的 bundled server/fixtures/prompts/JRE，显式环境变量优先。
 */
function getRuntimePaths() {
  return resolveRuntimePaths({
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    devRoot: DEV_ROOT,
    env: process.env,
    existsSync: fs.existsSync,
  });
}

function resolveDataDir() {
  const override = process.env.BRIEFING_DATA_DIR;
  if (typeof override === 'string' && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  // app.getPath('appData') 在 Windows 上即 %APPDATA%（Roaming）。
  return path.join(app.getPath('appData'), APP_NAME);
}

/** 开发/冒烟时可用 BRIEFING_KEEP_OPEN=1 关闭“失焦隐藏”。 */
function keepOpenOnBlur() {
  return envFlag('BRIEFING_KEEP_OPEN') || envFlag('BRIEFING_SMOKE_TEST');
}

// ---------------------------------------------------------------------------
// 应用标识与数据目录（必须在 ready 之前设置）
// ---------------------------------------------------------------------------

app.setName(APP_NAME);
if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}

const DATA_DIR = resolveDataDir();
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
} catch {
  /* 目录不可写时由后端/Electron 的后续错误暴露 */
}
app.setPath('userData', DATA_DIR);

// 后端日志固定位置：<DATA_DIR>/logs/server.log（不向渲染进程暴露任意路径）。
const LOG_FILE_PATH = path.join(DATA_DIR, 'logs', 'server.log');
const LOG_EMPTY_HINT = '# briefing-card 本地后端日志为空（尚未产生输出）。\n';
const preferencesStore = new PreferencesStore(DATA_DIR);

/** 冒烟测试默认跳过首次偏好引导；需要验证引导时可显式开启。 */
function getPreferencesForRenderer() {
  const data = preferencesStore.read();
  if (envFlag('BRIEFING_SMOKE_TEST') && !envFlag('BRIEFING_SMOKE_PREFERENCES')) {
    return { ...data, onboarded: true };
  }
  return data;
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------

function computeWindowPosition() {
  const display = screen.getPrimaryDisplay();
  const area = display.workArea || display.bounds;
  return {
    x: Math.round(area.x + area.width - WINDOW_WIDTH - WINDOW_MARGIN),
    y: Math.round(area.y + area.height - WINDOW_HEIGHT - WINDOW_MARGIN),
  };
}

function positionWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const { x, y } = computeWindowPosition();
  mainWindow.setPosition(x, y, false);
}

function sendToRenderer(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const wc = mainWindow.webContents;
  if (!wc || wc.isDestroyed()) return;
  try {
    wc.send(channel, payload);
  } catch {
    /* 窗口正在销毁时忽略 */
  }
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  positionWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.setAlwaysOnTop(true);
  mainWindow.focus();
}

/** 显式隐藏/关闭窗口时：取消在途测试连接、通知渲染层强制关闭设置面板并丢弃草稿。 */
function closeSettingsForHide() {
  if (settingsService) {
    try {
      settingsService.cancelActiveTest();
    } catch {
      /* ignore */
    }
  }
  settingsPanelOpen = false;
  // 无条件通知渲染层强制关闭设置面板并丢弃草稿/未保存 Key（覆盖 setPanelOpen(true) 尚未到达主进程的竞态）。
  sendToRenderer(CHANNELS.SETTINGS_CLOSE_EVENT, {});
}

function hideMainWindow() {
  cancelVoiceInput();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  closeSettingsForHide();
  mainWindow.hide();
}

function openSettingsFromTray() {
  showMainWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const wc = mainWindow.webContents;
  const notify = () => sendToRenderer(CHANNELS.SETTINGS_OPEN_EVENT, {});
  if (wc.isLoading()) wc.once('did-finish-load', notify);
  else notify();
}

function windowBackgroundColor() {
  const dark = nativeTheme.shouldUseDarkColors;
  const holiday = getHolidayForDate(Date.now());
  if (holiday) {
    const holidayBg = holidayBackgroundColor(holiday.id, dark);
    if (holidayBg) return holidayBg;
  }
  return dark ? WINDOW_BG_DARK : WINDOW_BG_LIGHT;
}

function createMainWindow() {
  const { x, y } = computeWindowPosition();
  mainWindow = new BrowserWindow({
    width: WINDOW_WIDTH,
    height: WINDOW_HEIGHT,
    x,
    y,
    frame: false,
    transparent: false,
    // 与 renderer/style.css 的 --color-bg 保持同步（亮色象牙纸面 / 暗色 warm-black desk），避免首帧亮底。
    backgroundColor: windowBackgroundColor(),
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    title: APP_TITLE,
    icon: fs.existsSync(APP_ICON_PATH) ? APP_ICON_PATH : undefined,
    // Windows 11 柔和的系统圆角，与纸面卡片与轻量 8–14px 内圆角协调。
    roundedCorners: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
      webSecurity: true,
      devTools: !app.isPackaged || envFlag('BRIEFING_DEVTOOLS'),
    },
  });

  mainWindow.setAlwaysOnTop(true);
  mainWindow.setMenuBarVisibility(false);

  const wc = mainWindow.webContents;
  // 安全加固：禁止弹出新窗口、禁止页面自行导航/嵌入 webview。
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event) => {
    event.preventDefault();
  });
  wc.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
  wc.on('render-process-gone', (_event, details) => {
    console.error('[desktop] renderer process gone:', details && details.reason);
    // 渲染进程崩溃/重载后设置面板状态丢失：重置失焦隐藏豁免并取消在途测试。
    settingsPanelOpen = false;
    if (settingsService) {
      try {
        settingsService.cancelActiveTest();
      } catch {
        /* ignore */
      }
    }
  });
  wc.on('did-start-loading', () => {
    settingsPanelOpen = false;
    if (settingsService) {
      try {
        settingsService.cancelActiveTest();
      } catch {
        /* ignore */
      }
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (envFlag('BRIEFING_START_HIDDEN')) return;
    showMainWindow();
  });

  mainWindow.on('blur', () => {
    // 设置面板打开期间暂停失焦自动隐藏，便于切换到密码管理器/浏览器复制 API Key。
    if (isQuitting || keepOpenOnBlur() || settingsPanelOpen) return;
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
      lastBlurHideAt = Date.now();
      cancelVoiceInput();
      closeSettingsForHide();
      mainWindow.hide();
    }
  });

  mainWindow.on('show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(windowBackgroundColor());
    }
    sendToRenderer(CHANNELS.WINDOW_SHOWN_EVENT, { at: Date.now() });
  });

  mainWindow.on('close', (event) => {
    // 关闭按钮/Alt+F4 仅隐藏到托盘，真正退出由托盘“退出”或 app.quit 触发。
    if (!isQuitting) {
      event.preventDefault();
      cancelVoiceInput();
      closeSettingsForHide();
      mainWindow.hide();
    }
  });

  const syncWindowBackground = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(windowBackgroundColor());
    }
  };
  let holidayBackgroundTimer = null;
  const scheduleHolidayBackgroundSync = () => {
    holidayBackgroundTimer = setTimeout(() => {
      syncWindowBackground();
      scheduleHolidayBackgroundSync();
    }, msUntilNextShanghaiMidnight(Date.now()));
  };
  scheduleHolidayBackgroundSync();
  nativeTheme.on('updated', syncWindowBackground);

  mainWindow.on('closed', () => {
    if (holidayBackgroundTimer !== null) {
      clearTimeout(holidayBackgroundTimer);
      holidayBackgroundTimer = null;
    }
    nativeTheme.removeListener('updated', syncWindowBackground);
    mainWindow = null;
  });

  mainWindow.loadFile(RENDERER_INDEX).catch((err) => {
    console.error('[desktop] failed to load renderer:', err && err.message);
  });

  return mainWindow;
}

function onTrayClick() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // 非开发模式下，点击托盘会让窗口先失焦隐藏；此时这次点击应视为“切换到隐藏”。
  const justHiddenByBlur = Date.now() - lastBlurHideAt < WINDOW_BLUR_TOGGLE_GUARD_MS;
  if (mainWindow.isVisible()) {
    hideMainWindow();
    return;
  }
  if (justHiddenByBlur) {
    lastBlurHideAt = 0;
    return;
  }
  showMainWindow();
}

function getAutoStartContext() {
  return {
    isPackaged: app.isPackaged,
    platform: process.platform,
    execPath: process.execPath,
    appPath: app.getAppPath(),
  };
}

function showAutoStartError(message) {
  try {
    showReadyNotification({ title: APP_TITLE, body: message });
  } catch {
    /* ignore */
  }
}

function buildTrayMenu() {
  const context = getAutoStartContext();
  const supported = isAutoStartSupported(context.platform);
  return Menu.buildFromTemplate([
    { label: '显示卡片', click: () => showMainWindow() },
    { label: '设置…', click: () => openSettingsFromTray() },
    { type: 'separator' },
    {
      label: '开机自启动',
      type: 'checkbox',
      checked: supported ? getAutoStart(app, context) : false,
      enabled: supported,
      click: (menuItem) => {
        const result = setAutoStart(app, context, menuItem.checked);
        if (!result.ok) {
          menuItem.checked = !menuItem.checked;
          console.error('[desktop] autostart setting failed:', result.error);
          showAutoStartError(result.error);
        }
        refreshTrayMenu();
      },
    },
    { type: 'separator' },
    { label: '退出', click: () => quitApplication() },
  ]);
}

function refreshTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(buildTrayMenu());
}

function createTray() {
  let image = nativeImage.createFromPath(TRAY_ICON_PATH);
  if (image.isEmpty()) image = nativeImage.createFromPath(APP_ICON_PATH);
  if (image.isEmpty()) {
    console.error('[desktop] tray icon missing:', TRAY_ICON_PATH);
    return;
  }
  try {
    tray = new Tray(image);
  } catch (err) {
    console.error('[desktop] failed to create tray:', err && err.message);
    return;
  }
  tray.setToolTip(`${APP_TITLE} · ${APP_NAME}`);
  refreshTrayMenu();
  tray.on('click', onTrayClick);
  tray.on('double-click', () => showMainWindow());
}

function quitApplication() {
  isQuitting = true;
  app.quit();
}

// ---------------------------------------------------------------------------
// 后端与 IPC
// ---------------------------------------------------------------------------

function buildBackendOptions() {
  const external = envFlag('BRIEFING_EXTERNAL_SERVER');
  const port = parsePort(process.env.BRIEFING_PORT) || DEFAULT_PORT;
  const runtime = getRuntimePaths();
  return {
    port,
    external,
    externalToken: external ? process.env.BRIEFING_LOCAL_TOKEN || null : null,
    dataDir: DATA_DIR,
    fixturesDir: runtime.fixturesDir,
    serverJar: runtime.serverJar,
    // 显式 BRIEFING_LLM_PROMPT_PATH > 打包内置 prompts > 开发期 prompts；由 BackendManager 传给 Java 子进程。
    promptPath: runtime.promptPath,
    // 默认离线（true，使用离线 fixture）；有效模式由设置页运行模式与环境变量 BRIEFING_OFFLINE 合并。
    offline: settingsService ? settingsService.isOfflineEffective() : isOfflineMode(process.env.BRIEFING_OFFLINE),
    // 每次启动/重启 Java 子进程时按最新运行模式注入 BRIEFING_OFFLINE（设置页切换在线/离线后重启生效）。
    offlineProvider: () =>
      settingsService ? settingsService.isOfflineEffective() : isOfflineMode(process.env.BRIEFING_OFFLINE),
    javaPath: runtime.javaPath,
    cwd: runtime.cwd,
    startupTimeoutMs: parsePositiveNumber(
      process.env.BRIEFING_STARTUP_TIMEOUT_MS,
      DEFAULT_STARTUP_TIMEOUT_MS,
    ),
    // 每次启动/重启 Java 时按“环境变量 > 设置页 > 默认值”解析 LLM 配置并仅注入子进程 env
    // （API Key 仅此时从安全存储解密到内存，不进入命令行参数、日志或状态快照）。
    llmEnvProvider: () => (settingsService ? settingsService.getChildLlmEnv() : undefined),
  };
}

function setupSettings() {
  aiSettingsStore = new AiSettingsStore(DATA_DIR, { safeStorage });
  settingsService = new SettingsService({
    dataDir: DATA_DIR,
    preferencesStore,
    aiSettingsStore,
    getPreferencesView: () => getPreferencesForRenderer(),
    getEnv: () => process.env,
    isExternal: () => envFlag('BRIEFING_EXTERNAL_SERVER'),
    getApi: () => apiClient,
    getBackend: () => backendManager,
    onPanelOpenChange: (open) => {
      settingsPanelOpen = Boolean(open);
    },
    logger: console,
  });
}

function setupBackend() {
  backendManager = new BackendManager(buildBackendOptions());
  // ApiClient 每次请求时动态读取端口与令牌，这样重试/重启后自动生效。
  apiClient = new ApiClient({
    getPort: () => backendManager.getPort(),
    getToken: () => backendManager.getToken(),
  });
  backendManager.on('status', (status) => {
    if (settingsService) {
      const state = status && typeof status.state === 'string' ? status.state : '';
      if (state === 'ready') {
        // 传入实际启动子进程时注入的 offline（不重新读取可能已变更的设置目标），避免启动竞态误记。
        const launchInfo =
          typeof backendManager.getLastLaunchInfo === 'function'
            ? backendManager.getLastLaunchInfo()
            : null;
        settingsService.markBackendReady(launchInfo ? launchInfo.offline === true : null);
      } else if (state === 'failed' || state === 'stopped') {
        // 仅 terminal/停止状态标记后端不可用；正常重启的 starting 不误伤，ready 时清除。
        settingsService.markBackendStopped();
      }
    }
    sendToRenderer(CHANNELS.BACKEND_STATUS_EVENT, status);
    syncReminderManager(status);
  });
}

function setupReminders() {
  if (reminderManager || !apiClient) return;
  reminderManager = new ReminderManager({
    api: apiClient,
    notify: (todo) => showTodoReminder(todo),
    onAcknowledged: (todo) => {
      const id = Number.isInteger(todo && todo.id) ? todo.id : null;
      sendToRenderer(CHANNELS.TODO_REMINDER_ACKED_EVENT, { id });
    },
    intervalMs: parsePositiveNumber(process.env.BRIEFING_REMINDER_POLL_MS, DEFAULT_REMINDER_POLL_MS),
    logger: console,
  });
}

function syncReminderManager(status) {
  if (!reminderManager) return;
  if (envFlag('BRIEFING_DISABLE_REMINDERS')) {
    reminderManager.stop();
    return;
  }
  // 仅在后端就绪时轮询；starting / failed / stopped 等状态一律停掉定时器。
  if (status && status.state === 'ready') {
    reminderManager.start();
  } else {
    reminderManager.stop();
  }
}

function stopReminderManager() {
  if (reminderManager) reminderManager.stop();
}

/** 按 Asia/Shanghai 格式化截止时间，用于系统通知正文（如 12-30 18:00）。 */
function formatDueAtShanghai(dueAt) {
  if (typeof dueAt !== 'string' || dueAt.length === 0) return '';
  const date = new Date(dueAt);
  if (!Number.isFinite(date.getTime())) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const pick = (type) => {
      const part = parts.find((item) => item.type === type);
      return part ? part.value : '';
    };
    const month = pick('month');
    const day = pick('day');
    const hour = pick('hour');
    const minute = pick('minute');
    if (month && day && hour && minute) return `${month}-${day} ${hour}:${minute}`;
  } catch {
    /* fallthrough to literal fallback */
  }
  if (!dueAt.endsWith('+08:00')) return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(dueAt);
  return match ? `${match[2]}-${match[3]} ${match[4]}:${match[5]}` : '';
}

function buildTodoReminder(todo) {
  if (!todo || typeof todo !== 'object') return null;
  const text = typeof todo.text === 'string' ? todo.text.trim() : '';
  if (!text) return null;
  if (todo.reminder_mode === 'interval') {
    const minutes = Number.isInteger(todo.reminder_interval_minutes)
      ? todo.reminder_interval_minutes
      : 240;
    const cadence = minutes % 60 === 0 ? `每 ${minutes / 60} 小时` : `每 ${minutes} 分钟`;
    return {
      title: '待办提醒',
      body: `${text} · ${cadence}温和提醒，完成后就不再打扰`,
    };
  }
  const dueAt = typeof todo.due_at === 'string' ? todo.due_at : '';
  const dueMs = Date.parse(dueAt);
  const dueText = formatDueAtShanghai(dueAt);
  if (!Number.isFinite(dueMs) || !dueText) return null;
  return {
    title: dueMs <= Date.now() ? '待办已到期' : '待办即将到期',
    body: `${text} · 截止 ${dueText}`,
  };
}

/** 间歇提醒在 22:00–08:00 静默；到期前的一次性截止提醒不受影响。 */
function isQuietHoursForSoftReminder(nowMs = Date.now()) {
  try {
    const hour = Number(
      new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Shanghai',
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(new Date(nowMs)),
    );
    return hour >= 22 || hour < 8;
  } catch {
    return false;
  }
}

function presentNotification(note) {
  if (!Notification.isSupported()) return false;
  try {
    const notification = new Notification({
      title: note.title,
      body: note.body,
      icon: fs.existsSync(APP_ICON_PATH) ? APP_ICON_PATH : undefined,
    });
    activeNotifications.add(notification);
    let releaseTimer = null;
    const release = () => {
      if (releaseTimer) {
        clearTimeout(releaseTimer);
        releaseTimer = null;
      }
      activeNotifications.delete(notification);
    };
    notification.on('click', () => {
      showMainWindow();
      release();
    });
    notification.on('close', release);
    notification.on('failed', release);
    // 兜底：部分 Windows 环境下通知被系统静默丢弃时可能不触发 close，定时释放引用。
    releaseTimer = setTimeout(release, 60000);
    if (typeof releaseTimer.unref === 'function') releaseTimer.unref();
    notification.show();
    return true;
  } catch (err) {
    console.error('[desktop] notification failed:', err && err.message);
    return false;
  }
}

function showReadyNotification(note) {
  return presentNotification(note);
}

/**
 * 限时待办到期/即将到期系统通知：内容来自本地待办（仅显示在系统通知中），
 * 不包含令牌或路径；点击通知显示主窗口。返回是否已展示。
 */
function showTodoReminder(todo) {
  if (todo && todo.reminder_mode === 'interval' && isQuietHoursForSoftReminder()) {
    // 不确认、不推进下一次提醒：早上 08:00 后仍会补发这次被静默的提醒。
    return false;
  }
  const note = buildTodoReminder(todo);
  if (!note) return false;
  return presentNotification(note);
}

function ensureServerLogFile() {
  fs.mkdirSync(path.dirname(LOG_FILE_PATH), { recursive: true });
  if (!fs.existsSync(LOG_FILE_PATH)) {
    // 追加模式创建：并发调用/已有内容都不会被覆盖，提示文案不含任何敏感信息。
    fs.writeFileSync(LOG_FILE_PATH, LOG_EMPTY_HINT, { encoding: 'utf8', flag: 'a' });
  }
  return LOG_FILE_PATH;
}

/**
 * 打开固定的后端日志文件（<DATA_DIR>/logs/server.log）。
 * 失败时抛错，由 IPC handler 归一化为 LOG_OPEN_FAILED。
 * BRIEFING_SMOKE_TEST=1 时只确保文件存在，不拉起外部编辑器，避免自动化测试弹窗。
 */
async function openServerLog() {
  const logPath = ensureServerLogFile();
  if (envFlag('BRIEFING_SMOKE_TEST')) return true;
  const errorMessage = await shell.openPath(logPath);
  if (typeof errorMessage === 'string' && errorMessage.length > 0) {
    throw new Error('无法打开日志文件');
  }
  return true;
}

/** 仅使用 System32 下绝对路径的 Windows PowerShell 5.1；缺失时返回 null（失败关闭，不回退 PATH）。 */
function resolvePowerShellPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const candidate = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(candidate) ? candidate : null;
}

/** 仅使用 System32 下绝对路径的 taskkill.exe（终止识别子进程树）；缺失时返回 null，回退 child.kill。 */
function resolveTaskkillPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const candidate = path.join(root, 'System32', 'taskkill.exe');
  return fs.existsSync(candidate) ? candidate : null;
}

function setupVoiceInput() {
  const runtime = getRuntimePaths();
  // 启动时不存在活跃语音会话：临时目录中带已退出 PID 前缀的遗留立即清理，其它同前缀条目超过 24h 清理；
  // 引擎目录只可能存放非 ASCII 路径回退的一次性 WAV，全部清理（不设时限）。
  cleanupStaleVoiceTempDirs();
  cleanupStaleVoiceTempDirs({ tmpDir: runtime.voiceEngineDir, maxAgeMs: 0 });
  voiceInput = new VoiceInputManager({
    scriptPath: runtime.voiceScriptPath,
    engineDir: runtime.voiceEngineDir,
    powershellPath: resolvePowerShellPath(),
    taskkillPath: resolveTaskkillPath(),
    platform: process.platform,
    disabled: envFlag('BRIEFING_DISABLE_VOICE'),
    logger: console,
  });
}

function cancelVoiceInput() {
  try {
    if (voiceInput) voiceInput.cancel();
  } catch {
    /* 取消语音失败不应影响窗口/退出流程 */
  }
}

function setupIpc() {
  registerIpcHandlers(ipcMain, {
    api: apiClient,
    backend: backendManager,
    openExternal: (url) => shell.openExternal(url),
    showWindow: showMainWindow,
    hideWindow: hideMainWindow,
    notify: (note) => Promise.resolve(showReadyNotification(note)),
    openLogs: () => openServerLog(),
    getPreferences: () => getPreferencesForRenderer(),
    savePreferences: (input) => preferencesStore.save(input),
    recordNewsClick: (input) => preferencesStore.recordClick(input),
    settings: settingsService,
    voice: voiceInput,
    // 推送固定状态给渲染进程（仅 'listening'），不包含识别文本、路径或错误详情。
    notifyVoiceState: (next) => {
      if (next !== 'listening') return;
      sendToRenderer(CHANNELS.VOICE_STATE_EVENT, { state: 'listening' });
    },
    isTrusted: (event) =>
      Boolean(mainWindow && !mainWindow.isDestroyed() && event && event.sender === mainWindow.webContents),
  });
}

// ---------------------------------------------------------------------------
// 应用生命周期
// ---------------------------------------------------------------------------

async function onReady() {
  setupSettings();
  setupBackend();
  setupReminders();
  setupVoiceInput();
  setupIpc();
  createMainWindow();
  if (!envFlag('BRIEFING_NO_TRAY')) createTray();

  backendManager.start().catch((err) => {
    console.error('[desktop] backend start failed:', err && err.message);
  });

  if (envFlag('BRIEFING_SMOKE_TEST')) {
    try {
      require('./test/smoke-hook.cjs').attach({
        app,
        getWindow: () => mainWindow,
        getBackendStatus: () => (backendManager ? backendManager.status : null),
        getRuntimeInfo: () => ({ ...getRuntimePaths(), dataDir: DATA_DIR, logFilePath: LOG_FILE_PATH }),
        getLastLaunchInfo: () =>
          backendManager && typeof backendManager.getLastLaunchInfo === 'function'
            ? backendManager.getLastLaunchInfo()
            : null,
        quit: async (code) => {
          // 先停止提醒轮询与语音识别、结束 Java 子进程再退出，避免冒烟测试留下孤儿进程。
          isQuitting = true;
          stopReminderManager();
          cancelVoiceInput();
          try {
            if (backendManager) await backendManager.stop();
          } catch {
            /* ignore */
          }
          app.exit(code);
        },
      });
    } catch (err) {
      console.error('[desktop] smoke hook failed to attach:', err);
      stopReminderManager();
      cancelVoiceInput();
      app.exit(1);
    }
  }
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showMainWindow();
  });

  app.whenReady().then(onReady).catch((err) => {
    console.error('[desktop] startup failed:', err);
    app.quit();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    stopReminderManager();
    cancelVoiceInput();
    if (settingsService) settingsService.cancelActiveTest();
    if (backendManager) {
      backendManager.stop().catch(() => {});
    }
    activeNotifications.clear();
  });

  app.on('will-quit', () => {
    stopReminderManager();
    cancelVoiceInput();
    if (settingsService) settingsService.cancelActiveTest();
    if (tray) {
      try {
        tray.destroy();
      } catch {
        /* ignore */
      }
      tray = null;
    }
  });

  // 托盘常驻应用：窗口隐藏/关闭不退出；退出由托盘菜单或显式 app.quit 触发。
  app.on('window-all-closed', () => {});

  app.on('activate', () => {
    showMainWindow();
  });
}
