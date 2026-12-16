/**
 * Fast Consignment-Wise & Article Tracking Report Engine
 * Replaces slow row-by-row LATERAL joins with single-pass CTE hash joins + short cache.
 */

const db = require('../db');
const pool = db.pool || db;

const SUMMARY_CACHE_TTL_MS = 30 * 1000;
let summaryCache = null;
let summaryPromise = null;

const MONTHS_MAP = {
    jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
    jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
};

function parseCalendarDateScore(raw) {
    const str = String(raw || '').trim();
    if (!str) return 0;
    // Matches "16 Dec 2026" or "16 Dec, 2026"
    let m = str.match(/^(\d{1,2})\s+([A-Za-z]{3})[a-z]*[\s,]+(\d{4})/);
    if (m) {
        const day = Number(m[1]);
        const month = MONTHS_MAP[m[2].toLowerCase()] || 0;
        const year = Number(m[3]);
        if (year && month && day) return year * 10000 + month * 100 + day;
    }
    // Matches "16-12-2026" or "16/12/2026"
    m = str.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})/);
    if (m) {
        const day = Number(m[1]);
        const month = Number(m[2]);
        const year = Number(m[3]);
        if (year && month && day) return year * 10000 + month * 100 + day;
    }
    // Matches ISO "2026-12-16"
    m = str.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
    if (m) {
        return Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]);
    }
    return 0;
}

function extractOrderNum(orderNo, fallbackId) {
    const m = String(orderNo || '').match(/(\d+)/);
    return m ? Number(m[1]) : Number(fallbackId || 0);
}

function extractBarcode(raw) {
    const m = String(raw || '').toUpperCase().match(/([A-Z]{2}[0-9]{9}[A-Z]{2})/);
    return m ? m[1] : '';
}

function classifyArticleStatus(rawStatus) {
    const raw = String(rawStatus || '').trim();
    const low = raw.toLowerCase();
    if (!raw || low === 'pending' || low.includes('awaiting first scan')) {
        return { key: 'pending', label: 'Pending / Awaiting Scan' };
    }
    if (low.includes('return') || low.includes('rto')) {
        return { key: 'returned', label: 'Returned' };
    }
    if (low.includes('delivered') && !/(undeliver|non.?deliver|not deliver)/.test(low)) {
        return { key: 'delivered', label: 'Delivered' };
    }
    if (low.includes('out for delivery')) {
        return { key: 'out_for_delivery', label: 'Out for Delivery' };
    }
    if (low.includes('dispatch')) {
        return { key: 'dispatched', label: 'Item Dispatched' };
    }
    if (low.includes('hold')) {
        return { key: 'on_hold', label: 'On Hold' };
    }
    return { key: 'in_transit', label: raw || 'In Transit' };
}

function invalidateArticleReportCache() {
    summaryCache = null;
}

