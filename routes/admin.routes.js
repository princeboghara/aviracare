const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const db = require('../db');
const {
    checkAdmin,
    generateAdminToken,
    verifyAdminToken,
    parseCookies,
    COOKIE_NAME,
    DEFAULT_MAX_AGE_MS
} = require('../middleware/auth');

// 🔐 Admin Login Page
router.get('/login', (req, res) => {
    if (req.session && req.session.isAdmin) {
        return res.redirect('/admin/home');
    }
    // Check persistent cookie
    const cookies = parseCookies(req);
    const verified = verifyAdminToken(cookies[COOKIE_NAME]);
    if (verified) {
        req.session.isAdmin = true;
        req.session.adminUser = verified.username;
        return req.session.save(() => res.redirect('/admin/home'));
    }
    const error = req.query.error || null;
    res.render('admin/login', { error });
});

// 🔑 Admin Login Authentication Handler
router.post('/login', (req, res) => {
    const { username, password } = req.body;
    const adminUser = process.env.ADMIN_USERNAME || process.env.ADMIN_USER || 'admin';
    const adminPass = process.env.ADMIN_PASSWORD || process.env.ADMIN_PASS || 'Avira@123';

    const isAjax = req.xhr ||
        req.headers['x-requested-with'] === 'XMLHttpRequest' ||
        (req.headers.accept && req.headers.accept.includes('application/json')) ||
        (req.headers['content-type'] && req.headers['content-type'].includes('application/json'));

    if (username === adminUser && password === adminPass) {
        req.session.isAdmin = true;
        req.session.adminUser = adminUser;

        // 🛡️ Set persistent 30-day authentication cookie to eliminate auto-logout
        const token = generateAdminToken(adminUser, DEFAULT_MAX_AGE_MS);
        res.cookie(COOKIE_NAME, token, {
            maxAge: DEFAULT_MAX_AGE_MS,
            httpOnly: true,
            sameSite: 'lax',
            path: '/'
        });

        req.session.save((err) => {
            if (err) console.error('Session save warning on login:', err);
            if (isAjax) {
                return res.json({ success: true, redirectUrl: '/admin/home' });
            }
            res.redirect('/admin/home');
        });
    } else {
        if (isAjax) {
            return res.status(401).json({ success: false, message: 'Invalid Admin Credentials! Access Denied.' });
        }
        res.render('admin/login', { error: 'Invalid Credentials! Please try again.' });
    }
});

// 🚪 Admin Logout Handler
router.get('/logout', (req, res) => {
    res.clearCookie(COOKIE_NAME, { path: '/' });
    res.clearCookie('connect.sid', { path: '/' });
    if (req.session) {
        req.session.destroy(() => {
            res.redirect('/admin/login');
        });
    } else {
        res.redirect('/admin/login');
    }
});

// ⚡ Root Admin Redirect
router.get('/', (req, res) => {
    res.redirect('/admin/home');
});

// 📊 Admin Dashboard Hub
router.get('/home', checkAdmin, async (req, res) => {
    try {
        const { getDashboardAnalytics } = require('../config/analytics');
        const analytics = await getDashboardAnalytics();
        const stats = {
            totalOrders: analytics?.totals?.totalOrders || 0,
            pendingDispatches: Math.max(0, (analytics?.totals?.totalOrders || 0) - (analytics?.totals?.totalDispatched || 0)),
            totalCustomers: analytics?.totals?.totalOrders || 0,
            totalDispatched: analytics?.totals?.totalDispatched || 0
        };
        res.render('admin/home', { analytics, stats });
    } catch (err) {
        console.error("Dashboard Render Error:", err);
        res.render('admin/home', { analytics: null, stats: { totalOrders: 0, pendingDispatches: 0, totalCustomers: 0, totalDispatched: 0 } });
    }
});

// 🏷️ Admin Tracking & Label Generation
router.get('/tracking', checkAdmin, (req, res) => {
    res.render('admin/tracking');
});

// 📋 Shared Renderer for Separate Order Section Pages
async function renderOrdersSectionPage(req, res, activeSection = 'PENDING') {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
        const orderSyncBot = require('../config/order_sync');
        const avgTrackingBot = require('../config/avg_tracking_push_bot');
        const [ordersRes, syncStatus, trackingBotStatus] = await Promise.all([
            db.getOrdersMasterWithTracking(),
            orderSyncBot.getStatus(),
            avgTrackingBot.getStatus()
        ]);
        res.render('admin/orders_master', {
            orders: ordersRes.rows,
            syncStatus,
            trackingBotStatus,
            activeSection
        });
    } catch (err) {
        console.error(`Fetch Orders (${activeSection}) Error:`, err);
        res.render('admin/orders_master', {
            orders: [],
            syncStatus: null,
            trackingBotStatus: null,
            activeSection
        });
    }
}

