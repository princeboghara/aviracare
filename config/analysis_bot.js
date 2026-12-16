/**
 * 📊 AviraCare Analysis & Executive Intelligence Bot
 * Periodically synchronizes live Weekly/Monthly/Daily CA & EBITDA financial snapshots
 * from Avira Global alongside Dashboard & Product-Selling velocity analytics.
 *
 * Schedule & Control:
 * - Enabled ON by default at every 15 minutes.
 * - Night Sleep Quiet Window: Automatically OFF from 12:00 AM to 5:00 AM IST, then resumes ON at 5:00 AM IST.
 * - Uses shared `bot_settings` persistence across restarts.
 */

const logger = require('./logger');
const { loadBotSettings, saveBotSetting } = require('./bot_settings');
const { fetchAndSyncWeeklyReport } = require('./weekly_report_parser');
const { getDashboardAnalytics } = require('./analytics');

const SETTING_KEY_ENABLED = 'is_analysis_bot_enabled';
const SETTING_KEY_INTERVAL = 'analysis_bot_interval_minutes';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const QUIET_START_HOUR_IST = 0; // 12:00 AM IST
const QUIET_END_HOUR_IST = 5;   // 05:00 AM IST
const QUIET_HOURS_LABEL = '12:00 AM – 05:00 AM IST';

function isInQuietHoursIst(nowMs = Date.now()) {
    const istDate = new Date(nowMs + IST_OFFSET_MS);
    const istHour = istDate.getUTCHours();
    return istHour >= QUIET_START_HOUR_IST && istHour < QUIET_END_HOUR_IST;
}

function getNextQuietWakeMs(nowMs = Date.now()) {
    const istDate = new Date(nowMs + IST_OFFSET_MS);
    const wakeUtcMs = Date.UTC(
        istDate.getUTCFullYear(),
        istDate.getUTCMonth(),
        istDate.getUTCDate(),
        QUIET_END_HOUR_IST,
        0,
        0
    ) - IST_OFFSET_MS;
    if (wakeUtcMs <= nowMs) {
        return wakeUtcMs + (24 * 60 * 60 * 1000);
    }
    return wakeUtcMs;
}

function computeNextScheduledRunIso(intervalMinutes, fromMs = Date.now()) {
    const candidateMs = fromMs + Math.max(1, intervalMinutes) * 60 * 1000;
    if (isInQuietHoursIst(candidateMs)) {
        return new Date(getNextQuietWakeMs(candidateMs)).toISOString();
    }
    return new Date(candidateMs).toISOString();
}

class AviraAnalysisBot {
    constructor() {
        this.isBotEnabled = true;
        this.syncIntervalMinutes = parseInt(process.env.ANALYSIS_BOT_INTERVAL_MINUTES || '15', 10) || 15;
        this.isRunning = false;
        this.intervalHandle = null;
        this.wakeTimeoutHandle = null;
        this.quietNoticeLogged = false;
        this.nextRunAt = null;
        this.lastDurationMs = null;
        this.settingsLoaded = false;
        this.settingsLoadPromise = null;

        this.lastStatus = {
            lastRun: null,
            success: true,
            message: 'Scheduled every 15 mins (Night sleep 12AM–5AM IST)',
            error: null,
            lastSummary: null
        };
    }

    async ensureSettingsLoaded() {
        if (this.settingsLoaded) return;
        if (!this.settingsLoadPromise) {
            this.settingsLoadPromise = this.loadSettingsFromDb().finally(() => {
                this.settingsLoaded = true;
                this.settingsLoadPromise = null;
            });
        }
        await this.settingsLoadPromise;
    }

