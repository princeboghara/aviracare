/**
 * India Post Bulk Complaint Excel Workbook Builder
 * Matches official BulkComplaintsTemplate.xlsx structure & portal validation rules:
 * - Visible sheet: "BulkComplaintsTemplate" with exact A1:G1 headers
 * - Hidden sheet: "DropdownData" with exact Service Names (A1:A6) and Complaint Types (B1:B7)
 * - Max 500 records per workbook, zero extra blank rows
 * - Article Number: 13-char UPU barcode (e.g. SP123456789IN / CG245527353IN) or 10-digit number
 * - Booking Date: dd-mm-yyyy text format, strictly >= 3 days before today (IST)
 * - Description: mandatory, max 250 characters
 */

const ExcelJS = require('exceljs');
const { IST_OFFSET_MS } = require('./schedule_helpers');

const MAX_COMPLAINT_RECORDS = 500;
const MAX_DESCRIPTION_LENGTH = 250;
const MIN_BOOKING_AGE_DAYS = 3;

const COMPLAINT_TEMPLATE_HEADERS = [
    'Serial No.',
    'Order / Transaction Number',
    'Article Number (for ex. SP123456789IN)',
    'Booking Date (dd-mm-yyyy)',
    'Service Name',
    'Complaint Type',
    'Description'
];

const COMPLAINT_SERVICE_NAMES = [
    'Speed Post Letter (Registered/Insured/COD)',
    '24 Speed Post Letter (Registered/Insured/COD)',
    '48 Speed Post Letter (Registered/Insured/COD)',
    '24 Speed Post Parcel (Registered/Insured/COD)',
    'India Post Parcel- Contractual (Registered/Insured/COD)',
    'Speed Post Parcel (Registered/Insured/COD)'
];

const DEFAULT_COMPLAINT_SERVICE_NAME = 'India Post Parcel- Contractual (Registered/Insured/COD)';

const COMPLAINT_TYPES = [
    'Delay in delivery',
    'Non delivery of article',
    'Abstraction of Contents',
    'Loss of article',
    'Non payment of COD Amount',
    'Damage of Article',
    'Fake/Non-updation of delivery remarks/Scans'
];

const DEFAULT_COMPLAINT_TYPE = 'Delay in delivery';

const MONTHS_MAP = {
    jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
    jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
};

function parseBookingParts(raw) {
    const str = String(raw || '').trim();
    if (!str) return null;

    let m = str.match(/^(\d{1,2})\s+([A-Za-z]{3})[a-z]*[\s,]+(\d{4})/);
    if (m) {
        const day = Number(m[1]);
        const month = MONTHS_MAP[m[2].toLowerCase()] || 0;
        const year = Number(m[3]);
        if (year >= 2000 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
            return { year, month, day };
        }
        return null;
    }

    m = str.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})/);
    if (m) {
        const day = Number(m[1]);
        const month = Number(m[2]);
        const year = Number(m[3]);
        if (year >= 2000 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
            return { year, month, day };
        }
        return null;
    }

    m = str.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
    if (m) {
        const year = Number(m[1]);
        const month = Number(m[2]);
        const day = Number(m[3]);
        if (year >= 2000 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
            return { year, month, day };
        }
        return null;
    }

    return null;
}

function formatBookingDateDdMmYyyy(raw) {
    const p = parseBookingParts(raw);
    if (!p) return null;
    return `${String(p.day).padStart(2, '0')}-${String(p.month).padStart(2, '0')}-${p.year}`;
}

function getBookingAgeDaysIst(raw, nowMs = Date.now()) {
    const p = parseBookingParts(raw);
    if (!p) return null;
    const istNow = new Date(nowMs + IST_OFFSET_MS);
    const todayUtcMs = Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate());
    const bookedUtcMs = Date.UTC(p.year, p.month - 1, p.day);
    return Math.round((todayUtcMs - bookedUtcMs) / 86400000);
}

function normalizeComplaintArticleNumber(raw) {
    const clean = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').trim();
    if (/^([A-Z]{2}\d{9}[A-Z]{2}|\d{10})$/.test(clean)) {
        return clean;
    }
    return '';
}

