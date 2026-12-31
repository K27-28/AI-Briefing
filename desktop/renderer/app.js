/*
 * AI 简报渲染进程。
 *
 * 安全约定：
 * - 只通过 preload 暴露的 window.briefing 与主进程通信；
 * - 所有来自后端/fixture 的文本一律用 textContent / createTextNode 写入，禁止 innerHTML；
 * - 页面内不发起任何网络请求（CSP connect-src 'none'）。
 */
(function () {
  'use strict';

  const F = window.BriefingFormat;
  const H = window.BriefingHoliday;
  const api = window.briefing;

  const HOLIDAY_POLL_INTERVAL_MS = 60000;
  const POLL_INTERVAL_MS = 400;
  // 90s：在线模式下后端可能排队并重试 LLM（两次尝试各约 20s），60s 容易过早超时。
  const POLL_TIMEOUT_MS = 90000;
  const AUTO_REFRESH_INTERVAL_MS = 1800;
  const TOAST_DURATION_MS = 3600;
  const TODO_ERROR_DURATION_MS = 8000;
  const FORM_ERROR_DURATION_MS = 3500;
  const SILENT_RELOAD_MIN_INTERVAL_MS = 2500;
  // 恢复默认话题只在前端把草稿勾选为这三项（与 preferences.json 默认值一致），保存仍由主进程写入。
  const DEFAULT_SETTINGS_TOPICS = ['ai', 'dev', 'product'];

  const state = {
    backend: { state: 'idle', message: '', seq: null },
    backendSeq: null,
    backendReady: false,
    retryingBackend: false,
    openingLogs: false,
    fatal: null,
    loadedOnce: false,
    latest: null,
    latestError: null,
    latestLoading: false,
    todos: [],
    todosLoaded: false,
    todosLoading: false,
    todosError: null,
    todoInference: null,
    todoInferenceDismissed: false,
    todoManualDueOpen: false,
    creatingTodo: false,
    voiceListening: false,
    voiceReady: false,
    voiceFinishing: false,
    voiceStopping: false,
    pendingTodoIds: new Set(),
    editingTodoId: null,
    editingDraft: null,
    editingDueDraft: null,
    focusEditId: null,
    generating: false,
    activeJobId: null,
    autoPollTimer: null,
    loadSeq: 0,
    lastLoadAt: 0,
    preferences: {
      loaded: false,
      catalog: [],
      selected: new Set(),
      onboarded: true,
      open: false,
      required: false,
      saving: false,
    },
    settings: {
      open: false,
      phase: 'idle', // idle | loading | load-error | ready
      saving: false,
      applyingRestart: false,
      savedLocked: false,
      testing: false,
      testStale: false,
      clearingHistory: false,
      confirm: null, // null | 'resetTopics' | 'clearHistory' | 'clearKey'
      discardOpen: false,
      discardReturnFocus: null,
      returnFocus: null,
      loadSeq: 0,
      saveRunId: 0,
      testRunId: 0,
      clearRunId: 0,
      view: null,
      catalog: [],
      baseline: null,
      draft: null,
      applyErrorText: '',
    },
  };

  /** @type {Record<string, HTMLElement>} */
  const els = {};
  let formErrorTimer = null;
let todoErrorTimer = null;
let voiceStatusTimer = null;
let todoReminderRefreshTimer = null;
  let preferencesLoadPromise = null;
  let holidayMidnightTimer = null;
  let holidayPollTimer = null;
  let holidayAppliedKey = '';

  // -------------------------------------------------------------------------
  // 基础工具
  // -------------------------------------------------------------------------

  function byId(id) {
    const node = document.getElementById(id);
    if (!node) throw new Error(`缺少界面元素 #${id}`);
    return node;
  }

  function show(node, visible) {
    node.hidden = !visible;
  }

  function createEl(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function createIcon(name, extraClass) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', extraClass ? `icon ${extraClass}` : 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#i-${name}`);
    svg.appendChild(use);
    return svg;
  }

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** 调用 preload API，保证永远 resolve 为 {ok,data} 或 {ok:false,error}。 */
  async function safeCall(fn) {
    try {
      const result = await fn();
      if (result && typeof result === 'object' && typeof result.ok === 'boolean') {
        return result;
      }
      return { ok: false, error: { code: 'INVALID_RESPONSE', message: '主进程返回了无效的数据' } };
    } catch {
      return { ok: false, error: { code: 'IPC_ERROR', message: '无法与主进程通信' } };
    }
  }

  function isBackendDownError(error) {
    return Boolean(error && (error.code === 'BACKEND_UNAVAILABLE' || error.code === 'BACKEND_TIMEOUT'));
  }

  // -------------------------------------------------------------------------
  // 节假日主题（北京时间，节假日当天及前后 3 天自动切换）
  // -------------------------------------------------------------------------

  function currentHolidayInfo(now) {
    if (!H || typeof H.getHolidayForDate !== 'function') return null;
    return H.getHolidayForDate(now === undefined ? Date.now() : now);
  }

  function holidayKey(info) {
    return info ? `${info.id}:${info.holidayDate}:${info.phase}` : '';
  }

  function applyHolidayTheme(now) {
    const root = document.documentElement;
    const info = currentHolidayInfo(now);
    if (info) {
      root.dataset.holiday = info.id;
    } else {
      delete root.dataset.holiday;
    }
    if (els.holidayBadge) {
      if (info) {
        els.holidayBadge.textContent = info.badgeText;
        els.holidayBadge.title = info.badgeText;
        show(els.holidayBadge, true);
      } else {
        els.holidayBadge.textContent = '';
        els.holidayBadge.removeAttribute('title');
        show(els.holidayBadge, false);
      }
    }
    holidayAppliedKey = holidayKey(info);
    return info;
  }

  function scheduleHolidayMidnightRefresh() {
    if (holidayMidnightTimer !== null) clearTimeout(holidayMidnightTimer);
    const delay =
      H && typeof H.msUntilNextShanghaiMidnight === 'function'
        ? H.msUntilNextShanghaiMidnight(Date.now())
        : HOLIDAY_POLL_INTERVAL_MS;
    holidayMidnightTimer = setTimeout(() => refreshHolidayTheme(), delay);
  }

  function refreshHolidayTheme(now) {
    const info = applyHolidayTheme(now);
    scheduleHolidayMidnightRefresh();
    return info;
  }

  function startHolidayTheme() {
    refreshHolidayTheme();
    if (holidayPollTimer === null) {
      // 休眠恢复 / 系统时间调整 / 定时器漂移的兜底：仅当日期或节日阶段变化时才更新 DOM
      holidayPollTimer = setInterval(() => {
        if (holidayKey(currentHolidayInfo()) !== holidayAppliedKey) refreshHolidayTheme();
      }, HOLIDAY_POLL_INTERVAL_MS);
    }
  }

  function modeOfLatest(latest) {
    if (!latest) return null;
    return F.briefingMode(latest);
  }

  function isAutoActive() {
    const mode = modeOfLatest(state.latest);
    return Boolean(mode && (mode.mode === 'refreshing' || mode.mode === 'generating'));
  }

  // -------------------------------------------------------------------------
  // Toast / 底部状态
  // -------------------------------------------------------------------------

  function showToast(message, kind, duration) {
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text) return;
    const tone = kind || 'info';
    const toast = createEl('div', tone === 'info' ? 'toast' : `toast ${tone}`);
    toast.setAttribute('role', tone === 'error' ? 'alert' : 'status');
    const iconName = tone === 'success' ? 'check' : tone === 'error' || tone === 'warn' ? 'alert' : 'bell';
    toast.append(createIcon(iconName), createEl('span', '', text));
    els.toastRegion.append(toast);
    while (els.toastRegion.children.length > 3) {
      els.toastRegion.firstElementChild.remove();
    }
    const ttl = Number.isFinite(duration) ? duration : TOAST_DURATION_MS;
    setTimeout(() => {
      toast.classList.add('leaving');
      setTimeout(() => toast.remove(), 220);
    }, ttl);
  }

  function setFooter(text, tone) {
    els.footerStatusText.textContent = text;
    els.footerStatusText.title = text;
    if (!tone) {
      show(els.footerDot, false);
      return;
    }
    show(els.footerDot, true);
    els.footerDot.className = tone === 'ok' ? 'status-dot' : `status-dot ${tone}`;
  }

  function computeChrome() {
    if (state.fatal) {
      return { disabled: true, busy: false, label: '立即刷新', status: '后端不可用', tone: 'danger' };
    }
    if (!state.backendReady) {
      return {
        disabled: true,
        busy: false,
        label: '立即刷新',
        status: state.backend.state === 'starting' ? '正在启动本地服务…' : '正在连接本地服务…',
        tone: 'info',
      };
    }
    const mode = modeOfLatest(state.latest);
    const autoActive = Boolean(mode && (mode.mode === 'refreshing' || mode.mode === 'generating'));

    if (state.generating) {
      return { disabled: true, busy: true, label: '生成中…', status: '正在生成简报…', tone: 'info' };
    }
    if (autoActive) {
      const queued = state.latest && state.latest.last_attempt && state.latest.last_attempt.status === 'queued';
      const status = mode.mode === 'refreshing' ? '正在刷新简报…' : queued ? '生成任务排队中…' : '正在生成简报…';
      return { disabled: true, busy: true, label: '生成中…', status, tone: 'info' };
    }
    if (!state.loadedOnce && state.latestLoading) {
      return { disabled: true, busy: false, label: '立即刷新', status: '正在加载简报…', tone: 'info' };
    }
    if (mode) {
      if (mode.mode === 'stale') {
        return { disabled: false, busy: false, label: '立即刷新', status: '上次更新失败', tone: 'warn' };
      }
      if (mode.mode === 'first-failed') {
        return { disabled: false, busy: false, label: '立即刷新', status: '首次生成失败', tone: 'danger' };
      }
      if (mode.mode === 'empty') {
        return { disabled: false, busy: false, label: '立即刷新', status: '暂无简报', tone: null };
      }
      if (state.latest && state.latest.briefing) {
        const time = F.formatTime(state.latest.briefing.generated_at, { seconds: true });
        return { disabled: false, busy: false, label: '立即刷新', status: `更新于 ${time}`, tone: 'ok' };
      }
    }
    return { disabled: false, busy: false, label: '立即刷新', status: '准备就绪', tone: 'ok' };
  }

  function renderFooter() {
    const chrome = computeChrome();
    els.refreshButton.disabled = chrome.disabled;
    els.refreshButton.classList.toggle('busy', Boolean(chrome.busy));
    els.refreshButton.setAttribute('aria-busy', chrome.busy ? 'true' : 'false');
    show(els.refreshSpinner, Boolean(chrome.busy));
    show(els.refreshIcon, !chrome.busy);
    els.refreshLabel.textContent = chrome.label;
    setFooter(chrome.status, chrome.tone);
  }

  function updateHeaderSubtitle() {
    const briefing = state.latest && state.latest.briefing;
    if (briefing && typeof briefing === 'object') {
      els.headerSubtitle.textContent = `${F.slotLabel(briefing.slot)} · ${F.formatDateCn(briefing.date)}`;
    } else {
      els.headerSubtitle.textContent = '你的每日信息速览';
    }
  }

  // -------------------------------------------------------------------------
  // 内容偏好（首次使用引导、后续调整、点击记录）
  // -------------------------------------------------------------------------

  function normalizeTopicSelection(topics, catalog) {
    const allowed = new Set(catalog.map((topic) => topic.id));
    const result = [];
    if (!Array.isArray(topics)) return result;
    for (const value of topics) {
      if (typeof value === 'string' && allowed.has(value) && !result.includes(value)) {
        result.push(value);
      }
    }
    return result;
  }

  function clearPreferencesError() {
    els.preferencesError.textContent = '';
    show(els.preferencesError, false);
  }

  function showPreferencesError(message) {
    els.preferencesError.textContent = message;
    show(els.preferencesError, true);
  }

  /** 首次引导与设置页共用的话题选项构建逻辑（同一目录、同一 label+checkbox 结构）。 */
  function buildTopicOption(topic, checked, testid, onChange) {
    const label = createEl('label', 'preference-option');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = topic.id;
    input.checked = Boolean(checked);
    if (testid) input.setAttribute('data-testid', testid);
    input.addEventListener('change', () => onChange(topic.id, input.checked, input));
    label.append(input, createEl('span', 'preference-label', topic.label));
    return label;
  }

  function renderPreferenceOptions() {
    els.preferencesOptions.replaceChildren();
    for (const topic of state.preferences.catalog) {
      els.preferencesOptions.append(
        buildTopicOption(topic, state.preferences.selected.has(topic.id), `preference-${topic.id}`, (id, checked) => {
          if (checked) state.preferences.selected.add(id);
          else state.preferences.selected.delete(id);
          clearPreferencesError();
        }),
      );
    }
  }

  function openPreferencesModal(required) {
    if (state.preferences.catalog.length === 0 || state.preferences.open) return;
    if (state.settings.open) closeSettingsPanel({ restoreFocus: false });
    // 偏好弹窗会把主界面设为 inert，先取消在途语音识别，避免结果写入被遮住的输入框。
    cancelVoiceIfListening();
    state.preferences.open = true;
    state.preferences.required = Boolean(required);
    clearPreferencesError();
    els.preferencesSave.disabled = false;
    els.preferencesSave.textContent = required ? '保存并开始' : '保存';
    show(els.preferencesCancel, !required);
    renderPreferenceOptions();
    show(els.preferencesModal, true);
    els.app.inert = true;
    const first = els.preferencesOptions.querySelector('input[type="checkbox"]');
    if (first) first.focus();
    else els.preferencesSave.focus();
  }

  function closePreferencesModal() {
    if (!state.preferences.open) return;
    state.preferences.open = false;
    state.preferences.required = false;
    state.preferences.saving = false;
    show(els.preferencesModal, false);
    els.app.inert = false;
    els.preferencesSave.disabled = false;
    els.settingsButton.focus();
  }

  function loadPreferences() {
    if (preferencesLoadPromise) return preferencesLoadPromise;
    preferencesLoadPromise = (async () => {
      const res = await safeCall(() => api.getPreferences());
      if (!res.ok || !res.data || typeof res.data !== 'object') {
        state.preferences.loaded = true;
        showToast('读取内容偏好失败，仍使用默认内容', 'warn');
        return;
      }
      const data = res.data;
      const catalog = Array.isArray(data.topicCatalog)
        ? data.topicCatalog.filter(
            (topic) => topic && typeof topic.id === 'string' && typeof topic.label === 'string',
          )
        : [];
      const seen = new Set();
      state.preferences.catalog = catalog.filter((topic) => {
        if (seen.has(topic.id)) return false;
        seen.add(topic.id);
        return true;
      });
      const selected = normalizeTopicSelection(data.topics, state.preferences.catalog);
      if (selected.length > 0) {
        state.preferences.selected = new Set(selected);
      } else {
        state.preferences.selected = new Set(state.preferences.catalog.map((topic) => topic.id));
      }
      state.preferences.onboarded = data.onboarded === true;
      state.preferences.loaded = true;
      if (!state.preferences.onboarded && state.preferences.catalog.length > 0) {
        openPreferencesModal(true);
      }
    })().finally(() => {
      preferencesLoadPromise = null;
    });
    return preferencesLoadPromise;
  }

  function handlePreferencesCancel() {
    if (state.preferences.required) return;
    closePreferencesModal();
  }

  async function handleSavePreferences() {
    if (state.preferences.saving) return;
    const topics = state.preferences.catalog
      .filter((topic) => state.preferences.selected.has(topic.id))
      .map((topic) => topic.id);
    if (topics.length === 0) {
      showPreferencesError('请至少选择一项内容偏好');
      return;
    }
    state.preferences.saving = true;
    els.preferencesSave.disabled = true;
    const res = await safeCall(() => api.savePreferences({ topics }));
    state.preferences.saving = false;
    els.preferencesSave.disabled = false;
    if (!res.ok) {
      showPreferencesError((res.error && res.error.message) || '保存内容偏好失败');
      return;
    }
    const data = res.data && typeof res.data === 'object' ? res.data : {};
    const saved = normalizeTopicSelection(data.topics, state.preferences.catalog);
    if (saved.length > 0) state.preferences.selected = new Set(saved);
    state.preferences.onboarded = true;
    closePreferencesModal();
    showToast('内容偏好已保存，将在下次生成简报时生效', 'success');
  }

  function recordNewsClick(item) {
    if (!item || typeof item !== 'object') return;
    const title = typeof item.title === 'string' ? item.title : '';
    if (!title) return;
    const payload = {
      title,
      summary: typeof item.summary === 'string' ? item.summary : '',
      source: typeof item.source === 'string' ? item.source : '',
    };
    safeCall(() => api.recordNewsClick(payload));
  }

  // -------------------------------------------------------------------------
  // 设置面板（内容偏好、点击历史、AI 自动摘要）
  // 安全约定：API Key 仅存在于 #settings-ai-key 输入框与局部变量中，
  // 不写入 state、浏览器持久化存储或日志；主进程返回的视图不含 Key。
  // -------------------------------------------------------------------------

  function toFiniteNonNegativeInt(value, fallback) {
    const num = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(num) || num < 0) return fallback;
    return Math.floor(num);
  }

  function sanitizeClickStats(raw) {
    const data = raw && typeof raw === 'object' ? raw : {};
    const lastAt =
      typeof data.lastAt === 'string' || (typeof data.lastAt === 'number' && Number.isFinite(data.lastAt))
        ? data.lastAt
        : null;
    return {
      count: toFiniteNonNegativeInt(data.count, 0),
      bytes: toFiniteNonNegativeInt(data.bytes, 0),
      lastAt,
      exists: data.exists === true,
    };
  }

  function sanitizeAiStored(raw) {
    const data = raw && typeof raw === 'object' ? raw : {};
    const timeoutNum = typeof data.timeoutMs === 'number' ? data.timeoutMs : Number(data.timeoutMs);
    const timeoutMs =
      Number.isFinite(timeoutNum) && timeoutNum > 0 ? Math.round(timeoutNum) : F.DEFAULT_AI_TIMEOUT_MS;
    return {
      enabled: typeof data.enabled === 'boolean' ? data.enabled : true,
      baseUrl:
        typeof data.baseUrl === 'string' && data.baseUrl.trim() ? data.baseUrl.trim() : F.DEFAULT_AI_BASE_URL,
      model: typeof data.model === 'string' && data.model.trim() ? data.model.trim() : F.DEFAULT_AI_MODEL,
      timeoutMs,
    };
  }

  /** 防御性归一化主进程返回的 SettingsView（字段缺失时回退安全默认值；不保留任何未知字段）。 */
  function sanitizeSettingsView(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const prefsRaw = raw.preferences && typeof raw.preferences === 'object' ? raw.preferences : {};
    const catalogRaw = Array.isArray(prefsRaw.topicCatalog) ? prefsRaw.topicCatalog : [];
    const seen = new Set();
    const catalog = [];
    for (const topic of catalogRaw) {
      if (!topic || typeof topic.id !== 'string' || typeof topic.label !== 'string') continue;
      if (seen.has(topic.id)) continue;
      seen.add(topic.id);
      catalog.push({ id: topic.id, label: topic.label });
    }
    if (catalog.length === 0) return null;

    const storageRaw = raw.storage && typeof raw.storage === 'object' ? raw.storage : {};
    const storage = {
      dataDir: typeof storageRaw.dataDir === 'string' ? storageRaw.dataDir : '',
      preferencesFile:
        typeof storageRaw.preferencesFile === 'string' && storageRaw.preferencesFile
          ? storageRaw.preferencesFile
          : 'preferences.json',
      interactionsFile:
        typeof storageRaw.interactionsFile === 'string' && storageRaw.interactionsFile
          ? storageRaw.interactionsFile
          : 'interactions.jsonl',
      settingsFile:
        typeof storageRaw.settingsFile === 'string' && storageRaw.settingsFile
          ? storageRaw.settingsFile
          : 'settings.json',
      keyFile:
        typeof storageRaw.keyFile === 'string' && storageRaw.keyFile
          ? storageRaw.keyFile
          : 'secrets/llm-key.dat',
    };

    const aiRaw = raw.ai && typeof raw.ai === 'object' ? raw.ai : {};
    const overridesRaw = aiRaw.overrides && typeof aiRaw.overrides === 'object' ? aiRaw.overrides : {};
    const overrides = {
      enabled: overridesRaw.enabled === true,
      baseUrl: overridesRaw.baseUrl === true,
      model: overridesRaw.model === true,
      timeoutMs: overridesRaw.timeoutMs === true,
      apiKey: overridesRaw.apiKey === true,
    };
    const sourcesRaw = aiRaw.sources && typeof aiRaw.sources === 'object' ? aiRaw.sources : {};
    const sources = {
      enabled: typeof sourcesRaw.enabled === 'string' ? sourcesRaw.enabled : 'default',
      baseUrl: typeof sourcesRaw.baseUrl === 'string' ? sourcesRaw.baseUrl : 'default',
      model: typeof sourcesRaw.model === 'string' ? sourcesRaw.model : 'default',
      timeoutMs: typeof sourcesRaw.timeoutMs === 'string' ? sourcesRaw.timeoutMs : 'default',
      apiKey: typeof sourcesRaw.apiKey === 'string' ? sourcesRaw.apiKey : 'none',
    };
    const offlineSettingRaw = aiRaw.offlineSetting && typeof aiRaw.offlineSetting === 'object' ? aiRaw.offlineSetting : {};
    const offlineSource = ['env', 'settings', 'default'].includes(offlineSettingRaw.source)
      ? offlineSettingRaw.source
      : 'default';
    const offlineEffective =
      typeof offlineSettingRaw.effective === 'boolean' ? offlineSettingRaw.effective : aiRaw.offline !== false;
    const offlineSetting = {
      stored: typeof offlineSettingRaw.stored === 'boolean' ? offlineSettingRaw.stored : aiRaw.offline !== false,
      effective: offlineEffective,
      target:
        typeof offlineSettingRaw.target === 'boolean' ? offlineSettingRaw.target : offlineEffective,
      pendingRestart: offlineSettingRaw.pendingRestart === true,
      source: offlineSource,
      envOverride: offlineSettingRaw.envOverride === true || offlineSource === 'env',
    };
    const apiKeyRaw = aiRaw.apiKey && typeof aiRaw.apiKey === 'object' ? aiRaw.apiKey : {};
    const keyStates = ['none', 'saved', 'undecryptable', 'unavailable'];
    const apiKey = {
      hasSavedKey: apiKeyRaw.hasSavedKey === true,
      keyState: keyStates.includes(apiKeyRaw.keyState) ? apiKeyRaw.keyState : 'none',
      encryptionAvailable: apiKeyRaw.encryptionAvailable !== false,
      source: typeof apiKeyRaw.source === 'string' ? apiKeyRaw.source : 'none',
      envKeyName: typeof apiKeyRaw.envKeyName === 'string' ? apiKeyRaw.envKeyName : '',
    };

    return {
      preferences: {
        onboarded: prefsRaw.onboarded === true,
        topics: normalizeTopicSelection(prefsRaw.topics, catalog),
        topicCatalog: catalog,
        clickPersonalization: prefsRaw.clickPersonalization !== false,
      },
      clickStats: sanitizeClickStats(raw.clickStats),
      storage,
      ai: {
        stored: sanitizeAiStored(aiRaw.stored),
        effective: sanitizeAiStored(aiRaw.effective || aiRaw.stored),
        sources,
        overrides,
        apiKey,
        offline: aiRaw.offline === true,
        offlineSetting,
        externalBackend: aiRaw.externalBackend === true,
        settingsExists: aiRaw.settingsExists === true,
        settingsWarning:
          typeof aiRaw.settingsWarning === 'string' && aiRaw.settingsWarning.trim()
            ? aiRaw.settingsWarning.trim()
            : null,
        warnings: Array.isArray(aiRaw.warnings)
          ? aiRaw.warnings.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
          : [],
      },
    };
  }

  function buildSettingsBaseline(view) {
    const catalog = view.preferences.topicCatalog;
    let topics = normalizeTopicSelection(view.preferences.topics, catalog);
    if (topics.length === 0) topics = normalizeTopicSelection(DEFAULT_SETTINGS_TOPICS, catalog);
    if (topics.length === 0) topics = catalog.map((topic) => topic.id);
    const stored = view.ai.stored;
    const offlineSetting = view.ai.offlineSetting || { stored: view.ai.offline !== false };
    return {
      topics,
      clickPersonalization: view.preferences.clickPersonalization === true,
      offline: offlineSetting.stored !== false,
      enabled: stored.enabled === true,
      baseUrl: stored.baseUrl,
      model: stored.model,
      timeout: String(stored.timeoutMs),
    };
  }

  function buildSettingsDraft(baseline) {
    return {
      topics: new Set(baseline.topics),
      clickPersonalization: baseline.clickPersonalization,
      offline: baseline.offline !== false,
      enabled: baseline.enabled,
      baseUrl: baseline.baseUrl,
      model: baseline.model,
      timeout: baseline.timeout,
      keyAction: 'keep', // keep | replace | clear
      clearPending: false, // 已确认“清除已保存 Key”：输入新值后清空时仍恢复为 clear
    };
  }

  function syncPreferencesFromView(view) {
    if (!view) return;
    const catalog = view.preferences.topicCatalog;
    if (Array.isArray(catalog) && catalog.length > 0) state.preferences.catalog = catalog;
    state.preferences.onboarded = view.preferences.onboarded === true;
    const selected = normalizeTopicSelection(view.preferences.topics, state.preferences.catalog);
    if (selected.length > 0) state.preferences.selected = new Set(selected);
  }

  function adoptPreferencesFromSettingsView(view) {
    if (!view) return;
    state.preferences.catalog = view.preferences.topicCatalog;
    state.preferences.onboarded = view.preferences.onboarded === true;
    const selected = normalizeTopicSelection(view.preferences.topics, view.preferences.topicCatalog);
    state.preferences.selected = new Set(
      selected.length > 0 ? selected : view.preferences.topicCatalog.map((topic) => topic.id),
    );
    state.preferences.loaded = true;
  }

  function settingsApiAvailable(name) {
    return Boolean(api && typeof api[name] === 'function');
  }

  function notifySettingsPanelOpen(open) {
    if (!settingsApiAvailable('setSettingsPanelOpen')) return;
    safeCall(() => api.setSettingsPanelOpen(Boolean(open)));
  }

  function fieldErrorEntry(kind) {
    if (kind === 'topics') return { el: els.settingsTopicsError, input: null };
    if (kind === 'baseUrl') return { el: els.settingsAiBaseUrlError, input: els.settingsAiBaseUrl };
    if (kind === 'model') return { el: els.settingsAiModelError, input: els.settingsAiModel };
    if (kind === 'timeout') return { el: els.settingsAiTimeoutError, input: els.settingsAiTimeout };
    if (kind === 'key') return { el: els.settingsAiKeyError, input: els.settingsAiKey };
    return null;
  }

  function setSettingsFieldError(kind, message) {
    const entry = fieldErrorEntry(kind);
    if (!entry) return;
    const text = typeof message === 'string' ? message.trim() : '';
    entry.el.textContent = text;
    show(entry.el, Boolean(text));
    if (entry.input) {
      if (text) entry.input.setAttribute('aria-invalid', 'true');
      else entry.input.removeAttribute('aria-invalid');
    }
  }

  function clearSettingsFieldErrors() {
    ['topics', 'baseUrl', 'model', 'timeout', 'key'].forEach((kind) => setSettingsFieldError(kind, ''));
  }

  function clearSettingsSaveError() {
    els.settingsSaveError.textContent = '';
    show(els.settingsSaveError, false);
  }

  function showSettingsSaveError(message) {
    const text = typeof message === 'string' ? message.trim() : '';
    els.settingsSaveError.textContent = text;
    show(els.settingsSaveError, Boolean(text));
  }

  function setClearHistoryError(message) {
    const text = typeof message === 'string' ? message.trim() : '';
    els.settingsClearHistoryError.textContent = text;
    show(els.settingsClearHistoryError, Boolean(text));
  }

  function setTestResult(text, tone) {
    const el = els.settingsAiTestResult;
    const message = typeof text === 'string' ? text : '';
    const kind = typeof tone === 'string' ? tone : 'idle';
    el.textContent = '';
    el.className = 'settings-test-result' + (kind !== 'idle' ? ` is-${kind}` : '');
    if (kind === 'error') {
      el.setAttribute('role', 'alert');
      el.setAttribute('aria-live', 'assertive');
    } else {
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
    }
    if (message) el.textContent = message;
  }

  function setKeyInputVisible(visible) {
    const shown = Boolean(visible);
    els.settingsAiKey.type = shown ? 'text' : 'password';
    els.settingsAiKeyToggle.setAttribute('aria-pressed', shown ? 'true' : 'false');
    els.settingsAiKeyToggle.setAttribute(
      'aria-label',
      shown ? '隐藏新输入的 API Key' : '显示新输入的 API Key',
    );
    els.settingsAiKeyToggle.title = shown ? '隐藏新输入的 API Key' : '显示新输入的 API Key';
    els.settingsAiKeyToggleLabel.textContent = shown ? '隐藏' : '显示';
    els.settingsAiKeyToggleIcon.setAttribute('href', shown ? '#i-eye-off' : '#i-eye');
  }

  function computeKeyStatus() {
    const s = state.settings;
    if (!s.view || !s.view.ai || !s.view.ai.apiKey) return null;
    const key = s.view.ai.apiKey;
    return F.formatAiKeyStatus({
      source: key.source,
      keyState: key.keyState,
      hasSavedKey: key.hasSavedKey,
      encryptionAvailable: key.encryptionAvailable,
      envKeyName: key.envKeyName,
      pendingClear: Boolean(s.draft && s.draft.keyAction === 'clear'),
    });
  }

  function renderSettingsKeyStatus() {
    const status = computeKeyStatus();
    if (!status) return;
    const s = state.settings;
    const replacing = Boolean(s.draft && s.draft.keyAction === 'replace' && els.settingsAiKey.value !== '');
    const primary = replacing ? '将保存新输入的 API Key（保存成功后生效）' : status.text;
    els.settingsAiKeyStatus.textContent = primary;
    els.settingsAiKeyStatus.dataset.tone = replacing ? 'saved' : status.tone;
    els.settingsAiKey.placeholder = status.placeholder;
    els.settingsAiKeyNote.textContent = status.detail || '';
    show(els.settingsAiKeyNote, Boolean(status.detail));
    show(els.settingsAiEncryptionWarning, Boolean(status.showEncryptionWarning));
    els.settingsAiKeyClear.disabled = !status.canClear || s.saving || s.savedLocked || s.phase !== 'ready';
    let clearTitle = '没有已保存的 API Key';
    if (status.canClear) clearTitle = '清除本机加密保存的 API Key';
    else if (s.draft && s.draft.keyAction === 'clear') clearTitle = '已标记清除，保存后生效';
    els.settingsAiKeyClear.title = clearTitle;
  }

  function renderSettingsTestButton() {
    const s = state.settings;
    const busy = Boolean(s.testing);
    const disabled = s.phase !== 'ready' || busy || s.saving || s.savedLocked;
    els.settingsTestAi.disabled = disabled;
    els.settingsTestAi.setAttribute('aria-busy', busy ? 'true' : 'false');
    els.settingsTestAi.classList.toggle('busy', busy);
    els.settingsTestAiLabel.textContent = busy ? '测试中…' : '测试连接';
  }

  function renderClickHistoryControls() {
    const s = state.settings;
    const count = s.view ? sanitizeClickStats(s.view.clickStats).count : 0;
    const locked = s.phase !== 'ready' || s.saving || s.savedLocked;
    const busy = Boolean(s.clearingHistory);
    els.settingsClearHistory.disabled = locked || busy || count <= 0;
    els.settingsClearHistoryCancel.disabled = busy;
    els.settingsClearHistoryApply.disabled = busy;
    els.settingsClearHistoryApply.textContent = busy ? '正在清空…' : '确认清空';
  }

  function buildClearHistoryConfirmText(count) {
    const n = typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    return `将永久删除本机全部 ${n} 条点击记录（interactions.jsonl），删除后无法恢复；已选话题不受影响。`;
  }

  function renderSettingsClickStats() {
    const s = state.settings;
    const stats = sanitizeClickStats(s.view ? s.view.clickStats : null);
    const view = F.formatClickStats(stats);
    els.settingsClickStats.textContent = view.fullText;
    els.settingsClickStats.dataset.empty = view.empty ? 'true' : 'false';
    els.settingsClearHistoryConfirmText.textContent = buildClearHistoryConfirmText(stats.count);
    renderClickHistoryControls();
  }

  function renderSettingsStorage() {
    const s = state.settings;
    if (!s.view) return;
    const storage = s.view.storage;
    els.settingsDataDir.textContent = storage.dataDir || '—';
    els.settingsPreferencesFile.textContent = storage.preferencesFile;
    els.settingsInteractionsFile.textContent = storage.interactionsFile;
    els.settingsAiSettingsFile.textContent = storage.settingsFile;
    els.settingsKeyFile.textContent = storage.keyFile;
  }

  function setOverrideNote(el, text) {
    el.textContent = text || '';
    show(el, Boolean(text));
  }

  function formatFieldSourceNote(ai, field, effectiveText) {
    if (!ai) return '';
    const overrides = ai.overrides || {};
    if (overrides[field] === true) {
      const base = F.formatEnvOverrideNotice(overrides, field);
      return `${base}（当前生效值：${effectiveText}）`;
    }
    if (ai.sources && ai.sources[field] === 'settings') {
      return `当前生效值来自设置页：${effectiveText}`;
    }
    return `当前使用默认值：${effectiveText}`;
  }

  function renderSettingsOverrides() {
    const s = state.settings;
    if (!s.view) return;
    const ai = s.view.ai;
    const effective = ai.effective || ai.stored;
    setOverrideNote(
      els.settingsAiEnabledOverride,
      formatFieldSourceNote(ai, 'enabled', effective.enabled ? '开启' : '关闭'),
    );
    setOverrideNote(els.settingsAiBaseUrlOverride, formatFieldSourceNote(ai, 'baseUrl', effective.baseUrl));
    setOverrideNote(els.settingsAiModelOverride, formatFieldSourceNote(ai, 'model', effective.model));
    setOverrideNote(
      els.settingsAiTimeoutOverride,
      formatFieldSourceNote(ai, 'timeoutMs', `${effective.timeoutMs} 毫秒`),
    );
  }

  function formatSettingsWarning(code) {
    if (code === 'corrupt') return '设置文件已损坏，已回退默认值';
    if (code === 'unsupported-version') return '设置文件版本不受支持，已回退默认值';
    return code;
  }

  function formatEnvWarning(code) {
    if (code === 'IGNORED_ENV:BRIEFING_LLM_ENABLED') {
      return '环境变量 BRIEFING_LLM_ENABLED 的值无效，已忽略并使用设置页/默认值';
    }
    if (code === 'INVALID_ENV:BRIEFING_LLM_BASE_URL') {
      return '环境变量 BRIEFING_LLM_BASE_URL 的值无效：测试连接会被拒绝，且不会回退到默认地址';
    }
    if (code === 'INVALID_ENV:BRIEFING_LLM_MODEL') {
      return '环境变量 BRIEFING_LLM_MODEL 的值无效：测试连接会被拒绝';
    }
    if (code === 'IGNORED_ENV:BRIEFING_LLM_TIMEOUT_MS') {
      return '环境变量 BRIEFING_LLM_TIMEOUT_MS 的值无效，已忽略并使用设置页/默认值';
    }
    if (code.startsWith('IGNORED_ENV:')) {
      return `环境变量 ${code.slice('IGNORED_ENV:'.length)} 的值无效，已忽略`;
    }
    if (code.startsWith('INVALID_ENV:')) {
      return `环境变量 ${code.slice('INVALID_ENV:'.length)} 的值无效`;
    }
    return code;
  }

  function renderSettingsNotices() {
    const s = state.settings;
    if (!s.view) return;
    const ai = s.view.ai;
    els.settingsOfflineNoticeText.textContent = F.formatOfflineNoticeText(ai);
    show(els.settingsOfflineNotice, ai.offline === true);
    show(els.settingsExternalNotice, ai.externalBackend === true);
    const warning = typeof ai.settingsWarning === 'string' ? ai.settingsWarning.trim() : '';
    els.settingsAiSettingsWarningText.textContent = warning
      ? `设置文件提示：${formatSettingsWarning(warning)}`
      : '';
    show(els.settingsAiSettingsWarning, Boolean(warning));
    const envWarnings = Array.isArray(ai.warnings) ? ai.warnings.map((code) => formatEnvWarning(code)) : [];
    els.settingsAiEnvWarningText.textContent = envWarnings.join('；');
    show(els.settingsAiEnvWarning, envWarnings.length > 0);
  }

  function renderSettingsEndpointPreview() {
    const draft = state.settings.draft;
    const preview = draft ? F.buildEndpointPreview(draft.baseUrl) : '';
    els.settingsAiEndpoint.textContent = preview || '—';
  }

  function renderSettingsTopics() {
    const s = state.settings;
    els.settingsTopics.replaceChildren();
    if (!s.draft || !s.catalog) return;
    const draft = s.draft;
    const fragment = document.createDocumentFragment();
    for (const topic of s.catalog) {
      fragment.append(
        buildTopicOption(topic, draft.topics.has(topic.id), `settings-topic-${topic.id}`, (id, checked) => {
          if (checked) draft.topics.add(id);
          else draft.topics.delete(id);
          setSettingsFieldError('topics', '');
          clearSettingsSaveError();
        }),
      );
    }
    els.settingsTopics.append(fragment);
  }

  function syncSettingsTopicCheckboxes() {
    const s = state.settings;
    if (!s.draft) return;
    const selected = s.draft.topics;
    const inputs = els.settingsTopics.querySelectorAll('input[type="checkbox"]');
    for (const input of inputs) input.checked = selected.has(input.value);
  }

  function renderSettingsForm() {
    const s = state.settings;
    if (!s.draft) return;
    const draft = s.draft;
    renderSettingsTopics();
    els.settingsClickPersonalization.checked = Boolean(draft.clickPersonalization);
    els.settingsClickPersonalization.setAttribute(
      'aria-checked',
      draft.clickPersonalization ? 'true' : 'false',
    );
    els.settingsAiEnabled.checked = Boolean(draft.enabled);
    els.settingsAiEnabled.setAttribute('aria-checked', draft.enabled ? 'true' : 'false');
    els.settingsOnlineMode.checked = draft.offline !== true;
    els.settingsOnlineMode.setAttribute('aria-checked', draft.offline !== true ? 'true' : 'false');
    els.settingsAiBaseUrl.value = draft.baseUrl;
    els.settingsAiModel.value = draft.model;
    els.settingsAiTimeout.value = draft.timeout;
  }

  function renderSettingsModeStatus() {
    const s = state.settings;
    if (!s.view) return;
    const ai = s.view.ai;
    const setting =
      ai.offlineSetting && typeof ai.offlineSetting === 'object'
        ? ai.offlineSetting
        : {
            stored: ai.offline !== false,
            effective: ai.offline !== false,
            target: ai.offline !== false,
            pendingRestart: false,
            source: 'default',
            envOverride: false,
          };
    const effectiveLabel = setting.effective ? '离线模式' : '在线模式';
    const sourceLabel = setting.envOverride
      ? '由环境变量 BRIEFING_OFFLINE 覆盖'
      : setting.source === 'settings'
        ? '来自设置页保存值'
        : '使用默认值';
    if (setting.pendingRestart) {
      const targetLabel = setting.target === false ? '在线模式' : '离线模式';
      els.settingsModeEffective.textContent =
        `当前生效：${effectiveLabel}；已保存为${targetLabel}，但本地服务尚未切换生效，请重新保存设置并重试重启本地服务`;
    } else {
      els.settingsModeEffective.textContent = `当前生效：${effectiveLabel}（${sourceLabel}）`;
    }
    if (setting.envOverride) {
      els.settingsOnlineModeOverride.textContent =
        `当前由环境变量 BRIEFING_OFFLINE 覆盖（生效值：${effectiveLabel}）；设置页修改在移除该环境变量前不生效`;
      show(els.settingsOnlineModeOverride, true);
    } else {
      els.settingsOnlineModeOverride.textContent = '';
      show(els.settingsOnlineModeOverride, false);
    }
  }

  function renderSettingsMeta() {
    if (!state.settings.view) return;
    renderSettingsNotices();
    renderSettingsOverrides();
    renderSettingsModeStatus();
    renderSettingsEndpointPreview();
    renderSettingsKeyStatus();
    renderSettingsClickStats();
    renderSettingsStorage();
  }

  function renderSettingsPhase() {
    const phase = state.settings.phase;
    show(els.settingsLoading, phase === 'loading');
    show(els.settingsLoadError, phase === 'load-error');
    show(els.settingsForm, phase === 'ready');
  }

  function renderSettingsFooter() {
    const s = state.settings;
    const ready = s.phase === 'ready';
    const busy = Boolean(s.saving);
    const locked = Boolean(s.savedLocked);
    els.settingsSave.disabled = !ready || busy || locked || s.testing || s.clearingHistory;
    els.settingsSave.textContent = busy ? '保存中…' : locked ? '已保存' : '保存设置';
    els.settingsSave.setAttribute('aria-busy', busy ? 'true' : 'false');
    els.settingsCancel.disabled = busy;
    els.settingsCancel.textContent = locked ? '关闭' : '取消';
    els.settingsClose.disabled = busy;
    show(els.settingsApplyStatus, Boolean(busy && s.applyingRestart));
    els.settingsForm.inert = Boolean(busy || locked);
    els.settingsPanel.setAttribute('aria-busy', busy ? 'true' : 'false');
    renderSettingsTestButton();
    const status = computeKeyStatus();
    els.settingsAiKeyClear.disabled = !status || !status.canClear || busy || locked || !ready;
    renderClickHistoryControls();
  }

  function resetSettingsConfirmDom() {
    show(els.settingsResetTopicsConfirm, false);
    show(els.settingsClearHistoryConfirm, false);
    show(els.settingsAiKeyClearConfirm, false);
    show(els.settingsDiscardConfirm, false);
    show(els.settingsApplyError, false);
    show(els.settingsApplyStatus, false);
    els.settingsApplyErrorText.textContent = '';
    state.settings.confirm = null;
    state.settings.discardOpen = false;
    state.settings.discardReturnFocus = null;
  }

  function resetSettingsPanelDom() {
    // 清空 Key 输入、草稿与迟到结果；关闭/重新打开/主进程强制隐藏时均调用。
    els.settingsAiKey.value = '';
    setKeyInputVisible(false);
    els.settingsAiBaseUrl.value = '';
    els.settingsAiModel.value = '';
    els.settingsAiTimeout.value = '';
    els.settingsTopics.replaceChildren();
    els.settingsAiEndpoint.textContent = '—';
    els.settingsAiKeyStatus.textContent = '未配置';
    els.settingsAiKeyStatus.dataset.tone = 'muted';
    els.settingsAiKeyNote.textContent = '';
    show(els.settingsAiKeyNote, false);
    els.settingsAiKey.placeholder = '未配置';
    show(els.settingsAiEncryptionWarning, false);
    els.settingsClickStats.textContent = '暂无点击记录';
    els.settingsClickStats.dataset.empty = 'true';
    els.settingsClearHistoryConfirmText.textContent = buildClearHistoryConfirmText(0);
    els.settingsDataDir.textContent = '—';
    els.settingsPreferencesFile.textContent = 'preferences.json';
    els.settingsInteractionsFile.textContent = 'interactions.jsonl';
    els.settingsAiSettingsFile.textContent = 'settings.json';
    els.settingsKeyFile.textContent = 'secrets/llm-key.dat';
    show(els.settingsOfflineNotice, false);
    show(els.settingsExternalNotice, false);
    show(els.settingsAiSettingsWarning, false);
    els.settingsAiSettingsWarningText.textContent = '';
    show(els.settingsAiEnvWarning, false);
    els.settingsAiEnvWarningText.textContent = '';
    setOverrideNote(els.settingsAiEnabledOverride, '');
    setOverrideNote(els.settingsAiBaseUrlOverride, '');
    setOverrideNote(els.settingsAiModelOverride, '');
    setOverrideNote(els.settingsAiTimeoutOverride, '');
    els.settingsAiAdvanced.open = false;
    els.settingsClickPersonalization.checked = false;
    els.settingsClickPersonalization.setAttribute('aria-checked', 'false');
    els.settingsAiEnabled.checked = false;
    els.settingsAiEnabled.setAttribute('aria-checked', 'false');
    els.settingsOnlineMode.checked = false;
    els.settingsOnlineMode.setAttribute('aria-checked', 'false');
    els.settingsOnlineModeOverride.textContent = '';
    show(els.settingsOnlineModeOverride, false);
    els.settingsModeEffective.textContent = '';
    clearSettingsFieldErrors();
    clearSettingsSaveError();
    setClearHistoryError('');
    setTestResult('', 'idle');
    resetSettingsConfirmDom();
    els.settingsForm.inert = false;
    els.settingsPanel.setAttribute('aria-busy', 'false');
    els.settingsLoading.hidden = true;
    els.settingsLoadError.hidden = true;
    els.settingsForm.hidden = true;
    els.settingsSave.disabled = true;
    els.settingsSave.textContent = '保存设置';
    els.settingsSave.setAttribute('aria-busy', 'false');
    els.settingsCancel.disabled = false;
    els.settingsCancel.textContent = '取消';
    els.settingsClose.disabled = false;
    els.settingsTestAi.disabled = true;
    els.settingsTestAi.setAttribute('aria-busy', 'false');
    els.settingsTestAi.classList.remove('busy');
    els.settingsTestAiLabel.textContent = '测试连接';
    els.settingsClearHistory.disabled = true;
    els.settingsClearHistoryCancel.disabled = false;
    els.settingsClearHistoryApply.disabled = false;
    els.settingsClearHistoryApply.textContent = '确认清空';
    els.settingsAiKeyClear.disabled = true;
  }

  function confirmPanelEl(kind) {
    if (kind === 'resetTopics') return els.settingsResetTopicsConfirm;
    if (kind === 'clearHistory') return els.settingsClearHistoryConfirm;
    if (kind === 'clearKey') return els.settingsAiKeyClearConfirm;
    return null;
  }

  function confirmCancelEl(kind) {
    if (kind === 'resetTopics') return els.settingsResetTopicsCancel;
    if (kind === 'clearHistory') return els.settingsClearHistoryCancel;
    if (kind === 'clearKey') return els.settingsAiKeyClearCancel;
    return null;
  }

  function confirmTriggerEl(kind) {
    if (kind === 'resetTopics') return els.settingsResetTopics;
    if (kind === 'clearHistory') return els.settingsClearHistory;
    if (kind === 'clearKey') return els.settingsAiKeyClear;
    return null;
  }

  function openInlineConfirm(kind) {
    const s = state.settings;
    if (!s.open || s.phase !== 'ready' || s.saving || s.savedLocked || s.discardOpen) return;
    if (kind === 'resetTopics' && !els.settingsResetTopics.disabled && s.draft) {
      if (s.confirm === kind) return;
      if (s.confirm) closeInlineConfirm(false);
      s.confirm = kind;
      show(els.settingsResetTopicsConfirm, true);
      els.settingsResetTopicsCancel.focus();
      return;
    }
    if (kind === 'clearHistory') {
      if (s.clearingHistory) return;
      const count = sanitizeClickStats(s.view ? s.view.clickStats : null).count;
      if (count <= 0) return;
      if (s.confirm === kind) return;
      if (s.confirm) closeInlineConfirm(false);
      setClearHistoryError('');
      s.confirm = kind;
      show(els.settingsClearHistoryConfirm, true);
      els.settingsClearHistoryCancel.focus();
      return;
    }
    if (kind === 'clearKey') {
      const status = computeKeyStatus();
      if (!status || !status.canClear) return;
      if (s.confirm === kind) return;
      if (s.confirm) closeInlineConfirm(false);
      s.confirm = kind;
      show(els.settingsAiKeyClearConfirm, true);
      els.settingsAiKeyClearCancel.focus();
    }
  }

  function closeInlineConfirm(restoreFocus) {
    const s = state.settings;
    const kind = s.confirm;
    if (!kind) return;
    s.confirm = null;
    const panel = confirmPanelEl(kind);
    if (panel) show(panel, false);
    if (!restoreFocus) return;
    const trigger = confirmTriggerEl(kind);
    if (
      trigger &&
      !trigger.disabled &&
      !trigger.closest('[hidden]') &&
      !trigger.closest('[inert]')
    ) {
      trigger.focus();
    } else if (els.settingsClose && !els.settingsClose.disabled) {
      els.settingsClose.focus();
    }
  }

  function openDiscardConfirm() {
    const s = state.settings;
    if (!s.open || s.saving) return;
    if (s.confirm) closeInlineConfirm(false);
    const active = document.activeElement;
    s.discardReturnFocus = active && els.settingsPanel.contains(active) ? active : null;
    s.discardOpen = true;
    show(els.settingsDiscardConfirm, true);
    els.settingsDiscardCancel.focus();
  }

  function closeDiscardConfirm(restoreFocus) {
    const s = state.settings;
    if (!s.discardOpen) return;
    s.discardOpen = false;
    show(els.settingsDiscardConfirm, false);
    const target = s.discardReturnFocus;
    s.discardReturnFocus = null;
    if (!restoreFocus) return;
    if (
      target &&
      document.contains(target) &&
      typeof target.focus === 'function' &&
      !target.disabled &&
      !target.closest('[hidden]') &&
      !target.closest('[inert]')
    ) {
      target.focus();
    } else if (els.settingsCancel && !els.settingsCancel.disabled) {
      els.settingsCancel.focus();
    } else if (els.settingsClose && !els.settingsClose.disabled) {
      els.settingsClose.focus();
    }
  }

  function isSettingsDirty() {
    const s = state.settings;
    if (!s.open || !s.baseline || !s.draft || s.savedLocked) return false;
    const d = s.draft;
    const b = s.baseline;
    if (d.clickPersonalization !== b.clickPersonalization) return true;
    if (d.offline !== b.offline) return true;
    if (d.enabled !== b.enabled) return true;
    if (d.keyAction !== 'keep') return true;
    if (els.settingsAiKey.value !== '') return true;
    if (d.topics.size !== b.topics.length) return true;
    for (const id of b.topics) {
      if (!d.topics.has(id)) return true;
    }
    if (d.baseUrl.trim() !== b.baseUrl.trim()) return true;
    if (d.model.trim() !== b.model.trim()) return true;
    if (d.timeout.trim() !== b.timeout.trim()) return true;
    return false;
  }

  function applyLoadedSettings(view) {
    const s = state.settings;
    s.view = view;
    s.catalog = view.preferences.topicCatalog;
    s.baseline = buildSettingsBaseline(view);
    s.draft = buildSettingsDraft(s.baseline);
    s.savedLocked = false;
    s.saving = false;
    s.applyingRestart = false;
    s.testing = false;
    s.testStale = false;
    s.clearingHistory = false;
    s.confirm = null;
    s.discardOpen = false;
    s.discardReturnFocus = null;
    syncPreferencesFromView(view);
    els.settingsAiKey.value = '';
    setKeyInputVisible(false);
    clearSettingsFieldErrors();
    clearSettingsSaveError();
    setClearHistoryError('');
    setTestResult('', 'idle');
    resetSettingsConfirmDom();
    els.settingsAiAdvanced.open = Boolean(view.ai.overrides && view.ai.overrides.timeoutMs);
    renderSettingsForm();
    renderSettingsMeta();
  }

  async function fetchSettingsAndRender() {
    const s = state.settings;
    if (!s.open) return;
    const seq = ++s.loadSeq;
    s.phase = 'loading';
    clearSettingsFieldErrors();
    clearSettingsSaveError();
    setClearHistoryError('');
    show(els.settingsApplyError, false);
    els.settingsApplyErrorText.textContent = '';
    renderSettingsPhase();
    renderSettingsFooter();
    if (!settingsApiAvailable('getSettings')) {
      if (seq !== s.loadSeq || !s.open) return;
      s.phase = 'load-error';
      els.settingsLoadErrorText.textContent = '读取设置失败：设置功能暂不可用，请重启应用';
      renderSettingsPhase();
      renderSettingsFooter();
      els.settingsRetry.focus();
      return;
    }
    const res = await safeCall(() => api.getSettings());
    if (seq !== s.loadSeq || !s.open) return;
    if (!res.ok || !res.data) {
      s.phase = 'load-error';
      const message =
        res.error && typeof res.error.message === 'string' && res.error.message.trim()
          ? res.error.message.trim()
          : '请稍后重试';
      els.settingsLoadErrorText.textContent = `读取设置失败：${message}`;
      renderSettingsPhase();
      renderSettingsFooter();
      els.settingsRetry.focus();
      return;
    }
    const view = sanitizeSettingsView(res.data);
    if (!view) {
      s.phase = 'load-error';
      els.settingsLoadErrorText.textContent = '读取设置失败：返回的设置数据格式异常，请重试';
      renderSettingsPhase();
      renderSettingsFooter();
      els.settingsRetry.focus();
      return;
    }
    if (view.preferences.onboarded !== true) {
      // 首次引导尚未完成：不得绕过，关闭设置并强制显示引导弹窗。
      adoptPreferencesFromSettingsView(view);
      closeSettingsPanel({ restoreFocus: false });
      if (state.preferences.catalog.length > 0) openPreferencesModal(true);
      return;
    }
    applyLoadedSettings(view);
    s.phase = 'ready';
    renderSettingsPhase();
    renderSettingsFooter();
    const active = document.activeElement;
    const activeUnavailable =
      !active ||
      active === document.body ||
      !els.settingsPanel.contains(active) ||
      Boolean(active.closest('[hidden]')) ||
      (typeof active.getClientRects === 'function' && active.getClientRects().length === 0);
    if (activeUnavailable) {
      const firstTopic = els.settingsTopics.querySelector('input[type="checkbox"]');
      if (firstTopic) firstTopic.focus();
      else if (!els.settingsClose.disabled) els.settingsClose.focus();
    }
  }

  function handleSettingsRetry() {
    if (!state.settings.open || state.settings.phase !== 'load-error') return;
    fetchSettingsAndRender();
  }

  async function openSettingsPanel() {
    const s = state.settings;
    if (s.open || state.preferences.open) return;
    if (!state.preferences.loaded) {
      await loadPreferences();
      if (s.open) return;
      if (!state.preferences.onboarded && state.preferences.catalog.length > 0) {
        openPreferencesModal(true);
        return;
      }
    }
    if (!state.preferences.onboarded && state.preferences.catalog.length > 0) {
      openPreferencesModal(true);
      return;
    }
    if (state.preferences.open || s.open) return;
    const active = document.activeElement;
    s.returnFocus = active && active !== document.body ? active : els.settingsButton;
    s.open = true;
    s.phase = 'loading';
    s.saving = false;
    s.applyingRestart = false;
    s.savedLocked = false;
    s.testing = false;
    s.testStale = false;
    s.clearingHistory = false;
    s.confirm = null;
    s.discardOpen = false;
    s.discardReturnFocus = null;
    s.view = null;
    s.catalog = [];
    s.baseline = null;
    s.draft = null;
    s.applyErrorText = '';
    s.loadSeq += 1;
    s.saveRunId += 1;
    s.testRunId += 1;
    s.clearRunId += 1;
    cancelVoiceIfListening();
    resetSettingsPanelDom();
    show(els.settingsModal, true);
    els.app.inert = true;
    renderSettingsPhase();
    renderSettingsFooter();
    els.settingsClose.focus();
    notifySettingsPanelOpen(true);
    await fetchSettingsAndRender();
  }

  function handleSettingsButtonClick() {
    if (state.settings.open || state.preferences.open) return;
    if (state.preferences.loaded && !state.preferences.onboarded && state.preferences.catalog.length > 0) {
      openPreferencesModal(true);
      return;
    }
    openSettingsPanel();
  }

  async function handleOpenSettingsRequest() {
    if (!state.preferences.loaded) {
      await loadPreferences();
    }
    if (state.preferences.open) return; // 首次引导必须完成，设置入口不得绕过
    if (!state.preferences.onboarded && state.preferences.catalog.length > 0) {
      openPreferencesModal(true);
      return;
    }
    if (state.settings.open) {
      if (state.settings.phase === 'load-error') {
        fetchSettingsAndRender();
      } else if (!state.settings.saving && els.settingsClose && !els.settingsClose.disabled) {
        els.settingsClose.focus();
      }
      return;
    }
    openSettingsPanel();
  }

  function requestCloseSettings() {
    const s = state.settings;
    if (!s.open || s.saving || s.discardOpen) return;
    if (s.savedLocked) {
      closeSettingsPanel({ restoreFocus: true });
      return;
    }
    if (isSettingsDirty()) {
      openDiscardConfirm();
      return;
    }
    closeSettingsPanel({ restoreFocus: true });
  }

  function handleSettingsEscape() {
    const s = state.settings;
    if (!s.open || s.saving) return;
    if (s.discardOpen) {
      closeDiscardConfirm(true);
      return;
    }
    if (s.confirm) {
      closeInlineConfirm(true);
      return;
    }
    requestCloseSettings();
  }

  function closeSettingsPanel(options) {
    const s = state.settings;
    if (!s.open) return;
    const opts = options || {};
    const returnTarget = s.returnFocus;
    s.loadSeq += 1;
    s.saveRunId += 1;
    s.testRunId += 1;
    s.clearRunId += 1;
    s.open = false;
    s.phase = 'idle';
    s.saving = false;
    s.applyingRestart = false;
    s.savedLocked = false;
    s.testing = false;
    s.testStale = false;
    s.clearingHistory = false;
    s.confirm = null;
    s.discardOpen = false;
    s.discardReturnFocus = null;
    s.view = null;
    s.catalog = [];
    s.baseline = null;
    s.draft = null;
    s.applyErrorText = '';
    resetSettingsPanelDom();
    show(els.settingsModal, false);
    els.app.inert = Boolean(state.preferences.open);
    notifySettingsPanelOpen(false);
    if (opts.restoreFocus === false) {
      s.returnFocus = null;
      return;
    }
    let target = returnTarget;
    if (
      !target ||
      typeof target.focus !== 'function' ||
      !document.contains(target) ||
      target.disabled ||
      target.closest('[hidden]') ||
      target.closest('[inert]')
    ) {
      target = els.settingsButton;
    }
    s.returnFocus = null;
    if (target && typeof target.focus === 'function') target.focus();
  }

  function handleMainCloseSettings() {
    if (!state.settings.open) return;
    // 主进程显式隐藏窗口：立即强制关闭并丢弃草稿与 Key 输入，不弹放弃确认。
    closeSettingsPanel({ restoreFocus: false });
  }

  function handleResetTopicsConfirm() {
    const s = state.settings;
    if (!s.open || s.phase !== 'ready' || s.saving || s.savedLocked || s.confirm !== 'resetTopics') return;
    if (!s.draft || !s.catalog) return;
    const defaults = DEFAULT_SETTINGS_TOPICS.filter((id) => s.catalog.some((topic) => topic.id === id));
    s.draft.topics.clear();
    for (const id of defaults) s.draft.topics.add(id);
    syncSettingsTopicCheckboxes();
    setSettingsFieldError('topics', '');
    clearSettingsSaveError();
    s.confirm = null;
    show(els.settingsResetTopicsConfirm, false);
    els.settingsResetTopics.focus();
  }

  function handleConfirmClearKey() {
    const s = state.settings;
    if (!s.open || s.phase !== 'ready' || s.saving || s.savedLocked || s.confirm !== 'clearKey') return;
    const status = computeKeyStatus();
    if (!status || !status.canClear) {
      closeInlineConfirm(true);
      return;
    }
    s.draft.keyAction = 'clear';
    s.draft.clearPending = true;
    els.settingsAiKey.value = '';
    setKeyInputVisible(false);
    s.confirm = null;
    show(els.settingsAiKeyClearConfirm, false);
    setSettingsFieldError('key', '');
    clearSettingsSaveError();
    invalidateTestOnEdit();
    renderSettingsKeyStatus();
    renderSettingsFooter();
    els.settingsAiKey.focus();
  }

  function invalidateTestOnEdit() {
    const s = state.settings;
    if (s.testing) {
      s.testStale = true;
      return;
    }
    if (els.settingsAiTestResult.textContent || els.settingsAiTestResult.className !== 'settings-test-result') {
      setTestResult('', 'idle');
    }
  }

  async function handleClearClickHistory() {
    const s = state.settings;
    if (!s.open || s.phase !== 'ready' || s.clearingHistory || s.saving || s.savedLocked) return;
    if (s.confirm !== 'clearHistory') return;
    const runId = ++s.clearRunId;
    s.clearingHistory = true;
    setClearHistoryError('');
    clearSettingsSaveError();
    renderSettingsFooter();
    let res;
    if (settingsApiAvailable('clearClickHistory')) {
      res = await safeCall(() => api.clearClickHistory());
    } else {
      res = { ok: false, error: { code: 'UNAVAILABLE', message: '清空功能暂不可用，请重启应用' } };
    }
    if (!s.open || runId !== s.clearRunId) return;
    s.clearingHistory = false;
    if (res && res.ok && res.data && typeof res.data === 'object') {
      if (s.view) s.view.clickStats = sanitizeClickStats(res.data.clickStats);
      s.confirm = null;
      show(els.settingsClearHistoryConfirm, false);
      renderSettingsClickStats();
      renderSettingsFooter();
      clearSettingsSaveError();
      showToast('点击历史已清空', 'success');
      if (els.settingsClickStats && typeof els.settingsClickStats.focus === 'function') {
        els.settingsClickStats.focus();
      }
      return;
    }
    const message =
      res && res.error && typeof res.error.message === 'string' && res.error.message.trim()
        ? res.error.message.trim()
        : '清空点击历史失败，请稍后重试';
    renderSettingsClickStats();
    closeInlineConfirm(true);
    renderSettingsFooter();
    setClearHistoryError(message);
  }

  async function handleTestAiConnection() {
    const s = state.settings;
    if (!s.open || s.phase !== 'ready' || s.testing || s.saving || s.savedLocked || s.clearingHistory) return;
    setSettingsFieldError('baseUrl', '');
    setSettingsFieldError('model', '');
    setSettingsFieldError('timeout', '');
    setSettingsFieldError('key', '');
    clearSettingsSaveError();
    const draft = s.draft;
    if (!draft) return;
    const baseRes = F.validateBaseUrlInput(draft.baseUrl);
    const modelRes = F.validateModelInput(draft.model);
    const timeoutRes = F.validateTimeoutInput(draft.timeout);
    const keyRaw = els.settingsAiKey.value;
    const keyRes = keyRaw.trim() !== '' ? F.validateApiKeyInput(keyRaw) : null;
    let firstInvalid = null;
    if (!baseRes.ok) {
      setSettingsFieldError('baseUrl', baseRes.message);
      firstInvalid = firstInvalid || els.settingsAiBaseUrl;
    }
    if (!modelRes.ok) {
      setSettingsFieldError('model', modelRes.message);
      firstInvalid = firstInvalid || els.settingsAiModel;
    }
    if (!timeoutRes.ok) {
      setSettingsFieldError('timeout', timeoutRes.message);
      firstInvalid = firstInvalid || els.settingsAiTimeout;
    }
    if (keyRes && !keyRes.ok) {
      setSettingsFieldError('key', keyRes.message);
      firstInvalid = firstInvalid || els.settingsAiKey;
    }
    if (!firstInvalid) {
      const status = computeKeyStatus();
      if (keyRaw.trim() === '' && (!status || !status.hasUsableKey)) {
        setSettingsFieldError('key', '请先填写 API Key 或配置环境变量');
        firstInvalid = els.settingsAiKey;
      }
    }
    if (firstInvalid) {
      if (firstInvalid === els.settingsAiTimeout) els.settingsAiAdvanced.open = true;
      try {
        firstInvalid.focus();
        firstInvalid.scrollIntoView({ block: 'nearest' });
      } catch {
        /* ignore */
      }
      return;
    }

    const runId = ++s.testRunId;
    s.testing = true;
    s.testStale = false;
    renderSettingsFooter();
    setTestResult('正在测试连接…', 'pending');
    const payload = {
      baseUrl: baseRes.value,
      model: modelRes.value,
      timeoutMs: timeoutRes.value,
    };
    if (keyRaw !== '') payload.apiKey = keyRaw;
    let res;
    if (settingsApiAvailable('testAiConnection')) {
      res = await safeCall(() => api.testAiConnection(payload));
    } else {
      res = { ok: false, error: { code: 'UNAVAILABLE', message: '测试连接功能暂不可用，请重启应用' } };
    }
    if (!s.open || runId !== s.testRunId) return;
    s.testing = false;
    renderSettingsFooter();
    if (s.testStale) {
      setTestResult('设置已修改，请重新测试连接', 'idle');
      return;
    }
    if (res && res.ok && res.data && typeof res.data === 'object') {
      const model =
        typeof res.data.model === 'string' && res.data.model.trim() ? res.data.model.trim() : modelRes.value;
      const latencyRaw = res.data.latencyMs;
      const latency =
        typeof latencyRaw === 'number' && Number.isFinite(latencyRaw) && latencyRaw >= 0
          ? latencyRaw
          : null;
      const text =
        latency !== null
          ? `连接成功（模型：${model}，耗时 ${latency} ms）`
          : `连接成功（模型：${model}）`;
      setTestResult(text, 'ok');
    } else {
      const message =
        res && res.error && typeof res.error.message === 'string' && res.error.message.trim()
          ? res.error.message.trim()
          : '连接测试失败，请检查配置后重试';
      setTestResult(message, 'error');
    }
  }

  function synthesizeSavedView(baseView, payload) {
    if (!baseView) return null;
    const nextApiKey = { ...baseView.ai.apiKey };
    if (payload.ai.apiKeyAction === 'clear') {
      nextApiKey.hasSavedKey = false;
      if (nextApiKey.keyState === 'saved') nextApiKey.keyState = 'none';
    } else if (payload.ai.apiKeyAction === 'replace') {
      nextApiKey.hasSavedKey = true;
      nextApiKey.keyState = 'saved';
    }
    return sanitizeSettingsView({
      preferences: {
        ...baseView.preferences,
        onboarded: true,
        topics: payload.preferences.topics.slice(),
        clickPersonalization: payload.preferences.clickPersonalization,
      },
      clickStats: baseView.clickStats,
      storage: baseView.storage,
      ai: {
        ...baseView.ai,
        stored: {
          enabled: payload.ai.enabled,
          baseUrl: payload.ai.baseUrl,
          model: payload.ai.model,
          timeoutMs: payload.ai.timeoutMs,
        },
        apiKey: nextApiKey,
      },
    });
  }

  function handleBlockedGeneratingState(data, apply) {
    const s = state.settings;
    if (!s.draft) return;
    // 主进程竞态保护（生成中）：内容偏好可能已保存，AI 设置未保存；保留 AI 草稿与 Key 输入，
    // 仅同步已保存的偏好与脱敏视图，并提示稍后重试。
    const view = sanitizeSettingsView(data.view);
    if (view) {
      s.view = view;
      s.catalog = view.preferences.topicCatalog;
      s.baseline = buildSettingsBaseline(view);
      let savedTopics = normalizeTopicSelection(view.preferences.topics, view.preferences.topicCatalog);
      if (savedTopics.length === 0) savedTopics = s.baseline.topics.slice();
      s.draft.topics = new Set(savedTopics);
      s.draft.clickPersonalization = view.preferences.clickPersonalization === true;
      syncPreferencesFromView(view);
    }
    s.saving = false;
    s.applyingRestart = false;
    clearSettingsFieldErrors();
    setClearHistoryError('');
    setTestResult('', 'idle');
    renderSettingsForm();
    renderSettingsMeta();
    renderSettingsPhase();
    renderSettingsFooter();
    const message =
      apply && typeof apply.message === 'string' && apply.message.trim()
        ? apply.message.trim()
        : '正在生成简报，请稍后再保存 AI 设置';
    showSettingsSaveError(message);
    if (els.settingsSave && !els.settingsSave.disabled) els.settingsSave.focus();
  }

  function handleApplyFailedState(data, payload) {
    const s = state.settings;
    const apply = data.apply && typeof data.apply === 'object' ? data.apply : {};
    const view = sanitizeSettingsView(data.view) || synthesizeSavedView(s.view, payload);
    if (view) {
      s.view = view;
      s.catalog = view.preferences.topicCatalog;
      s.baseline = buildSettingsBaseline(view);
      s.draft = buildSettingsDraft(s.baseline);
      syncPreferencesFromView(view);
    }
    // 设置已保存但本地服务重启失败/生成竞态：不锁死保存按钮，允许在同一面板重新保存重试重启
    // （运行模式由 oldApplied !== target 判定、AI 配置由已生效指纹判定，重复保存仍会触发 retry）。
    s.savedLocked = false;
    s.saving = false;
    s.applyingRestart = false;
    s.testing = false;
    s.testStale = false;
    s.clearingHistory = false;
    s.confirm = null;
    s.discardOpen = false;
    s.discardReturnFocus = null;
    show(els.settingsResetTopicsConfirm, false);
    show(els.settingsClearHistoryConfirm, false);
    show(els.settingsAiKeyClearConfirm, false);
    show(els.settingsDiscardConfirm, false);
    clearSettingsFieldErrors();
    setClearHistoryError('');
    clearSettingsSaveError();
    setTestResult('', 'idle');
    renderSettingsForm();
    renderSettingsMeta();
    renderSettingsPhase();
    renderSettingsFooter();
    const message =
      typeof apply.message === 'string' && apply.message.trim()
        ? apply.message.trim()
        : '设置已保存，但本地服务重启失败，请稍后重新保存设置重试或重启应用。';
    s.applyErrorText = message;
    els.settingsApplyErrorText.textContent = message;
    show(els.settingsApplyError, true);
    if (els.settingsCancel && !els.settingsCancel.disabled) els.settingsCancel.focus();
    renderAll();
  }

  function handlePartialSaveState(data) {
    const s = state.settings;
    if (!s.draft || !s.baseline) return;
    const view = sanitizeSettingsView(data.view);
    const parts = data.savedParts && typeof data.savedParts === 'object' ? data.savedParts : {};
    if (view) {
      s.view = view;
      s.catalog = view.preferences.topicCatalog;
      const nextBaseline = buildSettingsBaseline(view);
      const prefsSaved = parts.preferences === true || data.preferencesChanged === true;
      if (prefsSaved) {
        s.baseline.topics = nextBaseline.topics.slice();
        s.baseline.clickPersonalization = nextBaseline.clickPersonalization;
        s.draft.topics = new Set(nextBaseline.topics);
        s.draft.clickPersonalization = nextBaseline.clickPersonalization;
        syncPreferencesFromView(view);
      }
      if (parts.settings === true) {
        s.baseline.offline = nextBaseline.offline;
        s.draft.offline = nextBaseline.offline;
        s.baseline.enabled = nextBaseline.enabled;
        s.baseline.baseUrl = nextBaseline.baseUrl;
        s.baseline.model = nextBaseline.model;
        s.baseline.timeout = nextBaseline.timeout;
        s.draft.enabled = nextBaseline.enabled;
        s.draft.baseUrl = nextBaseline.baseUrl;
        s.draft.model = nextBaseline.model;
        s.draft.timeout = nextBaseline.timeout;
      }
    }
    s.saving = false;
    s.applyingRestart = false;
    s.confirm = null;
    show(els.settingsResetTopicsConfirm, false);
    show(els.settingsClearHistoryConfirm, false);
    show(els.settingsAiKeyClearConfirm, false);
    clearSettingsFieldErrors();
    clearSettingsSaveError();
    setClearHistoryError('');
    setTestResult('', 'idle');
    renderSettingsForm();
    renderSettingsMeta();
    renderSettingsPhase();
    renderSettingsFooter();
    renderAll();
    const message =
      data.apply && typeof data.apply.message === 'string' && data.apply.message.trim()
        ? data.apply.message.trim()
        : '设置已部分保存，请检查后重试';
    showSettingsSaveError(message);
    if (els.settingsSave && !els.settingsSave.disabled) els.settingsSave.focus();
  }

  async function handleSaveSettings() {
    const s = state.settings;
    if (!s.open || s.phase !== 'ready' || s.saving || s.savedLocked) return;
    if (!s.draft) return;
    clearSettingsFieldErrors();
    clearSettingsSaveError();
    show(els.settingsApplyError, false);
    els.settingsApplyErrorText.textContent = '';
    const draft = s.draft;
    const catalog = s.catalog;
    const topics = catalog.filter((topic) => draft.topics.has(topic.id)).map((topic) => topic.id);
    const baseRes = F.validateBaseUrlInput(draft.baseUrl);
    const modelRes = F.validateModelInput(draft.model);
    const timeoutRes = F.validateTimeoutInput(draft.timeout);
    const keyRaw = els.settingsAiKey.value;
    const apiKeyAction = draft.keyAction;
    const keyRes = apiKeyAction === 'replace' ? F.validateApiKeyInput(keyRaw) : null;

    let firstInvalid = null;
    if (topics.length === 0) {
      setSettingsFieldError('topics', '请至少选择一项内容偏好');
      const firstTopic =
        els.settingsTopics.querySelector('input[type="checkbox"]') || els.settingsTopics;
      firstInvalid = firstInvalid || firstTopic;
    }
    if (!baseRes.ok) {
      setSettingsFieldError('baseUrl', baseRes.message);
      firstInvalid = firstInvalid || els.settingsAiBaseUrl;
    }
    if (!modelRes.ok) {
      setSettingsFieldError('model', modelRes.message);
      firstInvalid = firstInvalid || els.settingsAiModel;
    }
    if (!timeoutRes.ok) {
      setSettingsFieldError('timeout', timeoutRes.message);
      firstInvalid = firstInvalid || els.settingsAiTimeout;
    }
    if (keyRes && !keyRes.ok) {
      setSettingsFieldError('key', keyRes.message);
      firstInvalid = firstInvalid || els.settingsAiKey;
    }
    if (firstInvalid) {
      if (firstInvalid === els.settingsAiTimeout || firstInvalid.closest('#settings-ai-advanced')) {
        els.settingsAiAdvanced.open = true;
      }
      try {
        firstInvalid.focus();
        firstInvalid.scrollIntoView({ block: 'nearest' });
      } catch {
        /* ignore */
      }
      return;
    }

    const payload = {
      preferences: {
        topics,
        clickPersonalization: Boolean(draft.clickPersonalization),
      },
      mode: { offline: Boolean(draft.offline) },
      ai: {
        enabled: Boolean(draft.enabled),
        baseUrl: baseRes.value,
        model: modelRes.value,
        timeoutMs: timeoutRes.value,
        apiKeyAction,
      },
    };
    if (apiKeyAction === 'replace') payload.ai.apiKey = keyRaw;

    const runId = ++s.saveRunId;
    s.saving = true;
    s.applyingRestart = false;
    renderSettingsFooter();
    if (els.settingsPanel && typeof els.settingsPanel.focus === 'function') {
      try {
        els.settingsPanel.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
    let res;
    if (settingsApiAvailable('saveSettings')) {
      res = await safeCall(() => api.saveSettings(payload));
    } else {
      res = { ok: false, error: { code: 'UNAVAILABLE', message: '设置保存功能暂不可用，请重启应用' } };
    }
    if (!s.open || runId !== s.saveRunId) return;
    s.saving = false;
    s.applyingRestart = false;

    if (res && res.ok === true && res.data && typeof res.data === 'object') {
      const data = res.data;
      const apply = data.apply && typeof data.apply === 'object' ? data.apply : { state: 'unchanged' };
      if (data.partial === true) {
        // 部分保存：同步已保存状态，保留未保存草稿/Key 输入并显示明确错误（不关闭面板）。
        handlePartialSaveState(data);
        return;
      }
      if (apply.state === 'blocked-generating') {
        handleBlockedGeneratingState(data, apply);
        return;
      }
      // 保存成功后才清空 Key 输入与本地 replace/clear 标记。
      els.settingsAiKey.value = '';
      setKeyInputVisible(false);
      draft.keyAction = 'keep';
      draft.clearPending = false;
      if (apply.state === 'failed') {
        handleApplyFailedState(data, payload);
        return;
      }
      const nextView = sanitizeSettingsView(data.view);
      if (nextView) syncPreferencesFromView(nextView);
      let message = '设置已保存';
      if (apply.state === 'restarted') {
        message = '设置已保存并生效';
      } else if (apply.state === 'deferred-offline' || apply.state === 'external-not-applied') {
        message =
          typeof apply.message === 'string' && apply.message.trim()
            ? apply.message.trim()
            : '设置已保存';
      } else if (apply.state === 'unchanged') {
        message =
          data.preferencesChanged === true
            ? '设置已保存，内容偏好将在下次生成简报时生效'
            : '设置已保存';
      }
      closeSettingsPanel({ restoreFocus: true });
      showToast(message, 'success');
      return;
    }

    const error = res && res.error && typeof res.error === 'object' ? res.error : {};
    const message =
      typeof error.message === 'string' && error.message.trim()
        ? error.message.trim()
        : '保存设置失败，请稍后重试';
    renderSettingsFooter();
    showSettingsSaveError(message);
    if (els.settingsSave && !els.settingsSave.disabled) els.settingsSave.focus();
  }

  // -------------------------------------------------------------------------
  // 后端状态与页面骨架
  // -------------------------------------------------------------------------

  function renderBackendState() {
    if (state.fatal) {
      show(els.startupState, false);
      show(els.workspace, false);
      show(els.fatalState, true);
      els.fatalDetail.textContent = state.fatal.message || '无法连接本地简报服务。';
      els.retryBackendButton.disabled = Boolean(state.retryingBackend);
      els.retryBackendButton.textContent = state.retryingBackend ? '正在重试…' : '重试';
      els.openLogsButton.disabled = Boolean(state.openingLogs);
      return;
    }
    if (!state.backendReady) {
      show(els.fatalState, false);
      show(els.workspace, false);
      show(els.startupState, true);
      if (state.backend.state === 'starting') {
        els.startupDetail.textContent = state.backend.message || '首次启动需要几秒钟，请稍候。';
      } else {
        els.startupDetail.textContent = '正在准备本地服务…';
      }
      return;
    }
    show(els.startupState, false);
    show(els.fatalState, false);
    show(els.workspace, true);
  }

  function renderAll() {
    renderBackendState();
    renderBriefing();
    renderTodos();
    renderFooter();
    updateHeaderSubtitle();
  }

  function applyBackendStatus(status) {
    if (!status || typeof status !== 'object') return;
    const seq = typeof status.seq === 'number' ? status.seq : null;
    if (seq !== null && state.backendSeq !== null && seq <= state.backendSeq) return;
    if (seq !== null) state.backendSeq = seq;

    const nextState = typeof status.state === 'string' ? status.state : 'failed';
    const message = typeof status.message === 'string' ? status.message : '';
    state.backend = { state: nextState, message, seq };

    // 保存设置期间主进程重启托管后端：在吸底区域展示明确进展（不显示可再次点击的保存按钮）。
    if (state.settings.open && state.settings.saving && !state.settings.applyingRestart && nextState !== 'ready') {
      state.settings.applyingRestart = true;
      renderSettingsFooter();
    }

    if (nextState === 'ready') {
      const wasReady = state.backendReady;
      state.backendReady = true;
      state.fatal = null;
      if (!wasReady || !state.loadedOnce) {
        loadAll({ silent: false });
      } else {
        renderAll();
      }
      return;
    }

    // idle / starting / stopped：过渡态；failed：明确的后端不可用
    state.backendReady = false;
    cancelGenerationForBackendLoss();
    state.fatal = nextState === 'failed' ? { message: message || '本地简报服务不可用' } : null;
    renderAll();
  }

  function cancelGenerationForBackendLoss() {
    clearAutoPoll();
    if (state.generating) {
      state.generating = false;
      state.activeJobId = null;
      showToast('本地服务连接中断，生成已中止', 'warn');
      renderFooter();
    }
  }

  function enterFatalFromError(error) {
    const message = (error && error.message) || '无法连接本地简报服务';
    state.fatal = { message };
    state.backendReady = false;
    cancelGenerationForBackendLoss();
    renderAll();
  }

  async function handleRetryBackend() {
    if (state.retryingBackend) return;
    state.retryingBackend = true;
    state.fatal = null;
    state.backend = { state: 'starting', message: '正在重新启动本地服务…', seq: state.backendSeq };
    cancelGenerationForBackendLoss();
    renderAll();

    const res = await safeCall(() => api.retryBackend());
    state.retryingBackend = false;
    if (!res.ok) {
      state.fatal = { message: (res.error && res.error.message) || '重试启动失败' };
      renderAll();
      return;
    }
    // 正常情况下状态事件已先到达并按 seq 生效；这里再兜底应用一次最终状态。
    applyBackendStatus(res.data);
    // 状态事件可能已先把界面切到 failed，这里刷新一次以恢复“重试”按钮可用状态。
    renderAll();
  }

  async function handleOpenLogs() {
    if (state.openingLogs) return;
    state.openingLogs = true;
    els.openLogsButton.disabled = true;
    const res = await safeCall(() => api.openLogs());
    state.openingLogs = false;
    els.openLogsButton.disabled = false;
    if (!res.ok) {
      showToast((res.error && res.error.message) || '无法打开日志文件', 'error');
    }
  }

  // -------------------------------------------------------------------------
  // 数据加载
  // -------------------------------------------------------------------------

  async function loadAll(options) {
    const silent = Boolean(options && options.silent);
    if (!state.backendReady || state.fatal) return false;

    const token = ++state.loadSeq;
    if (!silent) {
      state.latestLoading = true;
      state.todosLoading = true;
    }
    renderAll();

    const [latestRes, todosRes] = await Promise.all([
      safeCall(() => api.getLatestBriefing()),
      safeCall(() => api.listTodos()),
    ]);

    if (token !== state.loadSeq) return false;
    state.latestLoading = false;
    state.todosLoading = false;
    state.lastLoadAt = Date.now();
    state.loadedOnce = true;

    let fatalError = null;

    if (latestRes.ok) {
      state.latest = latestRes.data && typeof latestRes.data === 'object' ? latestRes.data : null;
      state.latestError = null;
    } else {
      state.latestError = latestRes.error || { code: 'UNKNOWN', message: '加载简报失败' };
      if (isBackendDownError(state.latestError)) fatalError = state.latestError;
    }

    if (todosRes.ok) {
      state.todos = Array.isArray(todosRes.data) ? todosRes.data : [];
      state.todosLoaded = true;
      state.todosError = null;
      syncEditingTodo();
      clearTodoError();
    } else {
      state.todosError = todosRes.error || { code: 'UNKNOWN', message: '加载待办失败' };
      if (isBackendDownError(state.todosError)) fatalError = fatalError || state.todosError;
    }

    if (fatalError) {
      state.fatal = { message: fatalError.message || '无法连接本地简报服务' };
      state.backendReady = false;
      cancelGenerationForBackendLoss();
      renderAll();
      return false;
    }

    renderAll();
    manageAutoPoll();
    return true;
  }

  /** 仅静默刷新 latest（自动轮询用）；不显示骨架、不影响待办。 */
  async function refreshLatestSilently() {
    if (!state.backendReady || state.fatal || state.generating) return { ok: false };
    const loadSeqAtStart = state.loadSeq;
    const res = await safeCall(() => api.getLatestBriefing());
    if (!state.backendReady || state.fatal) return res;
    if (state.loadSeq !== loadSeqAtStart) return res; // 已有更新的全量加载

    if (res.ok) {
      state.latest = res.data && typeof res.data === 'object' ? res.data : null;
      state.latestError = null;
      state.loadedOnce = true;
      renderBriefing();
      renderFooter();
      updateHeaderSubtitle();
      manageAutoPoll();
    } else if (isBackendDownError(res.error)) {
      enterFatalFromError(res.error);
    } else {
      // 临时错误：保留当前内容并继续按节奏轮询，直到拿到最终状态或后端恢复。
      manageAutoPoll();
    }
    return res;
  }

  async function loadTodosOnly() {
    if (!state.backendReady || state.fatal) return;
    clearTodoError();
    state.todosLoading = true;
    state.todosError = null;
    renderTodos();
    const res = await safeCall(() => api.listTodos());
    state.todosLoading = false;
    if (res.ok) {
      state.todos = Array.isArray(res.data) ? res.data : [];
      state.todosLoaded = true;
      state.todosError = null;
      state.lastLoadAt = Date.now();
      syncEditingTodo();
      clearTodoError();
      renderTodos();
      return;
    }
    if (isBackendDownError(res.error)) {
      state.todosError = null;
      enterFatalFromError(res.error);
      return;
    }
    state.todosError = res.error || { code: 'UNKNOWN', message: '加载待办失败' };
    renderTodos();
  }

  // -------------------------------------------------------------------------
  // 简报渲染
  // -------------------------------------------------------------------------

  /** 晚报待办提醒：仅当最新简报为晚报且待办成功加载时显示（本地模板，不进入简报 payload）。 */
  function renderEveningReminder() {
    const briefing =
      state.latest && state.latest.briefing && typeof state.latest.briefing === 'object'
        ? state.latest.briefing
        : null;
    const view = F.eveningTodoReminder({
      slot: briefing ? briefing.slot : null,
      todos: state.todos,
      todosLoaded: state.todosLoaded,
      todosError: state.todosError,
    });
    show(els.eveningReminder, view.visible);
    els.eveningReminder.dataset.tone = view.visible ? view.tone : 'none';
    els.eveningReminderText.textContent = view.visible ? view.text : '';
    els.eveningReminderIcon.setAttribute('href', view.tone === 'done' ? '#i-check' : '#i-clock');
  }

  function renderBriefing() {
    renderEveningReminder();
    const latest = state.latest;

    if (state.latestLoading && !latest) {
      show(els.briefingLoading, true);
      show(els.briefingError, false);
      show(els.briefingView, false);
      show(els.emptyView, false);
      return;
    }
    show(els.briefingLoading, false);

    if (state.latestError && !latest) {
      els.briefingErrorText.textContent = `简报加载失败：${state.latestError.message || '未知错误'}`;
      show(els.briefingError, true);
      show(els.briefingView, false);
      show(els.emptyView, false);
      return;
    }

    if (state.latestError && latest) {
      els.briefingErrorText.textContent = `简报刷新失败：${state.latestError.message || '未知错误'}`;
      show(els.briefingError, true);
    } else {
      show(els.briefingError, false);
    }

    if (!latest) {
      show(els.briefingView, false);
      show(els.emptyView, false);
      return;
    }

    const mode = F.briefingMode(latest);
    const briefing = latest.briefing && typeof latest.briefing === 'object' ? latest.briefing : null;

    if (!briefing) {
      renderEmptyView(latest, mode);
      return;
    }
    renderBriefingView(latest, briefing, mode);
  }

  function renderBriefingView(latest, briefing, mode) {
    show(els.emptyView, false);
    show(els.briefingView, true);

    const attempt = latest.last_attempt && typeof latest.last_attempt === 'object' ? latest.last_attempt : null;
    const generatedFull = F.formatDateTime(briefing.generated_at, { seconds: true });

    // 旧快照提示
    if (mode.mode === 'stale') {
      show(els.staleBanner, true);
      const error = attempt && typeof attempt.error === 'string' && attempt.error.trim() ? attempt.error.trim() : '';
      els.staleDetail.textContent = error ? `失败原因：${error}` : '最近一次更新未能完成，内容可能不是最新。';
      // 每个时间片段保持完整（nowrap span），换行只发生在片段之间，避免日期在连字符处被拆开。
      els.staleTime.replaceChildren(createEl('span', 'nowrap', `上一份简报生成于 ${generatedFull}`));
      if (attempt && attempt.finished_at) {
        els.staleTime.append(
          createEl('span', 'nowrap', `· 更新失败于 ${F.formatDateTime(attempt.finished_at, { seconds: true })}`),
        );
      }
    } else {
      show(els.staleBanner, false);
    }

    // 有快照且正在刷新
    if (mode.mode === 'refreshing') {
      show(els.refreshingBanner, true);
      els.refreshingTitle.textContent = '正在刷新简报…';
      els.refreshingDetail.replaceChildren(
        document.createTextNode('正在生成新内容，当前显示的是上一份简报（'),
        createEl('span', 'nowrap', `生成于 ${generatedFull}`),
        document.createTextNode('）。'),
      );
    } else {
      show(els.refreshingBanner, false);
    }

    // 头部信息
    els.briefingDate.textContent = F.formatDateCn(briefing.date);
    els.briefingSlot.textContent = F.slotLabel(briefing.slot);
    els.briefingSlot.dataset.slot = briefing.slot === 'morning' || briefing.slot === 'evening' ? briefing.slot : 'manual';
    els.briefingGenerated.textContent = `生成于 ${generatedFull}`;
    els.briefingGenerated.title = `简报生成时间：${generatedFull}`;

    renderWeather(briefing.weather);
    els.briefingHeading.textContent = typeof briefing.headline === 'string' ? briefing.headline : '';

    renderNews(Array.isArray(briefing.news) ? briefing.news : []);
    renderSources(Array.isArray(briefing.sources) ? briefing.sources : []);
  }

  function renderWeather(weather) {
    const panel = els.weatherPanel;
    panel.replaceChildren();
    const view = F.weatherView(weather);

    if (!view.available) {
      panel.dataset.state = 'unavailable';
      panel.title = '天气暂不可用';
      const wrap = createEl('div', 'weather-unavailable');
      const icon = createEl('span', 'weather-unavailable-icon');
      icon.setAttribute('aria-hidden', 'true');
      icon.append(createIcon('cloud'));
      const texts = createEl('div', 'weather-unavailable-text');
      texts.append(
        createEl('span', 'weather-unavailable-title', view.unavailableText),
        createEl('span', 'weather-unavailable-hint', view.hint),
      );
      wrap.append(icon, texts);
      panel.append(wrap);
      return;
    }

    panel.dataset.state = 'available';
    panel.title = `天气更新于 ${view.updatedText}`;

    // 编辑式数据条：大号 mono 温度 / 城市与高低温 / 降水与 AQI，三栏以 hairline 分隔。
    const wrap = createEl('div', 'weather-available');

    const tempCol = createEl('div', 'weather-temp-col');
    const temp = createEl('span', 'weather-temp', view.tempText);
    temp.dataset.testid = 'weather-temp';
    tempCol.append(temp);

    const placeCol = createEl('div', 'weather-place');
    placeCol.append(
      createEl('span', 'weather-city', view.city),
      createEl('span', 'weather-range', `${view.highText} · ${view.lowText}`),
    );

    const factsCol = createEl('div', 'weather-facts');
    const precip = createEl('span', 'weather-precip', view.precipText);
    const aqi = createEl('span', `aqi-badge tone-${view.aqiTone}`);
    aqi.dataset.aqiAvailable = view.aqiAvailable ? 'true' : 'false';
    aqi.title = view.aqiAvailable ? `空气质量指数 ${view.aqiText}（${view.aqiLabel}）` : '空气质量数据暂不可用';
    aqi.append(createEl('span', 'aqi-key', 'AQI'));
    const aqiValue = createEl('span', 'aqi-value', view.aqiText);
    aqiValue.dataset.testid = 'aqi-value';
    aqi.append(aqiValue);
    if (view.aqiLabel) {
      aqi.append(createEl('span', 'aqi-label', view.aqiLabel));
    }
    factsCol.append(precip, aqi);

    wrap.append(tempCol, placeCol, factsCol);
    panel.append(wrap);
  }

  function renderNews(news) {
    els.newsList.replaceChildren();
    els.newsCount.textContent = news.length > 0 ? `${news.length} 条` : '';
    show(els.newsEmpty, news.length === 0);

    const fragment = document.createDocumentFragment();
    let rendered = 0;
    for (const raw of news) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw;
      rendered += 1;
      const titleText = typeof item.title === 'string' ? item.title : '';
      const sourceText = typeof item.source === 'string' && item.source ? item.source : '未知来源';
      const summaryText = typeof item.summary === 'string' ? item.summary : '';

      const article = createEl('article', 'news-item');
      article.dataset.testid = 'news-item';
      article.setAttribute('role', 'link');
      article.tabIndex = 0;
      article.setAttribute('aria-label', `打开原文：${titleText}`);
      article.title = '点击打开原文';

      const top = createEl('div', 'news-top');
      const index = createEl('span', 'news-index', String(rendered).padStart(2, '0'));
      index.setAttribute('aria-hidden', 'true');
      const source = createEl('span', 'news-source', sourceText);
      source.dataset.testid = 'news-source';
      top.append(index, source);
      const timeText = F.formatShortDate(item.published_at);
      if (timeText) top.append(createEl('span', 'news-time', timeText));

      const title = createEl('h4', 'news-title', titleText);
      title.dataset.testid = 'news-title';
      const summary = createEl('p', 'news-summary', summaryText);
      summary.dataset.testid = 'news-summary';

      const footer = createEl('div', 'news-footer');
      const openHint = createEl('span', 'news-open');
      openHint.append(document.createTextNode('查看原文'), createIcon('link'));
      footer.append(openHint);

      article.append(top, title, summary, footer);

      const activate = () => {
        recordNewsClick(item);
        handleOpenExternal(item.url);
      };
      article.addEventListener('click', activate);
      article.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ' || event.key === 'Spacebar') {
          event.preventDefault();
          activate();
        }
      });
      fragment.append(article);
    }
    els.newsList.append(fragment);
  }

  function renderSources(sources) {
    els.sourcesList.replaceChildren();
    const valid = sources.filter((source) => source && typeof source === 'object');
    els.sourcesCount.textContent = valid.length > 0 ? `${valid.length} 个来源` : '';
    show(els.sourcesEmpty, valid.length === 0);

    const fragment = document.createDocumentFragment();
    for (const source of valid) {
      const view = F.sourceView(source);
      const li = createEl('li', 'source-chip');
      li.dataset.testid = 'source-chip';
      li.dataset.status = view.tone;
      li.title = view.title;
      li.setAttribute('aria-label', view.title);

      // 状态标记由 CSS 依据 data-status 着色（ok 实心、empty 空心、error 错误色），文本仍完整可读。
      const dot = createEl('span', 'source-dot');
      dot.setAttribute('aria-hidden', 'true');
      const name = createEl('span', 'source-name', typeof source.name === 'string' ? source.name : '未知来源');
      name.dataset.testid = 'source-name';
      const text = createEl('span', 'source-text', view.text);
      text.dataset.testid = 'source-status-text';

      li.append(dot, name, text);
      fragment.append(li);
    }
    els.sourcesList.append(fragment);
  }

  /** 保留空状态 kicker 的“英文主标签 + 中文辅助 span”结构（与初始模板一致）。 */
  function setKickerText(element, text) {
    const value = String(text || '');
    const separator = value.indexOf(' / ');
    if (separator < 0) {
      element.textContent = value;
      return;
    }
    element.replaceChildren(
      document.createTextNode(`${value.slice(0, separator)} `),
      createEl('span', '', value.slice(separator + 1)),
    );
  }

  function renderEmptyView(latest, mode) {
    show(els.briefingView, false);
    show(els.emptyView, true);

    const attempt = latest.last_attempt && typeof latest.last_attempt === 'object' ? latest.last_attempt : null;
    let iconName = 'inbox';
    let dangerIcon = false;
    let kickerText = 'NO BRIEFING / 暂无简报';
    let title = '暂无简报';
    let detail = '';
    let errorText = '';
    let generatingText = '';

    if (mode.mode === 'first-failed') {
      iconName = 'alert';
      dangerIcon = true;
      kickerText = 'GENERATION FAILED / 首次生成失败';
      title = '首次生成失败';
      detail = '还没有可展示的简报内容。可以点击下方“立即刷新”重新生成。';
      const error = mode.error || (attempt && attempt.error) || '';
      errorText = error ? `失败原因：${error}` : '最近一次生成未能完成。';
    } else if (mode.mode === 'generating') {
      iconName = 'inbox';
      kickerText = 'GENERATING / 正在生成';
      title = '正在生成简报…';
      detail = '首份简报正在生成，完成后会自动显示在这里。';
      generatingText = F.generationStatusText(mode.attemptStatus);
    } else {
      iconName = 'inbox';
      title = '暂无简报';
      detail = '还没有生成过简报。点击下方“立即刷新”，生成第一份简报。';
    }

    els.emptyIcon.replaceChildren(createIcon(iconName));
    els.emptyIcon.classList.toggle('danger', dangerIcon);
    setKickerText(els.emptyKicker, kickerText);
    els.emptyTitle.textContent = title;
    els.emptyDetail.textContent = detail;

    if (errorText) {
      els.emptyError.textContent = errorText;
      show(els.emptyError, true);
    } else {
      els.emptyError.textContent = '';
      show(els.emptyError, false);
    }

    if (generatingText) {
      els.emptyGeneratingText.textContent = generatingText;
      show(els.emptyGenerating, true);
    } else {
      show(els.emptyGenerating, false);
    }
  }

  // -------------------------------------------------------------------------
  // 自动轮询（后端已有 queued/running 任务时）
  // -------------------------------------------------------------------------

  function clearAutoPoll() {
    if (state.autoPollTimer) {
      clearTimeout(state.autoPollTimer);
      state.autoPollTimer = null;
    }
  }

  function scheduleAutoRefresh() {
    if (state.autoPollTimer || state.generating) return;
    if (!state.backendReady || state.fatal) return;
    state.autoPollTimer = setTimeout(async () => {
      state.autoPollTimer = null;
      if (!state.backendReady || state.fatal || state.generating) return;
      await refreshLatestSilently();
    }, AUTO_REFRESH_INTERVAL_MS);
  }

  function manageAutoPoll() {
    if (!state.backendReady || state.fatal || state.generating) {
      clearAutoPoll();
      return;
    }
    if (isAutoActive()) {
      scheduleAutoRefresh();
    } else {
      clearAutoPoll();
    }
  }

  // -------------------------------------------------------------------------
  // 手动刷新（generate → 轮询 job → 重新加载 → 通知）
  // -------------------------------------------------------------------------

  async function handleRefreshClick() {
    if (state.generating || !state.backendReady || state.fatal) return;
    if (isAutoActive()) {
      showToast('已有生成任务正在进行，请稍候', 'warn');
      return;
    }

    state.generating = true;
    state.activeJobId = null;
    clearAutoPoll();
    clearTodoError();
    renderBriefing();
    renderFooter();

    try {
      const startRes = await safeCall(() => api.refresh());
      if (!startRes.ok) {
        const error = startRes.error || {};
        if (error.code === 'GENERATION_IN_PROGRESS') {
          showToast('已有生成任务正在进行，请稍候', 'warn');
          // 重新加载以呈现后端正在运行的任务，并自动轮询其完成。
          await loadAll({ silent: true });
        } else if (isBackendDownError(error)) {
          enterFatalFromError(error);
        } else {
          showToast(`触发刷新失败：${error.message || '未知错误'}`, 'error');
        }
        return;
      }

      const jobId = startRes.data ? startRes.data.job_id : null;
      if (!Number.isInteger(jobId) || jobId < 1) {
        showToast('后端返回了无效的任务编号', 'error');
        return;
      }
      state.activeJobId = jobId;

      const outcome = await pollJobUntilDone(jobId);
      if (outcome.kind === 'aborted') return;

      if (outcome.kind === 'done') {
        await loadAll({ silent: true });
        if (outcome.job.status === 'succeeded') {
          const headline =
            state.latest && state.latest.briefing && typeof state.latest.briefing.headline === 'string'
              ? state.latest.briefing.headline
              : '';
          // 通知失败不影响刷新结果展示。
          safeCall(() => api.notifyReady(headline ? { headline } : {}));
          showToast('简报已更新', 'success');
        } else {
          const reason = outcome.job.error || '生成任务失败';
          showToast(`生成失败：${reason}`, 'error');
        }
        return;
      }

      if (outcome.kind === 'timeout') {
        showToast('生成超时，请稍后重试', 'warn');
        await loadAll({ silent: true });
        return;
      }

      if (outcome.kind === 'error') {
        if (isBackendDownError(outcome.error)) {
          enterFatalFromError(outcome.error);
        } else {
          showToast(`查询生成进度失败：${(outcome.error && outcome.error.message) || '未知错误'}`, 'error');
          await loadAll({ silent: true });
        }
      }
    } finally {
      state.generating = false;
      state.activeJobId = null;
      renderAll();
      manageAutoPoll();
    }
  }

  async function pollJobUntilDone(jobId) {
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    for (;;) {
      if (!state.generating) return { kind: 'aborted' };
      if (Date.now() >= deadline) return { kind: 'timeout' };

      const res = await safeCall(() => api.getJob(jobId));
      if (!state.generating) return { kind: 'aborted' };
      if (!res.ok) return { kind: 'error', error: res.error || { code: 'UNKNOWN', message: '查询任务失败' } };

      const job = res.data;
      if (!job || typeof job !== 'object') {
        return { kind: 'error', error: { code: 'INVALID_RESPONSE', message: '后端返回了无效的任务数据' } };
      }
      if (job.status === 'succeeded' || job.status === 'failed') {
        return { kind: 'done', job };
      }
      await delay(POLL_INTERVAL_MS);
    }
  }

  async function handleOpenExternal(url) {
    const res = await safeCall(() => api.openExternal(url));
    if (!res.ok) {
      showToast((res.error && res.error.message) || '无法打开链接', 'error');
    }
  }

  // -------------------------------------------------------------------------
  // 待办
  // -------------------------------------------------------------------------

  function clearTodoError() {
    clearTimeout(todoErrorTimer);
    todoErrorTimer = null;
    show(els.todoError, false);
    els.todoErrorText.textContent = '';
    show(els.todoErrorRetry, false);
  }

  function showTodoError(message, options) {
    const opts = options || {};
    clearTimeout(todoErrorTimer);
    todoErrorTimer = null;
    els.todoErrorText.textContent = message;
    show(els.todoError, true);
    show(els.todoErrorRetry, Boolean(opts.retry));
    if (!opts.retry) {
      const ttl = Number.isFinite(opts.duration) ? opts.duration : TODO_ERROR_DURATION_MS;
      todoErrorTimer = setTimeout(() => {
        show(els.todoError, false);
        els.todoErrorText.textContent = '';
      }, ttl);
    }
  }

  function clearFormInvalidState() {
    for (const field of [els.todoInput, els.todoDueInput]) {
      if (!field) continue;
      field.classList.remove('invalid');
      field.removeAttribute('aria-invalid');
    }
  }

  function clearFormError() {
    clearTimeout(formErrorTimer);
    formErrorTimer = null;
    show(els.todoFormError, false);
    els.todoFormError.textContent = '';
    clearFormInvalidState();
  }

  function showFormError(message, field) {
    clearTimeout(formErrorTimer);
    els.todoFormError.textContent = message;
    show(els.todoFormError, true);
    clearFormInvalidState();
    const target = field || els.todoInput;
    target.classList.add('invalid');
    target.setAttribute('aria-invalid', 'true');
    formErrorTimer = setTimeout(() => {
      show(els.todoFormError, false);
      clearFormInvalidState();
    }, FORM_ERROR_DURATION_MS);
  }

  function replaceTodo(updated) {
    if (!updated || typeof updated !== 'object') return;
    let found = false;
    state.todos = state.todos.map((todo) => {
      if (todo.id === updated.id) {
        found = true;
        return updated;
      }
      return todo;
    });
    if (!found) state.todos = [...state.todos, updated];
  }

  function syncEditingTodo() {
    if (state.editingTodoId === null) return;
    if (!state.todos.some((todo) => todo.id === state.editingTodoId)) {
      state.editingTodoId = null;
      state.editingDraft = null;
      state.editingDueDraft = null;
      state.focusEditId = null;
    }
  }

  function handleMutationFailure(error, prefix) {
    if (isBackendDownError(error)) {
      enterFatalFromError(error);
      return true;
    }
    showTodoError(`${prefix}：${(error && error.message) || '未知错误'}`);
    return false;
  }

  function setTodoDuePanel(open, options = {}) {
    state.todoManualDueOpen = Boolean(open);
    show(els.todoDuePanel, state.todoManualDueOpen);
    els.todoDueToggle.setAttribute('aria-expanded', state.todoManualDueOpen ? 'true' : 'false');
    els.todoDueToggle.textContent = state.todoManualDueOpen ? '收起手动设置' : '手动设置截止时间';
    if (!state.todoManualDueOpen && options.clear !== false) {
      els.todoDueInput.value = '';
      state.todoInferenceDismissed = false;
      refreshTodoInference();
    }
  }

  function refreshTodoInference() {
    if (!els.todoInfer) return;
    const text = els.todoInput.value.trim();
    if (!text || els.todoDueInput.value || state.todoInferenceDismissed) {
      state.todoInference = null;
      show(els.todoInfer, false);
      return;
    }
    const inferred = F.inferTodoTime(text, Date.now());
    state.todoInference = inferred;
    if (inferred.kind === 'exact') {
      const leadText =
        inferred.reminderLeadMinutes === 0 ? '到点提醒' : `提前 ${inferred.reminderLeadMinutes} 分钟提醒`;
      els.todoInferText.textContent = `截止 ${inferred.label} · ${leadText}`;
      show(els.todoInferChip, true);
    } else if (inferred.kind === 'date') {
      els.todoInferText.textContent = `${inferred.label}到期（模糊） · 每 4 小时提醒`;
      show(els.todoInferChip, true);
    } else {
      els.todoInferText.textContent = '未发现明确时间 · 每 4 小时温和提醒';
      show(els.todoInferChip, false);
    }
    show(els.todoInfer, true);
  }

  function editInferredTodoTime() {
    const inferred = state.todoInference;
    if (!inferred || inferred.kind === 'none') {
      els.todoDueInput.value = '';
    } else if (inferred.kind === 'exact') {
      els.todoDueInput.value = F.apiDueAtToLocalInput(inferred.dueAt);
    } else if (inferred.dueDate) {
      els.todoDueInput.value = `${inferred.dueDate}T09:00`;
    }
    setTodoDuePanel(true);
    refreshTodoInference();
    els.todoDueInput.focus();
  }

  function resetTodoAssist() {
    state.todoInference = null;
    state.todoInferenceDismissed = false;
    state.todoManualDueOpen = false;
    els.todoDueInput.value = '';
    show(els.todoDuePanel, false);
    els.todoDueToggle.setAttribute('aria-expanded', 'false');
    els.todoDueToggle.textContent = '手动设置截止时间';
    show(els.todoInfer, false);
  }

  function updateAddButton() {
    els.todoAdd.disabled = state.creatingTodo;
    els.todoAddLabel.textContent = state.creatingTodo ? '添加中…' : '添加';
    renderVoiceButton();
  }

  function renderVoiceButton() {
    if (!els.todoVoice) return;
    const listening = Boolean(state.voiceListening);
    const preparing = listening && !state.voiceReady && !state.voiceFinishing;
    els.todoVoice.classList.toggle('listening', listening);
    els.todoVoice.setAttribute('aria-pressed', listening ? 'true' : 'false');
    let label = '语音输入待办';
    let title = '语音输入（本地离线识别）';
    if (listening) {
      if (state.voiceStopping) {
        label = '正在取消语音输入';
        title = '正在取消本次语音输入（不保存录音）';
      } else if (state.voiceFinishing) {
        label = '正在识别已录内容';
        title = '正在识别刚才说的话';
      } else if (preparing) {
        label = '正在准备麦克风';
        title = '正在准备麦克风，请稍候';
      } else {
        label = '结束录音并识别';
        title = '结束录音并识别已说的内容（Esc 取消）';
      }
    }
    els.todoVoice.setAttribute('aria-label', label);
    els.todoVoice.title = title;
    els.todoVoice.disabled = state.creatingTodo;
    if (state.voiceStopping || state.voiceFinishing || preparing) {
      els.todoVoice.setAttribute('aria-disabled', 'true');
    } else {
      els.todoVoice.removeAttribute('aria-disabled');
    }
    if (els.todoVoiceCancel) {
      show(els.todoVoiceCancel, listening);
      els.todoVoiceCancel.disabled = state.voiceStopping;
      els.todoVoiceCancel.textContent = state.voiceStopping ? '正在取消…' : '取消本次语音';
    }
  }

  function setVoiceStatus(message, ttlMs) {
    clearTimeout(voiceStatusTimer);
    voiceStatusTimer = null;
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text) {
      els.voiceStatus.textContent = '';
      show(els.voiceStatus, false);
      return;
    }
    // 先显示 live region 再更新文本，确保辅助技术播报状态变化。
    show(els.voiceStatus, true);
    els.voiceStatus.textContent = text;
    if (Number.isFinite(ttlMs)) {
      voiceStatusTimer = setTimeout(() => {
        show(els.voiceStatus, false);
        els.voiceStatus.textContent = '';
      }, ttlMs);
    }
  }

  /**
   * 把识别文本填入待办输入框（不自动提交）。拼接/容量逻辑在 format.js 的纯函数
   * mergeVoiceTranscript 中实现并单测；满 500 字时不修改输入框且返回 full=true。
   */
  function applyVoiceTranscript(text) {
    const max = Number(els.todoInput.getAttribute('maxlength')) || 500;
    const applied = F.mergeVoiceTranscript({ current: els.todoInput.value, text, maxLength: max });
    if (applied.full || applied.addedChars <= 0) return applied;
    els.todoInput.value = applied.value;
    clearFormError();
    els.todoInput.focus();
    try {
      const end = els.todoInput.value.length;
      els.todoInput.setSelectionRange(end, end);
    } catch {
      /* 某些输入类型不支持选区时忽略 */
    }
    return applied;
  }

  function cancelVoiceIfListening() {
    if (!state.voiceListening || state.voiceStopping) return;
    state.voiceStopping = true;
    renderVoiceButton();
    setVoiceStatus('正在取消本次语音输入（不保存录音）…');
    safeCall(() => api.cancelVoiceInput()).then((res) => {
      if (!res.ok) {
        state.voiceStopping = false;
        renderVoiceButton();
        showToast('无法取消语音输入，请稍候', 'warn');
      }
    });
  }

  function finishVoiceIfListening() {
    if (!state.voiceListening || state.voiceStopping || state.voiceFinishing) return;
    if (!state.voiceReady) {
      setVoiceStatus('麦克风还在准备，请稍候；要放弃请点“取消本次语音”');
      return;
    }
    state.voiceFinishing = true;
    renderVoiceButton();
    setVoiceStatus('正在结束录音并识别刚才说的话…');
    safeCall(() => api.finishVoiceInput()).then((res) => {
      if (!state.voiceListening || state.voiceStopping) return;
      if (res.ok && res.data && res.data.finished) return;
      if (!state.voiceFinishing) return;
      state.voiceFinishing = false;
      renderVoiceButton();
      setVoiceStatus('没有可结束的录音，请重试或点“取消本次语音”');
    });
  }

  async function handleVoiceClick() {
    if (state.voiceStopping || state.voiceFinishing) return;
    if (state.voiceListening) {
      finishVoiceIfListening();
      return;
    }
    if (state.creatingTodo) return;
    if (typeof api.startVoiceInput !== 'function') {
      showToast('语音输入暂不可用，请手动输入', 'error');
      return;
    }

    clearFormError();
    clearTodoError();
    state.voiceListening = true;
    state.voiceReady = false;
    state.voiceFinishing = false;
    state.voiceStopping = false;
    renderVoiceButton();
    setVoiceStatus('正在准备麦克风…（Esc 取消）');

    const res = await safeCall(() => api.startVoiceInput());
    state.voiceListening = false;
    state.voiceReady = false;
    state.voiceFinishing = false;
    state.voiceStopping = false;
    renderVoiceButton();

    if (!res.ok) {
      const error = res.error || {};
      if (error.code === 'VOICE_CANCELLED') {
        setVoiceStatus('已取消语音输入', 2000);
        return;
      }
      setVoiceStatus('');
      showToast(error.message || '语音识别失败，请重试或手动输入', error.code === 'VOICE_NO_SPEECH' ? 'warn' : 'error');
      return;
    }

    const text = res.data && typeof res.data.text === 'string' ? res.data.text.trim() : '';
    if (!text) {
      setVoiceStatus('');
      showToast('没有听到清楚的内容，请重试', 'warn');
      return;
    }
    const applied = applyVoiceTranscript(text);
    state.todoInferenceDismissed = false;
    refreshTodoInference();
    const confidence = res.data && res.data.confidence;
    setVoiceStatus(F.voiceResultNotice({ ...applied, confidence }), 4000);
    if (applied.full) {
      showToast('输入框已达 500 字上限，语音内容未追加', 'warn');
    }
  }

  async function handleAddTodo(event) {
    if (event) event.preventDefault();
    if (state.creatingTodo) return;
    if (!state.backendReady || state.fatal) return;
    cancelVoiceIfListening();

    const text = els.todoInput.value.trim();
    const dueValue = els.todoDueInput.value;
    let manualDueMs = null;
    clearTodoError();
    if (!text) {
      showFormError('请输入待办内容', els.todoInput);
      els.todoInput.focus();
      return;
    }
    if (dueValue) {
      if (!F.isValidLocalDueInput(dueValue)) {
        setTodoDuePanel(true, { clear: false });
        showFormError('截止时间格式无效，请重新选择（北京时间）', els.todoDueInput);
        els.todoDueInput.focus();
        return;
      }
      manualDueMs = F.localDueInputToEpochMs(dueValue);
      if (manualDueMs === null || manualDueMs <= Date.now()) {
        setTodoDuePanel(true, { clear: false });
        showFormError('截止时间必须晚于当前时间（北京时间）', els.todoDueInput);
        els.todoDueInput.focus();
        return;
      }
    }
    clearFormError();

    const payload = { text };
    if (dueValue) {
      payload.due_at = F.localDueInputToApi(dueValue);
      payload.reminder_mode = 'due';
      // 短时截止（不足 15 分钟）时缩小提前量，避免刚保存就立刻提醒。
      payload.reminder_lead_minutes = F.leadMinutesForDue(manualDueMs, Date.now());
    } else {
      const inferred = state.todoInferenceDismissed ? null : F.inferTodoTime(text, Date.now());
      if (inferred && inferred.kind === 'exact') {
        payload.due_at = inferred.dueAt;
        payload.reminder_mode = 'due';
        payload.reminder_lead_minutes = inferred.reminderLeadMinutes;
      } else {
        if (inferred && inferred.kind === 'date' && inferred.dueDate) payload.due_date = inferred.dueDate;
        payload.reminder_mode = 'interval';
        payload.reminder_interval_minutes = F.DEFAULT_INTERVAL_MINUTES;
      }
    }

    state.creatingTodo = true;
    updateAddButton();

    const res = await safeCall(() => api.createTodo(payload));

    state.creatingTodo = false;
    updateAddButton();

    if (!res.ok) {
      handleMutationFailure(res.error, '添加待办失败');
      return;
    }
    if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
      state.todos = [...state.todos, res.data];
      state.todosLoaded = true;
      state.todosError = null;
    } else {
      await loadTodosOnly();
    }
    els.todoInput.value = '';
    resetTodoAssist();
    renderTodos();
    if (!els.todoInput.disabled) els.todoInput.focus();
  }

  async function handleToggleTodo(todo, nextDone) {
    if (state.pendingTodoIds.has(todo.id)) return;
    clearTodoError();

    const previous = state.todos.find((item) => item.id === todo.id) || todo;
    replaceTodo({ ...previous, done: nextDone });
    state.pendingTodoIds.add(todo.id);
    renderTodos();

    const res = await safeCall(() => api.updateTodo(todo.id, { done: nextDone }));
    state.pendingTodoIds.delete(todo.id);

    if (res.ok && res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
      replaceTodo(res.data);
      renderTodos();
      return;
    }
    replaceTodo(previous);
    renderTodos();
    if (!res.ok) handleMutationFailure(res.error, '更新待办失败');
  }

  function startTodoEdit(id) {
    const todo = state.todos.find((item) => item.id === id);
    if (!todo) return;
    clearTodoError();
    state.editingTodoId = id;
    state.editingDraft = todo.text;
    state.editingDueDraft = F.apiDueAtToLocalInput(todo.due_at);
    state.focusEditId = id;
    renderTodos();
  }

  async function snoozeTodoReminder(todo, minutes = 10) {
    if (!todo || state.pendingTodoIds.has(todo.id)) return;
    clearTodoError();
    state.pendingTodoIds.add(todo.id);
    renderTodos();
    const res = await safeCall(() => api.updateTodo(todo.id, { reminder_snooze_minutes: minutes }));
    state.pendingTodoIds.delete(todo.id);
    if (!res.ok) {
      renderTodos();
      handleMutationFailure(res.error, '安排稍后提醒失败');
      return;
    }
    replaceTodo(res.data);
    renderTodos();
    showToast(`已安排 ${minutes} 分钟后提醒`, 'info');
  }

  function cancelTodoEdit() {
    if (state.editingTodoId === null) return;
    state.editingTodoId = null;
    state.editingDraft = null;
    state.editingDueDraft = null;
    state.focusEditId = null;
    renderTodos();
  }

  async function saveTodoEdit(todo, input, dueInput) {
    if (state.pendingTodoIds.has(todo.id)) return;
    const text = input.value.trim();
    const dueValue = dueInput ? dueInput.value : '';
    const originalDueValue = F.apiDueAtToLocalInput(todo.due_at);
    let newDueLead = null;
    clearTodoError();
    if (!text) {
      showTodoError('待办内容不能为空，请输入内容或取消编辑。');
      input.focus();
      return;
    }
    const textChanged = text !== todo.text;
    const dueChanged = dueValue !== originalDueValue;
    if (!textChanged && !dueChanged) {
      cancelTodoEdit();
      return;
    }
    if (dueChanged && dueValue) {
      if (!F.isValidLocalDueInput(dueValue)) {
        showTodoError('截止时间格式无效，请重新选择（北京时间）。');
        if (dueInput) dueInput.focus();
        return;
      }
      const dueMs = F.localDueInputToEpochMs(dueValue);
      if (dueMs === null || dueMs <= Date.now()) {
        showTodoError('截止时间必须晚于当前时间（北京时间）。');
        if (dueInput) dueInput.focus();
        return;
      }
      newDueLead = F.leadMinutesForDue(dueMs, Date.now());
    }

    const patch = {};
    if (textChanged) patch.text = text;
    if (dueChanged) {
      patch.due_at = dueValue ? F.localDueInputToApi(dueValue) : null;
      if (dueValue) {
        patch.reminder_mode = 'due';
        patch.reminder_lead_minutes = newDueLead;
      } else {
        patch.reminder_mode = 'none';
      }
    }
    if (Object.keys(patch).length === 0) {
      cancelTodoEdit();
      return;
    }

    state.editingDraft = input.value;
    state.editingDueDraft = dueValue;
    state.pendingTodoIds.add(todo.id);
    renderTodos();

    const res = await safeCall(() => api.updateTodo(todo.id, patch));
    state.pendingTodoIds.delete(todo.id);

    if (res.ok && res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
      replaceTodo(res.data);
      state.editingTodoId = null;
      state.editingDraft = null;
      state.editingDueDraft = null;
      state.focusEditId = null;
      renderTodos();
      return;
    }
    renderTodos();
    if (!res.ok) {
      const fatal = handleMutationFailure(res.error, '保存待办失败');
      if (!fatal) {
        const nextInput = els.todoList.querySelector('.todo-edit-input');
        if (nextInput) {
          nextInput.focus();
          const end = nextInput.value.length;
          try {
            nextInput.setSelectionRange(end, end);
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  async function deleteTodoItem(todo) {
    if (state.pendingTodoIds.has(todo.id)) return;
    clearTodoError();
    state.pendingTodoIds.add(todo.id);
    renderTodos();

    const res = await safeCall(() => api.deleteTodo(todo.id));
    state.pendingTodoIds.delete(todo.id);

    if (res.ok) {
      state.todos = state.todos.filter((item) => item.id !== todo.id);
      if (state.editingTodoId === todo.id) {
        state.editingTodoId = null;
        state.editingDraft = null;
        state.editingDueDraft = null;
        state.focusEditId = null;
      }
      renderTodos();
      return;
    }
    renderTodos();
    handleMutationFailure(res.error, '删除待办失败');
  }

  function renderTodoItem(todo) {
    const li = createEl('li', 'todo-item');
    li.dataset.testid = 'todo-item';
    li.dataset.todoId = String(todo.id);
    li.dataset.done = todo.done ? 'true' : 'false';
    const pending = state.pendingTodoIds.has(todo.id);
    if (pending) li.classList.add('pending');
    if (todo.done) li.classList.add('done');

    // 编辑模式
    if (state.editingTodoId === todo.id) {
      li.classList.add('editing');
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'todo-edit-input';
      input.dataset.testid = 'todo-edit-input';
      input.maxLength = 500;
      input.value = state.editingDraft !== null && state.editingDraft !== undefined ? state.editingDraft : todo.text;
      input.disabled = pending;
      input.setAttribute('aria-label', '编辑待办内容');

      const dueId = `todo-edit-due-${todo.id}`;
      const dueInput = document.createElement('input');
      dueInput.type = 'datetime-local';
      dueInput.step = '60';
      dueInput.id = dueId;
      dueInput.className = 'todo-edit-due-input';
      dueInput.dataset.testid = 'todo-edit-due-input';
      dueInput.value =
        state.editingDueDraft !== null && state.editingDueDraft !== undefined
          ? state.editingDueDraft
          : F.apiDueAtToLocalInput(todo.due_at);
      dueInput.disabled = pending;
      dueInput.setAttribute('aria-label', '截止时间（北京时间，可选）');

      input.addEventListener('input', () => {
        state.editingDraft = input.value;
      });
      dueInput.addEventListener('input', () => {
        state.editingDueDraft = dueInput.value;
      });
      const onEditKeydown = (event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          saveTodoEdit(todo, input, dueInput);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          cancelTodoEdit();
        }
      };
      input.addEventListener('keydown', onEditKeydown);
      dueInput.addEventListener('keydown', onEditKeydown);

      const fields = createEl('div', 'todo-edit-fields');
      const dueRow = createEl('div', 'todo-edit-due-row');
      const dueLabel = createEl('label', 'todo-edit-due-label', '截止时间（北京时间，可选）');
      dueLabel.htmlFor = dueId;
      dueRow.append(dueLabel, dueInput);
      fields.append(input, dueRow);

      const row = createEl('div', 'todo-edit-row');
      const actions = createEl('div', 'todo-edit-actions');
      const saveBtn = createEl('button', 'button primary', '保存');
      saveBtn.type = 'button';
      saveBtn.dataset.testid = 'todo-save';
      saveBtn.disabled = pending;
      saveBtn.addEventListener('click', () => saveTodoEdit(todo, input, dueInput));
      const cancelBtn = createEl('button', 'button', '取消');
      cancelBtn.type = 'button';
      cancelBtn.dataset.testid = 'todo-cancel';
      cancelBtn.disabled = pending;
      cancelBtn.addEventListener('click', () => cancelTodoEdit());
      actions.append(saveBtn, cancelBtn);
      row.append(fields, actions);
      li.append(row);

      if (state.focusEditId === todo.id) {
        state.focusEditId = null;
        queueMicrotask(() => {
          if (input.isConnected) {
            input.focus();
            input.select();
          }
        });
      }
      return li;
    }

    // 展示模式
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'todo-check';
    check.dataset.testid = 'todo-checkbox';
    check.checked = Boolean(todo.done);
    check.disabled = pending;
    check.setAttribute('aria-label', `待办：${todo.text}（${todo.done ? '已完成' : '未完成'}）`);
    check.addEventListener('change', () => {
      handleToggleTodo(todo, check.checked);
    });

    const body = createEl('div', 'todo-body');
    const text = createEl('span', 'todo-text', todo.text);
    text.dataset.testid = 'todo-text';
    body.append(text);
    const schedule = F.describeTodoSchedule(todo, Date.now());
    if (schedule.labels.length > 0 || (!todo.done && schedule.nextText && todo.reminder_mode === 'interval')) {
      const due = createEl('div', 'todo-due');
      due.dataset.testid = 'todo-due';
      for (const label of schedule.labels) {
        const pill = createEl('span', `todo-schedule-pill ${label.tone}`, label.text);
        due.append(pill);
      }
      if (!todo.done && todo.reminder_mode === 'interval' && schedule.nextText) {
        const next = createEl('span', 'todo-next-reminder');
        next.append(createIcon('clock'), document.createTextNode(schedule.nextText));
        due.append(next);
      }
      body.append(due);
    }

    const actions = createEl('div', 'todo-actions');
    const reminderMode =
      todo.reminder_mode || (todo.due_at && todo.reminder_at ? 'due' : 'none');
    const reminderMs = Date.parse(todo.reminder_at);
    if (
      !todo.done &&
      reminderMode !== 'none' &&
      Number.isFinite(reminderMs) &&
      (reminderMode === 'interval' || reminderMs <= Date.now())
    ) {
      const snoozeBtn = createEl('button', 'icon-button');
      snoozeBtn.type = 'button';
      snoozeBtn.title = '10 分钟后提醒我';
      snoozeBtn.dataset.testid = 'todo-snooze';
      snoozeBtn.setAttribute('aria-label', `把“${todo.text}”的提醒安排到 10 分钟后`);
      snoozeBtn.disabled = pending;
      snoozeBtn.append(createIcon('bell'));
      snoozeBtn.addEventListener('click', () => snoozeTodoReminder(todo, 10));
      actions.append(snoozeBtn);
    }
    const editBtn = createEl('button', 'icon-button');
    editBtn.type = 'button';
    editBtn.title = '编辑';
    editBtn.dataset.testid = 'todo-edit';
    editBtn.setAttribute('aria-label', `编辑待办：${todo.text}`);
    editBtn.disabled = pending;
    editBtn.append(createIcon('edit'));
    editBtn.addEventListener('click', () => startTodoEdit(todo.id));

    const delBtn = createEl('button', 'icon-button danger');
    delBtn.type = 'button';
    delBtn.title = '删除';
    delBtn.dataset.testid = 'todo-delete';
    delBtn.setAttribute('aria-label', `删除待办：${todo.text}`);
    delBtn.disabled = pending;
    delBtn.append(createIcon('trash'));
    delBtn.addEventListener('click', () => deleteTodoItem(todo));

    actions.append(editBtn, delBtn);
    li.append(check, body, actions);
    return li;
  }

  function renderTodos() {
    renderEveningReminder();
    const total = state.todos.length;
    const unfinished = F.countUnfinished(state.todos);
    els.todosCount.textContent = total === 0 ? '' : `${unfinished} 件待完成`;
    updateAddButton();

    const loadingFirst = state.todosLoading && !state.todosLoaded;
    const fragment = document.createDocumentFragment();
    if (!loadingFirst) {
      for (const todo of state.todos) {
        if (todo && typeof todo === 'object') fragment.append(renderTodoItem(todo));
      }
    }
    els.todoList.replaceChildren(fragment);
    show(els.todoLoading, loadingFirst);
    show(els.todoEmpty, !loadingFirst && state.todosLoaded && total === 0 && !state.todosError);

    const nowMs = Date.now();
    const nextReminder = state.todos
      .filter(
        (todo) =>
          todo &&
          !todo.done &&
          todo.reminder_mode !== 'none' &&
          Number.isFinite(Date.parse(todo.reminder_at)) &&
          Date.parse(todo.reminder_at) > nowMs,
      )
      .sort((a, b) => Date.parse(a.reminder_at) - Date.parse(b.reminder_at))[0];
    if (nextReminder) {
      els.todoScheduleFooterText.textContent = `${F.describeTodoSchedule(nextReminder, nowMs).nextText} · ${nextReminder.text}`;
      show(els.todoScheduleFooter, true);
    } else {
      els.todoScheduleFooterText.textContent = '';
      show(els.todoScheduleFooter, false);
    }

    if (state.todosError) {
      showTodoError(`待办加载失败：${state.todosError.message || '未知错误'}`, { retry: true });
    }
  }

  // -------------------------------------------------------------------------
  // 窗口重新显示时静默刷新
  // -------------------------------------------------------------------------

  function maybeReloadOnShow() {
    if (!state.backendReady || state.fatal || state.generating || !state.loadedOnce) return;
    if (Date.now() - state.lastLoadAt < SILENT_RELOAD_MIN_INTERVAL_MS) return;
    loadAll({ silent: true });
  }

  /**
   * 主进程成功 ack 提醒后只推送待办 id 触发刷新：轮询/通知可能连续处理多条，
   * 防抖合并为一次 listTodos；若用户正在保存待办，稍后重试，避免与本地乐观更新打架。
   */
  function scheduleTodoReminderRefresh() {
    if (!state.backendReady || state.fatal) return;
    clearTimeout(todoReminderRefreshTimer);
    todoReminderRefreshTimer = setTimeout(() => {
      todoReminderRefreshTimer = null;
      if (!state.backendReady || state.fatal) return;
      if (state.creatingTodo || state.pendingTodoIds.size > 0) {
        scheduleTodoReminderRefresh();
        return;
      }
      loadTodosOnly();
    }, 350);
  }

  // -------------------------------------------------------------------------
  // 初始化
  // -------------------------------------------------------------------------

  function cacheElements() {
    els.app = byId('app');
    els.settingsButton = byId('settings-button');
    els.hideButton = byId('hide-button');
    els.headerSubtitle = byId('header-subtitle');
    els.holidayBadge = byId('holiday-badge');
    els.content = byId('content');
    els.startupState = byId('startup-state');
    els.startupDetail = byId('startup-detail');
    els.fatalState = byId('fatal-state');
    els.fatalDetail = byId('fatal-detail');
    els.retryBackendButton = byId('retry-backend-button');
    els.openLogsButton = byId('open-logs-button');
    els.workspace = byId('workspace');

    els.briefingLoading = byId('briefing-loading');
    els.briefingError = byId('briefing-error');
    els.briefingErrorText = byId('briefing-error-text');
    els.briefingErrorRetry = byId('briefing-error-retry');
    els.briefingView = byId('briefing-view');
    els.staleBanner = byId('stale-banner');
    els.staleDetail = byId('stale-detail');
    els.staleTime = byId('stale-time');
    els.refreshingBanner = byId('refreshing-banner');
    els.refreshingTitle = byId('refreshing-title');
    els.refreshingDetail = byId('refreshing-detail');
    els.briefingDate = byId('briefing-date');
    els.briefingSlot = byId('briefing-slot');
    els.briefingGenerated = byId('briefing-generated');
    els.weatherPanel = byId('weather-panel');
    els.briefingHeading = byId('briefing-heading');
    els.eveningReminder = byId('evening-todo-reminder');
    els.eveningReminderText = byId('evening-todo-reminder-text');
    els.eveningReminderIcon = byId('evening-todo-reminder-icon');
    els.newsCount = byId('news-count');
    els.newsList = byId('news-list');
    els.newsEmpty = byId('news-empty');
    els.sourcesCount = byId('sources-count');
    els.sourcesList = byId('sources-list');
    els.sourcesEmpty = byId('sources-empty');

    els.emptyView = byId('empty-view');
    els.emptyIcon = byId('empty-icon');
    els.emptyKicker = byId('empty-kicker');
    els.emptyTitle = byId('empty-title');
    els.emptyDetail = byId('empty-detail');
    els.emptyError = byId('empty-error');
    els.emptyGenerating = byId('empty-generating');
    els.emptyGeneratingText = byId('empty-generating-text');

    els.todosCount = byId('todos-count');
    els.todoForm = byId('todo-form');
    els.todoInput = byId('todo-input');
    els.todoDueInput = byId('todo-due-input');
    els.todoDuePanel = byId('todo-due-panel');
    els.todoDueToggle = byId('todo-due-toggle');
    els.todoDueHint = byId('todo-due-hint');
    els.todoInfer = byId('todo-infer');
    els.todoInferText = byId('todo-infer-text');
    els.todoInferChip = byId('todo-infer-chip');
    els.todoInferEdit = byId('todo-infer-edit');
    els.todoInferDismiss = byId('todo-infer-dismiss');
    els.todoVoice = byId('todo-voice');
    els.todoVoiceCancel = byId('todo-voice-cancel');
    els.voiceStatus = byId('voice-status');
    els.todoAdd = byId('todo-add');
    els.todoAddLabel = byId('todo-add-label');
    els.todoFormError = byId('todo-form-error');
    els.todoError = byId('todo-error');
    els.todoErrorText = byId('todo-error-text');
    els.todoErrorRetry = byId('todo-error-retry');
    els.todoLoading = byId('todo-loading');
    els.todoList = byId('todo-list');
    els.todoEmpty = byId('todo-empty');
    els.todoScheduleFooter = byId('todo-schedule-footer');
    els.todoScheduleFooterText = byId('todo-schedule-footer-text');

    els.footerDot = byId('footer-dot');
    els.footerStatusText = byId('footer-status-text');
    els.refreshButton = byId('refresh-button');
    els.refreshSpinner = byId('refresh-spinner');
    els.refreshIcon = byId('refresh-icon');
    els.refreshLabel = byId('refresh-label');
    els.toastRegion = byId('toast-region');
    els.preferencesModal = byId('preferences-modal');
    els.preferencesPanel = els.preferencesModal.querySelector('.modal-panel');
    els.preferencesOptions = byId('preferences-options');
    els.preferencesError = byId('preferences-error');
    els.preferencesSave = byId('preferences-save');
    els.preferencesCancel = byId('preferences-cancel');

    els.settingsModal = byId('settings-modal');
    els.settingsPanel = byId('settings-panel');
    els.settingsClose = byId('settings-close');
    els.settingsLoading = byId('settings-loading');
    els.settingsLoadError = byId('settings-load-error');
    els.settingsLoadErrorText = byId('settings-load-error-text');
    els.settingsRetry = byId('settings-retry');
    els.settingsForm = byId('settings-form');

    els.settingsTopics = byId('settings-topics');
    els.settingsTopicsError = byId('settings-topics-error');
    els.settingsResetTopics = byId('settings-reset-topics');
    els.settingsResetTopicsConfirm = byId('settings-reset-topics-confirm');
    els.settingsResetTopicsCancel = byId('settings-reset-topics-cancel');
    els.settingsResetTopicsApply = byId('settings-reset-topics-apply');
    els.settingsClickPersonalization = byId('settings-click-personalization');
    els.settingsClickStats = byId('settings-click-stats');
    els.settingsClearHistory = byId('settings-clear-history');
    els.settingsClearHistoryConfirm = byId('settings-clear-history-confirm');
    els.settingsClearHistoryConfirmText = byId('settings-clear-history-confirm-text');
    els.settingsClearHistoryCancel = byId('settings-clear-history-cancel');
    els.settingsClearHistoryApply = byId('settings-clear-history-apply');
    els.settingsClearHistoryError = byId('settings-clear-history-error');
    els.settingsDataDir = byId('settings-data-dir');
    els.settingsPreferencesFile = byId('settings-preferences-file');
    els.settingsInteractionsFile = byId('settings-interactions-file');
    els.settingsAiSettingsFile = byId('settings-ai-settings-file');
    els.settingsKeyFile = byId('settings-key-file');

    els.settingsOfflineNotice = byId('settings-offline-notice');
    els.settingsOfflineNoticeText = byId('settings-offline-notice-text');
    els.settingsExternalNotice = byId('settings-external-notice');
    els.settingsAiSettingsWarning = byId('settings-ai-settings-warning');
    els.settingsAiSettingsWarningText = byId('settings-ai-settings-warning-text');
    els.settingsAiEnvWarning = byId('settings-ai-env-warning');
    els.settingsAiEnvWarningText = byId('settings-ai-env-warning-text');
    els.settingsAiEnabled = byId('settings-ai-enabled');
    els.settingsAiEnabledOverride = byId('settings-ai-enabled-override');
    els.settingsOnlineMode = byId('settings-online-mode');
    els.settingsOnlineModeOverride = byId('settings-online-mode-override');
    els.settingsModeEffective = byId('settings-mode-effective');
    els.settingsAiBaseUrl = byId('settings-ai-base-url');
    els.settingsAiBaseUrlError = byId('settings-ai-base-url-error');
    els.settingsAiBaseUrlOverride = byId('settings-ai-base-url-override');
    els.settingsAiEndpoint = byId('settings-ai-endpoint');
    els.settingsAiModel = byId('settings-ai-model');
    els.settingsAiModelError = byId('settings-ai-model-error');
    els.settingsAiModelOverride = byId('settings-ai-model-override');
    els.settingsAiKey = byId('settings-ai-key');
    els.settingsAiKeyToggle = byId('settings-ai-key-toggle');
    els.settingsAiKeyToggleIcon = byId('settings-ai-key-toggle-icon');
    els.settingsAiKeyToggleLabel = byId('settings-ai-key-toggle-label');
    els.settingsAiKeyStatus = byId('settings-ai-key-status');
    els.settingsAiKeyNote = byId('settings-ai-key-note');
    els.settingsAiEncryptionWarning = byId('settings-ai-encryption-warning');
    els.settingsAiKeyClear = byId('settings-ai-key-clear');
    els.settingsAiKeyClearConfirm = byId('settings-ai-key-clear-confirm');
    els.settingsAiKeyClearCancel = byId('settings-ai-key-clear-cancel');
    els.settingsAiKeyClearApply = byId('settings-ai-key-clear-apply');
    els.settingsAiKeyError = byId('settings-ai-key-error');
    els.settingsAiAdvanced = byId('settings-ai-advanced');
    els.settingsAiTimeout = byId('settings-ai-timeout');
    els.settingsAiTimeoutError = byId('settings-ai-timeout-error');
    els.settingsAiTimeoutOverride = byId('settings-ai-timeout-override');
    els.settingsTestAi = byId('settings-test-ai');
    els.settingsTestAiLabel = byId('settings-test-ai-label');
    els.settingsAiTestResult = byId('settings-ai-test-result');

    els.settingsApplyStatus = byId('settings-apply-status');
    els.settingsApplyError = byId('settings-apply-error');
    els.settingsApplyErrorText = byId('settings-apply-error-text');
    els.settingsSaveError = byId('settings-save-error');
    els.settingsCancel = byId('settings-cancel');
    els.settingsSave = byId('settings-save');
    els.settingsDiscardConfirm = byId('settings-discard-confirm');
    els.settingsDiscardCancel = byId('settings-discard-cancel');
    els.settingsDiscardApply = byId('settings-discard-apply');
  }

  function getFocusableElements(root) {
    if (!root) return [];
    const candidates = root.querySelectorAll(
      'button, input, select, textarea, summary, a[href], [tabindex]',
    );
    return Array.from(candidates).filter((el) => {
      if (el.disabled) return false;
      if (el.tabIndex < 0) return false;
      if (el.closest('[hidden]')) return false;
      if (el.closest('[inert]')) return false;
      if (el.getClientRects().length === 0) return false;
      return true;
    });
  }

  function handleFocusTrap(event) {
    if (event.key !== 'Tab') return;
    let root = null;
    if (state.settings.open) {
      root = state.settings.discardOpen ? els.settingsDiscardConfirm : els.settingsPanel;
    } else if (state.preferences.open) {
      root = els.preferencesPanel;
    }
    if (!root) return;
    const focusables = getFocusableElements(root);
    if (focusables.length === 0) {
      event.preventDefault();
      if (typeof root.focus === 'function') root.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    const inside = root.contains(active);
    if (event.shiftKey) {
      if (!inside || active === first) {
        event.preventDefault();
        last.focus();
      }
    } else if (!inside || active === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function bindEvents() {
    els.refreshButton.addEventListener('click', handleRefreshClick);
    els.retryBackendButton.addEventListener('click', handleRetryBackend);
    els.openLogsButton.addEventListener('click', handleOpenLogs);
    els.briefingErrorRetry.addEventListener('click', () => {
      if (state.backendReady && !state.fatal) loadAll({ silent: false });
    });
    els.todoErrorRetry.addEventListener('click', () => {
      if (state.backendReady && !state.fatal) loadTodosOnly();
    });
    els.todoForm.addEventListener('submit', handleAddTodo);
    els.todoVoice.addEventListener('click', handleVoiceClick);
    els.todoVoiceCancel.addEventListener('click', cancelVoiceIfListening);
    els.todoInput.addEventListener('input', () => {
      state.todoInferenceDismissed = false;
      if (els.todoInput.value.trim().length > 0 && els.todoInput.classList.contains('invalid')) {
        clearFormError();
      }
      refreshTodoInference();
    });
    els.todoDueInput.addEventListener('input', () => {
      state.todoInferenceDismissed = false;
      if (els.todoDueInput.classList.contains('invalid')) {
        clearFormError();
      }
      refreshTodoInference();
    });
    els.todoDueToggle.addEventListener('click', () => {
      if (state.todoManualDueOpen) {
        setTodoDuePanel(false);
      } else {
        setTodoDuePanel(true);
        els.todoDueInput.focus();
      }
    });
    els.todoInferEdit.addEventListener('click', editInferredTodoTime);
    els.todoInferDismiss.addEventListener('click', () => {
      state.todoInferenceDismissed = true;
      show(els.todoInfer, false);
    });
    els.hideButton.addEventListener('click', () => {
      safeCall(() => api.hideWindow());
    });

    // 首次引导（仅 onboarded=false 时强制显示）
    els.preferencesSave.addEventListener('click', handleSavePreferences);
    els.preferencesCancel.addEventListener('click', handlePreferencesCancel);

    // 设置入口与设置面板
    els.settingsButton.addEventListener('click', handleSettingsButtonClick);
    els.settingsClose.addEventListener('click', requestCloseSettings);
    els.settingsCancel.addEventListener('click', requestCloseSettings);
    els.settingsSave.addEventListener('click', handleSaveSettings);
    els.settingsForm.addEventListener('submit', (event) => {
      event.preventDefault();
      handleSaveSettings();
    });
    els.settingsRetry.addEventListener('click', handleSettingsRetry);
    els.settingsModal.addEventListener('click', (event) => {
      if (event.target === els.settingsModal) requestCloseSettings();
    });

    els.settingsResetTopics.addEventListener('click', () => openInlineConfirm('resetTopics'));
    els.settingsResetTopicsCancel.addEventListener('click', () => closeInlineConfirm(true));
    els.settingsResetTopicsApply.addEventListener('click', handleResetTopicsConfirm);
    els.settingsClickPersonalization.addEventListener('change', () => {
      const s = state.settings;
      if (!s.draft) return;
      s.draft.clickPersonalization = els.settingsClickPersonalization.checked;
      els.settingsClickPersonalization.setAttribute(
        'aria-checked',
        s.draft.clickPersonalization ? 'true' : 'false',
      );
      clearSettingsSaveError();
    });

    els.settingsClearHistory.addEventListener('click', () => openInlineConfirm('clearHistory'));
    els.settingsClearHistoryCancel.addEventListener('click', () => {
      if (!state.settings.clearingHistory) closeInlineConfirm(true);
    });
    els.settingsClearHistoryApply.addEventListener('click', handleClearClickHistory);

    els.settingsAiEnabled.addEventListener('change', () => {
      const s = state.settings;
      if (!s.draft) return;
      s.draft.enabled = els.settingsAiEnabled.checked;
      els.settingsAiEnabled.setAttribute('aria-checked', s.draft.enabled ? 'true' : 'false');
      clearSettingsSaveError();
    });
    els.settingsOnlineMode.addEventListener('change', () => {
      const s = state.settings;
      if (!s.draft) return;
      s.draft.offline = !els.settingsOnlineMode.checked;
      els.settingsOnlineMode.setAttribute('aria-checked', els.settingsOnlineMode.checked ? 'true' : 'false');
      clearSettingsSaveError();
    });
    els.settingsAiBaseUrl.addEventListener('input', () => {
      const s = state.settings;
      if (!s.draft) return;
      s.draft.baseUrl = els.settingsAiBaseUrl.value;
      setSettingsFieldError('baseUrl', '');
      renderSettingsEndpointPreview();
      clearSettingsSaveError();
      invalidateTestOnEdit();
    });
    els.settingsAiModel.addEventListener('input', () => {
      const s = state.settings;
      if (!s.draft) return;
      s.draft.model = els.settingsAiModel.value;
      setSettingsFieldError('model', '');
      clearSettingsSaveError();
      invalidateTestOnEdit();
    });
    els.settingsAiTimeout.addEventListener('input', () => {
      const s = state.settings;
      if (!s.draft) return;
      s.draft.timeout = els.settingsAiTimeout.value;
      setSettingsFieldError('timeout', '');
      clearSettingsSaveError();
      invalidateTestOnEdit();
    });
    els.settingsAiKey.addEventListener('input', () => {
      const s = state.settings;
      if (!s.draft) return;
      const value = els.settingsAiKey.value;
      if (value !== '') {
        if (s.draft.keyAction !== 'replace') s.draft.keyAction = 'replace';
        if (s.confirm === 'clearKey') {
          s.confirm = null;
          show(els.settingsAiKeyClearConfirm, false);
        }
      } else if (s.draft.keyAction === 'replace') {
        // 已确认清除 Key 后输入又清空：恢复“清除”标记，避免静默取消清除操作。
        s.draft.keyAction = s.draft.clearPending ? 'clear' : 'keep';
      }
      setSettingsFieldError('key', '');
      clearSettingsSaveError();
      renderSettingsKeyStatus();
      renderSettingsFooter();
      invalidateTestOnEdit();
    });
    els.settingsAiKeyToggle.addEventListener('click', () => {
      const s = state.settings;
      if (!s.open || s.saving || s.savedLocked) return;
      setKeyInputVisible(els.settingsAiKey.type === 'password');
      els.settingsAiKey.focus();
    });
    els.settingsAiKeyClear.addEventListener('click', () => openInlineConfirm('clearKey'));
    els.settingsAiKeyClearCancel.addEventListener('click', () => closeInlineConfirm(true));
    els.settingsAiKeyClearApply.addEventListener('click', handleConfirmClearKey);
    els.settingsTestAi.addEventListener('click', handleTestAiConnection);

    els.settingsDiscardCancel.addEventListener('click', () => closeDiscardConfirm(true));
    els.settingsDiscardApply.addEventListener('click', () => {
      closeDiscardConfirm(false);
      closeSettingsPanel({ restoreFocus: true });
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Tab') {
        handleFocusTrap(event);
        return;
      }
      if (event.key !== 'Escape') return;
      if (state.settings.open) {
        // 设置打开时 Esc 只处理设置相关层级，绝不触发隐藏到托盘。
        event.preventDefault();
        handleSettingsEscape();
        return;
      }
      if (state.preferences.open) {
        // 首次引导必选：Esc 不可关闭；非必选旧路径允许关闭。
        event.preventDefault();
        if (!state.preferences.required) closePreferencesModal();
        return;
      }
      if (state.voiceListening) {
        event.preventDefault();
        cancelVoiceIfListening();
        return;
      }
      if (state.editingTodoId !== null) {
        cancelTodoEdit();
        return;
      }
      const active = document.activeElement;
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
        active.blur();
        return;
      }
      if (state.backendReady) safeCall(() => api.hideWindow());
    });
  }

  function init() {
    try {
      cacheElements();
    } catch (err) {
      console.error('[renderer] 界面初始化失败', err);
      return;
    }

    if (!F || !api || typeof api.getLatestBriefing !== 'function') {
      show(els.startupState, false);
      show(els.workspace, false);
      show(els.fatalState, true);
      els.fatalDetail.textContent = '界面初始化失败：preload 桥接不可用，请重启应用。';
      els.retryBackendButton.disabled = true;
      return;
    }

    bindEvents();
    startHolidayTheme();
    renderAll();
    loadPreferences();

    api.onBackendStatus((status) => applyBackendStatus(status));
    api.onWindowShown(() => {
      refreshHolidayTheme();
      maybeReloadOnShow();
    });
    if (typeof api.onTodoReminderAcknowledged === 'function') {
      api.onTodoReminderAcknowledged(() => scheduleTodoReminderRefresh());
    }
    if (typeof api.onOpenSettings === 'function') {
      api.onOpenSettings(() => {
        handleOpenSettingsRequest();
      });
    }
    if (typeof api.onCloseSettings === 'function') {
      api.onCloseSettings(() => {
        handleMainCloseSettings();
      });
    }
    if (typeof api.onVoiceState === 'function') {
      api.onVoiceState((payload) => {
        if (!payload || payload.state !== 'listening') return;
        if (!state.voiceListening || state.voiceStopping || state.voiceFinishing) return;
        state.voiceReady = true;
        renderVoiceButton();
        setVoiceStatus('正在聆听，请说话；说完后点一次麦克风结束并识别（Esc 取消）');
      });
    }

    safeCall(() => api.getBackendStatus()).then((res) => {
      if (res.ok && res.data) {
        applyBackendStatus(res.data);
      } else if (state.backendSeq === null) {
        state.fatal = { message: (res.error && res.error.message) || '无法获取本地服务状态' };
        renderAll();
      }
      document.documentElement.dataset.bootstrapped = 'true';
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
