const { APP_VERSION, APP_SHORT_VERSION } = require('../config/version');

module.exports = (req, res) => {
    res.json({
        pong: true,
        version: APP_VERSION,
        release: APP_SHORT_VERSION,
        hasDbUrl: Boolean(process.env.DATABASE_URL),
        dbHost: process.env.DATABASE_URL ? process.env.DATABASE_URL.split('@')[1]?.split('/')[0] : null,
        nodeVersion: process.version
    });
};
