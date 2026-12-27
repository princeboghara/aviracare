/**
 * 📮 AviraCare India Post Customer Self-Service Bot (v2 — Direct Portal Crypto API)
 * Uses direct authenticated HTTPS calls to:
 *   https://app.indiapost.gov.in/customer-selfservice
 *
 * Security & Flow:
 * 1. Fetches Form Handshake (/api/security/handshake?mode=form) & HMAC-SHA256 signs Server Actions.
 * 2. Encrypts Customer ID & Password with RSA-OAEP (SHA-256) using live publicKeyPem.
 * 3. Authenticates via customerLoginAction -> stores HttpOnly csv2.session cookie + reads live Bulk Contract Wallet.
 * 4. Tracks batches (up to 100/request) via trackBulkAction and updates PostgreSQL:
 *    - main_database (delivery_status, delivery_date, booked_date, destination, last_sync_time)
 *    - order_trackings (delivery_status, destination, updated_at)
 *    - orders_master (india_post_status, india_post_event, india_post_destination, india_post_booked_date, india_post_delivery_date, india_post_synced_at)
 */

const crypto = require('crypto');
const http = require('http');
const https = require('https');
const tls = require('tls');
const zlib = require('zlib');
const db = require('../db');
const pool = db.pool || db;
const logger = require('./logger');
const { loadBotSettings, saveBotSetting } = require('./bot_settings');
const {
    normalizeDailyTimeHHMM,
    formatMultiDailyLabel,
    computeNextMultiDailyRunIso
} = require('./schedule_helpers');

const BASE_URL = 'https://app.indiapost.gov.in/customer-selfservice';
const ORIGIN = 'https://app.indiapost.gov.in';
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const SETTING_KEY_ENABLED = 'is_india_post_bot_enabled';
const SETTING_KEY_INTERVAL = 'india_post_bot_interval_minutes';
const SETTING_KEY_SCHEDULE_MODE = 'india_post_bot_schedule_mode';
const SETTING_KEY_DAILY_TIME_1 = 'india_post_bot_daily_time_1';
const SETTING_KEY_DAILY_TIME_2 = 'india_post_bot_daily_time_2';

const DEFAULT_ACTIONS = {
    getSecurityContext: '0023d54da8c0ae2a18653e296900a32f4a1c035407',
    customerLoginAction: '40dc907c7ae274564f481e9f25c9d8182f506ac68d',
    walletSummary: '007607902802962db42117c260d8bff7d7df1b90b7',
    trackBulkAction: '40a117c5a941f1c0c8ed7bcb490d0d1fb95641ce13',
    trackAction: '407e9f5ecd689e17b241786d1ce11dd012a65ddd6c'
};

function decodeResponseBuffer(buf, encoding) {
    if (!buf || buf.length === 0) return '';
    const enc = String(encoding || '').toLowerCase().trim();
    try {
        if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buf).toString('utf8');
        if (enc === 'deflate') return zlib.inflateSync(buf).toString('utf8');
        if (enc === 'br') return zlib.brotliDecompressSync(buf).toString('utf8');
    } catch (_) {}
    return buf.toString('utf8');
}

function buildCompatResponse(statusCode, statusMessage, rawHeaders, bodyBuffer) {
    const normalized = new Map();
    const setCookies = [];
    for (const [k, v] of Object.entries(rawHeaders || {})) {
        const lower = k.toLowerCase();
        if (lower === 'set-cookie') {
            if (Array.isArray(v)) setCookies.push(...v);
            else if (v) setCookies.push(String(v));
        }
        normalized.set(lower, Array.isArray(v) ? v.join(', ') : String(v ?? ''));
    }
    const textStr = decodeResponseBuffer(bodyBuffer, normalized.get('content-encoding'));
    return {
        ok: statusCode >= 200 && statusCode < 300,
        status: statusCode,
        statusText: statusMessage || '',
        headers: {
            get(name) {
                return normalized.get(String(name || '').toLowerCase()) ?? null;
            },
            getSetCookie() {
                return [...setCookies];
            }
        },
        async text() {
            return textStr;
        },
        async json() {
            return JSON.parse(textStr);
        }
    };
}

function prepareHttpsRequestArgs(options = {}, extraHeaders = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    const headers = { ...(options.headers || {}), ...extraHeaders };
    if (!headers['Accept-Encoding'] && !headers['accept-encoding']) {
        headers['Accept-Encoding'] = 'gzip, deflate, br';
    }
    let bodyBuf = null;
    if (options.body !== undefined && options.body !== null) {
        bodyBuf = Buffer.isBuffer(options.body) ? options.body : Buffer.from(String(options.body), 'utf8');
        if (!headers['Content-Length'] && !headers['content-length']) {
            headers['Content-Length'] = String(bodyBuf.length);
        }
    }
    return { method, headers, bodyBuf };
}

function httpsDirectRequest(targetUrl, options = {}, timeoutMs = 12000, _redirectsLeft = 3) {
    return new Promise((resolve, reject) => {
        const u = new URL(targetUrl);
        const { method, headers, bodyBuf } = prepareHttpsRequestArgs(options);

        const req = https.request({
            hostname: u.hostname,
            port: u.port ? Number(u.port) : 443,
            path: `${u.pathname}${u.search}`,
            method,
            headers,
            family: 4,
            agent: false,
            timeout: timeoutMs
        }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && method === 'GET' && _redirectsLeft > 0) {
                res.resume();
                const nextUrl = new URL(res.headers.location, targetUrl).toString();
                return httpsDirectRequest(nextUrl, options, timeoutMs, _redirectsLeft - 1).then(resolve, reject);
            }
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve(buildCompatResponse(res.statusCode || 0, res.statusMessage, res.headers, Buffer.concat(chunks))));
            res.on('error', reject);
        });

        req.on('timeout', () => {
            const err = new Error(`India Post HTTPS request timed out after ${timeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            req.destroy(err);
        });
        req.on('error', reject);
        if (bodyBuf) req.write(bodyBuf);
        req.end();
    });
}

function httpsViaConnectProxy(targetUrl, options = {}, proxyUrlStr, timeoutMs = 15000, _redirectsLeft = 3) {
    return new Promise((resolve, reject) => {
        const target = new URL(targetUrl);
        const proxy = new URL(proxyUrlStr);
        if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
            return reject(new Error(`Unsupported INDIA_POST_PROXY_URL protocol "${proxy.protocol}". Use http:// or https://.`));
        }

        const targetHost = target.hostname;
        const targetPort = target.port ? Number(target.port) : 443;
        const proxyHeaders = {
            Host: `${targetHost}:${targetPort}`,
            'User-Agent': DEFAULT_UA
        };
        if (proxy.username || proxy.password) {
            const auth = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64');
            proxyHeaders['Proxy-Authorization'] = `Basic ${auth}`;
        }

        const proxyClient = proxy.protocol === 'https:' ? https : http;
        let settled = false;
        const fail = (err) => {
            if (!settled) {
                settled = true;
                reject(err);
            }
        };

        const connectReq = proxyClient.request({
            hostname: proxy.hostname,
            port: proxy.port ? Number(proxy.port) : (proxy.protocol === 'https:' ? 443 : 80),
            method: 'CONNECT',
            path: `${targetHost}:${targetPort}`,
            headers: proxyHeaders,
            timeout: timeoutMs
        });

        connectReq.on('timeout', () => {
            const err = new Error(`Proxy CONNECT timed out after ${timeoutMs}ms`);
            err.code = 'ETIMEDOUT';
            connectReq.destroy(err);
        });
        connectReq.on('error', fail);

        connectReq.on('connect', (proxyRes, socket, head) => {
            if (proxyRes.statusCode !== 200) {
                socket.destroy();
                return fail(new Error(`INDIA_POST_PROXY_URL CONNECT rejected with HTTP ${proxyRes.statusCode}`));
            }
            if (head && head.length) {
                socket.unshift(head);
            }

            const agent = new https.Agent({ keepAlive: false });
            agent.createConnection = () => {
                const tlsSocket = tls.connect({ socket, servername: targetHost });
                tlsSocket.on('error', fail);
                return tlsSocket;
            };

            const { method, headers: reqHeaders, bodyBuf } = prepareHttpsRequestArgs(options, {
                Host: target.host,
                Connection: 'close'
            });

            const req = https.request({
                hostname: targetHost,
                port: targetPort,
                path: `${target.pathname}${target.search}`,
                method,
                headers: reqHeaders,
                agent,
                timeout: timeoutMs
            }, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && method === 'GET' && _redirectsLeft > 0) {
                    res.resume();
                    settled = true;
                    const nextUrl = new URL(res.headers.location, targetUrl).toString();
                    return httpsViaConnectProxy(nextUrl, options, proxyUrlStr, timeoutMs, _redirectsLeft - 1).then(resolve, reject);
                }
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => {
                    if (!settled) {
                        settled = true;
                        resolve(buildCompatResponse(res.statusCode || 0, res.statusMessage, res.headers, Buffer.concat(chunks)));
                    }
                });
                res.on('error', fail);
            });

            req.on('timeout', () => {
                const err = new Error(`Tunneled HTTPS request timed out after ${timeoutMs}ms`);
                err.code = 'ETIMEDOUT';
                req.destroy(err);
            });
            req.on('error', fail);
            if (bodyBuf) req.write(bodyBuf);
            req.end();
        });

        connectReq.end();
    });
}

