/**
 * AviraCare Build & Pre-Release Verification Suite (npm run build / npm run verify)
 * Checks all JS syntax, EJS template compilation, DB connectivity, core SSR routes, inline JS, and API endpoints.
 */
require('dotenv').config();
const assert = require('assert');
const ejs = require('ejs');
const express = require('express');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const { APP_VERSION, APP_SHORT_VERSION } = require('../config/version');
const db = require('../db');
const pool = db.pool || db;
const { generateAdminToken, COOKIE_NAME } = require('../middleware/auth');
const pingHandler = require('../api/ping');
const memberRoutes = require('../routes/member.routes');
const adminRoutes = require('../routes/admin.routes');
const adminApiRoutes = require('../routes/admin.api.routes');
const indiaPostBot = require('../config/indiapost_bot');

const ROOT = path.resolve(__dirname, '..');

function walkFiles(dir, extFilter, out = []) {
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === 'backups' || entry.name === '.git') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkFiles(full, extFilter, out);
        else if (entry.name.endsWith(extFilter)) out.push(full);
    }
    return out;
}

(async () => {
    console.log(`=== AviraCare ${APP_SHORT_VERSION} (${APP_VERSION}) Build Verification ===`);

    // 1. JS Syntax Check across project
    const jsDirs = ['api', 'config', 'middleware', 'routes', 'scripts'];
    const jsFiles = [
        ...['db.js', 'server.js', 'index.js'].map((f) => path.join(ROOT, f)).filter((p) => fs.existsSync(p)),
        ...jsDirs.flatMap((d) => walkFiles(path.join(ROOT, d), '.js'))
    ];
    for (const file of jsFiles) {
        execFileSync(process.execPath, ['-c', file], { stdio: 'pipe' });
    }
    console.log(`[1/5] JS syntax passed (${jsFiles.length} files).`);

    // 2. EJS template compilation check
    const ejsFiles = walkFiles(path.join(ROOT, 'views'), '.ejs');
    for (const tpl of ejsFiles) {
        const src = fs.readFileSync(tpl, 'utf8');
        ejs.compile(src, { filename: tpl });
    }
    console.log(`[2/5] EJS templates compiled (${ejsFiles.length} templates).`);

    // 3. DB & India Post config check
    await db.initIndexes();
    const ipStatus = await indiaPostBot.getStatus();
    assert.strictEqual(indiaPostBot.DELIVERED_RECHECK_DAYS, 7, 'India Post Delivered recheck must be 7 days');
    assert.strictEqual(ipStatus.deliveredRecheckDays, 7);
    console.log(`[3/5] PostgreSQL & schema ready (Barcodes: ${ipStatus.totalBarcodes}, 7d Monitor: ${ipStatus.deliveredRecheckCount}, 7d+ Skipped: ${ipStatus.deliveredCount}).`);

    // 4. Ephemeral Express SSR + inline JS + API checks
    const app = express();
    app.set('view engine', 'ejs');
    app.set('views', path.join(ROOT, 'views'));
    app.use(express.json());
    app.use((_req, res, next) => {
        res.locals.dbInfo = db.getDbInfo();
        res.locals.appVersion = APP_VERSION;
        res.locals.appShortVersion = APP_SHORT_VERSION;
        next();
    });
    app.get('/api/ping', pingHandler);
    app.use('/admin/api', adminApiRoutes);
    app.use('/admin', adminRoutes);
    app.use('/', memberRoutes);

    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const headers = { Cookie: `${COOKIE_NAME}=${generateAdminToken('admin')}` };

    try {
        const pingRes = await fetch(`${base}/api/ping`);
        const pingJson = await pingRes.json();
        assert.strictEqual(pingRes.status, 200);
        assert.strictEqual(pingJson.pong, true);
        assert.strictEqual(pingJson.version, APP_VERSION);

        const ssrRoutes = [
            '/',
            '/admin/home',
            '/admin/orders/pending',
            '/admin/orders/packed',
            '/admin/orders/waiting',
            '/admin/orders/dispatched',
            '/admin/orders/shoppy',
            '/admin/orders/returned',
            '/admin/orders/redispatched',
            '/admin/consignment',
            '/admin/stock',
            '/admin/weekly-report',
            '/admin/article-report',
            '/admin/bots/indiapost',
            '/admin/settings'
        ];

        let totalInlineScripts = 0;
        for (const routePath of ssrRoutes) {
            const res = await fetch(`${base}${routePath}`, { headers });
            const html = await res.text();
            assert.strictEqual(res.status, 200, `Expected 200 for ${routePath}, got ${res.status}`);
            const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
            for (const m of scripts) {
                const tag = m[0];
                const body = m[1] || '';
                if (!tag.includes('src=') && body.trim() && (tag.includes('text/javascript') || !tag.includes('type='))) {
                    new vm.Script(body, { filename: `${routePath}_inline_${totalInlineScripts}.js` });
                    totalInlineScripts++;
                }
            }
        }
        console.log(`[4/5] SSR routes passed (${ssrRoutes.length} pages, ${totalInlineScripts} inline scripts valid).`);

        // 5. Core API & CSV smoke tests
        const repRes = await fetch(`${base}/admin/api/article-report?summaryOnly=1`, { headers });
        const repJson = await repRes.json();
        assert.strictEqual(repRes.status, 200);
        assert.strictEqual(repJson.success, true);
        assert(repJson.performanceReport && Array.isArray(repJson.performanceReport.states), 'Missing performanceReport.states');

        const csvRes = await fetch(`${base}/admin/api/article-report/export-csv?exportType=states`, { headers });
        const csvText = await csvRes.text();
        assert.strictEqual(csvRes.status, 200);
        assert(csvText.includes('"State","Total Orders"'), 'Unexpected state CSV header');

        console.log(`[5/5] API & CSV checks passed (States: ${repJson.performanceReport.states.length}, Hotspots: ${repJson.performanceReport.hotspots.length}).`);
        console.log(`=== Build Verification PASSED for AviraCare ${APP_SHORT_VERSION} (${APP_VERSION}) ===`);
    } finally {
        server.close();
        await pool.end();
    }
})().catch(async (err) => {
    console.error('BUILD VERIFICATION FAILED:', err);
    try { await pool.end(); } catch (_) {}
    process.exit(1);
});
