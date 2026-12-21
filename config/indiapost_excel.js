/**
 * India Post APT 2.0 Bulk Consignment Excel Workbook Builder
 * Generates the 4-sheet workbook (ArticleDetails, PickupAddress, AltAddress, Information)
 * shared by both Consignment Excel export and legacy Pending Entries Excel export.
 */

const ExcelJS = require('exceljs');
const db = require('../db');

const ARTICLE_DETAILS_COLUMNS = [
    { header: 'SERIAL NUMBER', key: 'sn', width: 15 },
    { header: 'BARCODE NO', key: 'tracking', width: 18 },
    { header: 'PHYSICAL WEIGHT', key: 'weight', width: 17 },
    { header: 'SHAPE OF ARTICLE', key: 'shape', width: 18 },
    { header: 'LENGTH ', key: 'length', width: 11 },
    { header: 'BREADTH/DIAMETER', key: 'breadth', width: 19 },
    { header: 'HEIGHT', key: 'height', width: 10 },
    { header: 'PRIORITY FLAG', key: 'priority', width: 15 },
    { header: 'DELIVERY INSTRUCTION', key: 'del_inst', width: 22 },
    { header: 'INSTRUCTION RTS', key: 'rts', width: 17 },
    { header: 'SENDER NAME', key: 's_name', width: 18 },
    { header: 'SENDER COMPANY', key: 's_company', width: 18 },
    { header: 'SENDER ADD LINE 1', key: 's_add1', width: 34 },
    { header: 'SENDER ADD LINE 2', key: 's_add2', width: 20 },
    { header: 'SENDER CITY', key: 's_city', width: 15 },
    { header: 'SENDER STATE', key: 's_state', width: 15 },
    { header: 'SENDER PINCODE', key: 's_pin', width: 16 },
    { header: 'SENDER EMAILID', key: 's_email', width: 18 },
    { header: 'SENDER ALT CONTACT', key: 's_alt_contact', width: 20 },
    { header: 'SENDER KYC', key: 's_kyc', width: 14 },
    { header: 'SENDER TAX REFERENCE', key: 's_tax_ref', width: 22 },
    { header: 'RECEIVER NAME', key: 'r_name', width: 26 },
    { header: 'RECEIVER COMPANY', key: 'r_company', width: 26 },
    { header: 'RECEIVER ADD LINE 1', key: 'r_add1', width: 30 },
    { header: 'RECEIVER ADD LINE 2', key: 'r_add2', width: 30 },
    { header: 'RECEIVER CITY', key: 'r_city', width: 18 },
    { header: 'RECEIVER STATE', key: 'r_state', width: 18 },
    { header: 'RECEIVER PINCODE', key: 'r_pin', width: 18 },
    { header: 'RECEIVER EMAILID', key: 'r_email', width: 18 },
    { header: 'RECEIVER ALT CONTACT', key: 'r_alt_contact', width: 22 },
    { header: 'RECEIVER KYC', key: 'r_kyc', width: 14 },
    { header: 'RECEIVER TAX REFERENCE', key: 'r_tax_ref', width: 24 },
    { header: 'ALT ADDRESS FLAG', key: 'alt_add', width: 18 },
    { header: 'PICKUP ADDRESS FLAG', key: 'pickup_add', width: 21 },
    { header: 'DROP OFF PINCODE', key: 'dropoff_pin', width: 18 },
    { header: 'DROPOFF/PICKUP OFFICE ID', key: 'dropoff_office_id', width: 25 },
    { header: 'SENDER MOBILE NO', key: 's_mobile', width: 18 },
    { header: 'RECEIVER MOBILE NO', key: 'r_mobile', width: 20 },
    { header: 'PREPAYMENT CODE', key: 'prep_code', width: 18 },
    { header: 'VALUE OF PREPAYMENT', key: 'prep_val', width: 21 },
    { header: 'CODR/COD', key: 'cod', width: 12 },
    { header: 'VALUE FOR CODR/COD', key: 'cod_val', width: 20 },
    { header: 'INSURANCE TYPE', key: 'ins_type', width: 16 },
    { header: 'VALUE OF INSURANCE', key: 'ins_val', width: 20 },
    { header: 'ACK', key: 'ack', width: 10 },
    { header: 'REGISTRATION', key: 'registration', width: 15 },
    { header: 'OTP BASED DELIVERY', key: 'otp_delivery', width: 20 },
    { header: 'BULK REFERENCE', key: 'bulk_ref', width: 18 }
];