function enrichFetchError(err, url) {
    if (!err) return new Error(`Unknown network error contacting ${url}`);
    const details = [];
    let causeCode = err.code || null;
    let cur = err;
    for (let depth = 0; depth < 4 && cur; depth++) {
        if (cur.code && !causeCode) causeCode = cur.code;
        const parts = [];
        if (cur.code) parts.push(cur.code);
        if (cur.message && cur.message !== 'fetch failed') parts.push(cur.message);
        if (cur.address) parts.push(`${cur.address}${cur.port ? ':' + cur.port : ''}`);
        if (parts.length) details.push(parts.join(' '));
        cur = cur.cause;
    }

    const region = process.env.VERCEL_REGION || (process.env.VERCEL ? 'vercel' : 'local');
    const uniqueDetail = [...new Set(details.filter(Boolean))].join(' | ');
    let msg = uniqueDetail
        ? `${err.message || 'fetch failed'} [${uniqueDetail}] (region: ${region})`
        : `${err.message || 'fetch failed'} (region: ${region})`;

    const isBlockedOrTimeout = /TIMEOUT|TIMEDOUT|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET/i.test(msg);
    if (process.env.VERCEL && isBlockedOrTimeout) {
        msg += ' — India Post portal (app.indiapost.gov.in) blocks non-Indian or cloud datacenter IPs; deploy in Vercel region bom1 (Mumbai) or set INDIA_POST_PROXY_URL.';
    }

    const enriched = new Error(msg);
    enriched.cause = err;
    enriched.causeCode = causeCode;
    return enriched;
}

const DELIVERED_RECHECK_DAYS = 7;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatIndiaPostDate(raw) {
    const str = String(raw || '').trim();
    if (!str || str === '—' || str === '-' || str.startsWith('01/01/1') || str.startsWith('01/01/0001') || str.startsWith('01 Jan 1')) {
        return null;
    }
    const ddmmyyyy = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (ddmmyyyy) {
        const day = parseInt(ddmmyyyy[1], 10);
        const mo = parseInt(ddmmyyyy[2], 10);
        const yr = parseInt(ddmmyyyy[3], 10);
        if (yr >= 2000 && mo >= 1 && mo <= 12 && day >= 1 && day <= 31) {
            return `${String(day).padStart(2, '0')} ${MONTHS[mo - 1]} ${yr}`;
        }
        return null;
    }
    const yyyymmdd = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    if (yyyymmdd) {
        const yr = parseInt(yyyymmdd[1], 10);
        const mo = parseInt(yyyymmdd[2], 10);
        const day = parseInt(yyyymmdd[3], 10);
        if (yr >= 2000 && mo >= 1 && mo <= 12 && day >= 1 && day <= 31) {
            return `${String(day).padStart(2, '0')} ${MONTHS[mo - 1]} ${yr}`;
        }
        return null;
    }
    return null;
}

function normalizeIndiaPostJourney(journey) {
    const tracking = String(journey?.articleNumber || '').trim().toUpperCase();
    const rawType = String(journey?.type || '').trim();
    const rawBooked = String(journey?.bookedOn || '').trim();
    const events = Array.isArray(journey?.events) ? journey.events : [];
    const latestEvent = events[0] || null;

    const isPlaceholder = (
        (!rawBooked || rawBooked.startsWith('01/01/1') || rawBooked.startsWith('01/01/0001'))
        && events.length === 0
        && (rawType === '' || rawType === 'Article')
    );

    if (isPlaceholder) {
        return {
            tracking,
            isPlaceholder: true,
            status: 'Pending',
            destination: '',
            bookedDate: null,
            deliveryDate: null,
            eventText: 'Pending Drop-off / Awaiting First Scan',
            events: []
        };
    }

    const rawStatus = String(journey?.status || '').trim();
    const evStatus = String(latestEvent?.status || '').trim();
    const evNote = String(latestEvent?.note || '').trim();
    const evOffice = String(latestEvent?.office || '').trim();
    const evDate = String(latestEvent?.date || '').trim();
    const evCombined = `${evStatus} ${evNote}`.toLowerCase().trim();
    const combined = `${rawStatus} ${evStatus} ${evNote}`.toLowerCase();

    let status = 'In Transit';
    if (/return|rto/.test(combined)) {
        status = 'Returned';
    } else if (evCombined && /undeliver|non.?deliver|not deliver|redirect|missent|refused|unclaimed|insufficient|door lock|on hold|\bhold\b|no such person|left without|recall/.test(evCombined)) {
        status = /hold/.test(evCombined) ? 'On Hold' : 'In Transit';
    } else if (/out for delivery/.test(evCombined)) {
        status = 'Out for Delivery';
    } else if (/\bdelivered\b/.test(combined) && !/non.?deliver|undeliver|not deliver/.test(combined)) {
        status = 'Delivered';
    } else if (/out for delivery/.test(combined)) {
        status = 'Out for Delivery';
    } else if (rawStatus.toLowerCase() === 'dispatched' || evStatus.toLowerCase() === 'dispatched') {
        status = 'Item Dispatched';
    } else if (/hold/.test(combined)) {
        status = 'On Hold';
    } else if (rawStatus) {
        status = rawStatus;
    }

    const bookedDate = formatIndiaPostDate(rawBooked);
    const deliveredEvent = events.find((ev) => {
        const txt = `${ev?.status || ''} ${ev?.note || ''}`.toLowerCase();
        return /\bdelivered\b/.test(txt) && !/non.?deliver|undeliver|not deliver|return|rto/.test(txt);
    });
    const deliveryDate = status === 'Delivered'
        ? (formatIndiaPostDate(deliveredEvent?.date) || formatIndiaPostDate(evDate) || formatIndiaPostDate(journey?.expected))
        : null;

    const rawTo = String(journey?.to || '').trim();
    const destination = (rawTo && rawTo !== '—' && rawTo !== '-') ? rawTo : '';
    const eventText = latestEvent
        ? [evStatus || rawStatus, evOffice, evDate].filter(Boolean).join(' · ')
        : (rawStatus || 'In Transit');

    return {
        tracking,
        isPlaceholder: false,
        status,
        destination,
        bookedDate,
        deliveryDate,
        eventText,
        events
    };
}

class IndiaPostPortalBot {
    constructor() {
        this.customerId = (process.env.INDIA_POST_CUSTOMER_ID || '1613309268').trim();
        this.password = process.env.INDIA_POST_PASSWORD || 'Avira@156951';
        this.actionIds = { ...DEFAULT_ACTIONS };

        this.cookies = new Map();
        this.handshake = null;
        this.clockSkewMs = 0;
        this.sessionReadyAt = 0;

        this.isBotEnabled = true;
        this.scheduleMode = 'interval';
        this.dailyTime1Ist = '10:00';
        this.dailyTime2Ist = '20:00';
        this.syncIntervalMinutes = parseInt(process.env.INDIA_POST_BOT_INTERVAL_MINUTES || '60', 10) || 60;
        this.isSyncing = false;
        this.intervalHandle = null;
        this.dailyTimeoutHandle = null;
        this.nextRunAt = null;
        this.lastDurationMs = null;
        this.settingsLoaded = false;
        this.settingsLoadPromise = null;
        this.schemaEnsured = false;

        this.accountName = 'AVIRA LIFE CARE BOGHARA';
        this.walletBalance = '—';
        this.contractCount = 0;

        this.lastStatus = {
            lastRun: null,
            success: true,
            currentStep: 'Idle',
            progressPercent: 0,
            totalArticles: 0,
            syncedArticles: 0,
            updatedRecords: 0,
            message: 'Scheduled every 60 mins',
            error: null,
            lastSummary: null
        };
    }

