/**
 * Fast Consignment-Wise & Article Tracking Report Engine
 * Replaces slow row-by-row LATERAL joins with single-pass CTE hash joins + short cache.
 */

const db = require('../db');
const pool = db.pool || db;
const { IST_OFFSET_MS } = require('./schedule_helpers');

const SUMMARY_CACHE_TTL_MS = 30 * 1000;
let summaryCache = null;
let summaryPromise = null;
let returnNotifSchemaPromise = null;
const SEARCH_HAYSTACK_MAP = new WeakMap();

const MONTHS_MAP = {
    jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
    jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
};
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const STATE_TYPO_MAP = {
    GUJRAT: 'GUJARAT',
    CHATTISGARH: 'CHHATTISGARH',
    MADHYAPRADESH: 'MADHYA PRADESH',
    UTTRAKHAND: 'UTTARAKHAND',
    HIMACHAL: 'HIMACHAL PRADESH',
    'NEW DELHI': 'DELHI',
    NCT: 'DELHI',
    'NCT OF DELHI': 'DELHI',
    JAMMUKASHMIR: 'JAMMU & KASHMIR',
    'JAMMU AND KASHMIR': 'JAMMU & KASHMIR',
    'JAMMU & KASHMIR': 'JAMMU & KASHMIR',
    ORISSA: 'ODISHA',
    PONDICHERRY: 'PUDUCHERRY',
    UTTARANCHAL: 'UTTARAKHAND',
    'WEST CHAMPARAN BIHAR': 'BIHAR',
    CHANDRAPUR: 'MAHARASHTRA',
    KUSHINAGAR: 'UTTAR PRADESH',
    SHRAVASTI: 'UTTAR PRADESH',
    'DADRA AND NAGAR HAVELI': 'DADRA & NAGAR HAVELI & DAMAN & DIU',
    'DAMAN AND DIU': 'DADRA & NAGAR HAVELI & DAMAN & DIU'
};

const KNOWN_INDIAN_STATES = new Set([
    'ANDHRA PRADESH', 'ARUNACHAL PRADESH', 'ASSAM', 'BIHAR', 'CHHATTISGARH', 'GOA', 'GUJARAT',
    'HARYANA', 'HIMACHAL PRADESH', 'JHARKHAND', 'KARNATAKA', 'KERALA', 'MADHYA PRADESH',
    'MAHARASHTRA', 'MANIPUR', 'MEGHALAYA', 'MIZORAM', 'NAGALAND', 'ODISHA', 'PUNJAB',
    'RAJASTHAN', 'SIKKIM', 'TAMIL NADU', 'TELANGANA', 'TRIPURA', 'UTTAR PRADESH',
    'UTTARAKHAND', 'WEST BENGAL', 'DELHI', 'JAMMU & KASHMIR', 'LADAKH', 'CHANDIGARH',
    'PUDUCHERRY', 'ANDAMAN & NICOBAR ISLANDS', 'LAKSHADWEEP',
    'DADRA & NAGAR HAVELI & DAMAN & DIU'
]);

const ISSUE_EVENT_REGEX = /redirect|undeliver|non.?deliver|not deliver|door lock|insufficient|refused|hold|missent/i;

function normalizeStateKeyRaw(raw) {
    const clean = String(raw || '').trim().toUpperCase().replace(/\s+/g, ' ');
    if (!clean) return '';
    return STATE_TYPO_MAP[clean] || clean;
}

function formatStateTitle(stateKey) {
    if (!stateKey || stateKey === 'UNKNOWN') return 'Unknown';
    return stateKey
        .split(' ')
        .map((w) => (w === '&' || w === 'AND' || w === 'OF' ? w.toLowerCase() : (w.charAt(0) + w.slice(1).toLowerCase())))
        .join(' ')
        .replace(/^./, (c) => c.toUpperCase());
}

function resolveCleanState(omState, pinState) {
    const omNorm = normalizeStateKeyRaw(omState);
    const pinNorm = normalizeStateKeyRaw(pinState);
    let key = '';
    if (omNorm && KNOWN_INDIAN_STATES.has(omNorm)) {
        key = omNorm;
    } else if (pinNorm && KNOWN_INDIAN_STATES.has(pinNorm)) {
        key = pinNorm;
    } else {
        key = omNorm || pinNorm || 'UNKNOWN';
    }
    return { key, name: formatStateTitle(key) };
}

function getTodayIstInfo(nowMs = Date.now()) {
    const istDate = new Date(nowMs + IST_OFFSET_MS);
    const year = istDate.getUTCFullYear();
    const month = istDate.getUTCMonth() + 1;
    const day = istDate.getUTCDate();
    const score = year * 10000 + month * 100 + day;
    const shortLabel = `${String(day).padStart(2, '0')} ${MONTHS_SHORT[month - 1]}`;
    const label = `${shortLabel} ${year}`;
    return { year, month, day, score, shortLabel, label, utcMs: Date.UTC(year, month - 1, day) };
}

function parseCalendarParts(raw) {
    const str = String(raw || '').trim();
    if (!str) return null;
    // Matches "16 Dec 2026" or "16 Dec, 2026"
    let m = str.match(/^(\d{1,2})\s+([A-Za-z]{3})[a-z]*[\s,]+(\d{4})/);
    if (m) {
        const day = Number(m[1]);
        const month = MONTHS_MAP[m[2].toLowerCase()] || 0;
        const year = Number(m[3]);
        if (year >= 2000 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
            return { year, month, day };
        }
        return null;
    }
    // Matches "16-12-2026" or "16/12/2026"
    m = str.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})/);
    if (m) {
        const day = Number(m[1]);
        const month = Number(m[2]);
        const year = Number(m[3]);
        if (year >= 2000 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
            return { year, month, day };
        }
        return null;
    }
    // Matches ISO "2026-12-16"
    m = str.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
    if (m) {
        const year = Number(m[1]);
        const month = Number(m[2]);
        const day = Number(m[3]);
        if (year >= 2000 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
            return { year, month, day };
        }
        return null;
    }
    return null;
}

