/**
 * Central application release metadata sourced from package.json.
 */
const pkg = require('../package.json');

const APP_VERSION = String(pkg.version || '2.2.0').trim();
const versionParts = APP_VERSION.split('.');
const APP_SHORT_VERSION = `v${versionParts[0] || '2'}.${versionParts[1] || '2'}`;

module.exports = {
    APP_VERSION,
    APP_SHORT_VERSION
};
