/**
 * 🌐 AviraCare Live Order Sync Bot
 * Supports:
 * 1. Sync New Orders (keeps existing records, pulls only new ones)
 * 2. Wipe & Sync All (deletes existing records, re-syncs entire catalog from Avira)
 * 3. Real-time step progress streaming for live UI progress bars and logs.
 * Note: Never imports or touches tracking numbers from Avira Global.
 */

const db = require('../db');
const pool = db.pool || db;
const logger = require('./logger');
const {
    parseOrdersTableRows,
    parsePrintBillsHtml,
    parsePrintLabelsHtml,
    rewriteLabelSlipHtml
} = require('./order_details_parser');

const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

class AviraOrderSyncBot {
    constructor() {
        this.baseUrl = (process.env.AVG_BASE_URL || 'https://aviraglobal.in').replace(/\/+$/, '');
        this.email = process.env.AVG_EMAIL || 'admin@aviralifecare.com';
        this.password = process.env.AVG_PASSWORD || 'Avira@Admin2026';
        this.syncIntervalMinutes = parseInt(process.env.AVG_AUTO_SYNC_MINUTES || '5', 10);
        
        this.cachedCookies = null;
        this.cookieExpiry = null;
        this.isSyncing = false;
        this.isAutoSyncEnabled = true;
        this.intervalHandle = null;

        this.lastSyncStatus = {
            lastRun: null,
            success: true,
            mode: 'idle',
            message: 'Ready',
            newOrdersAdded: 0,
            totalOrdersInDb: 0,
            error: null
        };
    }

