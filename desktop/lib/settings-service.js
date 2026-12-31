'use strict';

/**
 * 设置页主进程编排服务（不依赖 Electron，便于 Node 单测）：
 * - 聚合内容偏好 / 点击统计 / 本地存储信息 / 脱敏后的 AI 配置视图；
 * - 校验并保存设置（preferences.json、settings.json、secrets/llm-key.dat），
 *   API Key 只经 AiSettingsStore 加密落盘且永不进入返回值/日志；
 * - 在线 + 托管后端下保存 AI 配置后重启后端使配置生效（生成任务中不重启）；
 * - 执行“测试连接”（草稿值 + 环境变量/已保存 Key 回退），支持取消当前测试。
 */

const crypto = require('node:crypto');
const { TOPIC_IDS } = require('./preferences');
const {
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  validateBaseUrl,
  validateModel,
  validateTimeoutMs,
  validateApiKey,
  resolveEffectiveAiConfig,
  buildChildLlmEnv,
  resolveEffectiveOffline,
} = require('./llm-config');
const { testAiConnection: defaultTestAiConnection } = require('./llm-connection-tester');

function fail(code, message) {
  return { ok: false, error: { code, message } };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(obj, allowed) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) return false;
  }
  return true;
}

function arraysEqual(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

function normalizeTopicsStrict(raw) {
  if (!Array.isArray(raw)) {
    return { ok: false, error: { code: 'INVALID_REQUEST', message: '内容偏好请求格式无效' } };
  }
  const allowed = new Set(TOPIC_IDS);
  const result = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !allowed.has(item)) {
      return { ok: false, error: { code: 'INVALID_REQUEST', message: '内容偏好请求格式无效' } };
    }
    if (!result.includes(item)) result.push(item);
  }
  if (result.length === 0) {
    return { ok: false, error: { code: 'INVALID_REQUEST', message: '请至少选择一项内容偏好' } };
  }
  return { ok: true, value: result };
}

function validatePreferencesInput(input) {
  if (!isPlainObject(input) || !hasOnlyKeys(input, ['topics', 'clickPersonalization'])) {
    return fail('INVALID_REQUEST', '内容偏好请求格式无效');
  }
  const topics = normalizeTopicsStrict(input.topics);
  if (!topics.ok) return topics;
  if (typeof input.clickPersonalization !== 'boolean') {
    return fail('INVALID_REQUEST', '内容偏好请求格式无效');
  }
  return { ok: true, value: { topics: topics.value, clickPersonalization: input.clickPersonalization } };
}

function validateModeInput(input) {
  if (
    !isPlainObject(input) ||
    !hasOnlyKeys(input, ['offline']) ||
    typeof input.offline !== 'boolean'
  ) {
    return fail('INVALID_REQUEST', '运行模式请求格式无效');
  }
  return { ok: true, value: { offline: input.offline } };
}

function validateAiInput(input) {
  if (
    !isPlainObject(input) ||
    !hasOnlyKeys(input, ['enabled', 'baseUrl', 'model', 'timeoutMs', 'apiKeyAction', 'apiKey'])
  ) {
    return fail('INVALID_REQUEST', 'AI 设置请求格式无效');
  }
  if (typeof input.enabled !== 'boolean') {
    return fail('INVALID_REQUEST', 'AI 设置请求格式无效');
  }
  const baseCheck = validateBaseUrl(input.baseUrl);
  if (!baseCheck.ok) return baseCheck;
  const modelCheck = validateModel(input.model);
  if (!modelCheck.ok) return modelCheck;
  const timeoutCheck = validateTimeoutMs(input.timeoutMs);
  if (!timeoutCheck.ok) return timeoutCheck;

  const action = input.apiKeyAction;
  if (action !== 'keep' && action !== 'replace' && action !== 'clear') {
    return fail('INVALID_REQUEST', 'AI 设置请求格式无效');
  }
  let apiKey = null;
  if (action === 'replace') {
    const keyCheck = validateApiKey(input.apiKey);
    if (!keyCheck.ok) return keyCheck;
    apiKey = keyCheck.value;
  } else if (Object.prototype.hasOwnProperty.call(input, 'apiKey') && input.apiKey !== undefined) {
    return fail('INVALID_REQUEST', 'AI 设置请求格式无效');
  }
  return {
    ok: true,
    value: {
      enabled: input.enabled,
      baseUrl: baseCheck.value,
      model: modelCheck.value,
      timeoutMs: timeoutCheck.value,
      apiKeyAction: action,
      apiKey,
    },
  };
}