router.get('/orders-master', checkAdmin, (req, res) => res.redirect('/admin/orders/pending'));
router.get('/orders/pending', checkAdmin, (req, res) => renderOrdersSectionPage(req, res, 'PENDING'));
router.get('/orders/packed', checkAdmin, (req, res) => renderOrdersSectionPage(req, res, 'PACKED'));
router.get('/orders/waiting', checkAdmin, (req, res) => renderOrdersSectionPage(req, res, 'WAITING'));
router.get('/orders/dispatched', checkAdmin, (req, res) => renderOrdersSectionPage(req, res, 'DISPATCHED'));
router.get('/orders/shoppy', checkAdmin, (req, res) => renderOrdersSectionPage(req, res, 'SHOPPY'));
router.get('/orders/returned', checkAdmin, (req, res) => renderOrdersSectionPage(req, res, 'RETURNED'));
router.get('/orders/redispatched', checkAdmin, (req, res) => renderOrdersSectionPage(req, res, 'REDISPATCHED'));
router.get('/orders/all', checkAdmin, (req, res) => renderOrdersSectionPage(req, res, 'ALL'));

// Legacy redirect from /manual-entry to /consignment
router.get('/manual-entry', checkAdmin, (req, res) => {
    const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    return res.redirect('/admin/consignment' + qs);
});

// 📦 Admin Consignments & Manual Parcel Entry View
router.get('/consignment', checkAdmin, async (req, res) => {
    try {
        const consignmentId = req.query.consignmentId ? parseInt(req.query.consignmentId, 10) : null;

        // Fetch all consignments with parcel count and searchable tracking numbers
        const consignmentsRows = await db.getConsignmentsSummaryList();

        let activeConsignment = null;
        let activeParcels = [];

        if (consignmentId) {
            const cRes = await db.query('SELECT * FROM consignments WHERE id = $1', [consignmentId]);
            if (cRes.rows.length > 0) {
                activeConsignment = cRes.rows[0];
                activeParcels = await db.getConsignmentParcelsResolved(consignmentId, { asc: false });
            }
        }

        res.render('admin/manual_entry', {
            consignments: consignmentsRows,
            activeConsignment,
            activeParcels,
            consignmentId: activeConsignment ? activeConsignment.id : null
        });
    } catch (err) {
        console.error("Fetch Manual Entry Error:", err);
        res.render('admin/manual_entry', {
            consignments: [],
            activeConsignment: null,
            activeParcels: [],
            consignmentId: null
        });
    }
});

// Legacy redirect from /confirm-member to /master-database
router.get('/confirm-member', checkAdmin, (req, res) => {
    res.redirect('/admin/master-database');
});

// 📨 Admin Helpdesk Queries View
router.get('/queries', checkAdmin, async (req, res) => {
    try {
        const result = await db.query('SELECT * FROM query_tickets ORDER BY id DESC');

        const formattedTickets = result.rows.map(ticket => {
            let formattedCreatedAt = '';
            let formattedRepliedAt = '';

            if (ticket.created_at) {
                const d = new Date(ticket.created_at);
                if (!isNaN(d.getTime())) {
                    formattedCreatedAt = d.toLocaleString('en-IN', {
                        timeZone: 'Asia/Kolkata',
                        day: '2-digit',
                        month: 'short',
                        year: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                        hour12: true
                    });
                }
            }

            if (ticket.replied_at) {
                const rd = new Date(ticket.replied_at);
                if (!isNaN(rd.getTime())) {
                    formattedRepliedAt = rd.toLocaleString('en-IN', {
                        timeZone: 'Asia/Kolkata',
                        day: '2-digit',
                        month: 'short',
                        year: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                        hour12: true
                    });
                }
            }

            return {
                ...ticket,
                formattedCreatedAt: formattedCreatedAt || 'N/A',
                formattedRepliedAt
            };
        });

        res.render('admin/queries', { tickets: formattedTickets });
    } catch (error) {
        console.error("Fetch Admin Queries Error:", error);
        res.render('admin/queries', { tickets: [] });
    }
});