    async loadSettingsFromDb() {
        try {
            const settings = await loadBotSettings([SETTING_KEY_ENABLED, SETTING_KEY_INTERVAL]);
            if (settings[SETTING_KEY_ENABLED] !== undefined) {
                this.isBotEnabled = settings[SETTING_KEY_ENABLED] === 'true' || settings[SETTING_KEY_ENABLED] === '1';
            } else {
                this.isBotEnabled = true;
                await saveBotSetting(SETTING_KEY_ENABLED, 'true').catch(() => {});
            }
            if (settings[SETTING_KEY_INTERVAL] !== undefined) {
                const parsed = parseInt(settings[SETTING_KEY_INTERVAL], 10);
                if (!isNaN(parsed) && parsed >= 1 && parsed <= 1440) {
                    this.syncIntervalMinutes = parsed;
                }
            } else {
                this.syncIntervalMinutes = 15;
                await saveBotSetting(SETTING_KEY_INTERVAL, '15').catch(() => {});
            }

            if (!this.isBotEnabled && !this.lastStatus.lastRun) {
                this.lastStatus.message = 'Paused (Manual Only)';
            } else if (this.isBotEnabled && isInQuietHoursIst()) {
                this.lastStatus.message = `Night Sleep (${QUIET_HOURS_LABEL}) — Resumes at 5:00 AM IST`;
            } else if (this.isBotEnabled && !this.lastStatus.lastRun) {
                this.lastStatus.message = `Scheduled every ${this.syncIntervalMinutes} mins (Night sleep 12AM–5AM IST)`;
            }
        } catch (e) {
            console.warn('⚠️ Analysis Bot settings load warning:', e.message);
        }
    }

    scheduleQuietWakeTimer() {
        if (this.wakeTimeoutHandle) {
            clearTimeout(this.wakeTimeoutHandle);
            this.wakeTimeoutHandle = null;
        }
        if (!this.isBotEnabled || !isInQuietHoursIst()) return;

        const wakeMs = getNextQuietWakeMs(Date.now());
        const delayMs = Math.max(1000, wakeMs - Date.now() + 1000);
        this.nextRunAt = new Date(wakeMs).toISOString();

        this.wakeTimeoutHandle = setTimeout(() => {
            this.wakeTimeoutHandle = null;
            this.quietNoticeLogged = false;
            if (!this.isBotEnabled) return;
            logger.analysisBot('INFO', `Night Sleep ended (${QUIET_HOURS_LABEL}). Financial Analysis Bot auto-resumed.`, {
                intervalMinutes: this.syncIntervalMinutes
            });
            this.restartIntervalTimer();
            this.runCycle({ trigger: 'scheduled-wake' }).catch((err) => {
                console.warn('Analysis Bot wake cycle warning:', err.message);
            });
        }, delayMs);
    }

    restartIntervalTimer() {
        if (this.intervalHandle) {
            clearInterval(this.intervalHandle);
            this.intervalHandle = null;
        }
        if (this.wakeTimeoutHandle) {
            clearTimeout(this.wakeTimeoutHandle);
            this.wakeTimeoutHandle = null;
        }

        const intervalMs = Math.max(1, this.syncIntervalMinutes) * 60 * 1000;
        if (!this.isBotEnabled) {
            this.nextRunAt = null;
        } else if (isInQuietHoursIst()) {
            this.nextRunAt = new Date(getNextQuietWakeMs(Date.now())).toISOString();
            this.scheduleQuietWakeTimer();
        } else {
            this.quietNoticeLogged = false;
            this.nextRunAt = computeNextScheduledRunIso(this.syncIntervalMinutes, Date.now());
        }

        this.intervalHandle = setInterval(() => {
            if (!this.isBotEnabled) return;

            if (isInQuietHoursIst()) {
                this.nextRunAt = new Date(getNextQuietWakeMs(Date.now())).toISOString();
                this.lastStatus.message = `Night Sleep (${QUIET_HOURS_LABEL}) — Resumes at 5:00 AM IST`;
                if (!this.quietNoticeLogged) {
                    this.quietNoticeLogged = true;
                    logger.analysisBot('INFO', `Night Sleep started (${QUIET_HOURS_LABEL}). Auto-sync paused until 5:00 AM IST.`, {
                        nextRun: this.nextRunAt
                    });
                }
                if (!this.wakeTimeoutHandle) {
                    this.scheduleQuietWakeTimer();
                }
                return;
            }

            this.quietNoticeLogged = false;
            this.nextRunAt = computeNextScheduledRunIso(this.syncIntervalMinutes, Date.now());
            this.runCycle({ trigger: 'scheduled' }).catch((err) => {
                console.warn('Analysis Bot scheduled cycle warning:', err.message);
            });
        }, intervalMs);
    }

