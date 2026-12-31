import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { CHANNELS } = require('../lib/ipc-handlers.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = path.resolve(__dirname, '..');
const PRELOAD_PATH = path.join(DESKTOP_DIR, 'preload.js');
const preloadSource = fs.readFileSync(PRELOAD_PATH, 'utf8');

const EXPECTED_API_KEYS = [
  'cancelVoiceInput',
  'clearClickHistory',
  'createTodo',
  'deleteTodo',
  'finishVoiceInput',
  'getBackendStatus',
  'getJob',
  'getLatestBriefing',
  'getPreferences',
  'getSettings',
  'hideWindow',
  'listTodos',
  'notifyReady',
  'onBackendStatus',
  'onCloseSettings',
  'onOpenSettings',
  'onTodoReminderAcknowledged',
  'onVoiceState',
  'onWindowShown',
  'openExternal',
  'openLogs',
  'recordNewsClick',
  'refresh',
  'retryBackend',
  'savePreferences',
  'saveSettings',
  'setSettingsPanelOpen',
  'startVoiceInput',
  'testAiConnection',
  'updateTodo',
];

function loadPreload() {
  const invokes = [];
  const listeners = new Map();
  const ipcRenderer = {
    invoke: (...args) => {
      invokes.push(args);
      return Promise.resolve({ ok: true, data: args });
    },
    on: (channel, listener) => {
      const list = listeners.get(channel) || [];
      list.push(listener);
      listeners.set(channel, list);
    },
    removeListener: (channel, listener) => {
      const list = listeners.get(channel) || [];
      listeners.set(
        channel,
        list.filter((item) => item !== listener),
      );
    },
    send: () => {
      throw new Error('preload 不应调用 ipcRenderer.send');
    },
    sendSync: () => {
      throw new Error('preload 不应调用 ipcRenderer.sendSync');
    },
  };
  let exposed = null;
  const contextBridge = {
    exposeInMainWorld: (name, api) => {
      exposed = { name, api };
    },
  };
  const sandbox = {
    require: (name) => {
      if (name !== 'electron') throw new Error(`preload 不应加载模块：${name}`);
      return { contextBridge, ipcRenderer };
    },
    console,
  };
  vm.runInNewContext(preloadSource, sandbox, { filename: PRELOAD_PATH });
  return { exposed, invokes, listeners, ipcRenderer };
}

test('preload: 只向 window 暴露 briefing，键集合有限且不含敏感能力', () => {
  const { exposed, ipcRenderer } = loadPreload();
  assert.ok(exposed, '应调用 contextBridge.exposeInMainWorld');
  assert.equal(exposed.name, 'briefing');

  const api = exposed.api;
  assert.deepEqual(Object.keys(api).sort(), EXPECTED_API_KEYS);
  assert.equal(Object.isFrozen(api), true);

  for (const key of Object.keys(api)) {
    assert.equal(typeof api[key], 'function', `${key} 应为函数`);
    assert.equal(/token|ipc|http|path|secret|require|process|electron|send/i.test(key), false, `键名 ${key} 不应泄露能力`);
  }

  // 不暴露令牌、环境变量或原始的 ipcRenderer / require / process
  assert.equal(api.ipcRenderer, undefined);
  assert.equal(api.require, undefined);
  assert.equal(api.process, undefined);
  assert.equal(api.token, undefined);
  assert.equal(api.getToken, undefined);
  assert.equal(api.send, undefined);
  assert.equal(api.invoke, undefined);
  assert.equal(Object.values(api).includes(ipcRenderer), false);
  assert.equal(Object.values(api).includes(ipcRenderer.invoke), false);
  assert.equal(JSON.stringify(Object.keys(api)).includes('token'), false);
});

test('preload: 每个业务方法映射到固定 IPC 通道与参数', async () => {
  const { exposed, invokes } = loadPreload();
  const api = exposed.api;
  const cases = [
    ['getLatestBriefing', [], [CHANNELS.LATEST]],
    ['refresh', [], [CHANNELS.GENERATE]],
    ['getJob', [42], [CHANNELS.JOB, 42]],
    ['listTodos', [], [CHANNELS.TODOS_LIST]],
    ['createTodo', [{ text: '写周报' }], [CHANNELS.TODOS_CREATE, { text: '写周报' }]],
    ['updateTodo', [7, { done: true }], [CHANNELS.TODOS_UPDATE, 7, { done: true }]],
    ['deleteTodo', [7], [CHANNELS.TODOS_DELETE, 7]],
    ['openExternal', ['https://example.com'], [CHANNELS.OPEN_EXTERNAL, 'https://example.com']],
    ['notifyReady', [{ headline: '标题' }], [CHANNELS.NOTIFY_READY, { headline: '标题' }]],
    ['startVoiceInput', [], [CHANNELS.VOICE_START]],
    ['finishVoiceInput', [], [CHANNELS.VOICE_FINISH]],
    ['cancelVoiceInput', [], [CHANNELS.VOICE_CANCEL]],
    ['getBackendStatus', [], [CHANNELS.BACKEND_STATUS]],
    ['retryBackend', [], [CHANNELS.RETRY_BACKEND]],
    ['openLogs', [], [CHANNELS.OPEN_LOGS]],
    ['hideWindow', [], [CHANNELS.HIDE_WINDOW]],
    ['getPreferences', [], [CHANNELS.PREFERENCES_GET]],
    ['savePreferences', [{ topics: ['ai'] }], [CHANNELS.PREFERENCES_SET, { topics: ['ai'] }]],
    ['recordNewsClick', [{ title: '标题' }], [CHANNELS.RECORD_NEWS_CLICK, { title: '标题' }]],
    ['getSettings', [], [CHANNELS.SETTINGS_GET]],
    ['saveSettings', [{ preferences: {} }], [CHANNELS.SETTINGS_SAVE, { preferences: {} }]],
    ['testAiConnection', [{ baseUrl: 'https://api.deepseek.com' }], [CHANNELS.SETTINGS_TEST_AI, { baseUrl: 'https://api.deepseek.com' }]],
    ['clearClickHistory', [], [CHANNELS.SETTINGS_CLEAR_CLICK_HISTORY]],
    ['setSettingsPanelOpen', [true], [CHANNELS.SETTINGS_SET_PANEL_OPEN, true]],
  ];
  const seenChannels = new Set();
  for (const [method, args, expected] of cases) {
    const result = await api[method](...args);
    assert.deepEqual(invokes.at(-1), expected, `${method} 的调用参数`);
    assert.deepEqual(result, { ok: true, data: expected });
    seenChannels.add(expected[0]);
  }
  // 覆盖全部调用型通道
  const invokeChannels = Object.values(CHANNELS).filter(
    (channel) =>
      channel !== CHANNELS.BACKEND_STATUS_EVENT &&
      channel !== CHANNELS.WINDOW_SHOWN_EVENT &&
      channel !== CHANNELS.TODO_REMINDER_ACKED_EVENT &&
      channel !== CHANNELS.VOICE_STATE_EVENT &&
      channel !== CHANNELS.SETTINGS_OPEN_EVENT &&
      channel !== CHANNELS.SETTINGS_CLOSE_EVENT,
  );
  assert.deepEqual([...seenChannels].sort(), [...invokeChannels].sort());
});

test('preload: 状态订阅只监听固定事件、支持取消且回调异常不冒泡', () => {
  const { exposed, listeners } = loadPreload();
  const api = exposed.api;

  const received = [];
  const unsubscribe = api.onBackendStatus((payload) => received.push(payload));
  assert.equal(typeof unsubscribe, 'function');
  assert.equal(listeners.get(CHANNELS.BACKEND_STATUS_EVENT).length, 1);

  const listener = listeners.get(CHANNELS.BACKEND_STATUS_EVENT)[0];
  listener({}, { state: 'ready', message: 'ok', seq: 2 });
  assert.deepEqual(received, [{ state: 'ready', message: 'ok', seq: 2 }]);
  unsubscribe();
  assert.equal(listeners.get(CHANNELS.BACKEND_STATUS_EVENT).length, 0);

  // 非函数回调不注册
  const noop = api.onBackendStatus('not-a-function');
  assert.equal(typeof noop, 'function');
  assert.equal((listeners.get(CHANNELS.BACKEND_STATUS_EVENT) || []).length, 0);

  // 回调抛错不应影响主进程推送
  api.onBackendStatus(() => {
    throw new Error('renderer callback boom');
  });
  const throwingListener = listeners.get(CHANNELS.BACKEND_STATUS_EVENT)[0];
  assert.doesNotThrow(() => throwingListener({}, { state: 'failed' }));

  // onWindowShown 监听 app:shown
  const shownEvents = [];
  const offShown = api.onWindowShown((payload) => shownEvents.push(payload));
  assert.equal(listeners.get(CHANNELS.WINDOW_SHOWN_EVENT).length, 1);
  listeners.get(CHANNELS.WINDOW_SHOWN_EVENT)[0]({}, { at: 123 });
  assert.deepEqual(shownEvents, [{ at: 123 }]);
  offShown();
  assert.equal(listeners.get(CHANNELS.WINDOW_SHOWN_EVENT).length, 0);

  // onTodoReminderAcknowledged 只监听提醒确认推送，透传仅含 id 的 payload
  const reminderAckEvents = [];
  const offReminderAck = api.onTodoReminderAcknowledged((payload) => reminderAckEvents.push(payload));
  assert.equal(listeners.get(CHANNELS.TODO_REMINDER_ACKED_EVENT).length, 1);
  listeners.get(CHANNELS.TODO_REMINDER_ACKED_EVENT)[0]({}, { id: 42 });
  assert.deepEqual(reminderAckEvents, [{ id: 42 }]);
  offReminderAck();
  assert.equal(listeners.get(CHANNELS.TODO_REMINDER_ACKED_EVENT).length, 0);

  // onVoiceState 只监听 voice:state，透传固定 payload
  const voiceStates = [];
  const offVoice = api.onVoiceState((payload) => voiceStates.push(payload));
  assert.equal(listeners.get(CHANNELS.VOICE_STATE_EVENT).length, 1);
  listeners.get(CHANNELS.VOICE_STATE_EVENT)[0]({}, { state: 'listening' });
  assert.deepEqual(voiceStates, [{ state: 'listening' }]);
  offVoice();
  assert.equal(listeners.get(CHANNELS.VOICE_STATE_EVENT).length, 0);

  // onOpenSettings / onCloseSettings 只监听设置推送通道
  const openEvents = [];
  const closeEvents = [];
  const offOpen = api.onOpenSettings((payload) => openEvents.push(payload));
  const offClose = api.onCloseSettings((payload) => closeEvents.push(payload));
  assert.equal(listeners.get(CHANNELS.SETTINGS_OPEN_EVENT).length, 1);
  assert.equal(listeners.get(CHANNELS.SETTINGS_CLOSE_EVENT).length, 1);
  listeners.get(CHANNELS.SETTINGS_OPEN_EVENT)[0]({}, {});
  listeners.get(CHANNELS.SETTINGS_CLOSE_EVENT)[0]({}, {});
  assert.deepEqual(openEvents, [{}]);
  assert.deepEqual(closeEvents, [{}]);
  offOpen();
  offClose();
  assert.equal(listeners.get(CHANNELS.SETTINGS_OPEN_EVENT).length, 0);
  assert.equal(listeners.get(CHANNELS.SETTINGS_CLOSE_EVENT).length, 0);
});

test('preload: 源码不读取令牌/环境变量、不直接联网、不使用 send/sendSync', () => {
  assert.equal(/BRIEFING_LOCAL_TOKEN|process\.env|process\.argv|process\.cwd/.test(preloadSource), false);
  assert.equal(/\bfetch\s*\(|XMLHttpRequest|WebSocket|node:http|require\(['"]http['"]\)/.test(preloadSource), false);
  assert.equal(/\.sendSync\s*\(|ipcRenderer\.send\s*\(/.test(preloadSource), false);
  assert.equal(/exposeInMainWorld\s*\(\s*['"](?!briefing['"])/.test(preloadSource), false);

  // 源码里出现的 invoke/subscribe 通道均在主进程 CHANNELS 白名单内
  const usedInvoke = [...preloadSource.matchAll(/\binvoke\('([^']+)'/g)].map((m) => m[1]);
  const usedSubscribe = [...preloadSource.matchAll(/\bsubscribe\('([^']+)'/g)].map((m) => m[1]);
  const allowedInvoke = new Set(Object.values(CHANNELS));
  for (const channel of [...usedInvoke, ...usedSubscribe]) {
    assert.equal(allowedInvoke.has(channel), true, `preload 使用了未定义通道 ${channel}`);
  }
  assert.ok(usedSubscribe.includes(CHANNELS.BACKEND_STATUS_EVENT));
  assert.ok(usedSubscribe.includes(CHANNELS.WINDOW_SHOWN_EVENT));
  assert.ok(usedSubscribe.includes(CHANNELS.TODO_REMINDER_ACKED_EVENT));
  assert.ok(usedSubscribe.includes(CHANNELS.VOICE_STATE_EVENT));
  assert.ok(usedSubscribe.includes(CHANNELS.SETTINGS_OPEN_EVENT));
  assert.ok(usedSubscribe.includes(CHANNELS.SETTINGS_CLOSE_EVENT));
});

test('main.js: 安全与启动配置符合要求（静态检查）', () => {
  const mainSource = fs.readFileSync(path.join(DESKTOP_DIR, 'main.js'), 'utf8');
  const expectPattern = (pattern, label) => {
    assert.ok(pattern.test(mainSource), `main.js 缺少配置：${label}`);
  };
  expectPattern(/const APP_NAME = 'briefing-card'/, 'app 名称 briefing-card');
  expectPattern(/app\.setName\(APP_NAME\)/, 'app.setName');
  expectPattern(/app\.setAppUserModelId\(/, 'AppUserModelId');
  expectPattern(/BRIEFING_DATA_DIR/, '数据目录覆盖');
  expectPattern(/BRIEFING_EXTERNAL_SERVER/, '外部服务模式');
  expectPattern(/BRIEFING_LOCAL_TOKEN/, '外部服务令牌');
  expectPattern(/resolveRuntimePaths\(/, '运行时路径解析（开发/打包）');
  expectPattern(/isPackaged:\s*app\.isPackaged/, '使用 app.isPackaged 区分开发/打包');
  expectPattern(/resourcesPath:\s*process\.resourcesPath/, '打包资源根 process.resourcesPath');
  expectPattern(/fixturesDir:\s*runtime\.fixturesDir/, 'fixtures 使用运行时路径');
  expectPattern(/serverJar:\s*runtime\.serverJar/, 'serverJar 使用运行时路径');
  expectPattern(/promptPath:\s*runtime\.promptPath\b/, 'promptPath 传给 BackendManager');
  expectPattern(/javaPath:\s*runtime\.javaPath/, 'javaPath 使用运行时路径');
  expectPattern(/cwd:\s*runtime\.cwd/, 'cwd 使用运行时路径');
  expectPattern(/getRuntimeInfo:/, 'smoke hook 读取运行时路径信息');
  expectPattern(/getLastLaunchInfo:/, 'smoke hook 读取最近启动诊断');
  expectPattern(/isOfflineMode/, '离线模式解析（默认 true，仅 BRIEFING_OFFLINE=false 启用在线）');
  expectPattern(
    /offline:\s*settingsService \? settingsService\.isOfflineEffective\(\) : isOfflineMode\(process\.env\.BRIEFING_OFFLINE\)/,
    '有效离线模式（设置页运行模式 + BRIEFING_OFFLINE 环境变量）',
  );
  expectPattern(/offlineProvider:\s*\(\)\s*=>/, '每次启动/重启后端动态注入运行模式');
  expectPattern(/isOfflineEffective\(\)/, 'SettingsService 提供有效离线模式解析');
  expectPattern(/settingsService\.markBackendReady\(/, '后端就绪时记录实际生效运行模式');
  expectPattern(/launchInfo\.offline === true/, '记录的是实际启动子进程时注入的离线模式而非当前设置目标');
  expectPattern(/settingsService\.markBackendStopped\(/, '后端停止/失败时记录后端不可用状态');
  expectPattern(/state === 'failed' \|\| state === 'stopped'/, '仅 failed/stopped 标记后端停止，正常重启 starting 不误伤');
  assert.equal(
    /state === 'starting'[\s\S]{0,120}markBackendStopped/.test(mainSource),
    false,
    'starting 期间不得标记后端停止（正常重启会先 starting 后 ready）',
  );
  expectPattern(/contextIsolation:\s*true/, 'contextIsolation');
  expectPattern(/nodeIntegration:\s*false/, 'nodeIntegration');
  expectPattern(/sandbox:\s*true/, 'sandbox');
  expectPattern(/setWindowOpenHandler\(\(\)\s*=>\s*\(\{\s*action:\s*'deny'\s*\}\)\)/, '禁止新窗口');
  expectPattern(/skipTaskbar:\s*true/, 'skipTaskbar');
  expectPattern(/alwaysOnTop:\s*true/, 'alwaysOnTop');
  expectPattern(/frame:\s*false/, '无边框');
  expectPattern(/const WINDOW_WIDTH = 420/, '窗口宽度');
  expectPattern(/const WINDOW_HEIGHT = 680/, '窗口高度');
  expectPattern(/label: '显示卡片'/, '托盘菜单-显示卡片');
  expectPattern(/label: '设置…'/, '托盘菜单-设置');
  expectPattern(/function openSettingsFromTray\(\)/, '托盘打开设置函数');
  expectPattern(/sendToRenderer\(CHANNELS\.SETTINGS_OPEN_EVENT/, '托盘推送打开设置事件');
  expectPattern(/label: '开机自启动'/, '托盘菜单-开机自启动');
  expectPattern(/label: '退出'/, '托盘菜单-退出');
  expectPattern(/getAutoStart\(/, '托盘菜单-读取开机自启动状态');
  expectPattern(/setAutoStart\(/, '托盘菜单-设置开机自启动状态');
  expectPattern(/TRAY_ICON_PATH/, '托盘图标路径引用');
  expectPattern(/const LOG_FILE_PATH = path\.join\(DATA_DIR, 'logs', 'server\.log'\)/, '固定日志文件路径');
  expectPattern(/function ensureServerLogFile\(\)/, '确保日志文件存在');
  expectPattern(/shell\.openPath\(logPath\)/, '用 shell.openPath 打开日志');
  expectPattern(/if \(envFlag\('BRIEFING_SMOKE_TEST'\)\) return true;/, '冒烟时不拉起外部编辑器');
  expectPattern(/openLogs: \(\) => openServerLog\(\)/, 'IPC 注入 openLogs');
  expectPattern(/getPreferences: \(\) => getPreferencesForRenderer\(\)/, 'IPC 注入内容偏好读取');
  expectPattern(/savePreferences: \(input\) => preferencesStore\.save\(input\)/, 'IPC 注入内容偏好保存');
  expectPattern(/recordNewsClick: \(input\) => preferencesStore\.recordClick\(input\)/, 'IPC 注入新闻点击记录');
  expectPattern(/require\('\.\/lib\/reminder-manager'\)/, '集成 ReminderManager');
  expectPattern(/new ReminderManager\(\{/, '实例化 ReminderManager');
  expectPattern(/notify: \(todo\) => showTodoReminder\(todo\)/, 'ReminderManager 使用 showTodoReminder 通知');
  expectPattern(/envFlag\('BRIEFING_DISABLE_REMINDERS'\)/, '支持 BRIEFING_DISABLE_REMINDERS 禁用开关');
  expectPattern(/process\.env\.BRIEFING_REMINDER_POLL_MS/, '支持 BRIEFING_REMINDER_POLL_MS 覆盖轮询间隔');
  expectPattern(/DEFAULT_REMINDER_POLL_MS/, '默认提醒轮询间隔常量');
  expectPattern(/status && status\.state === 'ready'/, '仅后端 ready 时启动提醒轮询');
  expectPattern(/reminderManager\.stop\(\)/, '后端非 ready 与退出时停止提醒轮询');
  expectPattern(/function showTodoReminder\(todo\)/, '限时待办系统通知函数');
  expectPattern(/title: dueMs <= Date\.now\(\) \? '待办已到期' : '待办即将到期'/, '到期/即将到期通知标题');
  expectPattern(/timeZone: 'Asia\/Shanghai'/, '通知正文按 Asia/Shanghai 格式化截止时间');
  expectPattern(/body: `\$\{text\} · 截止 \$\{dueText\}`/, '通知正文仅包含待办文本与截止时间');
  expectPattern(/todo\.reminder_mode === 'interval'[\s\S]*?title: '待办提醒'/, '间隔提醒使用独立通知文案');
  expectPattern(/isQuietHoursForSoftReminder\(\)/, '间隔提醒夜间静默');
  expectPattern(/hour >= 22 \|\| hour < 8/, '静默时段为北京时间 22:00–08:00');
  expectPattern(/onAcknowledged: \(todo\) => \{[\s\S]*?TODO_REMINDER_ACKED_EVENT/, '提醒成功 ack 后通知渲染进程刷新待办');
  expectPattern(/notification\.on\('click', \(\) => \{\s*showMainWindow\(\);/, '点击通知显示主窗口');
  expectPattern(/app\.on\('before-quit', \(\) => \{[\s\S]*?stopReminderManager\(\);/, 'before-quit 停止提醒轮询');
  expectPattern(/stopReminderManager\(\);[\s\S]*?app\.exit\(code\);/, 'app.exit 前停止提醒轮询');
  expectPattern(/require\('\.\/lib\/voice-input'\)/, '集成 VoiceInputManager');
  expectPattern(/new VoiceInputManager\(\{/, '实例化 VoiceInputManager');
  expectPattern(/scriptPath:\s*runtime\.voiceScriptPath/, '语音脚本使用运行时路径');
  expectPattern(/engineDir:\s*runtime\.voiceEngineDir/, '本地语音识别引擎使用运行时路径');
  expectPattern(/cleanupStaleVoiceTempDirs\(\)/, '启动时清理遗留语音临时目录');
  expectPattern(
    /cleanupStaleVoiceTempDirs\(\{\s*tmpDir:\s*runtime\.voiceEngineDir,\s*maxAgeMs:\s*0\s*\}\)/,
    '启动时无条件清理引擎目录遗留回退 WAV',
  );
  expectPattern(/powershellPath:\s*resolvePowerShellPath\(\)/, 'PowerShell 使用 System32 绝对路径解析');
  expectPattern(/taskkillPath:\s*resolveTaskkillPath\(\)/, 'taskkill 使用 System32 绝对路径解析');
  expectPattern(/function resolveTaskkillPath\(\)/, '提供 resolveTaskkillPath');
  expectPattern(/sendToRenderer\(CHANNELS\.VOICE_STATE_EVENT,\s*\{\s*state:\s*'listening'\s*\}\)/, '语音状态复用 sendToRenderer');
  expectPattern(/disabled:\s*envFlag\('BRIEFING_DISABLE_VOICE'\)/, '支持 BRIEFING_DISABLE_VOICE 禁用语音');
  expectPattern(/voice:\s*voiceInput/, 'IPC 注入 voice');
  expectPattern(/notifyVoiceState:\s*\(next\) => \{/, 'IPC 注入语音状态推送');
  expectPattern(/CHANNELS\.VOICE_STATE_EVENT/, '语音状态使用固定推送通道');
  expectPattern(/function cancelVoiceInput\(\)/, '可取消进行中的语音识别');
  expectPattern(/cancelVoiceInput\(\);\s*\n\s*if \(!mainWindow \|\| mainWindow\.isDestroyed\(\)\) return;/, '隐藏窗口前取消语音');
  expectPattern(/mainWindow\.on\('blur'[\s\S]*?cancelVoiceInput\(\)/, '失焦隐藏前取消语音');
  expectPattern(/app\.on\('before-quit'[\s\S]*?cancelVoiceInput\(\)/, '退出前取消语音');
  expectPattern(/app\.on\('will-quit'[\s\S]*?cancelVoiceInput\(\)/, 'will-quit 取消语音');

  // 设置页主进程集成与安全边界
  expectPattern(/const \{ AiSettingsStore \} = require\('\.\/lib\/ai-settings'\)/, '集成 AiSettingsStore');
  expectPattern(/const \{ SettingsService \} = require\('\.\/lib\/settings-service'\)/, '集成 SettingsService');
  expectPattern(/function setupSettings\(\)/, '初始化设置服务');
  expectPattern(/new AiSettingsStore\(DATA_DIR, \{ safeStorage \}\)/, '使用 safeStorage 加密存储');
  expectPattern(/new SettingsService\(\{/, '实例化 SettingsService');
  expectPattern(/llmEnvProvider:/, '后端注入 LLM env provider');
  expectPattern(/settings:\s*settingsService/, 'IPC 注入 settings 服务');
  expectPattern(/function closeSettingsForHide\(\)/, '显式隐藏时清理设置草稿/测试');
  expectPattern(/sendToRenderer\(CHANNELS\.SETTINGS_CLOSE_EVENT/, '隐藏时推送关闭设置事件');
  expectPattern(/keepOpenOnBlur\(\) \|\| settingsPanelOpen/, '设置面板打开期间暂停失焦隐藏');
  expectPattern(/settingsService\.cancelActiveTest\(\)/, '退出/隐藏时取消在途测试连接');
  expectPattern(/function hideMainWindow\(\)[\s\S]*?closeSettingsForHide\(\)/, '隐藏窗口时关闭设置面板');
  assert.equal(/setUsePlainTextEncryption/.test(mainSource), false, '禁止启用 safeStorage 明文加密降级');

  // 安装器：每次安装/升级都创建桌面快捷方式（即使此前被手动删除）与开始菜单快捷方式。
  const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, 'package.json'), 'utf8'));
  assert.equal(pkg.build.nsis.createDesktopShortcut, 'always', 'NSIS 应始终创建桌面快捷方式');
  assert.equal(pkg.build.nsis.createStartMenuShortcut, true, 'NSIS 应创建开始菜单快捷方式');
  assert.equal(pkg.build.nsis.shortcutName, 'AI Briefing', '快捷方式名称');

  // 主进程不得把令牌写进日志/状态；系统通知配置不包含令牌
  assert.equal(/console\.(log|error|warn)\([^)]*token/i.test(mainSource), false);
  assert.equal(
    /new Notification\(\{[\s\S]*?\}\)/.test(mainSource) &&
      /token/i.test(/new Notification\(\{[\s\S]*?\}\)/.exec(mainSource)[0]),
    false,
    '系统通知标题/正文/图标配置不应包含 token',
  );

  // ReminderManager 不读取/打印 LLM key，不记录待办全文或后端错误消息
  const reminderSource = fs.readFileSync(path.join(DESKTOP_DIR, 'lib', 'reminder-manager.js'), 'utf8');
  assert.equal(reminderSource.includes('BRIEFING_LLM_API_KEY'), false);
  assert.equal(reminderSource.includes('DEEPSEEK_API_KEY'), false);
  assert.equal(reminderSource.includes('todo.text'), false);
  assert.equal(/console\.(log|error|warn)\(/.test(reminderSource), false, 'ReminderManager 日志必须走统一安全 logger');
  const logCalls = [...reminderSource.matchAll(/this\._log\(([^)]*)\)/g)].map((match) => match[1].trim());
  assert.ok(logCalls.length >= 1);
  for (const arg of logCalls) {
    assert.match(arg, /^'\[reminders\][^']*'$/, '提醒日志只允许固定文案，不拼接待办/错误/message/token');
  }

  const voiceManagerSource = fs.readFileSync(path.join(DESKTOP_DIR, 'lib', 'voice-input.js'), 'utf8');
  assert.equal(/console\.(log|error|warn)\(/.test(voiceManagerSource), false, '语音管理器日志必须走固定文案 logger');
  assert.equal(voiceManagerSource.includes('BRIEFING_LLM_API_KEY'), false);
  assert.equal(voiceManagerSource.includes('DEEPSEEK_API_KEY'), false);
  assert.equal(/innerHTML|eval\(|new Function/.test(voiceManagerSource), false);

  const runtimePathsSource = fs.readFileSync(path.join(DESKTOP_DIR, 'lib', 'runtime-paths.js'), 'utf8');
  for (const [pattern, label] of [
    [/BRIEFING_SERVER_JAR/, 'BRIEFING_SERVER_JAR 覆盖'],
    [/BRIEFING_FIXTURES_DIR/, 'BRIEFING_FIXTURES_DIR 覆盖'],
    [/BRIEFING_LLM_PROMPT_PATH/, 'BRIEFING_LLM_PROMPT_PATH 覆盖'],
    [/BRIEFING_JAVA/, 'BRIEFING_JAVA 覆盖'],
    [/BRIEFING_VOICE_SCRIPT/, 'BRIEFING_VOICE_SCRIPT 覆盖'],
    [/BRIEFING_VOICE_ENGINE_DIR/, 'BRIEFING_VOICE_ENGINE_DIR 覆盖'],
    [/'server', SERVER_JAR_NAME/, 'bundled server jar 路径'],
    [/'data', 'fixtures'/, 'bundled fixtures 路径'],
    [/'prompts', 'morning\.txt'/, 'bundled prompt 路径'],
    [/'voice', 'recognize\.ps1'/, 'bundled 语音脚本路径'],
    [/'jre', 'bin', 'java\.exe'/, 'bundled JRE 路径'],
    [/briefing-server-0\.1\.0\.jar/, 'jar 文件名'],
  ]) {
    assert.ok(pattern.test(runtimePathsSource), `runtime-paths.js 缺少配置：${label}`);
  }

  const backendSource = fs.readFileSync(path.join(DESKTOP_DIR, 'lib', 'backend-manager.js'), 'utf8');
  for (const name of [
    'BRIEFING_LOCAL_TOKEN',
    'BRIEFING_DATA_DIR',
    'BRIEFING_FIXTURES_DIR',
    'BRIEFING_PORT',
    'BRIEFING_OFFLINE',
    'BRIEFING_LLM_PROMPT_PATH',
  ]) {
    assert.ok(backendSource.includes(`${name}:`) || backendSource.includes(name), `backend-manager 应处理环境变量 ${name}`);
  }
  // backend-manager 对有效离线模式必须向子进程传 'true'/'false'（支持每次启动动态解析 offlineProvider）
  assert.ok(
    backendSource.includes("BRIEFING_OFFLINE: offline ? 'true' : 'false'"),
    'backend-manager 应按有效运行模式传 BRIEFING_OFFLINE=true/false',
  );
  assert.ok(
    /const offline = this\._resolveOffline\(\);/.test(backendSource),
    'backend-manager 启动子进程前应通过 _resolveOffline 解析运行模式',
  );
  assert.ok(
    backendSource.includes('const promptPath = this.promptPath || null;'),
    'backend-manager 应只使用已解析的 promptPath 选项作为 BRIEFING_LLM_PROMPT_PATH',
  );
  assert.equal(
    /process\.env\.BRIEFING_LLM_PROMPT_PATH/.test(backendSource),
    false,
    'backend-manager 不应直接读取原始 BRIEFING_LLM_PROMPT_PATH 环境变量（避免相对路径按子进程 cwd 解析）',
  );
  assert.ok(
    runtimePathsSource.includes('explicitPrompt'),
    'runtime-paths.js 应统一负责显式 BRIEFING_LLM_PROMPT_PATH 优先级与 path.resolve',
  );
  // LLM API key 仅由 Java 后端从继承的环境读取；桌面端主进程/preload 不直接读取或打印
  const preloadSource = fs.readFileSync(path.join(DESKTOP_DIR, 'preload.js'), 'utf8');
  for (const [source, label] of [
    [mainSource, 'main.js'],
    [backendSource, 'backend-manager.js'],
    [preloadSource, 'preload.js'],
    [reminderSource, 'reminder-manager.js'],
  ]) {
    assert.equal(source.includes('BRIEFING_LLM_API_KEY'), false, `${label} 不应直接读取 BRIEFING_LLM_API_KEY`);
    assert.equal(source.includes('DEEPSEEK_API_KEY'), false, `${label} 不应直接读取 DEEPSEEK_API_KEY`);
  }
});

test('渲染进程: 不使用 innerHTML 等危险注入方式，HTML 无内联脚本/事件', () => {
  const appSource = fs.readFileSync(path.join(DESKTOP_DIR, 'renderer', 'app.js'), 'utf8');
  assert.equal(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML\s*\(|document\.write\s*\(/.test(appSource), false);
  assert.equal(/\.srcdoc\s*=/.test(appSource), false);
  assert.match(appSource, /onTodoReminderAcknowledged\(\(\) => scheduleTodoReminderRefresh\(\)\)/);
  assert.match(appSource, /function scheduleTodoReminderRefresh\(\)/);
  // 渲染进程不直接发起网络请求
  assert.equal(/\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource/.test(appSource), false);

  const html = fs.readFileSync(path.join(DESKTOP_DIR, 'renderer', 'index.html'), 'utf8');
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'HTML 不应包含内联事件处理器');
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, 'HTML 不应包含内联脚本');
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /<script src="format\.js" defer><\/script>/);
  assert.match(html, /<script src="app\.js" defer><\/script>/);
  assert.match(html, /id="open-logs-button"/);
  assert.match(html, /查看日志/);
  assert.ok(appSource.includes('handleOpenLogs'), 'app.js 应绑定查看日志处理函数');
  assert.ok(appSource.includes('api.openLogs()'), 'app.js 应通过 preload 的 openLogs 打开日志');
  // 晚报待办提醒固定元素与 90s 轮询上限
  assert.match(html, /id="evening-todo-reminder"/);
  assert.match(html, /id="evening-todo-reminder-text"/);
  assert.ok(appSource.includes('eveningTodoReminder('), 'app.js 应调用本地模板计算晚报待办提醒');
  assert.ok(appSource.includes('const POLL_TIMEOUT_MS = 90000'), '手动刷新 job 轮询上限应为 90s');
  // 限时待办 UI：可选的北京时间 datetime-local 输入与提示
  assert.match(html, /id="todo-due-input"/);
  assert.match(html, /type="datetime-local"/);
  assert.match(html, /step="60"/);
  assert.match(html, /截止时间（北京时间，可选）/);
  assert.match(html, /临近截止时发送系统提醒/);
  assert.ok(appSource.includes('localDueInputToApi('), 'app.js 应通过 format.js 转换截止时间');
  assert.ok(appSource.includes('apiDueAtToLocalInput('), 'app.js 编辑模式应预填截止时间');
  assert.ok(appSource.includes('describeTodoSchedule('), 'app.js 应展示提醒策略、下一次提醒时间与模糊到期日期');
  assert.ok(appSource.includes('inferTodoTime('), 'app.js 应使用本地规则推断待办时间');
  assert.ok(appSource.includes('todo-snooze'), 'app.js 应提供稍后提醒入口');
  // 语音键入（只做识别录入，不自动创建待办）
  assert.match(html, /id="todo-voice"/);
  assert.match(html, /data-testid="todo-voice"/);
  assert.match(html, /id="voice-status"/);
  assert.match(html, /href="#i-mic"/);
  assert.ok(appSource.includes('handleVoiceClick'), 'app.js 应绑定语音键入按钮');
  assert.ok(appSource.includes('api.startVoiceInput()'), 'app.js 应通过 preload 启动语音识别');
  assert.ok(appSource.includes('api.cancelVoiceInput()'), 'app.js 应通过 preload 取消语音识别');
  assert.ok(appSource.includes('applyVoiceTranscript('), 'app.js 应把识别结果填入输入框而非自动提交');
  assert.ok(appSource.includes('mergeVoiceTranscript('), 'app.js 应通过纯函数合并语音文本与容量');
  assert.equal(/handleVoiceClick[\s\S]*?createTodo/.test(appSource.slice(appSource.indexOf('function handleVoiceClick'), appSource.indexOf('async function handleAddTodo'))), false, '语音识别回调不得自动创建待办');

  const css = fs.readFileSync(path.join(DESKTOP_DIR, 'renderer', 'style.css'), 'utf8');
  assert.match(css, /-webkit-app-region:\s*drag/);
  assert.match(css, /::-webkit-scrollbar/);
});

test('界面设计（Anthropic editorial）: 三套字体完全本地自托管且 CSP/许可完整', () => {
  const rendererDir = path.join(DESKTOP_DIR, 'renderer');
  const css = fs.readFileSync(path.join(rendererDir, 'style.css'), 'utf8');
  const html = fs.readFileSync(path.join(rendererDir, 'index.html'), 'utf8');
  const fontsDir = path.join(rendererDir, 'fonts');

  // 三套字体均有 @font-face，font-display: swap，src 仅指向本地 renderer/fonts/*.woff2
  for (const family of ['Newsreader', 'Instrument Sans', 'IBM Plex Mono']) {
    assert.ok(
      new RegExp(`@font-face\\s*\\{[^}]*font-family:\\s*'${family}'`).test(css),
      `style.css 缺少 ${family} 的 @font-face`,
    );
  }
  const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => m[1]);
  assert.equal(faces.length, 4, '仅声明实际使用的 Newsreader/Instrument Sans 常规与 IBM Plex Mono 400/500');
  assert.equal(/font-style:\s*italic/.test(css), false, '不应声明未使用的 italic 字体');
  assert.equal(fs.existsSync(path.join(fontsDir, 'newsreader-latin-standard-italic.woff2')), false);
  assert.equal(fs.existsSync(path.join(fontsDir, 'instrument-sans-latin-wght-italic.woff2')), false);
  for (const face of faces) {
    assert.match(face, /font-display:\s*swap/, '@font-face 必须使用 font-display: swap');
    const urls = [...face.matchAll(/url\(['"]?([^'")]+)['"]?\)/g)].map((m) => m[1]);
    assert.ok(urls.length > 0, '@font-face 缺少 src url');
    for (const url of urls) {
      assert.match(url, /^fonts\/[a-z0-9-]+\.woff2$/, `字体必须来自本地 renderer/fonts：${url}`);
      assert.equal(fs.existsSync(path.join(rendererDir, url)), true, `字体文件不存在：${url}`);
      const buf = fs.readFileSync(path.join(rendererDir, url));
      assert.equal(buf.subarray(0, 4).toString('latin1'), 'wOF2', `${url} 不是合法 WOFF2`);
      assert.ok(buf.length > 1024, `${url} 体积异常`);
    }
    assert.match(face, /unicode-range:/, '@font-face 应声明 latin unicode-range');
  }
  // CSS/HTML 不引用任何远程字体或外部网络地址（不使用 Google Fonts）
  assert.equal(/https?:\/\//i.test(css), false, 'style.css 不应包含外部 URL');
  assert.equal(/fonts\.googleapis|fonts\.gstatic|@import\s+url/i.test(css + html), false, '不应使用 Google Fonts/@import');
  assert.match(html, /font-src 'self'/, 'CSP 必须保持 font-src self');
  // 许可文件与来源说明
  for (const name of ['LICENSE-Newsreader.txt', 'LICENSE-InstrumentSans.txt', 'LICENSE-IBMPlexMono.txt', 'README.md']) {
    const file = path.join(fontsDir, name);
    assert.equal(fs.existsSync(file), true, `renderer/fonts 缺少 ${name}`);
  }
  assert.match(fs.readFileSync(path.join(fontsDir, 'LICENSE-Newsreader.txt'), 'utf8'), /SIL Open Font License/);
  assert.match(fs.readFileSync(path.join(fontsDir, 'LICENSE-InstrumentSans.txt'), 'utf8'), /SIL Open Font License/);
  assert.match(fs.readFileSync(path.join(fontsDir, 'LICENSE-IBMPlexMono.txt'), 'utf8'), /SIL Open Font License/);
  // desktop/package.json 不引入字体 npm 运行时依赖
  const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, 'package.json'), 'utf8'));
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const deps = pkg[field] || {};
    assert.equal(Object.keys(deps).some((key) => /fontsource|font/i.test(key)), false, `package.json ${field} 不应包含字体依赖`);
  }
});

test('界面设计（Anthropic editorial）: tokens、字体角色、色彩语义与窗口背景一致', () => {
  const rendererDir = path.join(DESKTOP_DIR, 'renderer');
  const css = fs.readFileSync(path.join(rendererDir, 'style.css'), 'utf8');
  const mainSource = fs.readFileSync(path.join(DESKTOP_DIR, 'main.js'), 'utf8');
  const rootMatch = /:root\s*\{([\s\S]*?)\n\}/.exec(css);
  assert.ok(rootMatch, '缺少 :root tokens');
  const root = rootMatch[1];
  const token = (name) => {
    const match = new RegExp(`${name}:\\s*([^;]+);`).exec(root);
    assert.ok(match, `缺少 token ${name}`);
    return match[1].trim();
  };

  // 字体角色：Newsreader（serif）/ Instrument Sans（sans）/ IBM Plex Mono（mono）且带 CJK 回退
  assert.match(token('--font-serif'), /^'Newsreader'/);
  assert.match(token('--font-sans'), /^'Instrument Sans'/);
  assert.match(token('--font-mono'), /^'IBM Plex Mono'/);
  assert.match(token('--font-serif'), /SimSun|Songti|serif/);
  assert.match(token('--font-sans'), /YaHei|PingFang|sans-serif/);

  // 暖象牙纸面 / 石板文字 / clay 克制强调 / muted sky 辅助 / 独立错误色
  assert.equal(token('--color-bg').toLowerCase(), '#f7f5ef');
  assert.equal(token('--color-surface').toLowerCase(), '#fcfbf8');
  assert.equal(token('--color-text').toLowerCase(), '#1f1f1d');
  assert.equal(token('--color-text-muted').toLowerCase(), '#625f58');
  assert.equal(token('--color-border').toLowerCase(), '#d8d4c9');
  assert.equal(token('--color-clay').toLowerCase(), '#c96442');
  assert.equal(token('--color-clay-strong').toLowerCase(), '#b4552f');
  assert.equal(token('--color-sky').toLowerCase(), '#6a8fa8');
  const danger = token('--color-danger').toLowerCase();
  assert.notEqual(danger, token('--color-clay').toLowerCase(), '错误态不得复用 clay');
  assert.notEqual(danger, token('--color-clay-strong').toLowerCase(), '错误态不得复用 clay');
  assert.equal(token('--color-focus').toLowerCase(), '#b4552f');

  // 暗色 warm-black desk tokens 与亮色结构一致
  const darkMatch = /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{([\s\S]*?)\n\}/.exec(css);
  assert.ok(darkMatch, '缺少 prefers-color-scheme: dark tokens');
  assert.match(darkMatch[1], /--color-bg:\s*#1b1a18/);
  assert.match(darkMatch[1], /--color-text:\s*#ede9e0/);
  assert.match(darkMatch[1], /--color-clay-strong:\s*#e08a6b/);
  assert.match(darkMatch[1], /--color-on-clay:\s*#1b1a18/);
  assert.match(darkMatch[1], /--color-danger:\s*#eb9c8c/);

  // 无渐变/重阴影/发光/玻璃拟态；不保留旧蓝紫配色
  assert.equal(/linear-gradient|radial-gradient|conic-gradient|backdrop-filter/i.test(css), false, '不应使用渐变/玻璃拟态');
  assert.equal(/#2563eb|#3b82f6|#4f46e5|#6366f1|#7c3aed|#8b5cf6|#f3f5f9/i.test(css), false, '不应保留旧蓝紫配色');

  // 字体角色落到实际选择器：serif 标题 / sans 操作 / mono 数据 + tabular-nums
  const rule = (selector) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
    assert.ok(match, `缺少样式规则 ${selector}`);
    return match[1];
  };
  assert.match(rule('.headline'), /font-family:\s*var\(--font-serif\)/);
  assert.match(rule('.news-title'), /font-family:\s*var\(--font-serif\)/);
  assert.match(rule('.section-title'), /font-family:\s*var\(--font-serif\)/);
  assert.match(rule('.button'), /font-family:\s*var\(--font-sans\)/);
  assert.match(rule('.news-summary'), /font-family:\s*var\(--font-sans\)/);
  assert.match(rule('.weather-temp'), /font-family:\s*var\(--font-mono\)/);
  assert.match(rule('.weather-temp'), /font-variant-numeric:\s*tabular-nums/);
  assert.match(rule('.generated-at'), /font-family:\s*var\(--font-mono\)/);
  assert.match(rule('.news-time'), /font-variant-numeric:\s*tabular-nums/);
  assert.match(rule('.footer-status-text'), /font-family:\s*var\(--font-mono\)/);
  assert.ok((css.match(/font-variant-numeric:\s*tabular-nums/g) || []).length >= 8, 'mono 数据元素应启用 tabular-nums');

  // 可访问性：focus-visible、reduced-motion、非纯直角（Anthropic 产品感）
  assert.match(css, /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--color-focus\)[^}]*outline-offset:\s*2px/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(css, /--radius-md:\s*10px/);
  assert.match(css, /--radius-lg:\s*14px/);
  assert.ok((css.match(/box-shadow:/g) || []).length <= 4, '仅允许极轻的 toast/边缘阴影');

  // F1/F2/F3 回归防护：摘要不得静默截断；禁用/忙碌按钮不使用整体 opacity；小标签至少 11px
  assert.equal(/-webkit-line-clamp|line-clamp\s*:/.test(css), false, '新闻摘要不得被 line-clamp 截断');
  assert.match(rule('.news-summary'), /overflow-wrap:\s*anywhere/);
  const disabledButtonRule = rule('.button:disabled');
  assert.match(disabledButtonRule, /opacity:\s*1\s*;/, '禁用按钮不得整体淡化');
  assert.equal(/opacity:\s*0\.\d/.test(disabledButtonRule), false);
  assert.match(css, /--text-2xs:\s*11px/);
  assert.match(css, /--text-xs:\s*11px/);
  assert.equal(/font-size:\s*(9|9\.5|10)px/.test(css), false, '不应再使用 9–10px 标签字号');

  // 窗口背景跟随系统亮暗，并保持 Windows 11 柔和圆角
  assert.match(mainSource, /WINDOW_BG_LIGHT = '#F7F5EF'/);
  assert.match(mainSource, /WINDOW_BG_DARK = '#1B1A18'/);
  assert.match(mainSource, /nativeTheme\.shouldUseDarkColors/);
  assert.match(mainSource, /backgroundColor:\s*windowBackgroundColor\(\)/);
  assert.match(mainSource, /nativeTheme\.on\('updated'/);
  assert.match(mainSource, /roundedCorners:\s*true/);
  assert.equal(mainSource.includes('#F3F5F9'), false, 'main.js 不应保留旧蓝灰背景');
});