const FAST_JOINED_CTE = `
    WITH parent_map AS (
        SELECT UPPER(TRIM(order_no)) AS ord_no,
               tracking_no,
               india_post_status,
               india_post_event,
               india_post_destination,
               india_post_booked_date,
               india_post_delivery_date,
               india_post_synced_at
        FROM orders_master
        WHERE tracking_no ~ '[A-Za-z]{2}[0-9]{9}[A-Za-z]{2}'
    ),
    cp_ord_map AS (
        SELECT DISTINCT ON (UPPER(TRIM(order_no)))
            UPPER(TRIM(order_no)) AS ord_no,
            consignment_id
        FROM consignment_parcels
        WHERE order_no IS NOT NULL AND TRIM(order_no) != ''
        ORDER BY UPPER(TRIM(order_no)), id DESC
    ),
    cp_trk_map AS (
        SELECT DISTINCT ON (UPPER((regexp_match(tracking, '([A-Za-z]{2}[0-9]{9}[A-Za-z]{2})'))[1]))
            UPPER((regexp_match(tracking, '([A-Za-z]{2}[0-9]{9}[A-Za-z]{2})'))[1]) AS trk,
            consignment_id
        FROM consignment_parcels
        WHERE tracking ~ '[A-Za-z]{2}[0-9]{9}[A-Za-z]{2}'
        ORDER BY UPPER((regexp_match(tracking, '([A-Za-z]{2}[0-9]{9}[A-Za-z]{2})'))[1]), id DESC
    ),
    mb_map AS (
        SELECT DISTINCT ON (UPPER(TRIM(tracking)))
            UPPER(TRIM(tracking)) AS trk,
            consignment_id,
            delivery_status,
            destination,
            booked_date,
            delivery_date,
            last_sync_time
        FROM main_database
        WHERE tracking ~ '^[A-Za-z]{2}[0-9]{9}[A-Za-z]{2}$'
        ORDER BY UPPER(TRIM(tracking)), sr_no DESC
    ),
    base AS (
        SELECT
            om.id,
            om.order_no,
            om.order_date,
            om.member_id,
            om.name,
            om.mobile,
            om.pincode,
            om.city,
            om.state,
            om.amount,
            om.tracking_no,
            om.with_order_no,
            om.dispatch_status,
            om.avg_status,
            COALESCE(
                NULLIF(UPPER((regexp_match(om.tracking_no, '([A-Za-z]{2}[0-9]{9}[A-Za-z]{2})'))[1]), ''),
                UPPER((regexp_match(pm.tracking_no, '([A-Za-z]{2}[0-9]{9}[A-Za-z]{2})'))[1])
            ) AS barcode,
            COALESCE(NULLIF(TRIM(om.india_post_status), ''), NULLIF(TRIM(pm.india_post_status), '')) AS ip_status,
            COALESCE(NULLIF(TRIM(om.india_post_event), ''), NULLIF(TRIM(pm.india_post_event), '')) AS ip_event,
            COALESCE(NULLIF(TRIM(om.india_post_destination), ''), NULLIF(TRIM(pm.india_post_destination), '')) AS ip_destination,
            COALESCE(NULLIF(TRIM(om.india_post_booked_date), ''), NULLIF(TRIM(pm.india_post_booked_date), '')) AS ip_booked_date,
            COALESCE(NULLIF(TRIM(om.india_post_delivery_date), ''), NULLIF(TRIM(pm.india_post_delivery_date), '')) AS ip_delivery_date,
            COALESCE(om.india_post_synced_at, pm.india_post_synced_at) AS ip_synced_at
        FROM orders_master om
        LEFT JOIN parent_map pm
            ON (om.with_order_no IS NOT NULL AND TRIM(om.with_order_no) != '' AND UPPER(TRIM(om.with_order_no)) = pm.ord_no)
        WHERE om.tracking_no ~ '[A-Za-z]{2}[0-9]{9}[A-Za-z]{2}'
           OR pm.tracking_no ~ '[A-Za-z]{2}[0-9]{9}[A-Za-z]{2}'
    )
    SELECT
        b.*,
        mb.delivery_status AS mb_delivery_status,
        mb.destination AS mb_destination,
        mb.booked_date AS mb_booked_date,
        mb.delivery_date AS mb_delivery_date,
        mb.last_sync_time AS mb_synced_at,
        c.id AS consignment_id,
        c.consignment_no,
        c.title AS consignment_title,
        c.dispatch_date AS consignment_dispatch_date
    FROM base b
    LEFT JOIN cp_ord_map cpo ON UPPER(TRIM(b.order_no)) = cpo.ord_no
    LEFT JOIN cp_trk_map cpt ON b.barcode = cpt.trk
    LEFT JOIN mb_map mb ON b.barcode = mb.trk
    LEFT JOIN consignments c ON c.id = COALESCE(cpo.consignment_id, cpt.consignment_id, mb.consignment_id)
`;