function parseCalendarDateScore(raw) {
    const p = parseCalendarParts(raw);
    return p ? p.year * 10000 + p.month * 100 + p.day : 0;
}

function parseCalendarUtcMs(raw) {
    const p = parseCalendarParts(raw);
    return p ? Date.UTC(p.year, p.month - 1, p.day) : null;
}

function extractEventDateStr(rawEvent) {
    const str = String(rawEvent || '');
    if (!str) return '';
    const dmy = str.match(/(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4})/);
    if (dmy) return dmy[1];
    const dMonY = str.match(/(\d{1,2}\s+[A-Za-z]{3}[a-z]*[\s,]+\d{4})/);
    return dMonY ? dMonY[1] : '';
}

function extractEventDateScore(rawEvent) {
    return parseCalendarDateScore(extractEventDateStr(rawEvent));
}

function extractEventDateUtcMs(rawEvent) {
    return parseCalendarUtcMs(extractEventDateStr(rawEvent));
}

function formatCalendarDmy(raw, sep = '-') {
    const p = parseCalendarParts(raw);
    if (!p) return '';
    return `${String(p.day).padStart(2, '0')}${sep}${String(p.month).padStart(2, '0')}${sep}${p.year}`;
}

function buildSearchableDateTokens(raw) {
    const str = String(raw || '').trim();
    if (!str) return '';
    const p = parseCalendarParts(str);
    if (!p) return str;
    const dd = String(p.day).padStart(2, '0');
    const mm = String(p.month).padStart(2, '0');
    const yy = String(p.year).slice(-2);
    const mon = MONTHS_SHORT[p.month - 1] || '';
    return [
        str,
        `${dd}-${mm}-${p.year}`,
        `${dd}/${mm}/${p.year}`,
        `${dd}-${mm}-${yy}`,
        `${dd}/${mm}/${yy}`,
        `${dd} ${mon} ${p.year}`,
        `${p.day} ${mon} ${p.year}`,
        `${dd} ${mon}`,
        `${p.day} ${mon}`
    ].join(' ');
}

