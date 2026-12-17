/**
 * 🤖 AviraCare -> Avira Global Tracking Push Bot
 * Pushes local tracking numbers & status from orders_master directly into
 * Avira Global (/AVGControl/orders/{avg_order_id}).
 *
 * Safety & Control:
 * - Leaves Avira Global PENDING status untouched (managed manually before CONFIRMED / PACKED).
 * - Updates tracking & promotes CONFIRMED / PACKED -> SHIPPED (with courier & tracking) once a tracking number arrives,
 *   and CONFIRMED / PACKED / SHIPPED -> DELIVERED once delivered (or Shop Pickup).
 * - Preserves already-DELIVERED / CANCELLED / RETURNED statuses on Avira Global so orders are never downgraded.
 * - Extracts clean courier barcodes from "WITH ORD-... (<barcode>)" linked orders.
 */

const db = require('../db');
const pool = db.pool || db;
const logger = require('./logger');
const { loadBotSettings, saveBotSetting } = require('./bot_settings');
const orderSyncBot = require('./order_sync');
const { decodeHtmlEntities, extractSelectedOrderStatus } = require('./order_details_parser');
const {
    normalizeDailyTimeHHMM,
    formatDailyTimeLabel,
    computeNextDailyRunIso
} = require('./schedule_helpers');

const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const SETTING_KEY_ENABLED = 'is_avg_tracking_push_enabled';
const SETTING_KEY_INTERVAL = 'avg_tracking_push_interval_minutes';
const SETTING_KEY_SCHEDULE_MODE = 'avg_tracking_push_schedule_mode';
const SETTING_KEY_DAILY_TIME = 'avg_tracking_push_daily_time';
const PENDING_AUDIT_TTL_MS = 2 * 60 * 1000;

/**
 * Extracts clean courier tracking, courier label, and target status from an orders_master row.
 * Stage Rule:
 * - Promotes orders whose live Avira Global status is CONFIRMED or PACKED -> SHIPPED when a tracking number is assigned
 *   (and CONFIRMED / PACKED / SHIPPED -> DELIVERED once delivered or Shop Pickup).
 * - Never overwrites PENDING orders on Avira Global, and protects DELIVERED / CANCELLED / RETURNED.
 */
function resolvePushPayloadForOrder(row, existingAvgStatus = '') {
    const dispatchStatus = String(row?.dispatch_status || '').trim().toUpperCase();
    const rawTracking = String(row?.tracking_no || '').trim().toUpperCase();
    const avgStatus = String(existingAvgStatus || row?.avg_status || '').trim().toUpperCase();

    if (!row || dispatchStatus === 'PENDING' || dispatchStatus === 'PACKED' || dispatchStatus === 'WAITING') {
        return { shouldPush: false, reason: 'unshipped-status' };
    }

    // Admin handles PENDING -> CONFIRMED / PACKED on Avira Global.
    // Bot updates tracking & promotes both CONFIRMED and PACKED -> SHIPPED -> DELIVERED (and protects DELIVERED / CANCELLED / RETURNED).
    const botAllowedAvgStatuses = ['CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED', 'CANCELLED', 'RETURNED'];
    if (!botAllowedAvgStatuses.includes(avgStatus)) {
        return {
            shouldPush: false,
            reason: 'awaiting-manual-confirmed-or-packed',
            currentStatus: avgStatus || 'UNKNOWN'
        };
    }

    if (dispatchStatus === 'SHOPPY' || rawTracking.includes('SHOP')) {
        const targetStatus = (avgStatus === 'DELIVERED' || avgStatus === 'CANCELLED' || avgStatus === 'RETURNED')
            ? avgStatus
            : 'DELIVERED';
        return {
            shouldPush: true,
            tracking: 'SHOP PICKUP',
            courier: 'Shop Pickup',
            targetStatus
        };
    }

    // Extract barcode from "WITH ORD-001560 (CG245529014IN)"
    let cleanTracking = rawTracking;
    const withMatch = rawTracking.match(/^WITH\s+ORD-[0-9]+\s*\(([A-Z0-9]+)\)/i);
    if (withMatch) {
        cleanTracking = withMatch[1].toUpperCase();
    } else if (rawTracking.startsWith('WITH')) {
        const parentTrk = String(row?.parent_tracking_no || '').trim().toUpperCase();
        if (parentTrk && !parentTrk.startsWith('WITH')) {
            cleanTracking = parentTrk;
        } else {
            return { shouldPush: false, reason: 'with-parent-has-no-tracking' };
        }
    }

    if (!cleanTracking || cleanTracking === 'PENDING' || cleanTracking === 'PB') {
        return { shouldPush: false, reason: cleanTracking === 'PB' ? 'legacy-pb-no-barcode' : 'no-tracking-number' };
    }

    // Extract clean 13-character India Post barcode from annotated strings like "CG245527835IN ( RED )"
    const barcodeExtract = cleanTracking.match(/\b([A-Z]{2}[0-9]{9}[A-Z]{2})\b/);
    if (barcodeExtract) {
        cleanTracking = barcodeExtract[1];
    }

    const ipRaw = String(row?.india_post_status || '').trim().toLowerCase();
    const indiaPostDelivered = ipRaw.includes('delivered') && !/(undeliver|non.?deliver|not deliver|return|rto)/.test(ipRaw);
    let targetStatus = 'SHIPPED';
    if (dispatchStatus === 'RETURNED') {
        targetStatus = 'RETURNED';
    } else if (avgStatus === 'DELIVERED' || avgStatus === 'CANCELLED' || avgStatus === 'RETURNED') {
        targetStatus = avgStatus;
    } else if (indiaPostDelivered) {
        targetStatus = 'DELIVERED';
    }

    const isShopPickup = cleanTracking.includes('SHOP');
    return {
        shouldPush: true,
        tracking: cleanTracking,
        courier: isShopPickup ? 'Shop Pickup' : 'India Post',
        targetStatus
    };
}

/**
 * Parses all inline order update forms (<form method="post" action="/AVGControl/orders/{id}">) from Avira HTML.
 */
