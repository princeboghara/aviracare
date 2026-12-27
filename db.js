require('./config/dns_resilience');
const { Pool } = require('pg');
require('dotenv').config();

const isServerless = Boolean(process.env.VERCEL);

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: parseInt(process.env.DB_POOL_MAX || (isServerless ? '2' : '4'), 10),
    min: 0,
    idleTimeoutMillis: isServerless ? 5000 : 12000,
    connectionTimeoutMillis: 25000,
    keepAlive: !isServerless
});

// 🛡️ Prevent crashes on unexpected idle connection loss
pool.on('error', (err) => {
    console.error('⚠️ PostgreSQL Pool Unexpected Client Error:', err.message);
});

// Non-blocking initial connection probe (skip on Serverless cold starts)
if (process.env.DATABASE_URL && !isServerless) {
    pool.connect((err, client, release) => {
        if (err) {
            console.error('⚠️ Initial PostgreSQL probe warning:', err.message);
            return;
        }
        console.log('✅ PostgreSQL Connected (Pool Active)');
        if (release) release();
    });
}

// ⚡ Automatic Index Initialization for Lightning Fast Performance Under Load
async function initIndexes() {
    const indexes = [
        `CREATE INDEX IF NOT EXISTS idx_main_db_member_id_upper ON main_database ((UPPER(member_id)));`,
        `CREATE INDEX IF NOT EXISTS idx_main_db_name_upper ON main_database ((UPPER(name)));`,
        `CREATE INDEX IF NOT EXISTS idx_main_db_tracking ON main_database ((UPPER(tracking)));`,
        `CREATE INDEX IF NOT EXISTS idx_main_db_sr_no ON main_database (sr_no DESC);`,
        `ALTER TABLE main_database ADD COLUMN IF NOT EXISTS pincode VARCHAR(20);`,
        `CREATE INDEX IF NOT EXISTS idx_main_db_pincode ON main_database (pincode);`,
        `CREATE INDEX IF NOT EXISTS idx_pending_entries_tracking_upper ON pending_entries ((UPPER(tracking)));`,
        `CREATE INDEX IF NOT EXISTS idx_orders_master_member_id ON orders_master ((UPPER(member_id)));`,
        `CREATE INDEX IF NOT EXISTS idx_orders_master_name ON orders_master (name);`,
        `CREATE INDEX IF NOT EXISTS idx_query_tickets_member_id ON query_tickets ((UPPER(member_id)));`,
        `CREATE INDEX IF NOT EXISTS idx_query_tickets_status ON query_tickets (status);`,
        `CREATE INDEX IF NOT EXISTS idx_content_pdf_category ON content_pdf (category);`,
        `CREATE INDEX IF NOT EXISTS idx_pincodes_pincode ON pincodes (pincode);`,
        `CREATE INDEX IF NOT EXISTS idx_avira_products_category ON avira_products (category);`,
        `CREATE TABLE IF NOT EXISTS order_trackings (
            order_no VARCHAR(100) PRIMARY KEY,
            tracking_no VARCHAR(100) NOT NULL DEFAULT '',
            member_id VARCHAR(100),
            delivery_status VARCHAR(50) DEFAULT 'Pending',
            destination VARCHAR(100),
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        `CREATE INDEX IF NOT EXISTS idx_order_trackings_tracking ON order_trackings (tracking_no);`,
        `CREATE INDEX IF NOT EXISTS idx_order_trackings_member ON order_trackings (member_id);`,
        `CREATE INDEX IF NOT EXISTS idx_consignment_parcels_order_no ON consignment_parcels (order_no);`,
        `CREATE INDEX IF NOT EXISTS idx_consignment_parcels_state ON consignment_parcels ((UPPER(state)));`,
        // Version 2 Additive Columns on orders_master (single fast ALTER TABLE, non-breaking for v1)
        `ALTER TABLE orders_master
            ADD COLUMN IF NOT EXISTS avg_order_id VARCHAR(30),
            ADD COLUMN IF NOT EXISTS invoice_no VARCHAR(50),
            ADD COLUMN IF NOT EXISTS order_type VARCHAR(50),
            ADD COLUMN IF NOT EXISTS avg_payment_status VARCHAR(50),
            ADD COLUMN IF NOT EXISTS avg_status VARCHAR(50),
            ADD COLUMN IF NOT EXISTS dispatch_status VARCHAR(30),
            ADD COLUMN IF NOT EXISTS mobile VARCHAR(30),
            ADD COLUMN IF NOT EXISTS pincode VARCHAR(20),
            ADD COLUMN IF NOT EXISTS address TEXT,
            ADD COLUMN IF NOT EXISTS city VARCHAR(120),
            ADD COLUMN IF NOT EXISTS state VARCHAR(120),
            ADD COLUMN IF NOT EXISTS items_json JSONB,
            ADD COLUMN IF NOT EXISTS details_synced_at TIMESTAMP,
            ADD COLUMN IF NOT EXISTS returned_at TIMESTAMP,
            ADD COLUMN IF NOT EXISTS redispatched_at TIMESTAMP,
            ADD COLUMN IF NOT EXISTS status_note TEXT,
            ADD COLUMN IF NOT EXISTS with_order_no VARCHAR(100),
            ADD COLUMN IF NOT EXISTS tracking_history JSONB DEFAULT '[]'::jsonb,
            ADD COLUMN IF NOT EXISTS india_post_status VARCHAR(80),
            ADD COLUMN IF NOT EXISTS india_post_event TEXT,
            ADD COLUMN IF NOT EXISTS india_post_destination VARCHAR(150),
            ADD COLUMN IF NOT EXISTS india_post_booked_date VARCHAR(40),
            ADD COLUMN IF NOT EXISTS india_post_delivery_date VARCHAR(40),
            ADD COLUMN IF NOT EXISTS india_post_synced_at TIMESTAMP;`,
        `CREATE INDEX IF NOT EXISTS idx_orders_master_dispatch_status ON orders_master (dispatch_status);`,
        `CREATE INDEX IF NOT EXISTS idx_orders_master_avg_order_id ON orders_master (avg_order_id);`,
        `CREATE INDEX IF NOT EXISTS idx_orders_master_pincode ON orders_master (pincode);`,
        `CREATE INDEX IF NOT EXISTS idx_orders_master_with_order_no ON orders_master (with_order_no);`,
        `CREATE INDEX IF NOT EXISTS idx_orders_master_order_no_upper_trim ON orders_master ((UPPER(TRIM(order_no))));`,
        `CREATE INDEX IF NOT EXISTS idx_consignment_parcels_order_no_upper_trim ON consignment_parcels ((UPPER(TRIM(order_no))));`,
        `CREATE INDEX IF NOT EXISTS idx_pincodes_pincode_trim ON pincodes ((TRIM(pincode)), id);`,
        // One-time backfill for existing orders where dispatch_status is NULL
        `UPDATE orders_master om
         SET dispatch_status = CASE
             WHEN UPPER(COALESCE(
                 NULLIF(NULLIF(UPPER(TRIM(om.tracking_no)), ''), 'PENDING'),
                 (SELECT NULLIF(NULLIF(UPPER(TRIM(ot.tracking_no)), ''), 'PENDING') FROM order_trackings ot WHERE ot.order_no = om.order_no LIMIT 1),
                 (SELECT NULLIF(NULLIF(UPPER(TRIM(cp.tracking)), ''), 'PENDING') FROM consignment_parcels cp WHERE cp.order_no = om.order_no ORDER BY cp.id DESC LIMIT 1),
                 (SELECT NULLIF(NULLIF(UPPER(TRIM(mb.tracking)), ''), 'PENDING') FROM main_database mb WHERE mb.order_no = om.order_no ORDER BY mb.sr_no DESC LIMIT 1),
                 ''
             )) LIKE '%SHOP%' THEN 'SHOPPY'
             WHEN COALESCE(
                 NULLIF(NULLIF(UPPER(TRIM(om.tracking_no)), ''), 'PENDING'),
                 (SELECT NULLIF(NULLIF(UPPER(TRIM(ot.tracking_no)), ''), 'PENDING') FROM order_trackings ot WHERE ot.order_no = om.order_no LIMIT 1),
                 (SELECT NULLIF(NULLIF(UPPER(TRIM(cp.tracking)), ''), 'PENDING') FROM consignment_parcels cp WHERE cp.order_no = om.order_no ORDER BY cp.id DESC LIMIT 1),
                 (SELECT NULLIF(NULLIF(UPPER(TRIM(mb.tracking)), ''), 'PENDING') FROM main_database mb WHERE mb.order_no = om.order_no ORDER BY mb.sr_no DESC LIMIT 1)
             ) IS NOT NULL THEN 'DISPATCHED'
             ELSE 'PENDING'
         END
         WHERE om.dispatch_status IS NULL;`,
        // Migrate Version 1 Shoppy orders (SHOP PICKUP / SHOPPEE) into dedicated SHOPPY section
        `UPDATE orders_master om
         SET dispatch_status = 'SHOPPY'
         WHERE COALESCE(UPPER(TRIM(om.dispatch_status)), 'DISPATCHED') IN ('DISPATCHED', 'PENDING')
           AND UPPER(COALESCE(
               NULLIF(TRIM(om.tracking_no), ''),
               (SELECT NULLIF(TRIM(ot.tracking_no), '') FROM order_trackings ot WHERE ot.order_no = om.order_no LIMIT 1),
               (SELECT NULLIF(TRIM(cp.tracking), '') FROM consignment_parcels cp WHERE cp.order_no = om.order_no ORDER BY cp.id DESC LIMIT 1),
               (SELECT NULLIF(TRIM(mb.tracking), '') FROM main_database mb WHERE mb.order_no = om.order_no ORDER BY mb.sr_no DESC LIMIT 1),
               ''
           )) LIKE '%SHOP%';`,
        `ALTER TABLE orders_master ALTER COLUMN dispatch_status SET DEFAULT 'PENDING';`,
        // Avira Weekly Business & Profit Report cached snapshots
        `CREATE TABLE IF NOT EXISTS weekly_report_weeks (
            week_key VARCHAR(40) PRIMARY KEY,
            week_start DATE,
            week_end DATE,
            date_label VARCHAR(60) NOT NULL DEFAULT '',
            total_business NUMERIC(14,2) NOT NULL DEFAULT 0,
            total_income NUMERIC(14,2) NOT NULL DEFAULT 0,
            total_cost NUMERIC(14,2) NOT NULL DEFAULT 0,
            gst NUMERIC(14,2) NOT NULL DEFAULT 0,
            shipping_charge NUMERIC(14,2) NOT NULL DEFAULT 0,
            net_profit NUMERIC(14,2) NOT NULL DEFAULT 0,
            incomes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
            synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        `CREATE INDEX IF NOT EXISTS idx_weekly_report_weeks_dates ON weekly_report_weeks (week_start DESC, week_end DESC);`,
        `CREATE TABLE IF NOT EXISTS executive_analytics_snapshots (
            cache_key VARCHAR(80) PRIMARY KEY,
            payload_json JSONB NOT NULL,
            synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        // Version 2.1 Stock & Warehouse Inventory Tables (separate from parcel barcode_stock)
        `CREATE TABLE IF NOT EXISTS stock_products (
            id SERIAL PRIMARY KEY,
            avg_sku VARCHAR(80) UNIQUE NOT NULL,
            name VARCHAR(255) NOT NULL,
            category VARCHAR(120) NOT NULL DEFAULT '',
            pack_size VARCHAR(120) NOT NULL DEFAULT '',
            selling_price NUMERIC(12,2) NOT NULL DEFAULT 0,
            pv NUMERIC(12,2) NOT NULL DEFAULT 0,
            last_cost_price NUMERIC(12,2) DEFAULT NULL,
            opening_qty NUMERIC(12,2) NOT NULL DEFAULT 0,
            current_qty NUMERIC(12,2) NOT NULL DEFAULT 0,
            low_stock_threshold INTEGER NOT NULL DEFAULT 10,
            aliases_json JSONB NOT NULL DEFAULT '[]'::jsonb,
            is_combo BOOLEAN NOT NULL DEFAULT FALSE,
            combo_items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
            is_active BOOLEAN NOT NULL DEFAULT TRUE,
            synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        `CREATE INDEX IF NOT EXISTS idx_stock_products_name ON stock_products ((UPPER(name)));`,
        `ALTER TABLE stock_products ADD COLUMN IF NOT EXISTS is_combo BOOLEAN NOT NULL DEFAULT FALSE, ADD COLUMN IF NOT EXISTS combo_items_json JSONB NOT NULL DEFAULT '[]'::jsonb;`,
        `CREATE TABLE IF NOT EXISTS stock_ledger (
            id SERIAL PRIMARY KEY,
            stock_product_id INTEGER NOT NULL REFERENCES stock_products(id) ON DELETE CASCADE,
            movement_type VARCHAR(40) NOT NULL,
            qty_delta NUMERIC(12,2) NOT NULL DEFAULT 0,
            damaged_qty NUMERIC(12,2) NOT NULL DEFAULT 0,
            balance_after NUMERIC(12,2) NOT NULL DEFAULT 0,
            unit_cost NUMERIC(12,2) DEFAULT NULL,
            supplier_name VARCHAR(200) NOT NULL DEFAULT '',
            bill_no VARCHAR(100) NOT NULL DEFAULT '',
            order_no VARCHAR(100) NOT NULL DEFAULT '',
            order_item_label VARCHAR(255) NOT NULL DEFAULT '',
            note TEXT NOT NULL DEFAULT '',
            created_by VARCHAR(100) NOT NULL DEFAULT 'admin',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        `CREATE INDEX IF NOT EXISTS idx_stock_ledger_product_id ON stock_ledger (stock_product_id, id DESC);`,
        `CREATE INDEX IF NOT EXISTS idx_stock_ledger_order_no ON stock_ledger (order_no);`,
        `CREATE TABLE IF NOT EXISTS stock_order_deductions (
            order_no VARCHAR(100) PRIMARY KEY,
            deducted_status VARCHAR(40) NOT NULL,
            return_condition VARCHAR(30) NOT NULL DEFAULT '',
            items_resolved_json JSONB NOT NULL DEFAULT '[]'::jsonb,
            unmatched_items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        `CREATE TABLE IF NOT EXISTS stock_settings (
            key VARCHAR(80) PRIMARY KEY,
            value TEXT NOT NULL DEFAULT '',
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );`,
        `CREATE TABLE IF NOT EXISTS article_return_notifications (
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
        );`,
        `CREATE INDEX IF NOT EXISTS idx_article_return_notif_unread ON article_return_notifications (is_read, detected_at DESC);`
    ];

    try {
        for (const sql of indexes) {
            await pool.query(sql);
        }
        console.log('🚀 Database Indexes Verified & Optimized Successfully!');
    } catch (err) {
        console.warn('⚠️ Database indexing notice:', err.message);
    }
}

let ordersV2SchemaPromise = null;
function ensureOrdersV2Schema() {
    if (!ordersV2SchemaPromise) {
        ordersV2SchemaPromise = (async () => {
            const check = await queryWithRetry(`
                SELECT COUNT(*)::int AS cnt
                FROM information_schema.columns
                WHERE table_name = 'orders_master'
                  AND column_name IN ('dispatch_status', 'items_json', 'with_order_no', 'tracking_history', 'avg_order_id', 'india_post_status')
            `);
            if ((check.rows[0]?.cnt || 0) >= 6) {
                return true;
            }
            return initIndexes();
        })().catch((err) => {
            ordersV2SchemaPromise = null;
            throw err;
        });
    }
    return ordersV2SchemaPromise;
}

function isTransientDbError(err) {
    const msg = String(err?.message || '');
    const code = String(err?.code || '');
    const isPoolExhausted = code === 'XX000' || msg.includes('EMAXCONNSESSION') || msg.includes('max clients reached');
    const isNetErr = code === 'ERR_INVALID_IP_ADDRESS' || code === 'EAI_AGAIN' || code === 'ENOTFOUND' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || msg.includes('Connection terminated') || msg.includes('Client has encountered a connection error');
    return { isTransient: isPoolExhausted || isNetErr, isPoolExhausted };
}

/**
 * Acquires a pool client with bounded backoff retry on Supabase session pooler saturation (EMAXCONNSESSION) or transient network errors.
 */
async function connectWithRetry(attempt = 0) {
    try {
        return await pool.connect();
    } catch (err) {
        const { isTransient, isPoolExhausted } = isTransientDbError(err);
        if (!isTransient || attempt >= 3) throw err;
        const delayMs = isPoolExhausted ? (attempt + 1) * 350 : 250;
        await new Promise(r => setTimeout(r, delayMs));
        return connectWithRetry(attempt + 1);
    }
}

/**
 * Executes a pool query with automatic bounded retry on Supabase pooler limits and transient DNS/connection hiccups.
 */
async function queryWithRetry(text, params, attempt = 0) {
    try {
        return await pool.query(text, params);
    } catch (err) {
        const { isTransient, isPoolExhausted } = isTransientDbError(err);
        if (!isTransient || attempt >= 3) throw err;
        const delayMs = isPoolExhausted ? (attempt + 1) * 350 : 250;
        await new Promise(r => setTimeout(r, delayMs));
        return queryWithRetry(text, params, attempt + 1);
    }
}

/**
 * Fetches all orders from orders_master joined with resolved tracking, consignment,
 * dispatch_status, and v2 enrichment details (items, mobile, pincode).
 */
async function getOrdersMasterWithTracking() {
    await ensureOrdersV2Schema();
    return await queryWithRetry(`
        WITH latest_cp AS (
            SELECT DISTINCT ON (order_no)
                order_no, tracking, consignment_id, mobile, pincode, city, state, address
            FROM consignment_parcels
            WHERE order_no IS NOT NULL AND order_no != ''
            ORDER BY order_no, id DESC
        ),
        latest_cp_by_trk AS (
            SELECT DISTINCT ON (tracking)
                tracking, order_no, consignment_id
            FROM consignment_parcels
            WHERE tracking IS NOT NULL AND tracking != ''
            ORDER BY tracking, id DESC
        ),
        latest_mb AS (
            SELECT DISTINCT ON (order_no)
                order_no, tracking, consignment_id, pincode
            FROM main_database
            WHERE order_no IS NOT NULL AND order_no != ''
            ORDER BY order_no, sr_no DESC
        ),
        latest_mb_by_trk AS (
            SELECT DISTINCT ON (tracking)
                tracking, order_no, consignment_id
            FROM main_database
            WHERE tracking IS NOT NULL AND tracking != ''
            ORDER BY tracking, sr_no DESC
        )
        SELECT * FROM (
            SELECT DISTINCT ON (om.id)
                om.*,
                COALESCE(
                    NULLIF(om.tracking_no, ''),
                    NULLIF(ot.tracking_no, ''),
                    NULLIF(cp.tracking, ''),
                    NULLIF(mb.tracking, ''),
                    ''
                ) as tracking_no,
                COALESCE(
                    NULLIF(UPPER(TRIM(om.dispatch_status)), ''),
                    CASE
                        WHEN UPPER(COALESCE(NULLIF(om.tracking_no, ''), NULLIF(ot.tracking_no, ''), NULLIF(cp.tracking, ''), NULLIF(mb.tracking, ''), '')) LIKE '%SHOP%'
                        THEN 'SHOPPY'
                        WHEN COALESCE(NULLIF(om.tracking_no, ''), NULLIF(ot.tracking_no, ''), NULLIF(cp.tracking, ''), NULLIF(mb.tracking, ''), '') != ''
                        THEN 'DISPATCHED'
                        ELSE 'PENDING'
                    END
                ) as dispatch_status,
                COALESCE(NULLIF(TRIM(om.mobile), ''), NULLIF(TRIM(cp.mobile), ''), NULLIF(TRIM(cust.mobile), ''), '') as mobile,
                COALESCE(NULLIF(TRIM(om.pincode), ''), NULLIF(TRIM(cp.pincode), ''), NULLIF(TRIM(mb.pincode), ''), '') as pincode,
                COALESCE(NULLIF(TRIM(om.city), ''), NULLIF(TRIM(cp.city), ''), '') as city,
                COALESCE(NULLIF(TRIM(om.state), ''), NULLIF(TRIM(cp.state), ''), '') as state,
                COALESCE(NULLIF(TRIM(om.address), ''), NULLIF(TRIM(cp.address), ''), '') as address,
                COALESCE(c.consignment_no, '') as consignment_no,
                COALESCE(c.title, '') as consignment_title,
                COALESCE(c.dispatch_date, '') as dispatch_date,
                c.id as consignment_id
            FROM orders_master om
            LEFT JOIN customers cust ON (om.member_id IS NOT NULL AND om.member_id != '' AND UPPER(cust.member_id) = UPPER(om.member_id))
            LEFT JOIN order_trackings ot ON (ot.order_no = om.order_no AND ot.tracking_no IS NOT NULL AND ot.tracking_no != '')
            LEFT JOIN latest_cp cp ON (cp.order_no = om.order_no AND om.order_no != '')
            LEFT JOIN latest_cp_by_trk cp_trk ON (
                (cp_trk.tracking = om.tracking_no AND om.tracking_no != '' AND om.tracking_no != 'SHOP PICKUP')
                OR (om.tracking_no LIKE 'WITH%' AND cp_trk.tracking = (regexp_match(om.tracking_no, '\\(([A-Z0-9]+)\\)'))[1])
            )
            LEFT JOIN latest_mb mb ON (mb.order_no = om.order_no AND om.order_no != '')
            LEFT JOIN latest_mb_by_trk mb_trk ON (
                (mb_trk.tracking = om.tracking_no AND om.tracking_no != '' AND om.tracking_no != 'SHOP PICKUP')
                OR (om.tracking_no LIKE 'WITH%' AND mb_trk.tracking = (regexp_match(om.tracking_no, '\\(([A-Z0-9]+)\\)'))[1])
            )
            LEFT JOIN consignments c ON c.id = COALESCE(cp.consignment_id, cp_trk.consignment_id, mb.consignment_id, mb_trk.consignment_id)
            ORDER BY om.id, c.id DESC NULLS LAST
        ) sub
        ORDER BY 
            CASE 
                WHEN sub.order_no ~ '^ORD-[0-9]+$' THEN CAST(SUBSTRING(sub.order_no FROM 5) AS INTEGER)
                ELSE sub.id 
            END DESC
    `);
}

// ℹ️ Helper to get active database provider details
function getDbInfo() {
    try {
        const urlStr = process.env.DATABASE_URL || '';
        const url = new URL(urlStr);
        let provider = 'PostgreSQL';
        let badgeBg = 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800';
        let dotColor = 'bg-emerald-500';
        let icon = 'fa-solid fa-bolt text-emerald-500';
        let label = 'Supabase Cloud (PostgreSQL)';

        if (url.host.includes('supabase')) {
            provider = 'Supabase PostgreSQL';
            label = 'Supabase Cloud (PostgreSQL)';
            badgeBg = 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800';
            dotColor = 'bg-emerald-500';
            icon = 'fa-solid fa-bolt text-emerald-500';
        } else if (url.host.includes('neon.tech')) {
            provider = 'Neon PostgreSQL';
            label = 'Neon Tech (PostgreSQL)';
            badgeBg = 'bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800';
            dotColor = 'bg-sky-500';
            icon = 'fa-solid fa-cube text-sky-500';
        } else if (url.host.includes('localhost') || url.host.includes('127.0.0.1')) {
            provider = 'Localhost PostgreSQL';
            label = 'Local Machine (PostgreSQL)';
            badgeBg = 'bg-purple-50 dark:bg-purple-950/60 text-purple-700 dark:text-purple-300 border-purple-200 dark:border-purple-800';
            dotColor = 'bg-purple-500';
            icon = 'fa-solid fa-laptop-code text-purple-500';
        } else if (url.host.includes('aiven')) {
            provider = 'Aiven PostgreSQL';
            label = 'Aiven Cloud (PostgreSQL)';
            badgeBg = 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800';
            dotColor = 'bg-amber-500';
            icon = 'fa-solid fa-cloud text-amber-500';
        }

        let hostClean = url.hostname;
        if (url.username && url.username.includes('.')) {
            hostClean = `${url.hostname} (${url.username.split('.')[1] || url.username})`;
        }

        return {
            provider,
            label,
            host: hostClean,
            rawHost: url.hostname,
            database: url.pathname.replace('/', '') || 'postgres',
            port: url.port || '5432',
            badgeBg,
            dotColor,
            icon,
            status: 'Connected (Live)'
        };
    } catch (e) {
        return {
            provider: 'PostgreSQL',
            label: 'PostgreSQL Database',
            host: 'Live Database',
            rawHost: 'postgres',
            database: 'postgres',
            port: '5432',
            badgeBg: 'bg-emerald-50 text-emerald-700 border-emerald-200',
            dotColor: 'bg-emerald-500',
            icon: 'fa-solid fa-database text-emerald-500',
            status: 'Connected (Live)'
        };
    }
}

/**
 * Builds a normalized pincode -> { address, city, state } lookup map from PostgreSQL `pincodes`.
 */
async function getPincodeDetailsMap(pincodeList) {
    const cleanPins = Array.from(new Set(
        (pincodeList || [])
            .map(p => String(p || '').replace(/[^0-9]/g, '').trim() || String(p || '').trim())
            .filter(Boolean)
    ));
    const pinMap = new Map();
    if (cleanPins.length === 0) return pinMap;

    const pinRes = await queryWithRetry(
        `SELECT DISTINCT ON (TRIM(pincode))
                TRIM(pincode) AS pincode,
                COALESCE(UPPER(TRIM(address)), '') AS address,
                COALESCE(UPPER(TRIM(city)), '') AS city,
                COALESCE(UPPER(TRIM(state)), '') AS state
         FROM pincodes
         WHERE TRIM(pincode) = ANY($1::varchar[])
         ORDER BY TRIM(pincode), id ASC`,
        [cleanPins]
    );
    for (const row of pinRes.rows) {
        pinMap.set(row.pincode, row);
    }
    return pinMap;
}

/**
 * Resolves Address Line 1, City, and State of consignment parcel rows from PostgreSQL `pincodes`.
 */
async function enrichRowsWithPincodes(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    const pinMap = await getPincodeDetailsMap(rows.map(r => r.pincode));
    return rows.map(r => {
        const pin = String(r.pincode || '').replace(/[^0-9]/g, '').trim() || String(r.pincode || '').trim();
        const pinInfo = pinMap.get(pin);
        if (!pinInfo) return r;
        return {
            ...r,
            address: pinInfo.address || r.address || '',
            city: pinInfo.city || r.city || '',
            state: pinInfo.state || r.state || ''
        };
    });
}

/**
 * Fetches all consignments with total parcel count and aggregated searchable tracking/order/receiver text.
 */
async function getConsignmentsSummaryList() {
    const res = await queryWithRetry(`
        SELECT c.*,
               COALESCE(ps.total_parcels, 0)::int AS total_parcels,
               COALESCE(ps.tracking_numbers, '') AS tracking_numbers,
               COALESCE(ps.order_numbers, '') AS order_numbers,
               COALESCE(ps.search_text, '') AS search_text
        FROM consignments c
        LEFT JOIN (
            SELECT consignment_id,
                   COUNT(id)::int AS total_parcels,
                   STRING_AGG(DISTINCT NULLIF(UPPER(TRIM(tracking)), ''), ' ') AS tracking_numbers,
                   STRING_AGG(DISTINCT NULLIF(UPPER(TRIM(order_no)), ''), ' ') AS order_numbers,
                   STRING_AGG(DISTINCT NULLIF(TRIM(CONCAT_WS(' ', tracking, order_no, member_id, name, mobile, pincode, city, state)), ''), ' ') AS search_text
            FROM consignment_parcels
            WHERE consignment_id IS NOT NULL
            GROUP BY consignment_id
        ) ps ON c.id = ps.consignment_id
        ORDER BY c.id DESC
    `);
    return res.rows;
}

/**
 * Fetches consignment parcels in 1 SQL round-trip with Order Slip (orders_master) name, mobile & pincode prioritized
 * over parcel/member fallbacks, and resolves Address Line 1, City & State from `pincodes`.
 */
async function getConsignmentParcelsResolved(consignmentId, { asc = false } = {}) {
    await ensureOrdersV2Schema();
    const orderDir = asc ? 'ASC' : 'DESC';
    const res = await queryWithRetry(`
        SELECT p.*,
               COALESCE(NULLIF(UPPER(TRIM(om.name)), ''), p.name, '') AS name,
               r.resolved_mobile AS mobile,
               r.resolved_pin AS pincode,
               COALESCE(NULLIF(UPPER(TRIM(pc.address)), ''), p.address, '') AS address,
               COALESCE(NULLIF(UPPER(TRIM(pc.city)), ''), p.city, '') AS city,
               COALESCE(NULLIF(UPPER(TRIM(pc.state)), ''), p.state, '') AS state
        FROM consignment_parcels p
        LEFT JOIN orders_master om ON (
            p.order_no IS NOT NULL
            AND TRIM(p.order_no) != ''
            AND UPPER(TRIM(om.order_no)) = UPPER(TRIM(p.order_no))
        )
        LEFT JOIN customers c ON (
            p.member_id IS NOT NULL
            AND TRIM(p.member_id) != ''
            AND UPPER(TRIM(c.member_id)) = UPPER(TRIM(p.member_id))
        )
        CROSS JOIN LATERAL (
            SELECT
                COALESCE(NULLIF(TRIM(om.mobile), ''), NULLIF(TRIM(p.mobile), ''), NULLIF(TRIM(c.mobile), ''), '') AS resolved_mobile,
                COALESCE(
                    NULLIF(regexp_replace(COALESCE(NULLIF(TRIM(om.pincode), ''), NULLIF(TRIM(p.pincode), ''), ''), '[^0-9]', '', 'g'), ''),
                    NULLIF(TRIM(om.pincode), ''),
                    NULLIF(TRIM(p.pincode), ''),
                    ''
                ) AS resolved_pin
        ) r
        LEFT JOIN LATERAL (
            SELECT address, city, state
            FROM pincodes
            WHERE TRIM(pincode) = r.resolved_pin
            ORDER BY id ASC
            LIMIT 1
        ) pc ON (r.resolved_pin != '')
        WHERE p.consignment_id = $1
        ORDER BY p.id ${orderDir}
    `, [consignmentId]);
    return res.rows;
}

/**
 * Fetches ONLY active Pending Dispatch orders for the Consignment workspace in 1 fast query
 * (~10x faster than scanning all orders across tracking/main tables).
 */
async function getConsignmentPendingOrdersFast(consignmentId = null) {
    await ensureOrdersV2Schema();
    const hasConsignmentId = consignmentId && !isNaN(parseInt(consignmentId, 10));
    const targetCid = hasConsignmentId ? parseInt(consignmentId, 10) : -1;

    const res = await queryWithRetry(`
        WITH with_children AS (
            SELECT UPPER(TRIM(with_order_no)) AS parent_ord,
                   ARRAY_AGG(UPPER(TRIM(order_no)) ORDER BY id DESC) AS linked_children
            FROM orders_master
            WHERE with_order_no IS NOT NULL
              AND TRIM(with_order_no) != ''
              AND order_no IS NOT NULL
              AND TRIM(order_no) != ''
            GROUP BY UPPER(TRIM(with_order_no))
        )
        SELECT om.id,
               UPPER(TRIM(om.order_no)) AS order_no,
               COALESCE(om.order_date, '') AS order_date,
               UPPER(TRIM(COALESCE(om.member_id, ''))) AS member_id,
               COALESCE(om.name, '') AS name,
               COALESCE(NULLIF(TRIM(om.mobile), ''), NULLIF(TRIM(cust.mobile), ''), '') AS mobile,
               COALESCE(NULLIF(regexp_replace(COALESCE(om.pincode, ''), '[^0-9]', '', 'g'), ''), NULLIF(TRIM(om.pincode), ''), '') AS pincode,
               COALESCE(NULLIF(UPPER(TRIM(pc.city)), ''), UPPER(TRIM(COALESCE(om.city, ''))), '') AS city,
               COALESCE(NULLIF(UPPER(TRIM(pc.state)), ''), UPPER(TRIM(COALESCE(om.state, ''))), '') AS state,
               COALESCE(NULLIF(UPPER(TRIM(pc.address)), ''), UPPER(TRIM(COALESCE(om.address, ''))), '') AS address,
               (pc.pincode IS NOT NULL) AS pincode_matched,
               COALESCE(om.pv, '') AS pv,
               COALESCE(om.amount, '') AS amount,
               COALESCE(om.items_json, '[]'::jsonb) AS items_json,
               COALESCE(om.with_order_no, '') AS with_order_no,
               COALESCE(wc.linked_children, ARRAY[]::text[]) AS linked_children,
               CASE WHEN $1::int > 0 THEN EXISTS (
                   SELECT 1 FROM consignment_parcels cp
                   WHERE cp.consignment_id = $1::int
                     AND cp.order_no IS NOT NULL
                     AND UPPER(TRIM(cp.order_no)) = UPPER(TRIM(om.order_no))
               ) ELSE FALSE END AS already_in_consignment
        FROM orders_master om
        LEFT JOIN customers cust ON (
            om.member_id IS NOT NULL AND TRIM(om.member_id) != ''
            AND UPPER(cust.member_id) = UPPER(om.member_id)
        )
        LEFT JOIN LATERAL (
            SELECT pincode, address, city, state
            FROM pincodes
            WHERE TRIM(pincode) = COALESCE(NULLIF(regexp_replace(COALESCE(om.pincode, ''), '[^0-9]', '', 'g'), ''), TRIM(COALESCE(om.pincode, '')))
            ORDER BY id ASC
            LIMIT 1
        ) pc ON (om.pincode IS NOT NULL AND TRIM(om.pincode) != '')
        LEFT JOIN with_children wc ON (wc.parent_ord = UPPER(TRIM(om.order_no)))
        WHERE COALESCE(NULLIF(UPPER(TRIM(om.dispatch_status)), ''), 'PENDING') = 'PENDING'
        ORDER BY
            CASE
                WHEN om.order_no ~ '^ORD-[0-9]+$' THEN CAST(SUBSTRING(om.order_no FROM 5) AS INTEGER)
                ELSE 0
            END DESC,
            om.id DESC
    `, [targetCid]);

    return res.rows;
}

let weeklyReportSchemaPromise = null;

/**
 * Ensures weekly_report_weeks table exists with zero repeated DDL overhead on serverless cold starts.
 */
function ensureWeeklyReportSchema() {
    if (!weeklyReportSchemaPromise) {
        weeklyReportSchemaPromise = (async () => {
            const existsRes = await queryWithRetry(`
                SELECT
                    to_regclass('public.weekly_report_weeks') AS weekly_tbl,
                    to_regclass('public.executive_analytics_snapshots') AS exec_tbl
            `);
            if (existsRes.rows[0]?.weekly_tbl && existsRes.rows[0]?.exec_tbl) return true;
            await queryWithRetry(`
                CREATE TABLE IF NOT EXISTS weekly_report_weeks (
                    week_key VARCHAR(40) PRIMARY KEY,
                    week_start DATE,
                    week_end DATE,
                    date_label VARCHAR(60) NOT NULL DEFAULT '',
                    total_business NUMERIC(14,2) NOT NULL DEFAULT 0,
                    total_income NUMERIC(14,2) NOT NULL DEFAULT 0,
                    total_cost NUMERIC(14,2) NOT NULL DEFAULT 0,
                    gst NUMERIC(14,2) NOT NULL DEFAULT 0,
                    shipping_charge NUMERIC(14,2) NOT NULL DEFAULT 0,
                    net_profit NUMERIC(14,2) NOT NULL DEFAULT 0,
                    incomes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
                    synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await queryWithRetry(`CREATE INDEX IF NOT EXISTS idx_weekly_report_weeks_dates ON weekly_report_weeks (week_start DESC, week_end DESC)`);
            await queryWithRetry(`
                CREATE TABLE IF NOT EXISTS executive_analytics_snapshots (
                    cache_key VARCHAR(80) PRIMARY KEY,
                    payload_json JSONB NOT NULL,
                    synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            `);
            return true;
        })().catch((err) => {
            weeklyReportSchemaPromise = null;
            throw err;
        });
    }
    return weeklyReportSchemaPromise;
}

/**
 * Bulk-upserts parsed Avira Weekly Report weeks into PostgreSQL in a single round-trip query.
 */
async function upsertWeeklyReportWeeks(weeks) {
    if (!Array.isArray(weeks) || weeks.length === 0) return 0;
    await ensureWeeklyReportSchema();

    const colsPerRow = 11;
    const values = [];
    const placeholders = [];

    weeks.forEach((w, idx) => {
        const offset = idx * colsPerRow;
        placeholders.push(
            `($${offset + 1}, $${offset + 2}::date, $${offset + 3}::date, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}, $${offset + 9}, $${offset + 10}, $${offset + 11}::jsonb, CURRENT_TIMESTAMP)`
        );
        values.push(
            String(w.weekKey || ''),
            w.weekStart || null,
            w.weekEnd || null,
            String(w.dateLabel || ''),
            Number(w.totalBusiness || 0),
            Number(w.totalIncome || 0),
            Number(w.totalCost || 0),
            Number(w.gst || 0),
            Number(w.shippingCharge || 0),
            Number(w.netProfit || 0),
            JSON.stringify(Array.isArray(w.incomes) ? w.incomes : [])
        );
    });

    await queryWithRetry(`
        INSERT INTO weekly_report_weeks (
            week_key, week_start, week_end, date_label,
            total_business, total_income, total_cost, gst, shipping_charge, net_profit,
            incomes_json, synced_at
        )
        VALUES ${placeholders.join(', ')}
        ON CONFLICT (week_key) DO UPDATE SET
            week_start = EXCLUDED.week_start,
            week_end = EXCLUDED.week_end,
            date_label = EXCLUDED.date_label,
            total_business = EXCLUDED.total_business,
            total_income = EXCLUDED.total_income,
            total_cost = EXCLUDED.total_cost,
            gst = EXCLUDED.gst,
            shipping_charge = EXCLUDED.shipping_charge,
            net_profit = EXCLUDED.net_profit,
            incomes_json = EXCLUDED.incomes_json,
            synced_at = CURRENT_TIMESTAMP
    `, values);

    return weeks.length;
}

/**
 * Retrieves cached Weekly Report weeks from PostgreSQL filtered by optional ISO date bounds.
 */
async function getCachedWeeklyReportWeeks(fromIso = '', toIso = '') {
    await ensureWeeklyReportSchema();

    const conditions = [];
    const params = [];
    if (fromIso) {
        params.push(fromIso);
        conditions.push(`(week_end >= $${params.length}::date OR week_start >= $${params.length}::date)`);
    }
    if (toIso) {
        params.push(toIso);
        conditions.push(`(week_start <= $${params.length}::date OR week_end <= $${params.length}::date)`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limitClause = conditions.length === 0 ? 'LIMIT 13' : '';

    const res = await queryWithRetry(`
        SELECT week_key, week_start, week_end, date_label,
               total_business, total_income, total_cost, gst, shipping_charge, net_profit,
               incomes_json, synced_at
        FROM weekly_report_weeks
        ${whereClause}
        ORDER BY COALESCE(week_start, DATE '1900-01-01') DESC, week_key DESC
        ${limitClause}
    `, params);

    return res.rows;
}

/**
 * Upserts a cached executive analytics JSON snapshot (Weekly+Monthly+Daily+SharkTank) by cacheKey.
 */
async function upsertExecutiveSnapshot(cacheKey, payload) {
    if (!cacheKey || !payload) return;
    await ensureWeeklyReportSchema();
    await queryWithRetry(`
        INSERT INTO executive_analytics_snapshots (cache_key, payload_json, synced_at)
        VALUES ($1, $2::jsonb, CURRENT_TIMESTAMP)
        ON CONFLICT (cache_key) DO UPDATE SET
            payload_json = EXCLUDED.payload_json,
            synced_at = CURRENT_TIMESTAMP
    `, [String(cacheKey).slice(0, 80), JSON.stringify(payload)]);
}

/**
 * Retrieves the cached executive analytics snapshot by exact key or falls back to latest synced snapshot.
 */
async function getExecutiveSnapshot(cacheKey) {
    await ensureWeeklyReportSchema();
    const res = await queryWithRetry(`
        SELECT cache_key, payload_json, synced_at
        FROM executive_analytics_snapshots
        WHERE cache_key = $1
        LIMIT 1
    `, [String(cacheKey || 'default').slice(0, 80)]);
    if (res.rows.length > 0) return res.rows[0];

    const fallbackRes = await queryWithRetry(`
        SELECT cache_key, payload_json, synced_at
        FROM executive_analytics_snapshots
        ORDER BY synced_at DESC
        LIMIT 1
    `);
    return fallbackRes.rows[0] || null;
}

let stockSchemaPromise = null;

/**
 * Ensures stock_products, stock_ledger, and stock_order_deductions exist cleanly with zero cold-start overhead.
 */
function ensureStockSchema() {
    if (!stockSchemaPromise) {
        stockSchemaPromise = (async () => {
            const existsRes = await queryWithRetry(`
                SELECT
                    to_regclass('public.stock_products') AS sp_tbl,
                    to_regclass('public.stock_ledger') AS sl_tbl,
                    to_regclass('public.stock_order_deductions') AS sod_tbl,
                    to_regclass('public.stock_settings') AS ss_tbl,
                    (SELECT COUNT(*)::int FROM information_schema.columns WHERE table_name = 'stock_products' AND column_name IN ('is_combo', 'combo_items_json')) AS combo_cols
            `);
            const row = existsRes.rows[0] || {};
            if (row.sp_tbl && row.sl_tbl && row.sod_tbl && row.ss_tbl && (row.combo_cols || 0) >= 2) return true;

            await queryWithRetry(`
                CREATE TABLE IF NOT EXISTS stock_products (
                    id SERIAL PRIMARY KEY,
                    avg_sku VARCHAR(80) UNIQUE NOT NULL,
                    name VARCHAR(255) NOT NULL,
                    category VARCHAR(120) NOT NULL DEFAULT '',
                    pack_size VARCHAR(120) NOT NULL DEFAULT '',
                    selling_price NUMERIC(12,2) NOT NULL DEFAULT 0,
                    pv NUMERIC(12,2) NOT NULL DEFAULT 0,
                    last_cost_price NUMERIC(12,2) DEFAULT NULL,
                    opening_qty NUMERIC(12,2) NOT NULL DEFAULT 0,
                    current_qty NUMERIC(12,2) NOT NULL DEFAULT 0,
                    low_stock_threshold INTEGER NOT NULL DEFAULT 10,
                    aliases_json JSONB NOT NULL DEFAULT '[]'::jsonb,
                    is_combo BOOLEAN NOT NULL DEFAULT FALSE,
                    combo_items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
                    is_active BOOLEAN NOT NULL DEFAULT TRUE,
                    synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await queryWithRetry(`ALTER TABLE stock_products ADD COLUMN IF NOT EXISTS is_combo BOOLEAN NOT NULL DEFAULT FALSE, ADD COLUMN IF NOT EXISTS combo_items_json JSONB NOT NULL DEFAULT '[]'::jsonb`);
            await queryWithRetry(`CREATE INDEX IF NOT EXISTS idx_stock_products_name ON stock_products ((UPPER(name)))`);
            await queryWithRetry(`
                CREATE TABLE IF NOT EXISTS stock_ledger (
                    id SERIAL PRIMARY KEY,
                    stock_product_id INTEGER NOT NULL REFERENCES stock_products(id) ON DELETE CASCADE,
                    movement_type VARCHAR(40) NOT NULL,
                    qty_delta NUMERIC(12,2) NOT NULL DEFAULT 0,
                    damaged_qty NUMERIC(12,2) NOT NULL DEFAULT 0,
                    balance_after NUMERIC(12,2) NOT NULL DEFAULT 0,
                    unit_cost NUMERIC(12,2) DEFAULT NULL,
                    supplier_name VARCHAR(200) NOT NULL DEFAULT '',
                    bill_no VARCHAR(100) NOT NULL DEFAULT '',
                    order_no VARCHAR(100) NOT NULL DEFAULT '',
                    order_item_label VARCHAR(255) NOT NULL DEFAULT '',
                    note TEXT NOT NULL DEFAULT '',
                    created_by VARCHAR(100) NOT NULL DEFAULT 'admin',
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await queryWithRetry(`CREATE INDEX IF NOT EXISTS idx_stock_ledger_product_id ON stock_ledger (stock_product_id, id DESC)`);
            await queryWithRetry(`CREATE INDEX IF NOT EXISTS idx_stock_ledger_order_no ON stock_ledger (order_no)`);
            await queryWithRetry(`
                CREATE TABLE IF NOT EXISTS stock_order_deductions (
                    order_no VARCHAR(100) PRIMARY KEY,
                    deducted_status VARCHAR(40) NOT NULL,
                    return_condition VARCHAR(30) NOT NULL DEFAULT '',
                    items_resolved_json JSONB NOT NULL DEFAULT '[]'::jsonb,
                    unmatched_items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await queryWithRetry(`
                CREATE TABLE IF NOT EXISTS stock_settings (
                    key VARCHAR(80) PRIMARY KEY,
                    value TEXT NOT NULL DEFAULT '',
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            `);
            return true;
        })().catch((err) => {
            stockSchemaPromise = null;
            throw err;
        });
    }
    return stockSchemaPromise;
}

module.exports = { 
    pool,
    query: queryWithRetry,
    connectWithRetry,
    initIndexes,
    ensureOrdersV2Schema,
    ensureWeeklyReportSchema,
    ensureStockSchema,
    upsertWeeklyReportWeeks,
    getCachedWeeklyReportWeeks,
    upsertExecutiveSnapshot,
    getExecutiveSnapshot,
    getOrdersMasterWithTracking,
    getPincodeDetailsMap,
    enrichRowsWithPincodes,
    getConsignmentParcelsResolved,
    getConsignmentPendingOrdersFast,
    getConsignmentsSummaryList,
    getDbInfo
};