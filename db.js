require('./config/dns_resilience');
const { Pool } = require('pg');
require('dotenv').config();

const isServerless = Boolean(process.env.VERCEL);

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: parseInt(process.env.DB_POOL_MAX || (isServerless ? '5' : '20'), 10),
    min: 0,
    idleTimeoutMillis: 15000,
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
            ADD COLUMN IF NOT EXISTS tracking_history JSONB DEFAULT '[]'::jsonb;`,
        `CREATE INDEX IF NOT EXISTS idx_orders_master_dispatch_status ON orders_master (dispatch_status);`,
        `CREATE INDEX IF NOT EXISTS idx_orders_master_avg_order_id ON orders_master (avg_order_id);`,
        `CREATE INDEX IF NOT EXISTS idx_orders_master_pincode ON orders_master (pincode);`,
        `CREATE INDEX IF NOT EXISTS idx_orders_master_with_order_no ON orders_master (with_order_no);`,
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
        `ALTER TABLE orders_master ALTER COLUMN dispatch_status SET DEFAULT 'PENDING';`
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
                  AND column_name IN ('dispatch_status', 'items_json', 'with_order_no', 'tracking_history', 'avg_order_id')
            `);
            if ((check.rows[0]?.cnt || 0) >= 5) {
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

/**
 * Executes a pool query with automatic single retry on transient DNS/connection hiccups.
 */
async function queryWithRetry(text, params) {
    try {
        return await pool.query(text, params);
    } catch (err) {
        const msg = String(err?.message || '');
        const code = String(err?.code || '');
        const isTransient = code === 'ERR_INVALID_IP_ADDRESS' || code === 'EAI_AGAIN' || code === 'ENOTFOUND' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || msg.includes('Connection terminated') || msg.includes('Client has encountered a connection error');
        if (!isTransient) throw err;
        await new Promise(r => setTimeout(r, 200));
        return await pool.query(text, params);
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
                COALESCE(NULLIF(TRIM(cust.mobile), ''), NULLIF(TRIM(om.mobile), ''), NULLIF(TRIM(cp.mobile), ''), '') as mobile,
                COALESCE(NULLIF(om.pincode, ''), NULLIF(cp.pincode, ''), NULLIF(mb.pincode, ''), '') as pincode,
                COALESCE(NULLIF(om.city, ''), NULLIF(cp.city, ''), '') as city,
                COALESCE(NULLIF(om.state, ''), NULLIF(cp.state, ''), '') as state,
                COALESCE(NULLIF(om.address, ''), NULLIF(cp.address, ''), '') as address,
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

module.exports = { 
    pool,
    query: queryWithRetry,
    initIndexes,
    ensureOrdersV2Schema,
    getOrdersMasterWithTracking,
    getPincodeDetailsMap,
    enrichRowsWithPincodes,
    getDbInfo
};