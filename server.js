require('./config/dns_resilience');
const express = require('express');
const bodyParser = require('body-parser');
const compression = require('compression');
const path = require('path');
const fs = require('fs');
const https = require('https');
const session = require('express-session');
require('dotenv').config();

const db = require('./db');
const { APP_VERSION, APP_SHORT_VERSION } = require('./config/version');
const memberRoutes = require('./routes/member.routes');
const adminRoutes = require('./routes/admin.routes');
const adminApiRoutes = require('./routes/admin.api.routes');

const app = express();
const PORT = process.env.PORT || 3000;

// ⚡ Security & Cloud Proxy Optimizations
app.disable('x-powered-by');
app.set('trust proxy', 1);

// 🚀 HTTP Response Compression (Gzip / Brotli for 70-80% smaller payloads)
app.use(compression({
    level: 6,
    threshold: 1024, // Compress responses above 1KB
    filter: (req, res) => {
        if (req.headers['x-no-compression'] || (req.headers.accept && req.headers.accept.includes('text/event-stream'))) return false;
        return compression.filter(req, res);
    }
}));

// ⚡ Dynamic Safe Path Resolution for Views & Static Assets (Universal for Vercel & Container)
const viewsDir = fs.existsSync(path.join(process.cwd(), 'views'))
    ? path.join(process.cwd(), 'views')
    : path.join(__dirname, 'views');

const publicDir = fs.existsSync(path.join(process.cwd(), 'public'))
    ? path.join(process.cwd(), 'public')
    : path.join(__dirname, 'public');

// ⚡ View Engine Configuration
app.set('view engine', 'ejs');
app.set('views', viewsDir);

// 📁 Static Assets Configuration with Cache Headers for High Speed
app.use(express.static(publicDir, {
    maxAge: '1d',
    etag: true
}));
app.use('/uploads', express.static(path.join(publicDir, 'uploads'), {
    maxAge: '7d',
    etag: true
}));

// 📦 High Capacity Request Parsing Middleware (Supports large Excel & Batch uploads)
app.use(bodyParser.urlencoded({ extended: true, limit: '50mb' }));
app.use(bodyParser.json({ limit: '50mb' }));

// 🔐 Session Management
app.use(session({
    secret: process.env.SESSION_SECRET || 'avira-secret-key-2026',
    resave: false,
    saveUninitialized: false,
    cookie: { 
        maxAge: 30 * 24 * 60 * 60 * 1000, // 30 Days Persistent Session
        httpOnly: true,
        sameSite: 'lax'
    }
}));

// 🗄️ Active Database & Release Information Engine (Available across all EJS Views)
app.use((req, res, next) => {
    res.locals.dbInfo = db.getDbInfo();
    res.locals.appVersion = APP_VERSION;
    res.locals.appShortVersion = APP_SHORT_VERSION;
    next();
});

// 🚀 Register Modular Route Handlers
const trackingApiHandler = require('./api/tracking');
const orderTrackingApiHandler = require('./api/order-tracking');

app.all(['/api/tracking', '/api/tracking/:id', '/v1/api/data/tracking', '/v1/api/data/tracking/:id'], (req, res) => {
    if (req.params.id) req.query.id = req.params.id;
    return trackingApiHandler(req, res);
});

app.all(['/api/order-tracking', '/api/order-tracking/:order_no'], (req, res) => {
    if (req.params.order_no) req.query.order_no = req.params.order_no;
    return orderTrackingApiHandler(req, res);
});

app.use('/admin/api', adminApiRoutes);
app.use('/admin', adminRoutes);
app.use('/', memberRoutes);

// 404 Handler for undefined routes
app.use((req, res) => {
    res.status(404).render('member/home', { 
        businessPlan: '#', 
        catalog: '#' 
    });
});

// 🛡️ Global Error Handler (Prevents server crashes on runtime errors)
app.use((err, req, res, next) => {
    console.error('🔥 Global Server Error:', err.stack || err.message);
    if (res.headersSent) return next(err);
    if (req.xhr || req.path.startsWith('/admin/api') || req.path.startsWith('/api')) {
        return res.status(500).json({ success: false, msg: 'Server error: ' + (err.message || 'Internal Error') });
    }
    res.status(500).send('Internal Server Error. Please refresh.');
});

// 🛡️ Unhandled Process Protection (Ensures 100% uptime under load)
process.on('uncaughtException', (err) => {
    console.error('⚠️ Uncaught Exception:', err.message || err);
});
process.on('unhandledRejection', (reason) => {
    console.error('⚠️ Unhandled Rejection:', reason);
});

// 🌐 Server Boot & Auto Index Optimization
if (!process.env.VERCEL) {
    app.listen(PORT, async () => {
        console.log(`✅ AviraCare High-Performance System ${APP_SHORT_VERSION} (${APP_VERSION}) running on port ${PORT}`);
        // Auto-verify and create DB indexes on startup
        try {
            await db.initIndexes();
        } catch (e) {
            console.warn('DB index init error:', e.message);
        }

        // 📊 Load Analysis & Executive Intelligence Bot (PAUSED by default until started)
        try {
            const analysisBot = require('./config/analysis_bot');
            analysisBot.startBackgroundBot();
        } catch (e) {
            console.warn('Avira Analysis Bot init error:', e.message);
        }

        // 🤖 Start Avira Live Order Auto-Sync Bot
        try {
            const orderSyncBot = require('./config/order_sync');
            orderSyncBot.startBackgroundBot();
        } catch (e) {
            console.warn('Avira Order Sync Bot init error:', e.message);
        }

        // 🚀 Load Avira Global Tracking Push Bot state (PAUSED by default until enabled)
        try {
            const avgTrackingBot = require('./config/avg_tracking_push_bot');
            avgTrackingBot.startBackgroundBot();
        } catch (e) {
            console.warn('Avira Tracking Push Bot init error:', e.message);
        }

        // 📮 Load India Post Customer Portal Bot (PAUSED by default until enabled)
        try {
            const indiaPostBot = require('./config/indiapost_bot');
            indiaPostBot.startBackgroundBot();
        } catch (e) {
            console.warn('India Post Bot init error:', e.message);
        }
    });
}

// 🔄 Auto Keep-Alive Heartbeat for Cloud Deployments (optional, disabled on Vercel)
if (process.env.APP_URL && !process.env.VERCEL) {
    setInterval(() => {
        https.get(process.env.APP_URL, () => {
            // ping success
        }).on('error', () => {
            // quiet error logging
        });
    }, 300000); // 5 minutes
}

module.exports = app;