function matchesArticleSearch(item, cleanSearch) {
    if (!cleanSearch) return true;
    const dateQueryScore = parseCalendarDateScore(cleanSearch);
    if (dateQueryScore > 0) {
        if (
            parseCalendarDateScore(item.order_date) === dateQueryScore ||
            parseCalendarDateScore(item.booked_date) === dateQueryScore ||
            parseCalendarDateScore(item.delivery_date) === dateQueryScore ||
            parseCalendarDateScore(item.consignment_dispatch_date) === dateQueryScore ||
            extractEventDateScore(item.latest_event) === dateQueryScore
        ) {
            return true;
        }
    }
    const tokens = cleanSearch.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return true;
    const hay = SEARCH_HAYSTACK_MAP.get(item) || '';
    return tokens.every((tok) => hay.includes(tok));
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
        pin.city AS pin_city,
        pin.state AS pin_state,
        c.id AS consignment_id,
        c.consignment_no,
        c.title AS consignment_title,
        c.dispatch_date AS consignment_dispatch_date
    FROM base b
    LEFT JOIN cp_ord_map cpo ON UPPER(TRIM(b.order_no)) = cpo.ord_no
    LEFT JOIN cp_trk_map cpt ON b.barcode = cpt.trk
    LEFT JOIN mb_map mb ON b.barcode = mb.trk
    LEFT JOIN LATERAL (
        SELECT city, state
        FROM pincodes
        WHERE TRIM(pincode) = NULLIF(regexp_replace(COALESCE(b.pincode, ''), '[^0-9]', '', 'g'), '')
        ORDER BY id ASC
        LIMIT 1
    ) pin ON (b.pincode IS NOT NULL AND TRIM(b.pincode) != '')
    LEFT JOIN consignments c ON c.id = COALESCE(cpo.consignment_id, cpt.consignment_id, mb.consignment_id)
`;

function buildReportStructures(rows, todayIst = getTodayIstInfo()) {
    const uniqueBarcodeState = new Map();
    const stuck15BarcodeSet = new Set();
    const consignmentMap = new Map();
    const stateStatsMap = new Map();
    const hotspotStatsMap = new Map();
    const allArticles = [];
    const speedBuckets = { fast_0_3: 0, normal_4_5: 0, slow_6_8: 0, very_slow_9_plus: 0 };
    const agingBuckets = { fresh_0_3: 0, mid_4_7: 0, aging_8_plus: 0 };
    let transitDaysSum = 0;
    let transitDaysCount = 0;
    let minTransitDays = null;
    let maxTransitDays = null;
    let dispatchDaysSum = 0;
    let dispatchDaysCount = 0;
    let activeMeasuredCount = 0;
    let stuckActiveCount = 0;
    let issueActiveCount = 0;
    const todayUtcMs = todayIst.utcMs || Date.UTC(todayIst.year, todayIst.month - 1, todayIst.day);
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
        aviraDeliveredMismatchCount: 0,
        todayDateLabel: todayIst.label,
        todayShortDateLabel: todayIst.shortLabel,
        todayDeliveredCount: 0,
        todayExpectedDeliveredCount: 0,
        todayExpectedPendingOfdCount: 0,
        avgDeliveryDays: null,
        avgDispatchDays: null,
        stuckActiveCount: 0,
        stuck15PlusCount: 0,
        stuck15PlusBarcodesCount: 0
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

        const delivScore = parseCalendarDateScore(deliveryDate);
        const eventScore = extractEventDateScore(latestEvent);
        const isTodayDelivered = isDelivered && (delivScore > 0 ? delivScore === todayIst.score : eventScore === todayIst.score);
        const isTodayExpected = isTodayDelivered || classified.key === 'out_for_delivery';

        const stateInfo = resolveCleanState(r.state, r.pin_state);
        const cleanPin = String(r.pincode || '').replace(/[^0-9]/g, '').trim() || String(r.pincode || '').trim();
        const cleanCity = String(r.city || r.pin_city || destination || '').trim();
        const hotspotKey = cleanPin || `${cleanCity.toUpperCase()}|${stateInfo.key}`;

        const orderMs = parseCalendarUtcMs(r.order_date);
        const bookedMs = parseCalendarUtcMs(bookedDate);
        const delivMs = parseCalendarUtcMs(deliveryDate);
        const eventMs = extractEventDateUtcMs(latestEvent);

        let syncedUtcMs = null;
        if (syncedAtRaw) {
            const sDt = new Date(new Date(syncedAtRaw).getTime() + IST_OFFSET_MS);
            if (!Number.isNaN(sDt.getTime())) {
                syncedUtcMs = Date.UTC(sDt.getUTCFullYear(), sDt.getUTCMonth(), sDt.getUTCDate());
            }
        }
        const effDelivMs = delivMs !== null ? delivMs : syncedUtcMs;
        const daysSinceDelivered = (isDelivered && effDelivMs !== null)
            ? Math.max(0, Math.round((todayUtcMs - effDelivMs) / 86400000))
            : null;
        const isDeliveredMonitoring = Boolean(isDelivered && (daysSinceDelivered === null || daysSinceDelivered <= 7));
        const isSkippedByBot = Boolean(isDelivered && daysSinceDelivered !== null && daysSinceDelivered > 7);

        let transitDays = null;
        let speedBucket = '';
        if (isDelivered && bookedMs !== null && delivMs !== null) {
            const diff = Math.round((delivMs - bookedMs) / 86400000);
            if (diff >= 0 && diff <= 180) {
                transitDays = diff;
                transitDaysSum += diff;
                transitDaysCount++;
                if (minTransitDays === null || diff < minTransitDays) minTransitDays = diff;
                if (maxTransitDays === null || diff > maxTransitDays) maxTransitDays = diff;
                if (diff <= 3) { speedBucket = '0_3'; speedBuckets.fast_0_3++; }
                else if (diff <= 5) { speedBucket = '4_5'; speedBuckets.normal_4_5++; }
                else if (diff <= 8) { speedBucket = '6_8'; speedBuckets.slow_6_8++; }
                else { speedBucket = '9_plus'; speedBuckets.very_slow_9_plus++; }
            }
        }

        let dispatchDays = null;
        if (orderMs !== null && bookedMs !== null) {
            const dDiff = Math.round((bookedMs - orderMs) / 86400000);
            if (dDiff >= 0 && dDiff <= 90) {
                dispatchDays = dDiff;
                dispatchDaysSum += dDiff;
                dispatchDaysCount++;
            }
        }

        const isActiveMoving = !isDelivered && classified.key !== 'returned' && classified.key !== 'pending';
        let bookedAgeDays = null;
        let idleDays = null;
        let agingBucket = '';
        let hasIssue = false;
        let isStuck = false;
        if (isActiveMoving) {
            if (bookedMs !== null) {
                bookedAgeDays = Math.max(0, Math.round((todayUtcMs - bookedMs) / 86400000));
                activeMeasuredCount++;
                if (bookedAgeDays <= 3) { agingBucket = '0_3'; agingBuckets.fresh_0_3++; }
                else if (bookedAgeDays <= 7) { agingBucket = '4_7'; agingBuckets.mid_4_7++; }
                else { agingBucket = '8_plus'; agingBuckets.aging_8_plus++; }
            }
            const refEventMs = eventMs !== null ? eventMs : bookedMs;
            if (refEventMs !== null) {
                idleDays = Math.max(0, Math.round((todayUtcMs - refEventMs) / 86400000));
            }
            hasIssue = ISSUE_EVENT_REGEX.test(`${chosenStatus} ${latestEvent}`);
            if (hasIssue) issueActiveCount++;
            isStuck = Boolean((idleDays !== null && idleDays >= 4) || hasIssue);
            if (isStuck) stuckActiveCount++;
        }

        const isStuck15Plus = Boolean(!isDelivered && classified.key !== 'returned' && bookedAgeDays !== null && bookedAgeDays >= 15);
        const complaintEligible = Boolean(!isDelivered && classified.key !== 'returned' && bookedMs !== null && bookedAgeDays !== null && bookedAgeDays >= 3);
        const bookedDateDmy = formatCalendarDmy(bookedDate, '-');
        if (isStuck15Plus) {
            kpis.stuck15PlusCount++;
            stuck15BarcodeSet.add(barcode);
        }

        kpis.totalArticles++;
        if (classified.key === 'delivered') kpis.deliveredCount++;
        else if (classified.key === 'out_for_delivery') kpis.outForDeliveryCount++;
        else if (classified.key === 'dispatched') kpis.dispatchedCount++;
        else if (classified.key === 'returned') kpis.returnedCount++;
        else if (classified.key === 'pending') kpis.pendingCount++;
        else kpis.inTransitCount++;

        if (isTodayDelivered) kpis.todayDeliveredCount++;
        if (isTodayExpected) kpis.todayExpectedDeliveredCount++;

        if (isDelivered && !['DELIVERED', 'CANCELLED', 'RETURNED'].includes(avgStatus)) {
            kpis.aviraDeliveredMismatchCount++;
        }

        if (!uniqueBarcodeState.has(barcode)) {
            uniqueBarcodeState.set(barcode, isSkippedByBot);
        } else if (!isSkippedByBot) {
            uniqueBarcodeState.set(barcode, false);
        }

        if (!stateStatsMap.has(stateInfo.key)) {
            stateStatsMap.set(stateInfo.key, {
                stateKey: stateInfo.key,
                stateName: stateInfo.name,
                totalOrders: 0,
                deliveredCount: 0,
                activeCount: 0,
                returnedCount: 0,
                pendingCount: 0,
                stuckCount: 0,
                transitDaysSum: 0,
                transitDaysCount: 0,
                minDeliveryDays: null,
                maxDeliveryDays: null,
                dispatchDaysSum: 0,
                dispatchDaysCount: 0
            });
        }
        const stRow = stateStatsMap.get(stateInfo.key);
        stRow.totalOrders++;
        if (isDelivered) stRow.deliveredCount++;
        else if (classified.key === 'returned') stRow.returnedCount++;
        else if (classified.key === 'pending') stRow.pendingCount++;
        else stRow.activeCount++;
        if (isStuck) stRow.stuckCount++;
        if (transitDays !== null) {
            stRow.transitDaysSum += transitDays;
            stRow.transitDaysCount++;
            if (stRow.minDeliveryDays === null || transitDays < stRow.minDeliveryDays) stRow.minDeliveryDays = transitDays;
            if (stRow.maxDeliveryDays === null || transitDays > stRow.maxDeliveryDays) stRow.maxDeliveryDays = transitDays;
        }
        if (dispatchDays !== null) {
            stRow.dispatchDaysSum += dispatchDays;
            stRow.dispatchDaysCount++;
        }

        if (hotspotKey) {
            if (!hotspotStatsMap.has(hotspotKey)) {
                hotspotStatsMap.set(hotspotKey, {
                    hotspotKey,
                    pincode: cleanPin,
                    city: cleanCity || destination || cleanPin || stateInfo.name,
                    stateKey: stateInfo.key,
                    stateName: stateInfo.name,
                    totalOrders: 0,
                    deliveredCount: 0,
                    returnedCount: 0,
                    stuckCount: 0,
                    transitDaysSum: 0,
                    transitDaysCount: 0
                });
            }
            const hRow = hotspotStatsMap.get(hotspotKey);
            hRow.totalOrders++;
            if (isDelivered) hRow.deliveredCount++;
            if (classified.key === 'returned') hRow.returnedCount++;
            if (isStuck) hRow.stuckCount++;
            if (transitDays !== null) {
                hRow.transitDaysSum += transitDays;
                hRow.transitDaysCount++;
            }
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

        const articleRecord = {
            id: r.id,
            order_no: r.order_no || '',
            order_date: r.order_date || '',
            member_id: r.member_id || '',
            name: r.name || 'Customer',
            mobile: r.mobile || '',
            pincode: cleanPin,
            city: cleanCity,
            state: stateInfo.name,
            state_key: stateInfo.key,
            hotspot_key: hotspotKey,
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
            booked_date_dmy: bookedDateDmy,
            delivery_date: deliveryDate,
            destination,
            latest_event: latestEvent,
            synced_at: syncedAtRaw ? new Date(syncedAtRaw).toISOString() : null,
            is_delivered: isDelivered,
            is_today_delivered: isTodayDelivered,
            is_today_expected: isTodayExpected,
            days_since_delivered: daysSinceDelivered,
            delivered_monitoring: isDeliveredMonitoring,
            transit_days: transitDays,
            dispatch_days: dispatchDays,
            booked_age_days: bookedAgeDays,
            idle_days: idleDays,
            speed_bucket: speedBucket,
            aging_bucket: agingBucket,
            has_issue: hasIssue,
            is_stuck: isStuck,
            is_stuck_15_plus: isStuck15Plus,
            complaint_eligible: complaintEligible,
            skipped_by_bot: isSkippedByBot
        };
        const eventDateStr = extractEventDateStr(latestEvent);
        SEARCH_HAYSTACK_MAP.set(articleRecord, [
            articleRecord.order_no,
            articleRecord.with_order_no ? `WITH ${articleRecord.with_order_no}` : '',
            articleRecord.barcode,
            articleRecord.raw_tracking,
            articleRecord.name,
            articleRecord.member_id,
            articleRecord.mobile,
            articleRecord.consignment_no,
            articleRecord.consignment_title,
            articleRecord.dispatch_status,
            articleRecord.avg_status,
            articleRecord.status_label,
            articleRecord.destination,
            articleRecord.state,
            articleRecord.state_key,
            articleRecord.city,
            articleRecord.pincode,
            articleRecord.latest_event,
            buildSearchableDateTokens(articleRecord.order_date),
            buildSearchableDateTokens(articleRecord.booked_date),
            buildSearchableDateTokens(articleRecord.delivery_date),
            buildSearchableDateTokens(articleRecord.consignment_dispatch_date),
            buildSearchableDateTokens(eventDateStr)
        ].filter(Boolean).join(' ').toLowerCase());
        allArticles.push(articleRecord);
    }

    kpis.todayExpectedPendingOfdCount = kpis.outForDeliveryCount;
    kpis.avgDeliveryDays = transitDaysCount > 0 ? Math.round((transitDaysSum / transitDaysCount) * 10) / 10 : null;
    kpis.avgDispatchDays = dispatchDaysCount > 0 ? Math.round((dispatchDaysSum / dispatchDaysCount) * 10) / 10 : null;
    kpis.stuckActiveCount = stuckActiveCount;
    kpis.stuck15PlusBarcodesCount = stuck15BarcodeSet.size;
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

    const states = [...stateStatsMap.values()]
        .map((s) => {
            const avgDeliveryDays = s.transitDaysCount > 0 ? Math.round((s.transitDaysSum / s.transitDaysCount) * 10) / 10 : null;
            const avgDispatchDays = s.dispatchDaysCount > 0 ? Math.round((s.dispatchDaysSum / s.dispatchDaysCount) * 10) / 10 : null;
            return {
                stateKey: s.stateKey,
                stateName: s.stateName,
                totalOrders: s.totalOrders,
                deliveredCount: s.deliveredCount,
                activeCount: s.activeCount,
                returnedCount: s.returnedCount,
                pendingCount: s.pendingCount,
                stuckCount: s.stuckCount,
                deliveryPct: s.totalOrders > 0 ? Math.round((s.deliveredCount / s.totalOrders) * 100) : 0,
                rtoPct: s.totalOrders > 0 ? Math.round((s.returnedCount / s.totalOrders) * 1000) / 10 : 0,
                avgDeliveryDays,
                minDeliveryDays: s.minDeliveryDays,
                maxDeliveryDays: s.maxDeliveryDays,
                avgDispatchDays
            };
        })
        .sort((a, b) => b.totalOrders - a.totalOrders);

    const hotspots = [...hotspotStatsMap.values()]
        .map((h) => {
            const avgDeliveryDays = h.transitDaysCount > 0 ? Math.round((h.transitDaysSum / h.transitDaysCount) * 10) / 10 : null;
            const problemScore = (h.returnedCount * 10) + (h.stuckCount * 8) + (avgDeliveryDays || 0);
            const badges = [];
            if (h.returnedCount > 0) badges.push(`${h.returnedCount} RTO`);
            if (h.stuckCount > 0) badges.push(`${h.stuckCount} Stuck`);
            if (avgDeliveryDays !== null && avgDeliveryDays >= 7) badges.push(`${avgDeliveryDays}d Avg`);
            return {
                hotspotKey: h.hotspotKey,
                pincode: h.pincode,
                city: h.city,
                stateKey: h.stateKey,
                stateName: h.stateName,
                totalOrders: h.totalOrders,
                deliveredCount: h.deliveredCount,
                returnedCount: h.returnedCount,
                stuckCount: h.stuckCount,
                avgDeliveryDays,
                problemScore,
                issueSummary: badges.join(' · ') || `${avgDeliveryDays ?? '-'}d Avg`
            };
        })
        .filter((h) => h.returnedCount > 0 || h.stuckCount > 0 || (h.avgDeliveryDays !== null && h.avgDeliveryDays >= 8))
        .sort((a, b) => (b.problemScore - a.problemScore) || (b.totalOrders - a.totalOrders))
        .slice(0, 12);

    const performanceReport = {
        speedSummary: {
            avgDeliveryDays: kpis.avgDeliveryDays,
            fastestDays: minTransitDays,
            slowestDays: maxTransitDays,
            deliveredWithDaysCount: transitDaysCount,
            avgDispatchDays: kpis.avgDispatchDays,
            dispatchMeasuredCount: dispatchDaysCount,
            buckets: speedBuckets
        },
        agingSummary: {
            activeMeasuredCount,
            stuckCount: stuckActiveCount,
            issueCount: issueActiveCount,
            buckets: agingBuckets
        },
        states,
        hotspots
    };

    return { kpis, consignments, allArticles, latestDeliveredAll, recentDeliveryDates, performanceReport };
}

async function loadFastDataset({ forceRefresh = false } = {}) {
    const todayIst = getTodayIstInfo();
    if (!forceRefresh && summaryCache && summaryCache.loadedIstScore === todayIst.score && (Date.now() - summaryCache.loadedAtMs < SUMMARY_CACHE_TTL_MS)) {
        return summaryCache;
    }
    if (summaryPromise) {
        return await summaryPromise;
    }

    summaryPromise = (async () => {
        try {
            const freshTodayIst = getTodayIstInfo();
            const res = await pool.query(`
                ${FAST_JOINED_CTE}
                ORDER BY CASE WHEN b.order_no ~ '^ORD-[0-9]+$' THEN CAST(SUBSTRING(b.order_no FROM 5) AS INTEGER) ELSE b.id END DESC
            `);
            const built = buildReportStructures(res.rows, freshTodayIst);
            summaryCache = {
                ...built,
                loadedIstScore: freshTodayIst.score,
                loadedAtMs: Date.now()
            };
            return summaryCache;
        } finally {
            summaryPromise = null;
        }
    })();

    return await summaryPromise;
}

async function ensureReturnNotificationsSchema() {
    if (!returnNotifSchemaPromise) {
        returnNotifSchemaPromise = (async () => {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS article_return_notifications (
                    id SERIAL PRIMARY KEY,
                    barcode VARCHAR(40) UNIQUE NOT NULL,
                    order_no VARCHAR(80) NOT NULL DEFAULT '',
                    member_id VARCHAR(80) NOT NULL DEFAULT '',
                    customer_name VARCHAR(255) NOT NULL DEFAULT '',
                    mobile VARCHAR(40) NOT NULL DEFAULT '',
                    consignment_id INTEGER DEFAULT NULL,
                    consignment_no VARCHAR(80) NOT NULL DEFAULT '',
                    destination VARCHAR(255) NOT NULL DEFAULT '',
                    latest_event TEXT NOT NULL DEFAULT '',
                    previous_status VARCHAR(80) NOT NULL DEFAULT '',
                    is_read BOOLEAN NOT NULL DEFAULT FALSE,
                    detected_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    read_at TIMESTAMP DEFAULT NULL
                )
            `);
            await pool.query(`CREATE INDEX IF NOT EXISTS idx_article_return_notif_unread ON article_return_notifications (is_read, detected_at DESC)`);
            return true;
        })().catch((err) => {
            returnNotifSchemaPromise = null;
            throw err;
        });
    }
    return returnNotifSchemaPromise;
}

