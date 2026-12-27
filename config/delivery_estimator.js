/**
 * Delivery Distance (km) & 2-3 Day Expected Delivery Date Estimator
 * Combines Supabase `pincodes` (19k+ India Post offices), `@devzoy/indian-pincode-geo`
 * offline coordinates, and historical state transit averages from `orders_master`.
 */

let geo = null;
try { geo = require('@devzoy/indian-pincode-geo'); } catch (_) {}
const staticCentroidsData = require('./pincode_centroids.json');
const STATIC_CENTROIDS = staticCentroidsData?.centroids || {};
const STATIC_SCALE = Number(staticCentroidsData?.scale) || 100000;
const db = require('../db');
const {
    parseCalendarParts,
    getTodayIstInfo,
    normalizeStateKeyRaw,
    MONTHS_SHORT
} = require('./article_report');

const EARTH_RADIUS_KM = 6371;
const ROAD_CIRCUITY_FACTOR = 1.22;
const ORIGIN_SURAT_PINCODE = '395003';
const DEFAULT_NATIONAL_TRANSIT_DAYS = 5;
const PIN_CACHE_TTL_MS = 30 * 60 * 1000;
const TRANSIT_CACHE_TTL_MS = 15 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const CITY_NAME_ALIASES = {
    PRAYAGRAJ: 'ALLAHABAD',
    BENGALURU: 'BANGALORE',
    MYSURU: 'MYSORE',
    BELAGAVI: 'BELGAUM',
    KALABURAGI: 'GULBARGA',
    SHIVAMOGGA: 'SHIMOGA',
    TUMAKURU: 'TUMKUR',
    VIJAYAPURA: 'BIJAPUR',
    HUBBALLI: 'HUBLI',
    MANGALURU: 'MANGALORE',
    GURUGRAM: 'GURGAON',
    NARMADAPURAM: 'HOSHANGABAD',
    AYODHYA: 'FAIZABAD',
    BARODA: 'VADODARA',
    BOMBAY: 'MUMBAI',
    CALCUTTA: 'KOLKATA',
    MADRAS: 'CHENNAI',
    POONA: 'PUNE',
    DOHAD: 'DAHOD',
    BENARES: 'VARANASI'
};

const STATE_EQUIV_GROUPS = {
    'ANDHRA PRADESH': ['ANDHRA PRADESH', 'TELANGANA'],
    TELANGANA: ['TELANGANA', 'ANDHRA PRADESH'],
    DELHI: ['DELHI', 'NEW DELHI'],
    ODISHA: ['ODISHA', 'ORISSA'],
    UTTARAKHAND: ['UTTARAKHAND', 'UTTARANCHAL'],
    PUDUCHERRY: ['PUDUCHERRY', 'PONDICHERRY']
};

const OFFICE_STRIP_REGEX = /\b(?:NODAL\s+DELIVERY\s+CENTRE|PARCEL\s+HUB|RMS\s+COUNTER|BNPL\s+OFFICE|RS\s+TMO|AP\s+TMO|SET\s*\d+|TMO|RMS|BNPL|NSH|IDC|NDC|CPC|BPC|ICH|HUB|AMPC|TBC|DPC|PH|P\.H\.|COUNTER|PARCEL|MAIL|INTEGRATED|OFFICE|CENTRE|CENTER|SORTING|DIVISION|D\.?S\.?O\.?|G\.?P\.?O\.?|H\.?O\.?|S\.?O\.?|B\.?O\.?|P\.?O\.?)\b/gi;

let pincodeIndexCache = null;
let pincodeIndexPromise = null;
let pincodeIndexLoadedAt = 0;

let stateStatsCache = null;
let stateStatsPromise = null;
let stateStatsLoadedAt = 0;

function extractPin6(raw) {
    const m = String(raw || '').match(/\b([1-9][0-9]{5})\b/);
    return m ? m[1] : '';
}

