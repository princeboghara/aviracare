const db = require('../db');
const logger = require('../config/logger');
const { estimateParcelDeliveryAndDistance } = require('../config/delivery_estimator');

const INDIA_POST_HOME_URL = 'https://www.indiapost.gov.in/';
const MAX_WHATSAPP_PARCELS = 5;

function extractCleanBarcode(raw) {
    const m = String(raw || '').toUpperCase().match(/([A-Z]{2}[0-9]{9}[A-Z]{2})/);
    return m ? m[1] : '';
}

const POSTAL_NOISE_REGEX = /\b(?:S\.?O\.?|H\.?O\.?|B\.?O\.?|G\.?P\.?O\.?|N\.?D\.?H\.?O\.?|P\.?O\.?|P\.?H\.?|T\.?M\.?O\.?|R\.?M\.?S\.?|B\.?N\.?P\.?L\.?|COUNTER|OFFICE|I\.?D\.?C\.?|N\.?D\.?C\.?|N\.?S\.?H\.?|D\.?C\.?|C\.?P\.?C\.?|B\.?P\.?C\.?|I\.?C\.?H\.?|HUB|A\.?M\.?P\.?C\.?|R\.?S\.?|A\.?P\.?|M\.?B\.?|T\.?B\.?C\.?|D\.?P\.?C\.?|INTEGRATED|PARCEL|MAIL)\b/gi;