function dedupeArticlesByBarcode(articles) {
    const byBarcode = new Map();
    for (const item of articles || []) {
        const barcode = String(item?.barcode || '').trim().toUpperCase();
        if (!barcode) continue;
        const existing = byBarcode.get(barcode);
        if (!existing || (existing.with_order_no && !item.with_order_no)) {
            byBarcode.set(barcode, item);
        }
    }
    return [...byBarcode.values()];
}

async function syncMissingReturnedNotifications(allArticles) {
    await ensureReturnNotificationsSchema();
    const returnedRows = dedupeArticlesByBarcode((allArticles || []).filter((a) => a.status_key === 'returned' && a.barcode));
    if (returnedRows.length === 0) return;

    const barcodes = [];
    const orderNos = [];
    const memberIds = [];
    const names = [];
    const mobiles = [];
    const consignmentIds = [];
    const consignmentNos = [];
    const destinations = [];
    const latestEvents = [];
    const detectedAts = [];

    for (const r of returnedRows) {
        barcodes.push(String(r.barcode).trim().toUpperCase());
        orderNos.push(String(r.order_no || ''));
        memberIds.push(String(r.member_id || ''));
        names.push(String(r.name || 'Customer'));
        mobiles.push(String(r.mobile || ''));
        consignmentIds.push(r.consignment_id ? Number(r.consignment_id) : null);
        consignmentNos.push(String(r.consignment_no || 'DIRECT'));
        destinations.push(String(r.destination || ''));
        latestEvents.push(String(r.latest_event || 'Returned to Sender'));
        detectedAts.push(r.synced_at ? new Date(r.synced_at) : new Date());
    }

    await pool.query(`
        INSERT INTO article_return_notifications (
            barcode, order_no, member_id, customer_name, mobile,
            consignment_id, consignment_no, destination, latest_event, previous_status, detected_at
        )
        SELECT
            u.barcode, u.order_no, u.member_id, u.customer_name, u.mobile,
            u.consignment_id, u.consignment_no, u.destination, u.latest_event, '', COALESCE(u.detected_at, NOW())
        FROM unnest(
            $1::varchar[], $2::varchar[], $3::varchar[], $4::varchar[], $5::varchar[],
            $6::integer[], $7::varchar[], $8::varchar[], $9::text[], $10::timestamp[]
        ) AS u(barcode, order_no, member_id, customer_name, mobile, consignment_id, consignment_no, destination, latest_event, detected_at)
        ON CONFLICT (barcode) DO NOTHING
    `, [barcodes, orderNos, memberIds, names, mobiles, consignmentIds, consignmentNos, destinations, latestEvents, detectedAts]);
}

