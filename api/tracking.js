const db = require('../db');
const logger = require('../config/logger');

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
            WITH matched_orders AS (
                SELECT
                    om.id,
                    om.order_no,
                    om.member_id,
                    om.name,
                    om.order_date,
                    om.pv,
                    om.amount,
                    om.dispatch_status,
                    CASE
                        WHEN UPPER(TRIM(COALESCE(om.dispatch_status, ''))) IN ('PENDING', 'PACKED', 'WAITING') THEN ''
                        ELSE COALESCE(
                            NULLIF(TRIM(om.tracking_no), ''),
                            NULLIF(TRIM(ot.tracking_no), ''),
                            NULLIF(TRIM(cp_ord.tracking), ''),
                            CASE WHEN UPPER(TRIM(COALESCE(om.dispatch_status, ''))) = 'SHOPPY' THEN 'SHOP PICKUP' ELSE '' END
                        )
                    END AS resolved_tracking,
                    COALESCE(NULLIF(TRIM(om.mobile), ''), NULLIF(TRIM(cp_ord.mobile), ''), NULLIF(TRIM(cust.mobile), ''), '') AS resolved_mobile,
                    COALESCE(NULLIF(TRIM(om.city), ''), NULLIF(TRIM(cp_ord.city), ''), '') AS resolved_city,
                    COALESCE(NULLIF(TRIM(om.state), ''), NULLIF(TRIM(cp_ord.state), ''), '') AS resolved_state,
                    COALESCE(NULLIF(TRIM(om.pincode), ''), NULLIF(TRIM(cp_ord.pincode), ''), '') AS resolved_pincode
                FROM orders_master om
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
                resolved_tracking AS tracking,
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

        // Deduplicate and group unique orders/parcels
        const uniqueOrders = [];
        const seen = new Set();
        for (const row of result.rows) {
            const tr = (row.tracking || '').trim().toUpperCase();
            const od = (row.order_date || '').trim();
            const ordNo = (row.order_no || '').trim().toUpperCase();
            const key = ordNo || `${tr}_${od}`;
            if (!seen.has(key)) {
                seen.add(key);
                uniqueOrders.push({
                    order_no: ordNo,
                    order_date: od || 'Recent',
                    tracking: tr || 'Pending Dispatch',
                    pv: row.pv || '0',
                    amount: row.amount || '0',
                    city: row.city || '',
                    state: row.state || '',
                    mobile: row.mobile || '',
                    tracking_url: tr && tr !== 'Pending Dispatch' ? 'https://www.indiapost.gov.in/_layouts/15/dpt.cept.tracking/trackconsignment.aspx' : ''
                });
            }
        }

        const latestOrder = uniqueOrders[0];
        const trackingNo = latestOrder.tracking;
        const allTrackingsStr = uniqueOrders.map(o => o.tracking).join(', ');

        // Format parcel list text (each parcel shows its own specific PV & Amount!)
        let parcelDetailsText = '';
        let readyMsg = '';
        const indiapostUrl = 'https://www.indiapost.gov.in/_layouts/15/dpt.cept.tracking/trackconsignment.aspx';

        const pvVal = latestOrder.pv || '0';
        const amountVal = latestOrder.amount || '0';

        if (uniqueOrders.length === 1) {
            parcelDetailsText = `🚚 Tracking Number (Tap to Copy):\n\`${latestOrder.tracking}\`\n💎 PV: ${latestOrder.pv} | 💰 Amount: ₹${latestOrder.amount}\n📅 Order Date: ${latestOrder.order_date}`;
            readyMsg = `Hello ${memberName},\n\nYour Parcel has been dispatched Successfully! 📦\n\n🆔 Member ID: ${first.member_id}\n\n${parcelDetailsText}\n\nYou can track your parcel using the India Post tracking portal:\n${indiapostUrl}\n\nIf you need any assistance, Please feel free to contact us.\nThank you,\n\n*AviraCare Team*`;
        } else {
            parcelDetailsText = uniqueOrders.map((o, idx) => {
                return `📦 Parcel ${idx + 1} (Tap to Copy):\n🚚 \`${o.tracking}\`\n💎 PV: ${o.pv} | 💰 Amount: ₹${o.amount}\n📅 Date: ${o.order_date}`;
            }).join('\n\n');

            readyMsg = `Hello ${memberName},\n\nWe found ${uniqueOrders.length} parcels for your account: 📦\n\n🆔 Member ID: ${first.member_id}\n\n${parcelDetailsText}\n\nYou can track your parcels using the India Post tracking portal:\n${indiapostUrl}\n\nIf you need any assistance, Please feel free to contact us.\nThank you,\n\n*AviraCare Team*`;
        }

        const timeTaken = Date.now() - startTime;
        logger.whatsapp('SUCCESS', `Tracking lookup: Matched ${first.member_id} (${memberName}) • ${uniqueOrders.length} parcel(s) • Tracking: [${allTrackingsStr}]`, {
            query: cleanRaw,
            member_id: first.member_id,
            name: memberName,
            parcelsCount: uniqueOrders.length,
            tracking: allTrackingsStr,
            ip: req.ip,
            durationMs: timeTaken
        });

        return res.json({
            success: true,
            count: uniqueOrders.length,
            tracking: trackingNo,
            consignmentid: trackingNo,
            all_trackings: allTrackingsStr,
            parcel_info: parcelDetailsText,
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
                parcel_info: parcelDetailsText,
                order_date: latestOrder.order_date,
                city: latestOrder.city || '',
                state: latestOrder.state || '',
                tracking_url: indiapostUrl,
                orders: uniqueOrders
            }
        });
    } catch (err) {
        console.error('Tracking API error:', err);
        return res.status(500).json({ error: 'Server error: ' + err.message });
    }
};
