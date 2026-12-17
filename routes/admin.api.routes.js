const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { Readable } = require('stream');
const ExcelJS = require('exceljs');
const db = require('../db');
const { checkAdmin } = require('../middleware/auth');
const { upload, uploadPdf, memoryUpload } = require('../config/multer');
const { uploadFile, deleteCloudinaryFile } = require('../config/cloudinary');
const orderSyncBot = require('../config/order_sync');
const avgTrackingBot = require('../config/avg_tracking_push_bot');
const analysisBot = require('../config/analysis_bot');
const indiaPostBot = require('../config/indiapost_bot');
const stockManager = require('../config/stock_manager');
const logger = require('../config/logger');

// Protect all admin APIs with checkAdmin
router.use(checkAdmin);

// 🔄 2. Match Confirm DB Mapping
router.get('/match-confirm-db', async (req, res) => {
    try {
        const result = await db.query('SELECT order_date, member_id, name, pv, amount FROM orders_master');
        
        let dbRowsMap = {};
        
        result.rows.forEach(row => {
            if (row.name) {
                const rawName = row.name.toUpperCase().trim();
                const cleanKey = rawName.replace(/[^A-Z0-9]/g, '');
                
                const rowDataObj = {
                    dateStr: row.order_date || '',
                    memberId: row.member_id || '',
                    pv: row.pv || '0',
                    amount: row.amount || '0'
                };

                dbRowsMap[cleanKey] = rowDataObj;
                dbRowsMap[rawName] = rowDataObj;
            }
        });

        res.json({ success: true, dbData: dbRowsMap });
    } catch (error) {
        console.error("DB Match Fetch Error:", error);
        res.json({ success: false, msg: error.message });
    }
});

// 📥 3. Upload Orders Master Excel
router.post('/upload-orders-excel', upload.single('excelFile'), async (req, res) => {
    try {
        if (!req.file) return res.json({ success: false, msg: "Please select an Excel file." });

        const filePath = req.file.path;
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(filePath);
        const worksheet = workbook.getWorksheet(1) || workbook.worksheets[0];

        let addedCount = 0;
        let skippedCount = 0;

        function formatDateObj(d) {
            const day = d.getDate();
            let suffix = 'th';
            if (day === 1 || day === 21 || day === 31) suffix = 'st';
            else if (day === 2 || day === 22) suffix = 'nd';
            else if (day === 3 || day === 23) suffix = 'rd';
            const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
            return `${day}${suffix} ${months[d.getMonth()]} ${d.getFullYear()}`;
        }

        const parseExcelDate = (cell) => {
            if (!cell || cell.value === null || cell.value === undefined) return '';

            let val = cell.value;

            if (val instanceof Date) {
                return formatDateObj(val);
            }

            if (typeof val === 'object') {
                if (val.result instanceof Date) return formatDateObj(val.result);
                if (val.result) val = val.result;
                else if (cell.text) val = cell.text;
            }

            let rawStr = cell.text ? String(cell.text).trim() : String(val).trim();
            let cleanDateText = rawStr.replace(/(\d+)(st|nd|rd|th)/i, '$1');

            let parsedDate = new Date(cleanDateText);
            if (!isNaN(parsedDate.getTime())) {
                return formatDateObj(parsedDate);
            }

            return rawStr;
        };

        if (worksheet) {
            // Load existing orders to accurately filter duplicates without SQL constraint errors
            const existingRes = await db.query('SELECT order_date, member_id, name, pv, amount FROM orders_master');
            const existingSet = new Set(
                existingRes.rows.map(r => 
                    `${String(r.order_date || '').trim()}|${String(r.member_id || '').trim().toUpperCase()}|${String(r.name || '').trim().toUpperCase()}|${String(r.pv || '0').trim()}|${String(r.amount || '0').trim()}`
                )
            );

            const newRows = [];

            for (let rowNumber = 3; rowNumber <= worksheet.rowCount; rowNumber++) {
                const row = worksheet.getRow(rowNumber);

                const dateCell = row.getCell(2);
                const memberId = row.getCell(5).text ? String(row.getCell(5).text).trim().toUpperCase() : '';
                const name = row.getCell(6).text ? String(row.getCell(6).text).trim().toUpperCase() : '';
                const pv = row.getCell(8).value !== null && row.getCell(8).value !== undefined ? String(row.getCell(8).value).trim() : '0';
                const amount = row.getCell(9).value !== null && row.getCell(9).value !== undefined ? String(row.getCell(9).value).trim() : '0';

                if (name && name !== 'NAME') {
                    const formattedDate = parseExcelDate(dateCell);
                    const sig = `${formattedDate}|${memberId}|${name}|${pv}|${amount}`;

                    if (!existingSet.has(sig)) {
                        existingSet.add(sig);
                        newRows.push({
                            order_date: formattedDate,
                            member_id: memberId,
                            name: name,
                            pv: pv,
                            amount: amount
                        });
                        addedCount++;
                    } else {
                        skippedCount++;
                    }
                }
            }

            // Insert new rows inside transaction into both orders_master and main_database
            if (newRows.length > 0) {
                const client = await db.pool.connect();
                try {
                    await client.query('BEGIN');
                    const insertSql = `
                        INSERT INTO orders_master (order_date, member_id, name, pv, amount)
                        VALUES ($1, $2, $3, $4, $5)
                        RETURNING *;
                    `;
                    const insertMainSql = `
                        INSERT INTO main_database (order_no, order_date, member_id, name, pv, amount, tracking, delivery_status)
                        VALUES ($1, $2, $3, $4, $5, '', 'Pending')
                        ON CONFLICT (order_no) DO NOTHING;
                    `;
                    for (const item of newRows) {
                        const omRes = await client.query(insertSql, [
                            item.order_date,
                            item.member_id,
                            item.name,
                            item.pv,
                            item.amount
                        ]);
                        const insertedOm = omRes.rows[0];
                        if (insertedOm) {
                            await client.query(insertMainSql, [
                                insertedOm.order_no,
                                insertedOm.order_date,
                                insertedOm.member_id,
                                insertedOm.name,
                                insertedOm.pv,
                                insertedOm.amount
                            ]);
                        }
                    }
                    await client.query('COMMIT');
                } catch (insertErr) {
                    await client.query('ROLLBACK');
                    throw insertErr;
                } finally {
                    client.release();
                }
            }
        }

        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
        }

        const allOrders = await db.query('SELECT * FROM orders_master ORDER BY id DESC');
        res.json({
            success: true,
            msg: `🎉 ${addedCount} New Entries added(${skippedCount} Duplicate Entry Deleted)`,
            orders: allOrders.rows
        });

    } catch (error) {
        console.error("Order Excel Import Error:", error);
        res.json({ success: false, msg: error.message });
    }
});

// 📦 Shared Helper: Fetch all orders from orders_master with tracking, dispatch status & v2 details
const getOrdersMasterWithTracking = () => db.getOrdersMasterWithTracking();

const VALID_DISPATCH_STATUSES = new Set(['PENDING', 'PACKED', 'WAITING', 'DISPATCHED', 'SHOPPY', 'RETURNED', 'REDISPATCHED']);
const UNSHIPPED_DISPATCH_STATUSES = new Set(['PENDING', 'PACKED', 'WAITING']);

function getMainDbUnshippedLabel(status) {
    if (status === 'WAITING') return 'Waiting';
    if (status === 'PACKED') return 'Packed';
    return 'Pending';
}

/**
 * Resolves the next dispatch_status cleanly given current status, tracking, and optional explicit target.
 */
function resolveNextDispatchStatus(currentStatus, currentTracking, nextTracking, explicitStatus) {
    const cleanExplicit = explicitStatus ? String(explicitStatus).toUpperCase().trim() : '';
    if (VALID_DISPATCH_STATUSES.has(cleanExplicit)) return cleanExplicit;

    const curStatus = String(currentStatus || '').toUpperCase().trim() ||
        (currentTracking ? (currentTracking.toUpperCase().includes('SHOP') ? 'SHOPPY' : 'DISPATCHED') : 'PENDING');
    if (nextTracking) {
        if (nextTracking.toUpperCase().includes('SHOP') && curStatus !== 'RETURNED') return 'SHOPPY';
        if (curStatus === 'RETURNED') return 'REDISPATCHED';
        if (UNSHIPPED_DISPATCH_STATUSES.has(curStatus) || curStatus === 'SHOPPY') return 'DISPATCHED';
        return curStatus;
    }
    return (curStatus === 'DISPATCHED' || curStatus === 'SHOPPY') ? 'PENDING' : curStatus;
}

/**
 * Propagates a newly assigned tracking number in bulk to any orders linked via with_order_no.
 */
async function propagateTrackingToWithOrdersBatch(parentEntries = [], { deferStockSync = false } = {}) {
    const normalized = [];
    const seen = new Map();
    for (const entry of (Array.isArray(parentEntries) ? parentEntries : [])) {
        const cleanParent = String(entry?.orderNo || entry?.order_no || '').toUpperCase().trim();
        const cleanTrk = String(entry?.trackingNo || entry?.tracking_no || '').toUpperCase().trim();
        if (!cleanParent || !cleanTrk) continue;
        const childStatus = (String(entry?.status || '').toUpperCase().trim() === 'SHOPPY' || cleanTrk.includes('SHOP'))
            ? 'SHOPPY'
            : 'DISPATCHED';
        seen.set(cleanParent, { cleanParent, cleanTrk, childStatus });
    }
    normalized.push(...seen.values());
    if (normalized.length === 0) return [];

    const linkedRes = await db.query(`
        UPDATE orders_master AS om
        SET tracking_no = u.tracking_no,
            dispatch_status = CASE
                WHEN COALESCE(UPPER(TRIM(om.dispatch_status)), 'PENDING') IN ('PENDING', 'PACKED', 'WAITING', 'DISPATCHED', 'SHOPPY') THEN u.child_status
                ELSE om.dispatch_status
            END
        FROM unnest($1::varchar[], $2::varchar[], $3::varchar[]) AS u(parent_ord, tracking_no, child_status)
        WHERE UPPER(TRIM(om.with_order_no)) = u.parent_ord
        RETURNING om.order_no, om.member_id, u.parent_ord, u.tracking_no, u.child_status
    `, [
        normalized.map(n => n.cleanParent),
        normalized.map(n => n.cleanTrk),
        normalized.map(n => n.childStatus)
    ]);

    const children = linkedRes.rows.filter(c => c.order_no);
    if (children.length === 0) return [];

    await Promise.all([
        db.query(`
            UPDATE main_database AS mb
            SET tracking = u.tracking_no,
                delivery_status = COALESCE(NULLIF(u.delivery_status, ''), mb.delivery_status)
            FROM unnest($1::varchar[], $2::varchar[], $3::varchar[]) AS u(order_no, tracking_no, delivery_status)
            WHERE mb.order_no = u.order_no
        `, [
            children.map(c => c.order_no),
            children.map(c => c.tracking_no),
            children.map(c => (c.child_status === 'SHOPPY' ? 'Shop Pickup' : ''))
        ]),
        db.query(`
            INSERT INTO order_trackings (order_no, tracking_no, member_id, updated_at)
            SELECT order_no, tracking_no, NULLIF(member_id, ''), NOW()
            FROM unnest($1::varchar[], $2::varchar[], $3::varchar[]) AS u(order_no, tracking_no, member_id)
            ON CONFLICT (order_no) DO UPDATE
            SET tracking_no = EXCLUDED.tracking_no, member_id = EXCLUDED.member_id, updated_at = NOW()
        `, [
            children.map(c => c.order_no),
            children.map(c => c.tracking_no),
            children.map(c => c.member_id || '')
        ])
    ]);

    const stockOrders = children.map(c => ({
        orderNo: c.order_no,
        nextStatus: c.child_status,
        note: `Linked With ${c.parent_ord}`
    }));

    if (!deferStockSync && stockOrders.length > 0) {
        await stockManager.syncStockForOrdersBatch({ orders: stockOrders });
    }
    if (stockOrders.length > 0) {
        await avgTrackingBot.enqueueOrderNos(stockOrders.map(s => s.orderNo)).catch(() => {});
    }
    return stockOrders;
}

async function propagateTrackingToWithOrders(parentOrderNo, trackingNo, parentStatus = '', opts = {}) {
    return await propagateTrackingToWithOrdersBatch(
        [{ orderNo: parentOrderNo, trackingNo, status: parentStatus }],
        opts
    );
}

/**
 * Decodes common HTML entities (&amp;, &#x2B;, &#39;, etc.) and collapses extra spaces.
 */
function decodeBasicHtmlEntities(value) {
    if (value === null || value === undefined) return '';
    return String(value)
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)))
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Syncs orders_master tracking & dispatch_status when Consignment/Manual Entry assigns a tracking number.
 */
async function syncOrderMasterTrackingOnManualSave(orderNo, tracking, contactPatch = null, { deferStockSync = false } = {}) {
    if (!orderNo) return [];
    await db.ensureOrdersV2Schema();
    const cleanOrd = orderNo.toUpperCase().trim();
    const cleanTrk = (tracking || '').toUpperCase().trim();
    const mobilePatch = contactPatch?.mobile ? String(contactPatch.mobile).trim() : '';
    const pincodePatch = contactPatch?.pincode ? String(contactPatch.pincode).trim() : '';
    const cityPatch = contactPatch?.city ? String(contactPatch.city).trim().toUpperCase() : '';
    const statePatch = contactPatch?.state ? String(contactPatch.state).trim().toUpperCase() : '';
    const addressPatch = contactPatch?.address ? decodeBasicHtmlEntities(contactPatch.address).toUpperCase() : '';

    const updRes = await db.query(`
        UPDATE orders_master
        SET tracking_no = CASE WHEN $1::varchar != '' THEN $1::varchar ELSE tracking_no END,
            dispatch_status = CASE
                WHEN $1::varchar != '' AND UPPER($1::varchar) LIKE '%SHOP%' THEN 'SHOPPY'
                WHEN $1::varchar != '' AND COALESCE(UPPER(TRIM(dispatch_status)), 'PENDING') = 'RETURNED' THEN 'REDISPATCHED'
                WHEN $1::varchar != '' AND COALESCE(UPPER(TRIM(dispatch_status)), 'PENDING') IN ('PENDING', 'PACKED', 'WAITING', 'SHOPPY') THEN 'DISPATCHED'
                ELSE COALESCE(dispatch_status, 'PENDING')
            END,
            redispatched_at = CASE
                WHEN $1::varchar != '' AND COALESCE(UPPER(TRIM(dispatch_status)), 'PENDING') = 'RETURNED' THEN NOW()
                ELSE redispatched_at
            END,
            mobile = COALESCE(NULLIF(TRIM(mobile), ''), NULLIF($3::varchar, ''), ''),
            pincode = COALESCE(NULLIF(TRIM(pincode), ''), NULLIF($4::varchar, ''), ''),
            city = COALESCE(NULLIF(TRIM(city), ''), NULLIF($5::varchar, ''), ''),
            state = COALESCE(NULLIF(TRIM(state), ''), NULLIF($6::varchar, ''), ''),
            address = COALESCE(NULLIF(TRIM(address), ''), NULLIF($7::text, ''), '')
        WHERE UPPER(order_no) = $2::varchar
        RETURNING dispatch_status
    `, [cleanTrk, cleanOrd, mobilePatch, pincodePatch, cityPatch, statePatch, addressPatch]);

    if (!cleanTrk) return [];

    const syncedStatus = updRes.rows[0]?.dispatch_status || (cleanTrk.includes('SHOP') ? 'SHOPPY' : 'DISPATCHED');
    const childStockOrders = await propagateTrackingToWithOrders(cleanOrd, cleanTrk, syncedStatus, { deferStockSync: true });
    const stockOrders = [
        { orderNo: cleanOrd, nextStatus: syncedStatus, note: `Dispatched (${cleanTrk})` },
        ...childStockOrders
    ];
    if (!deferStockSync) {
        await stockManager.syncStockForOrdersBatch({ orders: stockOrders });
    }
    await avgTrackingBot.enqueueOrderNos(stockOrders.map(s => s.orderNo)).catch(() => {});
    return stockOrders;
}

/**
 * Shared helper that clears tracking, consignment link, and tracking vault entries when an order moves back to PENDING or WAITING.
 */
async function resetOrderTrackingForUnshippedStatus(orderNo, targetStatus) {
    const cleanOrd = String(orderNo || '').toUpperCase().trim();
    if (!cleanOrd) return;
    const mbStatus = getMainDbUnshippedLabel(targetStatus);

    await db.query('DELETE FROM order_trackings WHERE UPPER(TRIM(order_no)) = $1::varchar', [cleanOrd]);
    await db.query('DELETE FROM consignment_parcels WHERE UPPER(TRIM(order_no)) = $1::varchar', [cleanOrd]);
    await db.query(`
        UPDATE main_database
        SET tracking = '',
            consignment_id = NULL,
            delivery_status = $1::varchar
        WHERE UPPER(TRIM(order_no)) = $2::varchar
    `, [mbStatus, cleanOrd]);
    await stockManager.syncStockForOrderStatusChange({
        orderNo: cleanOrd,
        nextStatus: targetStatus,
        note: `Moved back to ${targetStatus}`
    });
}

// ✏️ 4. Update Single Order (With Tracking Number Editing, Shop Pickup & Dispatch Status Support)
router.post('/update-order/:id', async (req, res) => {
    try {
        await db.ensureOrdersV2Schema();
        const { id } = req.params;
        const { orderDate, memberId, name, pv, amount, trackingNo, dispatchStatus, statusNote, withOrderNo } = req.body;

        const existingRes = await db.query('SELECT * FROM orders_master WHERE id = $1', [id]);
        if (existingRes.rows.length === 0) {
            return res.json({ success: false, msg: 'Order not found.' });
        }
        const prev = existingRes.rows[0];
        const prevTracking = (prev.tracking_no || '').trim().toUpperCase();
        let cleanTracking = trackingNo !== undefined ? trackingNo.trim().toUpperCase() : prevTracking;
        const cleanWithOrderNo = withOrderNo !== undefined ? String(withOrderNo).trim().toUpperCase() : (prev.with_order_no || '');

        // If linked with another order and tracking wasn't entered manually, inherit parent order's tracking
        if (cleanWithOrderNo && !cleanTracking) {
            const parentRes = await db.query(`
                SELECT COALESCE(
                    NULLIF(om.tracking_no, ''),
                    (SELECT NULLIF(ot.tracking_no, '') FROM order_trackings ot WHERE ot.order_no = om.order_no LIMIT 1),
                    (SELECT NULLIF(cp.tracking, '') FROM consignment_parcels cp WHERE cp.order_no = om.order_no ORDER BY cp.id DESC LIMIT 1),
                    (SELECT NULLIF(mb.tracking, '') FROM main_database mb WHERE mb.order_no = om.order_no ORDER BY mb.sr_no DESC LIMIT 1),
                    ''
                ) as resolved_tracking
                FROM orders_master om
                WHERE UPPER(om.order_no) = $1::varchar
                LIMIT 1
            `, [cleanWithOrderNo]);
            if (parentRes.rows[0]?.resolved_tracking) {
                cleanTracking = parentRes.rows[0].resolved_tracking.trim().toUpperCase();
            }
        }

        const nextStatus = cleanWithOrderNo && (!dispatchStatus || dispatchStatus === '')
            ? (cleanTracking.includes('SHOP') ? 'SHOPPY' : 'DISPATCHED')
            : resolveNextDispatchStatus(prev.dispatch_status, prevTracking, cleanTracking, dispatchStatus);

        const isUnshippedStatus = UNSHIPPED_DISPATCH_STATUSES.has(nextStatus);
        if (isUnshippedStatus) {
            cleanTracking = '';
        }
        const effectiveWithOrderNo = isUnshippedStatus ? '' : cleanWithOrderNo;

        let history = Array.isArray(prev.tracking_history) ? [...prev.tracking_history] : [];
        if ((prevTracking && prevTracking !== cleanTracking) || nextStatus !== prev.dispatch_status) {
            history.push({
                tracking_no: cleanTracking || prevTracking || '',
                previous_tracking: prevTracking || '',
                status: nextStatus,
                note: (statusNote || (effectiveWithOrderNo ? `With ${effectiveWithOrderNo}` : '')).trim(),
                changed_at: new Date().toISOString()
            });
        }

        const updateQuery = `
            UPDATE orders_master 
            SET order_date = $1::varchar,
                member_id = $2::varchar,
                name = $3::varchar,
                pv = $4::varchar,
                amount = $5::varchar,
                tracking_no = $6::varchar,
                dispatch_status = $7::varchar,
                status_note = COALESCE(NULLIF($8::text, ''), status_note),
                returned_at = CASE WHEN $7::varchar = 'RETURNED' THEN COALESCE(returned_at, NOW()) ELSE returned_at END,
                redispatched_at = CASE WHEN $7::varchar = 'REDISPATCHED' THEN NOW() ELSE redispatched_at END,
                tracking_history = $9::jsonb,
                with_order_no = NULLIF($11::varchar, '')
            WHERE id = $10::int
            RETURNING *;
        `;

        const updatedRes = await db.query(updateQuery, [
            (orderDate !== undefined ? orderDate : prev.order_date || '').trim(),
            (memberId !== undefined ? memberId : prev.member_id || '').toUpperCase().trim(),
            (name !== undefined ? name : prev.name || '').toUpperCase().trim(),
            (pv !== undefined ? pv : prev.pv || '0').toString().trim(),
            (amount !== undefined ? amount : prev.amount || '0').toString().trim(),
            cleanTracking,
            nextStatus,
            (statusNote || '').trim(),
            JSON.stringify(history),
            id,
            effectiveWithOrderNo
        ]);

        const updatedOrder = updatedRes.rows[0];
        if (updatedOrder && updatedOrder.order_no) {
            if (isUnshippedStatus) {
                await resetOrderTrackingForUnshippedStatus(updatedOrder.order_no, nextStatus);
            } else {
                await db.query(`
                    UPDATE consignment_parcels 
                    SET tracking = $1 
                    WHERE order_no = $2
                `, [cleanTracking, updatedOrder.order_no]);

                const mainDeliveryStatus = nextStatus === 'RETURNED'
                    ? 'Returned'
                    : (nextStatus === 'REDISPATCHED'
                        ? 'Redispatched'
                        : (nextStatus === 'SHOPPY' ? 'Shop Pickup' : null));

                await db.query(`
                    INSERT INTO main_database (order_no, member_id, name, order_date, pv, amount, tracking, delivery_status)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8::varchar, 'Pending'))
                    ON CONFLICT (order_no) DO UPDATE
                    SET member_id = EXCLUDED.member_id,
                        name = EXCLUDED.name,
                        order_date = EXCLUDED.order_date,
                        pv = EXCLUDED.pv,
                        amount = EXCLUDED.amount,
                        tracking = EXCLUDED.tracking,
                        delivery_status = COALESCE($8::varchar, main_database.delivery_status);
                `, [
                    updatedOrder.order_no,
                    updatedOrder.member_id,
                    updatedOrder.name,
                    updatedOrder.order_date,
                    updatedOrder.pv,
                    updatedOrder.amount,
                    cleanTracking,
                    mainDeliveryStatus
                ]);

                if (cleanTracking) {
                    await db.query(`
                        INSERT INTO order_trackings (order_no, tracking_no, member_id, updated_at)
                        VALUES ($1, $2, $3, NOW())
                        ON CONFLICT (order_no) DO UPDATE
                        SET tracking_no = EXCLUDED.tracking_no, member_id = EXCLUDED.member_id, updated_at = NOW();
                    `, [updatedOrder.order_no, cleanTracking, updatedOrder.member_id]);

                    await propagateTrackingToWithOrders(updatedOrder.order_no, cleanTracking, nextStatus);
                }
                await stockManager.syncStockForOrderStatusChange({
                    orderNo: updatedOrder.order_no,
                    nextStatus,
                    returnCondition: req.body?.returnCondition || 'PENDING_REVIEW',
                    note: (statusNote || '').trim()
                });
                if (cleanTracking) {
                    await avgTrackingBot.enqueueOrderNos([updatedOrder.order_no]).catch(() => {});
                }
            }
        }

        const allOrders = await getOrdersMasterWithTracking();
        res.json({ success: true, msg: "Order updated successfully", orders: allOrders.rows });
    } catch (err) {
        console.error("Update Order Error:", err);
        res.json({ success: false, msg: err.message });
    }
});

// 🗑️ 5. Delete Single Order
router.delete('/delete-order/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const oRes = await db.query('SELECT order_no FROM orders_master WHERE id = $1', [id]);
        if (oRes.rows.length > 0 && oRes.rows[0].order_no) {
            await db.query('DELETE FROM main_database WHERE order_no = $1', [oRes.rows[0].order_no]);
        }
        await db.query('DELETE FROM orders_master WHERE id = $1', [id]);

        const allOrders = await getOrdersMasterWithTracking();
        res.json({ success: true, msg: "Order deleted successfully", orders: allOrders.rows });
    } catch (err) {
        console.error("Delete Order Error:", err);
        res.json({ success: false, msg: err.message });
    }
});

// 🗑️ 6. Delete Multiple Selected Orders
router.post('/delete-multiple-orders', async (req, res) => {
    try {
        const { ids } = req.body;

        if (!ids || !Array.isArray(ids) || ids.length === 0) {
            return res.json({ success: false, msg: "No orders selected for deletion." });
        }

        const numericIds = ids.map(id => parseInt(id)).filter(id => !isNaN(id));

        if (numericIds.length === 0) {
            return res.json({ success: false, msg: "Invalid order IDs provided." });
        }

        const placeholders = numericIds.map((_, index) => `$${index + 1}`).join(', ');
        const deleteQuery = `DELETE FROM orders_master WHERE id IN (${placeholders})`;

        await db.query(deleteQuery, numericIds);

        const allOrders = await getOrdersMasterWithTracking();
        
        res.json({ 
            success: true, 
            msg: `${numericIds.length} orders deleted successfully`, 
            orders: allOrders.rows 
        });
    } catch (err) {
        console.error("Bulk Delete Orders Error:", err);
        res.json({ success: false, msg: err.message });
    }
});

// 🗑️ 7. Delete Bulk Orders (ANY array syntax)
router.post('/delete-bulk-orders', async (req, res) => {
    try {
        const { ids } = req.body;

        if (!ids || !Array.isArray(ids) || ids.length === 0) {
            return res.json({ success: false, msg: "No Entries Are Selected." });
        }

        await db.query('DELETE FROM orders_master WHERE id = ANY($1::int[])', [ids]);

        const allOrders = await getOrdersMasterWithTracking();
        
        res.json({ 
            success: true, 
            msg: ` ${ids.length} Entry Deleted Successfully!`, 
            orders: allOrders.rows 
        });

    } catch (err) {
        console.error("Bulk Delete Orders Error:", err);
        res.json({ success: false, msg: "Server Error: " + err.message });
    }
});