    async startBackgroundBot() {
        await this.ensureSettingsLoaded();
        this.restartIntervalTimer();
        console.log(`📊 [Analysis Bot] Initialized (${this.isBotEnabled ? `ACTIVE every ${this.syncIntervalMinutes}m, Night Sleep ${QUIET_HOURS_LABEL}` : 'PAUSED'}).`);

        if (this.isBotEnabled && !isInQuietHoursIst()) {
            setTimeout(() => {
                if (!this.isBotEnabled || isInQuietHoursIst() || this.isRunning) return;
                this.runCycle({ trigger: 'startup' }).catch((err) => {
                    console.warn('Analysis Bot startup cycle warning:', err.message);
                });
            }, 12000);
        }
    }

    stopBackgroundBot() {
        if (this.intervalHandle) {
            clearInterval(this.intervalHandle);
            this.intervalHandle = null;
        }
        if (this.wakeTimeoutHandle) {
            clearTimeout(this.wakeTimeoutHandle);
            this.wakeTimeoutHandle = null;
        }
        this.isBotEnabled = false;
        this.nextRunAt = null;
    }

    async setBotState(enabled) {
        await this.ensureSettingsLoaded();
        this.isBotEnabled = Boolean(enabled);

        try {
            await saveBotSetting(SETTING_KEY_ENABLED, this.isBotEnabled.toString());
        } catch (e) {
            console.warn('Could not persist Analysis Bot state:', e.message);
        }

        this.restartIntervalTimer();

        const quietNow = isInQuietHoursIst();
        const msg = this.isBotEnabled
            ? (quietNow
                ? `Analysis Bot is ACTIVE — resting in Night Sleep (${QUIET_HOURS_LABEL}), auto-resumes at 5:00 AM IST.`
                : `Analysis Bot is now ACTIVE (every ${this.syncIntervalMinutes} mins, Night Sleep ${QUIET_HOURS_LABEL}).`)
            : 'Analysis Bot is now PAUSED.';
        this.lastStatus.message = msg;
        logger.analysisBot('INFO', msg, {
            isBotEnabled: this.isBotEnabled,
            intervalMinutes: this.syncIntervalMinutes,
            quietHoursWindow: QUIET_HOURS_LABEL
        });

        return {
            success: true,
            isBotEnabled: this.isBotEnabled,
            syncIntervalMinutes: this.syncIntervalMinutes,
            nextRun: this.nextRunAt,
            isInQuietHours: quietNow,
            quietHoursWindow: QUIET_HOURS_LABEL,
            message: msg
        };
    }

    async setIntervalMinutes(minutes) {
        await this.ensureSettingsLoaded();
        const parsed = parseInt(minutes, 10);
        if (isNaN(parsed) || parsed < 1 || parsed > 1440) {
            throw new Error('Timing interval must be between 1 and 1440 minutes.');
        }

        this.syncIntervalMinutes = parsed;
        try {
            await saveBotSetting(SETTING_KEY_INTERVAL, parsed.toString());
        } catch (e) {
            console.warn('Could not persist Analysis Bot interval:', e.message);
        }

        this.restartIntervalTimer();

        const msg = `Analysis Bot timing updated to every ${this.syncIntervalMinutes} minutes (Night Sleep ${QUIET_HOURS_LABEL}).`;
        logger.analysisBot('INFO', msg, { intervalMinutes: this.syncIntervalMinutes, isBotEnabled: this.isBotEnabled });

        return {
            success: true,
            syncIntervalMinutes: this.syncIntervalMinutes,
            isBotEnabled: this.isBotEnabled,
            nextRun: this.nextRunAt,
            isInQuietHours: isInQuietHoursIst(),
            quietHoursWindow: QUIET_HOURS_LABEL,
            message: msg
        };
    }