// 🗄️ Admin Master Database View
router.get('/master-database', checkAdmin, async (req, res) => {
    try {
        const result = await db.query('SELECT * FROM main_database ORDER BY sr_no DESC');
        const formattedRows = result.rows.map(row => ({
            srNo: row.sr_no,
            orderNo: row.order_no || '-',
            memberId: row.member_id,
            name: row.name,
            orderDate: row.order_date,
            pv: row.pv,
            amount: row.amount,
            tracking: row.tracking || '',
            pincode: row.pincode || '-',
            deliveryStatus: row.delivery_status || 'Pending'
        }));
        res.render('admin/master_database', { entries: formattedRows });
    } catch (error) {
        console.error("Fetch Master Database Error:", error);
        res.send("Error reading database: " + error.message);
    }
});

// 📑 Admin Content & PDF Manager View
router.get('/content-manager', checkAdmin, async (req, res) => {
    try {
        const result = await db.query('SELECT * FROM content_pdf ORDER BY id DESC');
        const formattedPdfs = result.rows.map(row => {
            let fileSizeStr = 'PDF File';
            try {
                let candidateLocalName = row.filename || '';
                if (candidateLocalName.startsWith('http')) {
                    const parts = candidateLocalName.split('/');
                    candidateLocalName = parts[parts.length - 1];
                } else if (candidateLocalName.startsWith('/uploads/')) {
                    candidateLocalName = candidateLocalName.replace('/uploads/', '');
                }

                const fullPath = path.join(__dirname, '..', 'public', 'uploads', candidateLocalName);
                if (fs.existsSync(fullPath)) {
                    const stats = fs.statSync(fullPath);
                    const bytes = stats.size;
                    if (bytes >= 1048576) {
                        fileSizeStr = (bytes / 1048576).toFixed(2) + ' MB';
                    } else {
                        fileSizeStr = (bytes / 1024).toFixed(1) + ' KB';
                    }
                }
            } catch (e) { }

            return {
                ...row,
                viewUrl: `/api/documents/view/${row.id}`,
                downloadUrl: `/api/documents/download/${row.id}`,
                fileUrl: `/api/documents/view/${row.id}`,
                isCloud: row.filename && row.filename.startsWith('http'),
                fileSize: fileSizeStr,
                uploadDate: row.upload_date || 'N/A'
            };
        });

        const stats = {
            total: formattedPdfs.length,
            plans: formattedPdfs.filter(p => p.category === 'BUSINESS_PLAN').length,
            catalogs: formattedPdfs.filter(p => p.category === 'PRODUCT_CATALOG').length,
            others: formattedPdfs.filter(p => p.category !== 'BUSINESS_PLAN' && p.category !== 'PRODUCT_CATALOG').length
        };

        res.render('admin/content_manager', { pdfs: formattedPdfs, stats });
    } catch (error) {
        console.error("Fetch Content PDFs Error:", error);
        res.render('admin/content_manager', {
            pdfs: [],
            stats: { total: 0, plans: 0, catalogs: 0, others: 0 }
        });
    }
});

// ➕ Admin Add Product View
router.get('/add-product', checkAdmin, (req, res) => {
    res.render('admin/add_product');
});

// 🛍️ Admin View & Edit Products View
router.get('/view-products', checkAdmin, async (req, res) => {
    try {
        const result = await db.query('SELECT * FROM avira_products ORDER BY id DESC');
        res.render('admin/view_products', { products: result.rows });
    } catch (error) {
        console.error("View Products Route Error:", error);
        res.status(500).send("Server error: Unable to load products.");
    }
});

// ⚙️ Admin Settings & Bot Configuration View
router.get('/settings', checkAdmin, async (req, res) => {
    try {
        const orderSyncBot = require('../config/order_sync');
        const result = await db.query('SELECT * FROM box_presets ORDER BY id DESC').catch(() => ({ rows: [] }));
        const syncStatus = await orderSyncBot.getStatus();
        const dbInfo = db.getDbInfo ? db.getDbInfo() : null;

        // System & Server Runtime Diagnostics
        const mem = process.memoryUsage();
        const uptimeSec = Math.floor(process.uptime());
        const days = Math.floor(uptimeSec / 86400);
        const hours = Math.floor((uptimeSec % 86400) / 3600);
        const mins = Math.floor((uptimeSec % 3600) / 60);
        const uptimeFormatted = `${days > 0 ? days + 'd ' : ''}${hours}h ${mins}m`;

        const { APP_VERSION } = require('../config/version');
        const serverStats = {
            appVersion: APP_VERSION,
            nodeVersion: process.version,
            platform: process.platform,
            arch: process.arch,
            uptimeSeconds: uptimeSec,
            uptimeFormatted,
            memoryRssMb: Math.round(mem.rss / (1024 * 1024)),
            heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024)),
            pid: process.pid,
            environment: process.env.NODE_ENV || 'production'
        };

        res.render('admin/settings', {
            presets: result.rows,
            syncStatus,
            dbInfo,
            serverStats
        });
    } catch (err) {
        console.error("Admin Settings Error:", err);
        res.render('admin/settings', { presets: [], syncStatus: null, dbInfo: null, serverStats: null });
    }
});

