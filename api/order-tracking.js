const db = require('../db');
const logger = require('../config/logger');

const INDIA_POST_URL = 'https://www.indiapost.gov.in/_layouts/15/dpt.cept.tracking/trackconsignment.aspx';
const NO_TRACKING_LABEL = 'No Tracking';

/**
 * Normalizes an incoming order number (e.g. "ORD-001802", "ord1802", "1802")
 * into canonical candidate strings for exact lookup in orders_master.
 */
function normalizeOrderCandidates(rawInput) {
    const compact = String(rawInput || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!compact) return { display: '', candidates: [] };

    const candidates = new Set([compact]);
    const noSep = compact.replace(/[-_]/g, '');
    candidates.add(noSep);

    const digitsMatch = noSep.match(/^(?:ORD)?(\d+)$/);
    if (digitsMatch) {
        const numStr = digitsMatch[1];
        const unpadded = String(parseInt(numStr, 10));
        const padded6 = numStr.length >= 6 ? numStr : numStr.padStart(6, '0');

        candidates.add(`ORD-${numStr}`);
        candidates.add(`ORD${numStr}`);
        candidates.add(`ORD-${padded6}`);
        candidates.add(`ORD${padded6}`);

        if (unpadded && unpadded !== 'NaN') {
            candidates.add(`ORD-${unpadded.padStart(6, '0')}`);
        }
        return { display: `ORD-${padded6}`, candidates: Array.from(candidates) };
    }

    return { display: compact, candidates: Array.from(candidates) };
}

/**
 * Resolves the clean tracking number from an orders_master record (including linked WITH orders).
 */
function resolveOrderTracking(row) {
    if (!row) {
        return { tracking: '', rawTracking: '', isShopPickup: false, linkedWithOrder: '' };
    }

    const status = String(row.dispatch_status || '').trim().toUpperCase();
    const raw = String(row.tracking_no || '').trim().toUpperCase();
    const parentRaw = String(row.parent_tracking_no || '').trim().toUpperCase();
    const linkedWith = String(row.with_order_no || '').trim().toUpperCase();

    if (status === 'PENDING' || status === 'PACKED' || status === 'WAITING') {
        return { tracking: '', rawTracking: '', isShopPickup: false, linkedWithOrder: '' };
    }

    if (status === 'SHOPPY' || raw.includes('SHOP')) {
        return {
            tracking: 'SHOP PICKUP',
            rawTracking: raw || 'SHOP PICKUP',
            isShopPickup: true,
            linkedWithOrder: linkedWith
        };
    }

    // Extract actual courier barcode from "WITH ORD-001560 (CG245529014IN)"
    const withParensMatch = raw.match(/^WITH\s+(ORD-[0-9]+)\s*\(([A-Z0-9]+)\)/i);
    if (withParensMatch) {
        return {
            tracking: withParensMatch[2].toUpperCase(),
            rawTracking: raw,
            isShopPickup: false,
            linkedWithOrder: withParensMatch[1].toUpperCase()
        };
    }

    // Fallback to parent order's tracking_no in orders_master if linked via with_order_no
    if ((!raw || raw === 'PENDING' || raw.startsWith('WITH')) && parentRaw && !parentRaw.startsWith('WITH')) {
        return {
            tracking: parentRaw,
            rawTracking: raw || parentRaw,
            isShopPickup: parentRaw.includes('SHOP'),
            linkedWithOrder: linkedWith
        };
    }

    if (!raw || raw === 'PENDING' || raw.startsWith('WITH')) {
        return { tracking: '', rawTracking: raw, isShopPickup: false, linkedWithOrder: linkedWith };
    }

    return { tracking: raw, rawTracking: raw, isShopPickup: false, linkedWithOrder: linkedWith };
}

/**
 * Public Order-to-Tracking Lookup API (orders_master only).
 * Supports GET / POST:
 *   /api/order-tracking?order_no=ORD-001802
 *   /api/order-tracking/ORD-001802
 */