function buildReportStructures(rows) {
    const uniqueBarcodeState = new Map();
    const consignmentMap = new Map();
    const allArticles = [];
    const kpis = {
        totalArticles: 0,
        uniqueBarcodes: 0,
        totalConsignments: 0,
        deliveredCount: 0,
        outForDeliveryCount: 0,
        inTransitCount: 0,
        dispatchedCount: 0,
        returnedCount: 0,
        pendingCount: 0,
        botSkippedBarcodes: 0,
        botActiveTrackBarcodes: 0,
        aviraDeliveredMismatchCount: 0
    };

    for (const r of rows) {
        const barcode = String(r.barcode || '').trim().toUpperCase();
        if (!barcode) continue;

        const chosenStatus = r.ip_status || r.mb_delivery_status || 'Pending';
        const classified = classifyArticleStatus(chosenStatus);
        const bookedDate = r.ip_booked_date || r.mb_booked_date || '';
        const deliveryDate = r.ip_delivery_date || r.mb_delivery_date || '';
        const destination = r.ip_destination || r.mb_destination || r.city || r.state || '';
        const latestEvent = r.ip_event || '';
        const syncedAtRaw = r.ip_synced_at || r.mb_synced_at || null;
        const avgStatus = String(r.avg_status || 'PENDING').trim().toUpperCase();
        const isDelivered = classified.key === 'delivered';
        const isSkippedByBot = isDelivered;

        kpis.totalArticles++;
        if (classified.key === 'delivered') kpis.deliveredCount++;
        else if (classified.key === 'out_for_delivery') kpis.outForDeliveryCount++;
        else if (classified.key === 'dispatched') kpis.dispatchedCount++;
        else if (classified.key === 'returned') kpis.returnedCount++;
        else if (classified.key === 'pending') kpis.pendingCount++;
        else kpis.inTransitCount++;

        if (isDelivered && !['DELIVERED', 'CANCELLED', 'RETURNED'].includes(avgStatus)) {
            kpis.aviraDeliveredMismatchCount++;
        }

        if (!uniqueBarcodeState.has(barcode)) {
            uniqueBarcodeState.set(barcode, isSkippedByBot);
        } else if (isSkippedByBot) {
            uniqueBarcodeState.set(barcode, true);
        }

        const cId = r.consignment_id ? Number(r.consignment_id) : null;
        const cKey = cId ? String(cId) : 'unassigned';
        const cNo = r.consignment_no || (cId ? `CN-${cId}` : 'DIRECT');
        const cTitle = r.consignment_title || (cId ? `Consignment #${cId}` : 'Direct / Unassigned Dispatches');
        const cDate = r.consignment_dispatch_date || '';

        if (!consignmentMap.has(cKey)) {
            consignmentMap.set(cKey, {
                consignment_key: cKey,
                consignment_id: cId,
                consignment_no: cNo,
                title: cTitle,
                dispatch_date: cDate,
                totalOrders: 0,
                barcodeStatusMap: new Map(),
                aviraDeliveredBarcodeSet: new Set()
            });
        }
        const grp = consignmentMap.get(cKey);
        grp.totalOrders++;
        const prevKey = grp.barcodeStatusMap.get(barcode);
        if (!prevKey || classified.key === 'delivered' || prevKey === 'pending') {
            grp.barcodeStatusMap.set(barcode, classified.key);
        }
        if (avgStatus === 'DELIVERED') grp.aviraDeliveredBarcodeSet.add(barcode);

        allArticles.push({
            id: r.id,
            order_no: r.order_no || '',
            order_date: r.order_date || '',
            member_id: r.member_id || '',
            name: r.name || 'Customer',
            mobile: r.mobile || '',
            pincode: r.pincode || '',
            city: r.city || '',
            state: r.state || '',
            amount: Number(r.amount || 0),
            barcode,
            raw_tracking: r.tracking_no || barcode,
            with_order_no: r.with_order_no || null,
            consignment_id: cId,
            consignment_key: cKey,
            consignment_no: cNo,
            consignment_title: cTitle,
            consignment_dispatch_date: cDate,
            dispatch_status: String(r.dispatch_status || 'DISPATCHED').toUpperCase(),
            avg_status: avgStatus,
            status_key: classified.key,
            status_label: classified.label,
            booked_date: bookedDate,
            delivery_date: deliveryDate,
            destination,
            latest_event: latestEvent,
            synced_at: syncedAtRaw ? new Date(syncedAtRaw).toISOString() : null,
            is_delivered: isDelivered,
            skipped_by_bot: isSkippedByBot
        });
    }

    kpis.uniqueBarcodes = uniqueBarcodeState.size;
    for (const skipped of uniqueBarcodeState.values()) {
        if (skipped) kpis.botSkippedBarcodes++;
        else kpis.botActiveTrackBarcodes++;
    }

    const consignments = [...consignmentMap.values()]
        .map((g) => {
            let deliveredCount = 0;
            let outForDeliveryCount = 0;
            let inTransitCount = 0;
            let dispatchedCount = 0;
            let returnedCount = 0;
            let pendingCount = 0;
            for (const stKey of g.barcodeStatusMap.values()) {
                if (stKey === 'delivered') deliveredCount++;
                else if (stKey === 'out_for_delivery') outForDeliveryCount++;
                else if (stKey === 'dispatched') dispatchedCount++;
                else if (stKey === 'returned') returnedCount++;
                else if (stKey === 'pending') pendingCount++;
                else inTransitCount++;
            }
            const totalParcels = g.barcodeStatusMap.size;
            return {
                consignment_key: g.consignment_key,
                consignment_id: g.consignment_id,
                consignment_no: g.consignment_no,
                title: g.title,
                dispatch_date: g.dispatch_date,
                totalParcels,
                uniqueBarcodes: totalParcels,
                totalOrders: g.totalOrders,
                linkedWithCount: Math.max(0, g.totalOrders - totalParcels),
                deliveredCount,
                outForDeliveryCount,
                inTransitCount,
                dispatchedCount,
                returnedCount,
                pendingCount,
                activeCount: totalParcels - deliveredCount,
                aviraDeliveredCount: g.aviraDeliveredBarcodeSet.size,
                deliveryPct: totalParcels > 0 ? Math.round((deliveredCount / totalParcels) * 100) : 0
            };
        })
        .sort((a, b) => {
            if (a.consignment_id === null) return 1;
            if (b.consignment_id === null) return -1;
            return b.consignment_id - a.consignment_id;
        });

    kpis.totalConsignments = consignments.filter((c) => c.consignment_id !== null).length;

    const latestDeliveredAll = allArticles
        .filter((a) => a.is_delivered)
        .map((a) => ({
            ...a,
            _delivScore: parseCalendarDateScore(a.delivery_date),
            _syncedMs: a.synced_at ? Date.parse(a.synced_at) || 0 : 0,
            _ordNum: extractOrderNum(a.order_no, a.id)
        }))
        .sort((a, b) => {
            if (b._delivScore !== a._delivScore) return b._delivScore - a._delivScore;
            if (b._syncedMs !== a._syncedMs) return b._syncedMs - a._syncedMs;
            return b._ordNum - a._ordNum;
        })
        .map(({ _delivScore, _syncedMs, _ordNum, ...rest }) => rest);

    const recentDeliveryDates = [];
    const seenDates = new Set();
    for (const a of latestDeliveredAll) {
        const d = String(a.delivery_date || '').trim();
        if (d && !seenDates.has(d)) {
            seenDates.add(d);
            recentDeliveryDates.push(d);
            if (recentDeliveryDates.length >= 6) break;
        }
    }

    return { kpis, consignments, allArticles, latestDeliveredAll, recentDeliveryDates };
}