// 📜 Admin Unified Log Monitor View (Software Main Logs, WhatsApp CRM Bot, AviraGlobal Bot)
router.get('/log-monitor', checkAdmin, async (req, res) => {
    try {
        const logger = require('../config/logger');
        const tab = (req.query.tab || 'system').toLowerCase();
        const stats = logger.getStats();
        res.render('admin/log_monitor', { activeTab: tab, stats });
    } catch (err) {
        console.error("Log Monitor Route Error:", err);
        res.render('admin/log_monitor', { activeTab: 'system', stats: {} });
    }
});

// 🤖 Dedicated Bot Management Consoles (1. Analysis Bot, 2. Order Bot, 3. Tracking Update Bot)
async function renderBotConsolePage(req, res, { botKey, viewName, modulePath }) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
        const bot = require(modulePath);
        const logger = require('../config/logger');
        const [botStatus, logStats] = await Promise.all([
            bot.getStatus(),
            Promise.resolve(logger.getStats())
        ]);
        res.render(viewName, { botStatus, logStats, activeBot: botKey });
    } catch (err) {
        console.error(`Bot Console (${botKey}) Render Error:`, err);
        res.render(viewName, { botStatus: null, logStats: {}, activeBot: botKey, loadError: err.message });
    }
}

router.get('/bots', checkAdmin, (req, res) => {
    res.redirect('/admin/bots/analysis');
});

router.get('/bots/analysis', checkAdmin, (req, res) => renderBotConsolePage(req, res, {
    botKey: 'analysis',
    viewName: 'admin/bot_analysis',
    modulePath: '../config/analysis_bot'
}));

router.get('/bots/order', checkAdmin, (req, res) => renderBotConsolePage(req, res, {
    botKey: 'order',
    viewName: 'admin/bot_order',
    modulePath: '../config/order_sync'
}));

router.get('/bots/tracking', checkAdmin, (req, res) => renderBotConsolePage(req, res, {
    botKey: 'tracking',
    viewName: 'admin/bot_tracking',
    modulePath: '../config/avg_tracking_push_bot'
}));

router.get('/bots/indiapost', checkAdmin, (req, res) => renderBotConsolePage(req, res, {
    botKey: 'indiapost',
    viewName: 'admin/bot_indiapost',
    modulePath: '../config/indiapost_bot'
}));

// 📊 Admin Weekly Business & Profit Analysis View (Avira Control /AVGControl/weekly)
router.get('/weekly-report', checkAdmin, async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
        const { fetchAndSyncWeeklyReport } = require('../config/weekly_report_parser');
        const report = await fetchAndSyncWeeklyReport({
            from: req.query.from,
            to: req.query.to,
            mode: req.query.mode || 'live'
        });
        res.render('admin/weekly_report', { report });
    } catch (err) {
        console.error('Weekly Report Route Error:', err);
        res.render('admin/weekly_report', {
            report: {
                success: false,
                source: 'error',
                warning: err.message || 'Unable to load weekly report',
                syncedAt: null,
                range: { from: req.query.from || '', to: req.query.to || '' },
                kpis: { totalBusiness: 0, totalIncomePaid: 0, totalCost: 0, totalGst: 0, netProfit: 0, weeksCount: 0 },
                summary: {
                    weeksCount: 0, profitableWeeksCount: 0, lossWeeksCount: 0,
                    totalShippingCharge: 0, totalGrossIncome: 0, totalTds: 0,
                    totalAdminCharge: 0, totalRepurchase: 0, totalDeductions: 0,
                    netMarginPct: 0, payoutRatioPct: 0, costRatioPct: 0, gstRatioPct: 0, shippingRatioPct: 0,
                    avgWeeklyBusiness: 0, avgWeeklyProfit: 0,
                    bestWeek: null, worstWeek: null, peakBusinessWeek: null
                },
                incomeBreakdown: [],
                weeks: [],
                chronologicalWeeks: [],
                daily: { seriesAsc: [], seriesDesc: [], summary: {}, stateBreakdown: [], statusBreakdown: [], weekdayBreakdown: [] },
                monthly: { seriesAsc: [], seriesDesc: [], gstSummaryOfficial: [], summary: {} },
                dashboard: null,
                sharkTank: { runRates: {}, pnl: {}, unitEconomics: {}, customerHealth: {} }
            }
        });
    }
});

