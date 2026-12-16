/**
 * 📜 AviraCare Unified High-Performance Log Monitor
 * Tracks:
 * 1. system       - Core software, server boot, database, and API activities.
 * 2. whatsapp_crm - WhatsApp CRM Chatbot tracking queries & member lookups.
 * 3. aviraglobal  - Combined AviraGlobal bot operations stream.
 * 4. analysis_bot - Analysis Bot (Financial/EBITDA & Dashboard Intelligence).
 * 5. order_bot    - Order Sync Bot (AviraGlobal -> Orders Master).
 * 6. tracking_bot  - Tracking Update Bot (Orders Master -> AviraGlobal).
 * 7. indiapost_bot - India Post Customer Portal Tracking Bot.
 */

const db = require('../db');
const pool = db.pool || db;

const ALL_CATEGORIES = ['system', 'whatsapp_crm', 'aviraglobal', 'analysis_bot', 'order_bot', 'tracking_bot', 'indiapost_bot'];
const BOT_SUB_CATEGORIES = ['analysis_bot', 'order_bot', 'tracking_bot'];

function classifyLegacyAviraEntry(entry) {
    const msg = String(entry?.message || '').toLowerCase();
    const meta = entry?.meta || {};
    if (msg.includes('tracking push bot') || meta.tracking || meta.avgOrderId || meta.pushedCount !== undefined) {
        return 'tracking_bot';
    }
    if (msg.includes('analysis bot') || meta.bot === 'analysis_bot') {
        return 'analysis_bot';
    }
    return 'order_bot';
}

class Logger {
    constructor() {
        this.maxMemoryLogsPerCategory = 500;
        this.logs = {
            system: [],
            whatsapp_crm: [],
            aviraglobal: [],
            analysis_bot: [],
            order_bot: [],
            tracking_bot: [],
            indiapost_bot: []
        };
        this.tableInitialized = false;

        // Auto initialize database table asynchronously
        this.initDbTable().catch(e => console.warn('Logger DB notice:', e.message));

        // Initial system log
        this.system('INFO', 'System Logger Engine initialized with high-performance in-memory ring-buffer.');
    }

    async initDbTable() {
        try {
            await pool.query(`
                CREATE TABLE IF NOT EXISTS system_logs (
                    id BIGSERIAL PRIMARY KEY,
                    category VARCHAR(50) NOT NULL,
                    level VARCHAR(20) NOT NULL,
                    message TEXT NOT NULL,
                    meta JSONB DEFAULT '{}'::jsonb,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                );
                CREATE INDEX IF NOT EXISTS idx_system_logs_cat_id ON system_logs (category, id DESC);
                CREATE INDEX IF NOT EXISTS idx_system_logs_created ON system_logs (created_at DESC);
            `);
            this.tableInitialized = true;

            // Load last 150 logs per category into memory ring-buffer
            for (const cat of ALL_CATEGORIES) {
                const res = await pool.query(
                    'SELECT id, category, level, message, meta, created_at FROM system_logs WHERE category = $1 ORDER BY id DESC LIMIT 150',
                    [cat]
                ).catch(() => ({ rows: [] }));

                if (res.rows.length > 0) {
                    const loaded = res.rows.map(r => ({
                        id: r.id.toString(),
                        category: r.category,
                        level: r.level,
                        message: r.message,
                        meta: r.meta || {},
                        timestamp: new Date(r.created_at).toISOString()
                    }));
                    // Preserve any logs recorded during boot before DB load completed
                    const existingIds = new Set(loaded.map(l => l.id));
                    const preBoot = (this.logs[cat] || []).filter(l => !existingIds.has(l.id));
                    this.logs[cat] = [...preBoot, ...loaded].slice(0, this.maxMemoryLogsPerCategory);
                }
            }
        } catch (err) {
            console.warn('⚠️ Logger table initialization warning:', err.message);
        }
    }

    log(category, level, message, meta = {}) {
        const cat = this.logs[category] ? category : 'system';
        const entry = {
            id: Date.now() + '-' + Math.floor(Math.random() * 10000),
            category: cat,
            level: (level || 'INFO').toUpperCase(),
            message: String(message),
            meta: typeof meta === 'object' && meta !== null ? meta : { detail: String(meta) },
            timestamp: new Date().toISOString()
        };

        // Prepend to in-memory list (latest first)
        this.logs[cat].unshift(entry);
        if (this.logs[cat].length > this.maxMemoryLogsPerCategory) {
            this.logs[cat].pop();
        }

        // Asynchronously persist to database (non-blocking)
        if (this.tableInitialized) {
            pool.query(
                'INSERT INTO system_logs (category, level, message, meta, created_at) VALUES ($1, $2, $3, $4, NOW())',
                [cat, entry.level, entry.message, JSON.stringify(entry.meta)]
            ).catch(() => {});
        } else {
            // Queue DB insert once table initializes so very early bot logs aren't lost
            this.initDbTable().then(() => {
                if (!this.tableInitialized) return;
                return pool.query(
                    'INSERT INTO system_logs (category, level, message, meta, created_at) VALUES ($1, $2, $3, $4, NOW())',
                    [cat, entry.level, entry.message, JSON.stringify(entry.meta)]
                );
            }).catch(() => {});
        }

        return entry;
    }