function parseOrderFormsFromHtml(html) {
    const formMapByOrderNo = new Map();
    const formMapByAvgId = new Map();
    const rows = String(html || '').match(/<tr[\s\S]*?<\/tr>/gi) || [];

    for (const tr of rows) {
        const formMatch = tr.match(/<form[^>]*action="\/AVGControl\/orders\/(\d+)"[^>]*>([\s\S]*?)<\/form>/i);
        if (!formMatch) continue;

        const avgOrderId = formMatch[1].trim();
        const formHtml = formMatch[2];
        const ordMatch = tr.match(/data-value="(ORD-[0-9]+)"/i) || tr.match(/<b>(ORD-[0-9]+)<\/b>/i);
        const orderNo = ordMatch ? ordMatch[1].trim().toUpperCase() : '';

        const getInputVal = (name) => {
            const tag = formHtml.match(new RegExp(`<input[^>]*name=["']${name}["'][^>]*>`, 'i'))?.[0] || '';
            const valM = tag.match(/value=(?:"([^"]*)"|'([^']*)')/i);
            return valM ? decodeHtmlEntities((valM[1] ?? valM[2]) || '') : '';
        };

        const currentStatus = extractSelectedOrderStatus(formHtml);

        const parsed = {
            avgOrderId,
            orderNo,
            token: getInputVal('__RequestVerificationToken'),
            listStatus: getInputVal('listStatus') || 'ALL',
            q: getInputVal('q'),
            from: getInputVal('from'),
            to: getInputVal('to'),
            shoppyId: getInputVal('shoppyId'),
            page: getInputVal('page') || '1',
            currentStatus,
            currentCourier: getInputVal('courier'),
            currentTracking: getInputVal('tracking')
        };

        formMapByAvgId.set(avgOrderId, parsed);
        if (orderNo) formMapByOrderNo.set(orderNo, parsed);
    }

    return { formMapByOrderNo, formMapByAvgId };
}

class AviraTrackingPushBot {
    constructor() {
        this.baseUrl = (process.env.AVG_BASE_URL || 'https://aviraglobal.in').replace(/\/+$/, '');
        this.isBotEnabled = true;
        this.scheduleMode = 'daily_time';
        this.dailyTimeIst = '22:00';
        this.syncIntervalMinutes = parseInt(process.env.AVG_TRACKING_PUSH_INTERVAL_MINUTES || '5', 10) || 5;
        this.intervalHandle = null;
        this.dailyTimeoutHandle = null;
        this.nextRunAt = null;
        this.lastDurationMs = null;
        this.settingsLoaded = false;
        this.settingsLoadPromise = null;
        this.isPushing = false;
        this.cookieJar = new Map();
        this.pendingQueue = new Set();
        this.queueProcessing = false;
        this.pendingAuditCache = null;
        this.pendingAuditPromise = null;
        this.lastStatus = {
            lastRun: null,
            success: true,
            lastPushedOrder: null,
            lastPushedTracking: null,
            totalPushedLastRun: 0,
            message: 'Scheduled daily at 10:00 PM IST',
            error: null
        };
    }

    /**
     * Merges Set-Cookie response headers into our persistent cookie jar.
     */
    absorbSetCookies(headers) {
        const rawCookies = headers?.getSetCookie ? headers.getSetCookie() : [];
        for (const c of rawCookies) {
            const firstPart = String(c).split(';')[0];
            const eqIdx = firstPart.indexOf('=');
            if (eqIdx > 0) {
                const name = firstPart.slice(0, eqIdx).trim();
                const val = firstPart.slice(eqIdx + 1).trim();
                if (name) this.cookieJar.set(name, val);
            }
        }
    }

    /**
     * Ensures cookie jar contains authenticated Avira.Admin cookies.
     */
    async ensureAuthCookies(forceFresh = false) {
        if (forceFresh) this.cookieJar.clear();
        const cookieStr = await orderSyncBot.getAuthenticatedCookies(forceFresh);
        for (const pair of String(cookieStr || '').split(';')) {
            const eqIdx = pair.indexOf('=');
            if (eqIdx > 0) {
                const k = pair.slice(0, eqIdx).trim();
                const v = pair.slice(eqIdx + 1).trim();
                if (k && !this.cookieJar.has(k)) {
                    this.cookieJar.set(k, v);
                }
            }
        }
        return this.getCookieHeader();
    }

    getCookieHeader() {
        return Array.from(this.cookieJar.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
    }

    /**
     * Fetches an authenticated Avira Global GET page while preserving AntiForgery cookies.
     */
    async fetchPageWithJar(urlPath) {
        await this.ensureAuthCookies(false);
        const url = urlPath.startsWith('http') ? urlPath : `${this.baseUrl}${urlPath}`;

        const doGet = () => fetch(url, {
            headers: {
                'Cookie': this.getCookieHeader(),
                'User-Agent': DEFAULT_USER_AGENT
            },
            redirect: 'manual'
        });

        let res = await doGet();
        this.absorbSetCookies(res.headers);

        if (res.status === 401 || res.status === 302) {
            await this.ensureAuthCookies(true);
            res = await doGet();
            this.absorbSetCookies(res.headers);
        }

        if (!res.ok) {
            throw new Error(`Avira portal returned HTTP ${res.status} for ${urlPath}`);
        }
        return await res.text();
    }

    /**
     * Submits the inline tracking/status form to Avira Global for one order.
     */
    async submitOrderFormToAvira(formMeta, { status, courier, tracking }) {
        if (!formMeta?.avgOrderId || !formMeta?.token) {
            throw new Error(`Missing Avira form metadata or CSRF token for order ${formMeta?.orderNo || formMeta?.avgOrderId}`);
        }

        const postUrl = `${this.baseUrl}/AVGControl/orders/${formMeta.avgOrderId}`;
        const body = new URLSearchParams();
        body.set('__RequestVerificationToken', formMeta.token);
        body.set('listStatus', formMeta.listStatus || 'ALL');
        body.set('q', formMeta.q || '');
        body.set('from', formMeta.from || '');
        body.set('to', formMeta.to || '');
        body.set('shoppyId', formMeta.shoppyId || '');
        body.set('page', formMeta.page || '1');
        body.set('status', status);
        body.set('courier', courier);
        body.set('tracking', tracking);

        const res = await fetch(postUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Cookie': this.getCookieHeader(),
                'Origin': this.baseUrl,
                'Referer': `${this.baseUrl}/AVGControl/orders?status=ALL&q=${encodeURIComponent(formMeta.orderNo || '')}`,
                'User-Agent': DEFAULT_USER_AGENT
            },
            body: body.toString(),
            redirect: 'manual'
        });
        this.absorbSetCookies(res.headers);