// 📦 Admin Warehouse Stock Management View
router.get('/stock', checkAdmin, async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
        const stockManager = require('../config/stock_manager');
        const overview = await stockManager.getStockOverview();
        res.render('admin/stock', { overview });
    } catch (err) {
        console.error('Admin Stock Page Error:', err);
        res.render('admin/stock', {
            overview: {
                kpis: { totalSkus: 0, totalPhysicalUnits: 0, totalReservedUnits: 0, totalSellingValue: 0, totalCostValue: 0, lowStockCount: 0, outOfStockCount: 0, pendingReturnsCount: 0, unmatchedCount: 0 },
                products: [],
                pickingList: [],
                pendingReturns: [],
                recentLedger: [],
                unmatchedItems: []
            },
            loadError: err.message
        });
    }
});

// 📦 Admin Consignment-Wise Article Report View (Fast summary load + on-demand parcel drill-down)
router.get('/article-report', checkAdmin, async (req, res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    const complaintMeta = require('../config/indiapost_complaint_excel');
    const complaintOptions = {
        serviceNames: complaintMeta.COMPLAINT_SERVICE_NAMES,
        defaultServiceName: complaintMeta.DEFAULT_COMPLAINT_SERVICE_NAME,
        complaintTypes: complaintMeta.COMPLAINT_TYPES,
        defaultComplaintType: complaintMeta.DEFAULT_COMPLAINT_TYPE,
        maxRecords: complaintMeta.MAX_COMPLAINT_RECORDS,
        maxDescriptionLength: complaintMeta.MAX_DESCRIPTION_LENGTH
    };
    try {
        const { getConsignmentSummary } = require('../config/article_report');
        const indiaPostBot = require('../config/indiapost_bot');
        const [report] = await Promise.all([
            getConsignmentSummary({
                search: req.query.search || '',
                latestLimit: Number(req.query.latestLimit) || 30,
                forceRefresh: req.query.refresh === '1'
            }),
            indiaPostBot.ensureSettingsLoaded()
        ]);
        const botStatus = indiaPostBot.getDisplayBotStatus();
        res.render('admin/article_report', {
            report,
            botStatus,
            complaintOptions,
            initialConsignment: req.query.consignment || null
        });
    } catch (err) {
        console.error('Admin Article Report Error:', err);
        res.render('admin/article_report', {
            report: {
                kpis: {
                    totalArticles: 0,
                    uniqueBarcodes: 0,
                    totalConsignments: 0,
                    deliveredCount: 0,
                    outForDeliveryCount: 0,
                    inTransitCount: 0,
                    dispatchedCount: 0,
                    returnedCount: 0,
                    pendingCount: 0,
                    botSkippedBarcodes: 0,
                    botActiveTrackBarcodes: 0,
                    aviraDeliveredMismatchCount: 0,
                    todayDateLabel: '',
                    todayShortDateLabel: '',
                    todayDeliveredCount: 0,
                    todayExpectedDeliveredCount: 0,
                    todayExpectedPendingOfdCount: 0,
                    avgDeliveryDays: null,
                    avgDispatchDays: null,
                    stuckActiveCount: 0,
                    stuck15PlusCount: 0,
                    stuck15PlusBarcodesCount: 0
                },
                consignments: [],
                latestDelivered: [],
                totalDeliveredCount: 0,
                recentDeliveryDates: [],
                performanceReport: {
                    speedSummary: { avgDeliveryDays: null, fastestDays: null, slowestDays: null, deliveredWithDaysCount: 0, avgDispatchDays: null, dispatchMeasuredCount: 0, buckets: { fast_0_3: 0, normal_4_5: 0, slow_6_8: 0, very_slow_9_plus: 0 } },
                    agingSummary: { activeMeasuredCount: 0, stuckCount: 0, issueCount: 0, buckets: { fresh_0_3: 0, mid_4_7: 0, aging_8_plus: 0 } },
                    states: [],
                    hotspots: []
                },
                returnNotifications: { notifications: [], unreadCount: 0, totalCount: 0 }
            },
            botStatus: null,
            complaintOptions,
            initialConsignment: null,
            loadError: err.message
        });
    }
});

// 📄 Admin Bill Uploader & Converter View (Temporarily Locked)
router.get('/bill-uploader', checkAdmin, (req, res) => {
    res.redirect('/admin/home?locked=bill-combo');
});

// 🎛️ Admin Manage Combo Presets View (Temporarily Locked)
router.get('/manage-combos', checkAdmin, (req, res) => {
    res.redirect('/admin/home?locked=bill-combo');
});

module.exports = router;