const PICKUP_ADDRESS_HEADERS = [
    'serial_no',
    'addressee_name',
    'company_name',
    'address_line1',
    'address_line2',
    'address_line3',
    'city',
    'state',
    'pincode',
    'email_id',
    'alt_contact_no',
    'mobile_no',
    'pickup_schedule_slot',
    'pickup_schedule_date'
];

const ALT_ADDRESS_HEADERS = [
    'SERIAL NO',
    'ADDRESSEE NAME',
    'COMPANY NAME',
    'ADDRESS LINE 1',
    'ADDRESS LINE 2',
    'ADDRESS LINE 3',
    'CITY',
    'STATE',
    'PINCODE',
    'EMAIL ID',
    'ALT CONTACT NO',
    'MOBILE NO'
];

const SENDER_DEFAULTS = {
    name: 'Avira LifeCare',
    company: 'Avira LifeCare',
    add1: '103 The Galleria Bussiness Hub 2',
    add2: 'SURAT',
    city: 'SURAT',
    state: 'GUJRAT',
    pincode: '395010',
    dropoffPincode: '395003'
};

/**
 * Decodes common HTML entities (&amp;, &#x2B;, &#39;, etc.) and collapses extra spaces.
 */
function decodeBasicHtmlEntities(value) {
    if (value === null || value === undefined) return '';
    return String(value)
        .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)))
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
}