    /**
     * 🔐 Authenticates with Avira Admin portal and caches session cookies
     */
    async getAuthenticatedCookies(forceFresh = false, onProgress = null) {
        if (!forceFresh && this.cachedCookies && this.cookieExpiry && Date.now() < this.cookieExpiry) {
            return this.cachedCookies;
        }

        if (onProgress) {
            onProgress({ step: 'auth', message: 'Connecting to https://aviraglobal.in/AVGControl...', percent: 5 });
        }

        const loginUrl = `${this.baseUrl}/AVGControl`;

        // Step 1: GET Login Page for CSRF token & initial cookies
        const getRes = await fetch(loginUrl, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
            }
        });

        if (!getRes.ok) {
            throw new Error(`Failed to reach Avira login page: HTTP ${getRes.status}`);
        }

        const html = await getRes.text();
        const tokenMatch = html.match(/name="__RequestVerificationToken"\s+type="hidden"\s+value="([^"]+)"/);
        if (!tokenMatch) {
            throw new Error('Verification token not found on Avira login page.');
        }

        const token = tokenMatch[1];
        const rawCookies = getRes.headers.getSetCookie ? getRes.headers.getSetCookie() : [];
        let cookieJar = {};
        for (const c of rawCookies) {
            const parts = c.split(';')[0].split('=');
            cookieJar[parts[0].trim()] = parts.slice(1).join('=');
        }

        if (onProgress) {
            onProgress({ step: 'auth', message: 'Authenticating administrator credentials...', percent: 10 });
        }

        // Step 2: POST Credentials
        const formParams = new URLSearchParams();
        formParams.append('__RequestVerificationToken', token);
        formParams.append('Email', this.email);
        formParams.append('Password', this.password);
        formParams.append('RememberMe', 'true');
        formParams.append('ReturnUrl', '');

        const postRes = await fetch(loginUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Cookie': Object.entries(cookieJar).map(([k, v]) => `${k}=${v}`).join('; '),
                'Origin': this.baseUrl,
                'Referer': loginUrl,
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
            },
            body: formParams.toString(),
            redirect: 'manual'
        });

        const postCookies = postRes.headers.getSetCookie ? postRes.headers.getSetCookie() : [];
        for (const c of postCookies) {
            const parts = c.split(';')[0].split('=');
            cookieJar[parts[0].trim()] = parts.slice(1).join('=');
        }

        if (!cookieJar['Avira.Admin']) {
            throw new Error('Authentication failed. Please verify AVG_EMAIL and AVG_PASSWORD.');
        }

        this.cachedCookies = Object.entries(cookieJar).map(([k, v]) => `${k}=${v}`).join('; ');
        this.cookieExpiry = Date.now() + (4 * 60 * 60 * 1000); // 4 hours session validity

        if (onProgress) {
            onProgress({ step: 'auth_success', message: 'Session authenticated successfully!', percent: 15 });
        }

        return this.cachedCookies;
    }

    /**
     * 🌐 Authenticated GET helper with automatic session refresh on 302/401.
     */
    async fetchWithAuth(urlPath, onProgress = null) {
        let cookies = await this.getAuthenticatedCookies(false, onProgress);
        const url = urlPath.startsWith('http') ? urlPath : `${this.baseUrl}${urlPath}`;

        const doFetch = (cookieStr) => fetch(url, {
            headers: {
                'Cookie': cookieStr,
                'User-Agent': DEFAULT_USER_AGENT
            },
            redirect: 'manual'
        });

        let res = await doFetch(cookies);
        if (res.status === 401 || res.status === 302) {
            cookies = await this.getAuthenticatedCookies(true, onProgress);
            res = await doFetch(cookies);
        }

        if (!res.ok) {
            throw new Error(`Avira portal returned HTTP ${res.status} for ${urlPath}`);
        }

        return await res.text();
    }

    /**
     * 📥 Fetches ALL orders HTML in a single request using size=all
     * Target: https://aviraglobal.in/AVGControl/orders?status=ALL&size=all
     */
    async fetchAllOrdersHtml(onProgress = null) {
        return await this.fetchWithAuth('/AVGControl/orders?status=ALL&size=all', onProgress);
    }

    /**
     * 📥 Fetches HTML of a specific orders page (Fallback)
     */
    async fetchOrdersPageHtml(pageNumber = 1, onProgress = null) {
        return await this.fetchWithAuth(`/AVGControl/orders?status=ALL&page=${pageNumber}`, onProgress);
    }

    /**
     * 🧩 Parses table rows into structured order objects (Excludes Tracking Number!)
     */
    parseOrdersFromHtml(html) {
        return parseOrdersTableRows(html);
    }

    /**
     * 🔢 Detects total pages available from Page 1 HTML
     */
    extractTotalPages(html) {
        const pageMatches = html.match(/page=(\d+)/g) || [];
        const pageNumbers = pageMatches.map(m => parseInt(m.replace('page=', ''), 10)).filter(n => !isNaN(n));
        return pageNumbers.length > 0 ? Math.max(...pageNumbers) : 1;
    }

    /**
     * 🛡️ Snapshot & Load Tracking Vault Map
     * Preserves all assigned tracking numbers permanently so wipe/resync NEVER loses them.
     */
    async getTrackingVaultMap() {
        try {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS order_trackings (
                    order_no VARCHAR(100) PRIMARY KEY,
                    tracking_no VARCHAR(100) NOT NULL DEFAULT '',
                    member_id VARCHAR(100),
                    delivery_status VARCHAR(50) DEFAULT 'Pending',
                    destination VARCHAR(100),
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                );
            `);

            // Snapshot from orders_master
            await pool.query(`
                INSERT INTO order_trackings (order_no, tracking_no, member_id, updated_at)
                SELECT order_no, tracking_no, member_id, NOW()
                FROM orders_master
                WHERE order_no IS NOT NULL AND tracking_no IS NOT NULL AND TRIM(tracking_no) != ''
                ON CONFLICT (order_no) DO UPDATE
                SET tracking_no = EXCLUDED.tracking_no, member_id = EXCLUDED.member_id, updated_at = NOW();
            `);

            // Snapshot from main_database (deduplicated per order_no)
            await pool.query(`
                INSERT INTO order_trackings (order_no, tracking_no, member_id, updated_at)
                SELECT DISTINCT ON (order_no) order_no, tracking, member_id, NOW()
                FROM main_database
                WHERE order_no IS NOT NULL AND tracking IS NOT NULL AND TRIM(tracking) != ''
                ORDER BY order_no, sr_no DESC
                ON CONFLICT (order_no) DO UPDATE
                SET tracking_no = EXCLUDED.tracking_no, member_id = EXCLUDED.member_id, updated_at = NOW();
            `);

            // Snapshot from consignment_parcels (deduplicated per order_no)
            await pool.query(`
                INSERT INTO order_trackings (order_no, tracking_no, member_id, updated_at)
                SELECT DISTINCT ON (order_no) order_no, tracking, member_id, NOW()
                FROM consignment_parcels
                WHERE order_no IS NOT NULL AND tracking IS NOT NULL AND TRIM(tracking) != ''
                ORDER BY order_no, id DESC
                ON CONFLICT (order_no) DO UPDATE
                SET tracking_no = EXCLUDED.tracking_no, member_id = EXCLUDED.member_id, updated_at = NOW();
            `);
        } catch (e) {
            console.warn('⚠️ Tracking vault snapshot notice:', e.message);
        }

        const vaultRes = await pool.query("SELECT order_no, tracking_no FROM order_trackings WHERE tracking_no IS NOT NULL AND TRIM(tracking_no) != ''");
        const map = new Map();
        for (const row of vaultRes.rows) {
            if (row.order_no) {
                map.set(row.order_no.toUpperCase().trim(), (row.tracking_no || '').toUpperCase().trim());
            }
        }
        return map;
    }

    /**
     * 🧩 Upserts a chunk of parsed orders into orders_master and main_database.
     */
    async upsertOrdersChunk(chunk, trackingMap) {
        const omValues = [];
        const omPlaceholders = chunk.map((order, idx) => {
            const offset = idx * 13;
            const preservedTracking = trackingMap.get((order.order_no || '').toUpperCase().trim()) || '';
            const initialDispatchStatus = preservedTracking
                ? (preservedTracking.toUpperCase().includes('SHOP') ? 'SHOPPY' : 'DISPATCHED')
                : 'PENDING';
            omValues.push(
                order.order_no,
                order.order_date,
                order.member_id,
                order.name,
                order.pv,
                order.amount,
                preservedTracking,
                order.avg_order_id || null,
                order.invoice_no || '',
                order.order_type || '',
                order.avg_payment_status || '',
                order.avg_status || '',
                initialDispatchStatus
            );
            return `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}, $${offset + 11}, $${offset + 12}, $${offset + 13})`;
        });

        await pool.query(`
            INSERT INTO orders_master (
                order_no, order_date, member_id, name, pv, amount, tracking_no,
                avg_order_id, invoice_no, order_type, avg_payment_status, avg_status, dispatch_status
            )
            VALUES ${omPlaceholders.join(', ')}
            ON CONFLICT (order_no) DO UPDATE
            SET tracking_no = CASE WHEN EXCLUDED.tracking_no != '' THEN EXCLUDED.tracking_no ELSE orders_master.tracking_no END,
                avg_order_id = COALESCE(NULLIF(EXCLUDED.avg_order_id, ''), orders_master.avg_order_id),
                invoice_no = COALESCE(NULLIF(EXCLUDED.invoice_no, ''), orders_master.invoice_no),
                order_type = COALESCE(NULLIF(EXCLUDED.order_type, ''), orders_master.order_type),
                avg_payment_status = COALESCE(NULLIF(EXCLUDED.avg_payment_status, ''), orders_master.avg_payment_status),
                avg_status = COALESCE(NULLIF(EXCLUDED.avg_status, ''), orders_master.avg_status),
                dispatch_status = COALESCE(orders_master.dispatch_status, EXCLUDED.dispatch_status)
        `, omValues);

        const mbValues = [];
        const mbPlaceholders = chunk.map((order, idx) => {
            const offset = idx * 7;
            const preservedTracking = trackingMap.get((order.order_no || '').toUpperCase().trim()) || '';
            mbValues.push(order.order_no, order.order_date, order.member_id, order.name, order.pv, order.amount, preservedTracking);
            return `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, 'Pending')`;
        });

        await pool.query(`
            INSERT INTO main_database (order_no, order_date, member_id, name, pv, amount, tracking, delivery_status)
            VALUES ${mbPlaceholders.join(', ')}
            ON CONFLICT (order_no) DO UPDATE
            SET tracking = CASE WHEN EXCLUDED.tracking != '' THEN EXCLUDED.tracking ELSE main_database.tracking END
        `, mbValues);
    }

    /**
     * 🔄 Backfills Avira order metadata (avg_order_id, invoice_no, order_type, etc.) on existing orders.
     * Only updates rows that actually have missing or changed metadata.
     */
    async backfillLiveMetadata(liveOrders) {
        if (!Array.isArray(liveOrders) || liveOrders.length === 0) return;

        const existingMetaRes = await pool.query(
            'SELECT order_no, avg_order_id, invoice_no, order_type, avg_payment_status, avg_status FROM orders_master WHERE order_no IS NOT NULL'
        );
        const existingMap = new Map();
        for (const r of existingMetaRes.rows) {
            existingMap.set(r.order_no, r);
        }

        const changed = liveOrders.filter(o => {
            if (!o.order_no || !o.avg_order_id) return false;
            const cur = existingMap.get(o.order_no);
            if (!cur) return false;
            return !cur.avg_order_id ||
                (o.invoice_no && cur.invoice_no !== o.invoice_no) ||
                (o.order_type && cur.order_type !== o.order_type) ||
                (o.avg_payment_status && cur.avg_payment_status !== o.avg_payment_status) ||
                (o.avg_status && cur.avg_status !== o.avg_status);
        });

        const CHUNK_SIZE = 200;
        for (let i = 0; i < changed.length; i += CHUNK_SIZE) {
            const chunk = changed.slice(i, i + CHUNK_SIZE);
            const values = [];
            const rowsSql = chunk.map((o, idx) => {
                const off = idx * 6;
                values.push(
                    o.order_no,
                    o.avg_order_id || '',
                    o.invoice_no || '',
                    o.order_type || '',
                    o.avg_payment_status || '',
                    o.avg_status || ''
                );
                return `($${off + 1}, $${off + 2}, $${off + 3}, $${off + 4}, $${off + 5}, $${off + 6})`;
            });

            await pool.query(`
                UPDATE orders_master AS om
                SET avg_order_id = COALESCE(NULLIF(v.avg_order_id, ''), om.avg_order_id),
                    invoice_no = COALESCE(NULLIF(v.invoice_no, ''), om.invoice_no),
                    order_type = COALESCE(NULLIF(v.order_type, ''), om.order_type),
                    avg_payment_status = COALESCE(NULLIF(v.avg_payment_status, ''), om.avg_payment_status),
                    avg_status = COALESCE(NULLIF(v.avg_status, ''), om.avg_status)
                FROM (VALUES ${rowsSql.join(', ')}) AS v(order_no, avg_order_id, invoice_no, order_type, avg_payment_status, avg_status)
                WHERE om.order_no = v.order_no
            `, values);
        }
    }

    /**
     * 📦 Fetches Invoice (items/qty) & Label (name/mobile/pincode/address) in fast batches for given orders.
     */
    async enrichOrdersBatch(orderRows, onProgress = null, { startPct = 82, endPct = 98 } = {}) {
        const targets = (orderRows || []).filter(r => r.order_no && r.avg_order_id);
        if (targets.length === 0) return { enrichedCount: 0 };

        const BATCH_SIZE = 25;
        let enrichedCount = 0;

        for (let i = 0; i < targets.length; i += BATCH_SIZE) {
            const batch = targets.slice(i, i + BATCH_SIZE);
            const avgIds = batch.map(b => b.avg_order_id);
            const idsParam = avgIds.join(',');

            const [billsHtml, labelsHtml] = await Promise.all([
                this.fetchWithAuth(`/AVGControl/orders/print-bills?ids=${idsParam}`).catch(err => {
                    console.warn('⚠️ print-bills batch error:', err.message);
                    return '';
                }),
                this.fetchWithAuth(`/AVGControl/orders/print-labels?ids=${idsParam}`).catch(err => {
                    console.warn('⚠️ print-labels batch error:', err.message);
                    return '';
                })
            ]);

            if (!billsHtml && !labelsHtml) {
                continue;
            }

            const billsMap = parsePrintBillsHtml(billsHtml);
            const { byOrderNo: labelsByOrd, byAvgId: labelsByAvgId } = parsePrintLabelsHtml(labelsHtml);

            const values = [];
            const valueRows = [];

            batch.forEach((row) => {
                const ordNo = row.order_no.toUpperCase().trim();
                const bill = billsMap.get(ordNo) || {};
                const lbl = labelsByOrd.get(ordNo) || labelsByAvgId.get(String(row.avg_order_id)) || {};

                const name = (lbl.name || bill.name || '').trim();
                const mobile = (lbl.mobile || bill.phone || '').trim();
                const pincode = (lbl.pincode || bill.pincode || '').trim();
                const address = (lbl.address || bill.address || '').trim();
                const city = (lbl.city || '').trim();
                const state = (lbl.state || bill.state || '').trim();
                const invoiceNo = (bill.invoice_no || '').trim();
                const itemsJson = JSON.stringify(bill.items || []);

                const off = valueRows.length * 9;
                values.push(ordNo, name, invoiceNo, mobile, pincode, address, city, state, itemsJson);
                valueRows.push(`($${off + 1}, $${off + 2}, $${off + 3}, $${off + 4}, $${off + 5}, $${off + 6}, $${off + 7}, $${off + 8}, $${off + 9}::jsonb)`);
            });

            if (valueRows.length > 0) {
                await pool.query(`
                    UPDATE orders_master AS om
                    SET name = COALESCE(NULLIF(v.name, ''), om.name),
                        invoice_no = COALESCE(NULLIF(v.invoice_no, ''), om.invoice_no),
                        mobile = COALESCE(NULLIF(v.mobile, ''), om.mobile),
                        pincode = COALESCE(NULLIF(v.pincode, ''), om.pincode),
                        address = COALESCE(NULLIF(v.address, ''), om.address),
                        city = COALESCE(NULLIF(v.city, ''), om.city),
                        state = COALESCE(NULLIF(v.state, ''), om.state),
                        items_json = CASE
                            WHEN jsonb_array_length(v.items_json) > 0 THEN v.items_json
                            ELSE COALESCE(om.items_json, '[]'::jsonb)
                        END,
                        details_synced_at = NOW()
                    FROM (VALUES ${valueRows.join(', ')}) AS v(order_no, name, invoice_no, mobile, pincode, address, city, state, items_json)
                    WHERE UPPER(TRIM(om.order_no)) = v.order_no
                `, values);

                await pool.query(`
                    UPDATE main_database AS mb
                    SET name = v.name
                    FROM (VALUES ${valueRows.join(', ')}) AS v(order_no, name, invoice_no, mobile, pincode, address, city, state, items_json)
                    WHERE UPPER(TRIM(mb.order_no)) = v.order_no
                      AND v.name != ''
                      AND COALESCE(mb.name, '') != v.name
                `, values);

                enrichedCount += valueRows.length;
            }

            if (onProgress) {
                const ratio = Math.min(1, enrichedCount / targets.length);
                const percent = Math.round(startPct + ratio * (endPct - startPct));
                onProgress({
                    step: 'enriching',
                    message: `Fetched label name, items, mobile & pincode for ${enrichedCount}/${targets.length} orders...`,
                    percent
                });
            }
        }

        return { enrichedCount };
    }

    /**
     * 🔎 Ensures all given order numbers have avg_order_id populated in DB.
     */
    async resolveAvgOrderIds(orderNos = []) {
        await db.ensureOrdersV2Schema();
        const cleanNos = [...new Set(orderNos.map(n => String(n || '').toUpperCase().trim()).filter(Boolean))];
        if (cleanNos.length === 0) return new Map();

        const res = await pool.query(
            'SELECT order_no, avg_order_id FROM orders_master WHERE order_no = ANY($1::varchar[])',
            [cleanNos]
        );
        const map = new Map();
        let needsFetch = false;
        for (const r of res.rows) {
            if (r.avg_order_id) map.set(r.order_no, r.avg_order_id);
            else needsFetch = true;
        }

        if (needsFetch) {
            const html = await this.fetchAllOrdersHtml();
            const liveOrders = this.parseOrdersFromHtml(html);
            await this.backfillLiveMetadata(liveOrders);
            for (const o of liveOrders) {
                if (o.avg_order_id && cleanNos.includes(o.order_no)) {
                    map.set(o.order_no, o.avg_order_id);
                }
            }
        }
        return map;
    }

    /**
     * 🏷️ Fetches the exact 100x100mm Avira Global Label Slip HTML for single or multiple orders.
     */
    async fetchLabelSlipHtml({ orderIds = [], autoprint = true, backUrl = '/admin/orders/pending' } = {}) {
        await db.ensureOrdersV2Schema();
        const numericIds = orderIds.map(id => parseInt(id, 10)).filter(id => !isNaN(id));
        if (numericIds.length === 0) {
            throw new Error('No valid order IDs selected for slip print.');
        }

        const dbRes = await pool.query(
            'SELECT id, order_no, avg_order_id FROM orders_master WHERE id = ANY($1::int[]) ORDER BY id DESC',
            [numericIds]
        );
        if (dbRes.rows.length === 0) {
            throw new Error('Selected orders were not found.');
        }

        const missingNos = dbRes.rows.filter(r => !r.avg_order_id).map(r => r.order_no);
        const resolvedMap = missingNos.length > 0 ? await this.resolveAvgOrderIds(missingNos) : new Map();

        const avgIds = dbRes.rows
            .map(r => r.avg_order_id || resolvedMap.get((r.order_no || '').toUpperCase().trim()))
            .filter(Boolean);

        if (avgIds.length === 0) {
            throw new Error('Avira Global internal Order ID not found for selected order(s). Please run Sync New Orders first.');
        }

        const targetPath = avgIds.length === 1
            ? `/AVGControl/orders/${avgIds[0]}/label${autoprint ? '?autoprint=1' : ''}`
            : `/AVGControl/orders/print-labels?ids=${avgIds.join(',')}${autoprint ? '&autoprint=1' : ''}`;

        const rawHtml = await this.fetchWithAuth(targetPath);
        return rewriteLabelSlipHtml(rawHtml, { backUrl, autoprint });
    }

    /**
     * 🔄 Backfills missing label name/item/mobile/pincode details for Pending (or All) orders.
     */
    async syncMissingOrderDetails({ scope = 'pending', limit = 0, force = false, onProgress = null } = {}) {
        if (this.isSyncing) {
            const msg = 'Another sync process is already running. Please wait a moment.';
            if (onProgress) onProgress({ step: 'error', message: msg, error: msg });
            return { success: false, message: msg };
        }

        this.isSyncing = true;
        try {
            await db.ensureOrdersV2Schema();
            if (onProgress) {
                onProgress({ step: 'start', mode: 'details', message: 'Checking orders missing label name, items, mobile or pincode...', percent: 5 });
            }

            const scopeFilter = scope === 'all' ? '' : `AND COALESCE(dispatch_status, 'PENDING') IN ('PENDING', 'WAITING', 'RETURNED')`;
            const missingMetaRes = await pool.query(`
                SELECT COUNT(*) as cnt FROM orders_master
                WHERE avg_order_id IS NULL ${scopeFilter}
            `);
            if (parseInt(missingMetaRes.rows[0].cnt || '0', 10) > 0) {
                if (onProgress) {
                    onProgress({ step: 'metadata', message: 'Syncing Avira Order IDs before fetching slips & bills...', percent: 15 });
                }
                const html = await this.fetchAllOrdersHtml(onProgress);
                const liveOrders = this.parseOrdersFromHtml(html);
                await this.backfillLiveMetadata(liveOrders);
            }

            const limitClause = limit > 0 ? `LIMIT ${parseInt(limit, 10)}` : '';
            const detailsCondition = force
                ? '1 = 1'
                : (scope === 'all'
                    ? `(details_synced_at IS NULL OR COALESCE(dispatch_status, 'PENDING') IN ('PENDING', 'WAITING', 'RETURNED'))`
                    : `COALESCE(dispatch_status, 'PENDING') IN ('PENDING', 'WAITING', 'RETURNED')`);
            const targetRes = await pool.query(`
                SELECT order_no, avg_order_id
                FROM orders_master
                WHERE avg_order_id IS NOT NULL
                  AND ${detailsCondition}
                ORDER BY
                    CASE WHEN order_no ~ '^ORD-[0-9]+$' THEN CAST(SUBSTRING(order_no FROM 5) AS INTEGER) ELSE id END DESC
                ${limitClause}
            `);

            if (targetRes.rows.length === 0) {
                if (onProgress) {
                    onProgress({ step: 'done', mode: 'details', message: 'All target orders already have label name, items, mobile & pincode synced!', percent: 100 });
                }
                return { success: true, enrichedCount: 0, message: 'All target orders are already enriched.' };
            }

            const { enrichedCount } = await this.enrichOrdersBatch(targetRes.rows, onProgress, { startPct: 25, endPct: 98 });
            if (onProgress) {
                onProgress({
                    step: 'done',
                    mode: 'details',
                    message: `Synced label name, items, mobile & pincode for ${enrichedCount} orders!`,
                    totalNewAdded: enrichedCount,
                    percent: 100
                });
            }
            return { success: true, enrichedCount };
        } catch (err) {
            console.error('❌ [Sync Order Details Error]:', err.message);
            if (onProgress) onProgress({ step: 'error', message: err.message, error: err.message, percent: 100 });
            return { success: false, message: err.message };
        } finally {
            this.isSyncing = false;
        }
    }

    /**
     * ⚡ OPTION 1: Sync New Orders
     * Fetches all orders via size=all, detects brand new orders, batch inserts into Pending Dispatch,
     * backfills Avira metadata, and enriches item/mobile/pincode details for new & pending orders.
     */
    async syncNewOrders(onProgress = null) {
        if (this.isSyncing) {
            const msg = 'Another sync process is already running. Please wait a moment.';
            if (onProgress) onProgress({ step: 'error', message: msg, error: msg });
            return { success: false, message: msg };
        }

        this.isSyncing = true;
        let totalNewAdded = 0;

        try {
            await db.ensureOrdersV2Schema();
            if (onProgress) {
                onProgress({ step: 'start', mode: 'new', message: 'Connecting to https://aviraglobal.in/AVGControl/orders?status=ALL&size=all...', percent: 10 });
            }

            // Fetch all orders using size=all in 1 lightning-fast request
            const html = await this.fetchAllOrdersHtml(onProgress);
            if (onProgress) {
                onProgress({ step: 'parsing', message: 'Received live catalog. Parsing orders...', percent: 35 });
            }

            const liveOrders = this.parseOrdersFromHtml(html);
            if (onProgress) {
                onProgress({ step: 'checking', message: `Parsed ${liveOrders.length} orders from Avira. Checking for new records...`, percent: 50 });
            }

            // Backfill avg_order_id / invoice_no / order_type / avg_status for existing rows missing metadata
            await this.backfillLiveMetadata(liveOrders);

            // Get existing order_no set from database
            const existingRes = await pool.query('SELECT order_no FROM orders_master WHERE order_no IS NOT NULL');
            const existingOrderNos = new Set(existingRes.rows.map(r => r.order_no));

            // Find new orders that are not in database yet
            const newOrdersToInsert = liveOrders.filter(o => o.order_no && !existingOrderNos.has(o.order_no));

            if (newOrdersToInsert.length > 0) {
                if (onProgress) {
                    onProgress({ step: 'inserting', message: `Found ${newOrdersToInsert.length} new orders! Saving into Pending Dispatch...`, percent: 60 });
                }

                const trackingMap = await this.getTrackingVaultMap();
                const CHUNK_SIZE = 50;
                for (let i = 0; i < newOrdersToInsert.length; i += CHUNK_SIZE) {
                    const chunk = newOrdersToInsert.slice(i, i + CHUNK_SIZE);
                    await this.upsertOrdersChunk(chunk, trackingMap);
                    totalNewAdded += chunk.length;
                }

                // Refresh Customer directory if any new order belongs to a member not yet in customers table
                const newMembers = [...new Set(newOrdersToInsert.map(o => (o.member_id || '').toUpperCase().trim()).filter(Boolean))];
                if (newMembers.length > 0) {
                    const foundCustRes = await pool.query(
                        'SELECT UPPER(member_id) as m FROM customers WHERE UPPER(member_id) = ANY($1::varchar[])',
                        [newMembers]
                    );
                    const foundSet = new Set(foundCustRes.rows.map(r => r.m));
                    if (newMembers.some(m => !foundSet.has(m))) {
                        try {
                            const customerSyncBot = require('./customer_sync');
                            if (!customerSyncBot.isSyncing) {
                                if (onProgress) {
                                    onProgress({ step: 'customers', message: 'Syncing customer mobile numbers for new members...', percent: 68 });
                                }
                                await customerSyncBot.syncMembers();
                            }
                        } catch (custErr) {
                            console.warn('⚠️ Customer sync during new orders notice:', custErr.message);
                        }
                    }
                }
            }

            // Always enrich 100% of newly inserted orders first + up to 50 older Pending orders missing details
            const newlyInsertedTargets = newOrdersToInsert
                .filter(o => o.order_no && o.avg_order_id)
                .map(o => ({ order_no: o.order_no, avg_order_id: o.avg_order_id }));

            const pendingBacklogRes = await pool.query(`
                SELECT order_no, avg_order_id
                FROM orders_master
                WHERE avg_order_id IS NOT NULL
                  AND (
                      COALESCE(dispatch_status, 'PENDING') = 'PENDING'
                      OR details_synced_at IS NULL
                  )
                ORDER BY
                    CASE WHEN COALESCE(dispatch_status, 'PENDING') = 'PENDING' THEN 0 ELSE 1 END ASC,
                    CASE WHEN order_no ~ '^ORD-[0-9]+$' THEN CAST(SUBSTRING(order_no FROM 5) AS INTEGER) ELSE id END DESC
                LIMIT 50
            `);

            const seenOrderNos = new Set();
            const toEnrich = [];
            for (const row of [...newlyInsertedTargets, ...pendingBacklogRes.rows]) {
                const key = (row.order_no || '').toUpperCase().trim();
                if (key && row.avg_order_id && !seenOrderNos.has(key)) {
                    seenOrderNos.add(key);
                    toEnrich.push({ order_no: key, avg_order_id: row.avg_order_id });
                }
            }

            if (toEnrich.length > 0) {
                if (onProgress) {
                    onProgress({ step: 'enriching', message: `Fetching Label Name, Pincode, Mobile, Items & Qty for ${toEnrich.length} orders...`, percent: 76 });
                }
                await this.enrichOrdersBatch(toEnrich, onProgress, { startPct: 78, endPct: 98 });
            }

            const totalInDbRes = await pool.query('SELECT count(*) FROM orders_master');
            const totalInDb = parseInt(totalInDbRes.rows[0].count, 10);

            this.lastSyncStatus = {
                lastRun: new Date(),
                success: true,
                mode: 'new',
                message: totalNewAdded > 0 
                    ? `Sync Complete! Added ${totalNewAdded} new orders to Pending Dispatch. Total in DB: ${totalInDb}.`
                    : `System is already up to date! All ${totalInDb} orders are in sync.`,
                newOrdersAdded: totalNewAdded,
                totalOrdersInDb: totalInDb,
                error: null
            };

            logger.aviraglobal(
                'SUCCESS', 
                totalNewAdded > 0 
                    ? `Incremental Check: Successfully imported ${totalNewAdded} new orders. Total in DB: ${totalInDb}.` 
                    : `Incremental Check: Catalog is 100% up to date. (${totalInDb} orders in DB).`,
                { newOrdersAdded: totalNewAdded, totalOrdersInDb: totalInDb, mode: 'new' }
            );

            if (onProgress) {
                onProgress({
                    step: 'done',
                    mode: 'new',
                    message: totalNewAdded > 0 
                        ? `Sync complete! Added ${totalNewAdded} new orders to Pending Dispatch. Total: ${totalInDb}.`
                        : `System is completely up to date! All ${totalInDb} orders are in sync.`,
                    totalNewAdded,
                    newOrdersAdded: totalNewAdded,
                    totalInDb,
                    percent: 100
                });
            }

            return this.lastSyncStatus;

        } catch (err) {
            console.error('❌ [Sync New Orders Error]:', err.message);
            logger.aviraglobal('ERROR', `Incremental Sync Failed: ${err.message}`, { error: err.message, mode: 'new' });
            this.lastSyncStatus = {
                lastRun: new Date(),
                success: false,
                mode: 'new',
                message: err.message,
                newOrdersAdded: totalNewAdded,
                totalOrdersInDb: 0,
                error: err.message
            };
            if (onProgress) {
                onProgress({ step: 'error', message: err.message, error: err.message, percent: 100 });
            }
            return this.lastSyncStatus;
        } finally {
            this.isSyncing = false;
        }
    }

    /**
     * 🧹 OPTION 2: Wipe and Sync All
     * Clears all old orders from orders_master, pulls entire catalog via size=all in 1 single shot.
     */
    async wipeAndSyncAll(onProgress = null) {
        if (this.isSyncing) {
            const msg = 'Another sync process is already running. Please wait a moment.';
            if (onProgress) onProgress({ step: 'error', message: msg, error: msg });
            return { success: false, message: msg };
        }

        this.isSyncing = true;
        let totalNewAdded = 0;

        try {
            await db.ensureOrdersV2Schema();
            if (onProgress) {
                onProgress({ step: 'start', mode: 'wipe_all', message: 'Initiating Full Wipe & Fresh Sync from size=all...', percent: 5 });
            }

            // Step 1: Snapshot and preserve all tracking numbers in Vault
            if (onProgress) {
                onProgress({ step: 'snapshot', message: 'Preserving tracking numbers in Tracking Vault...', percent: 8 });
            }
            const trackingMap = await this.getTrackingVaultMap();

            // Step 2: Wipe existing orders immediately
            if (onProgress) {
                onProgress({ step: 'wipe', message: 'Wiping old records from Orders Master & Master Database...', percent: 16 });
            }
            await pool.query('DELETE FROM orders_master');
            await pool.query('TRUNCATE TABLE main_database RESTART IDENTITY');

            // Step 3: Fetch all orders from size=all in 1 single request
            if (onProgress) {
                onProgress({ step: 'fetching', message: 'Fetching entire catalog from https://aviraglobal.in/AVGControl/orders?status=ALL&size=all...', percent: 35 });
            }
            const html = await this.fetchAllOrdersHtml(onProgress);

            if (onProgress) {
                onProgress({ step: 'parsing', message: 'Parsing all orders...', percent: 60 });
            }
            const allOrders = this.parseOrdersFromHtml(html);

            if (onProgress) {
                onProgress({ step: 'inserting', message: `Parsed ${allOrders.length} orders! Restoring orders with preserved tracking numbers...`, percent: 75 });
            }

            // Step 4: Fast Batch insert in chunks of 100 with preserved tracking numbers!
            const CHUNK_SIZE = 100;
            for (let i = 0; i < allOrders.length; i += CHUNK_SIZE) {
                const chunk = allOrders.slice(i, i + CHUNK_SIZE);
                await this.upsertOrdersChunk(chunk, trackingMap);

                totalNewAdded += chunk.length;
                const progressPct = Math.min(96, Math.round(75 + (totalNewAdded / allOrders.length) * 21));
                if (onProgress) {
                    onProgress({
                        step: 'inserting',
                        message: `Saved ${totalNewAdded}/${allOrders.length} orders into database...`,
                        totalNewAdded,
                        percent: progressPct
                    });
                }
            }

            const totalInDbRes = await pool.query('SELECT count(*) FROM orders_master');
            const totalInDb = parseInt(totalInDbRes.rows[0].count, 10);

            this.lastSyncStatus = {
                lastRun: new Date(),
                success: true,
                mode: 'wipe_all',
                message: `Wipe & Sync Complete! Successfully imported all ${totalNewAdded} orders in 1 shot.`,
                newOrdersAdded: totalNewAdded,
                totalOrdersInDb: totalInDb,
                error: null
            };

            logger.aviraglobal(
                'SUCCESS', 
                `Wipe & Sync All Complete: Successfully imported all ${totalNewAdded} orders in 1 shot. Total in DB: ${totalInDb}.`,
                { totalOrdersInDb: totalInDb, totalNewAdded, mode: 'wipe_all' }
            );

            if (onProgress) {
                onProgress({
                    step: 'done',
                    mode: 'wipe_all',
                    message: `Complete! All ${totalInDb} orders successfully imported from size=all in 1 shot!`,
                    newOrdersAdded: totalNewAdded,
                    totalNewAdded,
                    totalInDb,
                    percent: 100
                });
            }

            return this.lastSyncStatus;

        } catch (err) {
            console.error('❌ [Wipe & Sync All Error]:', err.message);
            logger.aviraglobal('ERROR', `Wipe & Sync All Failed: ${err.message}`, { error: err.message, mode: 'wipe_all' });
            this.lastSyncStatus = {
                lastRun: new Date(),
                success: false,
                mode: 'wipe_all',
                message: err.message,
                newOrdersAdded: totalNewAdded,
                totalOrdersInDb: 0,
                error: err.message
            };
            if (onProgress) {
                onProgress({ step: 'error', message: err.message, error: err.message, percent: 100 });
            }
            return this.lastSyncStatus;
        } finally {
            this.isSyncing = false;
        }
    }

    /**
     * 💾 Loads persisted bot configuration from database on boot
     */
    async loadSettingsFromDb() {
        try {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS bot_settings (
                    key VARCHAR(50) PRIMARY KEY,
                    value TEXT,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                );
            `);
            const res = await pool.query("SELECT key, value FROM bot_settings WHERE key IN ('sync_interval_minutes', 'is_auto_sync_enabled')");
            res.rows.forEach(r => {
                if (r.key === 'sync_interval_minutes') {
                    const parsed = parseInt(r.value, 10);
                    if (!isNaN(parsed) && parsed >= 1 && parsed <= 1440) {
                        this.syncIntervalMinutes = parsed;
                    }
                }
                if (r.key === 'is_auto_sync_enabled') {
                    this.isAutoSyncEnabled = (r.value === 'true' || r.value === '1');
                }
            });
        } catch (e) {
            console.warn('⚠️ Could not load bot_settings from DB:', e.message);
        }
    }

    /**
     * 🔄 Restarts the interval timer with current syncIntervalMinutes
     */
    restartIntervalTimer() {
        if (this.intervalHandle) {
            clearInterval(this.intervalHandle);
            this.intervalHandle = null;
        }

        const intervalMs = Math.max(1, this.syncIntervalMinutes) * 60 * 1000;
        this.intervalHandle = setInterval(() => {
            if (!this.isAutoSyncEnabled) {
                console.log(`⏸️ [Avira Sync Bot] ${this.syncIntervalMinutes}m timer fired but auto-sync is PAUSED. Skipping.`);
                return;
            }
            this.syncNewOrders().catch(e => console.warn('Background sync notice:', e.message));
        }, intervalMs);
    }

    /**
     * ⏱️ Customizes the sync interval in minutes and restarts the background timer
     */
    async setIntervalMinutes(minutes) {
        const parsed = parseInt(minutes, 10);
        if (isNaN(parsed) || parsed < 1 || parsed > 1440) {
            throw new Error('Sync interval must be between 1 and 1440 minutes.');
        }
        this.syncIntervalMinutes = parsed;
        this.restartIntervalTimer();

        try {
            await pool.query(`
                INSERT INTO bot_settings (key, value, updated_at) 
                VALUES ('sync_interval_minutes', $1, NOW())
                ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
            `, [parsed.toString()]);
        } catch (e) {
            console.warn('Could not persist interval to DB:', e.message);
        }

        logger.aviraglobal('INFO', `Timer interval updated to every ${this.syncIntervalMinutes} minutes.`, { intervalMinutes: this.syncIntervalMinutes });

        return { 
            success: true, 
            syncIntervalMinutes: this.syncIntervalMinutes, 
            isAutoSyncEnabled: this.isAutoSyncEnabled,
            message: `Sync interval successfully updated to every ${this.syncIntervalMinutes} minutes.` 
        };
    }

    /**
     * 🎛️ Explicitly sets the bot start/stop (active/paused) state
     */
    async setBotState(enabled) {
        this.isAutoSyncEnabled = Boolean(enabled);
        console.log(`🎛️ [Avira Sync Bot] Auto-sync state set to: ${this.isAutoSyncEnabled ? `ACTIVE (${this.syncIntervalMinutes}m)` : 'PAUSED'}`);
        
        try {
            await pool.query(`
                INSERT INTO bot_settings (key, value, updated_at) 
                VALUES ('is_auto_sync_enabled', $1, NOW())
                ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
            `, [this.isAutoSyncEnabled.toString()]);
        } catch (e) {}

        logger.aviraglobal('INFO', `Bot daemon state changed to: ${this.isAutoSyncEnabled ? `ACTIVE (${this.syncIntervalMinutes}m)` : 'PAUSED'}.`, { isAutoSyncEnabled: this.isAutoSyncEnabled, intervalMinutes: this.syncIntervalMinutes });

        return { 
            success: true,
            isAutoSyncEnabled: this.isAutoSyncEnabled, 
            syncIntervalMinutes: this.syncIntervalMinutes,
            message: this.isAutoSyncEnabled ? `Auto-sync is now Active (every ${this.syncIntervalMinutes} mins)` : 'Auto-sync has been Paused'
        };
    }

    /**
     * ⏸️ Pauses background auto-sync
     */
    async pauseAutoSync() {
        return this.setBotState(false);
    }

    /**
     * ▶️ Resumes background auto-sync
     */
    async resumeAutoSync() {
        return this.setBotState(true);
    }

    /**
     * 🔄 Toggles background auto-sync on/off
     */
    async toggleAutoSync() {
        return this.setBotState(!this.isAutoSyncEnabled);
    }

    /**
     * 📊 Returns current sync status
     */
    async getStatus() {
        const totalInDb = await pool.query('SELECT count(*) FROM orders_master').catch(() => ({ rows: [{ count: 0 }] }));
        return {
            ...this.lastSyncStatus,
            isAutoSyncEnabled: this.isAutoSyncEnabled,
            totalOrdersInDb: parseInt(totalInDb.rows[0].count, 10),
            syncIntervalMinutes: this.syncIntervalMinutes,
            baseUrl: this.baseUrl,
            email: this.email,
            isSyncing: this.isSyncing
        };
    }

    /**
     * ⏱️ Starts the automated background timer bot (syncs new orders quietly)
     */
    async startBackgroundBot() {
        await this.loadSettingsFromDb();

        if (this.intervalHandle) {
            clearInterval(this.intervalHandle);
        }

        const intervalMs = Math.max(1, this.syncIntervalMinutes) * 60 * 1000;
        console.log(`🚀 [Avira Sync Bot] Initialized. Auto-checking every ${this.syncIntervalMinutes} minutes (Active: ${this.isAutoSyncEnabled}).`);

        // Initial background check after 10 seconds of server boot
        setTimeout(() => {
            if (!this.isAutoSyncEnabled) return;
            this.syncNewOrders().catch(e => console.warn('Background sync notice:', e.message));
        }, 10000);

        // Recurring interval
        this.intervalHandle = setInterval(() => {
            if (!this.isAutoSyncEnabled) {
                console.log(`⏸️ [Avira Sync Bot] ${this.syncIntervalMinutes}-minute timer fired but auto-sync is PAUSED. Skipping.`);
                return;
            }
            this.syncNewOrders().catch(e => console.warn('Background sync notice:', e.message));
        }, intervalMs);
    }
}

module.exports = new AviraOrderSyncBot();