// 🏬 7b. Bulk Mark Orders as Shoppee / Shop Pickup
router.post('/bulk-shoppee-orders', async (req, res) => {
    try {
        const { ids } = req.body;

        if (!ids || !Array.isArray(ids) || ids.length === 0) {
            return res.json({ success: false, msg: "No orders selected for Shoppee update." });
        }

        const numericIds = ids.map(id => parseInt(id)).filter(id => !isNaN(id));
        if (numericIds.length === 0) {
            return res.json({ success: false, msg: "Invalid order IDs provided." });
        }

        // 1. Fetch targeted orders to retrieve order_no, member_id, and details
        const fetchRes = await db.query(
            `SELECT id, order_no, member_id, name, order_date, pv, amount FROM orders_master WHERE id = ANY($1::int[])`,
            [numericIds]
        );

        if (fetchRes.rows.length === 0) {
            return res.json({ success: false, msg: "No matching orders found." });
        }

        // 2. Bulk update orders_master tracking_no to 'SHOP PICKUP' and move to SHOPPY section
        await db.query(
            `UPDATE orders_master
             SET tracking_no = 'SHOP PICKUP',
                 dispatch_status = 'SHOPPY'
             WHERE id = ANY($1::int[])`,
            [numericIds]
        );

        const orderNos = fetchRes.rows.map(r => r.order_no).filter(Boolean);

        if (orderNos.length > 0) {
            const uniqueShoppyMap = new Map();
            fetchRes.rows.forEach(r => {
                if (r.order_no) uniqueShoppyMap.set(r.order_no, r);
            });
            const shoppyRows = Array.from(uniqueShoppyMap.values());

            const [, , , , childStockOrders] = await Promise.all([
                db.query(
                    `UPDATE main_database SET tracking = 'SHOP PICKUP', delivery_status = 'Shop Pickup' WHERE order_no = ANY($1::varchar[])`,
                    [orderNos]
                ),
                db.query(
                    `UPDATE consignment_parcels SET tracking = 'SHOP PICKUP' WHERE order_no = ANY($1::varchar[])`,
                    [orderNos]
                ),
                db.query(`
                    INSERT INTO main_database (order_no, member_id, name, order_date, pv, amount, tracking, delivery_status)
                    SELECT order_no, member_id, name, order_date, pv, amount, 'SHOP PICKUP', 'Shop Pickup'
                    FROM unnest($1::varchar[], $2::varchar[], $3::varchar[], $4::varchar[], $5::varchar[], $6::varchar[])
                        AS u(order_no, member_id, name, order_date, pv, amount)
                    ON CONFLICT (order_no) DO UPDATE
                    SET tracking = 'SHOP PICKUP', delivery_status = 'Shop Pickup'
                `, [
                    shoppyRows.map(r => r.order_no),
                    shoppyRows.map(r => r.member_id || ''),
                    shoppyRows.map(r => r.name || ''),
                    shoppyRows.map(r => r.order_date || ''),
                    shoppyRows.map(r => String(r.pv || '0')),
                    shoppyRows.map(r => String(r.amount || '0'))
                ]),
                db.query(`
                    INSERT INTO order_trackings (order_no, tracking_no, member_id, updated_at)
                    SELECT order_no, 'SHOP PICKUP', NULLIF(member_id, ''), NOW()
                    FROM unnest($1::varchar[], $2::varchar[]) AS u(order_no, member_id)
                    ON CONFLICT (order_no) DO UPDATE
                    SET tracking_no = 'SHOP PICKUP', member_id = EXCLUDED.member_id, updated_at = NOW()
                `, [
                    shoppyRows.map(r => r.order_no),
                    shoppyRows.map(r => r.member_id || '')
                ]),
                propagateTrackingToWithOrdersBatch(
                    shoppyRows.map(r => ({ orderNo: r.order_no, trackingNo: 'SHOP PICKUP', status: 'SHOPPY' })),
                    { deferStockSync: true }
                )
            ]);

            const stockOrders = [
                ...shoppyRows.map(r => ({ orderNo: r.order_no, nextStatus: 'SHOPPY', note: 'Bulk Shoppy' })),
                ...childStockOrders
            ];
            await stockManager.syncStockForOrdersBatch({ orders: stockOrders });
            await avgTrackingBot.enqueueOrderNos(stockOrders.map(s => s.orderNo)).catch(() => {});
        }

        const allOrders = await getOrdersMasterWithTracking();

        res.json({
            success: true,
            msg: `Successfully marked ${numericIds.length} orders as Shoppee (Shop Pickup)!`,
            orders: allOrders.rows
        });
    } catch (err) {
        console.error("Bulk Shoppee Orders Error:", err);
        res.json({ success: false, msg: "Server Error: " + err.message });
    }
});

// 🎟️ 8. Update Query Ticket Status
router.post('/queries/update-status', async (req, res) => {
    try {
        const { ticketId, status } = req.body;
        await db.query('UPDATE query_tickets SET status = $1 WHERE id = $2', [status, ticketId]);
        res.json({ success: true, msg: "Ticket status updated successfully" });
    } catch (error) {
        console.error("Update Query Status Error:", error);
        res.json({ success: false, msg: error.message });
    }
});

// 🔎 9. Fetch Details by Pincode or Name
router.get('/fetch-details', async (req, res) => {
    const pincode = req.query.pincode ? String(req.query.pincode).trim() : '';
    const name = req.query.name ? req.query.name.trim().toUpperCase() : '';
    
    let responseData = { success: false, memberId: '', city: '', state: '', address: '' };

    try {
        if (pincode.length > 0) {
            const pinResult = await db.query('SELECT * FROM pincodes WHERE pincode = $1 LIMIT 1', [pincode]);
            
            if (pinResult.rows.length > 0) {
                const pinRow = pinResult.rows[0];
                responseData.address = pinRow.address ? pinRow.address.toString().toUpperCase().trim() : '';
                responseData.city = pinRow.city ? pinRow.city.toString().toUpperCase().trim() : '';
                responseData.state = pinRow.state ? pinRow.state.toString().toUpperCase().trim() : '';
                responseData.success = true; 
            }
        }

        if (name.length > 0) {
            const nameResult = await db.query('SELECT member_id FROM main_database WHERE UPPER(name) LIKE $1 LIMIT 1', [`%${name}%`]);
            if (nameResult.rows.length > 0) {
                responseData.memberId = nameResult.rows[0].member_id ? nameResult.rows[0].member_id.toUpperCase().trim() : '';
                responseData.success = true;
            }
        }

        res.json(responseData);
    } catch (error) {
        console.error("Fetch Details Error:", error); 
        res.json({ success: false, msg: error.message });
    }
});

// 📦 Consignments Engine APIs
// 1. Fetch All Consignments with Parcel Counts
router.get('/consignments', async (req, res) => {
    try {
        const result = await db.query(`
            SELECT c.*, 
                   COALESCE(COUNT(p.id), 0)::int as total_parcels
            FROM consignments c
            LEFT JOIN consignment_parcels p ON c.id = p.consignment_id
            GROUP BY c.id
            ORDER BY c.id DESC
        `);
        res.json({ success: true, consignments: result.rows });
    } catch (error) {
        console.error("Fetch Consignments Error:", error);
        res.status(500).json({ success: false, msg: error.message });
    }
});

//  Helper to generate a guaranteed unique consignment number (e.g. CN-271026 or CN-271026-01)
async function generateUniqueConsignmentNumber() {
    const now = new Date();
    const d = String(now.getDate());
    const m = String(now.getMonth() + 1);
    const y = String(now.getFullYear()).slice(-2);
    const baseNo = `CN-${d}${m}${y}`;

    // Check if base exists
    const checkRes = await db.query('SELECT consignment_no FROM consignments WHERE consignment_no LIKE $1', [`${baseNo}%`]);
    const existingNos = new Set(checkRes.rows.map(r => (r.consignment_no || '').toUpperCase().trim()));

    if (!existingNos.has(baseNo)) {
        return baseNo;
    }

    // Try suffixes -01, -02, -03 ...
    for (let i = 1; i <= 99; i++) {
        const candidate = `${baseNo}-${String(i).padStart(2, '0')}`;
        if (!existingNos.has(candidate)) {
            return candidate;
        }
    }
    return `${baseNo}-${Date.now().toString().slice(-4)}`;
}

// 1.1 Generate guaranteed unique consignment number
router.get('/generate-consignment-no', async (req, res) => {
    try {
        const uniqueNo = await generateUniqueConsignmentNumber();
        res.json({ success: true, consignment_no: uniqueNo });
    } catch (err) {
        console.error("Error generating consignment no:", err);
        res.status(500).json({ success: false, msg: err.message });
    }
});

// 2. Create New Consignment
router.post('/create-consignment', async (req, res) => {
    try {
        let { consignment_no, title, dispatch_date, notes } = req.body;
        
        // Auto-generate unique consignment_no if blank
        if (!consignment_no || !consignment_no.trim()) {
            consignment_no = await generateUniqueConsignmentNumber();
        } else {
            consignment_no = consignment_no.trim().toUpperCase();
            // Verify uniqueness in DB, auto-append unique suffix if already exists
            const existsCheck = await db.query('SELECT id FROM consignments WHERE UPPER(consignment_no) = $1', [consignment_no]);
            if (existsCheck.rows.length > 0) {
                for (let i = 1; i <= 99; i++) {
                    const candidate = `${consignment_no}-${String(i).padStart(2, '0')}`;
                    const cCheck = await db.query('SELECT id FROM consignments WHERE UPPER(consignment_no) = $1', [candidate]);
                    if (cCheck.rows.length === 0) {
                        consignment_no = candidate;
                        break;
                    }
                }
            }
        }

        // Default title if blank
        if (!title || !title.trim()) {
            const now = new Date();
            const d = String(now.getDate());
            const m = String(now.getMonth() + 1);
            const y = String(now.getFullYear()).slice(-2);
            title = `${d}-${m}-${y} Dispatch`;
        }
        title = title.trim();

        // Default dispatch_date if blank
        if (!dispatch_date || !dispatch_date.trim()) {
            const now = new Date();
            dispatch_date = now.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
        }
        dispatch_date = dispatch_date.trim();

        const insertQuery = `
            INSERT INTO consignments (consignment_no, title, dispatch_date, status, notes)
            VALUES ($1, $2, $3, 'ACTIVE', $4)
            RETURNING *
        `;
        const result = await db.query(insertQuery, [consignment_no, title, dispatch_date, notes || '']);
        const newConsignment = result.rows[0];
        newConsignment.total_parcels = 0;

        res.json({ success: true, consignment: newConsignment, msg: "Consignment created successfully" });
    } catch (error) {
        console.error("Create Consignment Error:", error);
        res.status(500).json({ success: false, msg: error.message });
    }
});

// 3. Delete Consignment and its Parcels
router.delete('/delete-consignment/:id', async (req, res) => {
    try {
        const targetId = parseInt(req.params.id, 10);
        if (isNaN(targetId)) {
            return res.status(400).json({ success: false, msg: "Invalid Consignment ID" });
        }

        // Clean up from consignment_parcels and pending_entries
        await db.query('DELETE FROM consignment_parcels WHERE consignment_id = $1', [targetId]);
        await db.query('DELETE FROM pending_entries WHERE consignment_id = $1', [targetId]);
        await db.query('DELETE FROM consignments WHERE id = $1', [targetId]);

        res.json({ success: true, msg: "Consignment and its parcels deleted successfully" });
    } catch (error) {
        console.error("Delete Consignment Error:", error);
        res.status(500).json({ success: false, msg: error.message });
    }
});

// 4. Fetch Details & Parcels of a Specific Consignment
router.get('/consignment-details/:id', async (req, res) => {
    try {
        const targetId = parseInt(req.params.id, 10);
        if (isNaN(targetId)) {
            return res.status(400).json({ success: false, msg: "Invalid Consignment ID" });
        }

        const cRes = await db.query('SELECT * FROM consignments WHERE id = $1', [targetId]);
        if (cRes.rows.length === 0) {
            return res.status(404).json({ success: false, msg: "Consignment not found" });
        }

        res.json({
            success: true,
            consignment: cRes.rows[0],
            parcels: await db.getConsignmentParcelsResolved(targetId, { asc: false })
        });
    } catch (error) {
        console.error("Consignment Details Error:", error);
        res.status(500).json({ success: false, msg: error.message });
    }
});

// 4.1 Fetch Pending Dispatch Orders for Consignment Selection (Fast single-query pending engine)
router.get('/consignment-pending-orders', async (req, res) => {
    try {
        const consignmentId = req.query.consignmentId ? parseInt(req.query.consignmentId, 10) : null;
        const rows = await db.getConsignmentPendingOrdersFast(consignmentId);
        const orders = rows.map(r => ({
            ...r,
            name: decodeBasicHtmlEntities(r.name || ''),
            city: decodeBasicHtmlEntities(r.city || '').toUpperCase(),
            state: decodeBasicHtmlEntities(r.state || '').toUpperCase(),
            address: decodeBasicHtmlEntities(r.address || '').toUpperCase()
        }));

        res.json({ success: true, orders, totalPending: orders.length });
    } catch (error) {
        console.error('Consignment Pending Orders Error:', error);
        res.status(500).json({ success: false, msg: error.message });
    }
});

// 5. Delete Consignment Parcel
router.delete('/delete-consignment-parcel/:id', async (req, res) => {
    try {
        const targetId = parseInt(req.params.id, 10);
        if (isNaN(targetId)) {
            return res.status(400).json({ success: false, msg: "Invalid Parcel ID" });
        }

        let removedOrderNo = '';
        const pRes = await db.query('SELECT * FROM consignment_parcels WHERE id = $1', [targetId]);
        if (pRes.rows.length > 0) {
            const parcel = pRes.rows[0];
            const cleanTrk = String(parcel.tracking || '').toUpperCase().trim();
            const cleanOrd = String(parcel.order_no || '').toUpperCase().trim();
            removedOrderNo = cleanOrd;

            const delOps = [db.query('DELETE FROM consignment_parcels WHERE id = $1', [targetId])];
            if (cleanTrk) {
                delOps.push(db.query(`
                    DELETE FROM pending_entries 
                    WHERE id IN (
                        SELECT id FROM pending_entries 
                        WHERE UPPER(tracking) = $1 AND (consignment_id = $2 OR consignment_id IS NULL)
                        ORDER BY id DESC LIMIT 1
                    )
                `, [cleanTrk, parcel.consignment_id]));
            }
            await Promise.all(delOps);

            if (cleanOrd) {
                const [remRes, ordRes] = await Promise.all([
                    db.query('SELECT id FROM consignment_parcels WHERE UPPER(TRIM(order_no)) = $1 LIMIT 1', [cleanOrd]),
                    db.query('SELECT tracking_no, dispatch_status FROM orders_master WHERE UPPER(TRIM(order_no)) = $1 LIMIT 1', [cleanOrd])
                ]);
                if (remRes.rows.length === 0 && ordRes.rows.length > 0) {
                    const omTrk = String(ordRes.rows[0].tracking_no || '').toUpperCase().trim();
                    if (!omTrk || !cleanTrk || omTrk === cleanTrk) {
                        const ops = [
                            db.query(`UPDATE orders_master SET tracking_no = '', dispatch_status = 'PENDING' WHERE UPPER(TRIM(order_no)) = $1`, [cleanOrd]),
                            db.query(`UPDATE main_database SET tracking = '', consignment_id = NULL WHERE UPPER(TRIM(order_no)) = $1`, [cleanOrd]),
                            db.query(`SELECT order_no, member_id FROM orders_master WHERE UPPER(TRIM(with_order_no)) = $1`, [cleanOrd]),
                            stockManager.syncStockForOrderStatusChange({ orderNo: cleanOrd, nextStatus: 'PENDING', note: 'Consignment parcel deleted' })
                        ];
                        if (cleanTrk) {
                            ops.push(db.query(`DELETE FROM order_trackings WHERE UPPER(TRIM(order_no)) = $1 AND UPPER(TRIM(tracking_no)) = $2`, [cleanOrd, cleanTrk]));
                        }
                        const [, , linkedChildren] = await Promise.all(ops);

                        if (linkedChildren.rows.length > 0) {
                            const withLabel = `WITH ${cleanOrd}`;
                            const childNos = linkedChildren.rows.map(c => String(c.order_no || '').toUpperCase().trim()).filter(Boolean);
                            if (childNos.length > 0) {
                                await Promise.all([
                                    db.query(`UPDATE orders_master SET tracking_no = $1, dispatch_status = 'DISPATCHED' WHERE UPPER(TRIM(order_no)) = ANY($2::varchar[])`, [withLabel, childNos]),
                                    db.query(`UPDATE main_database SET tracking = $1 WHERE UPPER(TRIM(order_no)) = ANY($2::varchar[])`, [withLabel, childNos]),
                                    db.query(`
                                        INSERT INTO order_trackings (order_no, tracking_no, member_id, updated_at)
                                        SELECT order_no, $2::varchar, NULLIF(member_id, ''), NOW()
                                        FROM unnest($1::varchar[], $3::varchar[]) AS u(order_no, member_id)
                                        ON CONFLICT (order_no) DO UPDATE SET tracking_no = EXCLUDED.tracking_no, updated_at = NOW()
                                    `, [childNos, withLabel, linkedChildren.rows.map(c => c.member_id || '')])
                                ]);
                            }
                        }
                    }
                }
            }
        }

        res.json({ success: true, msg: "Parcel removed successfully", removedOrderNo });
    } catch (error) {
        console.error("Delete Consignment Parcel Error:", error);
        res.status(500).json({ success: false, msg: error.message });
    }
});

// 🔍 5.1 Search & Barcode Scan Orders from Order Master (With Customer Mobile)
router.get('/search-orders', async (req, res) => {
    try {
        const q = (req.query.q || '').trim();
        if (!q) {
            return res.json({ success: true, orders: [], exactMatch: false, order: null });
        }

        // Check for exact order_no or member_id match (ideal for barcode scanner gun)
        const exactSql = `
            SELECT o.id, o.order_no, o.member_id, o.name, o.order_date, o.pv, o.amount,
                   COALESCE(NULLIF(TRIM(o.mobile), ''), NULLIF(TRIM(c.mobile), ''), '') as mobile,
                   COALESCE(c.email, '') as email,
                   COALESCE(NULLIF(TRIM(o.pincode), ''), '') as pincode,
                   COALESCE(o.city, '') as city,
                   COALESCE(o.state, '') as state,
                   COALESCE(o.address, '') as address
            FROM orders_master o
            LEFT JOIN customers c ON UPPER(o.member_id) = UPPER(c.member_id)
            WHERE UPPER(o.order_no) = UPPER($1) 
               OR UPPER(o.order_no) = UPPER('ORD-' || $1)
               OR UPPER(o.member_id) = UPPER($1)
            LIMIT 1
        `;
        const exactRes = await db.query(exactSql, [q]);
        const exactOrder = exactRes.rows.length > 0 ? exactRes.rows[0] : null;

        // Search matching orders by name, order_no, or member_id
        const searchSql = `
            SELECT o.id, o.order_no, o.member_id, o.name, o.order_date, o.pv, o.amount,
                   COALESCE(NULLIF(TRIM(o.mobile), ''), NULLIF(TRIM(c.mobile), ''), '') as mobile,
                   COALESCE(c.email, '') as email,
                   COALESCE(NULLIF(TRIM(o.pincode), ''), '') as pincode,
                   COALESCE(o.city, '') as city,
                   COALESCE(o.state, '') as state,
                   COALESCE(o.address, '') as address
            FROM orders_master o
            LEFT JOIN customers c ON UPPER(o.member_id) = UPPER(c.member_id)
            WHERE o.name ILIKE $1 
               OR o.order_no ILIKE $1 
               OR o.member_id ILIKE $1
            ORDER BY 
                CASE 
                    WHEN UPPER(o.order_no) = UPPER($2) THEN 1
                    WHEN UPPER(o.member_id) = UPPER($2) THEN 2
                    WHEN UPPER(o.name) = UPPER($2) THEN 3
                    WHEN UPPER(o.name) LIKE (UPPER($2) || '%') THEN 4
                    ELSE 5 
                END,
                o.name ASC
            LIMIT 25
        `;
        const searchRes = await db.query(searchSql, [`%${q}%`, q]);

        res.json({
            success: true,
            exactMatch: Boolean(exactOrder),
            order: exactOrder,
            orders: searchRes.rows
        });
    } catch (err) {
        console.error("Order search error:", err);
        res.status(500).json({ success: false, msg: err.message });
    }
});

// 🔍 5.2 Search Members by Member ID, Name, or Mobile (With Latest Order Info)
router.get('/search-members', async (req, res) => {
    try {
        const q = (req.query.q || '').trim();
        if (!q) {
            return res.json({ success: true, members: [], exactMatch: false, member: null });
        }

        const sql = `
            SELECT c.id, c.member_id, c.name, c.mobile, c.email,
                   o.order_no, o.order_date, o.pv, o.amount
            FROM customers c
            LEFT JOIN LATERAL (
                SELECT order_no, order_date, pv, amount
                FROM orders_master
                WHERE UPPER(member_id) = UPPER(c.member_id)
                ORDER BY id DESC
                LIMIT 1
            ) o ON true
            WHERE c.member_id ILIKE $1 
               OR c.name ILIKE $1 
               OR c.mobile ILIKE $1
            ORDER BY 
                CASE 
                    WHEN UPPER(c.member_id) = UPPER($2) THEN 1
                    WHEN UPPER(c.member_id) LIKE (UPPER($2) || '%') THEN 2
                    WHEN UPPER(c.name) LIKE (UPPER($2) || '%') THEN 3
                    ELSE 4
                END,
                c.member_id ASC
            LIMIT 25
        `;
        const result = await db.query(sql, [`%${q}%`, q]);

        let exactMember = null;
        if (result.rows.length > 0 && result.rows[0].member_id.toUpperCase() === q.toUpperCase()) {
            exactMember = result.rows[0];
        }

        res.json({
            success: true,
            exactMatch: Boolean(exactMember),
            member: exactMember,
            members: result.rows
        });
    } catch (err) {
        console.error("Member search error:", err);
        res.status(500).json({ success: false, msg: err.message });
    }
});

/**
 * Shared helper that persists a single parcel into consignment_parcels, main_database, orders_master, and order_trackings.
 * Resolves Address Line 1, City, and State from PostgreSQL `pincodes` using Order Slip mobile/pincode first.
 */
async function saveParcelEntryToConsignment(item, explicitConsignmentId = null, preloadedPinMap = null, { preloadedSlipRow = undefined, deferStockSync = false } = {}) {
    const consignmentId = explicitConsignmentId || (item.consignment_id ? parseInt(item.consignment_id, 10) : null);

    const tracking = String(item.tracking || '').trim().toUpperCase();
    const weight = String(item.weight || '').trim();
    const length = String(item.length || '').trim();
    const breadth = String(item.breadth || '').trim();
    const height = String(item.height || '').trim();
    const order_no = String(item.order_no || '').trim().toUpperCase();
    const member_id = String(item.member_id || '').trim().toUpperCase();
    const order_date = String(item.order_date || '').trim();
    const pv = item.pv !== undefined && item.pv !== null ? String(item.pv).trim() : '';
    const amount = item.amount !== undefined && item.amount !== null ? String(item.amount).trim() : '';

    // Always prefer Order Slip name, mobile & pincode from orders_master when this parcel is linked to an order
    let slipRow = preloadedSlipRow;
    if (slipRow === undefined && order_no) {
        const slipRes = await db.query(
            `SELECT NULLIF(TRIM(name), '') AS name, NULLIF(TRIM(mobile), '') AS mobile, NULLIF(TRIM(pincode), '') AS pincode, city, state, address, items_json
             FROM orders_master
             WHERE UPPER(TRIM(order_no)) = $1
             LIMIT 1`,
            [order_no]
        );
        slipRow = slipRes.rows[0] || null;
    }

    const name = decodeBasicHtmlEntities(slipRow?.name || item.name || '').toUpperCase();
    const rawMobile = slipRow?.mobile || item.mobile || '';
    const mobile = String(rawMobile).replace(/[^0-9]/g, '').slice(-10) || String(rawMobile).trim();
    const rawPin = slipRow?.pincode || item.pincode || '';
    const pincode = String(rawPin).replace(/[^0-9]/g, '').trim() || String(rawPin).trim();

    const pinMap = (preloadedPinMap && (!pincode || preloadedPinMap.has(pincode)))
        ? preloadedPinMap
        : (pincode ? await db.getPincodeDetailsMap([pincode]) : new Map());
    const pinInfo = pinMap.get(pincode) || {};

    const city = (pinInfo.city || decodeBasicHtmlEntities(item.city || slipRow?.city || '')).toUpperCase();
    const state = (pinInfo.state || decodeBasicHtmlEntities(item.state || slipRow?.state || '')).toUpperCase();
    const address = (pinInfo.address || decodeBasicHtmlEntities(item.address || slipRow?.address || '')).toUpperCase();

    const contactPatch = { mobile, pincode, city, state, address };
    const consignmentIdParam = consignmentId || null;
    const writeOps = [];
    let cpOpIdx = -1;
    let omOpIdx = -1;

    if (consignmentId) {
        cpOpIdx = writeOps.length;
        writeOps.push(db.query(`
            INSERT INTO consignment_parcels (consignment_id, tracking, weight, length, breadth, height, name, mobile, pincode, city, state, address, order_no, member_id, order_date, pv, amount)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING *
        `, [consignmentId, tracking, weight, length, breadth, height, name, mobile, pincode, city, state, address, order_no, member_id, order_date, pv, amount]));
    }

    if (order_no) {
        writeOps.push(db.query(`
            INSERT INTO main_database (order_no, member_id, name, order_date, pv, amount, tracking, consignment_id, delivery_status, destination, pincode)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Pending', $9, $10)
            ON CONFLICT (order_no) DO UPDATE
            SET name = COALESCE(NULLIF(EXCLUDED.name, ''), main_database.name),
                tracking = EXCLUDED.tracking,
                consignment_id = COALESCE(EXCLUDED.consignment_id, main_database.consignment_id),
                destination = COALESCE(NULLIF(EXCLUDED.destination, ''), main_database.destination),
                pincode = COALESCE(NULLIF(EXCLUDED.pincode, ''), main_database.pincode);
        `, [order_no, member_id, name, order_date, pv, amount, tracking, consignmentIdParam, city, pincode]));

        omOpIdx = writeOps.length;
        writeOps.push(syncOrderMasterTrackingOnManualSave(order_no, tracking, contactPatch, { deferStockSync: true }));

        if (tracking) {
            writeOps.push(db.query(`
                INSERT INTO order_trackings (order_no, tracking_no, member_id, updated_at)
                VALUES ($1, $2, $3, NOW())
                ON CONFLICT (order_no) DO UPDATE
                SET tracking_no = EXCLUDED.tracking_no, member_id = EXCLUDED.member_id, updated_at = NOW();
            `, [order_no, tracking, member_id]));
        }
    } else if (consignmentId && member_id) {
        const existingMain = await db.query('SELECT sr_no FROM main_database WHERE UPPER(member_id) = $1 ORDER BY sr_no DESC LIMIT 1', [member_id]);
        if (existingMain.rows.length > 0) {
            writeOps.push(db.query('UPDATE main_database SET tracking = $1, consignment_id = $2, destination = COALESCE(NULLIF($3, \'\'), destination), pincode = COALESCE(NULLIF($4, \'\'), pincode) WHERE sr_no = $5', [tracking, consignmentIdParam, city, pincode, existingMain.rows[0].sr_no]));
        } else {
            writeOps.push(db.query(`
                INSERT INTO main_database (member_id, name, order_date, pv, amount, tracking, consignment_id, delivery_status, destination, pincode)
                VALUES ($1, $2, $3, $4, $5, $6, $7, 'Pending', $8, $9)
            `, [member_id, name, order_date, pv, amount, tracking, consignmentIdParam, city, pincode]));
        }
    } else {
        writeOps.push(db.query(`
            INSERT INTO main_database (order_no, member_id, name, order_date, pv, amount, tracking, consignment_id, delivery_status, destination, pincode)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Pending', $9, $10)
        `, [order_no || null, member_id, name, order_date, pv, amount, tracking, consignmentIdParam, city, pincode]));
    }

    const opResults = await Promise.all(writeOps);
    const savedParcel = cpOpIdx >= 0
        ? (opResults[cpOpIdx]?.rows?.[0] || { tracking, name, member_id, order_no })
        : { tracking, name, member_id, order_no };
    const stockOrders = omOpIdx >= 0 ? (opResults[omOpIdx] || []) : [];

    if (!deferStockSync && stockOrders.length > 0) {
        const prefetchedItemsMap = slipRow?.items_json ? new Map([[order_no, slipRow.items_json]]) : null;
        await stockManager.syncStockForOrdersBatch({ orders: stockOrders, prefetchedItemsMap });
    }

    return deferStockSync ? { savedParcel, stockOrders } : savedParcel;
}

// 💾 10. Save Single Parcel Entry (Legacy & Consignment Support)
router.post('/save-manual', async (req, res) => {
    try {
        const item = req.body || {};
        const consignmentId = item.consignment_id ? parseInt(item.consignment_id, 10) : null;
        const savedParcel = await saveParcelEntryToConsignment(item, consignmentId);

        if (consignmentId) {
            return res.json({
                success: true,
                parcel: savedParcel,
                parcels: await db.getConsignmentParcelsResolved(consignmentId, { asc: false }),
                msg: "Parcel added directly to master database successfully"
            });
        }
        return res.json({ success: true, parcel: savedParcel, msg: "Saved directly to master database" });
    } catch (error) {
        console.error("Save Manual Entry Error:", error);
        res.json({ success: false, msg: error.message });
    }
});