function extractAreaOnly(fullAddress, city, state) {
    if (!fullAddress) return '';
    let clean = String(fullAddress).trim();
    if (city && city.trim()) {
        clean = clean.replace(new RegExp(`\\b${city.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), '');
    }
    if (state && state.trim()) {
        clean = clean.replace(new RegExp(`\\b${state.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi'), '');
    }
    clean = clean.replace(/^[,\s\-]+|[,\s\-]+$/g, '').replace(/,\s*,/g, ',').trim();
    return clean || fullAddress;
}

function parsePositiveIntWeight(raw) {
    if (raw === null || raw === undefined || raw === '') return undefined;
    const cleaned = String(raw).replace(/[^0-9.\-]/g, '').trim();
    if (!cleaned) return undefined;
    const num = Number(cleaned);
    if (!Number.isFinite(num)) return String(raw).trim();
    return Math.abs(Math.round(num));
}

function parseDimensionValue(raw) {
    if (raw === null || raw === undefined || raw === '') return undefined;
    const str = String(raw).trim();
    if (!str) return undefined;
    const num = Number(str);
    return Number.isFinite(num) ? Math.abs(num) : str;
}

function normalizeMobile(raw) {
    const str = String(raw || '').trim();
    if (!str) return '';
    const digits = str.replace(/[^0-9]/g, '');
    if (digits.length >= 10) return digits.slice(-10);
    return digits || str;
}

function populateInformationSheet(sheet) {
    const cells = [
        ['A1', 'SHAPE OF ARTICLE'],
        ['C1', 'PRIORITY FLAG'],
        ['D1', 'DELIVERY INSTRUCTION'],
        ['G1', 'INSTRUCTION RTS'],
        ['I1', 'CODR/COD'],
        ['K1', 'INSURANCE TYPE'],
        ['L1', 'PREPAYMENT'],
        ['N1', 'PICKUP SCHEDULE SLOT'],

        ['A2', 'Code'],
        ['B2', 'Description'],
        ['C2', true],
        ['D2', 'Code'],
        ['E2', 'Description'],
        ['G2', 'Code'],
        ['H2', 'Description'],
        ['I2', 'Code'],
        ['J2', 'Description'],
        ['K2', 'DOP'],
        ['L2', 'Code'],
        ['M2', 'Description'],
        ['N2', '10:00-13:00'],

        ['A3', 'ROLL'],
        ['B3', 'Roll form'],
        ['C3', false],
        ['D3', 'ND'],
        ['E3', 'Normal Delivery'],
        ['G3', 'RTS'],
        ['H3', 'Returned to Sender'],
        ['I3', 'codr'],
        ['J3', 'Cash On Delivery Retail(VP)'],
        ['L3', 'PS'],
        ['M3', 'Postage Stamps'],
        ['N3', '13:00-16:00'],

        ['A4', 'NROL'],
        ['B4', 'Non Roll Form'],
        ['D4', 'OD'],
        ['E4', 'Open Delivery'],
        ['G4', 'RTA'],
        ['H4', 'Returned to Alternate Address'],
        ['I4', 'cod'],
        ['J4', 'Cash on Delivery'],
        ['L4', 'FM'],
        ['M4', 'Franking Machine'],

        ['A5', 'DOC'],
        ['B5', 'Document'],
        ['L5', 'SS'],
        ['M5', 'Service Stamps'],

        ['B7', 'BOOLEAN(TRUE or FALSE)'],
        ['B8', 'PRIORITY FLAG'],
        ['B9', 'ALT ADDRESS FLAG'],
        ['B10', 'PICKUP ADDRESS FLAG'],
        ['B11', 'ACK'],
        ['B12', 'OTP BASED DELIVERY'],
        ['B13', 'REGISTRATION'],

        ['A14', 'INSTRUCTIONS'],
        ['A15', 1],
        ['B15', 'If ALT ADDRESS FLAG is True, provide the address details in the AltAddress tab'],
        ['A16', 2],
        ['B16', 'If PICK UP ADDRESS FLAG is True, provide the pickup details in the PickupAddress tab'],
        ['A17', 3],
        ['B17', 'IF PICK UP ADDRESS FLAG is False,DropOff Pincode is mandatory in ArticleDetails tab'],
        ['A18', 3],
        ['B18', 'Do not change the field names or their positions in the first row'],
        ['A19', 4],
        ['B19', 'Please provide absolute values for physical weight, insurance amount, cod amount etc. Decimal values are not permitted'],
        ['A20', 5],
        ['B20', 'Date format should be in DD-MM-YYYY and format in date'],
        ['A21', 6],
        ['B21', 'Please use the specified codes as mentioned']
    ];

    for (const [ref, value] of cells) {
        sheet.getCell(ref).value = value;
    }

    const merges = [
        'A1:B1',
        'D1:E1',
        'G1:H1',
        'I1:J1',
        'L1:M1',
        'A14:F14',
        'B15:F15',
        'B18:F18',
        'B19:F19',
        'B21:F21'
    ];
    for (const range of merges) {
        sheet.mergeCells(range);
    }

    sheet.getColumn(1).width = 16;
    sheet.getColumn(2).width = 28;
    sheet.getColumn(3).width = 16;
    sheet.getColumn(4).width = 16;
    sheet.getColumn(5).width = 18;
    sheet.getColumn(7).width = 14;
    sheet.getColumn(8).width = 30;
    sheet.getColumn(9).width = 12;
    sheet.getColumn(10).width = 28;
    sheet.getColumn(11).width = 16;
    sheet.getColumn(12).width = 14;
    sheet.getColumn(13).width = 18;
    sheet.getColumn(14).width = 22;
}

/**
 * Builds an India Post 4-sheet dispatch ExcelJS.Workbook from parcel rows.
 * @param {Array<Object>} entries
 * @param {Object} [options]
 * @param {string} [options.consignmentNo] Default BULK REFERENCE (e.g. CN-211226)
 * @returns {Promise<ExcelJS.Workbook>}
 */
async function buildIndiaPostDispatchWorkbook(entries, { consignmentNo = '' } = {}) {
    const safeEntries = Array.isArray(entries) ? entries : [];
    const defaultBulkRef = String(consignmentNo || '').trim().toUpperCase();

    const workbook = new ExcelJS.Workbook();
    const articleSheet = workbook.addWorksheet('ArticleDetails');
    const pickupSheet = workbook.addWorksheet('PickupAddress');
    const altSheet = workbook.addWorksheet('AltAddress');
    const infoSheet = workbook.addWorksheet('Information');

    articleSheet.columns = ARTICLE_DETAILS_COLUMNS;

    const exportPinMap = await db.getPincodeDetailsMap(safeEntries.map(e => e.pincode));

    safeEntries.forEach((item, index) => {
        const mobileNum = normalizeMobile(item.mobile);
        const cleanPin = String(item.pincode || '').replace(/[^0-9]/g, '').trim() || String(item.pincode || '').trim();
        const pinInfo = exportPinMap.get(cleanPin) || {};

        const receiverName = decodeBasicHtmlEntities(item.name || '').toUpperCase();
        const resolvedAdd1 = decodeBasicHtmlEntities(
            pinInfo.address || extractAreaOnly(item.address, item.city, item.state)
        ).toUpperCase();
        const resolvedCity = decodeBasicHtmlEntities(pinInfo.city || item.city || '').toUpperCase();
        const resolvedState = decodeBasicHtmlEntities(pinInfo.state || item.state || '').toUpperCase();
        const bulkRef = String(item.consignment_no || defaultBulkRef || '').trim().toUpperCase();

        articleSheet.addRow({
            sn: index + 1,
            tracking: String(item.tracking || '').trim().toUpperCase() || undefined,
            weight: parsePositiveIntWeight(item.weight),
            shape: 'NROL',
            length: parseDimensionValue(item.length),
            breadth: parseDimensionValue(item.breadth),
            height: parseDimensionValue(item.height),
            priority: true,
            del_inst: 'ND',
            rts: 'RTS',
            s_name: SENDER_DEFAULTS.name,
            s_company: SENDER_DEFAULTS.company,
            s_add1: SENDER_DEFAULTS.add1,
            s_add2: SENDER_DEFAULTS.add2,
            s_city: SENDER_DEFAULTS.city,
            s_state: SENDER_DEFAULTS.state,
            s_pin: SENDER_DEFAULTS.pincode,
            r_name: receiverName || undefined,
            r_company: receiverName || undefined,
            r_add1: resolvedAdd1 || undefined,
            r_add2: resolvedAdd1 || undefined,
            r_city: resolvedCity || undefined,
            r_state: resolvedState || undefined,
            r_pin: cleanPin || String(item.pincode || '').trim() || undefined,
            alt_add: false,
            pickup_add: false,
            dropoff_pin: SENDER_DEFAULTS.dropoffPincode,
            s_mobile: mobileNum || undefined,
            r_mobile: mobileNum || undefined,
            ack: false,
            registration: false,
            otp_delivery: true,
            bulk_ref: bulkRef || undefined
        });
    });

    pickupSheet.columns = PICKUP_ADDRESS_HEADERS.map(header => ({
        header,
        key: header,
        width: Math.max(header.length + 4, 16)
    }));

    altSheet.columns = ALT_ADDRESS_HEADERS.map(header => ({
        header,
        key: header,
        width: Math.max(header.length + 4, 16)
    }));

    populateInformationSheet(infoSheet);

    return workbook;
}

module.exports = {
    ARTICLE_DETAILS_COLUMNS,
    PICKUP_ADDRESS_HEADERS,
    ALT_ADDRESS_HEADERS,
    SENDER_DEFAULTS,
    decodeBasicHtmlEntities,
    buildIndiaPostDispatchWorkbook
};