async function recordReturnedTransitionNotifications(returnedEvents = []) {
    if (!Array.isArray(returnedEvents) || returnedEvents.length === 0) return 0;
    await ensureReturnNotificationsSchema();

    const uniqueByTrk = new Map();
    for (const ev of returnedEvents) {
        const trk = String(ev?.tracking || ev?.barcode || '').trim().toUpperCase();
        if (!trk) continue;
        uniqueByTrk.set(trk, {
            barcode: trk,
            previousStatus: String(ev.previousStatus || '').trim(),
            destination: String(ev.destination || '').trim(),
            eventText: String(ev.eventText || '').trim()
        });
    }
    if (uniqueByTrk.size === 0) return 0;

    const targetBarcodes = [...uniqueByTrk.keys()];
    const metaRes = await pool.query(`
        WITH matched AS (
            ${FAST_JOINED_CTE}
        )
        SELECT barcode, order_no, member_id, name, mobile, consignment_id, consignment_no,
               ip_destination, ip_event, city, state, with_order_no
        FROM matched
        WHERE barcode = ANY($1::varchar[])
    `, [targetBarcodes]).catch(() => ({ rows: [] }));

    const metaMap = new Map();
    for (const row of metaRes.rows) {
        const b = String(row.barcode || '').trim().toUpperCase();
        const prev = metaMap.get(b);
        if (!prev || (prev.with_order_no && !row.with_order_no)) {
            metaMap.set(b, row);
        }
    }

    const barcodes = [];
    const orderNos = [];
    const memberIds = [];
    const names = [];
    const mobiles = [];
    const consignmentIds = [];
    const consignmentNos = [];
    const destinations = [];
    const latestEvents = [];
    const prevStatuses = [];

    for (const [trk, ev] of uniqueByTrk.entries()) {
        const m = metaMap.get(trk) || {};
        barcodes.push(trk);
        orderNos.push(String(m.order_no || ''));
        memberIds.push(String(m.member_id || ''));
        names.push(String(m.name || 'Customer'));
        mobiles.push(String(m.mobile || ''));
        consignmentIds.push(m.consignment_id ? Number(m.consignment_id) : null);
        consignmentNos.push(String(m.consignment_no || (m.consignment_id ? `CN-${m.consignment_id}` : 'DIRECT')));
        destinations.push(String(ev.destination || m.ip_destination || m.city || m.state || ''));
        latestEvents.push(String(ev.eventText || m.ip_event || 'Returned to Sender'));
        prevStatuses.push(ev.previousStatus || '');
    }

    const upsertRes = await pool.query(`
        INSERT INTO article_return_notifications (
            barcode, order_no, member_id, customer_name, mobile,
            consignment_id, consignment_no, destination, latest_event, previous_status,
            is_read, detected_at, read_at
        )
        SELECT
            u.barcode, u.order_no, u.member_id, u.customer_name, u.mobile,
            u.consignment_id, u.consignment_no, u.destination, u.latest_event, u.previous_status,
            FALSE, NOW(), NULL
        FROM unnest(
            $1::varchar[], $2::varchar[], $3::varchar[], $4::varchar[], $5::varchar[],
            $6::integer[], $7::varchar[], $8::varchar[], $9::text[], $10::varchar[]
        ) AS u(barcode, order_no, member_id, customer_name, mobile, consignment_id, consignment_no, destination, latest_event, previous_status)
        ON CONFLICT (barcode) DO UPDATE SET
            order_no = COALESCE(NULLIF(EXCLUDED.order_no, ''), article_return_notifications.order_no),
            member_id = COALESCE(NULLIF(EXCLUDED.member_id, ''), article_return_notifications.member_id),
            customer_name = COALESCE(NULLIF(EXCLUDED.customer_name, ''), article_return_notifications.customer_name),
            mobile = COALESCE(NULLIF(EXCLUDED.mobile, ''), article_return_notifications.mobile),
            consignment_id = COALESCE(EXCLUDED.consignment_id, article_return_notifications.consignment_id),
            consignment_no = COALESCE(NULLIF(EXCLUDED.consignment_no, ''), article_return_notifications.consignment_no),
            destination = COALESCE(NULLIF(EXCLUDED.destination, ''), article_return_notifications.destination),
            latest_event = COALESCE(NULLIF(EXCLUDED.latest_event, ''), article_return_notifications.latest_event),
            previous_status = COALESCE(NULLIF(EXCLUDED.previous_status, ''), article_return_notifications.previous_status),
            is_read = FALSE,
            detected_at = NOW(),
            read_at = NULL
        RETURNING id
    `, [barcodes, orderNos, memberIds, names, mobiles, consignmentIds, consignmentNos, destinations, latestEvents, prevStatuses]);

    return upsertRes.rowCount || 0;
}