class SettingsService {
  /**
   * @param {object} options
   * @param {string} options.dataDir
   * @param {object} options.preferencesStore
   * @param {object} options.aiSettingsStore
   * @param {() => object} [options.getPreferencesView] 渲染层只读偏好视图（可包含冒烟跳过引导）
   * @param {() => Record<string,string|undefined>} [options.getEnv] 环境变量（运行模式由 BRIEFING_OFFLINE 与设置页 offline 合并解析）
   * @param {() => boolean} [options.isExternal]
   * @param {() => object|null} [options.getApi]
   * @param {() => object|null} [options.getBackend]
   * @param {Function} [options.testAiConnection]
   * @param {(open: boolean) => void} [options.onPanelOpenChange]
   * @param {{warn?: Function}|null} [options.logger]
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.dataDir = typeof opts.dataDir === 'string' ? opts.dataDir : '';
    this.preferencesStore = opts.preferencesStore;
    this.aiSettingsStore = opts.aiSettingsStore;
    this.getPreferencesView =
      typeof opts.getPreferencesView === 'function' ? opts.getPreferencesView : () => this.preferencesStore.read();
    this._getEnv = typeof opts.getEnv === 'function' ? opts.getEnv : () => process.env;
    this._isExternal = typeof opts.isExternal === 'function' ? opts.isExternal : () => false;
    this._getApi = typeof opts.getApi === 'function' ? opts.getApi : () => null;
    this._getBackend = typeof opts.getBackend === 'function' ? opts.getBackend : () => null;
    this._testAiConnection =
      typeof opts.testAiConnection === 'function' ? opts.testAiConnection : defaultTestAiConnection;
    this._onPanelOpenChange =
      typeof opts.onPanelOpenChange === 'function' ? opts.onPanelOpenChange : () => {};
    this.logger = opts.logger || null;
    this.panelOpen = false;
    this._activeTest = null;
    // 最近一次实际生效（Java 后端就绪确认）的 LLM 环境指纹（SHA-256，不保留明文 Key）。
    this._lastAppliedLlmFingerprint = null;
    // 最近一次 spawn 前生成的 LLM 环境指纹；仅在子进程就绪后提升为 applied，启动失败/超时不会误记。
    this._lastSpawnLlmFingerprint = null;
    // 最近一次 Java 后端就绪时实际生效的离线模式（null 表示尚未观测到就绪，视图回退到解析值）。
    this._appliedOffline = null;
    // 托管后端曾就绪后停止/重启失败：生效状态失效，后续任何保存都需强制重启本地服务。
    this._backendStopped = false;
  }

  _fingerprintChildLlmEnv(childEnv) {
    try {
      return crypto.createHash('sha256').update(JSON.stringify(childEnv)).digest('hex');
    } catch {
      return null;
    }
  }

  _env() {
    try {
      const env = this._getEnv();
      return env && typeof env === 'object' ? env : {};
    } catch {
      return {};
    }
  }

  _logFixed(message) {
    try {
      const logger = this.logger || (typeof console !== 'undefined' ? console : null);
      if (logger && typeof logger.warn === 'function') logger.warn(message);
    } catch {
      /* 日志失败不影响设置流程 */
    }
  }

  _offlineState(env, storedOverride) {
    const stored = storedOverride || this.aiSettingsStore.readSettings();
    return resolveEffectiveOffline({
      env: env || this._env(),
      storedOffline: stored.exists ? stored.offline : undefined,
    });
  }

  /** 供主进程 BackendManager 每次启动/重启 Java 时解析有效离线/在线模式。 */
  isOfflineEffective() {
    try {
      return this._offlineState().offline;
    } catch {
      return true;
    }
  }

  /**
   * 主进程在 Java 子进程就绪时调用：记录实际启动成功的离线模式与 LLM 环境指纹，
   * 用于区分“已保存但因重启失败/生成中尚未生效”的目标配置。
   * 托管后端由主进程传入 BackendManager 的 launchInfo.offline（实际注入子进程的值）；
   * 外部后端不纳入实际生效/待重启跟踪；缺省参数时回退读取当前解析值（便于测试）。
   * @param {boolean|null} [actualOffline]
   */
  markBackendReady(actualOffline) {
    try {
      if (this._isExternal()) {
        this._appliedOffline = null;
        this._lastSpawnLlmFingerprint = null;
        this._lastAppliedLlmFingerprint = null;
        this._backendStopped = false;
        return;
      }
      this._backendStopped = false;
      if (typeof actualOffline === 'boolean') {
        this._appliedOffline = actualOffline;
      } else {
        this._appliedOffline = this._offlineState().offline;
      }
      this._promoteSpawnLlmFingerprint();
    } catch {
      /* 读取失败时保留上一次已知生效值 */
    }
  }

  /**
   * 主进程在托管后端状态变为 stopped/failed 时调用：标记后端未运行并让已生效指纹失效，
   * 之后即使保存相同配置/切回原模式也会强制重启本地服务。正常重启的 starting 不调用此方法，
   * ready 时由 markBackendReady 清除；外部后端不纳入该状态跟踪。
   */
  markBackendStopped() {
    try {
      if (this._isExternal()) return;
      this._backendStopped = true;
      this._lastAppliedLlmFingerprint = null;
      this._lastSpawnLlmFingerprint = null;
    } catch {
      /* ignore */
    }
  }

  _promoteSpawnLlmFingerprint() {
    if (this._lastSpawnLlmFingerprint !== null) {
      this._lastAppliedLlmFingerprint = this._lastSpawnLlmFingerprint;
      this._lastSpawnLlmFingerprint = null;
      return;
    }
    // 兜底（测试/未经过 provider 的就绪）：按当前解析配置推导实际环境指纹。
    try {
      const { effective } = this._effectiveForLaunch();
      this._lastAppliedLlmFingerprint = this._fingerprintChildLlmEnv(buildChildLlmEnv(effective));
    } catch {
      /* 保持上一次已生效指纹 */
    }
  }

  _safeKeyInfo() {
    try {
      const info = this.aiSettingsStore.getKeyInfo();
      return {
        encryptionAvailable: Boolean(info && info.encryptionAvailable),
        hasSavedKey: Boolean(info && info.hasSavedKey),
        keyState: info && typeof info.keyState === 'string' ? info.keyState : 'unavailable',
      };
    } catch {
      return { encryptionAvailable: false, hasSavedKey: false, keyState: 'unavailable' };
    }
  }

  _getSavedKeyIfAny(keyInfo) {
    const info = keyInfo || this._safeKeyInfo();
    if (info.keyState !== 'saved') return null;
    try {
      const result = this.aiSettingsStore.getSavedKey();
      return result && typeof result.key === 'string' && result.key.length > 0 ? result.key : null;
    } catch {
      return null;
    }
  }

  _effectiveForView(env) {
    const stored = this.aiSettingsStore.readSettings();
    // getKeyInfo() 为准确识别 undecryptable 会做一次可解密性校验（不保留明文）；此处不再重复取明文。
    const keyInfo = this._safeKeyInfo();
    // 视图只需要知道是否存在可用的已保存 Key（来源标记用 hasStoredKey），不在这里取明文 Key。
    const effective = resolveEffectiveAiConfig({
      env: env || this._env(),
      // 尚未保存过 settings.json 时使用内置默认值（来源标记为 default 而非 settings）。
      stored: stored.exists ? stored.llm : null,
      storedKey: null,
      keyState: keyInfo.keyState,
      hasStoredKey: keyInfo.keyState === 'saved',
    });
    return { stored, keyInfo, effective };
  }

  /** 启动/重启后端时按需解密一次已保存 Key。 */
  _effectiveForLaunch(env) {
    const stored = this.aiSettingsStore.readSettings();
    let keyInfo;
    let savedKey = null;
    try {
      const inspected = this.aiSettingsStore.getSavedKey();
      keyInfo = {
        encryptionAvailable: Boolean(inspected && inspected.encryptionAvailable),
        hasSavedKey: Boolean(inspected && inspected.hasSavedKey),
        keyState: inspected && typeof inspected.keyState === 'string' ? inspected.keyState : 'unavailable',
      };
      if (keyInfo.keyState === 'saved' && inspected && typeof inspected.key === 'string' && inspected.key) {
        savedKey = inspected.key;
      }
    } catch {
      keyInfo = this._safeKeyInfo();
    }
    const effective = resolveEffectiveAiConfig({
      env: env || this._env(),
      stored: stored.exists ? stored.llm : null,
      storedKey: savedKey,
      keyState: keyInfo.keyState,
    });
    return { stored, keyInfo, effective };
  }

  /**
   * 构建返回给渲染进程的脱敏视图（绝不含 API Key/密文）。
   * @returns {{ok: true, data: object}|{ok: false, error: {code: string, message: string}}}
   */
  getView() {
    try {
      const view = this._buildView();
      return { ok: true, data: view };
    } catch {
      return fail('SETTINGS_READ_FAILED', '读取设置失败');
    }
  }

  _buildView() {
    const prefs = this.getPreferencesView();
    const clickStats = this.preferencesStore.getInteractionStats();
    const { stored, keyInfo, effective } = this._effectiveForView();
    const offlineState = this._offlineState(this._env(), stored);
    // 外部后端由用户自行管理运行模式，不纳入实际生效/待重启跟踪（否则外部模式切换会永不清除 pending）。
    const externalBackend = this._isExternal();
    const backendStopped = !externalBackend && this._backendStopped === true;
    const actualOffline =
      !externalBackend && this._appliedOffline !== null
        ? this._appliedOffline
        : offlineState.offline;
    const pendingRestart =
      !externalBackend &&
      (backendStopped ||
        (this._appliedOffline !== null && actualOffline !== offlineState.offline));
    const effectiveKnown = !externalBackend && !backendStopped;
    return {
      preferences: {
        onboarded: Boolean(prefs.onboarded),
        topics: Array.isArray(prefs.topics) ? [...prefs.topics] : [],
        topicCatalog: Array.isArray(prefs.topicCatalog) ? prefs.topicCatalog.map((t) => ({ ...t })) : [],
        clickPersonalization: prefs.clickPersonalization !== false,
      },
      clickStats: {
        count: Number.isInteger(clickStats && clickStats.count) ? clickStats.count : 0,
        bytes: Number.isInteger(clickStats && clickStats.bytes) ? clickStats.bytes : 0,
        lastAt: clickStats && typeof clickStats.lastAt === 'string' ? clickStats.lastAt : null,
        exists: Boolean(clickStats && clickStats.exists),
      },
      storage: {
        dataDir: this.dataDir,
        preferencesFile: 'preferences.json',
        interactionsFile: 'interactions.jsonl',
        settingsFile: 'settings.json',
        keyFile: 'secrets/llm-key.dat',
      },
      ai: {
        stored: {
          enabled: stored.llm.enabled,
          baseUrl: stored.llm.baseUrl,
          model: stored.llm.model,
          timeoutMs: stored.llm.timeoutMs,
        },
        effective: {
          enabled: effective.enabled,
          baseUrl: effective.baseUrl,
          model: effective.model,
          timeoutMs: effective.timeoutMs,
        },
        sources: { ...effective.sources },
        overrides: { ...effective.overrides },
        apiKey: {
          hasSavedKey: keyInfo.hasSavedKey,
          keyState: keyInfo.keyState,
          encryptionAvailable: keyInfo.encryptionAvailable,
          source: effective.sources.apiKey,
          envKeyName: effective.envKeyName,
        },
        offline: Boolean(actualOffline),
        offlineSetting: {
          stored: stored.offline === true,
          effective: Boolean(actualOffline),
          target: Boolean(offlineState.offline),
          pendingRestart: Boolean(pendingRestart),
          source: offlineState.source,
          envOverride: Boolean(offlineState.envOverride),
          backendStopped: Boolean(backendStopped),
          effectiveKnown: Boolean(effectiveKnown),
          externalBackend: Boolean(externalBackend),
        },
        externalBackend: Boolean(externalBackend),
        settingsExists: Boolean(stored.exists),
        settingsWarning: stored.warning || null,
        warnings: Array.isArray(effective.warnings) ? effective.warnings.slice() : [],
      },
    };
  }

  /**
   * 供 BackendManager 在每次启动/重启 Java 子进程时调用；Key 仅在此刻按需解密到内存。
   * 此处只记录本次 spawn 的环境指纹（_lastSpawnLlmFingerprint），待后端真正就绪后才提升为已生效，
   * 避免 spawn 失败或启动超时后误判“配置已生效”而不再重试。
   */
  getChildLlmEnv() {
    try {
      const { effective } = this._effectiveForLaunch();
      const childEnv = buildChildLlmEnv(effective);
      this._lastSpawnLlmFingerprint = this._fingerprintChildLlmEnv(childEnv);
      return childEnv;
    } catch {
      // 读取设置失败时回退为不覆盖继承环境（避免因设置存储异常导致后端无法启动）。
      return {};
    }
  }

  _validateSaveInput(input) {
    if (
      !isPlainObject(input) ||
      !hasOnlyKeys(input, ['preferences', 'ai', 'mode']) ||
      !input.preferences ||
      !input.ai
    ) {
      return fail('INVALID_REQUEST', '设置请求格式无效');
    }
    const prefs = validatePreferencesInput(input.preferences);
    if (!prefs.ok) return prefs;
    const ai = validateAiInput(input.ai);
    if (!ai.ok) return ai;
    let mode = null;
    if (input.mode !== undefined) {
      const checkedMode = validateModeInput(input.mode);
      if (!checkedMode.ok) return checkedMode;
      mode = checkedMode.value;
    }
    return { ok: true, value: { preferences: prefs.value, ai: ai.value, mode } };
  }

  async _isGenerating() {
    const api = this._getApi();
    if (!api || typeof api.getLatestBriefing !== 'function') return false;
    try {
      const res = await api.getLatestBriefing();
      const status = res && res.ok && res.data && res.data.last_attempt && res.data.last_attempt.status;
      return status === 'queued' || status === 'running';
    } catch {
      return false;
    }
  }

  /**
   * 根据生效配置/运行模式是否变化决定应用方式：
   * - 运行模式（离线/在线）变化：外部后端仅提示；托管后端强制重启本地服务使 BRIEFING_OFFLINE 生效（升/降级都重启）；
   * - 仅 AI 配置变化：离线模式仅保存（deferred-offline）；外部后端提示；在线+托管强制重启；
   * - 重启前再次检查生成任务（竞态复核），生成中不中断在途任务，返回明确 failed 提示。
   */
  async _applyAiChange(aiChanged, modeChanged, offlineEffective, offlineState, restartRequired) {
    const external = this._isExternal();
    const needsRestart = !external && (restartRequired === true || this._backendStopped === true);
    if (!aiChanged && !modeChanged && !needsRestart) return { state: 'unchanged' };
    if (modeChanged && external) {
      return {
        state: 'external-not-applied',
        message: '已保存；当前为外部后端模式，需自行使用对应环境变量重启外部服务后生效',
      };
    }
    if (!needsRestart && !modeChanged && offlineEffective) {
      const envOverride = Boolean(offlineState && offlineState.envOverride);
      return {
        state: 'deferred-offline',
        message: envOverride
          ? '当前由环境变量 BRIEFING_OFFLINE 强制离线：AI 摘要仅在线采集时调用；设置已保存，移除或调整该环境变量并重启应用后生效'
          : '当前离线模式：AI 摘要仅在线采集时调用；设置已保存，在设置页开启在线模式并保存后生效',
      };
    }
    if (external) {
      return {
        state: 'external-not-applied',
        message: '已保存；当前为外部后端模式，需自行使用对应环境变量重启外部服务后生效',
      };
    }
    if (await this._isGenerating()) {
      return {
        state: 'failed',
        message: '设置已保存，但正在生成简报，未重启本地服务；请在生成完成后重新保存设置重试重启，或重启应用',
      };
    }
    const backend = this._getBackend();
    let status = null;
    if (backend && typeof backend.retry === 'function') {
      try {
        // force：即使后端处于 starting，也停止旧启动并以最新 env 重新启动，避免复用旧配置的启动 Promise。
        status = await backend.retry({ force: true });
      } catch {
        status = null;
      }
    }
    if (status && status.state === 'ready') {
      // 重启成功：记录实际生效模式与 LLM 环境指纹，清除后端停止状态，后续重复保存不再触发重启。
      this._appliedOffline = Boolean(offlineEffective);
      this._backendStopped = false;
      this._promoteSpawnLlmFingerprint();
      return { state: 'restarted', message: '设置已保存并生效' };
    }
    // 重启失败/异常：旧后端可能已被停掉，失效生效指纹并标记后端未运行，后续任何保存都需要强制重启。
    this._backendStopped = true;
    this._lastAppliedLlmFingerprint = null;
    this._lastSpawnLlmFingerprint = null;
    const reason = status && typeof status.message === 'string' && status.message ? status.message : '未知原因';
    return {
      state: 'failed',
      message: `设置已保存，但本地服务重启失败：${reason}；可重新保存设置重试重启本地服务`,
    };
  }

  /**
   * 聚合保存内容偏好与 AI 配置。
   * 任一步写入失败时：若此前没有任何部分写入，返回普通错误；若已有部分写入（偏好/非敏感设置已保存），
   * 返回 {ok:true, partial:true, savedParts, view, apply:{state:'failed', message}} 让界面同步已保存状态并保留未保存草稿。
   * @param {unknown} input
   * @returns {Promise<object>} 统一包络
   */
  async save(input) {
    try {
      const validated = this._validateSaveInput(input);
      if (!validated.ok) return validated;
      const { preferences, ai, mode } = validated.value;

      const env = this._env();
      const oldPrefs = this.preferencesStore.read();
      const oldStored = this.aiSettingsStore.readSettings();
      const oldOfflineState = resolveEffectiveOffline({
        env,
        storedOffline: oldStored.exists ? oldStored.offline : undefined,
      });
      const desiredStoredOffline = mode ? mode.offline : oldStored.offline === true;
      const hypotheticalOfflineState = resolveEffectiveOffline({
        env,
        storedOffline: desiredStoredOffline,
      });
      // 与“实际运行中的模式”比较：保存成功但重启失败/生成中竞态时，再次保存相同模式应重试重启。
      // 托管后端已停止（重启失败/崩溃）时生效状态未知，任何保存都需要强制重启；
      // 外部后端不跟踪实际生效（由外部服务自行重启），按已保存的解析值比较即可。
      const externalBackend = this._isExternal();
      const backendStoppedBefore = !externalBackend && this._backendStopped === true;
      const oldAppliedOffline = backendStoppedBefore
        ? null
        : !externalBackend && this._appliedOffline !== null
          ? this._appliedOffline
          : oldOfflineState.offline;
      const modeWouldChange = backendStoppedBefore || oldAppliedOffline !== hypotheticalOfflineState.offline;
      const oldKeyInfo = this._safeKeyInfo();
      const oldSavedKey = this._getSavedKeyIfAny(oldKeyInfo);
      const oldEffective = resolveEffectiveAiConfig({
        env,
        stored: oldStored.exists ? oldStored.llm : null,
        storedKey: oldSavedKey,
        keyState: oldKeyInfo.keyState,
      });
      // 基线以实际传给后端子进程的环境指纹为准（若尚未启动过则用当前已保存配置推导）；
      // 后端已停止时不再回退已保存配置，避免相同 AI 配置被误判为未变化。
      const oldChildFingerprint = backendStoppedBefore
        ? null
        : this._lastAppliedLlmFingerprint ||
          this._fingerprintChildLlmEnv(buildChildLlmEnv(oldEffective));

      const newLlm = {
        enabled: ai.enabled,
        baseUrl: ai.baseUrl,
        model: ai.model,
        timeoutMs: ai.timeoutMs,
      };
      let hypotheticalKey = oldSavedKey;
      let hypotheticalKeyState = oldKeyInfo.keyState;
      if (ai.apiKeyAction === 'replace') {
        hypotheticalKey = ai.apiKey;
        hypotheticalKeyState = 'saved';
      } else if (ai.apiKeyAction === 'clear') {
        hypotheticalKey = null;
        hypotheticalKeyState = oldKeyInfo.encryptionAvailable ? 'none' : 'unavailable';
      }
      const hypotheticalEffective = resolveEffectiveAiConfig({
        env,
        stored: newLlm,
        storedKey: hypotheticalKey,
        keyState: hypotheticalKeyState,
      });
      const hypotheticalFingerprint = this._fingerprintChildLlmEnv(buildChildLlmEnv(hypotheticalEffective));
      const aiWouldChange = backendStoppedBefore || oldChildFingerprint !== hypotheticalFingerprint;
      const preferencesChanged =
        !arraysEqual(preferences.topics, oldPrefs.topics) ||
        preferences.clickPersonalization !== oldPrefs.clickPersonalization;

      // 保存会重启本地服务（运行模式变化，或在线生效下 AI 配置变化）前，先检查是否正在生成简报（避免中断在途任务）。
      // 离线模式下仅保存 AI 配置不会重启，不应被在途任务阻止。
      const wouldRestart =
        !externalBackend &&
        (backendStoppedBefore ||
          modeWouldChange ||
          (aiWouldChange && !hypotheticalOfflineState.offline));
      let aiBlocked = false;
      if (wouldRestart) {
        aiBlocked = await this._isGenerating();
      }

      if (preferencesChanged) {
        const savedPrefs = this.preferencesStore.save({
          topics: preferences.topics,
          clickPersonalization: preferences.clickPersonalization,
        });
        if (!savedPrefs.ok) return savedPrefs;
      }

      const savedParts = {
        preferences: true, // 偏好未变化或已成功写入（失败会提前返回）
        settings: false,
        key: ai.apiKeyAction === 'keep',
      };
      let aiSaved = false;
      let keyError = null;
      if (!aiBlocked) {
        const savedSettings = this.aiSettingsStore.saveSettings(newLlm, { offline: desiredStoredOffline });
        if (!savedSettings.ok) {
          if (!preferencesChanged) return savedSettings;
          const view = this._buildView();
          const message = `内容偏好已保存，但 AI 设置保存失败：${savedSettings.error.message}`;
          this._logFixed('[settings] saved partial preferences=true settings=false key=false');
          return {
            ok: true,
            data: {
              saved: true,
              partial: true,
              preferencesChanged,
              aiChanged: false,
              aiBlocked: false,
              savedParts: { preferences: true, settings: false, key: false },
              view,
              apply: { state: 'failed', message },
            },
          };
        }
        savedParts.settings = true;
        aiSaved = true;
        if (ai.apiKeyAction === 'replace') {
          const keyResult = this.aiSettingsStore.saveKey(ai.apiKey);
          if (!keyResult.ok) keyError = keyResult.error;
          else savedParts.key = true;
        } else if (ai.apiKeyAction === 'clear') {
          const keyResult = this.aiSettingsStore.clearKey();
          if (!keyResult.ok) keyError = keyResult.error;
          else savedParts.key = true;
        }
      }

      const freshState = this._effectiveForLaunch();
      const freshFingerprint = this._fingerprintChildLlmEnv(buildChildLlmEnv(freshState.effective));
      const freshOfflineState = resolveEffectiveOffline({
        env: this._env(),
        storedOffline: freshState.stored.exists ? freshState.stored.offline : undefined,
      });
      const aiChanged = aiSaved && (backendStoppedBefore || oldChildFingerprint !== freshFingerprint);
      const modeChanged = aiSaved && (backendStoppedBefore || oldAppliedOffline !== freshOfflineState.offline);

      let apply;
      if (aiBlocked) {
        apply = { state: 'blocked-generating', message: '正在生成简报，请稍后再保存需重启本地服务的设置' };
      } else {
        apply = await this._applyAiChange(
          aiChanged,
          modeChanged,
          freshOfflineState.offline,
          freshOfflineState,
          backendStoppedBefore,
        );
      }

      let view = this._buildView();
      if (keyError) {
        const keyLabel = ai.apiKeyAction === 'replace' ? 'API Key 未保存' : 'API Key 未清除';
        let message;
        if (apply.state === 'restarted') {
          message = `AI 设置已保存并生效，但${keyLabel}：${keyError.message}`;
        } else if (apply.state === 'failed') {
          message = `${apply.message}；且${keyLabel}：${keyError.message}`;
        } else {
          message = `设置已保存，但${keyLabel}：${keyError.message}`;
        }
        apply = { state: 'failed', message };
        view = this._buildView();
        this._logFixed(
          `[settings] saved partial preferencesChanged=${preferencesChanged} aiChanged=${aiChanged} modeChanged=${modeChanged} keyError=${keyError.code}`,
        );
        return {
          ok: true,
          data: {
            saved: true,
            partial: true,
            preferencesChanged,
            aiChanged,
            modeChanged,
            aiBlocked: false,
            savedParts,
            keyError,
            view,
            apply,
          },
        };
      }

      this._logFixed(
        `[settings] saved preferencesChanged=${preferencesChanged} aiChanged=${aiChanged} modeChanged=${modeChanged} aiBlocked=${aiBlocked} apply=${apply.state}`,
      );

      return {
        ok: true,
        data: {
          saved: true,
          preferencesChanged,
          aiChanged,
          modeChanged,
          aiBlocked,
          savedParts,
          view,
          apply,
        },
      };
    } catch {
      return fail('SETTINGS_SAVE_FAILED', '保存设置失败');
    }
  }

  /** 清空点击历史（幂等），不影响 preferences.json / onboarding。 */
  clearClickHistory() {
    try {
      const res = this.preferencesStore.clearInteractions();
      if (!res || res.ok !== true) {
        return res && res.error ? res : fail('INTERNAL_ERROR', '清空点击历史失败');
      }
      const clickStats = this.preferencesStore.getInteractionStats();
      return { ok: true, data: { clickStats } };
    } catch {
      return fail('INTERNAL_ERROR', '清空点击历史失败');
    }
  }

  /** 取消进行中的测试连接请求（关闭/隐藏设置面板或退出时调用）。 */
  cancelActiveTest() {
    const controller = this._activeTest;
    this._activeTest = null;
    if (controller && typeof controller.abort === 'function') {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * 测试 AI 连通性：使用草稿值；Key 输入为空时回退当前有效 Key（环境变量优先，其次已保存 Key）。
   * @param {unknown} payload
   */
  async testAiConnection(payload) {
    try {
      if (!isPlainObject(payload) || !hasOnlyKeys(payload, ['baseUrl', 'model', 'apiKey', 'timeoutMs'])) {
        return fail('INVALID_REQUEST', '测试请求格式无效');
      }
      const env = this._env();
      const storedRec = this.aiSettingsStore.readSettings();
      // 仅解析环境变量/设置页字段（不读取已保存 Key，避免无谓解密）；用于把未编辑字段对齐到生效值。
      const envEffective = resolveEffectiveAiConfig({
        env,
        stored: storedRec.exists ? storedRec.llm : null,
        storedKey: null,
        keyState: 'undecryptable',
      });
      // 环境变量超时允许超出设置页范围（任意正整数），测试连接超时按设置页范围安全钳制（与连接测试器上限一致）。
      const clampTestTimeout = (value) =>
        Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Number.isInteger(value) ? value : 20000));

      // 未编辑的字段（值与设置页保存值相同）若被环境变量覆盖，测试连接按合并后的生效值请求，
      // 避免把环境变量 Key 发往设置页里的旧/默认端点；用户显式修改后的草稿优先。
      let baseRaw = payload.baseUrl;
      if (
        typeof baseRaw === 'string' &&
        baseRaw.trim() === storedRec.llm.baseUrl &&
        envEffective.overrides.baseUrl
      ) {
        baseRaw = envEffective.baseUrl;
      }
      const baseCheck = validateBaseUrl(baseRaw);
      if (!baseCheck.ok) return fail('TEST_INVALID_URL', baseCheck.error.message);

      let modelRaw = payload.model;
      if (
        typeof modelRaw === 'string' &&
        modelRaw.trim() === storedRec.llm.model &&
        envEffective.overrides.model
      ) {
        modelRaw = envEffective.model;
      }
      const modelCheck = validateModel(modelRaw);
      if (!modelCheck.ok) return fail('TEST_INVALID_MODEL', modelCheck.error.message);

      let timeoutMs;
      if (
        payload.timeoutMs === undefined ||
        payload.timeoutMs === null ||
        (typeof payload.timeoutMs === 'string' && payload.timeoutMs.trim() === '')
      ) {
        timeoutMs = clampTestTimeout(envEffective.timeoutMs);
      } else {
        const timeoutCheck = validateTimeoutMs(payload.timeoutMs);
        if (!timeoutCheck.ok) return fail('TEST_INVALID_TIMEOUT', timeoutCheck.error.message);
        timeoutMs = timeoutCheck.value;
        if (timeoutMs === storedRec.llm.timeoutMs && envEffective.overrides.timeoutMs) {
          timeoutMs = clampTestTimeout(envEffective.timeoutMs);
        }
      }

      let apiKey = null;
      let draftKeyProvided = false;
      if (Object.prototype.hasOwnProperty.call(payload, 'apiKey') && payload.apiKey !== undefined) {
        if (typeof payload.apiKey !== 'string') {
          return fail('INVALID_REQUEST', '测试请求格式无效');
        }
        if (payload.apiKey.trim().length > 0) {
          const keyCheck = validateApiKey(payload.apiKey);
          if (!keyCheck.ok) return fail('TEST_INVALID_API_KEY', keyCheck.error.message);
          apiKey = keyCheck.value;
          draftKeyProvided = true;
        }
      }
      if (!apiKey) apiKey = envEffective.apiKey;
      if (!apiKey && !draftKeyProvided) {
        // 仅在需要回退到已保存 Key 时才解密（getSavedKey 一次完成元数据校验与解密）。
        try {
          const saved = this.aiSettingsStore.getSavedKey();
          if (saved && saved.keyState === 'saved' && typeof saved.key === 'string' && saved.key) {
            apiKey = saved.key;
          }
        } catch {
          apiKey = null;
        }
      }
      if (!apiKey) {
        return fail('TEST_MISSING_KEY', '请先填写 API Key 或配置环境变量');
      }

      // 同一时间只保留一个测试请求；新请求会取消上一次。
      this.cancelActiveTest();
      const controller = new AbortController();
      this._activeTest = controller;
      try {
        return await this._testAiConnection({
          baseUrl: baseCheck.value,
          model: modelCheck.value,
          apiKey,
          timeoutMs,
          signal: controller.signal,
        });
      } catch {
        return fail('TEST_NETWORK_ERROR', '无法连接到服务');
      } finally {
        if (this._activeTest === controller) this._activeTest = null;
      }
    } catch {
      return fail('TEST_NETWORK_ERROR', '无法连接到服务');
    }
  }

  /**
   * 记录设置面板打开状态；关闭时取消在途测试并通知主进程（用于暂停/恢复失焦隐藏）。
   * @param {unknown} open
   */
  setPanelOpen(open) {
    if (typeof open !== 'boolean') return fail('INVALID_REQUEST', '设置面板状态无效');
    this.panelOpen = open;
    if (!open) this.cancelActiveTest();
    try {
      this._onPanelOpenChange(open);
    } catch {
      /* 主进程回调异常不影响返回 */
    }
    return { ok: true, data: { open } };
  }
}

module.exports = {
  SettingsService,
  validatePreferencesInput,
  validateAiInput,
  normalizeTopicsStrict,
};