module.exports = async (req, res) => {
    const startTime = Date.now();

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    if (req.method !== 'GET' && req.method !== 'POST') {
        return res.status(405).json({
            success: false,
            error: 'Method not allowed',
            message: 'Use GET or POST with an order_no parameter.'
        });
    }

    let rawOrderInput = '';
    try {
        rawOrderInput =
            req.params?.order_no ||
            req.query?.order_no ||
            req.query?.orderNo ||
            req.query?.order ||
            req.query?.ord ||
            req.query?.id ||
            req.body?.order_no ||
            req.body?.orderNo ||
            req.body?.order ||
            req.body?.ord ||
            req.body?.id ||
            '';

        if (!rawOrderInput) {
            const pathParts = (req.path || '').split('/').filter(Boolean);
            const lastPart = pathParts[pathParts.length - 1];
            if (lastPart && lastPart.toLowerCase() !== 'order-tracking') {
                rawOrderInput = lastPart;
            }
        }

        const { display, candidates } = normalizeOrderCandidates(rawOrderInput);
        if (!display || candidates.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'Missing order_no parameter',
                message: 'Please provide an order number (e.g. ?order_no=ORD-001802).'
            });
        }

        const sql = `
            SELECT
                om.id,
                om.order_no,
                om.order_date,
                om.member_id,
                om.name,
                om.tracking_no,
                om.dispatch_status,
                om.with_order_no,
                parent_om.tracking_no AS parent_tracking_no
            FROM orders_master om
            LEFT JOIN orders_master parent_om
                ON (
                    om.with_order_no IS NOT NULL
                    AND TRIM(om.with_order_no) != ''
                    AND UPPER(TRIM(parent_om.order_no)) = UPPER(TRIM(om.with_order_no))
                )
            WHERE UPPER(TRIM(COALESCE(om.order_no, ''))) = ANY($1::varchar[])
               OR REPLACE(UPPER(TRIM(COALESCE(om.order_no, ''))), '-', '') = ANY($1::varchar[])
            ORDER BY om.id DESC
            LIMIT 1
        `;

        const result = await db.query(sql, [candidates]);
        const row = result.rows[0] || null;
        const durationMs = Date.now() - startTime;

        if (!row) {
            logger.whatsapp('WARN', `Order Tracking API: Order [${display}] not found in orders_master`, {
                order_no: display,
                ip: req.ip,
                durationMs
            });
            return res.status(200).json({
                success: true,
                found: false,
                has_tracking: false,
                order_no: display,
                tracking_number: NO_TRACKING_LABEL,
                tracking: NO_TRACKING_LABEL,
                dispatch_status: 'NOT_FOUND',
                tracking_url: '',
                message: NO_TRACKING_LABEL
            });
        }

        const resolved = resolveOrderTracking(row);
        const hasTracking = Boolean(resolved.tracking);
        const trackingValue = hasTracking ? resolved.tracking : NO_TRACKING_LABEL;
        const dispatchStatus = String(row.dispatch_status || (hasTracking ? 'DISPATCHED' : 'PENDING')).trim().toUpperCase();
        const trackingUrl = hasTracking && !resolved.isShopPickup ? INDIA_POST_URL : '';

        logger.whatsapp('SUCCESS', `Order Tracking API: ${row.order_no} -> ${trackingValue}`, {
            order_no: row.order_no,
            tracking: trackingValue,
            hasTracking,
            ip: req.ip,
            durationMs
        });

        return res.status(200).json({
            success: true,
            found: true,
            has_tracking: hasTracking,
            order_no: row.order_no || display,
            tracking_number: trackingValue,
            tracking: trackingValue,
            dispatch_status: dispatchStatus,
            member_id: row.member_id || '',
            name: row.name || '',
            order_date: row.order_date || '',
            shipped_with_order: resolved.linkedWithOrder || '',
            raw_tracking: resolved.rawTracking || '',
            tracking_url: trackingUrl,
            message: trackingValue
        });
    } catch (err) {
        console.error('Order Tracking API Error:', err);
        logger.whatsapp('ERROR', `Order Tracking API Error for [${rawOrderInput}]: ${err.message}`, {
            order_no: rawOrderInput,
            error: err.message,
            ip: req.ip,
            durationMs: Date.now() - startTime
        });
        return res.status(500).json({
            success: false,
            error: 'Internal server error',
            message: err.message
        });
    }
};