        const loc = res.headers.get('location') || '';
        if (res.status === 302) {
            if (loc.endsWith('/AVGControl') || loc.includes('ReturnUrl=')) {
                throw new Error('Avira session expired during tracking update.');
            }
            return { ok: true, status: res.status, redirectLocation: loc };
        }
        if (res.ok) {
            return { ok: true, status: res.status, redirectLocation: loc };
        }
        throw new Error(`Avira POST /AVGControl/orders/${formMeta.avgOrderId} returned HTTP ${res.status}`);
    }

    /**
     * Pushes a single order's tracking from orders_master into Avira Global and verifies persistence.
     * Can be called explicitly for testing/manual push even while auto-bot is paused.
     */
    async pushSingleOrderByNo(rawOrderNo, { verifyAfterPush = true, force = false } = {}) {
        const cleanOrd = String(rawOrderNo || '').trim().toUpperCase();
        if (!cleanOrd) {
            throw new Error('Order number is required.');
        }

        const dbRes = await pool.query(`
            SELECT om.*, parent_om.tracking_no AS parent_tracking_no
            FROM orders_master om
            LEFT JOIN orders_master parent_om
                ON (om.with_order_no IS NOT NULL AND TRIM(om.with_order_no) != '' AND UPPER(TRIM(parent_om.order_no)) = UPPER(TRIM(om.with_order_no)))
            WHERE UPPER(TRIM(om.order_no)) = $1
            LIMIT 1
        `, [cleanOrd]);

        const row = dbRes.rows[0];
        if (!row) {
            throw new Error(`Order ${cleanOrd} not found in orders_master.`);
        }

        const html = await this.fetchPageWithJar(`/AVGControl/orders?status=ALL&q=${encodeURIComponent(cleanOrd)}`);
        const { formMapByOrderNo, formMapByAvgId } = parseOrderFormsFromHtml(html);
        const formMeta = formMapByOrderNo.get(cleanOrd) || formMapByAvgId.get(String(row.avg_order_id || ''));

        if (!formMeta) {
            throw new Error(`Order ${cleanOrd} was not found on Avira Global /AVGControl/orders.`);
        }

        const plan = resolvePushPayloadForOrder(row, formMeta.currentStatus);
        if (!plan.shouldPush) {
            return {
                success: true,
                skipped: true,
                reason: plan.reason,
                order_no: cleanOrd,
                avg_order_id: formMeta.avgOrderId
            };
        }

        const alreadyMatches =
            !force &&
            String(formMeta.currentTracking || '').trim().toUpperCase() === plan.tracking &&
            String(formMeta.currentCourier || '').trim().toUpperCase() === plan.courier.toUpperCase() &&
            String(formMeta.currentStatus || '').trim().toUpperCase() === plan.targetStatus;

        if (alreadyMatches) {
            return {
                success: true,
                skipped: true,
                reason: 'already-up-to-date',
                order_no: cleanOrd,
                avg_order_id: formMeta.avgOrderId,
                tracking: plan.tracking,
                courier: plan.courier,
                status: plan.targetStatus
            };
        }

        await this.submitOrderFormToAvira(formMeta, {
            status: plan.targetStatus,
            courier: plan.courier,
            tracking: plan.tracking
        });

        let verified = null;
        if (verifyAfterPush) {
            const afterHtml = await this.fetchPageWithJar(`/AVGControl/orders?status=ALL&q=${encodeURIComponent(cleanOrd)}`);
            const afterForms = parseOrderFormsFromHtml(afterHtml);
            const afterMeta = afterForms.formMapByOrderNo.get(cleanOrd) || afterForms.formMapByAvgId.get(formMeta.avgOrderId);
            verified = afterMeta ? {
                status: afterMeta.currentStatus,
                courier: afterMeta.currentCourier,
                tracking: afterMeta.currentTracking
            } : null;
        }

        await pool.query(
            'UPDATE orders_master SET avg_status = $1, avg_order_id = COALESCE(NULLIF(avg_order_id, \'\'), $2) WHERE UPPER(TRIM(order_no)) = $3',
            [plan.targetStatus, formMeta.avgOrderId, cleanOrd]
        ).catch(() => {});
        this.pendingAuditCache = null;

        this.lastStatus = {
            lastRun: new Date(),
            success: true,
            lastPushedOrder: cleanOrd,
            lastPushedTracking: plan.tracking,
            totalPushedLastRun: 1,
            message: `Pushed ${cleanOrd} -> ${plan.tracking} (${plan.targetStatus})`,
            error: null
        };

        logger.trackingBot('SUCCESS', `Tracking Push Bot: Updated ${cleanOrd} on Avira Global -> ${plan.tracking} [${plan.targetStatus}]`, {
            orderNo: cleanOrd,
            avgOrderId: formMeta.avgOrderId,
            tracking: plan.tracking,
            courier: plan.courier,
            status: plan.targetStatus
        });

        return {
            success: true,
            skipped: false,
            order_no: cleanOrd,
            avg_order_id: formMeta.avgOrderId,
            tracking: plan.tracking,
            courier: plan.courier,
            status: plan.targetStatus,
            verified
        };
    }

    /**
     * Collects dispatched/shoppy orders from orders_master that still need tracking or status push on Avira Global.
     * Shared by both bulk push execution and live pending audit count.
     */
    async collectPendingPushTargets({ onlyMissingOnAvira = true } = {}) {
        const [aviraHtml, localRes] = await Promise.all([
            this.fetchPageWithJar('/AVGControl/orders?status=ALL&size=all'),
            pool.query(`
                SELECT om.*, parent_om.tracking_no AS parent_tracking_no
                FROM orders_master om
                LEFT JOIN orders_master parent_om
                    ON (om.with_order_no IS NOT NULL AND TRIM(om.with_order_no) != '' AND UPPER(TRIM(parent_om.order_no)) = UPPER(TRIM(om.with_order_no)))
                WHERE COALESCE(UPPER(TRIM(om.dispatch_status)), 'PENDING') IN ('DISPATCHED', 'REDISPATCHED', 'SHOPPY', 'RETURNED')
                ORDER BY om.id ASC
            `)
        ]);

        const { formMapByOrderNo, formMapByAvgId } = parseOrderFormsFromHtml(aviraHtml);
        const targets = [];
        let skippedCount = 0;
        let awaitingPackedCount = 0;

        for (const row of localRes.rows) {
            const cleanOrd = String(row.order_no || '').trim().toUpperCase();
            if (!cleanOrd) continue;

            const formMeta = formMapByOrderNo.get(cleanOrd) || formMapByAvgId.get(String(row.avg_order_id || ''));
            if (!formMeta) continue;

            const plan = resolvePushPayloadForOrder(row, formMeta.currentStatus);
            if (!plan.shouldPush) {
                if (plan.reason === 'awaiting-manual-confirmed-or-packed' || plan.reason === 'awaiting-manual-packed') {
                    awaitingPackedCount++;
                }
                continue;
            }

            const aviraTrk = String(formMeta.currentTracking || '').trim().toUpperCase();
            const aviraSt = String(formMeta.currentStatus || '').trim().toUpperCase();
            const aviraProtected = ['DELIVERED', 'CANCELLED', 'RETURNED'].includes(aviraSt);
            const statusMatches = (aviraSt === plan.targetStatus) || aviraProtected;
            if (onlyMissingOnAvira && aviraTrk === plan.tracking && statusMatches) {
                skippedCount++;
                continue;
            }

            targets.push({ row, cleanOrd, formMeta, plan });
        }

        return { targets, skippedCount, awaitingPackedCount };
    }

    /**
     * Fallback pending estimate from local DB if live Avira Global audit fails/times out.
     */
    async computeDbPendingFallback() {
        const res = await pool.query(`
            SELECT om.*, parent_om.tracking_no AS parent_tracking_no
            FROM orders_master om
            LEFT JOIN orders_master parent_om
                ON (om.with_order_no IS NOT NULL AND TRIM(om.with_order_no) != '' AND UPPER(TRIM(parent_om.order_no)) = UPPER(TRIM(om.with_order_no)))
            WHERE COALESCE(UPPER(TRIM(om.dispatch_status)), 'PENDING') IN ('DISPATCHED', 'REDISPATCHED', 'SHOPPY', 'RETURNED')
              AND (
                  UPPER(TRIM(COALESCE(om.avg_status, ''))) IN ('CONFIRMED', 'PACKED')
                  OR (
                      UPPER(TRIM(COALESCE(om.avg_status, ''))) = 'SHIPPED'
                      AND LOWER(COALESCE(om.india_post_status, '')) LIKE '%delivered%'
                      AND LOWER(COALESCE(om.india_post_status, '')) NOT LIKE '%undeliver%'
                      AND LOWER(COALESCE(om.india_post_status, '')) NOT LIKE '%non%deliver%'
                      AND LOWER(COALESCE(om.india_post_status, '')) NOT LIKE '%not deliver%'
                      AND LOWER(COALESCE(om.india_post_status, '')) NOT LIKE '%return%'
                      AND LOWER(COALESCE(om.india_post_status, '')) NOT LIKE '%rto%'
                  )
              )
            ORDER BY om.id DESC
        `).catch(() => ({ rows: [] }));

        const pendingOrders = [];
        for (const row of res.rows) {
            const plan = resolvePushPayloadForOrder(row, row.avg_status);
            if (!plan.shouldPush) continue;
            pendingOrders.push({
                order_no: String(row.order_no || '').trim().toUpperCase(),
                tracking: plan.tracking,
                courier: plan.courier,
                currentStatus: String(row.avg_status || 'PENDING').trim().toUpperCase() || 'PENDING',
                targetStatus: plan.targetStatus
            });
        }

        return {
            pendingAviraCount: pendingOrders.length,
            pendingOrders: pendingOrders.slice(0, 50),
            alreadyMatchedCount: null,
            auditSource: 'db_estimate',
            auditCheckedAt: new Date().toISOString(),
            checkedAtMs: Date.now()
        };
    }

    /**
     * Audits how many tracking numbers still need to be added to Avira Global, with a 2-min memory cache.
     */
    async refreshPendingAudit({ forceRefresh = false } = {}) {
        const cacheValid = this.pendingAuditCache && (Date.now() - this.pendingAuditCache.checkedAtMs < PENDING_AUDIT_TTL_MS);
        if (!forceRefresh && cacheValid) {
            return this.pendingAuditCache;
        }
        if (this.pendingAuditPromise) {
            return await this.pendingAuditPromise;
        }

        this.pendingAuditPromise = (async () => {
            try {
                const { targets, skippedCount, awaitingPackedCount } = await this.collectPendingPushTargets({ onlyMissingOnAvira: true });
                const snapshot = {
                    pendingAviraCount: targets.length,
                    awaitingManualPackedCount: awaitingPackedCount,
                    pendingOrders: targets.slice(0, 50).map((t) => ({
                        order_no: t.cleanOrd,
                        tracking: t.plan.tracking,
                        courier: t.plan.courier,
                        currentStatus: t.formMeta.currentStatus,
                        targetStatus: t.plan.targetStatus
                    })),
                    alreadyMatchedCount: skippedCount,
                    auditSource: 'avira_live',
                    auditCheckedAt: new Date().toISOString(),
                    checkedAtMs: Date.now()
                };
                this.pendingAuditCache = snapshot;
                return snapshot;
            } catch (err) {
                console.warn('Tracking Push Bot live pending audit fallback:', err.message);
                if (this.pendingAuditCache) {
                    return { ...this.pendingAuditCache, auditSource: 'cached_fallback' };
                }
                return await this.computeDbPendingFallback();
            } finally {
                this.pendingAuditPromise = null;
            }
        })();

        return await this.pendingAuditPromise;
    }

    /**
     * Executes an array of validated Avira order push targets concurrently and syncs orders_master.avg_status.
     */
    async executeTargetsBatch(targets, { onProgress = null } = {}) {
        const CONCURRENCY = 4;
        const pushedOrders = [];
        const pushedStatuses = [];
        let pushedCount = 0;
        let failedCount = 0;

        for (let i = 0; i < targets.length; i += CONCURRENCY) {
            const slice = targets.slice(i, i + CONCURRENCY);
            await Promise.all(slice.map(async ({ cleanOrd, formMeta, plan }) => {
                try {
                    await this.submitOrderFormToAvira(formMeta, {
                        status: plan.targetStatus,
                        courier: plan.courier,
                        tracking: plan.tracking
                    });
                    pushedCount++;
                    pushedOrders.push(cleanOrd);
                    pushedStatuses.push(plan.targetStatus);
                } catch (err) {
                    failedCount++;
                    console.warn(`⚠️ Tracking Push Bot failed for ${cleanOrd}:`, err.message);
                }
            }));

            const processed = Math.min(targets.length, i + slice.length);
            if (onProgress && (processed % 20 === 0 || processed === targets.length)) {
                const pct = Math.min(98, Math.round(25 + (processed / targets.length) * 73));
                onProgress({
                    step: 'pushing',
                    message: `Pushed ${pushedCount}/${targets.length} tracking updates to Avira Global (${failedCount} failed)...`,
                    totalNewAdded: pushedCount,
                    percent: pct
                });
            }
        }

        if (pushedOrders.length > 0) {
            await pool.query(`
                UPDATE orders_master AS om
                SET avg_status = u.status
                FROM unnest($1::varchar[], $2::varchar[]) AS u(order_no, status)
                WHERE UPPER(TRIM(om.order_no)) = u.order_no
            `, [pushedOrders, pushedStatuses]).catch(() => {});
        }

        return { pushedCount, failedCount, pushedOrders, pushedStatuses };
    }

    /**
     * Immediately marks newly India Post Delivered orders as DELIVERED on Avira Global.
     */
    async syncDeliveredOrdersToAviraByTracking(deliveredBarcodes = []) {
        const cleanSet = new Set(
            (Array.isArray(deliveredBarcodes) ? deliveredBarcodes : [deliveredBarcodes])
                .map((b) => String(b || '').trim().toUpperCase())
                .filter((b) => /^[A-Z]{2}[0-9]{9}[A-Z]{2}$/.test(b))
        );
        if (cleanSet.size === 0) return { success: true, updatedCount: 0 };

        this.pendingAuditCache = null;
        const barcodesArr = [...cleanSet];

        const localRes = await pool.query(`
            SELECT om.*, parent_om.tracking_no AS parent_tracking_no
            FROM orders_master om
            LEFT JOIN orders_master parent_om
                ON (om.with_order_no IS NOT NULL AND TRIM(om.with_order_no) != '' AND UPPER(TRIM(parent_om.order_no)) = UPPER(TRIM(om.with_order_no)))
            WHERE COALESCE(UPPER(TRIM(om.avg_status)), '') NOT IN ('DELIVERED', 'CANCELLED', 'RETURNED')
              AND (
                  UPPER(TRIM(COALESCE(om.tracking_no, ''))) = ANY($1::text[])
                  OR UPPER(COALESCE((regexp_match(om.tracking_no, '\\(([A-Za-z]{2}[0-9]{9}[A-Za-z]{2})\\)'))[1], '')) = ANY($1::text[])
                  OR UPPER(TRIM(COALESCE(parent_om.tracking_no, ''))) = ANY($1::text[])
              )
            ORDER BY om.id ASC
        `, [barcodesArr]);

        if (localRes.rows.length === 0) {
            return { success: true, updatedCount: 0, skippedCount: 0, failedCount: 0 };
        }

        const aviraHtml = await this.fetchPageWithJar('/AVGControl/orders?status=ALL&size=all');
        const { formMapByOrderNo, formMapByAvgId } = parseOrderFormsFromHtml(aviraHtml);
        const targets = [];
        const alreadyTerminalSyncs = [];

        for (const row of localRes.rows) {
            const cleanOrd = String(row.order_no || '').trim().toUpperCase();
            if (!cleanOrd) continue;
            const formMeta = formMapByOrderNo.get(cleanOrd) || formMapByAvgId.get(String(row.avg_order_id || ''));
            if (!formMeta) continue;
            const aviraSt = String(formMeta.currentStatus || '').trim().toUpperCase();
            if (['DELIVERED', 'CANCELLED', 'RETURNED'].includes(aviraSt)) {
                alreadyTerminalSyncs.push({ cleanOrd, aviraSt });
                continue;
            }

            const plan = resolvePushPayloadForOrder({ ...row, india_post_status: 'Delivered' }, formMeta.currentStatus);
            if (!plan.shouldPush) continue;
            plan.targetStatus = 'DELIVERED';
            targets.push({ row, cleanOrd, formMeta, plan });
        }

        if (alreadyTerminalSyncs.length > 0) {
            await pool.query(`
                UPDATE orders_master AS om
                SET avg_status = u.status
                FROM unnest($1::varchar[], $2::varchar[]) AS u(order_no, status)
                WHERE UPPER(TRIM(om.order_no)) = u.order_no
            `, [
                alreadyTerminalSyncs.map((s) => s.cleanOrd),
                alreadyTerminalSyncs.map((s) => s.aviraSt)
            ]).catch(() => {});
        }

        if (targets.length === 0) {
            return { success: true, updatedCount: 0, skippedCount: localRes.rows.length, failedCount: 0 };
        }

        const batchRes = await this.executeTargetsBatch(targets);
        this.pendingAuditCache = null;

        if (batchRes.pushedCount > 0) {
            logger.trackingBot('SUCCESS', `India Post Delivered Sync -> Marked ${batchRes.pushedCount} order(s) DELIVERED on Avira Global.`, {
                orders: batchRes.pushedOrders,
                failedCount: batchRes.failedCount
            });
        }

        return {
            success: batchRes.failedCount === 0,
            updatedCount: batchRes.pushedCount,
            failedCount: batchRes.failedCount,
            orders: batchRes.pushedOrders
        };
    }

    /**
     * Bulk pushes all dispatched/shoppy orders from orders_master that do not yet have
     * matching tracking/status on Avira Global. Uses 1 full catalog GET for speed + CSRF tokens.
     */
    async pushAllMissingToAvira({ onProgress = null, onlyMissingOnAvira = true } = {}) {
        if (this.isPushing) {
            const msg = 'Tracking Push Bot is already running.';
            if (onProgress) onProgress({ step: 'error', message: msg, error: msg });
            return { success: false, message: msg };
        }

        this.isPushing = true;
        const startedAt = Date.now();
        let pushedCount = 0;
        let skippedCount = 0;
        let failedCount = 0;

        try {
            if (onProgress) {
                onProgress({ step: 'start', mode: 'push_tracking', message: 'Fetching Avira Global orders list to compare tracking numbers...', percent: 10 });
            }

            const collected = await this.collectPendingPushTargets({ onlyMissingOnAvira });
            const targets = collected.targets;
            skippedCount = collected.skippedCount;

            if (targets.length === 0) {
                const msg = `All ${skippedCount} dispatched orders already have matching tracking numbers on Avira Global!`;
                this.pendingAuditCache = {
                    pendingAviraCount: 0,
                    pendingOrders: [],
                    alreadyMatchedCount: skippedCount,
                    auditSource: 'avira_live',
                    auditCheckedAt: new Date().toISOString(),
                    checkedAtMs: Date.now()
                };
                if (onProgress) onProgress({ step: 'done', mode: 'push_tracking', message: msg, totalNewAdded: 0, percent: 100 });
                this.lastStatus = {
                    lastRun: new Date(),
                    success: true,
                    lastPushedOrder: null,
                    lastPushedTracking: null,
                    totalPushedLastRun: 0,
                    message: msg,
                    error: null
                };
                return { success: true, pushedCount: 0, skippedCount, failedCount: 0, message: msg };
            }

            if (onProgress) {
                onProgress({ step: 'pushing', message: `Found ${targets.length} orders needing tracking/status update on Avira Global...`, percent: 25 });
            }

            const batchRes = await this.executeTargetsBatch(targets, { onProgress });
            pushedCount = batchRes.pushedCount;
            failedCount = batchRes.failedCount;

            this.lastDurationMs = Date.now() - startedAt;
            if (this.isBotEnabled) {
                this.nextRunAt = this.scheduleMode === 'daily_time'
                    ? computeNextDailyRunIso(this.dailyTimeIst, Date.now())
                    : new Date(Date.now() + Math.max(1, this.syncIntervalMinutes) * 60 * 1000).toISOString();
            }
            const summary = `Pushed ${pushedCount} tracking number(s) to Avira Global (${skippedCount} already matched, ${failedCount} failed).`;
            this.pendingAuditCache = null;
            logger.trackingBot('SUCCESS', `Tracking Push Bot Bulk Sync: ${summary}`, { pushedCount, skippedCount, failedCount, durationMs: this.lastDurationMs });
            this.lastStatus = {
                lastRun: new Date(),
                success: failedCount === 0,
                lastPushedOrder: targets[targets.length - 1]?.cleanOrd || null,
                lastPushedTracking: targets[targets.length - 1]?.plan?.tracking || null,
                totalPushedLastRun: pushedCount,
                message: summary,
                error: null
            };

            if (onProgress) {
                onProgress({ step: 'done', mode: 'push_tracking', message: summary, totalNewAdded: pushedCount, percent: 100 });
            }
            return { success: true, pushedCount, skippedCount, failedCount, message: summary };
        } catch (err) {
            this.lastDurationMs = Date.now() - startedAt;
            console.error('❌ [Tracking Push Bot Bulk Error]:', err.message);
            logger.trackingBot('ERROR', `Tracking Push Bot Bulk Failed: ${err.message}`, { error: err.message });
            this.lastStatus = {
                lastRun: new Date(),
                success: false,
                lastPushedOrder: null,
                lastPushedTracking: null,
                totalPushedLastRun: pushedCount,
                message: err.message,
                error: err.message
            };
            if (onProgress) onProgress({ step: 'error', message: err.message, error: err.message, percent: 100 });
            return { success: false, pushedCount, skippedCount, failedCount, message: err.message };
        } finally {
            this.isPushing = false;
        }
    }

    /**
     * Enqueues order numbers for automatic real-time push ONLY when in interval mode and enabled.
     * When scheduleMode === 'daily_time' (Everyday 10:00 PM IST), batches wait cleanly for the daily run.
     */
    async enqueueOrderNos(orderNos = []) {
        this.pendingAuditCache = null;
        await this.ensureSettingsLoaded();
        if (!this.isBotEnabled || this.scheduleMode === 'daily_time') return;
        const cleanList = (Array.isArray(orderNos) ? orderNos : [orderNos])
            .map(n => String(n || '').trim().toUpperCase())
            .filter(Boolean);
        if (cleanList.length === 0) return;

        for (const no of cleanList) this.pendingQueue.add(no);
        if (process.env.VERCEL) {
            await this.processQueue().catch(err => console.warn('Tracking Push Bot queue warning:', err.message));
        } else if (!this.queueProcessing) {
            this.processQueue().catch(err => console.warn('Tracking Push Bot queue warning:', err.message));
        }
    }

    async processQueue() {
        if (this.queueProcessing) return;
        this.queueProcessing = true;
        try {
            while (this.pendingQueue.size > 0 && this.isBotEnabled) {
                const nextOrd = this.pendingQueue.values().next().value;
                this.pendingQueue.delete(nextOrd);
                try {
                    await this.pushSingleOrderByNo(nextOrd, { verifyAfterPush: false });
                } catch (err) {
                    console.warn(`⚠️ Auto tracking push failed for ${nextOrd}:`, err.message);
                    logger.trackingBot('WARN', `Tracking Push Bot auto-push failed for ${nextOrd}: ${err.message}`, { orderNo: nextOrd });
                }
            }
        } finally {
            this.queueProcessing = false;
        }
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

    /**
     * Loads persisted enabled/paused state, schedule mode & daily time from bot_settings.
     */
    async loadSettingsFromDb() {
        try {
            const settings = await loadBotSettings([
                SETTING_KEY_ENABLED,
                SETTING_KEY_INTERVAL,
                SETTING_KEY_SCHEDULE_MODE,
                SETTING_KEY_DAILY_TIME
            ]);
            if (settings[SETTING_KEY_ENABLED] !== undefined) {
                this.isBotEnabled = (settings[SETTING_KEY_ENABLED] === 'true' || settings[SETTING_KEY_ENABLED] === '1');
            } else {
                this.isBotEnabled = true;
                await saveBotSetting(SETTING_KEY_ENABLED, 'true').catch(() => {});
            }
            if (settings[SETTING_KEY_INTERVAL] !== undefined) {
                const parsed = parseInt(settings[SETTING_KEY_INTERVAL], 10);
                if (!isNaN(parsed) && parsed >= 1 && parsed <= 1440) {
                    this.syncIntervalMinutes = parsed;
                }
            }
            if (settings[SETTING_KEY_SCHEDULE_MODE] === 'interval' || settings[SETTING_KEY_SCHEDULE_MODE] === 'daily_time') {
                this.scheduleMode = settings[SETTING_KEY_SCHEDULE_MODE];
            } else {
                this.scheduleMode = 'daily_time';
                await saveBotSetting(SETTING_KEY_SCHEDULE_MODE, 'daily_time').catch(() => {});
            }
            if (settings[SETTING_KEY_DAILY_TIME] !== undefined) {
                this.dailyTimeIst = normalizeDailyTimeHHMM(settings[SETTING_KEY_DAILY_TIME]);
            } else {
                this.dailyTimeIst = '22:00';
                await saveBotSetting(SETTING_KEY_DAILY_TIME, '22:00').catch(() => {});
            }

            if (this.isBotEnabled && !this.lastStatus.lastRun) {
                this.lastStatus.message = this.scheduleMode === 'daily_time'
                    ? `Scheduled daily at ${formatDailyTimeLabel(this.dailyTimeIst)}`
                    : `Scheduled every ${this.syncIntervalMinutes} mins`;
            }
            this.settingsLoaded = true;
            console.log(`🤖 [Avira Tracking Push Bot] State loaded: ${this.isBotEnabled ? (this.scheduleMode === 'daily_time' ? `ACTIVE (Daily ${formatDailyTimeLabel(this.dailyTimeIst)})` : `ACTIVE (Auto-Push + ${this.syncIntervalMinutes}m)`) : 'PAUSED (Manual Only)'}`);
        } catch (e) {
            console.warn('⚠️ Tracking Push Bot settings load warning:', e.message);
            this.settingsLoaded = true;
        }
    }

    restartIntervalTimer() {
        if (this.intervalHandle) {
            clearInterval(this.intervalHandle);
            this.intervalHandle = null;
        }
        if (this.dailyTimeoutHandle) {
            clearTimeout(this.dailyTimeoutHandle);
            this.dailyTimeoutHandle = null;
        }

        if (!this.isBotEnabled) {
            this.nextRunAt = null;
            return;
        }

        if (this.scheduleMode === 'daily_time') {
            const nextIso = computeNextDailyRunIso(this.dailyTimeIst, Date.now());
            this.nextRunAt = nextIso;
            const delayMs = Math.max(1000, new Date(nextIso).getTime() - Date.now());
            this.dailyTimeoutHandle = setTimeout(() => {
                this.dailyTimeoutHandle = null;
                if (!this.isBotEnabled || this.scheduleMode !== 'daily_time') return;
                logger.trackingBot('INFO', `Daily ${formatDailyTimeLabel(this.dailyTimeIst)} trigger: pushing missing tracking numbers to Avira Global...`);
                this.pushAllMissingToAvira({ onlyMissingOnAvira: true })
                    .catch((err) => {
                        console.warn('Tracking Push Bot daily sweep warning:', err.message);
                    })
                    .finally(() => {
                        if (this.isBotEnabled) {
                            this.restartIntervalTimer();
                        }
                    });
            }, delayMs);
            return;
        }

        const intervalMs = Math.max(1, this.syncIntervalMinutes) * 60 * 1000;
        this.nextRunAt = new Date(Date.now() + intervalMs).toISOString();

        this.intervalHandle = setInterval(() => {
            if (!this.isBotEnabled || this.scheduleMode !== 'interval') {
                return;
            }
            this.nextRunAt = new Date(Date.now() + intervalMs).toISOString();
            this.pushAllMissingToAvira({ onlyMissingOnAvira: true }).catch((err) => {
                console.warn('Tracking Push Bot scheduled sweep warning:', err.message);
            });
        }, intervalMs);
    }

    async startBackgroundBot() {
        await this.ensureSettingsLoaded();
        this.restartIntervalTimer();
    }

    stopBackgroundBot() {
        if (this.intervalHandle) {
            clearInterval(this.intervalHandle);
            this.intervalHandle = null;
        }
        if (this.dailyTimeoutHandle) {
            clearTimeout(this.dailyTimeoutHandle);
            this.dailyTimeoutHandle = null;
        }
        this.nextRunAt = null;
    }

    async setDailySchedule(rawHHMM) {
        await this.ensureSettingsLoaded();
        const clean = normalizeDailyTimeHHMM(rawHHMM);
        this.scheduleMode = 'daily_time';
        this.dailyTimeIst = clean;
        try {
            await Promise.all([
                saveBotSetting(SETTING_KEY_SCHEDULE_MODE, 'daily_time'),
                saveBotSetting(SETTING_KEY_DAILY_TIME, clean)
            ]);
        } catch (e) {
            console.warn('Could not persist tracking bot daily time:', e.message);
        }

        this.restartIntervalTimer();

        const label = formatDailyTimeLabel(clean);
        const msg = `Tracking Update Bot schedule set to daily at ${label}.`;
        this.lastStatus.message = msg;
        logger.trackingBot('INFO', msg, { scheduleMode: this.scheduleMode, dailyTimeIst: clean, isBotEnabled: this.isBotEnabled });

        return {
            success: true,
            scheduleMode: this.scheduleMode,
            dailyTimeIst: clean,
            dailyTimeLabel: label,
            isBotEnabled: this.isBotEnabled,
            nextRun: this.nextRunAt,
            message: msg
        };
    }

    async setIntervalMinutes(minutes) {
        await this.ensureSettingsLoaded();
        const parsed = parseInt(minutes, 10);
        if (isNaN(parsed) || parsed < 1 || parsed > 1440) {
            throw new Error('Timing interval must be between 1 and 1440 minutes.');
        }

        this.scheduleMode = 'interval';
        this.syncIntervalMinutes = parsed;
        try {
            await Promise.all([
                saveBotSetting(SETTING_KEY_SCHEDULE_MODE, 'interval'),
                saveBotSetting(SETTING_KEY_INTERVAL, parsed.toString())
            ]);
        } catch (e) {
            console.warn('Could not persist tracking bot interval:', e.message);
        }

        this.restartIntervalTimer();

        const msg = `Tracking Update Bot timing updated to every ${this.syncIntervalMinutes} minutes.`;
        this.lastStatus.message = msg;
        logger.trackingBot('INFO', msg, { scheduleMode: 'interval', intervalMinutes: this.syncIntervalMinutes, isBotEnabled: this.isBotEnabled });

        return {
            success: true,
            scheduleMode: this.scheduleMode,
            dailyTimeIst: this.dailyTimeIst,
            dailyTimeLabel: formatDailyTimeLabel(this.dailyTimeIst),
            syncIntervalMinutes: this.syncIntervalMinutes,
            isBotEnabled: this.isBotEnabled,
            nextRun: this.nextRunAt,
            message: msg
        };
    }

    async setBotState(enabled) {
        await this.ensureSettingsLoaded();
        this.isBotEnabled = Boolean(enabled);
        this.settingsLoaded = true;
        try {
            await saveBotSetting(SETTING_KEY_ENABLED, this.isBotEnabled.toString());
        } catch (e) {
            console.warn('Could not persist tracking bot state:', e.message);
        }

        this.restartIntervalTimer();

        const scheduleDesc = this.scheduleMode === 'daily_time'
            ? `daily at ${formatDailyTimeLabel(this.dailyTimeIst)}`
            : `every ${this.syncIntervalMinutes}m`;
        const msg = this.isBotEnabled
            ? `Avira Tracking Push Bot is now ACTIVE (${scheduleDesc}).`
            : 'Avira Tracking Push Bot is now PAUSED.';
        logger.trackingBot('INFO', msg, { isBotEnabled: this.isBotEnabled, scheduleMode: this.scheduleMode, dailyTimeIst: this.dailyTimeIst });
        this.lastStatus.message = msg;

        return {
            success: true,
            isBotEnabled: this.isBotEnabled,
            scheduleMode: this.scheduleMode,
            dailyTimeIst: this.dailyTimeIst,
            dailyTimeLabel: formatDailyTimeLabel(this.dailyTimeIst),
            syncIntervalMinutes: this.syncIntervalMinutes,
            nextRun: this.nextRunAt,
            message: msg
        };
    }

    async getStatus({ includeLiveAudit = true, forceRefresh = false } = {}) {
        await this.ensureSettingsLoaded();
        if (this.isBotEnabled && this.scheduleMode === 'daily_time' && !this.nextRunAt) {
            this.nextRunAt = computeNextDailyRunIso(this.dailyTimeIst, Date.now());
        }

        const [statsRes, audit] = await Promise.all([
            pool.query(`
                SELECT
                    COUNT(*) FILTER (WHERE COALESCE(UPPER(TRIM(dispatch_status)), 'PENDING') IN ('DISPATCHED', 'REDISPATCHED', 'SHOPPY', 'RETURNED') AND tracking_no IS NOT NULL AND TRIM(tracking_no) != '')::int AS push_eligible,
                    COUNT(*) FILTER (WHERE UPPER(TRIM(COALESCE(avg_status, ''))) IN ('SHIPPED', 'DELIVERED', 'RETURNED'))::int AS synced_avira
                FROM orders_master
            `).catch(() => ({ rows: [{ push_eligible: 0, synced_avira: 0 }] })),
            includeLiveAudit
                ? (this.isPushing && !forceRefresh && this.pendingAuditCache
                    ? Promise.resolve(this.pendingAuditCache)
                    : this.refreshPendingAudit({ forceRefresh }))
                : Promise.resolve(this.pendingAuditCache || {
                    pendingAviraCount: 0,
                    pendingOrders: [],
                    alreadyMatchedCount: null,
                    auditSource: 'skipped',
                    auditCheckedAt: null
                })
        ]);

        const row = statsRes.rows[0] || { push_eligible: 0, synced_avira: 0 };
        const syncedCount = audit.alreadyMatchedCount !== null && audit.alreadyMatchedCount !== undefined
            ? audit.alreadyMatchedCount
            : (row.synced_avira || 0);

        return {
            ...this.lastStatus,
            isBotEnabled: this.isBotEnabled,
            isPushing: this.isPushing,
            isRunning: this.isPushing,
            queuedCount: this.pendingQueue.size,
            scheduleMode: this.scheduleMode,
            dailyTimeIst: this.dailyTimeIst,
            dailyTimeLabel: formatDailyTimeLabel(this.dailyTimeIst),
            syncIntervalMinutes: this.syncIntervalMinutes,
            nextRun: this.isBotEnabled ? this.nextRunAt : null,
            lastDurationMs: this.lastDurationMs,
            pushEligibleCount: row.push_eligible || 0,
            syncedAviraCount: syncedCount,
            pendingAviraCount: audit.pendingAviraCount ?? 0,
            pendingOrders: Array.isArray(audit.pendingOrders) ? audit.pendingOrders : [],
            alreadyMatchedCount: audit.alreadyMatchedCount ?? null,
            auditSource: audit.auditSource || 'avira_live',
            auditCheckedAt: audit.auditCheckedAt || null
        };
    }
}

const avgTrackingPushBot = new AviraTrackingPushBot();
avgTrackingPushBot._scheduleHelpers = { normalizeDailyTimeHHMM, formatDailyTimeLabel, computeNextDailyRunIso };
avgTrackingPushBot._resolvePushPayloadForOrder = resolvePushPayloadForOrder;
avgTrackingPushBot._parseOrderFormsFromHtml = parseOrderFormsFromHtml;
module.exports = avgTrackingPushBot;