function cleanPlaceName(raw) {
    let text = String(raw || '').trim();
    if (!text) return '';
    text = text.replace(/\b\d{5,}\b/g, ' ').replace(/\*/g, '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    const stripped = text
        .replace(POSTAL_NOISE_REGEX, ' ')
        .replace(/\(\s*\)/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/^[,.\-/\s]+|[,.\-/\s]+$/g, '')
        .trim();
    if (!stripped) return '';
    return stripped
        .toLowerCase()
        .replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

function extractScanOfficeRaw(latestEvent) {
    const ev = String(latestEvent || '').trim();
    if (ev && ev.includes('·')) {
        const parts = ev.split('·').map((s) => s.trim()).filter(Boolean);
        // Format is typically "Action · Office · dd/mm/yyyy HH:mm:ss"
        if (parts.length >= 2 && !/^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4}/.test(parts[1])) {
            return parts[1];
        }
    }
    return '';
}

function resolveCurrentLocation(row, statusKey) {
    const scanPlace = cleanPlaceName(extractScanOfficeRaw(row.ip_event));
    if (scanPlace) return scanPlace;

    const scannedStates = new Set(['delivered', 'out_for_delivery', 'returned', 'in_transit', 'dispatched', 'on_hold']);
    if (scannedStates.has(statusKey)) {
        const destPlace = cleanPlaceName(row.ip_destination);
        if (destPlace) return destPlace;
        if (statusKey === 'delivered') {
            return cleanPlaceName(row.city) || cleanPlaceName(row.state);
        }
    }
    return '';
}

function resolveOrderTrackingDisplay(row) {
    const dispStatus = String(row.dispatch_status || '').trim().toUpperCase();
    if (['PENDING', 'PACKED', 'WAITING'].includes(dispStatus)) {
        return { tracking: '', displayTracking: 'Pending Dispatch', isShopPickup: false, isPendingStage: true };
    }
    const raw = String(row.tracking || '').trim().toUpperCase();
    if (dispStatus === 'SHOPPY' || raw.includes('SHOP')) {
        return { tracking: 'SHOP PICKUP', displayTracking: 'SHOP PICKUP', isShopPickup: true, isPendingStage: false };
    }
    const barcode = extractCleanBarcode(raw);
    if (barcode) {
        return { tracking: barcode, displayTracking: barcode, isShopPickup: false, isPendingStage: false };
    }
    if (raw && !raw.startsWith('WITH')) {
        return { tracking: raw, displayTracking: raw, isShopPickup: false, isPendingStage: false };
    }
    return { tracking: '', displayTracking: 'Pending Dispatch', isShopPickup: false, isPendingStage: false };
}

const ASSURANCE_BY_STATUS_KEY = {
    out_for_delivery: '🙏 Great news! Your parcel is out for delivery today — please keep your phone reachable.',
    in_transit: '✨ Rest assured, your parcel is safely on the way and will reach you soon.',
    dispatched: '✨ Rest assured, your parcel has been dispatched and will reach you soon.',
    awaiting_scan: '✨ Your parcel is dispatched and will reach you soon — live scan updates shortly.',
    packed: '✨ Your order is packed with care and will be dispatched shortly.',
    waiting: '✨ Rest assured, your order is confirmed and will be dispatched soon.',
    pending_dispatch: '✨ Rest assured, your order is confirmed and will be dispatched shortly.',
    shop_ready: '🏪 Your order is ready for pickup from Shoppy anytime.',
    on_hold: '🙏 Our team is monitoring your parcel closely so it reaches you as soon as possible.',
    returned: '🙏 Your parcel is returning to origin — please message us and we will help you right away.'
};

function resolveClearParcelStatus(row, trkInfo) {
    const dispStatus = String(row.dispatch_status || '').trim().toUpperCase();
    const avgStatus = String(row.avg_status || '').trim().toUpperCase();
    const rawIpStatus = String(row.ip_status || '').trim();
    const ipLow = rawIpStatus.toLowerCase();
    const delivDate = String(row.ip_delivery_date || '').trim();

    if (avgStatus === 'CANCELLED') {
        return { key: 'cancelled', emoji: '❌', text: 'Order Cancelled' };
    }
    if (trkInfo.isPendingStage) {
        if (dispStatus === 'PACKED') return { key: 'packed', emoji: '⏳', text: 'Packed — Ready for Dispatch' };
        if (dispStatus === 'WAITING') return { key: 'waiting', emoji: '⏳', text: 'Order Confirmed — Waiting Dispatch' };
        return { key: 'pending_dispatch', emoji: '⏳', text: 'Pending Dispatch' };
    }
    if (trkInfo.isShopPickup) {
        return avgStatus === 'DELIVERED'
            ? { key: 'shop_picked', emoji: '🏪', text: 'Picked Up (Shoppy)' }
            : { key: 'shop_ready', emoji: '🏪', text: 'Ready for Shoppy Pickup' };
    }

    if (ipLow) {
        if (ipLow.includes('return') || ipLow.includes('rto')) {
            return { key: 'returned', emoji: '↩️', text: 'Returned to Sender (RTO)' };
        }
        if (ipLow.includes('delivered') && !/(undeliver|non.?deliver|not deliver)/.test(ipLow)) {
            return delivDate
                ? { key: 'delivered', emoji: '✅', text: `Delivered (${delivDate})` }
                : { key: 'delivered', emoji: '✅', text: 'Delivered' };
        }
        if (ipLow.includes('out for delivery')) {
            return { key: 'out_for_delivery', emoji: '🛵', text: 'Out for Delivery Today' };
        }
        if (ipLow.includes('dispatch')) {
            return { key: 'dispatched', emoji: '📦', text: 'Dispatched' };
        }
        if (ipLow.includes('hold')) {
            return { key: 'on_hold', emoji: '⚠️', text: 'On Hold' };
        }
        if (ipLow === 'pending' || ipLow.includes('awaiting first scan')) {
            return { key: 'awaiting_scan', emoji: '⏳', text: 'Dispatched — Awaiting India Post Scan' };
        }
        return { key: 'in_transit', emoji: '🚚', text: rawIpStatus || 'In Transit' };
    }

    if (avgStatus === 'DELIVERED') return { key: 'delivered', emoji: '✅', text: 'Delivered' };
    if (trkInfo.tracking) return { key: 'dispatched', emoji: '🚚', text: 'Dispatched (In Network)' };
    return { key: 'pending_dispatch', emoji: '⏳', text: 'Pending Dispatch' };
}

function resolveOverallAssuranceNote(orders) {
    if (!Array.isArray(orders) || orders.length === 0) return '';
    const ofd = orders.find((o) => o.status_key === 'out_for_delivery');
    if (ofd) return ofd.assurance_note || ASSURANCE_BY_STATUS_KEY.out_for_delivery;
    const delayed = orders.find((o) => o.is_revised_estimate && o.assurance_note);
    if (delayed) return delayed.assurance_note;
    for (const o of orders) {
        if (o.assurance_note) return o.assurance_note;
        if (ASSURANCE_BY_STATUS_KEY[o.status_key]) {
            return ASSURANCE_BY_STATUS_KEY[o.status_key];
        }
    }
    return '';
}

function formatHighlightedStatus(statusObj) {
    const cleanText = String(statusObj?.text || 'Pending Dispatch').replace(/\*/g, '').trim();
    const emoji = statusObj?.emoji || '📍';
    return `${emoji} Current Status: *${cleanText.toUpperCase()}*`;
}

function resolveWithSummary(row) {
    const ownOrd = String(row.order_no || '').trim().toUpperCase();
    const parentOrd = String(row.resolved_with_parent || '').trim().toUpperCase();
    const rootOrd = String(row.resolved_with_root || '').trim().toUpperCase();
    const rawChildren = Array.isArray(row.linked_children) ? row.linked_children : [];
    const childList = [...new Set(
        rawChildren
            .map((x) => String(x || '').trim().toUpperCase())
            .filter((x) => x && x !== ownOrd)
    )];

    let parentLabel = '';
    if (parentOrd && parentOrd !== ownOrd) {
        parentLabel = (rootOrd && rootOrd !== parentOrd && rootOrd !== ownOrd)
            ? `${parentOrd} → ${rootOrd}`
            : parentOrd;
    }

    if (parentLabel && childList.length > 0) {
        return {
            withLabel: `${parentLabel}, ${childList.join(', ')}`,
            withOrder: parentOrd,
            withOrders: childList
        };
    }
    if (parentLabel) {
        return { withLabel: parentLabel, withOrder: parentOrd, withOrders: [] };
    }
    if (childList.length > 0) {
        return { withLabel: childList.join(', '), withOrder: '', withOrders: childList };
    }
    return { withLabel: '', withOrder: '', withOrders: [] };
}

function formatLocationLine(o, prefix = '') {
    const hasLoc = Boolean(o.current_location);
    const hasDist = Number.isFinite(o.distance_km);
    if (hasLoc && hasDist) {
        return `${prefix}📍 Current Location: *${o.current_location}* (~${o.distance_km} km away)`;
    }
    if (hasLoc) {
        return `${prefix}📍 Current Location: *${o.current_location}*`;
    }
    if (hasDist) {
        return `${prefix}📍 Distance Left: ~${o.distance_km} km away`;
    }
    return '';
}

function formatEstimatedDeliveryLine(o, prefix = '') {
    if (!o.estimated_delivery) return '';
    if (o.status_key === 'out_for_delivery') {
        return `${prefix}🗓️ Expected Delivery: *${o.estimated_delivery}*`;
    }
    const label = o.is_revised_estimate ? 'Revised Est. Delivery' : 'Est. Delivery';
    return `${prefix}🗓️ ${label}: *${o.estimated_delivery}*`;
}

function buildMinimalParcelInfo(orders) {
    if (!orders || orders.length === 0) return { parcelInfo: '', assuranceNote: '' };
    const visible = orders.slice(0, MAX_WHATSAPP_PARCELS);
    const hiddenCount = orders.length - visible.length;
    const assuranceNote = resolveOverallAssuranceNote(visible);

    if (visible.length === 1) {
        const o = visible[0];
        const lines = [
            `📅 Date: ${o.order_date}`,
            `🚚 Tracking: \`${o.tracking}\``
        ];
        if (o.with_info) lines.push(`🔗 With: *${o.with_info}*`);
        lines.push('', o.highlighted_status);
        const locLine = formatLocationLine(o);
        if (locLine) lines.push(locLine);
        const estLine = formatEstimatedDeliveryLine(o);
        if (estLine) lines.push(estLine);
        if (assuranceNote) lines.push('', assuranceNote);
        return { parcelInfo: lines.join('\n'), assuranceNote };
    }

    const blocks = visible.map((o, idx) => {
        const subLines = [`${idx + 1}. 📅 ${o.order_date} | \`${o.tracking}\``];
        if (o.with_info) subLines.push(`   🔗 With: *${o.with_info}*`);
        subLines.push('', `   ${o.highlighted_status}`);
        const locLine = formatLocationLine(o, '   ');
        if (locLine) subLines.push(locLine);
        const estLine = formatEstimatedDeliveryLine(o, '   ');
        if (estLine) subLines.push(estLine);
        return subLines.join('\n');
    });
    if (hiddenCount > 0) {
        blocks.push(`+ ${hiddenCount} older order(s)`);
    }
    if (assuranceNote) {
        blocks.push(assuranceNote);
    }
    return { parcelInfo: blocks.join('\n\n'), assuranceNote };
}

function buildMinimalReplyMessage({ memberName, memberId, parcelInfo, orders }) {
    const cleanId = String(memberId || '').trim();
    const idTag = cleanId ? ` (${cleanId})` : '';
    const hasTrackable = orders.some((o) => Boolean(extractCleanBarcode(o.tracking)));
    const lines = [`Hello ${memberName}${idTag},`];
    if (orders.length > 1) {
        lines.push(`Your Parcels (${orders.length}):`);
    }
    lines.push('', parcelInfo);
    if (hasTrackable) {
        lines.push('', `Track: ${INDIA_POST_HOME_URL}`);
    }
    lines.push('', '— *AviraCare*');
    return lines.join('\n');
}

module.exports = async (req, res) => {
    const startTime = Date.now();
    // CORS headers
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    let cleanRaw = '';
    try {
        let rawId = req.params?.id || req.query?.id || req.query?.track || req.query?.trackingid || req.body?.track || req.body?.trackingid || req.body?.member_id || req.body?.id || '';
        if (!rawId) {
            const pathParts = (req.path || '').split('/').filter(Boolean);
            const lastPart = pathParts[pathParts.length - 1];
            if (lastPart && lastPart.toLowerCase() !== 'tracking') {
                rawId = lastPart;
            }
        }
        cleanRaw = String(rawId).replace(/[\s\-_]/g, '').trim().toUpperCase();

        if (!cleanRaw) {
            logger.whatsapp('WARN', 'WhatsApp CRM Tracking API: Empty query received', { ip: req.ip, endpoint: req.originalUrl });
            return res.status(400).json({ error: 'Please provide a valid Member ID or Tracking Number' });
        }

        // Generate smart search variants (e.g. 726340, AV726340) and optional 10-digit mobile match
        let withAv = cleanRaw;
        let withoutAv = cleanRaw;
        if (cleanRaw.startsWith('AV')) {
            withoutAv = cleanRaw.substring(2);
        } else if (/^\d+$/.test(cleanRaw)) {
            withAv = 'AV' + cleanRaw;
        }
        const digitsOnly = cleanRaw.replace(/[^0-9]/g, '');
        const mobileLast10 = (/^\+?[0-9]{10,13}$/.test(cleanRaw) && digitsOnly.length >= 10)
            ? digitsOnly.slice(-10)
            : '';

        const querySql = `
            WITH with_children AS (
                SELECT parent_ord,
                       ARRAY_AGG(child_ord ORDER BY max_id DESC) AS linked_children
                FROM (
                    SELECT
                        COALESCE(
                            NULLIF(UPPER(TRIM(with_order_no)), ''),
                            UPPER((regexp_match(tracking_no, '^WITH\\s+(ORD-[0-9]+)'))[1])
                        ) AS parent_ord,
                        UPPER(TRIM(order_no)) AS child_ord,
                        MAX(id) AS max_id
                    FROM orders_master
                    WHERE order_no IS NOT NULL AND TRIM(order_no) != ''
                      AND (
                          (with_order_no IS NOT NULL AND TRIM(with_order_no) != '')
                          OR tracking_no ~* '^WITH\\s+ORD-[0-9]+'
                      )
                    GROUP BY 1, 2
                ) links
                WHERE parent_ord IS NOT NULL AND parent_ord != '' AND parent_ord != child_ord
                GROUP BY parent_ord
            ),
            matched_orders AS (
                SELECT
                    om.id,
                    om.order_no,
                    om.member_id,
                    om.name,
                    om.order_date,
                    om.pv,
                    om.amount,
                    om.dispatch_status,
                    om.avg_status,
                    om.with_order_no,
                    COALESCE(
                        NULLIF(UPPER(TRIM(om.with_order_no)), ''),
                        UPPER((regexp_match(om.tracking_no, '^WITH\\s+(ORD-[0-9]+)'))[1]),
                        ''
                    ) AS resolved_with_parent,
                    COALESCE(
                        NULLIF(UPPER(TRIM(parent_om.with_order_no)), ''),
                        UPPER((regexp_match(parent_om.tracking_no, '^WITH\\s+(ORD-[0-9]+)'))[1]),
                        ''
                    ) AS resolved_with_root,
                    COALESCE(wc.linked_children, ARRAY[]::text[]) AS linked_children,
                    CASE
                        WHEN UPPER(TRIM(COALESCE(om.dispatch_status, ''))) IN ('PENDING', 'PACKED', 'WAITING') THEN ''
                        ELSE COALESCE(
                            NULLIF(UPPER((regexp_match(om.tracking_no, '([A-Za-z]{2}[0-9]{9}[A-Za-z]{2})'))[1]), ''),
                            NULLIF(UPPER((regexp_match(parent_om.tracking_no, '([A-Za-z]{2}[0-9]{9}[A-Za-z]{2})'))[1]), ''),
                            NULLIF(UPPER((regexp_match(gp_om.tracking_no, '([A-Za-z]{2}[0-9]{9}[A-Za-z]{2})'))[1]), ''),
                            NULLIF(UPPER((regexp_match(om.tracking_no, '\\(([A-Za-z0-9]+)\\)'))[1]), ''),
                            NULLIF(TRIM(om.tracking_no), ''),
                            NULLIF(TRIM(ot.tracking_no), ''),
                            NULLIF(TRIM(cp_ord.tracking), ''),
                            CASE WHEN UPPER(TRIM(COALESCE(om.dispatch_status, ''))) = 'SHOPPY' THEN 'SHOP PICKUP' ELSE '' END
                        )
                    END AS resolved_tracking,
                    COALESCE(NULLIF(TRIM(om.india_post_status), ''), NULLIF(TRIM(parent_om.india_post_status), ''), NULLIF(TRIM(gp_om.india_post_status), ''), NULLIF(TRIM(mb.delivery_status), ''), '') AS resolved_ip_status,
                    COALESCE(NULLIF(TRIM(om.india_post_event), ''), NULLIF(TRIM(parent_om.india_post_event), ''), NULLIF(TRIM(gp_om.india_post_event), ''), '') AS resolved_ip_event,
                    COALESCE(NULLIF(TRIM(om.india_post_destination), ''), NULLIF(TRIM(parent_om.india_post_destination), ''), NULLIF(TRIM(gp_om.india_post_destination), ''), NULLIF(TRIM(mb.destination), ''), '') AS resolved_ip_destination,
                    COALESCE(NULLIF(TRIM(om.india_post_booked_date), ''), NULLIF(TRIM(parent_om.india_post_booked_date), ''), NULLIF(TRIM(gp_om.india_post_booked_date), ''), NULLIF(TRIM(mb.booked_date), ''), '') AS resolved_ip_booked_date,
                    COALESCE(NULLIF(TRIM(om.india_post_delivery_date), ''), NULLIF(TRIM(parent_om.india_post_delivery_date), ''), NULLIF(TRIM(gp_om.india_post_delivery_date), ''), NULLIF(TRIM(mb.delivery_date), ''), '') AS resolved_ip_delivery_date,
                    COALESCE(NULLIF(TRIM(om.mobile), ''), NULLIF(TRIM(cp_ord.mobile), ''), NULLIF(TRIM(cust.mobile), ''), '') AS resolved_mobile,
                    COALESCE(NULLIF(TRIM(om.city), ''), NULLIF(TRIM(cp_ord.city), ''), '') AS resolved_city,
                    COALESCE(NULLIF(TRIM(om.state), ''), NULLIF(TRIM(cp_ord.state), ''), '') AS resolved_state,
                    COALESCE(NULLIF(TRIM(om.pincode), ''), NULLIF(TRIM(cp_ord.pincode), ''), '') AS resolved_pincode
                FROM orders_master om
                LEFT JOIN orders_master parent_om
                    ON UPPER(TRIM(parent_om.order_no)) = COALESCE(
                        NULLIF(UPPER(TRIM(om.with_order_no)), ''),
                        UPPER((regexp_match(om.tracking_no, '^WITH\\s+(ORD-[0-9]+)'))[1])
                    )
                LEFT JOIN orders_master gp_om
                    ON UPPER(TRIM(gp_om.order_no)) = COALESCE(
                        NULLIF(UPPER(TRIM(parent_om.with_order_no)), ''),
                        UPPER((regexp_match(parent_om.tracking_no, '^WITH\\s+(ORD-[0-9]+)'))[1])
                    )
                LEFT JOIN with_children wc
                    ON UPPER(TRIM(om.order_no)) = wc.parent_ord
                LEFT JOIN customers cust
                    ON (om.member_id IS NOT NULL AND TRIM(om.member_id) != '' AND UPPER(TRIM(cust.member_id)) = UPPER(TRIM(om.member_id)))
                LEFT JOIN order_trackings ot
                    ON (om.order_no IS NOT NULL AND TRIM(om.order_no) != '' AND UPPER(TRIM(ot.order_no)) = UPPER(TRIM(om.order_no)) AND ot.tracking_no IS NOT NULL AND TRIM(ot.tracking_no) != '')
                LEFT JOIN LATERAL (
                    SELECT tracking, mobile, city, state, pincode
                    FROM consignment_parcels cp
                    WHERE om.order_no IS NOT NULL AND TRIM(om.order_no) != '' AND UPPER(TRIM(cp.order_no)) = UPPER(TRIM(om.order_no))
                    ORDER BY cp.id DESC
                    LIMIT 1
                ) cp_ord ON true
                LEFT JOIN LATERAL (
                    SELECT delivery_status, destination, booked_date, delivery_date
                    FROM main_database m
                    WHERE COALESCE(NULLIF(om.tracking_no, ''), parent_om.tracking_no, gp_om.tracking_no, '') ~ '[A-Za-z]{2}[0-9]{9}[A-Za-z]{2}'
                      AND UPPER(TRIM(m.tracking)) = UPPER(TRIM(COALESCE(NULLIF(om.tracking_no, ''), parent_om.tracking_no, gp_om.tracking_no, '')))
                    ORDER BY m.sr_no DESC
                    LIMIT 1
                ) mb ON true
            )
            SELECT
                id,
                order_no,
                member_id,
                name,
                order_date,
                pv,
                amount,
                dispatch_status,
                avg_status,
                with_order_no,
                resolved_with_parent,
                resolved_with_root,
                linked_children,
                resolved_tracking AS tracking,
                resolved_ip_status AS ip_status,
                resolved_ip_event AS ip_event,
                resolved_ip_destination AS ip_destination,
                resolved_ip_booked_date AS ip_booked_date,
                resolved_ip_delivery_date AS ip_delivery_date,
                resolved_mobile AS mobile,
                resolved_city AS city,
                resolved_state AS state,
                resolved_pincode AS pincode
            FROM matched_orders
            WHERE UPPER(TRIM(COALESCE(member_id, ''))) IN ($1, $2)
               OR REPLACE(UPPER(TRIM(COALESCE(order_no, ''))), '-', '') IN ($1, $2)
               OR UPPER(TRIM(COALESCE(resolved_tracking, ''))) IN ($1, $2)
               OR (resolved_tracking LIKE 'WITH%' AND UPPER(COALESCE((regexp_match(resolved_tracking, '\\(([A-Za-z0-9]+)\\)'))[1], '')) IN ($1, $2))
               OR ($3 != '' AND RIGHT(regexp_replace(COALESCE(resolved_mobile, ''), '[^0-9]', '', 'g'), 10) = $3)
            ORDER BY
                CASE WHEN order_no ~ '^ORD-[0-9]+$' THEN CAST(SUBSTRING(order_no FROM 5) AS INTEGER) ELSE 0 END DESC,
                id DESC
        `;

        const result = await db.query(querySql, [withAv, withoutAv, mobileLast10]);

        if (!result.rows || result.rows.length === 0) {
            const timeTaken = Date.now() - startTime;
            logger.whatsapp('WARN', `Tracking lookup: No records found for [${cleanRaw}]`, { query: cleanRaw, ip: req.ip, durationMs: timeTaken });
            return res.status(404).json({ error: 'No tracking data found for this member' });
        }

        const first = result.rows[0];
        const memberName = first.name || 'Valued Member';

        // Deduplicate and group unique orders/parcels with highlighted latest status & WITH links
        const uniqueOrders = [];
        const seen = new Set();
        for (const row of result.rows) {
            const trkInfo = resolveOrderTrackingDisplay(row);
            const od = (row.order_date || '').trim();
            const ordNo = (row.order_no || '').trim().toUpperCase();
            const key = ordNo || `${trkInfo.displayTracking}_${od}`;
            if (!seen.has(key)) {
                seen.add(key);
                const statusObj = resolveClearParcelStatus(row, trkInfo);
                const highlightedStatus = formatHighlightedStatus(statusObj);
                const currentLocation = resolveCurrentLocation(row, statusObj.key);
                const withMeta = resolveWithSummary(row);
                uniqueOrders.push({
                    order_no: ordNo,
                    order_date: od || 'Recent',
                    tracking: trkInfo.displayTracking,
                    status_key: statusObj.key,
                    latest_status: statusObj.text,
                    current_status: statusObj.text,
                    current_location: currentLocation,
                    highlighted_status: highlightedStatus,
                    assurance_note: ASSURANCE_BY_STATUS_KEY[statusObj.key] || '',
                    with_info: withMeta.withLabel,
                    with_order: withMeta.withOrder,
                    with_orders: withMeta.withOrders,
                    latest_event: (row.ip_event || '').trim(),
                    booked_date: (row.ip_booked_date || '').trim(),
                    delivery_date: (row.ip_delivery_date || '').trim(),
                    destination: (row.ip_destination || '').trim(),
                    dispatch_status: String(row.dispatch_status || '').trim().toUpperCase(),
                    pv: row.pv || '0',
                    amount: row.amount || '0',
                    city: row.city || '',
                    state: row.state || '',
                    pincode: (row.pincode || '').trim(),
                    mobile: row.mobile || '',
                    distance_km: null,
                    scan_pincode: '',
                    final_pincode: '',
                    estimated_delivery: '',
                    estimated_min_date: '',
                    estimated_max_date: '',
                    is_revised_estimate: false,
                    tracking_url: trkInfo.tracking && !trkInfo.isShopPickup ? INDIA_POST_HOME_URL : ''
                });
            }
        }

        // Enrich visible parcels (up to MAX_WHATSAPP_PARCELS) with km distance & 2-3 day expected delivery window
        await Promise.all(uniqueOrders.slice(0, MAX_WHATSAPP_PARCELS).map(async (ord) => {
            try {
                const est = await estimateParcelDeliveryAndDistance(ord);
                ord.distance_km = est.distance_km;
                ord.scan_pincode = est.scan_pincode;
                ord.final_pincode = est.final_pincode;
                ord.estimated_delivery = est.estimated_delivery;
                ord.estimated_min_date = est.estimated_min_date;
                ord.estimated_max_date = est.estimated_max_date;
                ord.is_revised_estimate = est.is_revised_estimate;
                if (est.is_revised_estimate && est.revised_assurance_note) {
                    ord.assurance_note = est.revised_assurance_note;
                }
            } catch (estErr) {
                console.warn('Delivery estimator skipped:', estErr?.message || estErr);
            }
        }));

        const latestOrder = uniqueOrders[0];
        const trackingNo = latestOrder.tracking;
        const allTrackingsStr = uniqueOrders.map((o) => o.tracking).join(', ');
        const { parcelInfo: parcelDetailsText, assuranceNote } = buildMinimalParcelInfo(uniqueOrders);
        const readyMsg = buildMinimalReplyMessage({
            memberName,
            memberId: first.member_id,
            parcelInfo: parcelDetailsText,
            orders: uniqueOrders
        });

        const pvVal = latestOrder.pv || '0';
        const amountVal = latestOrder.amount || '0';
        const timeTaken = Date.now() - startTime;

        logger.whatsapp('SUCCESS', `Tracking lookup: ${first.member_id} (${memberName}) • ${uniqueOrders.length} parcel(s) • [${trackingNo}] • Status: ${latestOrder.latest_status}`, {
            query: cleanRaw,
            member_id: first.member_id,
            name: memberName,
            parcelsCount: uniqueOrders.length,
            tracking: allTrackingsStr,
            latest_status: latestOrder.latest_status,
            with_info: latestOrder.with_info,
            ip: req.ip,
            durationMs: timeTaken
        });

        return res.json({
            success: true,
            count: uniqueOrders.length,
            tracking: trackingNo,
            consignmentid: trackingNo,
            all_trackings: allTrackingsStr,
            latest_status: latestOrder.latest_status,
            current_status: latestOrder.current_status,
            current_location: latestOrder.current_location,
            distance_km: latestOrder.distance_km,
            estimated_delivery: latestOrder.estimated_delivery,
            is_revised_estimate: latestOrder.is_revised_estimate,
            status: latestOrder.latest_status,
            highlighted_status: latestOrder.highlighted_status,
            assurance_note: assuranceNote,
            with_info: latestOrder.with_info,
            parcel_info: readyMsg,
            parcel_details: parcelDetailsText,
            name: memberName,
            member_id: first.member_id,
            pv: pvVal,
            amount: amountVal,
            reply_text: readyMsg,
            message: readyMsg,
            data: {
                count: uniqueOrders.length,
                member_id: first.member_id,
                name: memberName,
                pv: pvVal,
                amount: amountVal,
                tracking: trackingNo,
                consignmentid: trackingNo,
                all_trackings: allTrackingsStr,
                latest_status: latestOrder.latest_status,
                current_status: latestOrder.current_status,
                current_location: latestOrder.current_location,
                distance_km: latestOrder.distance_km,
                scan_pincode: latestOrder.scan_pincode,
                final_pincode: latestOrder.final_pincode,
                estimated_delivery: latestOrder.estimated_delivery,
                estimated_min_date: latestOrder.estimated_min_date,
                estimated_max_date: latestOrder.estimated_max_date,
                is_revised_estimate: latestOrder.is_revised_estimate,
                status: latestOrder.latest_status,
                highlighted_status: latestOrder.highlighted_status,
                assurance_note: assuranceNote,
                with_info: latestOrder.with_info,
                latest_event: latestOrder.latest_event,
                delivery_date: latestOrder.delivery_date,
                destination: latestOrder.destination,
                parcel_info: readyMsg,
                parcel_details: parcelDetailsText,
                order_date: latestOrder.order_date,
                city: latestOrder.city || '',
                state: latestOrder.state || '',
                pincode: latestOrder.pincode || '',
                tracking_url: INDIA_POST_HOME_URL,
                reply_text: readyMsg,
                orders: uniqueOrders
            }
        });
    } catch (err) {
        console.error('Tracking API error:', err);
        return res.status(500).json({ error: 'Server error: ' + err.message });
    }
};