async function loadFastDataset({ forceRefresh = false } = {}) {
    if (!forceRefresh && summaryCache && (Date.now() - summaryCache.loadedAtMs < SUMMARY_CACHE_TTL_MS)) {
        return summaryCache;
    }
    if (summaryPromise) {
        return await summaryPromise;
    }

    summaryPromise = (async () => {
        try {
            const res = await pool.query(`
                ${FAST_JOINED_CTE}
                ORDER BY CASE WHEN b.order_no ~ '^ORD-[0-9]+$' THEN CAST(SUBSTRING(b.order_no FROM 5) AS INTEGER) ELSE b.id END DESC
            `);
            const built = buildReportStructures(res.rows);
            summaryCache = {
                ...built,
                loadedAtMs: Date.now()
            };
            return summaryCache;
        } finally {
            summaryPromise = null;
        }
    })();

    return await summaryPromise;
}

async function getConsignmentSummary({ search = '', latestLimit = 30, forceRefresh = false } = {}) {
    const data = await loadFastDataset({ forceRefresh });
    const q = String(search || '').trim().toLowerCase();
    const filteredConsignments = q
        ? data.consignments.filter((cn) => `${cn.consignment_no} ${cn.title} ${cn.dispatch_date}`.toLowerCase().includes(q))
        : data.consignments;

    const safeLimit = Math.min(500, Math.max(1, Number(latestLimit) || 30));

    return {
        kpis: data.kpis,
        consignments: filteredConsignments,
        totalConsignmentsCount: data.consignments.length,
        latestDelivered: data.latestDeliveredAll.slice(0, safeLimit),
        totalDeliveredCount: data.latestDeliveredAll.length,
        recentDeliveryDates: data.recentDeliveryDates
    };
}