function normalizeCityToken(raw) {
    let s = String(raw || '')
        .toUpperCase()
        .replace(/\(.*?\)/g, ' ')
        .replace(OFFICE_STRIP_REGEX, ' ')
        .replace(/[^A-Z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (!s) return '';
    return CITY_NAME_ALIASES[s] || s;
}

function classifyOfficeRank(rawAddress) {
    const up = String(rawAddress || '').toUpperCase();
    if (/\b(?:G\.?P\.?O\.?|H\.?O\.?)\b/.test(up)) return 3;
    if (/\b(?:D\.?S\.?O\.?|S\.?O\.?)\b/.test(up)) return 2;
    return 1;
}

function addUtcDays(utcMs, deltaDays) {
    return utcMs + (deltaDays * MS_PER_DAY);
}

function formatIstShortDate(utcMs) {
    const d = new Date(utcMs);
    const day = String(d.getUTCDate()).padStart(2, '0');
    const mo = MONTHS_SHORT[d.getUTCMonth()];
    return `${day} ${mo}`;
}

function formatDateRangeLabel(minUtcMs, maxUtcMs) {
    if (!Number.isFinite(minUtcMs) || !Number.isFinite(maxUtcMs)) return '';
    const d1 = new Date(minUtcMs);
    const d2 = new Date(maxUtcMs);
    if (minUtcMs >= maxUtcMs) return formatIstShortDate(minUtcMs);
    if (d1.getUTCMonth() === d2.getUTCMonth() && d1.getUTCFullYear() === d2.getUTCFullYear()) {
        return `${String(d1.getUTCDate()).padStart(2, '0')} – ${String(d2.getUTCDate()).padStart(2, '0')} ${MONTHS_SHORT[d1.getUTCMonth()]}`;
    }
    return `${formatIstShortDate(minUtcMs)} – ${formatIstShortDate(maxUtcMs)}`;
}

function haversineKm(c1, c2) {
    if (!c1 || !c2) return null;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(c2.latitude - c1.latitude);
    const dLon = toRad(c2.longitude - c1.longitude);
    const a = Math.sin(dLat / 2) ** 2
        + Math.cos(toRad(c1.latitude)) * Math.cos(toRad(c2.latitude)) * Math.sin(dLon / 2) ** 2;
    return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function getCentroidSafe(pin) {
    const raw = STATIC_CENTROIDS[pin];
    if (Array.isArray(raw) && raw.length >= 2) {
        return { latitude: raw[0] / STATIC_SCALE, longitude: raw[1] / STATIC_SCALE };
    }
    if (geo && typeof geo.getCentroid === 'function') {
        try {
            const c = geo.getCentroid(pin);
            if (c && Number.isFinite(c.latitude) && Number.isFinite(c.longitude)) return c;
        } catch (_) {}
    }
    return null;
}

function lookupGeoOfficesSafe(pin) {
    if (geo && typeof geo.lookup === 'function') {
        try {
            const list = geo.lookup(pin);
            return Array.isArray(list) ? list : [];
        } catch (_) {}
    }
    return [];
}

function getDistrictPincodesSafe(district) {
    if (geo && typeof geo.getPincodes === 'function') {
        try {
            const list = geo.getPincodes({ district });
            return Array.isArray(list) ? list : [];
        } catch (_) {}
    }
    return [];
}

/**
 * Resolves coordinates for any valid 6-digit Indian pincode with prefix neighbor fallback.
 */
function resolvePincodeCoords(rawPin) {
    const pin = extractPin6(rawPin);
    if (!pin) return null;

    const exact = getCentroidSafe(pin);
    if (exact) return exact;

    const num = Number(pin);
    for (const prefixLen of [5, 4, 3]) {
        const prefix = pin.slice(0, prefixLen);
        for (let offset = 1; offset <= 35; offset++) {
            for (const cand of [num - offset, num + offset]) {
                const candStr = String(cand);
                if (candStr.length === 6 && candStr.startsWith(prefix)) {
                    const c = getCentroidSafe(candStr);
                    if (c) return c;
                }
            }
        }
    }
    return null;
}

function getMaxSpreadKm(entries) {
    if (!entries || entries.length <= 1) return 0;
    let firstCoord = null;
    let maxKm = 0;
    for (const item of entries) {
        const c = resolvePincodeCoords(item.pincode);
        if (!c) continue;
        if (!firstCoord) {
            firstCoord = c;
            continue;
        }
        const d = haversineKm(firstCoord, c) || 0;
        if (d > maxKm) maxKm = d;
        if (maxKm > 85) return maxKm;
    }
    return maxKm;
}

function pushMapArray(map, key, val) {
    if (!key) return;
    let arr = map.get(key);
    if (!arr) {
        arr = [];
        map.set(key, arr);
    }
    arr.push(val);
}

/**
 * Builds an in-memory lookup index from PostgreSQL `pincodes` (cached 30 min).
 */
async function getPincodeIndex() {
    if (pincodeIndexCache && (Date.now() - pincodeIndexLoadedAt) < PIN_CACHE_TTL_MS) {
        return pincodeIndexCache;
    }
    if (pincodeIndexPromise) return pincodeIndexPromise;

    pincodeIndexPromise = (async () => {
        const res = await db.query(`
            SELECT TRIM(pincode) AS pincode,
                   UPPER(TRIM(COALESCE(address, ''))) AS address,
                   UPPER(TRIM(COALESCE(city, ''))) AS city,
                   UPPER(TRIM(COALESCE(state, ''))) AS state
            FROM pincodes
            WHERE pincode ~ '^[1-9][0-9]{5}$'
        `).catch(() => ({ rows: [] }));

        const byPincode = new Map();
        const byOffice = new Map();
        const byCity = new Map();
        const byCityFirstWord = new Map();

        for (const r of res.rows) {
            const pin = r.pincode;
            const rawAddress = r.address;
            const cleanOffice = normalizeCityToken(rawAddress);
            const cleanCity = normalizeCityToken(r.city);
            const stateKey = normalizeStateKeyRaw(r.state);
            const rank = classifyOfficeRank(rawAddress);

            const entry = { pincode: pin, rawAddress, cleanOffice, cleanCity, stateKey, rank };
            pushMapArray(byPincode, pin, entry);
            pushMapArray(byOffice, cleanOffice, entry);
            pushMapArray(byCity, cleanCity, entry);
            if (cleanCity && cleanCity.includes(' ')) {
                const firstWord = cleanCity.split(' ')[0];
                if (firstWord.length >= 4) {
                    pushMapArray(byCityFirstWord, firstWord, entry);
                }
            }
        }

        const built = { byPincode, byOffice, byCity, byCityFirstWord };
        pincodeIndexCache = built;
        pincodeIndexLoadedAt = Date.now();
        return built;
    })().finally(() => {
        pincodeIndexPromise = null;
    });

    return pincodeIndexPromise;
}

/**
 * Computes average delivered transit duration (booked -> delivered) per state from `orders_master`.
 */
async function getStateTransitStats() {
    if (stateStatsCache && (Date.now() - stateStatsLoadedAt) < TRANSIT_CACHE_TTL_MS) {
        return stateStatsCache;
    }
    if (stateStatsPromise) return stateStatsPromise;

    stateStatsPromise = (async () => {
        const res = await db.query(`
            SELECT
                UPPER(TRIM(COALESCE(om.state, pin.state, ''))) AS raw_state,
                om.india_post_booked_date AS booked_date,
                om.india_post_delivery_date AS delivery_date
            FROM orders_master om
            LEFT JOIN LATERAL (
                SELECT state FROM pincodes p
                WHERE om.pincode IS NOT NULL AND TRIM(om.pincode) != '' AND TRIM(p.pincode) = TRIM(om.pincode)
                ORDER BY p.id ASC
                LIMIT 1
            ) pin ON true
            WHERE om.india_post_status ILIKE '%Delivered%'
              AND om.india_post_status NOT ILIKE '%Non%Deliver%'
              AND om.india_post_status NOT ILIKE '%Undeliver%'
              AND om.india_post_booked_date IS NOT NULL
              AND om.india_post_delivery_date IS NOT NULL
        `).catch(() => ({ rows: [] }));

        const buckets = new Map();
        let totalDays = 0;
        let totalCnt = 0;

        for (const r of res.rows) {
            const b = parseCalendarParts(r.booked_date);
            const d = parseCalendarParts(r.delivery_date);
            if (!b || !d) continue;
            const diffDays = Math.round((Date.UTC(d.year, d.month - 1, d.day) - Date.UTC(b.year, b.month - 1, b.day)) / MS_PER_DAY);
            if (diffDays < 0 || diffDays > 30) continue;

            const stKey = normalizeStateKeyRaw(r.raw_state);
            if (stKey) {
                const agg = buckets.get(stKey) || { sum: 0, count: 0 };
                agg.sum += diffDays;
                agg.count++;
                buckets.set(stKey, agg);
            }
            totalDays += diffDays;
            totalCnt++;
        }

        const stateAvgDays = new Map();
        for (const [k, agg] of buckets.entries()) {
            if (agg.count >= 2) {
                stateAvgDays.set(k, Math.min(9, Math.max(2, agg.sum / agg.count)));
            }
        }
        const nationalAvg = totalCnt > 0
            ? Math.min(8, Math.max(3, totalDays / totalCnt))
            : DEFAULT_NATIONAL_TRANSIT_DAYS;

        const built = { stateAvgDays, nationalAvg };
        stateStatsCache = built;
        stateStatsLoadedAt = Date.now();
        return built;
    })().finally(() => {
        stateStatsPromise = null;
    });

    return stateStatsPromise;
}

function getStateMatchSet(stateRaw) {
    const key = normalizeStateKeyRaw(stateRaw);
    if (!key) return new Set();
    return new Set(STATE_EQUIV_GROUPS[key] || [key]);
}

function pickBestRankEntry(entries) {
    if (!entries || entries.length === 0) return null;
    const sorted = [...entries].sort((a, b) => (b.rank - a.rank) || a.pincode.localeCompare(b.pincode));
    return sorted[0];
}

function extractScanDetailsFromEvent(rawEvent) {
    const ev = String(rawEvent || '').trim();
    if (!ev) return { officeRaw: '', scanDateUtcMs: null };
    const parts = ev.split('·').map((s) => s.trim()).filter(Boolean);
    let officeRaw = '';
    let scanDateUtcMs = null;

    if (parts.length >= 2 && !/^\d{1,2}[\/\-]\d{1,2}[\/\-]\d{4}/.test(parts[1])) {
        officeRaw = parts[1];
    }
    for (const part of parts) {
        const dp = parseCalendarParts(part);
        if (dp) {
            scanDateUtcMs = Date.UTC(dp.year, dp.month - 1, dp.day);
        }
    }
    return { officeRaw, scanDateUtcMs };
}

function isTransitHubString(rawOffice) {
    return /\b(?:RMS|TMO|NSH|IDC|NDC|CPC|BPC|ICH|AMPC|TBC|DPC|PH|P\.H\.|HUB|G\.?P\.?O\.?|H\.?O\.?|D\.?S\.?O\.?|PARCEL\s+HUB|NODAL\s+DELIVERY)\b/i.test(String(rawOffice || ''));
}

function isLocalArrivalEvent(rawEvent) {
    return /\b(?:Received at Destination|Invoiced to BO|Item Received at Delivery|Out for Delivery)\b/i.test(String(rawEvent || ''));
}

/**
 * Resolves a courier scan office string into a 6-digit pincode using Supabase `pincodes`
 * and `@devzoy/indian-pincode-geo` with destination disambiguation so duplicate BO/SO names are never mislocated.
 */
function resolveScanOfficePincode(pinIdx, scanOfficeRaw, destContext = {}) {
    if (!scanOfficeRaw) return { pincode: '', isLocalDest: false };

    const embedded = extractPin6(scanOfficeRaw);
    if (embedded) {
        return { pincode: embedded, isLocalDest: embedded === destContext.destPin };
    }

    const core = normalizeCityToken(scanOfficeRaw);
    if (!core || core.length < 3) return { pincode: '', isLocalDest: false };

    const destPin = extractPin6(destContext.destPin);
    const destStateSet = getStateMatchSet(destContext.destState);
    const destCity = normalizeCityToken(destContext.destCity);
    const destOffice = normalizeCityToken(destContext.destination);

    // 1. Check whether the parcel is already scanned at one of customer's destination pincode post offices (incl. BOs)
    if (destPin) {
        const destEntries = pinIdx.byPincode.get(destPin) || [];
        const localHit = destEntries.find((e) => e.cleanOffice === core || core.includes(e.cleanOffice));
        if (localHit) {
            return { pincode: destPin, isLocalDest: true };
        }
        const geoOffices = lookupGeoOfficesSafe(destPin);
        const geoHit = geoOffices.find((o) => {
            const norm = normalizeCityToken(o?.officeName);
            return norm && (norm === core || core.includes(norm) || norm.includes(core));
        });
        if (geoHit) {
            return { pincode: destPin, isLocalDest: true };
        }
    }

    // 1b. If scan event explicitly states arrival at destination/BO and matches destination office, treat as local
    if (destPin && isLocalArrivalEvent(destContext.rawEvent) && destOffice && (core === destOffice || destOffice.includes(core))) {
        return { pincode: destPin, isLocalDest: true };
    }

    // 2. Origin/Gujarat sorting hubs (avoid matching unrelated "SURATGANJ" etc.)
    if (core.includes('SURAT')) {
        return { pincode: ORIGIN_SURAT_PINCODE, isLocalDest: destPin.startsWith('395') };
    }
    if (core.includes('VADODARA') || core.includes('BARODA')) {
        return { pincode: '390001', isLocalDest: destPin.startsWith('390') };
    }

    // Candidate tokens: full core + individual meaningful words (e.g. "BASANTPUR SIWAN" -> "BASANTPUR", "SIWAN")
    const words = core.split(' ').filter((w) => w.length >= 3);
    const candidates = [core];
    if (words.length >= 2) {
        candidates.push(...words);
    }

    // 3. Exact office or city match constrained to destination state first (resolves "Kalyanpur BO", "Rohini")
    if (destStateSet.size > 0) {
        for (const tok of candidates) {
            const officeHits = (pinIdx.byOffice.get(tok) || []).filter((e) => destStateSet.has(e.stateKey));
            if (officeHits.length > 0) {
                if (officeHits.length === 1 || getMaxSpreadKm(officeHits) <= 85) {
                    const best = pickBestRankEntry(officeHits);
                    return { pincode: best.pincode, isLocalDest: best.pincode === destPin || tok === destCity };
                }
                if (destPin) {
                    const nearHits = officeHits.filter((e) => e.pincode.slice(0, 2) === destPin.slice(0, 2));
                    if (nearHits.length > 0 && getMaxSpreadKm(nearHits) <= 85) {
                        const best = pickBestRankEntry(nearHits);
                        return { pincode: best.pincode, isLocalDest: best.pincode === destPin };
                    }
                }
            }

            const cityHits = (pinIdx.byCity.get(tok) || []).filter((e) => destStateSet.has(e.stateKey));
            if (cityHits.length > 0 && getMaxSpreadKm(cityHits) <= 85) {
                const best = pickBestRankEntry(cityHits);
                return { pincode: best.pincode, isLocalDest: best.pincode === destPin || tok === destCity };
            }
        }
    }

    // Never fall through cross-state matching for rural Branch Offices (BO) unless explicitly arriving at destination PO
    const isBranchOfficeScan = /\bB\.?O\.?\b/i.test(scanOfficeRaw) && !isTransitHubString(scanOfficeRaw);
    if (isBranchOfficeScan) {
        if (destPin && isLocalArrivalEvent(destContext.rawEvent) && destOffice) {
            return { pincode: destPin, isLocalDest: true };
        }
        return { pincode: '', isLocalDest: false };
    }

    // 4. Nationwide hub/city lookup (major transit hubs like "New Delhi RS TMO", "Mumbai PH", "NDC Jaipur GPO", "IDC Panipat")
    for (const tok of candidates) {
        const officeHits = pinIdx.byOffice.get(tok) || [];
        const hubOrCityOfficeHits = officeHits.filter((e) => e.rank >= 2);
        if (hubOrCityOfficeHits.length > 0 && getMaxSpreadKm(hubOrCityOfficeHits) <= 85) {
            const best = pickBestRankEntry(hubOrCityOfficeHits);
            return { pincode: best.pincode, isLocalDest: best.pincode === destPin };
        }
        const cityHits = pinIdx.byCity.get(tok) || [];
        if (cityHits.length > 0 && getMaxSpreadKm(cityHits) <= 85) {
            const best = pickBestRankEntry(cityHits);
            return { pincode: best.pincode, isLocalDest: best.pincode === destPin };
        }
        const cityZoneHits = pinIdx.byCityFirstWord.get(tok) || [];
        if (cityZoneHits.length > 0 && getMaxSpreadKm(cityZoneHits) <= 85) {
            const best = pickBestRankEntry(cityZoneHits);
            return { pincode: best.pincode, isLocalDest: best.pincode === destPin };
        }
        const hoMatches = officeHits.filter((e) => e.rank >= 3);
        if (hoMatches.length > 0 && getMaxSpreadKm(hoMatches) <= 85) {
            const best = pickBestRankEntry(hoMatches);
            return { pincode: best.pincode, isLocalDest: best.pincode === destPin };
        }
    }

    // 5. District centroid fallback in @devzoy/indian-pincode-geo for major hubs (e.g. Allahabad/Prayagraj hubs)
    for (const tok of candidates) {
        const distPincodes = getDistrictPincodesSafe(tok);
        if (Array.isArray(distPincodes) && distPincodes.length > 0) {
            const sortedPins = [...distPincodes].sort();
            return { pincode: sortedPins[0], isLocalDest: sortedPins[0] === destPin };
        }
    }

    return { pincode: '', isLocalDest: false };
}

function getRemainingDaysByDistance(distanceKm) {
    if (!Number.isFinite(distanceKm)) return null;
    if (distanceKm <= 40) return { min: 1, max: 3 };
    if (distanceKm <= 180) return { min: 1, max: 3 };
    if (distanceKm <= 450) return { min: 2, max: 4 };
    if (distanceKm <= 900) return { min: 3, max: 5 };
    if (distanceKm <= 1400) return { min: 4, max: 6 };
    return { min: 5, max: 7 };
}

const NON_ESTIMATABLE_STATUSES = new Set([
    'delivered',
    'returned',
    'cancelled',
    'shop_picked',
    'shop_ready',
    'pending_dispatch',
    'packed',
    'waiting'
]);

/**
 * Estimates road distance (km) and a 2-3 day expected delivery window for one parcel row.
 * Never throws; returns nulls cleanly if coordinates or status are unavailable.
 */
async function estimateParcelDeliveryAndDistance(orderInput, nowMs = Date.now()) {
    const empty = {
        distance_km: null,
        scan_pincode: '',
        final_pincode: '',
        estimated_delivery: '',
        estimated_min_date: '',
        estimated_max_date: '',
        is_revised_estimate: false,
        revised_assurance_note: ''
    };

    if (!orderInput || NON_ESTIMATABLE_STATUSES.has(orderInput.status_key)) {
        return empty;
    }

    const todayIst = getTodayIstInfo(nowMs);
    const todayUtc = todayIst.utcMs;

    const finalPin = extractPin6(orderInput.pincode) || extractPin6(orderInput.city);
    if (orderInput.status_key === 'out_for_delivery') {
        const [pinIdx] = await Promise.all([getPincodeIndex()]);
        const { officeRaw } = extractScanDetailsFromEvent(orderInput.latest_event);
        const destCoords = finalPin ? resolvePincodeCoords(finalPin) : null;
        const scanMatch = resolveScanOfficePincode(pinIdx, officeRaw || orderInput.destination, {
            destPin: finalPin,
            destState: orderInput.state,
            destCity: orderInput.city,
            destination: orderInput.destination,
            rawEvent: orderInput.latest_event
        });
        let distanceKm = null;
        if (destCoords && scanMatch.pincode) {
            const scanCoords = resolvePincodeCoords(scanMatch.pincode);
            if (scanCoords) {
                const rawKm = haversineKm(scanCoords, destCoords) || 0;
                const adjKm = scanMatch.isLocalDest && rawKm < 15 ? Math.max(5, Math.round(rawKm || 5)) : Math.round((rawKm * ROAD_CIRCUITY_FACTOR) / 5) * 5;
                if (adjKm <= 80) distanceKm = Math.max(5, adjKm);
            }
        }
        return {
            distance_km: distanceKm,
            scan_pincode: scanMatch.pincode || '',
            final_pincode: finalPin,
            estimated_delivery: 'Today',
            estimated_min_date: todayIst.shortLabel,
            estimated_max_date: todayIst.shortLabel,
            is_revised_estimate: false,
            revised_assurance_note: ''
        };
    }

    const [pinIdx, transitStats] = await Promise.all([
        getPincodeIndex(),
        getStateTransitStats()
    ]);

    const { officeRaw, scanDateUtcMs } = extractScanDetailsFromEvent(orderInput.latest_event);
    const scanMatch = resolveScanOfficePincode(pinIdx, officeRaw || orderInput.current_location, {
        destPin: finalPin,
        destState: orderInput.state,
        destCity: orderInput.city,
        destination: orderInput.destination,
        rawEvent: orderInput.latest_event
    });

    let distanceKm = null;
    if (finalPin && scanMatch.pincode) {
        const destCoords = resolvePincodeCoords(finalPin);
        const scanCoords = resolvePincodeCoords(scanMatch.pincode);
        if (destCoords && scanCoords) {
            const rawKm = haversineKm(scanCoords, destCoords) || 0;
            if (scanMatch.pincode === finalPin || (scanMatch.isLocalDest && rawKm < 10)) {
                distanceKm = Math.max(5, Math.round(rawKm || 8));
            } else {
                const road = rawKm * ROAD_CIRCUITY_FACTOR;
                distanceKm = road < 25 ? Math.max(5, Math.round(road)) : Math.round(road / 5) * 5;
            }
        }
    }

    // Determine initial expected max date from booked/order date + state transit avg
    const bookedParts = parseCalendarParts(orderInput.booked_date);
    const orderParts = parseCalendarParts(orderInput.order_date);
    let anchorStartUtc = null;
    if (bookedParts) {
        anchorStartUtc = Date.UTC(bookedParts.year, bookedParts.month - 1, bookedParts.day);
    } else if (orderParts) {
        anchorStartUtc = addUtcDays(Date.UTC(orderParts.year, orderParts.month - 1, orderParts.day), 1);
    } else {
        anchorStartUtc = todayUtc;
    }

    const stateKey = normalizeStateKeyRaw(orderInput.state);
    const stateAvg = transitStats.stateAvgDays.get(stateKey) || transitStats.nationalAvg;
    const baseMinDays = Math.max(2, Math.round(stateAvg) - 1);
    const baseMaxDays = baseMinDays + 2; // Always 2-3 day inclusive window

    const initialMinUtc = addUtcDays(anchorStartUtc, baseMinDays);
    const initialMaxUtc = addUtcDays(anchorStartUtc, baseMaxDays);

    let estMinUtc;
    let estMaxUtc;
    let isRevised = false;
    let revisedAssuranceNote = '';

    // User rule: if original estimated date has already passed, reassure customer + give 2-3 day revised future window
    if (todayUtc > initialMaxUtc) {
        isRevised = true;
        estMinUtc = addUtcDays(todayUtc, 2);
        estMaxUtc = addUtcDays(todayUtc, 4);
        revisedAssuranceNote = '🙏 Slight transit delay — rest assured, our team is monitoring your parcel closely and it should reach you in the next 2–3 days.';
    } else {
        const distWindow = getRemainingDaysByDistance(distanceKm);
        if (distWindow) {
            const scanAnchor = scanDateUtcMs ? Math.max(scanDateUtcMs, addUtcDays(todayUtc, -1)) : todayUtc;
            const distMinUtc = addUtcDays(scanAnchor, distWindow.min);
            const distMaxUtc = addUtcDays(scanAnchor, distWindow.max);
            const tomorrowUtc = addUtcDays(todayUtc, 1);

            estMinUtc = Math.max(tomorrowUtc, distMinUtc);
            // If parcel is still near origin (> 150 km away), keep alignment with state transit minimum
            if (distanceKm > 150 && initialMinUtc > estMinUtc) {
                estMinUtc = initialMinUtc;
            }
            estMaxUtc = Math.max(addUtcDays(estMinUtc, 2), distMaxUtc);
            // Keep clean 2-3 day span
            if ((estMaxUtc - estMinUtc) > (2 * MS_PER_DAY)) {
                estMaxUtc = addUtcDays(estMinUtc, 2);
            }
        } else {
            const tomorrowUtc = addUtcDays(todayUtc, 1);
            estMinUtc = Math.max(tomorrowUtc, initialMinUtc);
            estMaxUtc = Math.max(addUtcDays(estMinUtc, 2), initialMaxUtc);
            if ((estMaxUtc - estMinUtc) > (2 * MS_PER_DAY)) {
                estMaxUtc = addUtcDays(estMinUtc, 2);
            }
        }
    }

    return {
        distance_km: distanceKm,
        scan_pincode: scanMatch.pincode || '',
        final_pincode: finalPin,
        estimated_delivery: formatDateRangeLabel(estMinUtc, estMaxUtc),
        estimated_min_date: formatIstShortDate(estMinUtc),
        estimated_max_date: formatIstShortDate(estMaxUtc),
        is_revised_estimate: isRevised,
        revised_assurance_note: revisedAssuranceNote
    };
}

module.exports = {
    estimateParcelDeliveryAndDistance,
    resolvePincodeCoords,
    getPincodeIndex,
    getStateTransitStats,
    resolveScanOfficePincode,
    formatDateRangeLabel
};