    system(level, message, meta = {}) {
        return this.log('system', level, message, meta);
    }

    whatsapp(level, message, meta = {}) {
        return this.log('whatsapp_crm', level, message, meta);
    }

    aviraglobal(level, message, meta = {}) {
        return this.log('aviraglobal', level, message, meta);
    }

    analysisBot(level, message, meta = {}) {
        return this.log('analysis_bot', level, message, meta);
    }

    orderBot(level, message, meta = {}) {
        return this.log('order_bot', level, message, meta);
    }

    trackingBot(level, message, meta = {}) {
        return this.log('tracking_bot', level, message, meta);
    }

    indiaPostBot(level, message, meta = {}) {
        return this.log('indiapost_bot', level, message, meta);
    }

    getRawCategoryList(category = 'system') {
        const cat = this.logs[category] ? category : 'system';
        if (cat === 'aviraglobal') {
            const combined = [
                ...(this.logs.aviraglobal || []),
                ...(this.logs.analysis_bot || []),
                ...(this.logs.order_bot || []),
                ...(this.logs.tracking_bot || [])
            ];
            return combined.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
        }

        if (BOT_SUB_CATEGORIES.includes(cat)) {
            const legacyMatches = (this.logs.aviraglobal || []).filter(
                (item) => classifyLegacyAviraEntry(item) === cat
            );
            const combined = [...(this.logs[cat] || []), ...legacyMatches];
            const seen = new Set();
            return combined
                .filter((item) => {
                    if (seen.has(item.id)) return false;
                    seen.add(item.id);
                    return true;
                })
                .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
        }

        return [...(this.logs[cat] || [])];
    }

    getLogs(category = 'system', filter = {}) {
        let list = this.getRawCategoryList(category);

        const { level, search, limit = 100 } = filter;

        if (level && level !== 'ALL') {
            list = list.filter(l => l.level === level.toUpperCase());
        }

        if (search) {
            const q = search.toLowerCase().trim();
            list = list.filter(l => {
                const msg = l.message.toLowerCase();
                const metaStr = JSON.stringify(l.meta).toLowerCase();
                return msg.includes(q) || metaStr.includes(q);
            });
        }

        return list.slice(0, Math.min(parseInt(limit, 10) || 100, 500));
    }

    getStats() {
        const stats = {};
        for (const cat of ALL_CATEGORIES) {
            const list = this.getRawCategoryList(cat);
            stats[cat] = {
                total: list.length,
                errors: list.filter(l => l.level === 'ERROR').length,
                warnings: list.filter(l => l.level === 'WARN').length,
                success: list.filter(l => l.level === 'SUCCESS').length,
                lastEntry: list[0] ? list[0].timestamp : null
            };
        }
        return stats;
    }

    async clearLogs(category) {
        const cat = this.logs[category] ? category : 'system';
        if (cat === 'aviraglobal') {
            for (const c of ['aviraglobal', ...BOT_SUB_CATEGORIES]) {
                this.logs[c] = [];
            }
            if (this.tableInitialized) {
                await pool.query('DELETE FROM system_logs WHERE category = ANY($1::varchar[])', [['aviraglobal', ...BOT_SUB_CATEGORIES]]).catch(() => {});
            }
        } else {
            this.logs[cat] = [];
            if (BOT_SUB_CATEGORIES.includes(cat)) {
                this.logs.aviraglobal = (this.logs.aviraglobal || []).filter(
                    (item) => classifyLegacyAviraEntry(item) !== cat
                );
            }
            if (this.tableInitialized) {
                await pool.query('DELETE FROM system_logs WHERE category = $1', [cat]).catch(() => {});
                if (cat === 'tracking_bot') {
                    await pool.query("DELETE FROM system_logs WHERE category = 'aviraglobal' AND LOWER(message) LIKE '%tracking push bot%'").catch(() => {});
                } else if (cat === 'order_bot') {
                    await pool.query("DELETE FROM system_logs WHERE category = 'aviraglobal' AND LOWER(message) NOT LIKE '%tracking push bot%'").catch(() => {});
                }
            }
        }
        this.log(cat, 'INFO', `Audit logs cleared for category [${cat}].`);
        return { success: true, category: cat };
    }
}

module.exports = new Logger();
