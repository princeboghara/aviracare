const db = require('../db');
const { resolveOrderItemsList } = require('./stock_manager');

/**
 * 📊 Avira Care Executive Dashboard Analytics Service
 * Ultra-fast cached analytics engine.
 * Computes daily dispatch stats, state distribution, top-selling products, and consignment summaries.
 */

let cachedAnalytics = null;
let cacheTimestamp = 0;
const CACHE_TTL_MS = 45 * 1000; // 45 seconds memory cache for lightning-fast loads

const MONTH_INDEX = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
};

function parseOrderDateUtcDayMs(dateStr) {
    const raw = String(dateStr || '').trim();
    if (!raw) return null;
    const m = raw.match(/^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})$/);
    if (m) {
        const mo = MONTH_INDEX[m[2].toLowerCase()];
        if (mo !== undefined) {
            return Date.UTC(parseInt(m[3], 10), mo, parseInt(m[1], 10));
        }
    }
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) {
        const d = new Date(parsed + (5.5 * 60 * 60 * 1000));
        return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    }
    return null;
}

function emptyProductSellingSummary() {
    const emptyPeriod = (label) => ({
        label,
        ordersCount: 0,
        totalUnits: 0,
        totalRevenue: 0,
        distinctProducts: 0,
        top3SharePct: 0,
        topProduct: null,
        products: []
    });
    return {
        periods: {
            all: emptyPeriod('All Orders'),
            '30d': emptyPeriod('Last 30 Days'),
            '7d': emptyPeriod('Last 7 Days')
        }
    };
}

function computeProductSellingStats(ordersRows = [], stockProductsRows = []) {
    if (!ordersRows.length || !stockProductsRows.length) {
        return emptyProductSellingSummary();
    }

    const nowIst = new Date(Date.now() + (5.5 * 60 * 60 * 1000));
    const todayUtcMs = Date.UTC(nowIst.getUTCFullYear(), nowIst.getUTCMonth(), nowIst.getUTCDate());
    const cutoff30dMs = todayUtcMs - (29 * 86400000);
    const cutoff7dMs = todayUtcMs - (6 * 86400000);

    const prodMetaById = new Map();
    for (const p of stockProductsRows) {
        prodMetaById.set(Number(p.id), {
            id: Number(p.id),
            name: String(p.name || ''),
            category: String(p.category || 'General'),
            sellingPrice: Math.round(Number(p.selling_price || 0) * 100) / 100,
            currentQty: Number(p.current_qty || 0)
        });
    }

    const createBucket = (label) => ({ label, ordersCount: 0, totalUnits: 0, totalRevenue: 0, map: new Map() });
    const buckets = {
        all: createBucket('All Orders'),
        '30d': createBucket('Last 30 Days'),
        '7d': createBucket('Last 7 Days')
    };

    for (const order of ordersRows) {
        const status = String(order.dispatch_status || 'PENDING').toUpperCase();
        if (status === 'RETURNED') continue;

        const { resolved } = resolveOrderItemsList(order.items_json, stockProductsRows);
        if (!resolved || resolved.length === 0) continue;

        const dayMs = parseOrderDateUtcDayMs(order.order_date);
        const activeBuckets = [buckets.all];
        if (dayMs !== null && dayMs >= cutoff30dMs) activeBuckets.push(buckets['30d']);
        if (dayMs !== null && dayMs >= cutoff7dMs) activeBuckets.push(buckets['7d']);

        for (const b of activeBuckets) {
            b.ordersCount += 1;
        }

        const seenProdInOrder = new Set();
        for (const item of resolved) {
            const prodId = Number(item.stock_product_id);
            const qty = Math.max(0, Number(item.qty || 0));
            if (!prodId || qty <= 0) continue;

            const meta = prodMetaById.get(prodId) || {
                id: prodId,
                name: String(item.name || ''),
                category: 'General',
                sellingPrice: 0,
                currentQty: 0
            };
            const isFirstForOrder = !seenProdInOrder.has(prodId);
            seenProdInOrder.add(prodId);
            const itemRevenue = Math.round(meta.sellingPrice * qty);

            for (const b of activeBuckets) {
                b.totalUnits += qty;
                b.totalRevenue += itemRevenue;
                let entry = b.map.get(prodId);
                if (!entry) {
                    entry = {
                        id: meta.id,
                        name: meta.name,
                        category: meta.category,
                        sellingPrice: meta.sellingPrice,
                        currentQty: meta.currentQty,
                        units: 0,
                        ordersCount: 0,
                        revenue: 0
                    };
                    b.map.set(prodId, entry);
                }
                entry.units += qty;
                entry.revenue += itemRevenue;
                if (isFirstForOrder) entry.ordersCount += 1;
            }
        }
    }

    const periods = {};
    for (const [key, b] of Object.entries(buckets)) {
        const totalUnits = b.totalUnits;
        const ranked = Array.from(b.map.values())
            .sort((a, c) => (c.units - a.units) || (c.ordersCount - a.ordersCount) || (c.revenue - a.revenue))
            .map((p, idx) => ({
                ...p,
                rank: idx + 1,
                sharePct: totalUnits > 0 ? Number(((p.units / totalUnits) * 100).toFixed(1)) : 0
            }));
        const top3SharePct = Number(
            ranked.slice(0, 3).reduce((acc, p) => acc + p.sharePct, 0).toFixed(1)
        );
        periods[key] = {
            label: b.label,
            ordersCount: b.ordersCount,
            totalUnits,
            totalRevenue: Math.round(b.totalRevenue),
            distinctProducts: ranked.length,
            top3SharePct,
            topProduct: ranked[0] || null,
            products: ranked.slice(0, 25)
        };
    }

    return { periods };
}