// 💾 10.1 Batch Save Selected Pending Orders into a Consignment (Parallel + Single Bulk Stock Sync)
router.post('/save-consignment-batch', async (req, res) => {
    try {
        const consignmentId = parseInt(req.body?.consignment_id, 10);
        const parcels = Array.isArray(req.body?.parcels) ? req.body.parcels : [];

        if (isNaN(consignmentId)) {
            return res.status(400).json({ success: false, msg: "Valid Consignment ID is required." });
        }
        if (parcels.length === 0) {
            return res.status(400).json({ success: false, msg: "Please select at least one order to save." });
        }

        for (let i = 0; i < parcels.length; i++) {
            const p = parcels[i] || {};
            const ordLabel = String(p.order_no || p.name || `Row ${i + 1}`).trim();
            const trk = String(p.tracking || '').trim();
            const w = parseFloat(p.weight);
            const l = parseFloat(p.length);
            const b = parseFloat(p.breadth);
            const h = parseFloat(p.height);

            if (!trk) {
                return res.status(400).json({ success: false, msg: `Tracking number is required for ${ordLabel}.` });
            }
            if (!(w > 0) || !(l > 0) || !(b > 0) || !(h > 0)) {
                return res.status(400).json({ success: false, msg: `Weight and box dimensions (L x B x H) must be greater than 0 for ${ordLabel}.` });
            }
        }

        const requestedOrdNos = [...new Set(
            parcels.map(p => String(p?.order_no || '').trim().toUpperCase()).filter(Boolean)
        )];

        const [cRes, existingRes, slipsRes] = await Promise.all([
            db.query('SELECT id, consignment_no FROM consignments WHERE id = $1', [consignmentId]),
            db.query(
                `SELECT UPPER(TRIM(order_no)) as order_no FROM consignment_parcels WHERE consignment_id = $1 AND order_no IS NOT NULL AND TRIM(order_no) != ''`,
                [consignmentId]
            ),
            requestedOrdNos.length > 0
                ? db.query(`
                    SELECT UPPER(TRIM(order_no)) AS order_no,
                           NULLIF(TRIM(name), '') AS name,
                           NULLIF(TRIM(mobile), '') AS mobile,
                           NULLIF(TRIM(pincode), '') AS pincode,
                           city, state, address, items_json
                    FROM orders_master
                    WHERE UPPER(TRIM(order_no)) = ANY($1::varchar[])
                `, [requestedOrdNos])
                : Promise.resolve({ rows: [] })
        ]);

        if (cRes.rows.length === 0) {
            return res.status(404).json({ success: false, msg: "Consignment not found." });
        }

        const existingOrderNos = new Set(existingRes.rows.map(r => r.order_no));
        const slipMap = new Map(slipsRes.rows.map(r => [r.order_no, r]));
        const prefetchedItemsMap = new Map(slipsRes.rows.map(r => [r.order_no, r.items_json || []]));

        const allPins = parcels.map(p => {
            const ordNo = String(p?.order_no || '').trim().toUpperCase();
            return slipMap.get(ordNo)?.pincode || p?.pincode;
        });
        const batchPinMap = await db.getPincodeDetailsMap(allPins);

        const toSave = [];
        const skippedOrders = [];
        for (const p of parcels) {
            const ordNo = String(p.order_no || '').trim().toUpperCase();
            if (ordNo && existingOrderNos.has(ordNo)) {
                skippedOrders.push(ordNo);
                continue;
            }
            if (ordNo) existingOrderNos.add(ordNo);
            toSave.push(p);
        }

        const saveResults = await Promise.all(toSave.map(p => {
            const ordNo = String(p.order_no || '').trim().toUpperCase();
            const preloadedSlipRow = ordNo ? (slipMap.get(ordNo) || null) : null;
            return saveParcelEntryToConsignment(p, consignmentId, batchPinMap, { preloadedSlipRow, deferStockSync: true });
        }));

        const savedParcels = saveResults.map(r => r.savedParcel);
        const allStockOrders = saveResults.flatMap(r => r.stockOrders || []);

        const [, resolvedParcels] = await Promise.all([
            allStockOrders.length > 0
                ? stockManager.syncStockForOrdersBatch({ orders: allStockOrders, prefetchedItemsMap })
                : Promise.resolve([]),
            db.getConsignmentParcelsResolved(consignmentId, { asc: false })
        ]);

        const shippedOrderNos = [...new Set([
            ...toSave.map(p => String(p.order_no || '').trim().toUpperCase()).filter(Boolean),
            ...allStockOrders.map(s => s.orderNo).filter(Boolean)
        ])];

        res.json({
            success: true,
            savedCount: savedParcels.length,
            skippedOrders,
            savedParcels,
            shippedOrderNos,
            parcels: resolvedParcels,
            msg: `Saved ${savedParcels.length} parcel(s) to consignment ${cRes.rows[0].consignment_no}.`
        });
    } catch (error) {
        console.error("Save Consignment Batch Error:", error);
        res.status(500).json({ success: false, msg: error.message });
    }
});

// 📊 11. Export India Post Dispatch Excel
router.get('/export-excel', async (req, res) => {
    try {
        const result = await db.query('SELECT * FROM pending_entries ORDER BY id DESC');
        const dbEntries = result.rows;

        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet('ArticleDetails');

        sheet.columns = [
            { header: 'ARTICLE SERIAL NUMBER', key: 'sn' },
            { header: 'BARCODE NO india post', key: 'tracking' },
            { header: 'delhivary', key: 'blank1' },
            { header: 'PHYSICAL WEIGHT', key: 'weight' },
            { header: 'SHAPE OF ARTICLE', key: 'shape' },
            { header: 'LENGTH', key: 'length' },
            { header: 'BREADTH/DIAMETER', key: 'breadth' },
            { header: 'HEIGHT', key: 'height' },
            { header: 'PRIORITY FLAG', key: 'priority' },
            { header: 'DELIVERY INSTRUCTION', key: 'del_inst' },
            { header: 'INSTRUCTION RTS', key: 'rts' },
            { header: 'SENDER NAME', key: 's_name' },
            { header: 'SENDER ADD LINE 1', key: 's_add1' },
            { header: 'SENDER ADD LINE 2', key: 's_add2' },
            { header: 'SENDER ADD LINE 3', key: 's_add3' },
            { header: 'SENDER CITY', key: 's_city' },
            { header: 'SENDER STATE/UT', key: 's_state' },
            { header: 'SENDER PINCODE', key: 's_pin' },
            { header: 'SENDER EMAIL ID', key: 's_email' },
            { header: 'RECEIVER NAME', key: 'r_name' },
            { header: 'RECEIVER ADD LINE 1', key: 'r_add1' },
            { header: 'RECEIVER ADD LINE 2', key: 'r_add2' },
            { header: 'RECEIVER ADD LINE 3', key: 'r_add3' },
            { header: 'RECEIVER CITY', key: 'r_city' },
            { header: 'RECEIVER STATE/UT', key: 'r_state' },
            { header: 'RECEIVER PINCODE', key: 'r_pin' },
            { header: 'RECEIVER EMAILID', key: 'r_email' },
            { header: 'SENDER MOBILE NO', key: 's_mobile' },
            { header: 'RECEIVER MOBILE NO', key: 'r_mobile' },
            { header: 'CODR/COD', key: 'cod' },
            { header: 'VALUE FOR CODR/COD', key: 'cod_val' },
            { header: 'ACK', key: 'ack' },
            { header: 'PREPAYMENT CODE', key: 'prep_code' },
            { header: 'VALUE OF PREPAYMENT', key: 'prep_val' },
            { header: 'ALT ADDRESS FLAG', key: 'alt_add' },
            { header: 'INSURANCE TYPE', key: 'ins_type' },
            { header: 'VALUE OF INSURANCE', key: 'ins_val' }
        ];

        function extractAreaOnly(fullAddress, city, state) {
            if (!fullAddress) return '';
            let clean = String(fullAddress).trim();
            if (city && city.trim()) {
                clean = clean.replace(new RegExp(`\\b${city.trim().replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\b`, 'gi'), '');
            }
            if (state && state.trim()) {
                clean = clean.replace(new RegExp(`\\b${state.trim().replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\b`, 'gi'), '');
            }
            clean = clean.replace(/^[,\s\-]+|[,\s\-]+$/g, '').replace(/,\s*,/g, ',').trim();
            return clean || fullAddress;
        }

        const exportPinMap = await db.getPincodeDetailsMap(dbEntries.map(e => e.pincode));

        dbEntries.forEach((item, index) => {
            const cleanPin = String(item.pincode || '').replace(/[^0-9]/g, '').trim() || String(item.pincode || '').trim();
            const pinInfo = exportPinMap.get(cleanPin) || {};
            const resolvedAdd1 = pinInfo.address || extractAreaOnly(item.address, item.city, item.state);
            const resolvedCity = pinInfo.city || String(item.city || '').trim().toUpperCase();
            const resolvedState = pinInfo.state || String(item.state || '').trim().toUpperCase();

            sheet.addRow({
                sn: index + 1,
                tracking: item.tracking,
                weight: item.weight,
                shape: 'NROL',
                length: item.length,
                breadth: item.breadth,
                height: item.height,
                priority: 'False',
                del_inst: 'NROL',
                rts: 'RTA',
                s_name: 'Avira LifeCare',
                s_add1: '103 The Galleria Bussiness Hub 2',
                s_add2: 'SURAT',
                s_city: 'SURAT',
                s_state: 'GUJRAT',
                s_pin: '395010',
                r_name: item.name,
                r_add1: resolvedAdd1,
                r_city: resolvedCity,
                r_state: resolvedState,
                r_pin: cleanPin || item.pincode,
                s_mobile: item.mobile, 
                r_mobile: item.mobile,
                cod_val: 0,
                ack: 'False',
                alt_add: 'False',
                ins_val: 0
            });
        });

        const customFileName = req.query.filename || "avira_india_post_dispatch";
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=${customFileName}.xlsx`);
        await workbook.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error("Export Excel Error:", err);
        res.status(500).send("Excel export error: " + err.message);
    }
});

// 📊 11.2 Export Consignment Excel (India Post format for a specific consignment)
router.get('/export-consignment-excel/:id', async (req, res) => {
    try {
        const consignmentId = parseInt(req.params.id, 10);
        if (isNaN(consignmentId)) {
            return res.status(400).send("Invalid Consignment ID");
        }

        const cRes = await db.query('SELECT * FROM consignments WHERE id = $1', [consignmentId]);
        if (cRes.rows.length === 0) {
            return res.status(404).send("Consignment not found");
        }
        const consignment = cRes.rows[0];
        const dbEntries = await db.getConsignmentParcelsResolved(consignmentId, { asc: true });

        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet('ArticleDetails');

        sheet.columns = [
            { header: 'ARTICLE SERIAL NUMBER', key: 'sn' },
            { header: 'BARCODE NO india post', key: 'tracking' },
            { header: 'delhivary', key: 'blank1' },
            { header: 'PHYSICAL WEIGHT', key: 'weight' },
            { header: 'SHAPE OF ARTICLE', key: 'shape' },
            { header: 'LENGTH', key: 'length' },
            { header: 'BREADTH/DIAMETER', key: 'breadth' },
            { header: 'HEIGHT', key: 'height' },
            { header: 'PRIORITY FLAG', key: 'priority' },
            { header: 'DELIVERY INSTRUCTION', key: 'del_inst' },
            { header: 'INSTRUCTION RTS', key: 'rts' },
            { header: 'SENDER NAME', key: 's_name' },
            { header: 'SENDER ADD LINE 1', key: 's_add1' },
            { header: 'SENDER ADD LINE 2', key: 's_add2' },
            { header: 'SENDER ADD LINE 3', key: 's_add3' },
            { header: 'SENDER CITY', key: 's_city' },
            { header: 'SENDER STATE/UT', key: 's_state' },
            { header: 'SENDER PINCODE', key: 's_pin' },
            { header: 'SENDER EMAIL ID', key: 's_email' },
            { header: 'RECEIVER NAME', key: 'r_name' },
            { header: 'RECEIVER ADD LINE 1', key: 'r_add1' },
            { header: 'RECEIVER ADD LINE 2', key: 'r_add2' },
            { header: 'RECEIVER ADD LINE 3', key: 'r_add3' },
            { header: 'RECEIVER CITY', key: 'r_city' },
            { header: 'RECEIVER STATE/UT', key: 'r_state' },
            { header: 'RECEIVER PINCODE', key: 'r_pin' },
            { header: 'RECEIVER EMAILID', key: 'r_email' },
            { header: 'SENDER MOBILE NO', key: 's_mobile' },
            { header: 'RECEIVER MOBILE NO', key: 'r_mobile' },
            { header: 'CODR/COD', key: 'cod' },
            { header: 'VALUE FOR CODR/COD', key: 'cod_val' },
            { header: 'ACK', key: 'ack' },
            { header: 'PREPAYMENT CODE', key: 'prep_code' },
            { header: 'VALUE OF PREPAYMENT', key: 'prep_val' },
            { header: 'ALT ADDRESS FLAG', key: 'alt_add' },
            { header: 'INSURANCE TYPE', key: 'ins_type' },
            { header: 'VALUE OF INSURANCE', key: 'ins_val' }
        ];

        function extractAreaOnly(fullAddress, city, state) {
            if (!fullAddress) return '';
            let clean = String(fullAddress).trim();
            if (city && city.trim()) {
                clean = clean.replace(new RegExp(`\\b${city.trim().replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\b`, 'gi'), '');
            }
            if (state && state.trim()) {
                clean = clean.replace(new RegExp(`\\b${state.trim().replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\b`, 'gi'), '');
            }
            clean = clean.replace(/^[,\s\-]+|[,\s\-]+$/g, '').replace(/,\s*,/g, ',').trim();
            return clean || fullAddress;
        }

        const exportPinMap = await db.getPincodeDetailsMap(dbEntries.map(e => e.pincode));

        dbEntries.forEach((item, index) => {
            const mobileNum = item.mobile ? String(item.mobile).trim() : '';

            const cleanPin = String(item.pincode || '').replace(/[^0-9]/g, '').trim() || String(item.pincode || '').trim();
            const pinInfo = exportPinMap.get(cleanPin) || {};
            const resolvedAdd1 = pinInfo.address || extractAreaOnly(item.address, item.city, item.state);
            const resolvedCity = pinInfo.city || String(item.city || '').trim().toUpperCase();
            const resolvedState = pinInfo.state || String(item.state || '').trim().toUpperCase();

            sheet.addRow({
                sn: index + 1,
                tracking: item.tracking,
                weight: item.weight,
                shape: 'NROL',
                length: item.length,
                breadth: item.breadth,
                height: item.height,
                priority: 'False',
                del_inst: 'NROL',
                rts: 'RTA',
                s_name: 'Avira LifeCare',
                s_add1: '103 The Galleria Bussiness Hub 2',
                s_add2: 'SURAT',
                s_city: 'SURAT',
                s_state: 'GUJRAT',
                s_pin: '395010',
                r_name: item.name,
                r_add1: resolvedAdd1,
                r_city: resolvedCity,
                r_state: resolvedState,
                r_pin: cleanPin || item.pincode,
                s_mobile: mobileNum, 
                r_mobile: mobileNum,
                cod_val: 0,
                ack: 'False',
                alt_add: 'False',
                ins_val: 0
            });
        });

        const customFileName = req.query.filename 
            ? req.query.filename.trim().replace(/[^a-zA-Z0-9_\-]/g, '_')
            : (consignment.consignment_no || 'Consignment').replace(/[^a-zA-Z0-9_\-]/g, '_') + '_IndiaPost_Dispatch';

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${customFileName}.xlsx"`);
        await workbook.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error("Export Consignment Excel Error:", err);
        res.status(500).send("Excel export error: " + err.message);
    }
});

// 🗑️ 12. Delete Pending Entry
router.delete('/delete-entry/:id', async (req, res) => {
    try {
        const targetId = parseInt(req.params.id);
        if (isNaN(targetId)) {
            return res.status(400).json({ success: false, msg: "Invalid ID parameter" });
        }

        await db.query('DELETE FROM pending_entries WHERE id = $1', [targetId]);
        const allEntries = await db.query('SELECT * FROM pending_entries ORDER BY id DESC');
        res.json({ success: true, entries: allEntries.rows });
    } catch (error) {
        console.error("Delete Pending Entry Error:", error);
        res.json({ success: false, msg: error.message });
    }
});

// ✏️ 13. Update Pending Entry
router.post('/update-pending-entry/:id', async (req, res) => {
    try {
        const targetId = parseInt(req.params.id);
        if (isNaN(targetId)) {
            return res.status(400).json({ success: false, msg: "Invalid ID parameter" });
        }
        const { memberId, orderDate, pv, amount } = req.body; 
        const mId = memberId ? memberId.toUpperCase().trim() : '';
        const setPv = pv ? pv.toString().trim() : '0';
        const setAmt = amount ? amount.toString().trim() : '0';

        await db.query(
            'UPDATE pending_entries SET member_id = $1, order_date = $2, pv = $3, amount = $4 WHERE id = $5', 
            [mId, orderDate, setPv, setAmt, targetId]
        );
        res.json({ success: true, msg: "Pending entry updated successfully" });
    } catch (error) {
        console.error("Update Pending Entry Error:", error);
        res.json({ success: false, msg: error.message });
    }
});

// ✅ 14. Approve Entry to Master DB (Supports tracking number, multiple parcels per tracking, and Shop Pickups)
router.post('/approve-entry-by-tracking', async (req, res) => {
    const { tracking, memberId, orderDate, pv, amount, pendingId: passedPendingId, id: passedId } = req.body;
    const cleanTracking = (tracking || '').trim().toUpperCase();
    const explicitPendingId = passedPendingId || passedId || null;

    if (!cleanTracking && !explicitPendingId) {
        return res.json({ success: false, msg: "Tracking number or entry ID required" });
    }

    try {
        let pendingResult;
        if (explicitPendingId) {
            pendingResult = await db.query('SELECT * FROM pending_entries WHERE id = $1', [explicitPendingId]);
        } else {
            pendingResult = await db.query('SELECT * FROM pending_entries WHERE UPPER(tracking) = $1 ORDER BY id DESC LIMIT 1', [cleanTracking]);
        }
        
        let name = '';
        let pendingId = explicitPendingId;
        let pincode = '';

        if (pendingResult.rows.length > 0) {
            name = pendingResult.rows[0].name || '';
            pendingId = pendingResult.rows[0].id;
            pincode = pendingResult.rows[0].pincode || '';
        }

        const insertQuery = `
            INSERT INTO main_database (member_id, name, order_date, pv, amount, tracking, pincode)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
        `;
        const insertValues = [
            memberId ? memberId.toUpperCase().trim() : '', 
            name ? name.toUpperCase().trim() : '',
            orderDate || '', 
            pv || '0', 
            amount || '0', 
            cleanTracking,
            pincode
        ];
        
        await db.query(insertQuery, insertValues);

        if (pendingId) {
            await db.query('DELETE FROM pending_entries WHERE id = $1', [pendingId]);
        } else if (cleanTracking) {
            await db.query('DELETE FROM pending_entries WHERE UPPER(tracking) = $1', [cleanTracking]);
        }

        res.json({ success: true, msg: "Saved to main database successfully" });
    } catch (err) {
        console.error("Approve Error:", err);
        res.json({ success: false, msg: err.message });
    }
});

// ✅ 14.2 Bulk Approve Selected Entries to Master DB (Handles multi-parcel tracking and shop deliveries)
router.post('/approve-multiple-entries', async (req, res) => {
    const { entries } = req.body;
    if (!Array.isArray(entries) || entries.length === 0) {
        return res.status(400).json({ success: false, msg: "No entries selected for confirmation" });
    }

    const client = await db.pool.connect();
    try {
        await client.query('BEGIN');

        let approvedCount = 0;
        for (const item of entries) {
            const tracking = (item.tracking || '').trim().toUpperCase();
            const memberId = (item.memberId || '').trim().toUpperCase();
            const orderDate = item.orderDate || '';
            const pv = item.pv || '0';
            const amount = item.amount || '0';
            const pendingId = item.id ? parseInt(item.id, 10) : null;

            if (!pendingId && !tracking) continue;

            // Get pending details for name & id
            let pendingRes;
            if (pendingId) {
                pendingRes = await client.query('SELECT * FROM pending_entries WHERE id = $1', [pendingId]);
            } else {
                pendingRes = await client.query('SELECT * FROM pending_entries WHERE UPPER(tracking) = $1 ORDER BY id DESC LIMIT 1', [tracking]);
            }

            let name = item.name || '';
            let targetPendingId = pendingId;
            let pincode = item.pincode || '';

            if (pendingRes.rows.length > 0) {
                name = pendingRes.rows[0].name || name;
                targetPendingId = pendingRes.rows[0].id;
                pincode = pendingRes.rows[0].pincode || pincode;
            }

            // Insert into main_database
            const insertQuery = `
                INSERT INTO main_database (member_id, name, order_date, pv, amount, tracking, pincode)
                VALUES ($1, $2, $3, $4, $5, $6, $7)
            `;
            await client.query(insertQuery, [
                memberId,
                name ? name.toUpperCase().trim() : '',
                orderDate,
                pv,
                amount,
                tracking,
                pincode
            ]);

            // Remove only the specific pending entry
            if (targetPendingId) {
                await client.query('DELETE FROM pending_entries WHERE id = $1', [targetPendingId]);
            } else if (tracking) {
                await client.query('DELETE FROM pending_entries WHERE UPPER(tracking) = $1', [tracking]);
            }

            approvedCount++;
        }

        await client.query('COMMIT');
        res.json({ 
            success: true, 
            count: approvedCount, 
            msg: `${approvedCount} entries confirmed and saved to Master Database successfully!` 
        });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error("Bulk Approve Error:", err);
        res.status(500).json({ success: false, msg: err.message });
    } finally {
        client.release();
    }
});

// 🗑️ 15. Delete from Master Database
router.delete('/delete-master/:srNo', async (req, res) => {
    try {
        const targetSrNo = parseInt(req.params.srNo);
        if (isNaN(targetSrNo)) {
            return res.status(400).json({ success: false, msg: "Invalid SR No parameter" });
        }

        await db.query('DELETE FROM main_database WHERE sr_no = $1', [targetSrNo]);
        res.json({ success: true, msg: "Record deleted successfully" });
    } catch (error) {
        console.error("Delete Master Error:", error);
        res.json({ success: false, msg: error.message });
    }
});

// 🗑️ 15b. Delete Multiple Selected Master Records
router.post('/delete-multiple-master', async (req, res) => {
    try {
        const { srNos } = req.body;
        if (!srNos || !Array.isArray(srNos) || srNos.length === 0) {
            return res.json({ success: false, msg: "No records selected for deletion." });
        }

        const numericSrNos = srNos.map(s => parseInt(s)).filter(s => !isNaN(s));
        if (numericSrNos.length === 0) {
            return res.json({ success: false, msg: "Invalid record numbers provided." });
        }

        const placeholders = numericSrNos.map((_, idx) => `$${idx + 1}`).join(', ');
        await db.query(`DELETE FROM main_database WHERE sr_no IN (${placeholders})`, numericSrNos);

        const allEntries = await db.query('SELECT * FROM main_database ORDER BY sr_no DESC');
        res.json({
            success: true,
            msg: `${numericSrNos.length} records deleted successfully!`,
            entries: allEntries.rows.map(row => ({
                srNo: row.sr_no,
                memberId: row.member_id,
                name: row.name,
                orderDate: row.order_date,
                pv: row.pv,
                amount: row.amount,
                tracking: row.tracking
            }))
        });
    } catch (err) {
        console.error("Bulk Delete Master Error:", err);
        res.json({ success: false, msg: err.message });
    }
});

// 🏬 15c. Bulk Mark Master Records as Shoppee / Shop Pickup
router.post('/bulk-shoppee-master', async (req, res) => {
    try {
        const { srNos } = req.body;
        if (!srNos || !Array.isArray(srNos) || srNos.length === 0) {
            return res.json({ success: false, msg: "No records selected." });
        }

        const numericSrNos = srNos.map(s => parseInt(s)).filter(s => !isNaN(s));
        if (numericSrNos.length === 0) {
            return res.json({ success: false, msg: "Invalid record numbers provided." });
        }

        // 1. Fetch targeted records
        const fetchRes = await db.query(
            `SELECT sr_no, order_no, member_id FROM main_database WHERE sr_no = ANY($1::int[])`,
            [numericSrNos]
        );

        // 2. Update main_database
        await db.query(
            `UPDATE main_database SET tracking = 'SHOP PICKUP', delivery_status = 'Shop Pickup' WHERE sr_no = ANY($1::int[])`,
            [numericSrNos]
        );

        const orderNos = fetchRes.rows.map(r => r.order_no).filter(Boolean);
        if (orderNos.length > 0) {
            // Update orders_master
            await db.query(
                `UPDATE orders_master SET tracking_no = 'SHOP PICKUP' WHERE order_no = ANY($1::varchar[])`,
                [orderNos]
            );

            // Update consignment_parcels
            await db.query(
                `UPDATE consignment_parcels SET tracking = 'SHOP PICKUP' WHERE order_no = ANY($1::varchar[])`,
                [orderNos]
            );

            // 🛡️ Preserve in Tracking Vault (single bulk upsert)
            const masterRows = fetchRes.rows.filter(r => r.order_no);
            if (masterRows.length > 0) {
                const uniqueMasterMap = new Map(masterRows.map(r => [r.order_no, r]));
                const dedupRows = Array.from(uniqueMasterMap.values());
                await db.query(`
                    INSERT INTO order_trackings (order_no, tracking_no, member_id, updated_at)
                    SELECT order_no, 'SHOP PICKUP', NULLIF(member_id, ''), NOW()
                    FROM unnest($1::varchar[], $2::varchar[]) AS u(order_no, member_id)
                    ON CONFLICT (order_no) DO UPDATE
                    SET tracking_no = 'SHOP PICKUP', member_id = EXCLUDED.member_id, updated_at = NOW()
                `, [
                    dedupRows.map(r => r.order_no),
                    dedupRows.map(r => r.member_id || '')
                ]);
            }
        }

        res.json({
            success: true,
            msg: `Successfully marked ${numericSrNos.length} records as Shoppee (Shop Pickup)!`
        });
    } catch (err) {
        console.error("Bulk Shoppee Master Error:", err);
        res.json({ success: false, msg: "Server Error: " + err.message });
    }
});

// ✏️ 16. Update Record in Master Database
router.post('/update-master/:srNo', async (req, res) => {
    try {
        const srNo = parseInt(req.params.srNo);
        const { memberId, name, orderDate, pv, amount, tracking, orderNo, pincode } = req.body;
        const cleanTracking = tracking ? tracking.toUpperCase().trim() : '';

        const updateRes = await db.query(
            `UPDATE main_database 
             SET member_id = $1, name = $2, order_date = $3, pv = $4, amount = $5, tracking = $6,
                 order_no = COALESCE(NULLIF($7, ''), order_no),
                 pincode = COALESCE(NULLIF($8, ''), pincode)
             WHERE sr_no = $9
             RETURNING *`,
            [
                memberId ? memberId.toUpperCase().trim() : '', 
                name ? name.toUpperCase().trim() : '', 
                orderDate ? orderDate.trim() : '', 
                pv ? pv.toString().trim() : '0', 
                amount ? amount.toString().trim() : '0', 
                cleanTracking,
                orderNo ? orderNo.toUpperCase().trim() : '',
                pincode ? pincode.toString().trim() : '',
                srNo
            ]
        );

        const updated = updateRes.rows[0];
        if (updated && updated.order_no) {
            await db.query(`
                UPDATE orders_master 
                SET tracking_no = $1 
                WHERE UPPER(order_no) = UPPER($2)
            `, [cleanTracking, updated.order_no]);

            // 🛡️ Permanently preserve in Tracking Vault
            await db.query(`
                INSERT INTO order_trackings (order_no, tracking_no, member_id, updated_at)
                VALUES ($1, $2, $3, NOW())
                ON CONFLICT (order_no) DO UPDATE
                SET tracking_no = EXCLUDED.tracking_no, member_id = EXCLUDED.member_id, updated_at = NOW();
            `, [updated.order_no, cleanTracking, updated.member_id]);
        }

        res.json({ success: true, msg: "Record updated successfully", record: updated });
    } catch (error) {
        console.error("Update Master Error:", error);
        res.json({ success: false, msg: error.message });
    }
});

// 📥 17. Upload Master Excel File
router.post('/upload-master-excel', upload.single('excelFile'), async (req, res) => {
    try {
        if (!req.file) return res.json({ success: false, msg: "Please select an Excel file." });

        const filePath = req.file.path;
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(filePath);
        const worksheet = workbook.getWorksheet(1) || workbook.worksheets[0];

        let uploadedRows = [];

        if (worksheet) {
            worksheet.eachRow((row, rowNumber) => {
                if (rowNumber > 1) {
                    const dateValue = row.getCell(1).text ? row.getCell(1).text.trim() : '';
                    const memberId = row.getCell(2).text ? row.getCell(2).text.trim().toUpperCase() : '';
                    const name = row.getCell(3).text ? row.getCell(3).text.trim().toUpperCase() : '';
                    const totalPv = row.getCell(4).value ? row.getCell(4).value.toString().trim() : '0';
                    const amount = row.getCell(5).value ? row.getCell(5).value.toString().trim() : '0';
                    const tracking = row.getCell(6).text ? row.getCell(6).text.trim().toUpperCase() : '';

                    uploadedRows.push({
                        date: dateValue,
                        memberId: memberId || '',
                        name: name || '',
                        pv: totalPv || '0',
                        amount: amount || '0',
                        tracking: tracking || ''
                    });
                }
            });
        }

        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
        }
        res.json({ success: true, data: uploadedRows });
    } catch (error) {
        console.error("Upload Master Excel Error:", error);
        res.json({ success: false, msg: error.message });
    }
});