    async runCycle({ trigger = 'manual' } = {}) {
        await this.ensureSettingsLoaded();
        if (this.isRunning) {
            return { success: false, message: 'Analysis Bot is already running a cycle.' };
        }

        this.isRunning = true;
        const startedAt = Date.now();

        try {
            logger.analysisBot('INFO', `Starting analytics & financial snapshot cycle (${trigger})...`, { trigger });

            const [report, dashAnalytics] = await Promise.all([
                fetchAndSyncWeeklyReport({ mode: 'live' }),
                getDashboardAnalytics(true)
            ]);

            const durationMs = Date.now() - startedAt;
            this.lastDurationMs = durationMs;

            const weeksCount = Number(report?.kpis?.weeksCount || report?.weeks?.length || 0);
            const totalBusiness = Number(report?.kpis?.totalBusiness || 0);
            const netProfit = Number(report?.kpis?.netProfit || 0);
            const ebitdaMarginPct = Number(report?.sharkTank?.pnl?.ebitdaMarginOnGrossPct || 0);
            const totalOrders = Number(dashAnalytics?.totals?.totalOrders || 0);
            const topProd = dashAnalytics?.productSelling?.periods?.['30d']?.topProduct
                || dashAnalytics?.productSelling?.periods?.all?.topProduct
                || null;

            const summaryObj = {
                weeksCount,
                totalBusiness,
                netProfit,
                ebitdaMarginPct,
                totalOrders,
                topProductName: topProd ? `${topProd.name} (${topProd.units} units)` : 'N/A',
                source: report?.source || 'live'
            };

            const isLive = report?.source === 'live';
            const msg = isLive
                ? `Analytics refreshed cleanly (${weeksCount} weeks synced, ${totalOrders} orders analyzed, top 30d SKU: ${summaryObj.topProductName}) in ${(durationMs / 1000).toFixed(1)}s.`
                : `Dashboard analytics refreshed; Financial snapshot used fallback (${report?.warning || report?.source || 'cache'}).`;

            this.lastStatus = {
                lastRun: new Date().toISOString(),
                success: true,
                message: msg,
                error: report?.warning || null,
                lastSummary: summaryObj
            };

            if (this.isBotEnabled) {
                this.nextRunAt = computeNextScheduledRunIso(this.syncIntervalMinutes, Date.now());
                if (isInQuietHoursIst()) {
                    this.scheduleQuietWakeTimer();
                }
            }

            logger.analysisBot(isLive ? 'SUCCESS' : 'WARN', msg, {
                trigger,
                durationMs,
                ...summaryObj
            });

            return {
                success: true,
                durationMs,
                summary: summaryObj,
                message: msg
            };
        } catch (err) {
            const durationMs = Date.now() - startedAt;
            this.lastDurationMs = durationMs;
            this.lastStatus = {
                lastRun: new Date().toISOString(),
                success: false,
                message: `Analysis cycle failed: ${err.message}`,
                error: err.message,
                lastSummary: this.lastStatus.lastSummary
            };
            logger.analysisBot('ERROR', `Analysis cycle failed: ${err.message}`, {
                trigger,
                durationMs,
                error: err.message
            });
            return { success: false, error: err.message, message: err.message };
        } finally {
            this.isRunning = false;
        }
    }

    async getStatus() {
        await this.ensureSettingsLoaded();
        const quietNow = isInQuietHoursIst();
        if (this.isBotEnabled) {
            if (quietNow && (!this.nextRunAt || !isInQuietHoursIst(new Date(this.nextRunAt).getTime() - 1000))) {
                this.nextRunAt = new Date(getNextQuietWakeMs(Date.now())).toISOString();
            } else if (!quietNow && !this.nextRunAt) {
                this.nextRunAt = computeNextScheduledRunIso(this.syncIntervalMinutes, Date.now());
            }
        }
        return {
            ...this.lastStatus,
            isBotEnabled: this.isBotEnabled,
            syncIntervalMinutes: this.syncIntervalMinutes,
            isRunning: this.isRunning,
            nextRun: this.isBotEnabled ? this.nextRunAt : null,
            lastDurationMs: this.lastDurationMs,
            quietHoursWindow: QUIET_HOURS_LABEL,
            isInQuietHours: quietNow
        };
    }
}

const analysisBot = new AviraAnalysisBot();
analysisBot._quietHelpers = { isInQuietHoursIst, getNextQuietWakeMs, computeNextScheduledRunIso, QUIET_HOURS_LABEL };
module.exports = analysisBot;