async function getDashboardAnalytics(forceRefresh = false) {
    const nowMs = Date.now();
    if (!forceRefresh && cachedAnalytics && (nowMs - cacheTimestamp < CACHE_TTL_MS)) {
        return cachedAnalytics;
    }

    try {
        // Reuse a single pooled Supabase Session client instead of opening multiple concurrent connections
        let consignmentsRes, statesRes, totalsRes;
        let stockProductsRows = [];
        let ordersItemsRows = [];

        const client = await db.connectWithRetry();
        try {
            consignmentsRes = await client.query(`
                SELECT 
                    c.id,
                    c.consignment_no,
                    c.title,
                    c.dispatch_date,
                    c.created_at,
                    COUNT(cp.id) as parcels_count
                FROM consignments c
                LEFT JOIN consignment_parcels cp ON cp.consignment_id = c.id
                GROUP BY c.id, c.consignment_no, c.title, c.dispatch_date, c.created_at
                ORDER BY c.created_at DESC
                LIMIT 15
            `);
            statesRes = await client.query(`
                SELECT 
                    UPPER(TRIM(COALESCE(cp.state, pin.state))) as state_name,
                    COUNT(*) as count
                FROM consignment_parcels cp
                LEFT JOIN pincodes pin ON pin.pincode = cp.pincode
                WHERE COALESCE(cp.state, pin.state) IS NOT NULL AND TRIM(COALESCE(cp.state, pin.state)) != ''
                GROUP BY UPPER(TRIM(COALESCE(cp.state, pin.state)))
                ORDER BY count DESC
                LIMIT 15
            `);
            totalsRes = await client.query(`
                SELECT 
                    (SELECT COUNT(*) FROM consignment_parcels) as total_dispatched,
                    (SELECT COUNT(*) FROM consignments) as total_consignments,
                    (SELECT COUNT(*) FROM orders_master) as total_orders,
                    (SELECT COUNT(*) FROM orders_master WHERE UPPER(tracking_no) LIKE '%SHOP%') as total_shop_pickup,
                    (SELECT COUNT(*) FROM customers) as total_customers
            `);
            try {
                const stockRes = await client.query(`
                    SELECT id, name, category, pack_size, selling_price, pv, current_qty, aliases_json, is_combo, combo_items_json
                    FROM stock_products
                    WHERE is_active = TRUE
                `);
                stockProductsRows = stockRes.rows || [];
                const ordRes = await client.query(`
                    SELECT id, order_date, dispatch_status, items_json
                    FROM orders_master
                `);
                ordersItemsRows = ordRes.rows || [];
            } catch (prodErr) {
                console.warn("⚠️ Product Selling Analytics Skipped:", prodErr.message);
            }
        } finally {
            client.release();
        }

        // Reference dates for Today and Yesterday in 'DD Mon YYYY' format
        const now = new Date();
        const todayStr = now.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
        
        const yesterdayDate = new Date(now);
        yesterdayDate.setDate(now.getDate() - 1);
        const yesterdayStr = yesterdayDate.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

        let todayCount = 0;
        let yesterdayCount = 0;
        const timelineMap = new Map();

        consignmentsRes.rows.forEach(row => {
            const dStr = (row.dispatch_date || '').trim();
            const count = parseInt(row.parcels_count || '0', 10);

            // Compare formatted date string
            if (dStr.toLowerCase() === todayStr.toLowerCase()) {
                todayCount += count;
            } else if (dStr.toLowerCase() === yesterdayStr.toLowerCase()) {
                yesterdayCount += count;
            }

            if (timelineMap.has(dStr)) {
                const existing = timelineMap.get(dStr);
                existing.count += count;
                if (row.consignment_no && !existing.consignments.includes(row.consignment_no)) {
                    existing.consignments.push(row.consignment_no);
                }
            } else {
                timelineMap.set(dStr, {
                    date: dStr,
                    createdDate: row.created_at,
                    count: count,
                    consignments: row.consignment_no ? [row.consignment_no] : []
                });
            }
        });

        // Sort Daily Trend chronologically
        const dailyTrend = Array.from(timelineMap.values()).sort((a, b) => {
            const timeA = new Date(a.date).getTime() || new Date(a.createdDate).getTime() || 0;
            const timeB = new Date(b.date).getTime() || new Date(b.createdDate).getTime() || 0;
            return timeA - timeB;
        });

        const totalDispatched = parseInt(totalsRes.rows[0].total_dispatched || '0', 10);
        const totalConsignments = parseInt(totalsRes.rows[0].total_consignments || '0', 10);
        const totalOrders = parseInt(totalsRes.rows[0].total_orders || '0', 10);
        const totalShopPickup = parseInt(totalsRes.rows[0].total_shop_pickup || '0', 10);
        const totalCustomers = parseInt(totalsRes.rows[0].total_customers || '0', 10);

        const stateDistribution = statesRes.rows.map(r => {
            const cnt = parseInt(r.count, 10);
            const pct = totalDispatched > 0 ? ((cnt / totalDispatched) * 100).toFixed(1) : '0';
            return {
                state: r.state_name,
                count: cnt,
                percentage: parseFloat(pct)
            };
        });

        const recentConsignments = consignmentsRes.rows.slice(0, 5).map(c => ({
            id: c.id,
            consignment_no: c.consignment_no,
            title: c.title,
            dispatch_date: c.dispatch_date,
            parcels_count: parseInt(c.parcels_count || '0', 10)
        }));

        const productSelling = computeProductSellingStats(ordersItemsRows, stockProductsRows);

        const result = {
            success: true,
            today: {
                dateStr: todayStr,
                count: todayCount
            },
            yesterday: {
                dateStr: yesterdayStr,
                count: yesterdayCount
            },
            totals: {
                totalDispatched,
                totalConsignments,
                totalOrders,
                totalShopPickup,
                totalCustomers,
                totalStates: stateDistribution.length
            },
            dailyTrend,
            stateDistribution,
            recentConsignments,
            productSelling
        };

        cachedAnalytics = result;
        cacheTimestamp = nowMs;
        return result;
    } catch (err) {
        console.error("Dashboard Analytics Error:", err);
        if (cachedAnalytics) return cachedAnalytics;
        return {
            success: false,
            error: err.message,
            today: { dateStr: '', count: 0 },
            yesterday: { dateStr: '', count: 0 },
            totals: { totalDispatched: 0, totalConsignments: 0, totalOrders: 0, totalShopPickup: 0, totalCustomers: 0, totalStates: 0 },
            dailyTrend: [],
            stateDistribution: [],
            recentConsignments: [],
            productSelling: emptyProductSellingSummary()
        };
    }
}

function invalidateAnalyticsCache() {
    cachedAnalytics = null;
    cacheTimestamp = 0;
}

module.exports = {
    getDashboardAnalytics,
    invalidateAnalyticsCache
};