async function getReturnNotifications({ dataset = null, limit = 50, forceRefresh = false } = {}) {
    await ensureReturnNotificationsSchema();
    const activeData = dataset || await loadFastDataset({ forceRefresh });
    await syncMissingReturnedNotifications(activeData.allArticles).catch(() => {});

    const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
    const [listRes, countRes] = await Promise.all([
        pool.query(`
            SELECT id, barcode, order_no, member_id, customer_name, mobile,
                   consignment_id, consignment_no, destination, latest_event, previous_status,
                   is_read, detected_at, read_at
            FROM article_return_notifications
            ORDER BY is_read ASC, detected_at DESC, id DESC
            LIMIT $1
        `, [safeLimit]),
        pool.query(`
            SELECT
                COUNT(*) FILTER (WHERE NOT is_read)::int AS unread_count,
                COUNT(*)::int AS total_count
            FROM article_return_notifications
        `)
    ]);

    const counts = countRes.rows[0] || {};
    return {
        notifications: listRes.rows.map((r) => ({
            id: r.id,
            barcode: r.barcode,
            order_no: r.order_no,
            member_id: r.member_id,
            customer_name: r.customer_name,
            mobile: r.mobile,
            consignment_id: r.consignment_id,
            consignment_key: r.consignment_id ? String(r.consignment_id) : 'unassigned',
            consignment_no: r.consignment_no || 'DIRECT',
            destination: r.destination,
            latest_event: r.latest_event,
            previous_status: r.previous_status,
            is_read: Boolean(r.is_read),
            detected_at: r.detected_at ? new Date(r.detected_at).toISOString() : null,
            read_at: r.read_at ? new Date(r.read_at).toISOString() : null
        })),
        unreadCount: Number(counts.unread_count || 0),
        totalCount: Number(counts.total_count || 0)
    };
}