// 💾 18. Save Bulk Master Entries
router.post('/save-bulk-master', async (req, res) => {
    const { entries } = req.body;
    if (!entries || entries.length === 0) return res.json({ success: false, msg: "No entries to save." });

    try {
        for (const item of entries) {
            const insertQuery = `
                INSERT INTO pending_entries (member_id, name, order_date, pv, amount, tracking)
                VALUES ($1, $2, $3, $4, $5, $6)
            `;
            const values = [
                item.memberId || '', 
                item.name || '', 
                item.date || '', 
                item.pv || '0', 
                item.amount || '0', 
                item.tracking || ''
            ];
            await db.query(insertQuery, values);
        }
        res.json({ success: true, msg: `${entries.length} entries pushed to pending list successfully` });
    } catch (error) {
        console.error("Save Bulk Master Error:", error);
        res.json({ success: false, msg: error.message });
    }
});

// 📑 19. Upload Content PDF
router.post('/upload-pdf', uploadPdf.single('pdfFile'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, msg: "Please select a valid PDF file to upload!" });
        }
        
        // Ensure file is actually a PDF
        if (path.extname(req.file.originalname).toLowerCase() !== '.pdf' && req.file.mimetype !== 'application/pdf') {
            const tempPath = req.file.path;
            if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
            return res.status(400).json({ success: false, msg: "Only PDF (.pdf) files are supported!" });
        }

        const title = (req.body.pdfTitle || 'OFFICIAL DOCUMENT').toUpperCase().trim();
        const category = (req.body.pdfCategory || 'BUSINESS_PLAN').toUpperCase().trim(); 
        const id = 'PDF-' + Date.now();
        
        const day = new Date().getDate();
        let suffix = 'th';
        if (day === 1 || day === 21 || day === 31) suffix = 'st';
        else if (day === 2 || day === 22) suffix = 'nd';
        else if (day === 3 || day === 23) suffix = 'rd';
        const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
        const uploadDate = `${day}${suffix} ${months[new Date().getMonth()]} ${new Date().getFullYear()}`;

        // ☁️ Upload to Cloudinary Permanent Cloud Storage (and retain local backup for zero-delay delivery)
        let storedFileRef = req.file.filename;
        try {
            const cloudUpload = await uploadFile(req.file.path, {
                folder: 'aviracare/pdfs',
                resource_type: 'raw',
                public_id: `pdf_${Date.now()}_${path.parse(req.file.originalname).name.replace(/[^a-zA-Z0-9]/g, '_')}`,
                removeLocalAfterUpload: false
            });
            if (cloudUpload && cloudUpload.url) {
                storedFileRef = cloudUpload.url;
            }
        } catch (cloudErr) {
            console.error("Cloudinary PDF upload error, keeping local:", cloudErr);
        }

        const queryText = 'INSERT INTO content_pdf (id, title, filename, category, upload_date) VALUES ($1, $2, $3, $4, $5)';
        await db.query(queryText, [id, title, storedFileRef, category, uploadDate]);

        res.json({ 
            success: true, 
            msg: `PDF document "${title}" uploaded and synced permanently to cloud storage!`,
            document: { id, title, filename: storedFileRef, category, uploadDate }
        });
    } catch (err) {
        console.error("Upload PDF Error:", err);
        res.status(500).json({ success: false, msg: "Server error during PDF upload: " + err.message });
    }
});

// 🗑️ 20. Delete Content PDF
router.delete('/delete-pdf/:id', async (req, res) => {
    try {
        const pdfId = req.params.id;
        const result = await db.query('SELECT filename, title FROM content_pdf WHERE id = $1', [pdfId]);
        
        if (result.rows.length > 0) {
            const { filename, title } = result.rows[0];
            await db.query('DELETE FROM content_pdf WHERE id = $1', [pdfId]);

            // ☁️ Remove from Cloudinary if stored there
            if (filename && filename.startsWith('http')) {
                await deleteCloudinaryFile(filename, { resource_type: 'raw' });
                await deleteCloudinaryFile(filename, { resource_type: 'image' });
            } else if (filename) {
                const filePath = path.join(__dirname, '..', 'public/uploads/', filename);
                if (fs.existsSync(filePath)) {
                    fs.unlinkSync(filePath);
                }
            }
            return res.json({ success: true, msg: `Document "${title || 'PDF'}" deleted successfully.` });
        }
        res.status(404).json({ success: false, msg: "PDF record not found in database!" });
    } catch (err) {
        console.error("Delete PDF Error:", err);
        res.status(500).json({ success: false, msg: "Error deleting PDF document: " + err.message });
    }
});

// 📍 21. Upload Pincodes Excel
router.post('/upload-pincode-excel', upload.single('excelFile'), async (req, res) => {
    try {
        if (!req.file) return res.json({ success: false, msg: "Please select an Excel file." });

        const filePath = req.file.path;
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(filePath);
        const worksheet = workbook.getWorksheet(1) || workbook.worksheets[0];

        let insertCount = 0;

        if (worksheet) {
            for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber++) {
                const row = worksheet.getRow(rowNumber);
                
                const pincode = row.getCell(1).text ? row.getCell(1).text.trim() : '';
                const address = row.getCell(2).text ? row.getCell(2).text.toUpperCase().trim() : ''; 
                const city = row.getCell(3).text ? row.getCell(3).text.toUpperCase().trim() : '';    
                const state = row.getCell(5).text ? row.getCell(5).text.toUpperCase().trim() : ''; 

                if (pincode) {
                    const insertQuery = `
                        INSERT INTO pincodes (pincode, address, city, state)
                        VALUES ($1, $2, $3, $4)
                    `;
                    await db.query(insertQuery, [pincode, address, city, state]);
                    insertCount++;
                }
            }
        }

        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
        }
        res.json({ success: true, msg: `${insertCount} pincodes saved successfully` });
    } catch (error) {
        console.error("Bulk Pincode Upload Error:", error);
        res.json({ success: false, msg: error.message });
    }
});

// 🛍️ 22. Add Product
router.post('/add-product', upload.array('productImages', 5), async (req, res) => {
    try {
        const { name, amount, pv, category, info, benefits, how_to_use } = req.body;

        if (!req.files || req.files.length === 0) {
            return res.json({ success: false, msg: "કૃપા કરીને ઓછામાં ઓછો ૧ ફોટો અપલોડ કરો!" });
        }

        // ☁️ Upload all images to Cloudinary
        const imagePaths = [];
        for (const file of req.files) {
            try {
                const cloudRes = await uploadFile(file.path, {
                    folder: 'aviracare/products',
                    resource_type: 'image'
                });
                imagePaths.push(cloudRes.url);
            } catch (imgErr) {
                console.error("Cloudinary product image upload error:", imgErr);
                imagePaths.push(`/uploads/${file.filename}`);
            }
        }

        const queryText = `
            INSERT INTO avira_products (name, amount, pv, category, info, benefits, how_to_use, image_url, all_images) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            RETURNING id
        `;
        
        const values = [
            name.trim(),
            parseFloat(amount),
            parseInt(pv),
            (category || 'Health & Wellness').trim(),
            (info || '').trim(),
            (benefits || '').trim(),
            (how_to_use || '').trim(),
            imagePaths[0] || '/images/logo.jpg',
            JSON.stringify(imagePaths)
        ];

        await db.query(queryText, values);
        res.json({ success: true, msg: "પ્રોડક્ટ સફળતાપૂર્વક પબ્લિશ થઈ ગઈ છે અને ક્લાઉડમાં સેવ થઈ ગઈ છે! 🎉" });

    } catch (error) {
        console.error("Add Product Error:", error);
        res.json({ success: false, msg: "ડેટાબેઝ અથવા સર્વરમાં ભૂલ થઈ છે: " + error.message });
    }
});

// 🗑️ 23. Delete Product
router.delete('/delete-product/:id', async (req, res) => {
    try {
        const productId = req.params.id;
        const result = await db.query('SELECT image_url, all_images FROM avira_products WHERE id = $1', [productId]);
        
        if (result.rows.length > 0) {
            const row = result.rows[0];
            let imagesToDelete = [];
            if (row.all_images) {
                try {
                    const parsed = typeof row.all_images === 'string' ? JSON.parse(row.all_images) : row.all_images;
                    if (Array.isArray(parsed)) imagesToDelete = parsed;
                } catch(e) {}
            }
            if (row.image_url && !imagesToDelete.includes(row.image_url)) {
                imagesToDelete.push(row.image_url);
            }

            // Delete from Cloudinary
            for (const imgUrl of imagesToDelete) {
                if (imgUrl && imgUrl.startsWith('http')) {
                    await deleteCloudinaryFile(imgUrl, { resource_type: 'image' });
                }
            }
        }

        await db.query('DELETE FROM avira_products WHERE id = $1', [productId]);
        res.json({ success: true, msg: "પ્રોડક્ટ સફળતાપૂર્વક ડીલીટ થઈ ગઈ છે! 🗑️" });
    } catch (error) {
        console.error("Delete Product API Error:", error);
        res.json({ success: false, msg: "Failed to delete product: " + error.message });
    }
});

// ✏️ 24. Update Product
router.post('/update-product/:id', upload.array('productImages', 5), async (req, res) => {
    try {
        const productId = req.params.id;
        const { name, amount, pv, category, info, benefits, how_to_use, existingImages } = req.body;

        let finalImages = [];
        if (existingImages) {
            finalImages = Array.isArray(existingImages) ? existingImages : [existingImages];
        }

        if (req.files && req.files.length > 0) {
            for (const file of req.files) {
                try {
                    const cloudRes = await uploadFile(file.path, {
                        folder: 'aviracare/products',
                        resource_type: 'image'
                    });
                    finalImages.push(cloudRes.url);
                } catch (imgErr) {
                    console.error("Cloudinary product update image error:", imgErr);
                    finalImages.push(`/uploads/${file.filename}`);
                }
            }
        }

        if (finalImages.length === 0) {
            finalImages.push('/images/logo.jpg');
        }

        const queryText = `
            UPDATE avira_products 
            SET name = $1, amount = $2, pv = $3, category = $4, info = $5, benefits = $6, how_to_use = $7, 
                image_url = $8, all_images = $9
            WHERE id = $10
        `;
        const values = [
            (name || '').trim(), 
            parseFloat(amount), 
            parseInt(pv), 
            (category || 'Health & Wellness').trim(),
            (info || '').trim(), 
            (benefits || '').trim(), 
            (how_to_use || '').trim(),
            finalImages[0], 
            JSON.stringify(finalImages), 
            productId
        ];

        await db.query(queryText, values);
        res.json({ success: true, msg: "પ્રોડક્ટ અને ઈમેજ પ્રોપરલી અપડેટ થઈ ગઈ છે! 🚀" });
    } catch (error) {
        console.error("Update Product API Error:", error);
        res.json({ success: false, msg: "Failed to update product: " + error.message });
    }
});

// ⚙️ 25. Get Box Presets
router.get('/get-box-presets', async (req, res) => {
    try {
        const result = await db.query('SELECT * FROM box_presets ORDER BY id DESC');
        res.json({ success: true, presets: result.rows });
    } catch (err) {
        console.error("Get Box Presets Error:", err);
        res.json({ success: false, presets: [] });
    }
});

// ⚙️ 26. Add Box Preset
router.post('/add-box-preset', async (req, res) => {
    try {
        const { name, length, breadth, height } = req.body;
        await db.query(
            'INSERT INTO box_presets (name, length, breadth, height) VALUES ($1, $2, $3, $4)',
            [(name || '').trim(), length, breadth, height]
        );
        res.json({ success: true, msg: "Preset saved successfully" });
    } catch (err) {
        console.error("Add Box Preset Error:", err);
        res.json({ success: false, msg: err.message });
    }
});

// ⚙️ 27. Delete Box Preset (Express 5 compatible path array)
router.all(['/delete-box-preset/:id', '/delete-box-preset', '/box-presets/delete/:id', '/box-presets/delete'], async (req, res) => {
    try {
        const id = req.params.id || req.body?.id || req.query?.id;
        if (!id) {
            return res.status(400).json({ success: false, msg: "Preset ID is required." });
        }
        const numericId = parseInt(id, 10);
        if (isNaN(numericId)) {
            return res.status(400).json({ success: false, msg: "Invalid Preset ID format." });
        }

        const result = await db.query('DELETE FROM box_presets WHERE id = $1 RETURNING id, name', [numericId]);
        if (result.rowCount === 0) {
            return res.status(404).json({ success: false, msg: "Box dimension preset not found or already deleted." });
        }

        res.json({ 
            success: true, 
            msg: `Box preset "${result.rows[0]?.name || numericId}" successfully deleted.`,
            deletedId: numericId 
        });
    } catch (err) {
        console.error("Delete Box Preset Error:", err);
        res.status(500).json({ success: false, msg: err.message });
    }
});

// 🔄 28. Application Server Restart API
router.post('/restart-server', async (req, res) => {
    try {
        const adminUser = req.session?.user?.name || req.session?.user?.username || 'Admin';
        console.log(`🔄 [System] Application Server Restart initiated by [${adminUser}] at ${new Date().toISOString()}`);

        // Safely pause background bots
        try {
            for (const bot of [orderSyncBot, avgTrackingBot, analysisBot, indiaPostBot]) {
                if (bot && typeof bot.stopBackgroundBot === 'function') {
                    bot.stopBackgroundBot();
                }
            }
        } catch (e) {
            console.warn('Bot stop notice during restart:', e.message);
        }

        // Return immediate response to the client
        res.json({
            success: true,
            msg: "Server restart sequence initiated. Re-initializing services...",
            timestamp: new Date().toISOString()
        });

        // Trigger safe process restart after client gets response
        setTimeout(() => {
            if (process.env.VERCEL) {
                console.log('🔄 [System] Vercel serverless environment: re-indexing and refreshing pool...');
                try {
                    const db = require('../db');
                    db.initIndexes();
                } catch(e) {}
            } else {
                console.log('🔄 [System] Process exiting with code 0 for supervisor auto-restart...');
                process.exit(0);
            }
        }, 1000);

    } catch (err) {
        console.error("Server Restart API Error:", err);
        res.status(500).json({ success: false, msg: "Failed to restart server: " + err.message });
    }
});

// 💬 28. Reply to Support Query Ticket
router.post('/queries/reply', async (req, res) => {
    try {
        const { ticketId, reply, status } = req.body;
        if (!ticketId || !reply || !reply.trim()) {
            return res.json({ success: false, msg: "Ticket ID and reply message are required." });
        }

        const newStatus = status || 'SOLVED';
        await db.query(
            `UPDATE query_tickets 
             SET admin_reply = $1, status = $2, replied_at = NOW() 
             WHERE id = $3`,
            [reply.trim(), newStatus, ticketId]
        );

        res.json({ success: true, msg: "Reply sent to member successfully! 📨" });
    } catch (err) {
        console.error("Query Reply Error:", err);
        res.json({ success: false, msg: "Failed to send reply: " + err.message });
    }
});

// 🔄 29. Update Query Status
router.post('/queries/update-status', async (req, res) => {
    try {
        const { ticketId, status } = req.body;
        if (!ticketId || !status) {
            return res.json({ success: false, msg: "Ticket ID and status are required." });
        }
        await db.query('UPDATE query_tickets SET status = $1 WHERE id = $2', [status, ticketId]);
        res.json({ success: true, msg: "Query status updated successfully!" });
    } catch (err) {
        console.error("Update Query Status Error:", err);
        res.json({ success: false, msg: "Failed to update status: " + err.message });
    }
});

// 🗑️ 30. Delete Query Ticket
router.delete('/queries/delete/:id', async (req, res) => {
    try {
        const { id } = req.params;
        await db.query('DELETE FROM query_tickets WHERE id = $1', [id]);
        res.json({ success: true, msg: "Ticket deleted successfully!" });
    } catch (err) {
        console.error("Delete Query Error:", err);
        res.json({ success: false, msg: err.message });
    }
});

// =============================================================
// 🎛️ COMBO MASTER PRESET APIs
// =============================================================

// 31. Get all combo presets
router.get('/get-combos', async (req, res) => {
    try {
        const result = await db.query('SELECT * FROM combo_presets ORDER BY id DESC');
        res.json({ success: true, combos: result.rows });
    } catch (err) {
        console.error("Fetch Combos Error:", err);
        res.json({ success: false, msg: err.message });
    }
});

// 32. Get single combo preset
router.get('/get-combo/:id', async (req, res) => {
    try {
        const comboId = parseInt(req.params.id);
        const result = await db.query('SELECT * FROM combo_presets WHERE id = $1', [comboId]);
        
        if (result.rows.length === 0) {
            return res.json({ success: false, msg: "કોમ્બો મળ્યો નથી!" });
        }
        
        res.json({ success: true, combo: result.rows[0] });
    } catch (err) {
        console.error("Fetch Single Combo Error:", err);
        res.json({ success: false, msg: err.message });
    }
});

// 33. Save or update combo preset
router.post('/save-combo', async (req, res) => {
    try {
        const { id, combo_name, products } = req.body;

        if (!combo_name || !products) {
            return res.json({ success: false, msg: "કોમ્બોનું નામ અને પ્રોડક્ટ્સ જરૂરી છે!" });
        }

        const productsJson = typeof products === 'string' ? products : JSON.stringify(products);

        if (id && parseInt(id) > 0) {
            const updateQuery = `
                UPDATE combo_presets 
                SET combo_name = $1, products = $2 
                WHERE id = $3 
                RETURNING *;
            `;
            await db.query(updateQuery, [combo_name.trim(), productsJson, parseInt(id)]);
        } else {
            const insertQuery = `
                INSERT INTO combo_presets (combo_name, products) 
                VALUES ($1, $2) 
                RETURNING *;
            `;
            await db.query(insertQuery, [combo_name.trim(), productsJson]);
        }

        const result = await db.query('SELECT * FROM combo_presets ORDER BY id DESC');
        res.json({ 
            success: true, 
            msg: id ? "ડેટાબેઝમાં કોમ્બો સફળતાપૂર્વક અપડેટ થઈ ગયો છે! 🚀" : "નવો કોમ્બો સેવ થઈ ગયો છે! 🎉", 
            combos: result.rows 
        });

    } catch (err) {
        console.error("Save Combo Error:", err);
        res.json({ success: false, msg: err.message });
    }
});

// 34. Delete combo preset
router.delete('/delete-combo/:id', async (req, res) => {
    try {
        const comboId = parseInt(req.params.id);
        await db.query('DELETE FROM combo_presets WHERE id = $1', [comboId]);
        
        const result = await db.query('SELECT * FROM combo_presets ORDER BY id DESC');
        res.json({ success: true, msg: "કોમ્બો ડેટાબેઝમાંથી ડિલીટ થયો!", combos: result.rows });
    } catch (err) {
        console.error("Delete Combo Error:", err);
        res.json({ success: false, msg: err.message });
    }
});

// =============================================================
// 🗑️ DELETE BILLS APIs
// =============================================================

// 36. Bulk delete bills
router.post('/delete-bills', async (req, res) => {
    try {
        const { ids } = req.body;
        if (!ids || !Array.isArray(ids) || ids.length === 0) {
            return res.json({ success: false, msg: "કોઈ બિલ સિલેક્ટ કરેલ નથી!" });
        }
        await db.query('DELETE FROM bill_history WHERE id = ANY($1::int[])', [ids]);
        res.json({ success: true, msg: `${ids.length} બિલ સફળતાપૂર્વક ડિલીટ થયા!` });
    } catch (err) {
        console.error("Delete Bills Error:", err);
        res.json({ success: false, msg: err.message });
    }
});

// 37. Single delete bill
router.delete('/delete-bill/:id', async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        await db.query('DELETE FROM bill_history WHERE id = $1', [id]);
        res.json({ success: true, msg: "બિલ ડિલીટ થઈ ગયું!" });
    } catch (err) {
        console.error("Delete Single Bill Error:", err);
        res.json({ success: false, msg: err.message });
    }
});

// 🔢 Helper Function: Convert Number to Words
function numberToWords(num) {
    const a = ['', 'One ', 'Two ', 'Three ', 'Four ', 'Five ', 'Six ', 'Seven ', 'Eight ', 'Nine ', 'Ten ', 'Eleven ', 'Twelve ', 'Thirteen ', 'Fourteen ', 'Fifteen ', 'Sixteen ', 'Seventeen ', 'Eighteen ', 'Nineteen '];
    const b = ['', '', 'Twenty ', 'Thirty ', 'Forty ', 'Fifty ', 'Sixty ', 'Seventy ', 'Eighty ', 'Ninety '];
    
    let n = Math.floor(num);
    if (n === 0) return 'Zero Rupees Only';
    
    function inWords(n) {
        if (n < 20) return a[n];
        if (n < 100) return b[Math.floor(n / 10)] + a[n % 10];
        if (n < 1000) return a[Math.floor(n / 100)] + 'Hundred ' + inWords(n % 100);
        if (n < 100000) return inWords(Math.floor(n / 1000)) + 'Thousand ' + inWords(n % 1000);
        if (n < 10000000) return inWords(Math.floor(n / 100000)) + 'Lakh ' + inWords(n % 100000);
        return inWords(Math.floor(n / 10000000)) + 'Crore ' + inWords(n % 10000000);
    }
    
    return inWords(n).trim() + ' Rupees Only';
}

// =============================================================
// 🖨️ BULK PRINT SELECTED BILLS API
// =============================================================

