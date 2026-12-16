/**
 * Persisted Bot Settings Store (`bot_settings` table)
 * Shared key-value helper used by Analysis Bot, Order Bot, and Tracking Update Bot.
 */

const db = require('../db');
const pool = db.pool || db;

let ensureTablePromise = null;

async function ensureBotSettingsTable() {
    if (!ensureTablePromise) {
        ensureTablePromise = pool.query(`
            CREATE TABLE IF NOT EXISTS bot_settings (
                key VARCHAR(50) PRIMARY KEY,
                value TEXT,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `).catch((err) => {
            ensureTablePromise = null;
            throw err;
        });
    }
    return ensureTablePromise;
}

async function loadBotSettings(keys = []) {
    await ensureBotSettingsTable();
    if (!Array.isArray(keys) || keys.length === 0) return {};

    const res = await pool.query(
        'SELECT key, value FROM bot_settings WHERE key = ANY($1::varchar[])',
        [keys]
    );
    const map = {};
    for (const row of res.rows) {
        map[row.key] = row.value;
    }
    return map;
}

async function saveBotSetting(key, value) {
    await ensureBotSettingsTable();
    await pool.query(
        `
        INSERT INTO bot_settings (key, value, updated_at)
        VALUES ($1, $2, NOW())
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
        `,
        [String(key).slice(0, 50), String(value)]
    );
}

module.exports = {
    ensureBotSettingsTable,
    loadBotSettings,
    saveBotSetting
};