async function markReturnNotificationsRead({ id = null, all = false } = {}) {
    await ensureReturnNotificationsSchema();
    if (all) {
        await pool.query(`
            UPDATE article_return_notifications
            SET is_read = TRUE, read_at = NOW()
            WHERE is_read = FALSE
        `);
    } else if (id !== null && id !== undefined && !isNaN(Number(id))) {
        await pool.query(`
            UPDATE article_return_notifications
            SET is_read = TRUE, read_at = NOW()
            WHERE id = $1
        `, [Number(id)]);
    }
    return getReturnNotifications();
}

async function getConsignmentSummary({ search = '', latestLimit = 30, forceRefresh = false } = {}) {
    const data = await loadFastDataset({ forceRefresh });
    const returnNotifications = await getReturnNotifications({ dataset: data }).catch(() => ({
        notifications: [],
        unreadCount: 0,
        totalCount: 0
    }));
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
        recentDeliveryDates: data.recentDeliveryDates,
        performanceReport: data.performanceReport,
        returnNotifications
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

async function getArticleReport({
    statusFilter = 'all',
    consignmentFilter = 'all',
    scope = '',
    stateFilter = '',
    hotspotFilter = '',
    search = '',
    forceRefresh = false
} = {}) {
    const data = await loadFastDataset({ forceRefresh });
    const cleanStatus = String(statusFilter || 'all').trim().toLowerCase();
    const cleanCons = String(consignmentFilter || 'all').trim().toLowerCase();
    const cleanScope = String(scope || '').trim().toLowerCase();
    const cleanState = String(stateFilter || '').trim().toUpperCase();
    const cleanHotspot = String(hotspotFilter || '').trim().toUpperCase();
    const cleanSearch = String(search || '').trim().toLowerCase();

    const SPEED_SCOPE_MAP = {
        speed_0_3: '0_3',
        speed_4_5: '4_5',
        speed_6_8: '6_8',
        speed_9_plus: '9_plus'
    };
    const AGING_SCOPE_MAP = {
        aging_0_3: '0_3',
        aging_4_7: '4_7',
        aging_8_plus: '8_plus'
    };

    let filteredArticles = data.allArticles.filter((item) => {
        if (cleanScope === 'today_delivered' && !item.is_today_delivered) {
            return false;
        }
        if (cleanScope === 'today_expected' && !item.is_today_expected) {
            return false;
        }
        if (cleanScope === 'delivered' && !item.is_delivered) {
            return false;
        }
        if (cleanScope === 'active_tracking' && item.skipped_by_bot) {
            return false;
        }
        if (cleanScope === 'out_for_delivery' && item.status_key !== 'out_for_delivery') {
            return false;
        }
        if (cleanScope === 'in_transit_dispatched' && !['in_transit', 'dispatched', 'on_hold'].includes(item.status_key)) {
            return false;
        }
        if (cleanScope === 'returned_pending' && !['returned', 'pending'].includes(item.status_key)) {
            return false;
        }
        if (cleanScope === 'returned' && item.status_key !== 'returned') {
            return false;
        }
        if (cleanScope === 'pending' && item.status_key !== 'pending') {
            return false;
        }
        if (cleanScope === 'stuck_15_plus' && !item.is_stuck_15_plus) {
            return false;
        }
        if (SPEED_SCOPE_MAP[cleanScope] && item.speed_bucket !== SPEED_SCOPE_MAP[cleanScope]) {
            return false;
        }
        if (AGING_SCOPE_MAP[cleanScope] && item.aging_bucket !== AGING_SCOPE_MAP[cleanScope]) {
            return false;
        }
        if (cleanScope === 'stuck_active' && !item.is_stuck) {
            return false;
        }
        if ((cleanScope === 'state' || cleanState) && item.state_key !== cleanState) {
            return false;
        }
        if ((cleanScope === 'hotspot' || cleanHotspot) && item.hotspot_key !== cleanHotspot) {
            return false;
        }
        if (cleanCons !== 'all' && item.consignment_key !== cleanCons) {
            return false;
        }
        if (cleanStatus !== 'all') {
            if (cleanStatus === 'active_track' || cleanStatus === 'not_delivered') {
                if (item.is_delivered) return false;
            } else if (cleanStatus === 'delivered_7d_monitor' || cleanStatus === 'monitor_7d') {
                if (!item.is_delivered || item.skipped_by_bot) return false;
            } else if (cleanStatus === 'skipped_bot') {
                if (!item.skipped_by_bot) return false;
            } else if (cleanStatus === 'today_delivered') {
                if (!item.is_today_delivered) return false;
            } else if (cleanStatus === 'state_active') {
                if (item.is_delivered || item.status_key === 'returned' || item.status_key === 'pending') return false;
            } else if (item.status_key !== cleanStatus) {
                return false;
            }
        }
        if (cleanSearch && !matchesArticleSearch(item, cleanSearch)) {
            return false;
        }
        return true;
    });

    if (cleanScope === 'today_delivered' || cleanScope === 'today_expected') {
        filteredArticles = filteredArticles.toSorted((a, b) => {
            if (cleanScope === 'today_expected' && a.is_delivered !== b.is_delivered) {
                return a.is_delivered ? 1 : -1;
            }
            const aSync = a.synced_at ? Date.parse(a.synced_at) || 0 : 0;
            const bSync = b.synced_at ? Date.parse(b.synced_at) || 0 : 0;
            if (bSync !== aSync) return bSync - aSync;
            return extractOrderNum(b.order_no, b.id) - extractOrderNum(a.order_no, a.id);
        });
    } else if (cleanScope === 'delivered') {
        filteredArticles = filteredArticles.toSorted((a, b) => {
            const dDiff = parseCalendarDateScore(b.delivery_date) - parseCalendarDateScore(a.delivery_date);
            if (dDiff !== 0) return dDiff;
            const bSync = b.synced_at ? Date.parse(b.synced_at) || 0 : 0;
            const aSync = a.synced_at ? Date.parse(a.synced_at) || 0 : 0;
            if (bSync !== aSync) return bSync - aSync;
            return extractOrderNum(b.order_no, b.id) - extractOrderNum(a.order_no, a.id);
        });
    } else if (SPEED_SCOPE_MAP[cleanScope]) {
        filteredArticles = filteredArticles.toSorted((a, b) => {
            const dDiff = (b.transit_days ?? -1) - (a.transit_days ?? -1);
            if (cleanScope === 'speed_0_3') {
                const ascDiff = (a.transit_days ?? 999) - (b.transit_days ?? 999);
                if (ascDiff !== 0) return ascDiff;
            } else if (dDiff !== 0) {
                return dDiff;
            }
            return extractOrderNum(b.order_no, b.id) - extractOrderNum(a.order_no, a.id);
        });
    } else if (cleanScope === 'stuck_15_plus') {
        filteredArticles = filteredArticles.toSorted((a, b) => {
            const ageDiff = (b.booked_age_days ?? -1) - (a.booked_age_days ?? -1);
            if (ageDiff !== 0) return ageDiff;
            const idleDiff = (b.idle_days ?? -1) - (a.idle_days ?? -1);
            if (idleDiff !== 0) return idleDiff;
            return extractOrderNum(b.order_no, b.id) - extractOrderNum(a.order_no, a.id);
        });
    } else if (AGING_SCOPE_MAP[cleanScope] || cleanScope === 'stuck_active') {
        filteredArticles = filteredArticles.toSorted((a, b) => {
            const idleDiff = (b.idle_days ?? -1) - (a.idle_days ?? -1);
            if (idleDiff !== 0) return idleDiff;
            const ageDiff = (b.booked_age_days ?? -1) - (a.booked_age_days ?? -1);
            if (ageDiff !== 0) return ageDiff;
            return extractOrderNum(b.order_no, b.id) - extractOrderNum(a.order_no, a.id);
        });
    }

    return {
        kpis: data.kpis,
        consignments: data.consignments,
        performanceReport: data.performanceReport,
        articles: filteredArticles,
        totalUnfilteredCount: data.allArticles.length
    };
}

async function getStatePerformanceReport({ forceRefresh = false } = {}) {
    const data = await loadFastDataset({ forceRefresh });
    return {
        kpis: data.kpis,
        performanceReport: data.performanceReport
    };
}

module.exports = {
    getConsignmentSummary,
    getLatestDelivered,
    getArticleReport,
    getStatePerformanceReport,
    getReturnNotifications,
    markReturnNotificationsRead,
    recordReturnedTransitionNotifications,
    invalidateArticleReportCache,
    extractBarcode,
    classifyArticleStatus,
    parseCalendarParts,
    getTodayIstInfo,
    normalizeStateKeyRaw,
    resolveCleanState,
    MONTHS_SHORT
};