function sanitizeSingleLineText(raw) {
    return String(raw || '')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function buildComplaintDescription(article, { complaintType = DEFAULT_COMPLAINT_TYPE, customNote = '', bookingAgeDays = null, bookingDateDmy = '' } = {}) {
    const cleanNote = sanitizeSingleLineText(customNote);
    const age = bookingAgeDays !== null ? bookingAgeDays : article.booked_age_days;
    const agePart = age !== null && age !== undefined ? ` (${age} days since booking)` : '';
    const statusText = sanitizeSingleLineText(article.status_label || 'In Transit');
    const destText = sanitizeSingleLineText(article.destination || [article.city, article.state].filter(Boolean).join(', '));
    const eventText = sanitizeSingleLineText(article.latest_event);

    const segments = [];
    if (cleanNote) {
        segments.push(cleanNote);
    } else {
        segments.push(`${complaintType}: Booked on ${bookingDateDmy}${agePart}, not yet delivered.`);
    }
    if (statusText) segments.push(`Status: ${statusText}`);
    if (destText) segments.push(`Dest: ${destText}`);
    if (eventText) segments.push(`Last scan: ${eventText}`);

    let desc = segments.join(' | ').replace(/\s+/g, ' ').trim();
    if (desc.length > MAX_DESCRIPTION_LENGTH) {
        desc = desc.slice(0, MAX_DESCRIPTION_LENGTH - 3).trimEnd() + '...';
    }
    if (!desc) {
        desc = `${complaintType} for article booked on ${bookingDateDmy}`.slice(0, MAX_DESCRIPTION_LENGTH);
    }
    return desc;
}

/**
 * Validates and compiles an India Post Bulk Complaint ExcelJS Workbook.
 * Deduplicates shared barcodes (e.g. WITH orders) and guarantees every portal validation rule.
 */
async function buildIndiaPostComplaintWorkbook(articles, {
    serviceName = DEFAULT_COMPLAINT_SERVICE_NAME,
    complaintType = DEFAULT_COMPLAINT_TYPE,
    customNote = '',
    nowMs = Date.now()
} = {}) {
    const resolvedService = COMPLAINT_SERVICE_NAMES.includes(serviceName)
        ? serviceName
        : DEFAULT_COMPLAINT_SERVICE_NAME;
    const resolvedComplaintType = COMPLAINT_TYPES.includes(complaintType)
        ? complaintType
        : DEFAULT_COMPLAINT_TYPE;

    const rawList = Array.isArray(articles) ? articles : [];
    const dedupedByBarcode = new Map();

    for (const item of rawList) {
        const articleNo = normalizeComplaintArticleNumber(item?.barcode || item?.tracking_no);
        if (!articleNo) continue;
        const existing = dedupedByBarcode.get(articleNo);
        if (!existing || (existing.with_order_no && !item.with_order_no)) {
            dedupedByBarcode.set(articleNo, { ...item, _articleNo: articleNo });
        }
    }

    const validRows = [];
    const skippedReasons = [];

    for (const item of dedupedByBarcode.values()) {
        const bookingDateRaw = item.booked_date || item.india_post_booked_date || '';
        const bookingDateDmy = formatBookingDateDdMmYyyy(bookingDateRaw);
        if (!bookingDateDmy) {
            skippedReasons.push(`${item._articleNo} (${item.order_no || 'N/A'}): missing Booking Date`);
            continue;
        }
        const ageDays = getBookingAgeDaysIst(bookingDateRaw, nowMs);
        if (ageDays === null || ageDays < MIN_BOOKING_AGE_DAYS) {
            skippedReasons.push(`${item._articleNo} (${item.order_no || 'N/A'}): booked < 3 days ago`);
            continue;
        }

        const orderNo = sanitizeSingleLineText(item.order_no).slice(0, 64);
        const description = buildComplaintDescription(item, {
            complaintType: resolvedComplaintType,
            customNote,
            bookingAgeDays: ageDays,
            bookingDateDmy
        });

        validRows.push({
            serialNo: validRows.length + 1,
            orderNo,
            articleNo: item._articleNo,
            bookingDateDmy,
            serviceName: resolvedService,
            complaintType: resolvedComplaintType,
            description
        });
    }

    if (validRows.length === 0) {
        const sample = skippedReasons.length ? ` (${skippedReasons.slice(0, 3).join('; ')})` : '';
        const err = new Error(`No eligible parcels for India Post complaint Excel${sample}. Booking date must be at least 3 days before today.`);
        err.statusCode = 400;
        throw err;
    }

    if (validRows.length > MAX_COMPLAINT_RECORDS) {
        const err = new Error(`Selected ${validRows.length} unique parcels exceeds India Post maximum limit of ${MAX_COMPLAINT_RECORDS} records per file.`);
        err.statusCode = 400;
        throw err;
    }

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('BulkComplaintsTemplate');
    const dropdownSheet = workbook.addWorksheet('DropdownData', { state: 'hidden' });

    // Hidden dropdown reference sheet (exact columns A & B matching official template)
    const maxDropdownRows = Math.max(COMPLAINT_SERVICE_NAMES.length, COMPLAINT_TYPES.length);
    for (let i = 0; i < maxDropdownRows; i++) {
        const r = dropdownSheet.getRow(i + 1);
        if (COMPLAINT_SERVICE_NAMES[i]) r.getCell(1).value = COMPLAINT_SERVICE_NAMES[i];
        if (COMPLAINT_TYPES[i]) r.getCell(2).value = COMPLAINT_TYPES[i];
    }
    dropdownSheet.getColumn(1).width = 50;
    dropdownSheet.getColumn(2).width = 45;

    // Exact header row (keep first row as-is, delete unused blank rows)
    const headerRow = sheet.getRow(1);
    COMPLAINT_TEMPLATE_HEADERS.forEach((title, idx) => {
        const cell = headerRow.getCell(idx + 1);
        cell.value = title;
        cell.font = { name: 'Calibri', size: 11, bold: true };
    });

    sheet.getColumn(1).width = 12;
    sheet.getColumn(2).width = 25;
    sheet.getColumn(3).width = 35;
    sheet.getColumn(4).width = 25;
    sheet.getColumn(5).width = 44;
    sheet.getColumn(6).width = 28;
    sheet.getColumn(7).width = 60;

    validRows.forEach((rec, idx) => {
        const row = sheet.getRow(idx + 2);
        row.getCell(1).value = rec.serialNo;
        row.getCell(1).numFmt = '0';

        row.getCell(2).value = rec.orderNo || null;
        row.getCell(2).numFmt = '@';

        row.getCell(3).value = rec.articleNo;
        row.getCell(3).numFmt = '@';

        row.getCell(4).value = rec.bookingDateDmy;
        row.getCell(4).numFmt = '@';

        row.getCell(5).value = rec.serviceName;
        row.getCell(5).numFmt = '@';
        row.getCell(5).dataValidation = {
            type: 'list',
            allowBlank: true,
            formulae: ['DropdownData!$A$1:$A$6']
        };

        row.getCell(6).value = rec.complaintType;
        row.getCell(6).numFmt = '@';
        row.getCell(6).dataValidation = {
            type: 'list',
            allowBlank: true,
            formulae: ['DropdownData!$B$1:$B$7']
        };

        row.getCell(7).value = rec.description;
        row.getCell(7).numFmt = '@';
    });

    return {
        workbook,
        recordCount: validRows.length,
        skippedCount: skippedReasons.length,
        skippedReasons
    };
}

module.exports = {
    MAX_COMPLAINT_RECORDS,
    MAX_DESCRIPTION_LENGTH,
    MIN_BOOKING_AGE_DAYS,
    COMPLAINT_TEMPLATE_HEADERS,
    COMPLAINT_SERVICE_NAMES,
    DEFAULT_COMPLAINT_SERVICE_NAME,
    COMPLAINT_TYPES,
    DEFAULT_COMPLAINT_TYPE,
    formatBookingDateDdMmYyyy,
    getBookingAgeDaysIst,
    normalizeComplaintArticleNumber,
    buildComplaintDescription,
    buildIndiaPostComplaintWorkbook
};