async function getLatestDelivered({ limit = 50, search = '', date = '', forceRefresh = false } = {}) {
    const data = await loadFastDataset({ forceRefresh });
    const cleanDate = String(date || '').trim().toLowerCase();
    const cleanSearch = String(search || '').trim().toLowerCase();

    const filtered = data.latestDeliveredAll.filter((item) => {
        if (cleanDate && String(item.delivery_date || '').trim().toLowerCase() !== cleanDate) {
            return false;
        }
        if (cleanSearch) {
            const hay = `${item.order_no} ${item.barcode} ${item.name} ${item.member_id} ${item.mobile} ${item.consignment_no} ${item.consignment_title} ${item.destination} ${item.delivery_date} ${item.pincode} ${item.latest_event}`.toLowerCase();
            if (!hay.includes(cleanSearch)) return false;
        }
        return true;
    });

    const parsedLimit = Number(limit);
    const safeLimit = parsedLimit === 0 || String(limit).toLowerCase() === 'all'
        ? filtered.length
        : Math.min(500, Math.max(1, parsedLimit || 50));

    return {
        latestDelivered: filtered.slice(0, safeLimit),
        matchedCount: filtered.length,
        totalDeliveredCount: data.latestDeliveredAll.length,
        recentDeliveryDates: data.recentDeliveryDates,
        kpis: data.kpis
    };
}

async function getArticleReport({ statusFilter = 'all', consignmentFilter = 'all', search = '', forceRefresh = false } = {}) {
    const data = await loadFastDataset({ forceRefresh });
    const cleanStatus = String(statusFilter || 'all').trim().toLowerCase();
    const cleanCons = String(consignmentFilter || 'all').trim().toLowerCase();
    const cleanSearch = String(search || '').trim().toLowerCase();

    const filteredArticles = data.allArticles.filter((item) => {
        if (cleanCons !== 'all' && item.consignment_key !== cleanCons) {
            return false;
        }
        if (cleanStatus !== 'all') {
            if (cleanStatus === 'active_track') {
                if (item.is_delivered) return false;
            } else if (item.status_key !== cleanStatus) {
                return false;
            }
        }
        if (cleanSearch) {
            const hay = `${item.order_no} ${item.barcode} ${item.name} ${item.member_id} ${item.mobile} ${item.consignment_no} ${item.consignment_title} ${item.destination} ${item.pincode} ${item.status_label} ${item.latest_event}`.toLowerCase();
            if (!hay.includes(cleanSearch)) return false;
        }
        return true;
    });

    return {
        kpis: data.kpis,
        consignments: data.consignments,
        articles: filteredArticles,
        totalUnfilteredCount: data.allArticles.length
    };
}

module.exports = {
    getConsignmentSummary,
    getLatestDelivered,
    getArticleReport,
    invalidateArticleReportCache,
    extractBarcode,
    classifyArticleStatus
};
