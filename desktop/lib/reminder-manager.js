'use strict';

/**
 * 限时待办到期提醒轮询器（纯 Node，可单测）。
 *
 * 约束：
 * - 轮询 GET /api/todos/reminders/due，由后端判断哪些提醒已到期且尚未确认；
 * - 逐条 await notify(todo)，只有 notify 返回真值时才调用 ackReminder(todo.id)；
 * - notify 失败/返回假值不 ack，下次轮询重试；ack 失败可能下次重发（at-least-once）；
 * - 任何 API/网络/通知异常都不向外抛出，不记录令牌、待办全文或错误消息。
 */

const DEFAULT_INTERVAL_MS = 20000;

class ReminderManager {
  /**
   * @param {object} options
   * @param {{listDueReminders: () => Promise<any>, ackReminder: (id: number) => Promise<any>}} options.api
   * @param {(todo: any) => boolean | Promise<boolean>} options.notify
   * @param {number} [options.intervalMs]
   * @param {(fn: Function, ms: number) => any} [options.setIntervalFn]
   * @param {(timer: any) => void} [options.clearIntervalFn]
   * @param {(todo: any) => void} [options.onAcknowledged] 成功 ack 后调用（仅用于触发界面刷新）
   * @param {{warn?: Function} | null} [options.logger]
   */
  constructor(options = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    this.api = opts.api;
    this.notify = opts.notify;
    this.intervalMs =
      Number.isFinite(opts.intervalMs) && opts.intervalMs > 0 ? opts.intervalMs : DEFAULT_INTERVAL_MS;
    this.setIntervalFn = typeof opts.setIntervalFn === 'function' ? opts.setIntervalFn : setInterval;
    this.clearIntervalFn = typeof opts.clearIntervalFn === 'function' ? opts.clearIntervalFn : clearInterval;
    this.onAcknowledged = typeof opts.onAcknowledged === 'function' ? opts.onAcknowledged : null;
    this.logger = opts.logger || null;
    this.timer = null;
    this.started = false;
    this.polling = false;
  }

  _log(message) {
    try {
      const logger = this.logger || (typeof console !== 'undefined' ? console : null);
      if (logger && typeof logger.warn === 'function') {
        logger.warn(message);
      }
    } catch {
      /* 日志失败不影响提醒流程 */
    }
  }

  /** 启动轮询：立即执行一次 poll 并注册定时器；已启动时不重复。 */
  start() {
    if (this.started) return false;
    this.started = true;
    // poll 内部已捕获所有异常，不会产生未处理的 rejection。
    this.poll();
    try {
      this.timer = this.setIntervalFn(() => {
        this.poll();
      }, this.intervalMs);
    } catch {
      this.timer = null;
      this._log('[reminders] 无法启动提醒定时器');
    }
    return true;
  }

  /** 停止轮询并清理定时器。 */
  stop() {
    if (this.timer !== null && this.timer !== undefined) {
      try {
        this.clearIntervalFn(this.timer);
      } catch {
        /* ignore */
      }
      this.timer = null;
    }
    this.started = false;
  }

  /**
   * 执行一次轮询。防重入；所有错误静默处理并返回 false。
   * @returns {Promise<boolean>}
   */
  async poll() {
    if (this.polling) return false;
    this.polling = true;
    try {
      if (!this.api || typeof this.api.listDueReminders !== 'function') return false;

      let res;
      try {
        res = await this.api.listDueReminders();
      } catch {
        this._log('[reminders] 查询到期提醒失败');
        return false;
      }
      if (!res || res.ok !== true || !Array.isArray(res.data)) {
        if (res && res.ok === false) {
          this._log('[reminders] 查询到期提醒失败');
        }
        return false;
      }
      if (res.data.length === 0) return true;

      for (const todo of res.data) {
        if (!todo || typeof todo !== 'object' || Array.isArray(todo)) continue;
        if (typeof this.notify !== 'function') continue;

        let shown = false;
        try {
          shown = await this.notify(todo);
        } catch {
          shown = false;
        }
        if (!shown) continue;

        try {
          const ack = await this.api.ackReminder(todo.id);
          if (ack && ack.ok === true) {
            // 界面刷新是尽力而为的副作用：回调失败/抛错不能影响 ack 结果或后续提醒。
            try {
              if (this.onAcknowledged) this.onAcknowledged(todo);
            } catch {
              this._log('[reminders] 已确认提醒的界面通知失败');
            }
          } else {
            this._log('[reminders] 确认提醒失败');
          }
        } catch {
          this._log('[reminders] 确认提醒失败');
          // ack 失败不中断后续待办，下次轮询可能重发（at-least-once）。
        }
      }
      return true;
    } finally {
      this.polling = false;
    }
  }
}

module.exports = {
  ReminderManager,
  DEFAULT_INTERVAL_MS,
};