// 38. Print multiple bills combined
router.get('/print-multiple-bills', async (req, res) => {
    try {
        const idsRaw = req.query.ids;
        if (!idsRaw) return res.status(400).send("No bills selected!");

        const ids = idsRaw.split(',').map(id => parseInt(id)).filter(id => !isNaN(id));
        if (ids.length === 0) return res.status(400).send("Invalid bill IDs!");

        const dbRes = await db.query(`
            SELECT * FROM bill_history 
            WHERE id = ANY($1::int[]) 
            ORDER BY 
                CASE 
                    WHEN invoice_no ~ '^[0-9]+$' THEN CAST(invoice_no AS INTEGER)
                    ELSE 999999
                END ASC,
                id ASC
        `, [ids]);
        const bills = dbRes.rows || [];

        if (bills.length === 0) return res.status(404).send("No bill records found!");

        // 🎯 Guarantee exact 1, 2, 3, 4... numeric ascending order for Bulk Print
        bills.sort((a, b) => {
            const numA = parseInt(String(a.invoice_no || '').replace(/[^0-9]/g, '')) || 0;
            const numB = parseInt(String(b.invoice_no || '').replace(/[^0-9]/g, '')) || 0;
            if (numA !== numB) return numA - numB;
            return (a.id || 0) - (b.id || 0);
        });

        let allBillsHtml = bills.map((bill, index) => {
            let items = [];
            if (Array.isArray(bill.items)) items = bill.items;
            else if (typeof bill.items === 'string') {
                try { items = JSON.parse(bill.items); } catch (e) { items = []; }
            }

            let totalQty = 0, totalPv = 0, totalOfferPv = 0;
            let totalDiscount = 0, totalOfferDiscount = 0, totalTaxable = 0, totalGstAmt = 0, totalNetAmt = 0;
            let primaryGstPct = 18;

            items.forEach(it => {
                const qty = parseInt(it.qty) || 1;
                const netAmt = parseFloat((it.net_amt || 0).toString().replace(/,/g, ''));
                const gstPct = parseFloat((it.gst_pct || 18).toString().replace(/,/g, ''));
                const discount = parseFloat((it.discount || 0).toString().replace(/,/g, ''));
                const offerDiscount = parseFloat((it.offer_discount || 0).toString().replace(/,/g, ''));
                
                const taxableVal = it.taxable_val ? parseFloat(it.taxable_val) : parseFloat((netAmt / (1 + (gstPct / 100))).toFixed(2));
                const gstAmt = it.gst_amt ? parseFloat(it.gst_amt) : parseFloat((netAmt - taxableVal).toFixed(2));
                const rate = it.rate ? parseFloat(it.rate) : parseFloat((taxableVal / qty).toFixed(2));

                it.calculated_rate = rate;
                it.calculated_taxable = taxableVal;
                it.calculated_gst = gstAmt;

                totalQty += qty;
                totalPv += parseFloat((it.pv || 0).toString().replace(/,/g, ''));
                totalOfferPv += parseFloat((it.offer_pv || 0).toString().replace(/,/g, ''));
                totalDiscount += discount;
                totalOfferDiscount += offerDiscount;
                totalTaxable += taxableVal;
                totalGstAmt += gstAmt;
                totalNetAmt += netAmt;
                if (gstPct) primaryGstPct = gstPct;
            });

            const buyerState = (bill.buyer_state || '').toLowerCase().trim();
            const isInterState = buyerState !== 'gujarat' && buyerState !== 'gj';
            const amountInWords = numberToWords(totalNetAmt);

            return `
                <div class="invoice-container ${index > 0 ? 'page-break' : ''}">
                    <div class="doc-type">Original/Duplicate/Triplicate</div>
                    
                    <div class="top-header">
                        <img src="/images/logo.jpg" class="logo-img" onerror="this.style.display='none'">
                        <div class="company-name">Avira Lifecare</div>
                        <div class="company-address">
                            103, The Galleria 2 Mahavir Chowk, Near by Yogichok, Surat 395010, Gujarat<br>
                            Surat<br>
                            Ph.: +91 9712326273 &nbsp; Email Id: info@aviralifecare.com<br>
                            State: Gujarat &nbsp; StateCode: GJ
                        </div>
                        <div class="gstin-right">GSTIN: 24ABFCA6751MIZE</div>
                    </div>

                    <div class="tax-invoice-bar">TAX INVOICE</div>

                    <table class="grid-tbl">
                        <tr>
                            <td width="50%"><span class="bold">Inv. No. :</span> ${bill.invoice_no || ''}</td>
                            <td width="50%"><span class="bold">Date:</span> ${bill.invoice_date || ''}</td>
                        </tr>
                        <tr>
                            <td>
                                <span class="bold">Details Of Buyer (Billing To)</span><br><br>
                                <span class="bold">Name :</span> ${bill.buyer_name || ''} ${bill.buyer_id ? '( ID : ' + bill.buyer_id + ' )' : ''}<br><br>
                                <span class="bold">Address:</span> ${bill.buyer_address || ''}<br><br>
                                <span class="bold">Phone :</span> ${bill.buyer_phone || ''}<br>
                                <span class="bold">STATE :</span> ${bill.buyer_state || ''} &nbsp;&nbsp;&nbsp; <span class="bold">STATE-CODE :</span> ${bill.buyer_state_code || ''} &nbsp;&nbsp;&nbsp; <span class="bold">PINCODE :</span> ${bill.buyer_pincode || ''}<br>
                                <span class="bold">GSTIN :</span> ${bill.buyer_gstin || ''}
                            </td>
                            <td>
                                <span class="bold">Details Of Consignee (Shipped To)</span><br><br>
                                <span class="bold">Name :</span> ${bill.consignee_name || bill.buyer_name || ''}<br><br>
                                <span class="bold">Address:</span> ${bill.consignee_address || bill.buyer_address || ''}<br><br>
                                <span class="bold">Phone :</span> ${bill.consignee_phone || bill.buyer_phone || ''}<br>
                                <span class="bold">STATE :</span> ${bill.consignee_state || bill.buyer_state || ''} &nbsp;&nbsp;&nbsp; <span class="bold">STATE-CODE :</span> ${bill.consignee_state_code || bill.buyer_state_code || ''} &nbsp;&nbsp;&nbsp; <span class="bold">PINCODE :</span> ${bill.consignee_pincode || bill.buyer_pincode || ''}<br>
                                <span class="bold">GSTIN :</span> ${bill.consignee_gstin || bill.buyer_gstin || ''}
                            </td>
                        </tr>
                        <tr><td colspan="2"><span class="bold">Transport By:</span></td></tr>
                    </table>

                    <table class="grid-tbl">
                        <thead>
                            <tr style="background-color: #f9f9f9;">
                                <th class="text-center" width="3%">Sr.</th>
                                <th>Product</th>
                                <th class="text-center">HSN Code</th>
                                <th class="text-center">Qty.</th>
                                <th class="text-right">Rate</th>
                                <th class="text-right">Amount</th>
                                <th class="text-center">PV</th>
                                <th class="text-center">Offer PV</th>
                                <th class="text-right">Discount</th>
                                <th class="text-right">Offer Discount</th>
                                <th class="text-right">Taxable Value</th>
                                <th class="text-center">GST%</th>
                                <th class="text-right">GST Amt.</th>
                                <th class="text-right">Net Amount</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${items.map((it, idx) => `
                                <tr>
                                    <td class="text-center">${idx + 1}</td>
                                    <td class="bold">${it.product || 'N/A'}</td>
                                    <td class="text-center">${it.hsn || '30045090'}</td>
                                    <td class="text-center">${it.qty || 1}</td>
                                    <td class="text-right">${parseFloat(it.calculated_rate || it.rate || 0).toFixed(2)}</td>
                                    <td class="text-right">${parseFloat(it.calculated_taxable || it.taxable_val || 0).toFixed(2)}</td>
                                    <td class="text-center">${it.pv || 0}</td>
                                    <td class="text-center">${it.offer_pv || 0}</td>
                                    <td class="text-right">${parseFloat(it.discount || 0).toFixed(2)}</td>
                                    <td class="text-right">${parseFloat(it.offer_discount || 0).toFixed(2)}</td>
                                    <td class="text-right">${parseFloat(it.calculated_taxable || it.taxable_val || 0).toFixed(2)}</td>
                                    <td class="text-center">${parseFloat(it.gst_pct || 18).toFixed(2)}</td>
                                    <td class="text-right">${parseFloat(it.calculated_gst || it.gst_amt || 0).toFixed(2)}</td>
                                    <td class="text-right bold">${parseFloat(it.net_amt || 0).toFixed(2)}</td>
                                </tr>
                            `).join('')}
                            <tr class="bold" style="background-color: #f9f9f9;">
                                <td colspan="3"></td>
                                <td class="text-center">${totalQty}</td>
                                <td></td>
                                <td class="text-right">${totalTaxable.toFixed(2)}</td>
                                <td class="text-center">${totalPv}</td>
                                <td class="text-center">${totalOfferPv}</td>
                                <td class="text-right">${totalDiscount.toFixed(2)}</td>
                                <td class="text-right">${totalOfferDiscount.toFixed(2)}</td>
                                <td class="text-right">${totalTaxable.toFixed(2)}</td>
                                <td></td>
                                <td class="text-right">${totalGstAmt.toFixed(2)}</td>
                                <td class="text-right">${totalNetAmt.toFixed(2)}</td>
                            </tr>
                        </tbody>
                    </table>

                    <div class="summary-wrapper">
                        <div class="left-boxes">
                            <table class="sub-table">
                                <thead>
                                    <tr style="background-color: #f9f9f9;">
                                        <th>Tax Type</th>
                                        <th class="text-right">Amount</th>
                                        <th class="text-right">CGST</th>
                                        <th class="text-right">SGST</th>
                                        <th class="text-right">IGST</th>
                                        <th class="text-right">Discount</th>
                                        <th class="text-right">Net Amt.</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr>
                                        <td>GST ${primaryGstPct.toFixed(4)}%</td>
                                        <td class="text-right">${totalTaxable.toFixed(2)}</td>
                                        <td class="text-right">${!isInterState ? (totalGstAmt / 2).toFixed(2) : '0.00'}</td>
                                        <td class="text-right">${!isInterState ? (totalGstAmt / 2).toFixed(2) : '0.00'}</td>
                                        <td class="text-right">${isInterState ? totalGstAmt.toFixed(2) : '0.00'}</td>
                                        <td class="text-right">${totalDiscount.toFixed(2)}</td>
                                        <td class="text-right font-bold">${totalNetAmt.toFixed(2)}</td>
                                    </tr>
                                </tbody>
                            </table>

                            <table class="sub-table">
                                <tr>
                                    <td width="22%" class="bold">Rs. In Word</td>
                                    <td class="bold">${amountInWords}</td>
                                </tr>
                            </table>

                            <table class="sub-table">
                                <tr><td class="bold" style="background-color: #f9f9f9;">Our Bank Detail</td></tr>
                                <tr>
                                    <td>
                                        BANK NAME: INDUSIND BANK<br>
                                        A/C NO: 259998826273<br>
                                        IFSC: INDB0001409
                                    </td>
                                </tr>
                            </table>

                            <table class="sub-table">
                                <tr><td class="bold" style="background-color: #f9f9f9;">Terms & Condition</td></tr>
                                <tr><td>Goods once sold will not be taken back or exchanged.</td></tr>
                            </table>

                            <div style="font-size: 8px;">Subject To SURAT Jurisdiction.</div>
                        </div>

                        <div class="right-box">
                            <table class="sub-table">
                                <tr><td>Amount</td><td class="text-right font-bold">${totalTaxable.toFixed(2)}</td></tr>
                                <tr><td>Discount</td><td class="text-right font-bold">${totalDiscount.toFixed(2)}</td></tr>
                                <tr><td>CGST</td><td class="text-right">${!isInterState ? (totalGstAmt / 2).toFixed(2) : '0.00'}</td></tr>
                                <tr><td>SGST</td><td class="text-right">${!isInterState ? (totalGstAmt / 2).toFixed(2) : '0.00'}</td></tr>
                                <tr><td>IGST</td><td class="text-right font-bold">${isInterState ? totalGstAmt.toFixed(2) : '0.00'}</td></tr>
                                <tr><td>Scheme/offer</td><td class="text-right">0.00</td></tr>
                                <tr><td>Freight</td><td class="text-right">0.00</td></tr>
                                <tr><td>Others</td><td class="text-right">0.00</td></tr>
                                <tr><td>Round Off</td><td class="text-right">0.00</td></tr>
                                <tr style="background-color: #eee; font-weight: bold; font-size: 10px;">
                                    <td>Net Amount</td>
                                    <td class="text-right">${totalNetAmt.toFixed(2)}</td>
                                </tr>
                            </table>

                            <div style="text-align: right; margin-top: 30px; padding-right: 5px;">
                                <span class="bold">Avira Lifecare</span><br><br><br>
                                <span style="font-size: 8px;">Authorised Signatory</span>
                            </div>
                        </div>
                    </div>
                </div>
            `;
        }).join('');

        const finalHtml = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="utf-8">
            <title>Bulk Tax Invoices (${bills.length} Records)</title>
            <style>
                @page { size: A4 portrait; margin: 0; }
                * { box-sizing: border-box; }
                body { font-family: Arial, Helvetica, sans-serif; font-size: 9px; color: #000; margin: 0; padding: 0; background: #1e293b; }
                .action-bar { position: sticky; top: 0; background: #0f172a; padding: 12px 24px; display: flex; justify-content: space-between; align-items: center; color: white; z-index: 1000; box-shadow: 0 4px 12px rgba(0,0,0,0.4); border-bottom: 1px solid #334155; }
                .btn { background: #10b981; color: white; border: none; padding: 8px 18px; border-radius: 8px; font-weight: bold; cursor: pointer; font-size: 11px; text-decoration: none; display: inline-flex; align-items: center; gap: 6px; }
                .btn-secondary { background: #475569; margin-right: 8px; }
                .preview-wrapper { padding: 24px 0; display: flex; flex-direction: column; align-items: center; gap: 20px; }
                .invoice-container { width: 210mm; min-height: 297mm; padding: 10mm; background: white; box-shadow: 0 10px 30px rgba(0,0,0,0.5); margin: auto; }
                .doc-type { text-align: right; font-size: 8px; font-weight: bold; margin-bottom: 2px; }
                .top-header { text-align: center; position: relative; padding-bottom: 4px; }
                .logo-img { position: absolute; left: 0; top: 0; width: 65px; height: auto; }
                .company-name { font-size: 18px; font-weight: bold; font-family: 'Times New Roman', Times, serif; }
                .company-address { font-size: 8.5px; margin-top: 2px; line-height: 1.2; }
                .gstin-right { text-align: right; font-weight: bold; font-size: 9px; margin-top: -8px; }
                .tax-invoice-bar { border-top: 1px solid #000; border-bottom: 1px solid #000; text-align: center; font-weight: bold; font-size: 11px; padding: 2px; margin: 4px 0; background: #ffffff; }
                table.grid-tbl { width: 100%; border-collapse: collapse; margin-bottom: 4px; }
                table.grid-tbl td, table.grid-tbl th { border: 1px solid #000; padding: 3px 4px; vertical-align: top; font-size: 8.5px; }
                .text-center { text-align: center; } .text-right { text-align: right; } .bold { font-weight: bold; }
                .summary-wrapper { display: flex; justify-content: space-between; align-items: flex-start; margin-top: 4px; gap: 6px; }
                .left-boxes { width: 58%; } .right-box { width: 41%; }
                .sub-table { width: 100%; border-collapse: collapse; margin-bottom: 4px; }
                .sub-table td, .sub-table th { border: 1px solid #000; padding: 2.5px 4px; font-size: 8.5px; }
                
                @media print {
                    .action-bar { display: none !important; }
                    body { background: white !important; }
                    .preview-wrapper { padding: 0 !important; gap: 0 !important; }
                    .invoice-container { box-shadow: none !important; border: none !important; width: 100% !important; padding: 5mm !important; }
                    .page-break { page-break-before: always !important; }
                }
            </style>
        </head>
        <body>
            <div class="action-bar">
                <div style="font-weight: bold; font-size: 13px;">📄 Bulk Invoices Preview (${bills.length} Selected)</div>
                <div>
                    <button class="btn btn-secondary" onclick="window.close()">Close</button>
                    <button class="btn" onclick="window.print()">🖨️ Print All Selected PDFs</button>
                </div>
            </div>
            <div class="preview-wrapper">
                ${allBillsHtml}
            </div>
        </body>
        </html>
        `;

        res.setHeader('Content-Type', 'text/html');
        res.send(finalHtml);
    } catch (err) {
        console.error("Bulk Print Error:", err);
        res.status(500).send("Error rendering bulk print: " + err.message);
    }
});

// =============================================================
// 🖨️ SINGLE TAX INVOICE PREVIEW ROUTE
// =============================================================

// 39. Print single bill
router.get('/print-bill/:id', async (req, res) => {
    try {
        const billRes = await db.query('SELECT * FROM bill_history WHERE id = $1', [req.params.id]);
        if (billRes.rows.length === 0) return res.status(404).send("Bill record not found");

        const bill = billRes.rows[0];

        let items = [];
        if (Array.isArray(bill.items)) {
            items = bill.items;
        } else if (typeof bill.items === 'string') {
            try { items = JSON.parse(bill.items); } catch (e) { items = []; }
        }

        let totalQty = 0, totalPv = 0, totalOfferPv = 0;
        let totalDiscount = 0, totalOfferDiscount = 0, totalTaxable = 0, totalGstAmt = 0, totalNetAmt = 0;
        let primaryGstPct = 18;

        items.forEach(it => {
            const qty = parseInt(it.qty) || 1;
            const netAmt = parseFloat((it.net_amt || 0).toString().replace(/,/g, ''));
            const gstPct = parseFloat((it.gst_pct || 18).toString().replace(/,/g, ''));
            const discount = parseFloat((it.discount || 0).toString().replace(/,/g, ''));
            const offerDiscount = parseFloat((it.offer_discount || 0).toString().replace(/,/g, ''));
            
            const taxableVal = it.taxable_val ? parseFloat(it.taxable_val) : parseFloat((netAmt / (1 + (gstPct / 100))).toFixed(2));
            const gstAmt = it.gst_amt ? parseFloat(it.gst_amt) : parseFloat((netAmt - taxableVal).toFixed(2));
            const rate = it.rate ? parseFloat(it.rate) : parseFloat((taxableVal / qty).toFixed(2));

            it.calculated_rate = rate;
            it.calculated_taxable = taxableVal;
            it.calculated_gst = gstAmt;

            totalQty += qty;
            totalPv += parseFloat((it.pv || 0).toString().replace(/,/g, ''));
            totalOfferPv += parseFloat((it.offer_pv || 0).toString().replace(/,/g, ''));
            totalDiscount += discount;
            totalOfferDiscount += offerDiscount;
            totalTaxable += taxableVal;
            totalGstAmt += gstAmt;
            totalNetAmt += netAmt;
            if (gstPct) primaryGstPct = gstPct;
        });

        const buyerState = (bill.buyer_state || '').toLowerCase().trim();
        const isInterState = buyerState !== 'gujarat' && buyerState !== 'gj';
        const amountInWords = numberToWords(totalNetAmt);

        const html = `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="utf-8">
            <title>Tax Invoice - ${bill.invoice_no || 'Invoice'}</title>
            <style>
                @page { size: A4 portrait; margin: 0; }
                * { box-sizing: border-box; }
                body { font-family: Arial, Helvetica, sans-serif; font-size: 8.5px; color: #000; margin: 0; padding: 0; background: #1e293b; }
                .action-bar { position: sticky; top: 0; background: #0f172a; padding: 10px 20px; display: flex; justify-content: space-between; align-items: center; color: white; z-index: 1000; box-shadow: 0 4px 12px rgba(0,0,0,0.4); border-bottom: 1px solid #334155; }
                .btn { background: #10b981; color: white; border: none; padding: 7px 16px; border-radius: 6px; font-weight: bold; cursor: pointer; font-size: 11px; text-decoration: none; display: inline-flex; align-items: center; gap: 6px; }
                .btn-secondary { background: #475569; margin-right: 8px; }
                .preview-wrapper { padding: 20px 0; display: flex; justify-content: center; }
                .invoice-container { width: 210mm; min-height: 297mm; padding: 8mm; background: white; box-shadow: 0 10px 30px rgba(0,0,0,0.5); margin: auto; border: 1px solid #000; transform: scale(0.95); transform-origin: top center; }
                .doc-type { text-align: right; font-size: 8px; font-weight: bold; margin-bottom: 2px; }
                .top-header { text-align: center; position: relative; padding-bottom: 4px; }
                .logo-img { position: absolute; left: 0; top: 0; width: 60px; height: auto; }
                .company-name { font-size: 17px; font-weight: bold; font-family: 'Times New Roman', Times, serif; text-transform: uppercase; }
                .company-address { font-size: 8px; margin-top: 1px; line-height: 1.2; }
                .gstin-right { text-align: right; font-weight: bold; font-size: 8.5px; margin-top: -6px; }
                .tax-invoice-bar { border-top: 1px solid #000; border-bottom: 1px solid #000; text-align: center; font-weight: bold; font-size: 10.5px; padding: 2px; margin: 4px 0; background: #ffffff; letter-spacing: 0.5px; }
                table.grid-tbl { width: 100%; border-collapse: collapse; margin-bottom: 4px; }
                table.grid-tbl td, table.grid-tbl th { border: 1px solid #000; padding: 2.5px 3.5px; vertical-align: top; font-size: 8px; }
                .text-center { text-align: center; } .text-right { text-align: right; } .bold { font-weight: bold; }
                .summary-wrapper { display: flex; justify-content: space-between; align-items: flex-start; margin-top: 4px; gap: 6px; }
                .left-boxes { width: 58%; } .right-box { width: 41%; }
                .sub-table { width: 100%; border-collapse: collapse; margin-bottom: 4px; }
                .sub-table td, .sub-table th { border: 1px solid #000; padding: 2px 3.5px; font-size: 8px; }
                @media print {
                    .action-bar { display: none !important; }
                    body { background: white !important; }
                    .preview-wrapper { padding: 0 !important; }
                    .invoice-container { box-shadow: none !important; border: none !important; width: 100% !important; padding: 4mm !important; transform: scale(1) !important; }
                }
            </style>
        </head>
        <body>
            <div class="action-bar">
                <div style="font-weight: bold; font-size: 13px;">📄 Tax Invoice Preview (Inv No: #${bill.invoice_no || 'N/A'})</div>
                <div>
                    <button class="btn btn-secondary" onclick="window.close()">Close</button>
                    <button class="btn" onclick="window.print()">🖨️ Download / Print PDF</button>
                </div>
            </div>
            <div class="preview-wrapper">
                <div class="invoice-container">
                    <div class="doc-type">Original/Duplicate/Triplicate</div>
                    
                    <div class="top-header">
                        <img src="/images/logo.jpg" class="logo-img" onerror="this.style.display='none'">
                        <div class="company-name">Avira Lifecare</div>
                        <div class="company-address">
                            103, The Galleria 2 Mahavir Chowk, Near by Yogichok, Surat 395010, Gujarat<br>
                            Surat<br>
                            Ph.: +91 9712326273 &nbsp; Email Id: info@aviralifecare.com<br>
                            State: Gujarat &nbsp; StateCode: GJ
                        </div>
                        <div class="gstin-right">GSTIN: 24ABFCA6751MIZE</div>
                    </div>

                    <div class="tax-invoice-bar">TAX INVOICE</div>

                    <table class="grid-tbl">
                        <tr>
                            <td width="50%"><span class="bold">Inv. No. :</span> ${bill.invoice_no || ''}</td>
                            <td width="50%"><span class="bold">Date:</span> ${bill.invoice_date || ''}</td>
                        </tr>
                        <tr>
                            <td>
                                <span class="bold">Details Of Buyer (Billing To)</span><br><br>
                                <span class="bold">Name :</span> ${bill.buyer_name || ''} ${bill.buyer_id ? '( ID : ' + bill.buyer_id + ' )' : ''}<br><br>
                                <span class="bold">Address:</span> ${bill.buyer_address || ''}<br><br>
                                <span class="bold">Phone :</span> ${bill.buyer_phone || ''}<br>
                                <span class="bold">STATE :</span> ${bill.buyer_state || ''} &nbsp;&nbsp;&nbsp; <span class="bold">STATE-CODE :</span> ${bill.buyer_state_code || ''} &nbsp;&nbsp;&nbsp; <span class="bold">PINCODE :</span> ${bill.buyer_pincode || ''}<br>
                                <span class="bold">GSTIN :</span> ${bill.buyer_gstin || ''}
                            </td>
                            <td>
                                <span class="bold">Details Of Consignee (Shipped To)</span><br><br>
                                <span class="bold">Name :</span> ${bill.consignee_name || bill.buyer_name || ''}<br><br>
                                <span class="bold">Address:</span> ${bill.consignee_address || bill.buyer_address || ''}<br><br>
                                <span class="bold">Phone :</span> ${bill.consignee_phone || bill.buyer_phone || ''}<br>
                                <span class="bold">STATE :</span> ${bill.consignee_state || bill.buyer_state || ''} &nbsp;&nbsp;&nbsp; <span class="bold">STATE-CODE :</span> ${bill.consignee_state_code || bill.buyer_state_code || ''} &nbsp;&nbsp;&nbsp; <span class="bold">PINCODE :</span> ${bill.consignee_pincode || bill.buyer_pincode || ''}<br>
                                <span class="bold">GSTIN :</span> ${bill.consignee_gstin || bill.buyer_gstin || ''}
                            </td>
                        </tr>
                        <tr><td colspan="2"><span class="bold">Transport By:</span></td></tr>
                    </table>

                    <table class="grid-tbl">
                        <thead>
                            <tr style="background-color: #f9f9f9;">
                                <th class="text-center" width="3%">Sr.</th>
                                <th>Product</th>
                                <th class="text-center">HSN Code</th>
                                <th class="text-center">Qty.</th>
                                <th class="text-right">Rate</th>
                                <th class="text-right">Amount</th>
                                <th class="text-center">PV</th>
                                <th class="text-center">Offer PV</th>
                                <th class="text-right">Discount</th>
                                <th class="text-right">Offer Discount</th>
                                <th class="text-right">Taxable Value</th>
                                <th class="text-center">GST%</th>
                                <th class="text-right">GST Amt.</th>
                                <th class="text-right">Net Amount</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${items.map((it, idx) => `
                                <tr>
                                    <td class="text-center">${idx + 1}</td>
                                    <td class="bold">${it.product || 'N/A'}</td>
                                    <td class="text-center">${it.hsn || '30045090'}</td>
                                    <td class="text-center">${it.qty || 1}</td>
                                    <td class="text-right">${parseFloat(it.calculated_rate || it.rate || 0).toFixed(2)}</td>
                                    <td class="text-right">${parseFloat(it.calculated_taxable || it.taxable_val || 0).toFixed(2)}</td>
                                    <td class="text-center">${it.pv || 0}</td>
                                    <td class="text-center">${it.offer_pv || 0}</td>
                                    <td class="text-right">${parseFloat(it.discount || 0).toFixed(2)}</td>
                                    <td class="text-right">${parseFloat(it.offer_discount || 0).toFixed(2)}</td>
                                    <td class="text-right">${parseFloat(it.calculated_taxable || it.taxable_val || 0).toFixed(2)}</td>
                                    <td class="text-center">${parseFloat(it.gst_pct || 18).toFixed(2)}</td>
                                    <td class="text-right">${parseFloat(it.calculated_gst || it.gst_amt || 0).toFixed(2)}</td>
                                    <td class="text-right bold">${parseFloat(it.net_amt || 0).toFixed(2)}</td>
                                </tr>
                            `).join('')}
                            <tr class="bold" style="background-color: #f9f9f9;">
                                <td colspan="3"></td>
                                <td class="text-center">${totalQty}</td>
                                <td></td>
                                <td class="text-right">${totalTaxable.toFixed(2)}</td>
                                <td class="text-center">${totalPv}</td>
                                <td class="text-center">${totalOfferPv}</td>
                                <td class="text-right">${totalDiscount.toFixed(2)}</td>
                                <td class="text-right">${totalOfferDiscount.toFixed(2)}</td>
                                <td class="text-right">${totalTaxable.toFixed(2)}</td>
                                <td></td>
                                <td class="text-right">${totalGstAmt.toFixed(2)}</td>
                                <td class="text-right">${totalNetAmt.toFixed(2)}</td>
                            </tr>
                        </tbody>
                    </table>

                    <div class="summary-wrapper">
                        <div class="left-boxes">
                            <table class="sub-table">
                                <thead>
                                    <tr style="background-color: #f9f9f9;">
                                        <th>Tax Type</th>
                                        <th class="text-right">Amount</th>
                                        <th class="text-right">CGST</th>
                                        <th class="text-right">SGST</th>
                                        <th class="text-right">IGST</th>
                                        <th class="text-right">Discount</th>
                                        <th class="text-right">Net Amt.</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr>
                                        <td>GST ${primaryGstPct.toFixed(4)}%</td>
                                        <td class="text-right">${totalTaxable.toFixed(2)}</td>
                                        <td class="text-right">${!isInterState ? (totalGstAmt / 2).toFixed(2) : '0.00'}</td>
                                        <td class="text-right">${!isInterState ? (totalGstAmt / 2).toFixed(2) : '0.00'}</td>
                                        <td class="text-right">${isInterState ? totalGstAmt.toFixed(2) : '0.00'}</td>
                                        <td class="text-right">${totalDiscount.toFixed(2)}</td>
                                        <td class="text-right font-bold">${totalNetAmt.toFixed(2)}</td>
                                    </tr>
                                </tbody>
                            </table>

                            <table class="sub-table">
                                <tr>
                                    <td width="22%" class="bold">Rs. In Word</td>
                                    <td class="bold">${amountInWords}</td>
                                </tr>
                            </table>

                            <table class="sub-table">
                                <tr><td class="bold" style="background-color: #f9f9f9;">Our Bank Detail</td></tr>
                                <tr>
                                    <td>
                                        BANK NAME: INDUSIND BANK<br>
                                        A/C NO: 259998826273<br>
                                        IFSC: INDB0001409
                                    </td>
                                </tr>
                            </table>

                            <table class="sub-table">
                                <tr><td class="bold" style="background-color: #f9f9f9;">Terms & Condition</td></tr>
                                <tr><td>Goods once sold will not be taken back or exchanged.</td></tr>
                            </table>

                            <div style="font-size: 8px;">Subject To SURAT Jurisdiction.</div>
                        </div>

                        <div class="right-box">
                            <table class="sub-table">
                                <tr><td>Amount</td><td class="text-right font-bold">${totalTaxable.toFixed(2)}</td></tr>
                                <tr><td>Discount</td><td class="text-right font-bold">${totalDiscount.toFixed(2)}</td></tr>
                                <tr><td>CGST</td><td class="text-right">${!isInterState ? (totalGstAmt / 2).toFixed(2) : '0.00'}</td></tr>
                                <tr><td>SGST</td><td class="text-right">${!isInterState ? (totalGstAmt / 2).toFixed(2) : '0.00'}</td></tr>
                                <tr><td>IGST</td><td class="text-right font-bold">${isInterState ? totalGstAmt.toFixed(2) : '0.00'}</td></tr>
                                <tr><td>Scheme/offer</td><td class="text-right">0.00</td></tr>
                                <tr><td>Freight</td><td class="text-right">0.00</td></tr>
                                <tr><td>Others</td><td class="text-right">0.00</td></tr>
                                <tr><td>Round Off</td><td class="text-right">0.00</td></tr>
                                <tr style="background-color: #eee; font-weight: bold; font-size: 9.5px;">
                                    <td>Net Amount</td>
                                    <td class="text-right">${totalNetAmt.toFixed(2)}</td>
                                </tr>
                            </table>

                            <div style="text-align: right; margin-top: 25px; padding-right: 5px;">
                                <span class="bold">Avira Lifecare</span><br><br><br>
                                <span style="font-size: 8px;">Authorised Signatory</span>
                            </div>
                        </div>
                    </div>

                </div>
            </div>

        </body>
        </html>
        `;

        res.setHeader('Content-Type', 'text/html');
        res.send(html);

    } catch (err) {
        console.error("Preview Bill Error:", err);
        res.status(500).send("Error rendering bill preview: " + err.message);
    }
});

// 🤖 Live Avira Order Sync Endpoints & Real-Time SSE Stream
router.get('/order-sync-status', async (req, res) => {
    try {
        const status = await orderSyncBot.getStatus();
        res.json({ success: true, status });
    } catch (err) {
        res.status(500).json({ success: false, msg: err.message });
    }
});

// ⏸️ Toggle Auto-Sync (Pause / Resume)
router.post('/toggle-auto-sync', async (req, res) => {
    try {
        const result = await orderSyncBot.toggleAutoSync();
        res.json({ success: true, ...result });
    } catch (err) {
        res.status(500).json({ success: false, msg: err.message });
    }
});

// 🎛️ Explicitly Set Bot State (Start / Stop)
router.post('/set-bot-state', async (req, res) => {
    try {
        const { enabled } = req.body;
        const result = await orderSyncBot.setBotState(enabled);
        res.json({ success: true, ...result });
    } catch (err) {
        res.status(500).json({ success: false, msg: err.message });
    }
});

// ⏱️ Update Auto-Sync Interval (in minutes)
router.post('/set-sync-interval', async (req, res) => {
    try {
        const { minutes } = req.body;
        const result = await orderSyncBot.setIntervalMinutes(minutes);
        res.json(result);
    } catch (err) {
        res.status(400).json({ success: false, msg: err.message });
    }
});

// 📊 Get Real-Time Sync Bot Status
router.get('/bot-status', async (req, res) => {
    try {
        const status = await orderSyncBot.getStatus();
        res.json({ success: true, status });
    } catch (err) {
        res.status(500).json({ success: false, msg: err.message });
    }
});

// ⚡ Trigger Safe Background Sync Now (On-Demand)
router.post('/trigger-sync-now', async (req, res) => {
    try {
        if (orderSyncBot.isSyncing) {
            return res.json({ success: false, msg: 'Sync is already currently running. Please wait for it to complete.' });
        }
        // Run sync asynchronously so request returns quickly
        orderSyncBot.syncNewOrders().catch(e => console.error('On-demand sync error:', e));
        res.json({ success: true, msg: 'Sync initiated successfully. Checking brand-new orders...' });
    } catch (err) {
        res.status(500).json({ success: false, msg: err.message });
    }
});

// =============================================================
// 📜 UNIFIED LOG MONITOR APIS (System, WhatsApp CRM, AviraGlobal)
// =============================================================

// 📥 1. Fetch filtered logs with stats
router.get('/logs', async (req, res) => {
    try {
        const category = (req.query.category || 'system').toLowerCase();
        const level = req.query.level || 'ALL';
        const search = req.query.search || '';
        const limit = parseInt(req.query.limit, 10) || 100;

        const logs = logger.getLogs(category, { level, search, limit });
        const stats = logger.getStats();

        res.json({ success: true, category, logs, stats });
    } catch (err) {
        res.status(500).json({ success: false, msg: err.message });
    }
});

// 🗑️ 2. Clear logs for a category
router.post('/logs/clear', async (req, res) => {
    try {
        const category = (req.body?.category || 'system').toLowerCase();
        await logger.clearLogs(category);
        res.json({ success: true, message: `Logs cleared for ${category}` });
    } catch (err) {
        res.status(500).json({ success: false, msg: err.message });
    }
});

// 💾 3. Export / Download logs
router.get('/logs/export', async (req, res) => {
    try {
        const category = (req.query.category || 'system').toLowerCase();
        const format = (req.query.format || 'txt').toLowerCase();
        const logs = logger.getLogs(category, { limit: 500 });

        if (format === 'json') {
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Content-Disposition', `attachment; filename="aviracare_${category}_logs_${Date.now()}.json"`);
            return res.send(JSON.stringify(logs, null, 2));
        }

        // Default: Plain Text formatted terminal log
        const textLines = logs.map(l => {
            const time = new Date(l.timestamp).toLocaleString();
            const metaStr = Object.keys(l.meta || {}).length > 0 ? ` | Meta: ${JSON.stringify(l.meta)}` : '';
            return `[${time}] [${l.level}] [${l.category.toUpperCase()}] ${l.message}${metaStr}`;
        });

        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="aviracare_${category}_logs_${Date.now()}.txt"`);
        return res.send(textLines.join('\n'));
    } catch (err) {
        res.status(500).send('Error exporting logs: ' + err.message);
    }
});

// ⚡ Real-Time Live Sync Event Stream (Streams progress, percentages & live steps)
router.get('/order-sync-stream', async (req, res) => {
    const mode = (req.query.mode || 'new').toLowerCase().trim(); // 'new' or 'wipe_all'
    
    // Set headers for SSE stream
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (res.flushHeaders) res.flushHeaders();

    const sendEvent = (data) => {
        try {
            res.write(`data: ${JSON.stringify(data)}\n\n`);
            if (res.flush) res.flush();
        } catch (e) {}
    };

    // Send immediate initial event to acknowledge connection immediately
    sendEvent({ step: 'init', message: 'Connected to Live Sync Engine. Checking Avira portal...', percent: 5 });

    try {
        if (mode === 'wipe_all') {
            await orderSyncBot.wipeAndSyncAll(sendEvent);
        } else {
            await orderSyncBot.syncNewOrders(sendEvent);
        }
    } catch (err) {
        sendEvent({ step: 'error', message: err.message, error: err.message, percent: 100 });
    } finally {
        res.end();
    }
});

// 🗑️ Direct Wipe Orders Endpoint
router.post('/wipe-orders', async (req, res) => {
    try {
        // 🛡️ Snapshot all existing tracking numbers into Tracking Vault before wipe
        await db.query(`
            INSERT INTO order_trackings (order_no, tracking_no, member_id, updated_at)
            SELECT order_no, tracking_no, member_id, NOW()
            FROM orders_master
            WHERE order_no IS NOT NULL AND tracking_no IS NOT NULL AND TRIM(tracking_no) != ''
            ON CONFLICT (order_no) DO UPDATE
            SET tracking_no = EXCLUDED.tracking_no, member_id = EXCLUDED.member_id, updated_at = NOW();
        `);
        await db.query(`
            INSERT INTO order_trackings (order_no, tracking_no, member_id, updated_at)
            SELECT order_no, tracking, member_id, NOW()
            FROM main_database
            WHERE order_no IS NOT NULL AND tracking IS NOT NULL AND TRIM(tracking) != ''
            ON CONFLICT (order_no) DO UPDATE
            SET tracking_no = EXCLUDED.tracking_no, member_id = EXCLUDED.member_id, updated_at = NOW();
        `);

        await db.query('DELETE FROM orders_master');
        res.json({ success: true, count: 0, msg: 'Orders repository wiped clean (all tracking numbers safely preserved in Tracking Vault).' });
    } catch (err) {
        res.status(500).json({ success: false, msg: err.message });
    }
});

// 📋 Get Latest Orders List (JSON sorted by latest)
router.get('/orders-list', async (req, res) => {
    try {
        const result = await getOrdersMasterWithTracking();
        res.json({ success: true, orders: result.rows });
    } catch (err) {
        res.status(500).json({ success: false, msg: err.message });
    }
});

// =========================================================================
// 🚀 VERSION 2 ORDERS APIs: Exact Avira Label Slip Proxy, 4-Tab Status & Batch Details Sync
// =========================================================================

// 🏷️ V2: Print Exact Single Avira Global 100x100mm Label Slip
router.get('/orders-v2/print-slip/:id', async (req, res) => {
    try {
        const autoprint = req.query.autoprint !== '0';
        const html = await orderSyncBot.fetchLabelSlipHtml({
            orderIds: [req.params.id],
            autoprint,
            backUrl: '/admin/orders/pending'
        });
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(html);
    } catch (err) {
        console.error('V2 Print Single Slip Error:', err);
        return res.status(500).send(`<div style="font-family:sans-serif;padding:24px;"><h3>Unable to fetch Avira Global Label Slip</h3><p>${err.message}</p><a href="/admin/orders/pending">Back to Orders</a></div>`);
    }
});

// 🏷️ V2: Bulk Print Exact Avira Global 100x100mm Label Slips
router.get('/orders-v2/print-slips', async (req, res) => {
    try {
        const ids = String(req.query.ids || '')
            .split(',')
            .map(s => parseInt(s.trim(), 10))
            .filter(n => !isNaN(n));
        if (ids.length === 0) {
            return res.status(400).send('No valid orders selected for bulk slip printing.');
        }

        const autoprint = req.query.autoprint !== '0';
        const html = await orderSyncBot.fetchLabelSlipHtml({
            orderIds: ids,
            autoprint,
            backUrl: '/admin/orders/pending'
        });
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(html);
    } catch (err) {
        console.error('V2 Bulk Print Slips Error:', err);
        return res.status(500).send(`<div style="font-family:sans-serif;padding:24px;"><h3>Unable to fetch Avira Global Label Slips</h3><p>${err.message}</p><a href="/admin/orders/pending">Back to Orders</a></div>`);
    }
});

// 🔄 V2: Transition Order(s) Between Pending Dispatch / Dispatched / Returned / Redispatched
router.post('/orders-v2/update-status', async (req, res) => {
    try {
        await db.ensureOrdersV2Schema();
        const { ids, status, action, isRedispatch, trackingNo, note, returnCondition } = req.body;
        const isRedispatchAction = String(action || '').toUpperCase().trim() === 'REDISPATCH' || Boolean(isRedispatch);
        const targetStatus = isRedispatchAction ? 'PENDING' : String(status || '').toUpperCase().trim();

        if (!VALID_DISPATCH_STATUSES.has(targetStatus)) {
            return res.status(400).json({ success: false, msg: 'Invalid dispatch status. Use PENDING, PACKED, WAITING, DISPATCHED, SHOPPY, RETURNED, or REDISPATCHED.' });
        }

        const numericIds = (Array.isArray(ids) ? ids : [ids])
            .map(id => parseInt(id, 10))
            .filter(id => !isNaN(id));
        if (numericIds.length === 0) {
            return res.status(400).json({ success: false, msg: 'No valid orders selected.' });
        }

        const cleanTracking = trackingNo !== undefined ? String(trackingNo).trim().toUpperCase() : null;
        const rawNote = note !== undefined ? String(note).trim() : '';
        const cleanNote = rawNote || (isRedispatchAction ? 'Redispatched' : '');

        const existingRes = await db.query(
            'SELECT id, order_no, member_id, name, order_date, pv, amount, tracking_no, dispatch_status, tracking_history, items_json FROM orders_master WHERE id = ANY($1::int[])',
            [numericIds]
        );

        const isUnshippedTarget = UNSHIPPED_DISPATCH_STATUSES.has(targetStatus);
        const nowIso = new Date().toISOString();
        const omUpdates = [];
        const withOrders = [];
        const prefetchedItemsMap = new Map();

        for (const row of existingRes.rows) {
            const prevTracking = (row.tracking_no || '').trim().toUpperCase();
            let nextTracking = isUnshippedTarget
                ? ''
                : (cleanTracking !== null ? cleanTracking : prevTracking);
            if (targetStatus === 'SHOPPY' && (!nextTracking || !nextTracking.includes('SHOP'))) {
                nextTracking = 'SHOP PICKUP';
            }
            const history = Array.isArray(row.tracking_history) ? [...row.tracking_history] : [];
            history.push({
                tracking_no: nextTracking,
                previous_tracking: prevTracking,
                status: targetStatus,
                ...(isRedispatchAction ? { action: 'REDISPATCH' } : {}),
                note: cleanNote,
                changed_at: nowIso
            });

            omUpdates.push({
                id: row.id,
                order_no: row.order_no,
                member_id: row.member_id || '',
                nextTracking,
                historyJson: JSON.stringify(history)
            });
            if (row.order_no) {
                const cleanOrd = String(row.order_no).toUpperCase().trim();
                prefetchedItemsMap.set(cleanOrd, row.items_json || []);
                withOrders.push(cleanOrd);
            }
        }

        if (omUpdates.length > 0) {
            await db.query(`
                UPDATE orders_master AS om
                SET dispatch_status = $1::varchar,
                    tracking_no = u.next_tracking,
                    with_order_no = CASE WHEN $1::varchar IN ('PENDING', 'PACKED', 'WAITING') THEN NULL ELSE om.with_order_no END,
                    status_note = CASE WHEN $2::text != '' THEN $2::text ELSE om.status_note END,
                    returned_at = CASE WHEN $1::varchar = 'RETURNED' THEN NOW() ELSE om.returned_at END,
                    redispatched_at = CASE WHEN ($1::varchar = 'REDISPATCHED' OR $6::boolean = TRUE) THEN NOW() ELSE om.redispatched_at END,
                    tracking_history = u.history_json::jsonb
                FROM unnest($3::int[], $4::varchar[], $5::text[]) AS u(id, next_tracking, history_json)
                WHERE om.id = u.id
            `, [
                targetStatus,
                cleanNote,
                omUpdates.map(u => u.id),
                omUpdates.map(u => u.nextTracking),
                omUpdates.map(u => u.historyJson),
                isRedispatchAction
            ]);
        }

        if (withOrders.length > 0) {
            if (isUnshippedTarget) {
                const mbStatus = getMainDbUnshippedLabel(targetStatus);
                await Promise.all([
                    db.query('DELETE FROM order_trackings WHERE UPPER(TRIM(order_no)) = ANY($1::varchar[])', [withOrders]),
                    db.query('DELETE FROM consignment_parcels WHERE UPPER(TRIM(order_no)) = ANY($1::varchar[])', [withOrders]),
                    db.query(`UPDATE main_database SET tracking = '', consignment_id = NULL, delivery_status = $1::varchar WHERE UPPER(TRIM(order_no)) = ANY($2::varchar[])`, [mbStatus, withOrders]),
                    stockManager.syncStockForOrdersBatch({
                        orders: withOrders.map(o => ({ orderNo: o, nextStatus: targetStatus, note: isRedispatchAction ? 'Redispatched -> PENDING' : `Moved back to ${targetStatus}` })),
                        prefetchedItemsMap
                    })
                ]);
            } else {
                const mbStatus = targetStatus === 'RETURNED'
                    ? 'Returned'
                    : (targetStatus === 'REDISPATCHED'
                        ? 'Redispatched'
                        : (targetStatus === 'SHOPPY' ? 'Shop Pickup' : null));

                const ordTrackingPairs = new Map();
                const propagatePairs = [];
                omUpdates.forEach(u => {
                    if (!u.order_no) return;
                    const cleanOrd = String(u.order_no).toUpperCase().trim();
                    ordTrackingPairs.set(cleanOrd, u);
                    if (u.nextTracking) {
                        propagatePairs.push({ orderNo: cleanOrd, trackingNo: u.nextTracking, status: targetStatus });
                    }
                });
                const uniqueOrdUpdates = Array.from(ordTrackingPairs.values());

                const parallelOps = [
                    db.query(`
                        UPDATE main_database AS mb
                        SET tracking = CASE WHEN u.next_tracking != '' THEN u.next_tracking ELSE mb.tracking END,
                            delivery_status = COALESCE($1::varchar, mb.delivery_status)
                        FROM unnest($2::varchar[], $3::varchar[]) AS u(order_no, next_tracking)
                        WHERE mb.order_no = u.order_no
                    `, [
                        mbStatus,
                        uniqueOrdUpdates.map(u => u.order_no),
                        uniqueOrdUpdates.map(u => u.nextTracking)
                    ])
                ];

                if (cleanTracking !== null || targetStatus === 'SHOPPY') {
                    const trkRows = uniqueOrdUpdates.filter(u => u.nextTracking);
                    if (trkRows.length > 0) {
                        parallelOps.push(
                            db.query(`
                                UPDATE consignment_parcels AS cp
                                SET tracking = u.next_tracking
                                FROM unnest($1::varchar[], $2::varchar[]) AS u(order_no, next_tracking)
                                WHERE cp.order_no = u.order_no
                            `, [trkRows.map(u => u.order_no), trkRows.map(u => u.nextTracking)]),
                            db.query(`
                                INSERT INTO order_trackings (order_no, tracking_no, member_id, updated_at)
                                SELECT order_no, next_tracking, NULLIF(member_id, ''), NOW()
                                FROM unnest($1::varchar[], $2::varchar[], $3::varchar[]) AS u(order_no, next_tracking, member_id)
                                ON CONFLICT (order_no) DO UPDATE
                                SET tracking_no = EXCLUDED.tracking_no, member_id = EXCLUDED.member_id, updated_at = NOW()
                            `, [trkRows.map(u => u.order_no), trkRows.map(u => u.nextTracking), trkRows.map(u => u.member_id)])
                        );
                    }
                }

                if (propagatePairs.length > 0) {
                    parallelOps.push(propagateTrackingToWithOrdersBatch(propagatePairs, { deferStockSync: true }));
                }

                const opRes = await Promise.all(parallelOps);
                const childStockOrders = propagatePairs.length > 0 ? (opRes[opRes.length - 1] || []) : [];

                const stockOrders = [
                    ...withOrders.map(o => ({
                        orderNo: o,
                        nextStatus: targetStatus,
                        returnCondition: returnCondition || 'PENDING_REVIEW',
                        note: cleanNote
                    })),
                    ...childStockOrders
                ];
                await stockManager.syncStockForOrdersBatch({ orders: stockOrders, prefetchedItemsMap });
                if (!isUnshippedTarget) {
                    await avgTrackingBot.enqueueOrderNos(stockOrders.map(s => s.orderNo)).catch(() => {});
                }
            }
        }

        const allOrders = await getOrdersMasterWithTracking();
        return res.json({
            success: true,
            msg: isRedispatchAction
                ? `Redispatched ${existingRes.rows.length} order(s) directly to PENDING.`
                : `Updated ${existingRes.rows.length} order(s) to ${targetStatus}.`,
            orders: allOrders.rows
        });
    } catch (err) {
        console.error('V2 Update Dispatch Status Error:', err);
        return res.status(500).json({ success: false, msg: err.message });
    }
});

// 🔗 V2: Link Pending Order(s) as "With Order" (Same Tracking Number & Moves Out of Pending)
router.post('/orders-v2/link-with-order', async (req, res) => {
    try {
        await db.ensureOrdersV2Schema();
        const { ids, withOrderId, withOrderNo } = req.body;
        const numericIds = (Array.isArray(ids) ? ids : [ids])
            .map(id => parseInt(id, 10))
            .filter(id => !isNaN(id));

        if (numericIds.length === 0) {
            return res.status(400).json({ success: false, msg: 'No order selected to link.' });
        }

        const parentId = withOrderId ? parseInt(withOrderId, 10) : null;
        const cleanParentNo = withOrderNo ? String(withOrderNo).trim().toUpperCase() : '';
        if (!parentId && !cleanParentNo) {
            return res.status(400).json({ success: false, msg: 'Please select the primary order to ship with.' });
        }

        const allRes = await getOrdersMasterWithTracking();
        const parent = allRes.rows.find(o =>
            (parentId && o.id === parentId) || (cleanParentNo && (o.order_no || '').toUpperCase() === cleanParentNo)
        );
        if (!parent) {
            return res.status(404).json({ success: false, msg: 'Selected primary order not found.' });
        }
        if (numericIds.includes(parent.id)) {
            return res.status(400).json({ success: false, msg: 'An order cannot be linked with itself.' });
        }

        const parentTracking = (parent.tracking_no || '').trim().toUpperCase();
        const parentStatus = (parent.dispatch_status || '').toUpperCase().trim();
        const targetStatus = (parentStatus === 'SHOPPY' || parentTracking.includes('SHOP')) ? 'SHOPPY' : 'DISPATCHED';
        const noteText = `With ${parent.order_no}`;

        const childRes = await db.query(
            'SELECT id, order_no, member_id, name, order_date, pv, amount, tracking_no, tracking_history, items_json FROM orders_master WHERE id = ANY($1::int[])',
            [numericIds]
        );

        const linkNowIso = new Date().toISOString();
        const omLinkUpdates = childRes.rows.map(child => {
            const history = Array.isArray(child.tracking_history) ? [...child.tracking_history] : [];
            history.push({
                tracking_no: parentTracking,
                previous_tracking: (child.tracking_no || '').trim().toUpperCase(),
                status: targetStatus,
                with_order_no: parent.order_no,
                note: noteText,
                changed_at: linkNowIso
            });
            return { ...child, historyJson: JSON.stringify(history) };
        });

        if (omLinkUpdates.length > 0) {
            await db.query(`
                UPDATE orders_master AS om
                SET tracking_no = $1::varchar,
                    with_order_no = $2::varchar,
                    dispatch_status = $3::varchar,
                    status_note = $4::text,
                    tracking_history = u.history_json::jsonb
                FROM unnest($5::int[], $6::text[]) AS u(id, history_json)
                WHERE om.id = u.id
            `, [
                parentTracking,
                parent.order_no,
                targetStatus,
                noteText,
                omLinkUpdates.map(c => c.id),
                omLinkUpdates.map(c => c.historyJson)
            ]);
        }

        const childWithNosMap = new Map();
        omLinkUpdates.forEach(c => {
            if (c.order_no) childWithNosMap.set(String(c.order_no).toUpperCase().trim(), c);
        });
        const uniqueChildren = Array.from(childWithNosMap.values());

        if (uniqueChildren.length > 0) {
            const mbDelivStatus = targetStatus === 'SHOPPY' ? 'Shop Pickup' : 'Pending';
            const linkOps = [
                db.query(`
                    INSERT INTO main_database (order_no, member_id, name, order_date, pv, amount, tracking, delivery_status)
                    SELECT order_no, member_id, name, order_date, pv, amount, $1::varchar, $2::varchar
                    FROM unnest($3::varchar[], $4::varchar[], $5::varchar[], $6::varchar[], $7::varchar[], $8::varchar[])
                        AS u(order_no, member_id, name, order_date, pv, amount)
                    ON CONFLICT (order_no) DO UPDATE
                    SET tracking = EXCLUDED.tracking,
                        delivery_status = CASE WHEN $2::varchar = 'Shop Pickup' THEN 'Shop Pickup' ELSE main_database.delivery_status END
                `, [
                    parentTracking,
                    mbDelivStatus,
                    uniqueChildren.map(c => c.order_no),
                    uniqueChildren.map(c => c.member_id || ''),
                    uniqueChildren.map(c => c.name || ''),
                    uniqueChildren.map(c => c.order_date || ''),
                    uniqueChildren.map(c => String(c.pv || '0')),
                    uniqueChildren.map(c => String(c.amount || '0'))
                ]),
                stockManager.syncStockForOrdersBatch({
                    orders: uniqueChildren.map(c => ({ orderNo: c.order_no, nextStatus: targetStatus, note: noteText })),
                    prefetchedItemsMap: new Map(uniqueChildren.map(c => [String(c.order_no).toUpperCase().trim(), c.items_json || []]))
                })
            ];

            if (parentTracking) {
                linkOps.push(db.query(`
                    INSERT INTO order_trackings (order_no, tracking_no, member_id, updated_at)
                    SELECT order_no, $1::varchar, NULLIF(member_id, ''), NOW()
                    FROM unnest($2::varchar[], $3::varchar[]) AS u(order_no, member_id)
                    ON CONFLICT (order_no) DO UPDATE
                    SET tracking_no = EXCLUDED.tracking_no, member_id = EXCLUDED.member_id, updated_at = NOW()
                `, [
                    parentTracking,
                    uniqueChildren.map(c => c.order_no),
                    uniqueChildren.map(c => c.member_id || '')
                ]));
            }
            await Promise.all(linkOps);
            if (parentTracking) {
                await avgTrackingBot.enqueueOrderNos(uniqueChildren.map(c => c.order_no)).catch(() => {});
            }
        }

        const updatedAll = await getOrdersMasterWithTracking();
        return res.json({
            success: true,
            msg: `Linked ${childRes.rows.length} order(s) with ${parent.order_no} (${parentTracking || 'same parcel'}).`,
            orders: updatedAll.rows
        });
    } catch (err) {
        console.error('Link With Order Error:', err);
        return res.status(500).json({ success: false, msg: err.message });
    }
});

// 📡 V2: Live Stream to Fetch Missing Label Name, Items, Mobile & Pincode in Batches
router.get('/orders-v2/sync-details-stream', async (req, res) => {
    const scope = req.query.scope === 'all' ? 'all' : 'pending';
    const force = req.query.force === '1' || req.query.force === 'true';

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (res.flushHeaders) res.flushHeaders();

    const sendEvent = (data) => {
        try {
            res.write(`data: ${JSON.stringify(data)}\n\n`);
            if (res.flush) res.flush();
        } catch (e) {}
    };

    sendEvent({ step: 'init', message: `Starting ${scope.toUpperCase()} order details enrichment (Label Name, Items, Qty, Mobile, Pincode)...`, percent: 3 });

    try {
        await orderSyncBot.syncMissingOrderDetails({ scope, force, onProgress: sendEvent });
    } catch (err) {
        sendEvent({ step: 'error', message: err.message, error: err.message, percent: 100 });
    } finally {
        res.end();
    }
});

router.post('/orders-v2/sync-details', async (req, res) => {
    try {
        const scope = req.body?.scope === 'all' ? 'all' : 'pending';
        const limit = parseInt(req.body?.limit || '0', 10) || 0;
        const force = req.body?.force === true || req.body?.force === '1' || req.body?.force === 'true';
        const result = await orderSyncBot.syncMissingOrderDetails({ scope, limit, force });
        return res.json(result);
    } catch (err) {
        return res.status(500).json({ success: false, msg: err.message });
    }
});

// 🤖 V2: Avira Global Tracking Push Bot Controls (Starts PAUSED until admin enables)
router.get('/avg-tracking-bot/status', async (req, res) => {
    try {
        const forceRefresh = req.query?.refresh === '1' || req.query?.refresh === 'true';
        const status = await avgTrackingBot.getStatus({ includeLiveAudit: true, forceRefresh });
        return res.json({ success: true, ...status });
    } catch (err) {
        return res.status(500).json({ success: false, msg: err.message });
    }
});

router.post('/avg-tracking-bot/refresh-pending', async (req, res) => {
    try {
        const status = await avgTrackingBot.getStatus({ includeLiveAudit: true, forceRefresh: true });
        return res.json({ success: true, ...status });
    } catch (err) {
        return res.status(500).json({ success: false, msg: err.message });
    }
});

router.post('/avg-tracking-bot/toggle', async (req, res) => {
    try {
        const current = await avgTrackingBot.getStatus({ includeLiveAudit: false });
        const nextEnabled = req.body?.enabled !== undefined ? Boolean(req.body.enabled) : !current.isBotEnabled;
        const result = await avgTrackingBot.setBotState(nextEnabled);
        return res.json(result);
    } catch (err) {
        return res.status(500).json({ success: false, msg: err.message });
    }
});

router.post('/avg-tracking-bot/set-interval', async (req, res) => {
    try {
        const result = await avgTrackingBot.setIntervalMinutes(req.body?.minutes);
        return res.json(result);
    } catch (err) {
        return res.status(400).json({ success: false, msg: err.message });
    }
});

router.post('/avg-tracking-bot/set-daily-time', async (req, res) => {
    try {
        const result = await avgTrackingBot.setDailySchedule(req.body?.dailyTime || req.body?.time || '22:00');
        return res.json(result);
    } catch (err) {
        return res.status(400).json({ success: false, msg: err.message });
    }
});

router.post('/avg-tracking-bot/run-now', async (req, res) => {
    try {
        const st = await avgTrackingBot.getStatus({ includeLiveAudit: false });
        if (!st.isBotEnabled && req.body?.allowPaused !== true) {
            return res.status(400).json({
                success: false,
                msg: 'Tracking Update Bot is currently PAUSED. Please start the bot first before running bulk push.'
            });
        }
        if (avgTrackingBot.isPushing) {
            return res.json({ success: false, msg: 'Tracking Update Bot is already pushing in background.' });
        }
        avgTrackingBot.pushAllMissingToAvira({ onlyMissingOnAvira: true }).catch((err) => {
            console.error('On-demand tracking push error:', err);
        });
        return res.json({ success: true, msg: 'Tracking Update Bot sweep initiated in background.' });
    } catch (err) {
        return res.status(500).json({ success: false, msg: err.message });
    }
});

// 📊 Analysis & Executive Intelligence Bot Controls (Starts PAUSED by default)
router.get('/analysis-bot/status', async (req, res) => {
    try {
        const status = await analysisBot.getStatus();
        return res.json({ success: true, status, ...status });
    } catch (err) {
        return res.status(500).json({ success: false, msg: err.message });
    }
});

router.post('/analysis-bot/toggle', async (req, res) => {
    try {
        const current = await analysisBot.getStatus();
        const nextEnabled = req.body?.enabled !== undefined ? Boolean(req.body.enabled) : !current.isBotEnabled;
        const result = await analysisBot.setBotState(nextEnabled);
        return res.json(result);
    } catch (err) {
        return res.status(500).json({ success: false, msg: err.message });
    }
});

router.post('/analysis-bot/set-interval', async (req, res) => {
    try {
        const result = await analysisBot.setIntervalMinutes(req.body?.minutes);
        return res.json(result);
    } catch (err) {
        return res.status(400).json({ success: false, msg: err.message });
    }
});

router.post('/analysis-bot/run-now', async (req, res) => {
    try {
        if (analysisBot.isRunning) {
            return res.json({ success: false, msg: 'Analysis Bot is already running a cycle. Please wait.' });
        }
        analysisBot.runCycle({ trigger: 'manual' }).catch((err) => {
            console.error('On-demand analysis bot error:', err);
        });
        return res.json({ success: true, msg: 'Analysis & EBITDA snapshot refresh initiated in background.' });
    } catch (err) {
        return res.status(500).json({ success: false, msg: err.message });
    }
});

router.post('/avg-tracking-bot/push-single', async (req, res) => {
    try {
        const orderNo = String(req.body?.orderNo || req.body?.order_no || '').trim().toUpperCase();
        if (!orderNo) {
            return res.status(400).json({ success: false, msg: 'Order number is required.' });
        }
        const result = await avgTrackingBot.pushSingleOrderByNo(orderNo, {
            verifyAfterPush: true,
            force: Boolean(req.body?.force)
        });
        return res.json(result);
    } catch (err) {
        return res.status(500).json({ success: false, msg: err.message });
    }
});

router.get('/avg-tracking-bot/push-stream', async (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (res.flushHeaders) res.flushHeaders();

    const sendEvent = (data) => {
        try {
            res.write(`data: ${JSON.stringify(data)}\n\n`);
            if (res.flush) res.flush();
        } catch (e) {}
    };

    const st = await avgTrackingBot.getStatus();
    if (!st.isBotEnabled && req.query.allowPaused !== '1') {
        sendEvent({
            step: 'error',
            message: 'Avira Tracking Push Bot is currently PAUSED. Please start the bot first before pushing all tracking numbers.',
            error: 'Bot is paused',
            percent: 100
        });
        return res.end();
    }

    sendEvent({ step: 'init', message: 'Connected to Avira Tracking Push Bot. Preparing orders...', percent: 3 });

    try {
        await avgTrackingBot.pushAllMissingToAvira({ onProgress: sendEvent });
    } catch (err) {
        sendEvent({ step: 'error', message: err.message, error: err.message, percent: 100 });
    } finally {
        res.end();
    }
});

// 📊 Get Dashboard Analytics (Today, Yesterday, Daily Trend, States Distribution)
router.get('/dashboard-analytics', async (req, res) => {
    try {
        const { getDashboardAnalytics } = require('../config/analytics');
        const forceRefresh = req.query.refresh === 'true' || req.query.force === 'true';
        const data = await getDashboardAnalytics(forceRefresh);
        res.json(data);
    } catch (err) {
        res.status(500).json({ success: false, msg: err.message });
    }
});

router.post('/sync-orders-now', async (req, res) => {
    try {
        const result = await orderSyncBot.syncNewOrders();
        res.json({ success: true, result });
    } catch (err) {
        res.status(500).json({ success: false, msg: err.message });
    }
});

router.post('/sync-all-orders', async (req, res) => {
    try {
        const result = await orderSyncBot.wipeAndSyncAll();
        res.json({ success: true, result });
    } catch (err) {
        res.status(500).json({ success: false, msg: err.message });
    }
});

// =========================================================================
// 📮 INDIA POST CUSTOMER SELF SERVICE AUTOMATION ENDPOINTS (v2)
// =========================================================================

// 📊 1. Get Live India Post Bot & Consignment Statistics
router.get('/indiapost-status', async (req, res) => {
    try {
        const botStatus = await indiaPostBot.getStatus();
        const countsRes = await db.query(`
            SELECT 
                COUNT(*) as total_tracked,
                COUNT(*) FILTER (WHERE LOWER(delivery_status) LIKE '%delivered%') as delivered_count,
                COUNT(*) FILTER (WHERE LOWER(delivery_status) LIKE '%transit%') as in_transit_count,
                COUNT(*) FILTER (WHERE LOWER(delivery_status) LIKE '%dispatch%') as dispatched_count,
                COUNT(*) FILTER (WHERE delivery_status IS NULL OR LOWER(delivery_status) LIKE '%pending%') as pending_count
            FROM main_database
            WHERE tracking IS NOT NULL AND tracking != '' AND tracking != 'PENDING'
        `).catch(() => ({ rows: [{}] }));

        res.json({
            success: true,
            status: botStatus,
            ...botStatus,
            bot: botStatus,
            stats: countsRes.rows[0] || {}
        });
    } catch (err) {
        res.status(500).json({ success: false, msg: err.message });
    }
});

// 🎛️ 2. Toggle India Post Bot Start / Pause
router.post('/indiapost-toggle', async (req, res) => {
    try {
        const current = await indiaPostBot.getStatus();
        const nextEnabled = req.body?.enabled !== undefined ? Boolean(req.body.enabled) : !current.isBotEnabled;
        const result = await indiaPostBot.setBotState(nextEnabled);
        return res.json(result);
    } catch (err) {
        return res.status(500).json({ success: false, msg: err.message });
    }
});

// ⏱️ 3. Update India Post Bot Interval (minutes)
router.post('/indiapost-set-interval', async (req, res) => {
    try {
        const result = await indiaPostBot.setIntervalMinutes(req.body?.minutes);
        return res.json(result);
    } catch (err) {
        return res.status(400).json({ success: false, msg: err.message });
    }
});

// 🗓️ 3b. Update India Post Bot Twice-Daily Fixed Times (IST)
router.post('/indiapost-set-daily-times', async (req, res) => {
    try {
        const result = await indiaPostBot.setTwiceDailySchedule(
            req.body?.time1 || '10:00',
            req.body?.time2 || '20:00'
        );
        return res.json(result);
    } catch (err) {
        return res.status(400).json({ success: false, msg: err.message });
    }
});

// 🚀 4. Run India Post Sync Now (Background on VPS/Local; Awaited on Vercel Serverless)
router.post('/indiapost-run-now', async (req, res) => {
    try {
        if (indiaPostBot.isSyncing) {
            return res.json({ success: false, msg: 'India Post sync is already running.' });
        }
        const syncPromise = indiaPostBot.syncAllActiveTracking({
            trigger: 'manual',
            forceAll: Boolean(req.body?.forceAll)
        });
        if (process.env.VERCEL) {
            const result = await syncPromise;
            return res.json({
                success: Boolean(result?.success),
                completed: true,
                msg: result?.message || (result?.success ? 'India Post sync completed.' : 'India Post sync failed.'),
                ...result
            });
        }
        syncPromise.catch((err) => {
            console.error('On-demand India Post sync error:', err);
        });
        return res.json({ success: true, msg: 'India Post Portal login & tracking sync initiated in background.' });
    } catch (err) {
        return res.status(500).json({ success: false, msg: err.message });
    }
});

// 🔍 5. Track & Update Single Article Immediately
router.post('/indiapost-track-single', async (req, res) => {
    try {
        const trackingNo = String(req.body?.tracking || req.body?.articleNumber || '').trim().toUpperCase();
        if (!trackingNo) {
            return res.status(400).json({ success: false, msg: 'Tracking barcode is required.' });
        }
        const result = await indiaPostBot.trackSingleArticle(trackingNo);
        return res.json(result);
    } catch (err) {
        return res.status(500).json({ success: false, msg: err.message });
    }
});

function setupIndiaPostSse(res) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    return (data) => {
        try {
            res.write(`data: ${JSON.stringify(data)}\n\n`);
            if (res.flush) res.flush();
        } catch (e) {}
    };
}

// 🔍 5b. Real-Time SSE Stream for Single-Article Live Tracking
router.get('/indiapost-track-single-stream', async (req, res) => {
    const sendEvent = setupIndiaPostSse(res);
    const trackingNo = String(req.query?.tracking || '').trim().toUpperCase();
    if (!trackingNo) {
        sendEvent({ step: 'error', message: 'Tracking barcode is required.', error: 'Missing barcode', percent: 100 });
        return res.end();
    }

    sendEvent({ step: 'init', message: `Starting live India Post check for ${trackingNo}...`, percent: 8 });
    try {
        const result = await indiaPostBot.trackSingleArticle(trackingNo, (st) => {
            sendEvent({
                step: st.step,
                message: st.message,
                percent: st.percent
            });
        });
        sendEvent({
            step: result.success ? 'complete' : 'error',
            message: result.message || `${trackingNo} updated`,
            percent: 100,
            result
        });
    } catch (err) {
        sendEvent({ step: 'error', message: err.message, error: err.message, percent: 100 });
    } finally {
        res.end();
    }
});

// ⚡ 6. Real-Time Server-Sent Events (SSE) Stream for India Post Sync
router.get('/indiapost-live-stream', async (req, res) => {
    const sendEvent = setupIndiaPostSse(res);

    sendEvent({ step: 'init', message: 'Connected to India Post Portal Bot Engine...', percent: 5 });

    try {
        const forceAll = req.query.forceAll === 'true' || req.query.forceAll === '1';
        const result = await indiaPostBot.startLiveSync((status) => {
            sendEvent({
                step: status.currentStep,
                message: status.currentStep,
                percent: status.progressPercent,
                syncedArticles: status.syncedArticles,
                updatedRecords: status.updatedRecords,
                walletBalance: status.walletBalance,
                accountName: status.accountName
            });
        }, { forceAll });

        sendEvent({
            step: 'complete',
            message: result.message || `Sync completed! ${result.updatedCount || 0} records updated.`,
            percent: 100,
            result
        });
    } catch (err) {
        sendEvent({ step: 'error', message: err.message, error: err.message, percent: 100 });
    } finally {
        res.end();
    }
});

// 📦 7. Article Report JSON & CSV Export
router.get('/article-report', async (req, res) => {
    try {
        const { getConsignmentSummary, getArticleReport } = require('../config/article_report');
        await indiaPostBot.ensureSettingsLoaded();
        const botStatus = indiaPostBot.getDisplayBotStatus();
        const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
        if (req.query.summaryOnly === '1') {
            const summary = await getConsignmentSummary({
                search: req.query.search || '',
                latestLimit: Number(req.query.latestLimit) || 30,
                forceRefresh
            });
            return res.json({ success: true, ...summary, botStatus });
        }
        const report = await getArticleReport({
            statusFilter: req.query.status || 'all',
            consignmentFilter: req.query.consignment || 'all',
            scope: req.query.scope || '',
            stateFilter: req.query.state || '',
            hotspotFilter: req.query.hotspot || '',
            search: req.query.search || '',
            forceRefresh
        });
        return res.json({ success: true, ...report, botStatus });
    } catch (err) {
        return res.status(500).json({ success: false, msg: err.message });
    }
});

router.get('/article-report/latest-delivered', async (req, res) => {
    try {
        const { getLatestDelivered } = require('../config/article_report');
        const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
        const data = await getLatestDelivered({
            limit: req.query.limit || 50,
            search: req.query.search || '',
            date: req.query.date || '',
            forceRefresh
        });
        return res.json({ success: true, ...data });
    } catch (err) {
        return res.status(500).json({ success: false, msg: err.message });
    }
});

router.get('/article-report/export-csv', async (req, res) => {
    try {
        const { getArticleReport, getLatestDelivered, getStatePerformanceReport } = require('../config/article_report');
        const csvCell = (val) => {
            let s = String(val ?? '').replace(/\r?\n/g, ' ');
            if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
            return '"' + s.replace(/"/g, '""') + '"';
        };
        const exportType = String(req.query.exportType || '').trim().toLowerCase();
        if (exportType === 'states') {
            const stateData = await getStatePerformanceReport({ forceRefresh: req.query.refresh === '1' });
            const states = stateData.performanceReport?.states || [];
            const headers = [
                'State', 'Total Orders', 'Delivered', 'Active', 'Returned (RTO)', 'Pending',
                'Stuck / Issue', 'Delivery %', 'RTO %', 'Avg Delivery Days', 'Min Days', 'Max Days', 'Avg Dispatch Days'
            ];
            const lines = [headers.map(csvCell).join(',')];
            for (const s of states) {
                lines.push([
                    s.stateName, s.totalOrders, s.deliveredCount, s.activeCount, s.returnedCount, s.pendingCount,
                    s.stuckCount, s.deliveryPct + '%', s.rtoPct + '%',
                    s.avgDeliveryDays ?? '', s.minDeliveryDays ?? '', s.maxDeliveryDays ?? '', s.avgDispatchDays ?? ''
                ].map(csvCell).join(','));
            }
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', 'attachment; filename="avira-state-delivery-report.csv"');
            return res.send('\uFEFF' + lines.join('\r\n'));
        }

        const scope = String(req.query.scope || '').trim().toLowerCase();
        const stateFilter = String(req.query.state || '').trim();
        const hotspotFilter = String(req.query.hotspot || '').trim();
        let exportRows = [];
        if (req.query.latestDelivered === '1') {
            const latest = await getLatestDelivered({
                limit: req.query.limit || 'all',
                search: req.query.search || '',
                date: req.query.date || ''
            });
            exportRows = latest.latestDelivered || [];
        } else {
            const report = await getArticleReport({
                statusFilter: req.query.status || 'all',
                consignmentFilter: req.query.consignment || 'all',
                scope,
                stateFilter,
                hotspotFilter,
                search: req.query.search || ''
            });
            exportRows = report.articles || [];
        }
        const headers = [
            'Order No', 'Order Date', 'Consignment No', 'Consignment Title', 'Member ID', 'Customer Name', 'Mobile',
            'State', 'City', 'Pincode', 'Barcode', 'Dispatch Status', 'Avira Status', 'India Post Status',
            'Booked Date', 'Delivery Date', 'Transit Days', 'Dispatch Days', 'Active Age Days', 'Idle Days',
            'Destination', 'Latest Event', 'Skipped By Bot', 'Synced At (IST)'
        ];
        const lines = [headers.map(csvCell).join(',')];
        for (const row of exportRows) {
            const syncedIst = row.synced_at
                ? new Date(row.synced_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true })
                : '';
            lines.push([
                row.order_no, row.order_date, row.consignment_no, row.consignment_title, row.member_id, row.name, row.mobile,
                row.state, row.city, row.pincode, row.barcode, row.dispatch_status, row.avg_status, row.status_label,
                row.booked_date, row.delivery_date, row.transit_days ?? '', row.dispatch_days ?? '',
                row.booked_age_days ?? '', row.idle_days ?? '',
                row.destination, row.latest_event,
                row.skipped_by_bot ? 'Delivered 7d+ (Skipped)' : (row.is_delivered ? 'Delivered <=7d (7d Monitor)' : 'Active Tracking'),
                syncedIst
            ].map(csvCell).join(','));
        }
        let fileName = 'avira-article-report.csv';
        if (req.query.latestDelivered === '1') fileName = 'avira-latest-delivered.csv';
        else if (scope === 'today_delivered') fileName = 'avira-today-delivered.csv';
        else if (scope === 'today_expected') fileName = 'avira-today-expected-delivered.csv';
        else if (scope === 'stuck_active') fileName = 'avira-stuck-parcels.csv';
        else if (scope.startsWith('speed_') || scope.startsWith('aging_')) fileName = `avira-${scope.replace(/_/g, '-')}.csv`;
        else if (scope === 'state' && stateFilter) fileName = `avira-state-${stateFilter.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.csv`;
        else if (scope === 'hotspot' && hotspotFilter) fileName = `avira-hotspot-${hotspotFilter.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.csv`;
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
        return res.send('\uFEFF' + lines.join('\r\n'));
    } catch (err) {
        return res.status(500).json({ success: false, msg: err.message });
    }
});

// 🚀 7. Trigger One-Click India Post Live Sync (Await full completion)
router.post('/indiapost-sync-now', async (req, res) => {
    try {
        const result = await indiaPostBot.syncAllActiveTracking({
            trigger: 'manual-api',
            forceAll: Boolean(req.body?.forceAll),
            limit: req.body?.limit ? parseInt(req.body.limit, 10) : null
        });
        res.json({ success: Boolean(result.success), result });
    } catch (err) {
        res.status(500).json({ success: false, msg: err.message });
    }
});

// ⏸️ 8. Pause India Post Auto-Scheduler
router.post('/indiapost-pause-scheduler', async (req, res) => {
    const result = await indiaPostBot.pauseScheduler();
    res.json(result);
});

// ▶️ 9. Resume India Post Auto-Scheduler
router.post('/indiapost-resume-scheduler', async (req, res) => {
    const result = await indiaPostBot.resumeScheduler();
    res.json(result);
});

// =========================================================================
// 📋 MANUAL BULK TRACKING: COPY TRACKING NUMBERS & EXCEL UPLOAD
// =========================================================================

// Helper function to auto-detect columns from Excel/CSV headers
// Helper function to format dates from India Post (e.g. "27/10/2026 17:40:20" -> "27 Oct 2026")
function formatIndiaPostDate(raw) {
    if (!raw || raw === '—' || raw === '-' || raw === 'null' || raw === '01 Jan 1') return null;
    if (raw instanceof Date) {
        const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        const d = String(raw.getDate()).padStart(2, '0');
        const m = months[raw.getMonth()];
        const y = raw.getFullYear();
        return `${d} ${m} ${y}`;
    }
    const str = String(raw).trim();
    // Handles "27/10/2026 17:40:20" or "27/10/2026"
    const slashMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (slashMatch) {
        const [_, d, m, y] = slashMatch;
        const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        const monthName = months[parseInt(m, 10) - 1] || m;
        return `${d.padStart(2, '0')} ${monthName} ${y}`;
    }
    // Handles "27-10-2026 17:40:20" or "27-10-2026"
    const dashMatch = str.match(/^(\d{1,2})-(\d{1,2})-(\d{4})/);
    if (dashMatch) {
        const [_, d, m, y] = dashMatch;
        const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        const monthName = months[parseInt(m, 10) - 1] || m;
        return `${d.padStart(2, '0')} ${monthName} ${y}`;
    }
    // Handles already formatted "27 Oct 2026"
    if (/^\d{1,2}\s+[A-Za-z]{3}\s+\d{4}/.test(str)) {
        return str;
    }
    return str.split(' ')[0];
}

// Helper function to auto-detect columns from India Post Excel / CSV headers
function findTrackingColumnIndices(headerRow) {
    const mapping = {
        trackingCol: -1,
        statusCol: -1,
        eventCol: -1,
        eventDateCol: -1,
        deliveryDateCol: -1,
        destinationCol: -1,
        bookedDateCol: -1,
        locationCol: -1
    };

    headerRow.forEach((val, idx) => {
        if (!val) return;
        const colStr = String(val).toLowerCase().trim();

        // 1. Article / Tracking Number (e.g. "Article Number")
        if (mapping.trackingCol === -1 && (
            colStr.includes('article') || colStr.includes('tracking') || colStr.includes('consignment') ||
            colStr.includes('barcode') || colStr.includes('awb') || colStr === 'number' || colStr === 'no' || colStr === 'art_no'
        )) {
            mapping.trackingCol = idx;
        }
        // 2. Status (e.g. "Status")
        else if (mapping.statusCol === -1 && colStr === 'status') {
            mapping.statusCol = idx;
        }
        // 3. Latest Event (e.g. "Latest Event")
        else if (mapping.eventCol === -1 && (colStr.includes('latest event') || colStr.includes('event description') || colStr === 'event')) {
            mapping.eventCol = idx;
        }
        // 4. Latest Event On / Delivery Date (e.g. "Latest Event On")
        else if (mapping.eventDateCol === -1 && (
            colStr.includes('latest event on') || colStr.includes('event on') || colStr.includes('event date') ||
            colStr.includes('delivery date') || colStr.includes('delivered on') || colStr.includes('del date') ||
            colStr.includes('delivery dt') || (colStr.includes('date') && !colStr.includes('book'))
        )) {
            mapping.eventDateCol = idx;
            mapping.deliveryDateCol = idx;
        }
        // 5. Booking Date / Booked On (e.g. "Booked On")
        else if (mapping.bookedDateCol === -1 && colStr.includes('book')) {
            mapping.bookedDateCol = idx;
        }
        // 6. Destination (e.g. "Destination")
        else if (mapping.destinationCol === -1 && (
            colStr.includes('destination') || colStr.includes('delivery office') || colStr === 'dest'
        )) {
            mapping.destinationCol = idx;
        }
        // 7. Latest Location (e.g. "Latest Location")
        else if (mapping.locationCol === -1 && (
            colStr.includes('latest location') || (colStr.includes('location') && !colStr.includes('booking'))
        )) {
            mapping.locationCol = idx;
        }
    });

    // Fallbacks
    if (mapping.trackingCol === -1) mapping.trackingCol = 1;
    if (mapping.statusCol === -1 && mapping.eventCol !== -1) mapping.statusCol = mapping.eventCol;
    if (mapping.deliveryDateCol === -1 && mapping.eventDateCol !== -1) mapping.deliveryDateCol = mapping.eventDateCol;

    return mapping;
}

// 📋 6. Get All & Active Daily Tracking Numbers for 1-Click Copy
router.get('/tracking-numbers-list', async (req, res) => {
    try {
        const result = await db.query(`
            SELECT 
                tracking, 
                delivery_status,
                name,
                member_id,
                order_date
            FROM main_database
            WHERE tracking IS NOT NULL 
              AND tracking != '' 
              AND tracking != 'PENDING'
              AND tracking != 'SHOP PICKUP'
            ORDER BY sr_no DESC
        `);

        const all = [];
        const active = []; // in-transit, item dispatched, pending
        const delivered = [];

        result.rows.forEach(r => {
            const trk = (r.tracking || '').trim().toUpperCase();
            if (!trk) return;
            all.push(trk);

            const st = (r.delivery_status || '').toLowerCase();
            if (st.includes('delivered') || st.includes('pickup')) {
                delivered.push(trk);
            } else {
                active.push(trk);
            }
        });

        // Deduplicate maintaining order
        const uniqueAll = [...new Set(all)];
        const uniqueActive = [...new Set(active)];
        const uniqueDelivered = [...new Set(delivered)];

        res.json({
            success: true,
            counts: {
                total: uniqueAll.length,
                active: uniqueActive.length,
                delivered: uniqueDelivered.length
            },
            active: uniqueActive,
            all: uniqueAll,
            delivered: uniqueDelivered
        });
    } catch (err) {
        console.error('Fetch tracking numbers list error:', err);
        res.status(500).json({ success: false, msg: err.message });
    }
});

// 📤 7. Upload Tracking Excel / CSV (Bulk Update Tracking Status & Delivery Dates)
router.post('/upload-tracking-excel', memoryUpload.single('trackingFile'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, msg: 'No Excel/CSV file was selected. Please choose a file.' });
        }

        const buffer = req.file.buffer;
        const originalName = req.file.originalname || '';
        const ext = path.extname(originalName).toLowerCase();

        const workbook = new ExcelJS.Workbook();

        if (ext === '.csv') {
            const stream = Readable.from(buffer);
            await workbook.csv.read(stream);
        } else {
            await workbook.xlsx.load(buffer);
        }

        const worksheet = workbook.worksheets[0];
        if (!worksheet || worksheet.rowCount < 1) {
            return res.status(400).json({ success: false, msg: 'Uploaded file is empty or cannot be read.' });
        }

        // Search for header row among first 10 rows
        let headerRowNumber = 1;
        let columnMapping = null;

        for (let r = 1; r <= Math.min(10, worksheet.rowCount); r++) {
            const rowValues = worksheet.getRow(r).values;
            if (Array.isArray(rowValues)) {
                const rowStr = rowValues.join(' ').toLowerCase();
                if (rowStr.includes('article') || rowStr.includes('tracking') || rowStr.includes('consignment') || rowStr.includes('awb')) {
                    headerRowNumber = r;
                    columnMapping = findTrackingColumnIndices(rowValues);
                    break;
                }
            }
        }

        if (!columnMapping) {
            const rowValues = worksheet.getRow(1).values;
            columnMapping = findTrackingColumnIndices(Array.isArray(rowValues) ? rowValues : []);
        }

        let totalProcessed = 0;
        let updatedCount = 0;
        let notFoundCount = 0;
        let deliveredCount = 0;
        let inTransitCount = 0;
        let dispatchedCount = 0;
        const deliveredBarcodes = [];
        const updatedSamples = [];

        for (let r = headerRowNumber + 1; r <= worksheet.rowCount; r++) {
            const row = worksheet.getRow(r);
            if (!row || !row.values) continue;

            const values = row.values;
            const rawTracking = values[columnMapping.trackingCol];
            if (!rawTracking) continue;

            let trackingNo = String(rawTracking).trim().toUpperCase();
            if (typeof rawTracking === 'object' && rawTracking !== null) {
                trackingNo = String(rawTracking.text || rawTracking.result || rawTracking).trim().toUpperCase();
            }

            if (!trackingNo || trackingNo === 'PENDING' || trackingNo.length < 5) continue;

            totalProcessed++;

            // Extract raw fields
            const rawStatus = columnMapping.statusCol > 0 ? values[columnMapping.statusCol] : null;
            const rawEvent = columnMapping.eventCol > 0 ? values[columnMapping.eventCol] : null;
            const rawEventDate = columnMapping.eventDateCol > 0 ? values[columnMapping.eventDateCol] : null;
            const rawBooked = columnMapping.bookedDateCol > 0 ? values[columnMapping.bookedDateCol] : null;
            const rawDest = columnMapping.destinationCol > 0 ? values[columnMapping.destinationCol] : null;
            const rawLoc = columnMapping.locationCol > 0 ? values[columnMapping.locationCol] : null;

            const statusStr = rawStatus ? String(rawStatus.text || rawStatus.result || rawStatus).trim() : '';
            const eventStr = rawEvent ? String(rawEvent.text || rawEvent.result || rawEvent).trim() : '';
            const bookedStr = rawBooked ? String(rawBooked.text || rawBooked.result || rawBooked).trim() : '';

            const statusLower = statusStr.toLowerCase();
            const eventLower = eventStr.toLowerCase();

            const combinedLower = `${statusLower} ${eventLower}`;

            // 1. Resolve Standard Delivery Status
            let finalStatus = 'In Transit';
            if (/return|rto/.test(combinedLower)) {
                finalStatus = 'Returned';
            } else if (/undeliver|non.?deliver|not deliver|redirect|missent|refused|unclaimed|insufficient|door lock|on hold|\bhold\b/.test(eventLower)) {
                finalStatus = eventLower.includes('hold') ? 'On Hold' : 'In Transit';
                inTransitCount++;
            } else if (eventLower.includes('out for delivery')) {
                finalStatus = 'Out for Delivery';
                inTransitCount++;
            } else if (/\bdelivered\b/.test(combinedLower) && !/non.?deliver|undeliver|not deliver/.test(combinedLower)) {
                finalStatus = 'Delivered';
                deliveredCount++;
                deliveredBarcodes.push(trackingNo);
            } else if (statusLower.includes('out for delivery')) {
                finalStatus = 'Out for Delivery';
                inTransitCount++;
            } else if (eventLower === 'dispatched' || statusLower === 'dispatched') {
                finalStatus = 'Item Dispatched';
                dispatchedCount++;
            } else if (combinedLower.includes('hold')) {
                finalStatus = 'On Hold';
                inTransitCount++;
            } else if (bookedStr === '01 Jan 1' && !eventStr) {
                finalStatus = 'Pending';
            } else if (statusStr) {
                finalStatus = statusStr;
                inTransitCount++;
            } else {
                finalStatus = 'In Transit';
                inTransitCount++;
            }

            // 2. Delivery Date (only when Delivered; clear stale date when flipped away)
            const isExcelDelivered = finalStatus === 'Delivered';
            let deliveryDate = null;
            if (isExcelDelivered) {
                deliveryDate = formatIndiaPostDate(rawEventDate);
            }

            // 3. Booking Date
            let bookedDate = formatIndiaPostDate(rawBooked);

            // 4. Destination
            let destination = null;
            const destCandidate = rawDest ? String(rawDest.text || rawDest.result || rawDest).trim() : '';
            const locCandidate = rawLoc ? String(rawLoc.text || rawLoc.result || rawLoc).trim() : '';

            if (destCandidate && destCandidate !== '—' && destCandidate !== '-') {
                destination = destCandidate;
            } else if (locCandidate && locCandidate !== '—' && !locCandidate.startsWith('₹')) {
                destination = locCandidate;
            }

            // Update main_database
            const updateRes = await db.query(`
                UPDATE main_database
                SET 
                    delivery_status = COALESCE($1, delivery_status),
                    delivery_date = CASE
                        WHEN $6::boolean THEN COALESCE(NULLIF($2, ''), NULLIF(delivery_date, ''), TO_CHAR((NOW() AT TIME ZONE 'Asia/Kolkata')::date, 'DD Mon YYYY'))
                        WHEN $1::varchar != 'Pending' THEN ''
                        ELSE delivery_date
                    END,
                    destination = COALESCE($3, destination),
                    booked_date = COALESCE($4, booked_date),
                    last_sync_time = NOW()
                WHERE UPPER(TRIM(tracking)) = $5
                RETURNING sr_no, tracking, delivery_status, delivery_date, destination
            `, [finalStatus, deliveryDate, destination, bookedDate, trackingNo, isExcelDelivered]);

            // Sync orders_master too so India Post bot 7d window and Article Report stay consistent
            const eventSummary = [eventStr || finalStatus, destCandidate || locCandidate, formatIndiaPostDate(rawEventDate)].filter(Boolean).join(' · ');
            const omExcelRes = await db.query(`
                UPDATE orders_master AS om
                SET
                    india_post_status = $1::varchar,
                    india_post_event = COALESCE(NULLIF($2::text, ''), om.india_post_event),
                    india_post_destination = COALESCE(NULLIF($3::varchar, ''), om.india_post_destination),
                    india_post_booked_date = COALESCE(NULLIF($4::varchar, ''), om.india_post_booked_date),
                    india_post_delivery_date = CASE
                        WHEN $6::boolean THEN COALESCE(NULLIF($5::varchar, ''), NULLIF(om.india_post_delivery_date, ''), TO_CHAR((NOW() AT TIME ZONE 'Asia/Kolkata')::date, 'DD Mon YYYY'))
                        WHEN $1::varchar != 'Pending' THEN NULL
                        ELSE om.india_post_delivery_date
                    END,
                    india_post_synced_at = NOW()
                WHERE UPPER(TRIM(COALESCE(om.tracking_no, ''))) = $7::varchar
                   OR (UPPER(COALESCE(om.tracking_no, '')) LIKE 'WITH%' AND UPPER(COALESCE((regexp_match(om.tracking_no, '\\(([A-Za-z0-9]+)\\)'))[1], '')) = $7::varchar)
            `, [finalStatus, eventSummary, destination || '', bookedDate || '', deliveryDate || '', isExcelDelivered, trackingNo]).catch(() => ({ rowCount: 0 }));

            if (updateRes.rowCount > 0 || omExcelRes.rowCount > 0) {
                updatedCount += Math.max(updateRes.rowCount || 0, omExcelRes.rowCount || 0);
                if (updatedSamples.length < 6) {
                    const rowView = updateRes.rows[0] || {};
                    updatedSamples.push({
                        tracking: trackingNo,
                        status: rowView.delivery_status || finalStatus,
                        deliveryDate: rowView.delivery_date || deliveryDate || '-',
                        destination: rowView.destination || destination || '-'
                    });
                }

                // Also sync order_trackings
                await db.query(`
                    UPDATE order_trackings
                    SET 
                        delivery_status = COALESCE($1, delivery_status),
                        destination = COALESCE($2, destination),
                        updated_at = NOW()
                    WHERE UPPER(TRIM(tracking_no)) = $3
                `, [finalStatus, destination, trackingNo]).catch(() => {});
            } else {
                notFoundCount++;
            }
        }

        try {
            const { invalidateArticleReportCache } = require('../config/article_report');
            invalidateArticleReportCache();
        } catch (e) {}

        let aviraDeliveredUpdated = 0;
        if (deliveredBarcodes.length > 0) {
            try {
                const avgRes = await avgTrackingBot.syncDeliveredOrdersToAviraByTracking(deliveredBarcodes);
                aviraDeliveredUpdated = avgRes?.updatedCount || 0;
            } catch (avgErr) {
                console.warn('India Post Excel -> Avira Delivered sync warning:', avgErr.message);
            }
        }

        const aviraNote = aviraDeliveredUpdated > 0 ? `, ${aviraDeliveredUpdated} marked DELIVERED on Avira Global` : '';
        return res.json({
            success: true,
            msg: `India Post Tracking file imported successfully: ${updatedCount} parcels updated (${deliveredCount} Delivered${aviraNote}, ${dispatchedCount} Dispatched, ${inTransitCount} In-Transit).`,
            totalProcessed,
            updatedCount,
            notFoundCount,
            deliveredCount,
            aviraDeliveredUpdated,
            samples: updatedSamples
        });

    } catch (err) {
        console.error('Tracking Excel Upload Error:', err);
        return res.status(500).json({ success: false, msg: err.message || 'Error processing Excel tracking file' });
    }
});

// 📊 Weekly Business & Profit Report API (Live Fetch + PostgreSQL Sync)
router.get('/weekly-report', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
        const { fetchAndSyncWeeklyReport } = require('../config/weekly_report_parser');
        const report = await fetchAndSyncWeeklyReport({
            from: req.query.from,
            to: req.query.to,
            mode: req.query.mode || 'live'
        });
        return res.json(report);
    } catch (err) {
        console.error('Weekly Report API Error:', err);
        return res.status(500).json({ success: false, msg: err.message || 'Failed to fetch weekly report' });
    }
});

// 📥 Export Weekly Report & Income Analysis to Excel (.xlsx)
router.get('/weekly-report/export', async (req, res) => {
    try {
        const { fetchAndSyncWeeklyReport } = require('../config/weekly_report_parser');
        const report = await fetchAndSyncWeeklyReport({
            from: req.query.from,
            to: req.query.to,
            mode: req.query.mode || 'live'
        });

        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'AviraCare Executive Admin';
        workbook.created = new Date();

        // Sheet 1: Full Weekly Breakdown (matching all 13 Avira Control columns)
        const wsWeekly = workbook.addWorksheet('Weekly Breakdown');
        wsWeekly.columns = [
            { header: 'Date Range', key: 'dateLabel', width: 26 },
            { header: 'Total Business (₹)', key: 'totalBusiness', width: 18 },
            { header: 'Total Income Paid (₹)', key: 'totalIncome', width: 20 },
            { header: 'Total Cost (₹)', key: 'totalCost', width: 16 },
            { header: 'GST (₹)', key: 'gst', width: 15 },
            { header: 'Shipping Charge (₹)', key: 'shippingCharge', width: 18 },
            { header: 'Net Profit (₹)', key: 'netProfit', width: 17 },
            { header: 'Profit Margin %', key: 'profitMarginPct', width: 15 },
            { header: 'Income Type', key: 'incomeType', width: 28 },
            { header: 'Gross (₹)', key: 'gross', width: 15 },
            { header: 'TDS (₹)', key: 'tds', width: 14 },
            { header: 'Admin (₹)', key: 'admin', width: 14 },
            { header: 'Repurchase (₹)', key: 'repurchase', width: 15 },
            { header: 'Net Income (₹)', key: 'net', width: 16 }
        ];

        const headerRow = wsWeekly.getRow(1);
        headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };

        for (const week of (report.weeks || [])) {
            const incomes = Array.isArray(week.incomes) && week.incomes.length > 0
                ? week.incomes
                : [{ incomeType: '-', gross: 0, tds: 0, admin: 0, repurchase: 0, net: 0 }];

            incomes.forEach((inc, idx) => {
                wsWeekly.addRow({
                    dateLabel: idx === 0 ? week.dateLabel : '',
                    totalBusiness: idx === 0 ? week.totalBusiness : '',
                    totalIncome: idx === 0 ? week.totalIncome : '',
                    totalCost: idx === 0 ? week.totalCost : '',
                    gst: idx === 0 ? week.gst : '',
                    shippingCharge: idx === 0 ? week.shippingCharge : '',
                    netProfit: idx === 0 ? week.netProfit : '',
                    profitMarginPct: idx === 0 ? `${week.profitMarginPct ?? 0}%` : '',
                    incomeType: inc.incomeType,
                    gross: inc.gross,
                    tds: inc.tds,
                    admin: inc.admin,
                    repurchase: inc.repurchase,
                    net: inc.net
                });
            });
        }

        // Totals Row at Bottom
        const k = report.kpis || {};
        const s = report.summary || {};
        const totRow = wsWeekly.addRow({
            dateLabel: `TOTAL (${k.weeksCount || 0} Weeks)`,
            totalBusiness: k.totalBusiness || 0,
            totalIncome: k.totalIncomePaid || 0,
            totalCost: k.totalCost || 0,
            gst: k.totalGst || 0,
            shippingCharge: s.totalShippingCharge || 0,
            netProfit: k.netProfit || 0,
            profitMarginPct: `${s.netMarginPct || 0}%`,
            incomeType: 'ALL INCOME TYPES',
            gross: s.totalGrossIncome || 0,
            tds: s.totalTds || 0,
            admin: s.totalAdminCharge || 0,
            repurchase: s.totalRepurchase || 0,
            net: k.totalIncomePaid || 0
        });
        totRow.font = { bold: true };
        totRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };

        // Sheet 2: Income Type Analysis
        const wsIncome = workbook.addWorksheet('Income Type Summary');
        wsIncome.columns = [
            { header: 'Income Type', key: 'incomeType', width: 30 },
            { header: 'Weeks Active', key: 'weeksCount', width: 15 },
            { header: 'Gross Income (₹)', key: 'gross', width: 18 },
            { header: 'TDS (₹)', key: 'tds', width: 15 },
            { header: 'Admin Charge (₹)', key: 'admin', width: 17 },
            { header: 'Repurchase (₹)', key: 'repurchase', width: 16 },
            { header: 'Net Paid (₹)', key: 'net', width: 17 },
            { header: 'Share of Payout %', key: 'shareOfNetPct', width: 18 }
        ];
        const incHeader = wsIncome.getRow(1);
        incHeader.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        incHeader.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };

        for (const item of (report.incomeBreakdown || [])) {
            wsIncome.addRow({
                incomeType: item.incomeType,
                weeksCount: item.weeksCount,
                gross: item.gross,
                tds: item.tds,
                admin: item.admin,
                repurchase: item.repurchase,
                net: item.net,
                shareOfNetPct: `${item.shareOfNetPct}%`
            });
        }

        // Helper for styling additional sheets uniformly
        const addStyledHeader = (sheet, argb = 'FF0F172A') => {
            const r = sheet.getRow(1);
            r.font = { bold: true, color: { argb: 'FFFFFFFF' } };
            r.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
        };

        // Sheet 3: Monthly P&L & EBITDA
        const wsMonthly = workbook.addWorksheet('Monthly PnL & EBITDA');
        wsMonthly.columns = [
            { header: 'Month', key: 'monthLabel', width: 18 },
            { header: 'Invoices', key: 'invoices', width: 12 },
            { header: 'Unique Buyers', key: 'uniqueBuyers', width: 14 },
            { header: 'Activation', key: 'activationOrders', width: 12 },
            { header: 'Repurchase', key: 'repurchaseOrders', width: 12 },
            { header: 'Gross Sales (₹)', key: 'grossSales', width: 16 },
            { header: 'Taxable Ex-GST (₹)', key: 'taxableRevenue', width: 18 },
            { header: 'Total GST (₹)', key: 'totalGst', width: 14 },
            { header: 'Shipping (₹)', key: 'shippingCharged', width: 14 },
            { header: 'Net Collected (₹)', key: 'netCollected', width: 18 },
            { header: 'MoM Growth %', key: 'momGrowthPct', width: 14 },
            { header: 'AOV (₹)', key: 'aov', width: 13 },
            { header: 'COGS (₹)', key: 'cogs', width: 15 },
            { header: 'Gross Profit CM1 (₹)', key: 'grossProfitCm1', width: 19 },
            { header: 'CM1 Margin %', key: 'grossMarginPct', width: 14 },
            { header: 'Commissions Paid (₹)', key: 'commissionPayout', width: 19 },
            { header: 'Pre-Opex EBITDA (₹)', key: 'preOpexEbitda', width: 19 },
            { header: 'EBITDA Margin % (Ex-GST)', key: 'ebitdaMarginOnTaxablePct', width: 22 }
        ];
        addStyledHeader(wsMonthly, 'FF1E1B4B');
        for (const m of (report.monthly?.seriesAsc || [])) {
            wsMonthly.addRow({
                ...m,
                monthLabel: m.isCurrentMtd ? `${m.monthLabel} (MTD ${m.elapsedDaysInMonth}d)` : m.monthLabel,
                momGrowthPct: m.momGrowthPct !== null ? `${m.momGrowthPct}%` : '—',
                grossMarginPct: `${m.grossMarginPct}%`,
                ebitdaMarginOnTaxablePct: `${m.ebitdaMarginOnTaxablePct}%`
            });
        }

        // Sheet 4: Daily Sales & Run Rate
        const wsDaily = workbook.addWorksheet('Daily Sales & Run Rate');
        wsDaily.columns = [
            { header: 'Date', key: 'dateLabel', width: 16 },
            { header: 'Day', key: 'weekday', width: 8 },
            { header: 'Orders', key: 'orders', width: 10 },
            { header: 'Buyers', key: 'uniqueBuyers', width: 10 },
            { header: 'Activation', key: 'activationOrders', width: 12 },
            { header: 'Repurchase', key: 'repurchaseOrders', width: 12 },
            { header: 'Gross Sales (₹)', key: 'grossSales', width: 16 },
            { header: 'Taxable Ex-GST (₹)', key: 'taxableRevenue', width: 18 },
            { header: 'GST (₹)', key: 'totalGst', width: 13 },
            { header: 'Shipping (₹)', key: 'shippingCharged', width: 13 },
            { header: 'Net Collected (₹)', key: 'netAmount', width: 17 },
            { header: 'AOV (₹)', key: 'aov', width: 12 },
            { header: '7-Day Avg (₹)', key: 'ma7Revenue', width: 15 },
            { header: 'Est. COGS (₹)', key: 'estCogs', width: 14 },
            { header: 'Est. Payout (₹)', key: 'estCommission', width: 15 },
            { header: 'Est. Pre-Opex EBITDA (₹)', key: 'estPreOpexEbitda', width: 22 }
        ];
        addStyledHeader(wsDaily, 'FF064E3B');
        for (const d of (report.daily?.seriesDesc || [])) {
            wsDaily.addRow(d);
        }

        // Sheet 5: Shark Tank Investor & Unit Economics Summary
        const wsShark = workbook.addWorksheet('Shark Tank Metrics');
        wsShark.columns = [
            { header: 'Category', key: 'category', width: 24 },
            { header: 'Metric', key: 'metric', width: 38 },
            { header: 'Value', key: 'value', width: 24 },
            { header: 'Source / Formula Note', key: 'note', width: 48 }
        ];
        addStyledHeader(wsShark, 'FF312E81');
        const st = report.sharkTank || {};
        const rr = st.runRates || {};
        const pnl = st.pnl || {};
        const ue = st.unitEconomics || {};
        const ch = st.customerHealth || {};
        const sharkRows = [
            ['Scale & Run Rate', 'ARR (Annualized Revenue - Latest Full Month)', rr.arrGross || 0, `${rr.latestMonthLabel || 'Latest Month'} Collected × 12`],
            ['Scale & Run Rate', 'ARR Ex-GST (Taxable Run Rate)', rr.arrExGst || 0, `${rr.latestMonthLabel || 'Latest Month'} Taxable × 12`],
            ['Scale & Run Rate', 'Trailing 4-Week Annualized Run Rate', rr.arrFromRecent4Weeks || 0, 'Recent 4 Weeks Avg × 52'],
            ['Scale & Run Rate', 'CMGR (Compound Monthly Growth Rate %)', `${rr.cmgrPct || 0}%`, 'Completed full months in period'],
            ['Scale & Run Rate', 'Daily Run Rate (DRR)', rr.dailyRunRate || 0, `${rr.avgOrdersPerDay || 0} orders/active day`],
            ['P&L & EBITDA', 'Gross Merchandise Sales (Incl. GST + Shipping)', pnl.grossMerchandiseSales || 0, `${pnl.totalOrders || 0} invoices`],
            ['P&L & EBITDA', 'Net Revenue (Ex-GST Taxable)', pnl.netRevenueExGst || 0, 'After discounts & indirect taxes'],
            ['P&L & EBITDA', 'COGS (Product Cost)', pnl.cogs || 0, 'Verified from Avira Control Weekly Cost'],
            ['P&L & EBITDA', 'Gross Profit (CM1)', pnl.grossProfitCm1 || 0, `${pnl.grossMarginCm1Pct || 0}% of Ex-GST Revenue`],
            ['P&L & EBITDA', 'MLM Commission Payout (Net Paid)', pnl.netCommissionPaid || 0, `Gross ₹${pnl.grossCommission || 0} less TDS/Admin/Repurchase`],
            ['P&L & EBITDA', 'Pre-Opex Operating EBITDA (CM2)', pnl.preOpexEbitda || 0, `${pnl.ebitdaMarginOnExGstPct || 0}% Ex-GST / ${pnl.ebitdaMarginOnGrossPct || 0}% Gross`],
            ['Unit Economics', 'AOV (Incl. GST & Shipping)', ue.aovInclGst || 0, 'Per invoice average'],
            ['Unit Economics', 'Net Realized Revenue / Order (Ex-GST)', ue.netRevenueExGstPerOrder || 0, 'After GST'],
            ['Unit Economics', 'Product COGS / Order', ue.cogsPerOrder || 0, 'Average landing product cost'],
            ['Unit Economics', 'Gross Profit CM1 / Order', ue.cm1PerOrder || 0, `${ue.grossMarginCm1Pct || 0}% CM1 Margin`],
            ['Unit Economics', 'MLM Commission Payout / Order', ue.commissionPerOrder || 0, 'Channel payout per order'],
            ['Unit Economics', 'Pre-Opex EBITDA CM2 / Order', ue.cm2PreOpexEbitdaPerOrder || 0, 'Contribution before fixed rent/salary/ad spend'],
            ['Customer & Risk', 'Total Registered Members', ch.totalMembers || 0, `${ch.activeMembers || 0} Active (${ch.activeMemberPct || 0}%)`],
            ['Customer & Risk', 'Activation vs Repurchase Mix', `${ch.activationOrders || 0} / ${ch.repurchaseOrders || 0}`, `${ch.repeatOrderSharePct || 0}% Repurchase Order Share`],
            ['Customer & Risk', 'Delivery Completion / Reversal Rate', `${ch.deliverySuccessPct || 100}%`, `${ch.reversalRatePct || 0}% Reversal Rate`],
            ['Balance Sheet Risk', 'Member Wallet Liability', ch.walletLiability || 0, `Earning ₹${ch.earningWallet || 0} + Fund ₹${ch.fundWallet || 0}`]
        ];
        sharkRows.forEach(([category, metric, value, note]) => wsShark.addRow({ category, metric, value, note }));

        const safeFrom = (report.range?.from || 'start').replace(/[^0-9-]/g, '');
        const safeTo = (report.range?.to || 'latest').replace(/[^0-9-]/g, '');
        const filename = `Avira_Executive_Financial_Report_${safeFrom}_to_${safeTo}.xlsx`;

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        await workbook.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error('Weekly Report Export Error:', err);
        return res.status(500).json({ success: false, msg: err.message || 'Excel export failed' });
    }
});

// ==================== 📦 WAREHOUSE STOCK MANAGEMENT APIs ====================

router.get('/stock/overview', async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
        const overview = await stockManager.getStockOverview();
        return res.json({ success: true, ...overview });
    } catch (err) {
        console.error('Stock Overview Error:', err);
        return res.status(500).json({ success: false, msg: err.message || 'Failed to load stock overview' });
    }
});

router.post('/stock/sync-products', async (req, res) => {
    try {
        const importStock = Boolean(req.body?.importStock);
        const importCost = Boolean(req.body?.importCost);
        const result = await stockManager.syncProductsFromAviraGlobal({
            importStock,
            importCost,
            actor: req.session?.adminUser || 'admin'
        });
        const overview = await stockManager.getStockOverview();
        return res.json({ ...result, overview });
    } catch (err) {
        console.error('Stock Sync Avira Products Error:', err);
        return res.status(500).json({ success: false, msg: err.message || 'Product sync failed' });
    }
});

router.post('/stock/opening-bulk', async (req, res) => {
    try {
        const entries = Array.isArray(req.body?.entries) ? req.body.entries : [];
        if (entries.length === 0) {
            return res.status(400).json({ success: false, msg: 'No entries submitted.' });
        }
        const result = await stockManager.saveBulkOpeningStock(entries, req.session?.adminUser || 'admin');
        const overview = await stockManager.getStockOverview();
        return res.json({
            success: true,
            updatedCount: result.updatedCount,
            msg: `Saved ${result.updatedCount} opening stock entry/entries.`,
            overview
        });
    } catch (err) {
        console.error('Stock Opening Bulk Save Error:', err);
        return res.status(500).json({ success: false, msg: err.message || 'Failed to save opening stock' });
    }
});

router.post('/stock/movement', async (req, res) => {
    try {
        const { productId, movementType, qty, unitCost, supplierName, billNo, note } = req.body || {};
        const result = await stockManager.recordManualStockMovement({
            productId,
            movementType,
            qty,
            unitCost,
            supplierName,
            billNo,
            note,
            actor: req.session?.adminUser || 'admin'
        });
        const overview = await stockManager.getStockOverview();
        return res.json({
            success: true,
            newQty: result.newQty,
            msg: 'Stock movement recorded successfully.',
            overview
        });
    } catch (err) {
        console.error('Stock Movement Error:', err);
        return res.status(400).json({ success: false, msg: err.message || 'Failed to record stock movement' });
    }
});

router.post('/stock/resolve-return', async (req, res) => {
    try {
        const { orderNo, returnCondition, note } = req.body || {};
        if (!orderNo || !['GOOD', 'DAMAGED'].includes(String(returnCondition || '').toUpperCase())) {
            return res.status(400).json({ success: false, msg: 'Order number and condition (GOOD or DAMAGED) are required.' });
        }
        const result = await stockManager.syncStockForOrderStatusChange({
            orderNo,
            nextStatus: 'RETURNED',
            returnCondition: String(returnCondition).toUpperCase(),
            note: note || '',
            actor: req.session?.adminUser || 'admin'
        });
        const overview = await stockManager.getStockOverview();
        return res.json({
            success: true,
            result,
            msg: `Return stock processed for ${orderNo} (${returnCondition}).`,
            overview
        });
    } catch (err) {
        console.error('Stock Resolve Return Error:', err);
        return res.status(500).json({ success: false, msg: err.message || 'Failed to resolve returned order stock' });
    }
});

router.post('/stock/map-alias', async (req, res) => {
    try {
        const { stockProductId, aliasLabel } = req.body || {};
        const result = await stockManager.addOrderItemAliasToProduct(stockProductId, aliasLabel);
        const overview = await stockManager.getStockOverview();
        return res.json({
            success: true,
            msg: `Mapped "${aliasLabel}" → "${result.productName}".`,
            overview
        });
    } catch (err) {
        console.error('Stock Map Alias Error:', err);
        return res.status(400).json({ success: false, msg: err.message || 'Failed to map alias' });
    }
});

router.post('/stock/reset-all', async (req, res) => {
    try {
        const resetResult = await stockManager.resetAllStockToZero();
        const overview = await stockManager.getStockOverview();
        return res.json({
            ...resetResult,
            overview
        });
    } catch (err) {
        console.error('Stock Reset All Error:', err);
        return res.status(500).json({ success: false, msg: err.message || 'Failed to reset stock' });
    }
});

router.get('/stock/export', async (req, res) => {
    try {
        const overview = await stockManager.getStockOverview();
        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'AviraCare Stock Manager';
        workbook.created = new Date();

        const styleHead = (ws, color = 'FF0F172A') => {
            const r = ws.getRow(1);
            r.font = { bold: true, color: { argb: 'FFFFFFFF' } };
            r.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: color } };
        };

        const wsCatalog = workbook.addWorksheet('Live Stock Catalog');
        wsCatalog.columns = [
            { header: 'SKU', key: 'avg_sku', width: 20 },
            { header: 'Product Name', key: 'name', width: 34 },
            { header: 'Pack Size', key: 'pack_size', width: 18 },
            { header: 'Category', key: 'category', width: 18 },
            { header: 'Selling Price (₹)', key: 'selling_price', width: 16 },
            { header: 'Cost Rate (₹)', key: 'last_cost_price', width: 14 },
            { header: 'Opening Qty', key: 'opening_qty', width: 13 },
            { header: 'Physical Qty', key: 'current_qty', width: 13 },
            { header: 'MRP Value (₹)', key: 'mrp_value', width: 15 },
            { header: 'Cost Value (₹)', key: 'cost_value', width: 15 },
            { header: 'Reserved (Pending)', key: 'reserved_qty', width: 17 },
            { header: 'Available Free Qty', key: 'available_qty', width: 17 },
            { header: 'Low Alert Limit', key: 'low_stock_threshold', width: 14 },
            { header: 'Status', key: 'stock_status', width: 14 }
        ];
        styleHead(wsCatalog, 'FF064E3B');
        let expOpen = 0, expPhys = 0, expMrp = 0, expCost = 0, expRes = 0, expFree = 0;
        (overview.products || []).forEach(p => {
            wsCatalog.addRow({
                ...p,
                last_cost_price: p.last_cost_price !== null ? p.last_cost_price : '',
                mrp_value: p.mrp_value !== null && p.mrp_value !== undefined ? p.mrp_value : '',
                cost_value: p.cost_value !== null && p.cost_value !== undefined ? p.cost_value : ''
            });
            if (!p.is_combo) {
                expOpen += Number(p.opening_qty || 0);
                expPhys += Number(p.current_qty || 0);
                expMrp += Number(p.mrp_value || 0);
                expCost += Number(p.cost_value || 0);
                expRes += Number(p.reserved_qty || 0);
                expFree += Number(p.available_qty || 0);
            }
        });
        const totalRow = wsCatalog.addRow({
            name: 'TOTAL',
            opening_qty: expOpen,
            current_qty: expPhys,
            mrp_value: Math.round((expMrp + Number.EPSILON) * 100) / 100,
            cost_value: Math.round((expCost + Number.EPSILON) * 100) / 100,
            reserved_qty: expRes,
            available_qty: expFree
        });
        totalRow.font = { bold: true };

        const wsPick = workbook.addWorksheet('Dispatch Picking List');
        wsPick.columns = [
            { header: 'SKU', key: 'avg_sku', width: 20 },
            { header: 'Product Name', key: 'name', width: 34 },
            { header: 'Pending Orders', key: 'pending_orders_count', width: 15 },
            { header: 'Required Qty', key: 'reserved_qty', width: 15 },
            { header: 'Physical Stock', key: 'current_qty', width: 15 },
            { header: 'Balance After Dispatch', key: 'available_qty', width: 20 }
        ];
        styleHead(wsPick, 'FF1E3A8A');
        (overview.pickingList || []).forEach(p => wsPick.addRow(p));

        const wsLedger = workbook.addWorksheet('Stock Movement Ledger');
        wsLedger.columns = [
            { header: 'Date / Time', key: 'created_at', width: 22 },
            { header: 'SKU', key: 'avg_sku', width: 18 },
            { header: 'Product Name', key: 'product_name', width: 30 },
            { header: 'Movement Type', key: 'movement_type', width: 18 },
            { header: 'Qty (+/-)', key: 'qty_delta', width: 12 },
            { header: 'Damaged Qty', key: 'damaged_qty', width: 13 },
            { header: 'Balance After', key: 'balance_after', width: 14 },
            { header: 'Unit Cost (₹)', key: 'unit_cost', width: 13 },
            { header: 'Order / Bill No', key: 'ref_no', width: 20 },
            { header: 'Supplier', key: 'supplier_name', width: 22 },
            { header: 'Note', key: 'note', width: 36 }
        ];
        styleHead(wsLedger, 'FF1E293B');
        (overview.recentLedger || []).forEach(l => wsLedger.addRow({
            ...l,
            created_at: l.created_at ? new Date(l.created_at).toLocaleString('en-IN') : '',
            ref_no: l.order_no || l.bill_no || ''
        }));

        const todayTag = new Date().toISOString().slice(0, 10);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="Avira_Warehouse_Stock_${todayTag}.xlsx"`);
        await workbook.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error('Stock Excel Export Error:', err);
        return res.status(500).json({ success: false, msg: err.message || 'Stock export failed' });
    }
});

module.exports = router;