    async ensureIndiaPostSchema() {
        if (this.schemaEnsured) return;
        await db.ensureOrdersV2Schema();
        await pool.query(`
            ALTER TABLE orders_master
                ADD COLUMN IF NOT EXISTS india_post_status VARCHAR(80),
                ADD COLUMN IF NOT EXISTS india_post_event TEXT,
                ADD COLUMN IF NOT EXISTS india_post_destination VARCHAR(150),
                ADD COLUMN IF NOT EXISTS india_post_booked_date VARCHAR(40),
                ADD COLUMN IF NOT EXISTS india_post_delivery_date VARCHAR(40),
                ADD COLUMN IF NOT EXISTS india_post_synced_at TIMESTAMP;
        `);
        this.schemaEnsured = true;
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
            const settings = await loadBotSettings([
                SETTING_KEY_ENABLED,
                SETTING_KEY_INTERVAL,
                SETTING_KEY_SCHEDULE_MODE,
                SETTING_KEY_DAILY_TIME_1,
                SETTING_KEY_DAILY_TIME_2
            ]);
            if (settings[SETTING_KEY_ENABLED] !== undefined) {
                this.isBotEnabled = settings[SETTING_KEY_ENABLED] === 'true' || settings[SETTING_KEY_ENABLED] === '1';
            } else {
                this.isBotEnabled = true;
            }
            if (settings[SETTING_KEY_SCHEDULE_MODE] === 'twice_daily' || settings[SETTING_KEY_SCHEDULE_MODE] === 'interval') {
                this.scheduleMode = settings[SETTING_KEY_SCHEDULE_MODE];
            } else {
                this.scheduleMode = 'interval';
            }
            if (settings[SETTING_KEY_DAILY_TIME_1] !== undefined) {
                this.dailyTime1Ist = normalizeDailyTimeHHMM(settings[SETTING_KEY_DAILY_TIME_1], '10:00');
            }
            if (settings[SETTING_KEY_DAILY_TIME_2] !== undefined) {
                this.dailyTime2Ist = normalizeDailyTimeHHMM(settings[SETTING_KEY_DAILY_TIME_2], '20:00');
            }
            if (settings[SETTING_KEY_INTERVAL] !== undefined) {
                const parsed = parseInt(settings[SETTING_KEY_INTERVAL], 10);
                if (!isNaN(parsed) && parsed >= 1 && parsed <= 1440) {
                    this.syncIntervalMinutes = parsed;
                }
            }
            if (!this.lastStatus.lastRun) {
                if (!this.isBotEnabled) {
                    this.lastStatus.message = 'Paused (Manual Only)';
                } else if (this.scheduleMode === 'twice_daily') {
                    this.lastStatus.message = `Twice daily at ${formatMultiDailyLabel([this.dailyTime1Ist, this.dailyTime2Ist])}`;
                } else {
                    this.lastStatus.message = `Scheduled every ${this.syncIntervalMinutes} mins`;
                }
            }
        } catch (e) {
            console.warn('⚠️ India Post Bot settings load warning:', e.message);
        }
    }

    absorbCookies(headers) {
        const setCookies = headers?.getSetCookie ? headers.getSetCookie() : [];
        for (const c of setCookies) {
            const part = String(c).split(';')[0];
            const idx = part.indexOf('=');
            if (idx > 0) {
                const k = part.slice(0, idx).trim();
                const v = part.slice(idx + 1).trim();
                if (v === '') this.cookies.delete(k);
                else this.cookies.set(k, v);
            }
        }
    }

    cookieHeader() {
        return Array.from(this.cookies.entries()).map(([k, v]) => `${k}=${v}`).join('; ');
    }

    async resilientFetch(url, options = {}, retries = (process.env.VERCEL ? 2 : 3)) {
        const proxyUrl = (process.env.INDIA_POST_PROXY_URL || '').trim();
        const timeoutMs = process.env.VERCEL ? 8000 : 12000;
        let lastErr = null;
        for (let i = 0; i < retries; i++) {
            try {
                if (proxyUrl) {
                    return await httpsViaConnectProxy(url, options, proxyUrl, timeoutMs + 4000);
                }
                try {
                    return await fetch(url, {
                        ...options,
                        signal: options.signal || AbortSignal.timeout(timeoutMs)
                    });
                } catch (fetchErr) {
                    // Fallback to direct IPv4 node:https if undici fetch fails (e.g. connect timeout / IPv6 / socket pool quirk)
                    lastErr = fetchErr;
                    return await httpsDirectRequest(url, options, timeoutMs);
                }
            } catch (err) {
                lastErr = err;
                if (i < retries - 1) {
                    const delay = 350 * (i + 1);
                    await new Promise(r => setTimeout(r, delay));
                }
            }
        }
        throw enrichFetchError(lastErr, url);
    }

    async ensureHandshake(force = false) {
        if (!force && this.handshake && (Date.now() - this.handshake.receivedAt) < (this.handshake.expiresInMs - 300000)) {
            return this.handshake;
        }
        const headers = { 'User-Agent': DEFAULT_UA };
        const cookieStr = this.cookieHeader();
        if (cookieStr) headers.Cookie = cookieStr;
        const res = await this.resilientFetch(`${BASE_URL}/api/security/handshake?mode=form`, {
            headers
        });
        this.absorbCookies(res.headers);
        if (!res.ok) {
            throw new Error(`India Post handshake failed (HTTP ${res.status})`);
        }
        const data = await res.json();
        if (Number.isFinite(data.serverTime)) {
            this.clockSkewMs = data.serverTime - Date.now();
        }
        this.handshake = {
            formToken: data.formToken,
            signingKey: data.signingKey,
            expiresInMs: Number.isFinite(data.expiresInMs) && data.expiresInMs > 0 ? data.expiresInMs : 1800000,
            receivedAt: Date.now()
        };
        return this.handshake;
    }

    signAction(actionId, bodyStr, hs) {
        const bodyHash = 'bytes:' + crypto.createHash('sha256').update(Buffer.from(bodyStr, 'utf8')).digest('base64');
        const ts = Date.now() + this.clockSkewMs;
        const nonce = crypto.randomBytes(16).toString('base64');
        const canonical = [ts, nonce, 'form-v1', 'server_action', actionId, bodyHash].join('.');
        const sig = crypto.createHmac('sha256', Buffer.from(hs.signingKey, 'base64')).update(canonical).digest('base64');
        return {
            'x-it2-signature': `form-v1.${ts}.${nonce}.${sig}`,
            'x-it2-form': hs.formToken
        };
    }

    async refreshActionIdsFromPortal() {
        for (const pagePath of ['/login', '/track']) {
            try {
                const htmlRes = await this.resilientFetch(`${BASE_URL}${pagePath}`, { headers: { 'User-Agent': DEFAULT_UA } });
                if (!htmlRes.ok) continue;
                const html = await htmlRes.text();
                const scripts = [...html.matchAll(/src="([^"]*\/_next\/static\/chunks\/[^"]+\.js)"/g)].map(m => m[1]);
                for (const s of scripts) {
                    const url = s.startsWith('http') ? s : `${ORIGIN}${s}`;
                    const jsRes = await this.resilientFetch(url, { headers: { 'User-Agent': DEFAULT_UA } });
                    if (!jsRes.ok) continue;
                    const js = await jsRes.text();
                    for (const match of js.matchAll(/createServerReference\)\("([0-9a-f]{40,44})"[^)]*"([^"]+)"\)/g)) {
                        const [, id, name] = match;
                        if (this.actionIds[name] !== undefined || ['getSecurityContext', 'customerLoginAction', 'trackBulkAction', 'trackAction'].includes(name)) {
                            this.actionIds[name] = id;
                        }
                    }
                }
            } catch (e) {}
        }
    }

    async callAction(pagePath, actionNameOrId, args = [], { retryOnStale = true } = {}) {
        const bodyStr = JSON.stringify(args);
        for (let attempt = 0; attempt < 2; attempt++) {
            const actionId = this.actionIds[actionNameOrId] || actionNameOrId;
            const hs = await this.ensureHandshake(attempt > 0);
            const secHeaders = this.signAction(actionId, bodyStr, hs);
            const cookieStr = this.cookieHeader();
            const headers = {
                'User-Agent': DEFAULT_UA,
                Accept: 'text/x-component',
                'Content-Type': 'text/plain;charset=UTF-8',
                'next-action': actionId,
                Referer: `${BASE_URL}${pagePath.split('?')[0]}`,
                Origin: ORIGIN,
                ...secHeaders
            };
            if (cookieStr) headers.Cookie = cookieStr;
            const res = await this.resilientFetch(`${BASE_URL}${pagePath}`, {
                method: 'POST',
                headers,
                body: bodyStr
            });
            this.absorbCookies(res.headers);

            if (res.status === 403 && res.headers.get('x-it2-rejected') && attempt === 0) {
                continue;
            }

            const txt = await res.text();
            if ((res.status === 404 || txt.includes('Server action not found')) && retryOnStale) {
                await this.refreshActionIdsFromPortal();
                return await this.callAction(pagePath, actionNameOrId, args, { retryOnStale: false });
            }

            if (!res.ok) {
                throw new Error(`India Post action [${actionNameOrId}] HTTP ${res.status}: ${txt.slice(0, 180)}`);
            }

            const line1 = txt.split('\n').find(l => l.startsWith('1:'));
            if (!line1) {
                if (retryOnStale) {
                    await this.refreshActionIdsFromPortal();
                    return await this.callAction(pagePath, actionNameOrId, args, { retryOnStale: false });
                }
                throw new Error(`Unexpected India Post RSC payload: ${txt.slice(0, 180)}`);
            }
            return JSON.parse(line1.slice(2));
        }
    }

    parseSessionAccountName() {
        try {
            const rawSession = this.cookies.get('csv2.session');
            if (!rawSession) return;
            const b64Part = rawSession.split('.')[0];
            const decoded = JSON.parse(Buffer.from(b64Part, 'base64').toString('utf8'));
            if (decoded?.name) this.accountName = String(decoded.name);
        } catch (e) {}
    }

    async ensureAuthenticated(forceFresh = false) {
        const SESSION_TTL_MS = 20 * 60 * 1000;
        if (!forceFresh && this.cookies.has('csv2.session') && (Date.now() - this.sessionReadyAt) < SESSION_TTL_MS) {
            return true;
        }

        if (forceFresh) {
            this.cookies.clear();
            this.handshake = null;
        }

        const ctx = await this.callAction('/login', 'getSecurityContext', []);
        if (!ctx?.publicKeyPem) {
            throw new Error('India Post security context missing publicKeyPem');
        }

        const encUserId = crypto.publicEncrypt(
            { key: ctx.publicKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
            Buffer.from(this.customerId, 'utf8')
        ).toString('base64');

        const encPassword = crypto.publicEncrypt(
            { key: ctx.publicKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
            Buffer.from(this.password, 'utf8')
        ).toString('base64');

        const loginRes = await this.callAction('/login', 'customerLoginAction', [{ encUserId, encPassword }]);
        if (!loginRes?.ok || !this.cookies.has('csv2.session')) {
            throw new Error(loginRes?.message || 'India Post login rejected credentials.');
        }

        this.sessionReadyAt = Date.now();
        this.parseSessionAccountName();

        // Fetch live Bulk Contract Wallet balance quietly
        try {
            const walletRes = await this.callAction('/home', 'walletSummary', []);
            if (walletRes?.ok && walletRes.totalAvailable !== undefined) {
                const amt = Number(walletRes.totalAvailable);
                this.walletBalance = Number.isFinite(amt)
                    ? `₹${amt.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                    : String(walletRes.totalAvailable);
                this.contractCount = Number(walletRes.contractCount || 0);
            }
        } catch (e) {}

        logger.indiaPostBot('INFO', `Authenticated on India Post Self-Service Portal (${this.accountName} · ID ${this.customerId}).`, {
            customerId: this.customerId,
            walletBalance: this.walletBalance,
            contractCount: this.contractCount
        });

        return true;
    }

    async trackSingleArticle(rawArticleNo, onProgress = null) {
        const clean = String(rawArticleNo || '').trim().toUpperCase();
        if (!/^[A-Z]{2}[0-9]{9}[A-Z]{2}$/.test(clean)) {
            throw new Error('Invalid India Post barcode format (e.g. CG245529650IN).');
        }
        const emit = (step, message, percent) => {
            if (typeof onProgress === 'function') {
                try { onProgress({ step, message, percent }); } catch (e) {}
            }
        };

        try {
            emit('auth', `Authenticating with India Post Customer Portal for ${clean}...`, 18);
            await this.ensureAuthenticated();

            emit('fetch', `Fetching live tracking status for ${clean} from India Post...`, 48);
            let res = await this.callAction('/track', 'trackAction', [{ articleNumber: clean }]);
            if (!res?.ok && res?.message?.toLowerCase().includes('unauthorized')) {
                emit('auth', `Session refreshed, re-authenticating for ${clean}...`, 55);
                await this.ensureAuthenticated(true);
                res = await this.callAction('/track', 'trackAction', [{ articleNumber: clean }]);
            }

            const normalized = res?.journey ? normalizeIndiaPostJourney(res.journey) : null;
            let aviraSync = null;
            if (normalized) {
                emit('db', `Updating PostgreSQL status "${normalized.status}" for ${clean}...`, 78);
                await this.persistTrackingUpdates([normalized]);
                if (normalized.status === 'Delivered') {
                    emit('avira', `${clean} is Delivered! Marking order DELIVERED on Avira Global...`, 92);
                    const avgTrackingBot = require('./avg_tracking_push_bot');
                    aviraSync = await avgTrackingBot.syncDeliveredOrdersToAviraByTracking([normalized.tracking]).catch((err) => ({
                        success: false,
                        error: err.message
                    }));
                }
            }

            const summaryText = normalized
                ? `${clean}: ${normalized.status}${normalized.destination ? ' · ' + normalized.destination : ''}${normalized.deliveryDate ? ' (Delivered ' + normalized.deliveryDate + ')' : ''} — ${normalized.eventText}`
                : (res?.message || `No journey found on India Post for ${clean}`);
            emit('complete', summaryText, 100);

            return {
                success: Boolean(res?.ok),
                message: summaryText,
                raw: res?.journey || null,
                normalized,
                aviraSync
            };
        } catch (err) {
            logger.indiaPostBot('ERROR', `India Post Single Track Failed (${clean}): ${err.message}`, {
                tracking: clean,
                error: err.message,
                causeCode: err.causeCode || err.cause?.code || null,
                region: process.env.VERCEL_REGION || (process.env.VERCEL ? 'vercel' : 'local')
            });
            throw err;
        }
    }

    async _trackRawBatch(cleanList) {
        await this.ensureAuthenticated();
        let res = await this.callAction('/track', 'trackBulkAction', [{ articles: cleanList }]);
        if (!res?.ok) {
            await this.ensureAuthenticated(true);
            res = await this.callAction('/track', 'trackBulkAction', [{ articles: cleanList }]);
        }
        return {
            journeys: Array.isArray(res?.journeys) ? res.journeys.map(normalizeIndiaPostJourney) : [],
            notFound: Array.isArray(res?.notFound) ? res.notFound : [],
            invalid: Array.isArray(res?.invalid) ? res.invalid : []
        };
    }

    async trackArticlesBatch(articleNos = [], _depth = 0) {
        const cleanList = [...new Set(
            (articleNos || []).map(a => String(a || '').trim().toUpperCase()).filter(a => /^[A-Z]{2}[0-9]{9}[A-Z]{2}$/.test(a))
        )];
        if (cleanList.length === 0) return { journeys: [], notFound: [], invalid: [] };

        const res = await this._trackRawBatch(cleanList);

        // If India Post drops an entire multi-item batch into `notFound`, binary-split & retry cleanly
        if (res.journeys.length === 0 && res.notFound.length > 5 && cleanList.length > 5 && _depth < 4) {
            const mid = Math.ceil(cleanList.length / 2);
            await new Promise(r => setTimeout(r, 250));
            const left = await this.trackArticlesBatch(cleanList.slice(0, mid), _depth + 1);
            await new Promise(r => setTimeout(r, 250));
            const right = await this.trackArticlesBatch(cleanList.slice(mid), _depth + 1);
            return {
                journeys: [...left.journeys, ...right.journeys],
                notFound: [...left.notFound, ...right.notFound],
                invalid: [...left.invalid, ...right.invalid]
            };
        }

        // Brief throttle retry if small batch returned all notFound due to transient portal rate-limit
        if (res.journeys.length === 0 && res.notFound.length === cleanList.length && cleanList.length <= 5 && _depth === 0) {
            await new Promise(r => setTimeout(r, 400));
            return await this._trackRawBatch(cleanList);
        }

        return res;
    }

    async persistTrackingUpdates(items = []) {
        if (!items || items.length === 0) return { updatedMain: 0, updatedOrdersMaster: 0 };
        await this.ensureIndiaPostSchema();

        const trackings = [];
        const statuses = [];
        const isPlaceholders = [];
        const destinations = [];
        const bookedDates = [];
        const deliveryDates = [];
        const eventTexts = [];

        for (const it of items) {
            if (!it?.tracking) continue;
            trackings.push(it.tracking);
            statuses.push(it.status || 'In Transit');
            isPlaceholders.push(Boolean(it.isPlaceholder));
            destinations.push(it.destination || '');
            bookedDates.push(it.bookedDate || '');
            deliveryDates.push(it.deliveryDate || '');
            eventTexts.push(it.eventText || '');
        }

        if (trackings.length === 0) return { updatedMain: 0, updatedOrdersMaster: 0 };

        // Detect newly returned transitions before updating orders_master
        const returnedTransitions = [];
        const returnedItems = items.filter((it) => it?.tracking && !it.isPlaceholder && it.status === 'Returned');
        if (returnedItems.length > 0) {
            const retBarcodes = [...new Set(returnedItems.map((it) => it.tracking))];
            try {
                const prevRes = await pool.query(`
                    SELECT DISTINCT ON (trk)
                        trk,
                        COALESCE(india_post_status, '') AS prev_status
                    FROM (
                        SELECT
                            UPPER(COALESCE(
                                NULLIF((regexp_match(tracking_no, '\\(([A-Za-z0-9]+)\\)'))[1], ''),
                                NULLIF(TRIM(tracking_no), '')
                            )) AS trk,
                            india_post_status,
                            id
                        FROM orders_master
                        WHERE tracking_no IS NOT NULL AND TRIM(tracking_no) != ''
                    ) s
                    WHERE trk = ANY($1::varchar[])
                    ORDER BY trk, id DESC
                `, [retBarcodes]);
                const prevMap = new Map(prevRes.rows.map((r) => [r.trk, String(r.prev_status || '').trim()]));

                const notifCheckRes = await pool.query(`
                    SELECT barcode FROM article_return_notifications WHERE barcode = ANY($1::varchar[])
                `, [retBarcodes]).catch(() => ({ rows: [] }));
                const existingNotifSet = new Set(notifCheckRes.rows.map((r) => String(r.barcode || '').trim().toUpperCase()));

                for (const it of returnedItems) {
                    const prevStatus = prevMap.get(it.tracking) || '';
                    const wasAlreadyReturned = /return|rto/i.test(prevStatus);
                    if (!wasAlreadyReturned || !existingNotifSet.has(it.tracking)) {
                        returnedTransitions.push({
                            tracking: it.tracking,
                            previousStatus: prevStatus || 'Pending',
                            destination: it.destination || '',
                            eventText: it.eventText || ''
                        });
                    }
                }
            } catch (retErr) {
                console.warn('Return transition pre-check warning:', retErr.message);
            }
        }

        const mbRes = await pool.query(`
            UPDATE main_database AS mb
            SET
                delivery_status = CASE
                    WHEN u.is_placeholder THEN COALESCE(NULLIF(NULLIF(TRIM(mb.delivery_status), ''), 'Pending'), 'Pending')
                    ELSE u.status
                END,
                destination = COALESCE(NULLIF(u.destination, ''), mb.destination),
                booked_date = COALESCE(NULLIF(u.booked_date, ''), mb.booked_date),
                delivery_date = CASE
                    WHEN u.status = 'Delivered' THEN COALESCE(NULLIF(u.delivery_date, ''), NULLIF(mb.delivery_date, ''), TO_CHAR((NOW() AT TIME ZONE 'Asia/Kolkata')::date, 'DD Mon YYYY'))
                    WHEN NOT u.is_placeholder THEN ''
                    ELSE mb.delivery_date
                END,
                last_sync_time = NOW()
            FROM unnest(
                $1::varchar[], $2::varchar[], $3::boolean[], $4::varchar[], $5::varchar[], $6::varchar[]
            ) AS u(tracking, status, is_placeholder, destination, booked_date, delivery_date)
            WHERE UPPER(TRIM(mb.tracking)) = u.tracking
            RETURNING mb.sr_no
        `, [trackings, statuses, isPlaceholders, destinations, bookedDates, deliveryDates]);

        await pool.query(`
            UPDATE order_trackings AS ot
            SET
                delivery_status = CASE
                    WHEN u.is_placeholder THEN COALESCE(NULLIF(NULLIF(TRIM(ot.delivery_status), ''), 'Pending'), 'Pending')
                    ELSE u.status
                END,
                destination = COALESCE(NULLIF(u.destination, ''), ot.destination),
                updated_at = NOW()
            FROM unnest(
                $1::varchar[], $2::varchar[], $3::boolean[], $4::varchar[]
            ) AS u(tracking, status, is_placeholder, destination)
            WHERE UPPER(TRIM(ot.tracking_no)) = u.tracking
        `, [trackings, statuses, isPlaceholders, destinations]).catch(() => {});

        const omRes = await pool.query(`
            UPDATE orders_master AS om
            SET
                india_post_status = CASE
                    WHEN u.is_placeholder THEN COALESCE(NULLIF(TRIM(om.india_post_status), ''), 'Pending')
                    ELSE u.status
                END,
                india_post_event = COALESCE(NULLIF(u.event_text, ''), om.india_post_event),
                india_post_destination = COALESCE(NULLIF(u.destination, ''), om.india_post_destination),
                india_post_booked_date = COALESCE(NULLIF(u.booked_date, ''), om.india_post_booked_date),
                india_post_delivery_date = CASE
                    WHEN u.status = 'Delivered' THEN COALESCE(NULLIF(u.delivery_date, ''), NULLIF(om.india_post_delivery_date, ''), TO_CHAR((NOW() AT TIME ZONE 'Asia/Kolkata')::date, 'DD Mon YYYY'))
                    WHEN NOT u.is_placeholder THEN NULL
                    ELSE om.india_post_delivery_date
                END,
                india_post_synced_at = NOW()
            FROM unnest(
                $1::varchar[], $2::varchar[], $3::boolean[], $4::varchar[], $5::varchar[], $6::varchar[], $7::text[]
            ) AS u(tracking, status, is_placeholder, destination, booked_date, delivery_date, event_text)
            WHERE UPPER(TRIM(COALESCE(om.tracking_no, ''))) = u.tracking
               OR (UPPER(COALESCE(om.tracking_no, '')) LIKE 'WITH%' AND UPPER(COALESCE((regexp_match(om.tracking_no, '\\(([A-Za-z0-9]+)\\)'))[1], '')) = u.tracking)
               OR (
                   om.with_order_no IS NOT NULL AND TRIM(om.with_order_no) != ''
                   AND EXISTS (
                       SELECT 1 FROM orders_master parent_om
                       WHERE UPPER(TRIM(parent_om.order_no)) = UPPER(TRIM(om.with_order_no))
                         AND UPPER(TRIM(COALESCE(parent_om.tracking_no, ''))) = u.tracking
                   )
               )
            RETURNING om.id
        `, [trackings, statuses, isPlaceholders, destinations, bookedDates, deliveryDates, eventTexts]);

        try {
            const { recordReturnedTransitionNotifications, invalidateArticleReportCache } = require('./article_report');
            if (returnedTransitions.length > 0) {
                await recordReturnedTransitionNotifications(returnedTransitions).catch((e) => {
                    console.warn('Return notification save warning:', e.message);
                });
            }
            invalidateArticleReportCache();
        } catch (e) {}

        return {
            updatedMain: mbRes.rowCount || 0,
            updatedOrdersMaster: omRes.rowCount || 0
        };
    }

    updateProgress(step, percent, onProgress, extra = {}) {
        this.lastStatus.currentStep = step;
        this.lastStatus.progressPercent = Math.min(100, Math.max(0, Math.round(percent)));
        Object.assign(this.lastStatus, extra);
        if (typeof onProgress === 'function') {
            try {
                onProgress({ ...this.lastStatus, walletBalance: this.walletBalance, accountName: this.accountName });
            } catch (e) {}
        }
    }

    async syncAllActiveTracking({ onProgress = null, forceAll = false, trigger = 'manual', limit = null } = {}) {
        await this.ensureSettingsLoaded();
        if (this.isSyncing) {
            return { success: false, message: 'India Post sync is already running.' };
        }

        this.isSyncing = true;
        const startedAt = Date.now();

        try {
            await this.ensureIndiaPostSchema();
            this.updateProgress('Collecting active tracking numbers from Orders & Master DB...', 8, onProgress);

            const isDeliveredSql = (col) => `(
                LOWER(COALESCE(${col}, '')) LIKE '%delivered%'
                AND LOWER(COALESCE(${col}, '')) NOT LIKE '%undeliver%'
                AND LOWER(COALESCE(${col}, '')) NOT LIKE '%non%deliver%'
                AND LOWER(COALESCE(${col}, '')) NOT LIKE '%not deliver%'
                AND LOWER(COALESCE(${col}, '')) NOT LIKE '%return%'
                AND LOWER(COALESCE(${col}, '')) NOT LIKE '%rto%'
            )`;

            const limitSql = (Number.isInteger(limit) && limit > 0) ? `LIMIT ${limit}` : '';
            const trkRes = await pool.query(`
                WITH all_barcodes AS (
                    SELECT UPPER(TRIM(tracking_no)) AS trk, id AS sort_ord
                    FROM orders_master
                    WHERE tracking_no ~ '^[A-Za-z]{2}[0-9]{9}[A-Za-z]{2}$'
                    UNION
                    SELECT UPPER(COALESCE((regexp_match(tracking_no, '\\(([A-Za-z]{2}[0-9]{9}[A-Za-z]{2})\\)'))[1], '')) AS trk, id AS sort_ord
                    FROM orders_master
                    WHERE tracking_no LIKE 'WITH%'
                    UNION
                    SELECT UPPER(TRIM(tracking)) AS trk, sr_no AS sort_ord
                    FROM main_database
                    WHERE tracking ~ '^[A-Za-z]{2}[0-9]{9}[A-Za-z]{2}$'
                ),
                barcode_keys AS (
                    SELECT trk, MAX(sort_ord) AS latest_ord
                    FROM all_barcodes
                    WHERE trk ~ '^[A-Z]{2}[0-9]{9}[A-Z]{2}$'
                    GROUP BY trk
                ),
                status_sources AS (
                    SELECT
                        UPPER(TRIM(COALESCE(
                            NULLIF((regexp_match(om2.tracking_no, '\\(([A-Za-z]{2}[0-9]{9}[A-Za-z]{2})\\)'))[1], ''),
                            om2.tracking_no
                        ))) AS trk,
                        om2.india_post_status AS status,
                        om2.india_post_delivery_date AS deliv_date,
                        om2.india_post_synced_at AS synced_at,
                        1 AS src_prio,
                        om2.id AS src_ord
                    FROM orders_master om2
                    WHERE om2.tracking_no ~ '[A-Za-z]{2}[0-9]{9}[A-Za-z]{2}'
                    UNION ALL
                    SELECT
                        UPPER(TRIM(mb2.tracking)) AS trk,
                        mb2.delivery_status AS status,
                        mb2.delivery_date AS deliv_date,
                        mb2.last_sync_time AS synced_at,
                        2 AS src_prio,
                        mb2.sr_no AS src_ord
                    FROM main_database mb2
                    WHERE mb2.tracking ~ '^[A-Za-z]{2}[0-9]{9}[A-Za-z]{2}$'
                ),
                latest_state AS (
                    SELECT DISTINCT ON (trk)
                        trk,
                        ${isDeliveredSql('status')} AS is_delivered,
                        COALESCE(
                            CASE
                                WHEN TRIM(COALESCE(deliv_date, '')) ~ '^[0-9]{1,2} [A-Za-z]{3} [0-9]{4}$'
                                THEN TO_DATE(TRIM(deliv_date), 'DD Mon YYYY')
                                ELSE NULL
                            END,
                            ((synced_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date
                        ) AS eff_deliv_date
                    FROM status_sources
                    ORDER BY trk, COALESCE(synced_at, TIMESTAMP '1970-01-01') DESC, src_prio ASC, src_ord DESC
                )
                SELECT bk.trk, COALESCE(ls.is_delivered, FALSE) AS was_delivered
                FROM barcode_keys bk
                LEFT JOIN latest_state ls ON ls.trk = bk.trk
                ${forceAll ? '' : `
                WHERE NOT (
                    COALESCE(ls.is_delivered, FALSE)
                    AND ls.eff_deliv_date IS NOT NULL
                    AND ls.eff_deliv_date < ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - ${DELIVERED_RECHECK_DAYS})
                )`}
                ORDER BY bk.latest_ord DESC
                ${limitSql}
            `);

            const targets = [];
            const previouslyDeliveredSet = new Set();
            for (const row of trkRes.rows) {
                if (!row.trk) continue;
                targets.push(row.trk);
                if (row.was_delivered) previouslyDeliveredSet.add(row.trk);
            }
            this.lastStatus.totalArticles = targets.length;
            this.lastStatus.syncedArticles = 0;
            this.lastStatus.updatedRecords = 0;

            if (targets.length === 0) {
                this.lastDurationMs = Date.now() - startedAt;
                const msg = `All active & ${DELIVERED_RECHECK_DAYS}-day post-delivery India Post parcels are up to date.`;
                this.lastStatus.lastRun = new Date().toISOString();
                this.lastStatus.success = true;
                this.lastStatus.message = msg;
                this.updateProgress(msg, 100, onProgress);
                logger.indiaPostBot('INFO', msg, { trigger });
                return { success: true, updatedCount: 0, syncedArticles: 0, message: msg };
            }

            this.updateProgress(`Logging into India Post Customer Portal (ID ${this.customerId})...`, 18, onProgress);
            await this.ensureAuthenticated(false);

            const BATCH_SIZE = 50;
            const batches = [];
            for (let i = 0; i < targets.length; i += BATCH_SIZE) {
                batches.push(targets.slice(i, i + BATCH_SIZE));
            }

            let totalSynced = 0;
            let totalUpdatedMain = 0;
            let totalUpdatedOrders = 0;
            let deliveredCount = 0;
            let inTransitCount = 0;
            let outForDeliveryCount = 0;
            let dispatchedCount = 0;
            let returnedCount = 0;
            let placeholderCount = 0;
            let notFoundCount = 0;
            const newlyDeliveredBarcodes = [];
            const postDeliveryFlips = [];

            for (let bIdx = 0; bIdx < batches.length; bIdx++) {
                const batch = batches[bIdx];
                const pct = Math.min(92, Math.round(25 + ((bIdx + 1) / batches.length) * 65));
                this.updateProgress(`Tracking batch ${bIdx + 1}/${batches.length} (${batch.length} parcels)...`, pct, onProgress);

                const res = await this.trackArticlesBatch(batch);
                notFoundCount += res.notFound.length;

                for (const it of res.journeys) {
                    totalSynced++;
                    if (previouslyDeliveredSet.has(it.tracking) && !it.isPlaceholder && it.status !== 'Delivered') {
                        postDeliveryFlips.push({
                            tracking: it.tracking,
                            newStatus: it.status,
                            event: it.eventText
                        });
                    }
                    if (it.isPlaceholder) placeholderCount++;
                    else if (it.status === 'Delivered') {
                        deliveredCount++;
                        newlyDeliveredBarcodes.push(it.tracking);
                    }
                    else if (it.status === 'Returned') returnedCount++;
                    else if (it.status === 'Out for Delivery') outForDeliveryCount++;
                    else if (it.status === 'Item Dispatched') dispatchedCount++;
                    else inTransitCount++;
                }

                const dbUpd = await this.persistTrackingUpdates(res.journeys);
                totalUpdatedMain += dbUpd.updatedMain;
                totalUpdatedOrders += dbUpd.updatedOrdersMaster;

                this.lastStatus.syncedArticles = totalSynced;
                this.lastStatus.updatedRecords = Math.max(totalUpdatedMain, totalUpdatedOrders);
            }

            let aviraDeliveredUpdated = 0;
            if (newlyDeliveredBarcodes.length > 0) {
                this.updateProgress(`Updating ${newlyDeliveredBarcodes.length} Delivered order(s) to DELIVERED on Avira Global...`, 96, onProgress);
                try {
                    const avgTrackingBot = require('./avg_tracking_push_bot');
                    const avgRes = await avgTrackingBot.syncDeliveredOrdersToAviraByTracking(newlyDeliveredBarcodes);
                    aviraDeliveredUpdated = avgRes?.updatedCount || 0;
                } catch (avgErr) {
                    console.warn('India Post -> Avira Delivered sync warning:', avgErr.message);
                }
            }

            this.lastDurationMs = Date.now() - startedAt;
            if (this.isBotEnabled) {
                this.nextRunAt = this.scheduleMode === 'twice_daily'
                    ? computeNextMultiDailyRunIso([this.dailyTime1Ist, this.dailyTime2Ist], Date.now()).nextRunIso
                    : new Date(Date.now() + Math.max(1, this.syncIntervalMinutes) * 60 * 1000).toISOString();
            }

            if (postDeliveryFlips.length > 0) {
                logger.indiaPostBot('WARN', `Post-delivery status change detected on ${postDeliveryFlips.length} parcel(s) within 7d window: ${postDeliveryFlips.map(f => `${f.tracking} -> ${f.newStatus}`).join(', ')}`, {
                    trigger,
                    postDeliveryFlips
                });
            }

            const summary = {
                targets: targets.length,
                syncedArticles: totalSynced,
                updatedMain: totalUpdatedMain,
                updatedOrdersMaster: totalUpdatedOrders,
                deliveredCount,
                deliveredRecheckTracked: previouslyDeliveredSet.size,
                postDeliveryFlipCount: postDeliveryFlips.length,
                aviraDeliveredUpdated,
                outForDeliveryCount,
                inTransitCount,
                dispatchedCount,
                returnedCount,
                placeholderCount,
                notFoundCount,
                walletBalance: this.walletBalance
            };

            const aviraNote = aviraDeliveredUpdated > 0 ? `, ${aviraDeliveredUpdated} marked DELIVERED on Avira` : '';
            const flipNote = postDeliveryFlips.length > 0 ? `, ${postDeliveryFlips.length} Post-Delivery Flip(s) to Return/Transit!` : '';
            const recheckNote = previouslyDeliveredSet.size > 0 ? ` incl. ${previouslyDeliveredSet.size} in ${DELIVERED_RECHECK_DAYS}d check` : '';
            const msg = `Synced ${totalSynced}/${targets.length} parcels${recheckNote} (${deliveredCount} Delivered${aviraNote}, ${outForDeliveryCount} Out for Delivery, ${inTransitCount + dispatchedCount} In Transit, ${returnedCount} Returned${flipNote}, ${placeholderCount + notFoundCount} Pending/Awaiting Scan) in ${(this.lastDurationMs / 1000).toFixed(1)}s.`;

            this.lastStatus = {
                ...this.lastStatus,
                lastRun: new Date().toISOString(),
                success: true,
                currentStep: 'Completed',
                progressPercent: 100,
                message: msg,
                error: null,
                lastSummary: summary
            };

            this.updateProgress(msg, 100, onProgress);
            logger.indiaPostBot('SUCCESS', msg, { trigger, durationMs: this.lastDurationMs, ...summary });

            return {
                success: true,
                updatedCount: Math.max(totalUpdatedMain, totalUpdatedOrders),
                ...summary,
                message: msg
            };
        } catch (err) {
            this.lastDurationMs = Date.now() - startedAt;
            this.lastStatus = {
                ...this.lastStatus,
                lastRun: new Date().toISOString(),
                success: false,
                currentStep: `Failed: ${err.message}`,
                progressPercent: 100,
                message: `India Post Sync Failed: ${err.message}`,
                error: err.message
            };
            logger.indiaPostBot('ERROR', `India Post Sync Failed: ${err.message}`, {
                trigger,
                error: err.message,
                causeCode: err.causeCode || err.cause?.code || null,
                region: process.env.VERCEL_REGION || (process.env.VERCEL ? 'vercel' : 'local')
            });
            return { success: false, error: err.message, message: err.message };
        } finally {
            this.isSyncing = false;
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

        if (this.scheduleMode === 'twice_daily') {
            const { nextRunIso } = computeNextMultiDailyRunIso([this.dailyTime1Ist, this.dailyTime2Ist], Date.now());
            this.nextRunAt = nextRunIso;
            const delayMs = Math.max(1000, new Date(nextRunIso).getTime() - Date.now());
            this.dailyTimeoutHandle = setTimeout(() => {
                this.dailyTimeoutHandle = null;
                if (!this.isBotEnabled || this.scheduleMode !== 'twice_daily') return;
                logger.indiaPostBot('INFO', `India Post twice-daily scheduled sync running (${formatMultiDailyLabel([this.dailyTime1Ist, this.dailyTime2Ist])})...`);
                this.syncAllActiveTracking({ trigger: 'scheduled' })
                    .catch((err) => {
                        console.warn('India Post Bot twice-daily sweep warning:', err.message);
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
            if (!this.isBotEnabled || this.scheduleMode !== 'interval') return;
            this.nextRunAt = new Date(Date.now() + intervalMs).toISOString();
            this.syncAllActiveTracking({ trigger: 'scheduled' }).catch((err) => {
                console.warn('India Post Bot scheduled warning:', err.message);
            });
        }, intervalMs);
    }

    async startBackgroundBot() {
        await this.ensureSettingsLoaded();
        this.restartIntervalTimer();
        const desc = this.scheduleMode === 'twice_daily'
            ? `ACTIVE (Twice Daily ${formatMultiDailyLabel([this.dailyTime1Ist, this.dailyTime2Ist])})`
            : `ACTIVE every ${this.syncIntervalMinutes}m`;
        console.log(`📮 [India Post Bot] Initialized (${this.isBotEnabled ? desc : 'PAUSED'}).`);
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

    async setTwiceDailySchedule(rawTime1, rawTime2) {
        await this.ensureSettingsLoaded();
        const t1 = normalizeDailyTimeHHMM(rawTime1, '10:00');
        const t2 = normalizeDailyTimeHHMM(rawTime2, '20:00');
        const sorted = [t1, t2].sort();
        this.scheduleMode = 'twice_daily';
        this.dailyTime1Ist = sorted[0];
        this.dailyTime2Ist = sorted[1];

        try {
            await Promise.all([
                saveBotSetting(SETTING_KEY_SCHEDULE_MODE, 'twice_daily'),
                saveBotSetting(SETTING_KEY_DAILY_TIME_1, this.dailyTime1Ist),
                saveBotSetting(SETTING_KEY_DAILY_TIME_2, this.dailyTime2Ist)
            ]);
        } catch (e) {}

        this.restartIntervalTimer();
        const label = formatMultiDailyLabel([this.dailyTime1Ist, this.dailyTime2Ist]);
        const msg = `India Post Bot schedule set to twice daily (${label}).`;
        this.lastStatus.message = msg;
        logger.indiaPostBot('INFO', msg, {
            scheduleMode: this.scheduleMode,
            dailyTime1Ist: this.dailyTime1Ist,
            dailyTime2Ist: this.dailyTime2Ist
        });

        return {
            success: true,
            scheduleMode: this.scheduleMode,
            dailyTime1Ist: this.dailyTime1Ist,
            dailyTime2Ist: this.dailyTime2Ist,
            dailyTimesLabel: label,
            isBotEnabled: this.isBotEnabled,
            nextRun: this.nextRunAt,
            message: msg
        };
    }

    async setBotState(enabled) {
        await this.ensureSettingsLoaded();
        this.isBotEnabled = Boolean(enabled);
        try {
            await saveBotSetting(SETTING_KEY_ENABLED, this.isBotEnabled.toString());
        } catch (e) {}
        this.restartIntervalTimer();

        const desc = this.scheduleMode === 'twice_daily'
            ? `twice daily (${formatMultiDailyLabel([this.dailyTime1Ist, this.dailyTime2Ist])})`
            : `every ${this.syncIntervalMinutes} mins`;
        const msg = this.isBotEnabled
            ? `India Post Bot is now ACTIVE (${desc}).`
            : 'India Post Bot is now PAUSED.';
        this.lastStatus.message = msg;
        logger.indiaPostBot('INFO', msg, {
            isBotEnabled: this.isBotEnabled,
            scheduleMode: this.scheduleMode,
            dailyTime1Ist: this.dailyTime1Ist,
            dailyTime2Ist: this.dailyTime2Ist,
            intervalMinutes: this.syncIntervalMinutes
        });

        return {
            success: true,
            isBotEnabled: this.isBotEnabled,
            scheduleMode: this.scheduleMode,
            dailyTime1Ist: this.dailyTime1Ist,
            dailyTime2Ist: this.dailyTime2Ist,
            dailyTimesLabel: formatMultiDailyLabel([this.dailyTime1Ist, this.dailyTime2Ist]),
            syncIntervalMinutes: this.syncIntervalMinutes,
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
        } catch (e) {}
        this.restartIntervalTimer();

        const msg = `India Post Bot timing updated to every ${this.syncIntervalMinutes} minutes.`;
        this.lastStatus.message = msg;
        logger.indiaPostBot('INFO', msg, { scheduleMode: 'interval', intervalMinutes: this.syncIntervalMinutes, isBotEnabled: this.isBotEnabled });

        return {
            success: true,
            scheduleMode: this.scheduleMode,
            syncIntervalMinutes: this.syncIntervalMinutes,
            isBotEnabled: this.isBotEnabled,
            nextRun: this.nextRunAt,
            message: msg
        };
    }

    async startLiveSync(onProgress, { forceAll = false } = {}) {
        return await this.syncAllActiveTracking({ onProgress, forceAll, trigger: 'manual' });
    }

    async pauseScheduler() {
        return await this.setBotState(false);
    }

    async resumeScheduler() {
        return await this.setBotState(true);
    }

    getDisplayBotStatus() {
        const mins = Math.max(1, Number(this.syncIntervalMinutes || 60));
        const intervalLabel = mins >= 60 && mins % 60 === 0
            ? `Every ${mins / 60} ${mins === 60 ? 'Hour' : 'Hours'}`
            : `Every ${mins} mins`;
        const dailyLabel = formatMultiDailyLabel([this.dailyTime1Ist, this.dailyTime2Ist]);
        return {
            isBotEnabled: this.isBotEnabled,
            scheduleMode: this.scheduleMode,
            syncIntervalMinutes: mins,
            dailyTimesLabel: dailyLabel,
            scheduleLabel: this.scheduleMode === 'twice_daily' ? dailyLabel : intervalLabel,
            shortTrackLabel: this.scheduleMode === 'twice_daily'
                ? 'Tracked 2x daily'
                : `Tracked ${intervalLabel.toLowerCase()}`
        };
    }

    async getStatus() {
        await this.ensureSettingsLoaded();
        await this.ensureIndiaPostSchema().catch(() => {});
        if (this.isBotEnabled && !this.nextRunAt) {
            this.nextRunAt = this.scheduleMode === 'twice_daily'
                ? computeNextMultiDailyRunIso([this.dailyTime1Ist, this.dailyTime2Ist], Date.now()).nextRunIso
                : new Date(Date.now() + Math.max(1, this.syncIntervalMinutes) * 60 * 1000).toISOString();
        }
        const isDeliveredCond = `(
            LOWER(COALESCE(status, '')) LIKE '%delivered%'
            AND LOWER(COALESCE(status, '')) NOT LIKE '%undeliver%'
            AND LOWER(COALESCE(status, '')) NOT LIKE '%non%deliver%'
            AND LOWER(COALESCE(status, '')) NOT LIKE '%not deliver%'
            AND LOWER(COALESCE(status, '')) NOT LIKE '%return%'
            AND LOWER(COALESCE(status, '')) NOT LIKE '%rto%'
        )`;
        const dbCounts = await pool.query(`
            WITH all_src AS (
                SELECT
                    UPPER(TRIM(COALESCE(NULLIF((regexp_match(tracking_no, '\\(([A-Za-z]{2}[0-9]{9}[A-Za-z]{2})\\)'))[1], ''), tracking_no))) AS trk,
                    india_post_status AS status,
                    india_post_delivery_date AS deliv_date,
                    india_post_synced_at AS synced_at,
                    1 AS src_prio,
                    id AS src_ord
                FROM orders_master
                WHERE tracking_no ~ '[A-Za-z]{2}[0-9]{9}[A-Za-z]{2}'
                UNION ALL
                SELECT
                    UPPER(TRIM(tracking)) AS trk,
                    delivery_status AS status,
                    delivery_date AS deliv_date,
                    last_sync_time AS synced_at,
                    2 AS src_prio,
                    sr_no AS src_ord
                FROM main_database
                WHERE tracking ~ '^[A-Za-z]{2}[0-9]{9}[A-Za-z]{2}$'
            ),
            latest_state AS (
                SELECT DISTINCT ON (trk)
                    trk,
                    ${isDeliveredCond} AS is_deliv,
                    COALESCE(
                        CASE
                            WHEN TRIM(COALESCE(deliv_date, '')) ~ '^[0-9]{1,2} [A-Za-z]{3} [0-9]{4}$'
                            THEN TO_DATE(TRIM(deliv_date), 'DD Mon YYYY')
                            ELSE NULL
                        END,
                        ((synced_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Kolkata')::date
                    ) AS eff_deliv_date
                FROM all_src
                WHERE trk ~ '^[A-Z]{2}[0-9]{9}[A-Z]{2}$'
                ORDER BY trk, COALESCE(synced_at, TIMESTAMP '1970-01-01') DESC, src_prio ASC, src_ord DESC
            )
            SELECT
                COUNT(*)::int AS total_barcodes,
                COUNT(*) FILTER (
                    WHERE is_deliv AND eff_deliv_date IS NOT NULL
                      AND eff_deliv_date < ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - ${DELIVERED_RECHECK_DAYS})
                )::int AS ip_delivered_locked,
                COUNT(*) FILTER (
                    WHERE is_deliv AND NOT (
                        eff_deliv_date IS NOT NULL
                        AND eff_deliv_date < ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - ${DELIVERED_RECHECK_DAYS})
                    )
                )::int AS ip_delivered_monitoring,
                COUNT(*) FILTER (
                    WHERE NOT (
                        is_deliv AND eff_deliv_date IS NOT NULL
                        AND eff_deliv_date < ((NOW() AT TIME ZONE 'Asia/Kolkata')::date - ${DELIVERED_RECHECK_DAYS})
                    )
                )::int AS ip_active_pending
            FROM latest_state
        `).catch(() => ({ rows: [{ total_barcodes: 0, ip_delivered_locked: 0, ip_delivered_monitoring: 0, ip_active_pending: 0 }] }));

        const row = dbCounts.rows[0] || {};
        return {
            ...this.lastStatus,
            isBotEnabled: this.isBotEnabled,
            isRunning: this.isSyncing,
            isSyncing: this.isSyncing,
            isPaused: !this.isBotEnabled,
            scheduleMode: this.scheduleMode,
            dailyTime1Ist: this.dailyTime1Ist,
            dailyTime2Ist: this.dailyTime2Ist,
            dailyTimesLabel: formatMultiDailyLabel([this.dailyTime1Ist, this.dailyTime2Ist]),
            syncIntervalMinutes: this.syncIntervalMinutes,
            nextRun: this.isBotEnabled ? this.nextRunAt : null,
            lastDurationMs: this.lastDurationMs,
            accountName: this.accountName,
            customerId: this.customerId,
            walletBalance: this.walletBalance,
            contractCount: this.contractCount,
            deliveredRecheckDays: DELIVERED_RECHECK_DAYS,
            totalBarcodes: row.total_barcodes || 0,
            deliveredCount: row.ip_delivered_locked || 0,
            deliveredRecheckCount: row.ip_delivered_monitoring || 0,
            inTransitCount: row.ip_active_pending || 0
        };
    }
}

module.exports = new IndiaPostPortalBot();
module.exports.DELIVERED_RECHECK_DAYS = DELIVERED_RECHECK_DAYS;
module.exports.formatIndiaPostDate = formatIndiaPostDate;
module.exports.normalizeIndiaPostJourney = normalizeIndiaPostJourney;
module.exports._scheduleHelpers = { normalizeDailyTimeHHMM, formatMultiDailyLabel, computeNextMultiDailyRunIso };
