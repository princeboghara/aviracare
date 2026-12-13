/**
 * 📊 Avira Control Executive Financial Intelligence Service (Weekly, Monthly, Daily & Shark Tank EBITDA)
 * Fetches and reconciles live data from:
 *  - /AVGControl/weekly (Weekly Business, Cost/COGS, GST, Shipping, Income Payouts, Net Profit)
 *  - /AVGControl/ca/gst-summary (Official Monthly GST & Revenue Register)
 *  - /AVGControl/ca/sales (Granular Daily Per-Invoice Register: Orders, AOV, States, Activation/Repurchase, Status)
 *  - /AVGControl/dashboard (Member Base, Active Ratio, Wallet Liability, Paid Out Totals)
 */

const db = require('../db');
const orderSyncBot = require('./order_sync');
const { decodeHtmlEntities, stripTags } = require('./order_details_parser');

const DEFAULT_TIMEOUT_MS = 22000;

const MONTH_INDEX_MAP = {
    jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
    jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12'
};

const MONTH_LABEL_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * Rounds a number cleanly to 2 decimal places.
 */
function round2(val) {
    const num = Number(val);
    if (!Number.isFinite(num)) return 0;
    return Math.round((num + Number.EPSILON) * 100) / 100;
}

/**
 * Parses an Indian-formatted currency / metric string into a finite floating-point number.
 */
function parseInrNumber(raw) {
    if (raw === null || raw === undefined) return 0;
    if (typeof raw === 'number') return Number.isFinite(raw) ? round2(raw) : 0;

    const cleaned = decodeHtmlEntities(String(raw))
        .replace(/\u2212/g, '-')
        .replace(/[₹,\s]/g, '')
        .trim();

    if (!cleaned || cleaned === '-' || cleaned === '—' || cleaned.toUpperCase() === 'N/A') {
        return 0;
    }

    const num = Number(cleaned);
    return Number.isFinite(num) ? round2(num) : 0;
}

/**
 * Normalizes date strings ("YYYY-MM-DD", "DD-MM-YYYY", "M/D/YYYY ...", "05 Jun 2026") to ISO "YYYY-MM-DD".
 */
function normalizeToIsoDate(raw) {
    const str = decodeHtmlEntities(String(raw || '')).trim();
    if (!str) return '';

    const isoMatch = str.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
    if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;

    const dmyMatch = str.match(/^(\d{2})-(\d{2})-(\d{4})$/);
    if (dmyMatch) return `${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}`;

    const namedDateMatch = str.match(/^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})$/);
    if (namedDateMatch) {
        const mm = MONTH_INDEX_MAP[namedDateMatch[2].toLowerCase()];
        if (mm) return `${namedDateMatch[3]}-${mm}-${namedDateMatch[1].padStart(2, '0')}`;
    }

    const mdyMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\b/);
    if (mdyMatch) {
        return `${mdyMatch[3]}-${mdyMatch[1].padStart(2, '0')}-${mdyMatch[2].padStart(2, '0')}`;
    }

    return '';
}

/**
 * Converts "Jun 2026" or ISO date "2026-06-05" into "2026-06" month key.
 */
function parseMonthKey(raw) {
    const str = stripTags(raw).trim();
    const myMatch = str.match(/^([A-Za-z]{3})\s+(\d{4})$/);
    if (myMatch) {
        const mm = MONTH_INDEX_MAP[myMatch[1].toLowerCase()];
        if (mm) return `${myMatch[2]}-${mm}`;
    }
    const iso = normalizeToIsoDate(str);
    return iso ? iso.slice(0, 7) : '';
}

/**
 * Formats a "YYYY-MM" month key into "Nov 2026".
 */
function formatMonthLabel(monthKey) {
    const m = String(monthKey || '').match(/^(\d{4})-(\d{2})$/);
    if (!m) return monthKey || '';
    const idx = parseInt(m[2], 10) - 1;
    return `${MONTH_LABEL_NAMES[idx] || m[2]} ${m[1]}`;
}

/**
 * Formats an ISO "YYYY-MM-DD" date into "05 Dec 2026".
 */
function formatIsoDisplayDate(isoDate) {
    const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return isoDate || '';
    const idx = parseInt(m[2], 10) - 1;
    return `${m[3]} ${MONTH_LABEL_NAMES[idx] || m[2]} ${m[1]}`;
}

/**
 * Parses a weekly date label like "07-12-2026 to 13-12-2026" into ISO bounds and a stable key.
 */
function parseWeekDateLabel(label) {
    const cleanLabel = stripTags(label).trim();
    const parts = cleanLabel.match(/(\d{2}-\d{2}-\d{4})\s*to\s*(\d{2}-\d{2}-\d{4})/i);
    if (parts) {
        const weekStart = normalizeToIsoDate(parts[1]);
        const weekEnd = normalizeToIsoDate(parts[2]);
        return {
            dateLabel: cleanLabel,
            weekStart,
            weekEnd,
            weekKey: `${weekStart}_${weekEnd}`
        };
    }

    const fallbackKey = cleanLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'unknown-week';
    return {
        dateLabel: cleanLabel,
        weekStart: null,
        weekEnd: null,
        weekKey: fallbackKey
    };
}

/**
 * Validates an optional ISO YYYY-MM-DD query date.
 */
function sanitizeIsoQueryDate(raw) {
    const str = String(raw || '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(str) ? str : '';
}

/**
 * Extracts all .av-kpi cards from an Avira Control HTML page keyed by lowercase label.
 */
function extractAviraKpiMap(html) {
    const kpiBlocks = String(html || '').match(/<div[^>]*class=["'][^"']*\bav-kpi\b[^"']*["'][^>]*>[\s\S]*?<\/div>\s*<\/div>/gi) || [];
    const map = {};
    for (const block of kpiBlocks) {
        const label = stripTags(block.match(/<div[^>]*class=["'][^"']*av-kpi__label[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] || '');
        const rawVal = stripTags(block.match(/<div[^>]*class=["'][^"']*av-kpi__value[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] || '');
        const note = stripTags(block.match(/<div[^>]*class=["'][^"']*av-kpi__note[^"']*["'][^>]*>([\s\S]*?)<\/div>/i)?.[1] || '');
        if (!label) continue;
        map[label.toLowerCase()] = {
            label,
            rawVal,
            value: parseInrNumber(rawVal),
            note
        };
    }
    return map;
}

/**
 * Parses the top KPI cards and full grouped weekly table from /AVGControl/weekly HTML.
 */
function parseWeeklyReportHtml(html) {
    const doc = String(html || '');

    const fromInputMatch = doc.match(/<input[^>]*id=["']from["'][^>]*>/i);
    const toInputMatch = doc.match(/<input[^>]*id=["']to["'][^>]*>/i);
    const fromAttrMatch = fromInputMatch?.[0].match(/value=["']([^"']*)["']/i);
    const toAttrMatch = toInputMatch?.[0].match(/value=["']([^"']*)["']/i);

    const filterFrom = normalizeToIsoDate(fromAttrMatch?.[1] || '');
    const filterTo = normalizeToIsoDate(toAttrMatch?.[1] || '');

    const rawKpis = extractAviraKpiMap(doc);
    const weeksMatch = (rawKpis['total business']?.note || '').match(/(\d+)\s*week/i);

    const tbody = doc.match(/<tbody[\s\S]*?<\/tbody>/i)?.[0] || '';
    const trs = tbody.match(/<tr[\s\S]*?<\/tr>/gi) || [];

    const weeks = [];
    let currentWeek = null;

    for (const tr of trs) {
        const tds = tr.match(/<td[\s\S]*?<\/td>/gi) || [];
        const vals = tds.map(td => stripTags(td));

        if (vals.length >= 13) {
            const meta = parseWeekDateLabel(vals[6]);
            currentWeek = {
                weekKey: meta.weekKey,
                weekStart: meta.weekStart,
                weekEnd: meta.weekEnd,
                dateLabel: meta.dateLabel,
                totalBusiness: parseInrNumber(vals[0]),
                totalIncome: parseInrNumber(vals[1]),
                totalCost: parseInrNumber(vals[2]),
                gst: parseInrNumber(vals[3]),
                shippingCharge: parseInrNumber(vals[4]),
                netProfit: parseInrNumber(vals[5]),
                incomes: []
            };

            const incomeType = vals[7];
            if (incomeType && incomeType !== '-') {
                currentWeek.incomes.push({
                    incomeType,
                    gross: parseInrNumber(vals[8]),
                    tds: parseInrNumber(vals[9]),
                    admin: parseInrNumber(vals[10]),
                    repurchase: parseInrNumber(vals[11]),
                    net: parseInrNumber(vals[12])
                });
            }

            weeks.push(currentWeek);
        } else if (vals.length === 6 && currentWeek) {
            const incomeType = vals[0];
            if (incomeType && incomeType !== '-') {
                currentWeek.incomes.push({
                    incomeType,
                    gross: parseInrNumber(vals[1]),
                    tds: parseInrNumber(vals[2]),
                    admin: parseInrNumber(vals[3]),
                    repurchase: parseInrNumber(vals[4]),
                    net: parseInrNumber(vals[5])
                });
            }
        }
    }

    const kpis = Object.keys(rawKpis).length > 0 ? {
        totalBusiness: rawKpis['total business']?.value ?? 0,
        totalIncomePaid: rawKpis['total income paid']?.value ?? 0,
        totalCost: rawKpis['total cost']?.value ?? 0,
        totalGst: rawKpis['total gst']?.value ?? 0,
        netProfit: rawKpis['net profit']?.value ?? 0,
        weeksCount: weeksMatch ? parseInt(weeksMatch[1], 10) : weeks.length
    } : null;

    return {
        filterFrom,
        filterTo,
        kpis,
        weeks
    };
}

/**
 * Parses member, wallet, liability, and lifetime order telemetry from /AVGControl/dashboard HTML.
 */
function parseDashboardHtml(html) {
    const kpiMap = extractAviraKpiMap(html);
    if (Object.keys(kpiMap).length === 0) return null;

    const totalMembers = kpiMap['total members']?.value ?? 0;
    const activeMembers = kpiMap['active']?.value ?? 0;
    const activeNoteMatch = (kpiMap['active']?.note || '').match(/(\d+(?:\.\d+)?)\s*%/);

    const joinedToday = kpiMap['joined today']?.value ?? 0;
    const joinedMonthMatch = (kpiMap['joined today']?.note || '').match(/([\d,]+)\s*this month/i);

    const walletNote = kpiMap['wallet liability']?.note || '';
    const earningMatch = walletNote.match(/Earning\s*₹?([\d,.\-]+)/i);
    const fundMatch = walletNote.match(/Fund\s*₹?([\d,.\-]+)/i);

    const incomeNote = kpiMap['income credited']?.note || '';
    const incomeMonthMatch = incomeNote.match(/₹([\d,.\-]+)\s*this month/i);

    const ordersNote = kpiMap['orders']?.note || '';
    const ordersAmountMatch = ordersNote.match(/₹([\d,.\-]+)/);
    const ordersTodayMatch = ordersNote.match(/([\d,]+)\s*today/i);

    return {
        totalMembers,
        activeMembers,
        activeMemberPct: activeNoteMatch ? parseInrNumber(activeNoteMatch[1]) : (totalMembers > 0 ? round2((activeMembers / totalMembers) * 100) : 0),
        joinedToday,
        joinedThisMonth: joinedMonthMatch ? parseInrNumber(joinedMonthMatch[1]) : 0,
        blockedMembers: kpiMap['blocked or suspended']?.value ?? 0,
        walletLiability: kpiMap['wallet liability']?.value ?? 0,
        earningWallet: earningMatch ? parseInrNumber(earningMatch[1]) : 0,
        fundWallet: fundMatch ? parseInrNumber(fundMatch[1]) : 0,
        incomeCreditedTotal: kpiMap['income credited']?.value ?? 0,
        incomeCreditedThisMonth: incomeMonthMatch ? parseInrNumber(incomeMonthMatch[1]) : 0,
        payoutsPending: kpiMap['payouts pending']?.value ?? 0,
        paidOutToDate: kpiMap['paid out to date']?.value ?? 0,
        lifetimeOrdersCount: kpiMap['orders']?.value ?? 0,
        lifetimeOrdersAmount: ordersAmountMatch ? parseInrNumber(ordersAmountMatch[1]) : 0,
        ordersToday: ordersTodayMatch ? parseInrNumber(ordersTodayMatch[1]) : 0,
        lifetimeTotalPv: kpiMap['total pv']?.value ?? 0,
        kycWaiting: kpiMap['kyc waiting']?.value ?? 0,
        bankAccountsWaiting: kpiMap['bank accounts waiting']?.value ?? 0
    };
}

/**
 * Parses official calendar monthly GST & Revenue rows from /AVGControl/ca/gst-summary.
 */
function parseGstSummaryHtml(html) {
    const tbody = String(html || '').match(/<tbody[\s\S]*?<\/tbody>/i)?.[0] || '';
    const trs = tbody.match(/<tr[\s\S]*?<\/tr>/gi) || [];
    const months = [];

    for (const tr of trs) {
        const tds = (tr.match(/<td[\s\S]*?<\/td>/gi) || []).map(stripTags);
        if (tds.length < 11) continue;
        const monthKey = parseMonthKey(tds[0]);
        if (!monthKey) continue;

        months.push({
            monthKey,
            monthLabel: tds[0],
            invoices: parseInrNumber(tds[1]),
            grossSales: parseInrNumber(tds[2]),
            discount: parseInrNumber(tds[3]),
            taxableRevenue: parseInrNumber(tds[4]),
            cgst: parseInrNumber(tds[5]),
            sgst: parseInrNumber(tds[6]),
            igst: parseInrNumber(tds[7]),
            totalGst: parseInrNumber(tds[8]),
            shippingCharged: parseInrNumber(tds[9]),
            netAmount: parseInrNumber(tds[10])
        });
    }

    return months.sort((a, b) => a.monthKey.localeCompare(b.monthKey));
}

/**
 * Parses daily invoice rows from /AVGControl/ca/sales.
 */
function parseCaSalesHtml(html) {
    const tbody = String(html || '').match(/<tbody[\s\S]*?<\/tbody>/i)?.[0] || '';
    const trs = tbody.match(/<tr[\s\S]*?<\/tr>/gi) || [];
    const rows = [];

    for (const tr of trs) {
        const tds = (tr.match(/<td[\s\S]*?<\/td>/gi) || []).map(stripTags);
        if (tds.length < 18) continue;

        const dateIso = normalizeToIsoDate(tds[1]);
        if (!dateIso) continue;

        const memberText = tds[3] || '';
        const memberIdMatch = memberText.match(/\b(AV[A-Z0-9]+)\b/i);
        const rawState = (tds[5] || '').trim();

        rows.push({
            invoiceNo: tds[0],
            dateIso,
            dateLabel: tds[1],
            monthKey: dateIso.slice(0, 7),
            orderNo: tds[2],
            memberId: memberIdMatch ? memberIdMatch[1].toUpperCase() : memberText,
            state: (!rawState || rawState === '-') ? 'Unspecified' : rawState,
            supplyType: tds[6] || 'Inter-state',
            gross: parseInrNumber(tds[7]),
            discount: parseInrNumber(tds[8]),
            taxable: parseInrNumber(tds[9]),
            cgst: parseInrNumber(tds[10]),
            sgst: parseInrNumber(tds[11]),
            igst: parseInrNumber(tds[12]),
            totalGst: parseInrNumber(tds[13]),
            shipping: parseInrNumber(tds[14]),
            netAmount: parseInrNumber(tds[15]),
            orderType: (tds[16] || 'ACTIVATION').toUpperCase(),
            status: (tds[17] || 'CONFIRMED').toUpperCase()
        });
    }

    return rows;
}

/**
 * Computes financial ratios, income-type aggregates, and week-over-week trends from weekly rows.
 */
function computeWeeklyAnalytics(weeksInput, kpisOverride = null) {
    const rawWeeks = Array.isArray(weeksInput) ? weeksInput.map(w => ({
        weekKey: w.weekKey || w.week_key || '',
        weekStart: w.weekStart || (w.week_start ? String(w.week_start).slice(0, 10) : null),
        weekEnd: w.weekEnd || (w.week_end ? String(w.week_end).slice(0, 10) : null),
        dateLabel: w.dateLabel || w.date_label || '',
        totalBusiness: round2(w.totalBusiness ?? w.total_business ?? 0),
        totalIncome: round2(w.totalIncome ?? w.total_income ?? 0),
        totalCost: round2(w.totalCost ?? w.total_cost ?? 0),
        gst: round2(w.gst ?? 0),
        shippingCharge: round2(w.shippingCharge ?? w.shipping_charge ?? 0),
        netProfit: round2(w.netProfit ?? w.net_profit ?? 0),
        syncedAt: w.syncedAt || w.synced_at || null,
        incomes: Array.isArray(w.incomes || w.incomes_json) ? (w.incomes || w.incomes_json).map(inc => ({
            incomeType: String(inc.incomeType || inc.income_type || '').trim(),
            gross: round2(inc.gross ?? 0),
            tds: round2(inc.tds ?? 0),
            admin: round2(inc.admin ?? 0),
            repurchase: round2(inc.repurchase ?? 0),
            net: round2(inc.net ?? 0)
        })) : []
    })) : [];

    const descWeeks = [...rawWeeks].sort((a, b) => (b.weekStart || b.dateLabel).localeCompare(a.weekStart || a.dateLabel));
    const ascWeeks = [...descWeeks].reverse();

    let sumBusiness = 0, sumIncome = 0, sumCost = 0, sumGst = 0, sumShipping = 0, sumProfit = 0;
    let totalGrossIncome = 0, totalTds = 0, totalAdminCharge = 0, totalRepurchase = 0;
    let profitableWeeksCount = 0, lossWeeksCount = 0;
    let bestWeek = null, worstWeek = null, peakBusinessWeek = null;

    const incomeAgg = new Map();
    const wowByWeekKey = new Map();

    for (let i = 0; i < ascWeeks.length; i++) {
        const w = ascWeeks[i];
        const prev = i > 0 ? ascWeeks[i - 1] : null;

        sumBusiness += w.totalBusiness;
        sumIncome += w.totalIncome;
        sumCost += w.totalCost;
        sumGst += w.gst;
        sumShipping += w.shippingCharge;
        sumProfit += w.netProfit;

        if (w.netProfit >= 0) profitableWeeksCount++;
        else lossWeeksCount++;

        if (!bestWeek || w.netProfit > bestWeek.netProfit) {
            bestWeek = { dateLabel: w.dateLabel, netProfit: w.netProfit, totalBusiness: w.totalBusiness };
        }
        if (!worstWeek || w.netProfit < worstWeek.netProfit) {
            worstWeek = { dateLabel: w.dateLabel, netProfit: w.netProfit, totalBusiness: w.totalBusiness };
        }
        if (!peakBusinessWeek || w.totalBusiness > peakBusinessWeek.totalBusiness) {
            peakBusinessWeek = { dateLabel: w.dateLabel, totalBusiness: w.totalBusiness, netProfit: w.netProfit };
        }

        const bizDelta = prev ? round2(w.totalBusiness - prev.totalBusiness) : null;
        const bizDeltaPct = (prev && prev.totalBusiness !== 0)
            ? round2(((w.totalBusiness - prev.totalBusiness) / Math.abs(prev.totalBusiness)) * 100)
            : null;
        const profitDelta = prev ? round2(w.netProfit - prev.netProfit) : null;

        let weekGross = 0, weekTds = 0, weekAdmin = 0, weekRepurchase = 0, weekSubNet = 0;

        for (const inc of w.incomes) {
            weekGross += inc.gross;
            weekTds += inc.tds;
            weekAdmin += inc.admin;
            weekRepurchase += inc.repurchase;
            weekSubNet += inc.net;

            totalGrossIncome += inc.gross;
            totalTds += inc.tds;
            totalAdminCharge += inc.admin;
            totalRepurchase += inc.repurchase;

            const existing = incomeAgg.get(inc.incomeType) || {
                incomeType: inc.incomeType, gross: 0, tds: 0, admin: 0, repurchase: 0, net: 0, weeksCount: 0
            };
            existing.gross = round2(existing.gross + inc.gross);
            existing.tds = round2(existing.tds + inc.tds);
            existing.admin = round2(existing.admin + inc.admin);
            existing.repurchase = round2(existing.repurchase + inc.repurchase);
            existing.net = round2(existing.net + inc.net);
            existing.weeksCount += 1;
            incomeAgg.set(inc.incomeType, existing);
        }

        wowByWeekKey.set(w.weekKey, {
            shortLabel: w.weekStart ? `${w.weekStart.slice(8, 10)}/${w.weekStart.slice(5, 7)}` : w.dateLabel,
            profitMarginPct: w.totalBusiness > 0 ? round2((w.netProfit / w.totalBusiness) * 100) : 0,
            payoutRatioPct: w.totalBusiness > 0 ? round2((w.totalIncome / w.totalBusiness) * 100) : 0,
            businessDelta: bizDelta,
            businessDeltaPct: bizDeltaPct,
            profitDelta,
            weekGross: round2(weekGross),
            weekTds: round2(weekTds),
            weekAdmin: round2(weekAdmin),
            weekRepurchase: round2(weekRepurchase),
            weekSubNet: round2(weekSubNet)
        });
    }

    const totalBusiness = kpisOverride ? round2(kpisOverride.totalBusiness) : round2(sumBusiness);
    const totalIncomePaid = kpisOverride ? round2(kpisOverride.totalIncomePaid) : round2(sumIncome);
    const totalCost = kpisOverride ? round2(kpisOverride.totalCost) : round2(sumCost);
    const totalGst = kpisOverride ? round2(kpisOverride.totalGst) : round2(sumGst);
    const netProfit = kpisOverride ? round2(kpisOverride.netProfit) : round2(sumProfit);
    const weeksCount = kpisOverride?.weeksCount ?? descWeeks.length;

    const totalShippingCharge = round2(sumShipping);
    const totalDeductions = round2(totalTds + totalAdminCharge + totalRepurchase);

    const enrichedDescWeeks = descWeeks.map(w => ({ ...w, ...(wowByWeekKey.get(w.weekKey) || {}) }));
    const enrichedAscWeeks = [...enrichedDescWeeks].reverse();

    const incomeBreakdown = Array.from(incomeAgg.values())
        .sort((a, b) => b.net - a.net)
        .map(row => ({
            ...row,
            shareOfNetPct: totalIncomePaid > 0 ? round2((row.net / totalIncomePaid) * 100) : 0,
            deductionsTotal: round2(row.tds + row.admin + row.repurchase)
        }));

    return {
        kpis: { totalBusiness, totalIncomePaid, totalCost, totalGst, netProfit, weeksCount },
        summary: {
            weeksCount: descWeeks.length,
            profitableWeeksCount,
            lossWeeksCount,
            totalShippingCharge,
            totalGrossIncome: round2(totalGrossIncome),
            totalTds: round2(totalTds),
            totalAdminCharge: round2(totalAdminCharge),
            totalRepurchase: round2(totalRepurchase),
            totalDeductions,
            netMarginPct: totalBusiness > 0 ? round2((netProfit / totalBusiness) * 100) : 0,
            payoutRatioPct: totalBusiness > 0 ? round2((totalIncomePaid / totalBusiness) * 100) : 0,
            costRatioPct: totalBusiness > 0 ? round2((totalCost / totalBusiness) * 100) : 0,
            gstRatioPct: totalBusiness > 0 ? round2((totalGst / totalBusiness) * 100) : 0,
            shippingRatioPct: totalBusiness > 0 ? round2((totalShippingCharge / totalBusiness) * 100) : 0,
            avgWeeklyBusiness: descWeeks.length > 0 ? round2(totalBusiness / descWeeks.length) : 0,
            avgWeeklyProfit: descWeeks.length > 0 ? round2(netProfit / descWeeks.length) : 0,
            bestWeek,
            worstWeek,
            peakBusinessWeek
        },
        incomeBreakdown,
        weeks: enrichedDescWeeks,
        chronologicalWeeks: enrichedAscWeeks
    };
}

/**
 * Enumerates all ISO dates ("YYYY-MM-DD") between startIso and endIso inclusive without timezone drift.
 */
function listIsoDaysBetween(startIso, endIso) {
    if (!startIso || !endIso) return [];
    const [sy, sm, sd] = startIso.split('-').map(Number);
    const [ey, em, ed] = endIso.split('-').map(Number);
    if (!sy || !ey) return [];

    const cur = new Date(Date.UTC(sy, sm - 1, sd));
    const end = new Date(Date.UTC(ey, em - 1, ed));
    const days = [];
    while (cur <= end && days.length < 30) {
        days.push(cur.toISOString().slice(0, 10));
        cur.setUTCDate(cur.getUTCDate() + 1);
    }
    return days;
}

/**
 * Returns day-of-week name ("Mon", "Tue", ...) in UTC for an ISO calendar date.
 */
function getIsoWeekdayLabel(isoDate) {
    const [y, m, d] = String(isoDate || '').split('-').map(Number);
    if (!y || !m || !d) return '';
    return WEEKDAY_NAMES[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] || '';
}

/**
 * Builds Daily P&L & Telemetry, Reconciled Monthly P&L & EBITDA, and Shark Tank Investor Suite
 * directly from live CA Sales Register, Monthly GST Summary, Weekly P&L, and Dashboard data.
 */
function buildExecutiveIntelligence({ weeklyAnalytics, salesRows, gstSummary, dashboard, range }) {
    const filterFrom = range?.from || weeklyAnalytics.chronologicalWeeks[0]?.weekStart || '';
    const filterTo = range?.to || weeklyAnalytics.weeks[0]?.weekEnd || '';

    // 1. Filter invoices cleanly into [filterFrom, filterTo] for Daily accuracy
    const periodSales = (salesRows || []).filter(row => {
        if (filterFrom && row.dateIso < filterFrom) return false;
        if (filterTo && row.dateIso > filterTo) return false;
        return true;
    });

    // Helper: Find containing week ratios for any dateIso
    const weekAsc = weeklyAnalytics.chronologicalWeeks || [];
    const findWeekForDate = (iso) => weekAsc.find(w => w.weekStart && w.weekEnd && iso >= w.weekStart && iso <= w.weekEnd) || null;

    // 2. Daily Aggregation across ALL salesRows (so boundary-week weights work too!)
    const dailyAllMap = new Map();
    for (const r of (salesRows || [])) {
        let bucket = dailyAllMap.get(r.dateIso);
        if (!bucket) {
            bucket = {
                dateIso: r.dateIso,
                dateLabel: formatIsoDisplayDate(r.dateIso),
                weekday: getIsoWeekdayLabel(r.dateIso),
                monthKey: r.monthKey,
                orders: 0,
                activationOrders: 0,
                repurchaseOrders: 0,
                reversedOrders: 0,
                reversedAmount: 0,
                grossSales: 0,
                discount: 0,
                taxableRevenue: 0,
                cgst: 0,
                sgst: 0,
                igst: 0,
                totalGst: 0,
                shippingCharged: 0,
                netAmount: 0,
                buyersSet: new Set()
            };
            dailyAllMap.set(r.dateIso, bucket);
        }

        bucket.orders += 1;
        if (r.memberId) bucket.buyersSet.add(r.memberId);
        if (r.orderType === 'REPURCHASE') bucket.repurchaseOrders += 1;
        else bucket.activationOrders += 1;
        if (r.status === 'REVERSED') {
            bucket.reversedOrders += 1;
            bucket.reversedAmount = round2(bucket.reversedAmount + r.netAmount);
        }

        bucket.grossSales = round2(bucket.grossSales + r.gross);
        bucket.discount = round2(bucket.discount + r.discount);
        bucket.taxableRevenue = round2(bucket.taxableRevenue + r.taxable);
        bucket.cgst = round2(bucket.cgst + r.cgst);
        bucket.sgst = round2(bucket.sgst + r.sgst);
        bucket.igst = round2(bucket.igst + r.igst);
        bucket.totalGst = round2(bucket.totalGst + r.totalGst);
        bucket.shippingCharged = round2(bucket.shippingCharged + r.shipping);
        bucket.netAmount = round2(bucket.netAmount + r.netAmount);
    }

    // Build chronological Daily Series strictly inside [filterFrom, filterTo]
    const avgCostRate = weeklyAnalytics.summary?.costRatioPct ? (weeklyAnalytics.summary.costRatioPct / 100) : 0.145;
    const avgPayoutRate = weeklyAnalytics.summary?.payoutRatioPct ? (weeklyAnalytics.summary.payoutRatioPct / 100) : 0.58;

    const dailyAscRaw = Array.from(dailyAllMap.values())
        .filter(d => (!filterFrom || d.dateIso >= filterFrom) && (!filterTo || d.dateIso <= filterTo))
        .sort((a, b) => a.dateIso.localeCompare(b.dateIso));

    const dailyAsc = dailyAscRaw.map((d, idx) => {
        const w = findWeekForDate(d.dateIso);
        const costRate = (w && w.totalBusiness > 0) ? (w.totalCost / w.totalBusiness) : avgCostRate;
        const payoutRate = (w && w.totalBusiness > 0) ? (w.totalIncome / w.totalBusiness) : avgPayoutRate;

        // Business revenue proxy for week allocation (Gross ex-shipping matches Avira Weekly Business closely)
        const bizBase = Math.max(0, d.netAmount - d.shippingCharged);
        const estCogs = round2(bizBase * costRate);
        const estCommission = round2(bizBase * payoutRate);
        const estPreOpexEbitda = round2(bizBase - d.totalGst - estCogs - estCommission);

        // 7-day rolling moving average on netAmount
        const startWin = Math.max(0, idx - 6);
        const winSlice = dailyAscRaw.slice(startWin, idx + 1);
        const ma7Revenue = round2(winSlice.reduce((acc, x) => acc + x.netAmount, 0) / winSlice.length);

        return {
            dateIso: d.dateIso,
            dateLabel: d.dateLabel,
            shortDate: `${d.dateIso.slice(8, 10)}/${d.dateIso.slice(5, 7)}`,
            weekday: d.weekday,
            monthKey: d.monthKey,
            orders: d.orders,
            uniqueBuyers: d.buyersSet.size,
            activationOrders: d.activationOrders,
            repurchaseOrders: d.repurchaseOrders,
            reversedOrders: d.reversedOrders,
            grossSales: d.grossSales,
            discount: d.discount,
            taxableRevenue: d.taxableRevenue,
            totalGst: d.totalGst,
            shippingCharged: d.shippingCharged,
            netAmount: d.netAmount,
            aov: d.orders > 0 ? round2(d.netAmount / d.orders) : 0,
            estCogs,
            estCommission,
            estPreOpexEbitda,
            ma7Revenue
        };
    });

    const dailyDesc = [...dailyAsc].reverse();

    // Daily telemetry + Top States + Order Status + Weekday Performance
    const stateMap = new Map();
    const statusMap = new Map();
    const weekdayMap = new Map(WEEKDAY_NAMES.map(day => [day, { weekday: day, orders: 0, netAmount: 0, activeDays: new Set() }]));
    const periodBuyers = new Set();
    let intraOrders = 0, interOrders = 0;
    let totalPeriodInvoices = 0, totalPeriodGross = 0, totalPeriodDiscount = 0;
    let totalPeriodTaxable = 0, totalPeriodGst = 0, totalPeriodShipping = 0, totalPeriodNet = 0;
    let activationOrders = 0, repurchaseOrders = 0, reversedOrders = 0, reversedValue = 0;

    for (const r of periodSales) {
        totalPeriodInvoices += 1;
        if (r.memberId) periodBuyers.add(r.memberId);
        totalPeriodGross += r.gross;
        totalPeriodDiscount += r.discount;
        totalPeriodTaxable += r.taxable;
        totalPeriodGst += r.totalGst;
        totalPeriodShipping += r.shipping;
        totalPeriodNet += r.netAmount;

        if (r.orderType === 'REPURCHASE') repurchaseOrders += 1;
        else activationOrders += 1;

        if (r.status === 'REVERSED') {
            reversedOrders += 1;
            reversedValue += r.netAmount;
        }
        if ((r.supplyType || '').toLowerCase().includes('intra')) intraOrders += 1;
        else interOrders += 1;

        statusMap.set(r.status, (statusMap.get(r.status) || 0) + 1);

        const st = stateMap.get(r.state) || { state: r.state, orders: 0, netAmount: 0 };
        st.orders += 1;
        st.netAmount = round2(st.netAmount + r.netAmount);
        stateMap.set(r.state, st);

        const wd = getIsoWeekdayLabel(r.dateIso);
        const wBucket = weekdayMap.get(wd);
        if (wBucket) {
            wBucket.orders += 1;
            wBucket.netAmount = round2(wBucket.netAmount + r.netAmount);
            wBucket.activeDays.add(r.dateIso);
        }
    }

    const bestDay = dailyAsc.reduce((best, d) => (!best || d.netAmount > best.netAmount) ? d : best, null);
    const busiestOrderDay = dailyAsc.reduce((best, d) => (!best || d.orders > best.orders) ? d : best, null);
    const activeDaysCount = dailyAsc.length;
    const avgDailyRevenue = activeDaysCount > 0 ? round2(totalPeriodNet / activeDaysCount) : 0;
    const avgDailyOrders = activeDaysCount > 0 ? round2(totalPeriodInvoices / activeDaysCount) : 0;

    // 3. Reconciled Monthly Analysis (exact Calendar Months)
    const monthlyMap = new Map();

    // Aggregate invoices into calendar months inside period
    for (const r of periodSales) {
        let m = monthlyMap.get(r.monthKey);
        if (!m) {
            m = {
                monthKey: r.monthKey,
                monthLabel: formatMonthLabel(r.monthKey),
                invoices: 0,
                buyersSet: new Set(),
                daysSet: new Set(),
                activationOrders: 0,
                repurchaseOrders: 0,
                reversedOrders: 0,
                grossSales: 0,
                discount: 0,
                taxableRevenue: 0,
                cgst: 0,
                sgst: 0,
                igst: 0,
                totalGst: 0,
                shippingCharged: 0,
                netCollected: 0,
                allocatedBusiness: 0,
                allocatedCogs: 0,
                allocatedCommission: 0,
                allocatedGst: 0,
                allocatedNetProfit: 0
            };
            monthlyMap.set(r.monthKey, m);
        }
        m.invoices += 1;
        if (r.memberId) m.buyersSet.add(r.memberId);
        m.daysSet.add(r.dateIso);
        if (r.orderType === 'REPURCHASE') m.repurchaseOrders += 1;
        else m.activationOrders += 1;
        if (r.status === 'REVERSED') m.reversedOrders += 1;
        m.grossSales = round2(m.grossSales + r.gross);
        m.discount = round2(m.discount + r.discount);
        m.taxableRevenue = round2(m.taxableRevenue + r.taxable);
        m.cgst = round2(m.cgst + r.cgst);
        m.sgst = round2(m.sgst + r.sgst);
        m.igst = round2(m.igst + r.igst);
        m.totalGst = round2(m.totalGst + r.totalGst);
        m.shippingCharged = round2(m.shippingCharged + r.shipping);
        m.netCollected = round2(m.netCollected + r.netAmount);
    }

    // Allocate every week's exact COGS, Commission, and Weekly Net Profit into calendar months weighted by daily sales!
    for (const w of weekAsc) {
        const weekDays = listIsoDaysBetween(w.weekStart, w.weekEnd);
        if (weekDays.length === 0) continue;

        const filteredWeekDays = weekDays.filter(d => (!filterFrom || d >= filterFrom) && (!filterTo || d <= filterTo));
        const activeWeekDays = filteredWeekDays.length > 0 ? filteredWeekDays : weekDays;

        // Calculate sales per month inside this week from dailyAllMap
        const monthWeights = new Map();
        let totalSalesWeight = 0;
        for (const dayIso of activeWeekDays) {
            const mk = dayIso.slice(0, 7);
            if (!monthlyMap.has(mk)) continue;
            const dayRev = dailyAllMap.get(dayIso)?.netAmount || 0;
            monthWeights.set(mk, (monthWeights.get(mk) || 0) + dayRev);
            totalSalesWeight += dayRev;
        }

        // Fallback to uniform day count if daily sales are missing for a boundary week
        if (totalSalesWeight <= 0) {
            for (const dayIso of activeWeekDays) {
                const mk = dayIso.slice(0, 7);
                if (!monthlyMap.has(mk)) continue;
                monthWeights.set(mk, (monthWeights.get(mk) || 0) + 1);
                totalSalesWeight += 1;
            }
        }

        if (totalSalesWeight <= 0) continue;
        for (const [mk, wt] of monthWeights.entries()) {
            const share = wt / totalSalesWeight;
            const m = monthlyMap.get(mk);
            if (!m) continue;
            m.allocatedBusiness = round2(m.allocatedBusiness + w.totalBusiness * share);
            m.allocatedCogs = round2(m.allocatedCogs + w.totalCost * share);
            m.allocatedCommission = round2(m.allocatedCommission + w.totalIncome * share);
            m.allocatedGst = round2(m.allocatedGst + w.gst * share);
            m.allocatedNetProfit = round2(m.allocatedNetProfit + w.netProfit * share);
        }
    }

    // Reconcile official GST Summary match and detect partial / ongoing MTD months
    const gstByKey = new Map((gstSummary || []).map(g => [g.monthKey, g]));
    const monthlyAscRaw = Array.from(monthlyMap.values()).sort((a, b) => a.monthKey.localeCompare(b.monthKey));
    const latestInvoiceDateIso = dailyAsc[dailyAsc.length - 1]?.dateIso || filterTo || '';
    const latestMonthDayNum = latestInvoiceDateIso ? parseInt(latestInvoiceDateIso.slice(8, 10), 10) : 31;

    const monthlyAsc = monthlyAscRaw.map((m, idx) => {
        const officialGst = gstByKey.get(m.monthKey);
        const [yrNum, moNum] = m.monthKey.split('-').map(Number);
        const calendarDaysInMonth = (yrNum && moNum) ? new Date(Date.UTC(yrNum, moNum, 0)).getUTCDate() : 30;
        const isCurrentMtd = Boolean(latestInvoiceDateIso && m.monthKey === latestInvoiceDateIso.slice(0, 7) && latestMonthDayNum < (calendarDaysInMonth - 1));
        const isPartialMonth = isCurrentMtd || Boolean(
            officialGst
            && m.invoices < officialGst.invoices
            && (m.monthKey === filterFrom.slice(0, 7) || m.monthKey === filterTo.slice(0, 7))
        );

        const prev = idx > 0 ? monthlyAscRaw[idx - 1] : null;
        const momGrowthPct = (prev && prev.netCollected > 0)
            ? round2(((m.netCollected - prev.netCollected) / prev.netCollected) * 100)
            : null;

        // Accounting P&L on Calendar Month:
        const grossProfitCm1 = round2(m.taxableRevenue - m.allocatedCogs);
        const grossMarginPct = m.taxableRevenue > 0 ? round2((grossProfitCm1 / m.taxableRevenue) * 100) : 0;

        const preOpexEbitda = round2(m.allocatedNetProfit);
        const ebitdaMarginOnTaxablePct = m.taxableRevenue > 0 ? round2((preOpexEbitda / m.taxableRevenue) * 100) : 0;
        const ebitdaMarginOnGrossPct = m.allocatedBusiness > 0 ? round2((preOpexEbitda / m.allocatedBusiness) * 100) : 0;
        const payoutPct = m.netCollected > 0 ? round2((m.allocatedCommission / m.netCollected) * 100) : 0;
        const cogsPct = m.taxableRevenue > 0 ? round2((m.allocatedCogs / m.taxableRevenue) * 100) : 0;

        const activeDays = m.daysSet.size;
        const elapsedDaysInMonth = isCurrentMtd ? latestMonthDayNum : calendarDaysInMonth;
        const projectedFullMonthNet = isCurrentMtd && elapsedDaysInMonth > 0
            ? round2((m.netCollected / elapsedDaysInMonth) * calendarDaysInMonth)
            : m.netCollected;

        return {
            monthKey: m.monthKey,
            monthLabel: m.monthLabel,
            isCurrentMtd,
            elapsedDaysInMonth,
            calendarDaysInMonth,
            projectedFullMonthNet,
            isPartialMonth,
            officialMonthInvoices: officialGst?.invoices || m.invoices,
            invoices: m.invoices,
            uniqueBuyers: m.buyersSet.size,
            activeDays,
            dailyAvgRevenue: activeDays > 0 ? round2(m.netCollected / activeDays) : 0,
            activationOrders: m.activationOrders,
            repurchaseOrders: m.repurchaseOrders,
            reversedOrders: m.reversedOrders,
            aov: m.invoices > 0 ? round2(m.netCollected / m.invoices) : 0,
            grossSales: m.grossSales,
            discount: m.discount,
            taxableRevenue: m.taxableRevenue,
            cgst: m.cgst,
            sgst: m.sgst,
            igst: m.igst,
            totalGst: m.totalGst,
            shippingCharged: m.shippingCharged,
            netCollected: m.netCollected,
            cogs: m.allocatedCogs,
            cogsPct,
            grossProfitCm1,
            grossMarginPct,
            commissionPayout: m.allocatedCommission,
            payoutPct,
            preOpexEbitda,
            ebitdaMarginOnTaxablePct,
            ebitdaMarginOnGrossPct,
            momGrowthPct
        };
    });

    const monthlyDesc = [...monthlyAsc].reverse();

    // 4. Shark Tank & CFO / EBITDA Intelligence Suite
    const wkKpis = weeklyAnalytics.kpis || {};
    const wkSum = weeklyAnalytics.summary || {};

    // Full completed months (excludes partial boundary & ongoing MTD month) for accurate ARR & CMGR
    const fullMonths = monthlyAsc.filter(m => !m.isPartialMonth && !m.isCurrentMtd && m.invoices >= 10);
    const latestFullMonth = fullMonths.length > 0 ? fullMonths[fullMonths.length - 1] : (monthlyAsc[monthlyAsc.length - 1] || null);
    const firstFullMonth = fullMonths.length > 0 ? fullMonths[0] : (monthlyAsc[0] || null);
    const mtdMonth = monthlyAsc.find(m => m.isCurrentMtd) || null;

    let cmgrPct = 0;
    if (firstFullMonth && latestFullMonth && fullMonths.length > 1 && firstFullMonth.netCollected > 0) {
        const periods = fullMonths.length - 1;
        cmgrPct = round2((Math.pow(latestFullMonth.netCollected / firstFullMonth.netCollected, 1 / periods) - 1) * 100);
    }

    // Annualized Run Rate (Latest Completed Full Month * 12, and Trailing 4 Weeks * 13)
    const last4Weeks = weeklyAnalytics.weeks.slice(0, Math.min(4, weeklyAnalytics.weeks.length));
    const last4WeeksBusiness = last4Weeks.reduce((acc, w) => acc + w.totalBusiness, 0);
    const arrFromRecentWeeks = last4Weeks.length > 0 ? round2((last4WeeksBusiness / last4Weeks.length) * 52) : 0;
    const arrFromLatestMonth = latestFullMonth ? round2(latestFullMonth.netCollected * 12) : arrFromRecentWeeks;
    const arrExGstFromLatestMonth = latestFullMonth ? round2(latestFullMonth.taxableRevenue * 12) : round2(arrFromRecentWeeks * 0.89);

    // P&L totals reconciled directly with Weekly KPIs + Sales Register Ex-GST revenue
    const orderCountForUnit = totalPeriodInvoices > 0 ? totalPeriodInvoices : 1;
    const totalSalesExGst = round2(totalPeriodTaxable);
    const grossProfitCm1 = round2(totalSalesExGst - (wkKpis.totalCost || 0));
    const preOpexEbitda = round2(wkKpis.netProfit || 0);

    // Unit economics per order
    const aovGrossPerOrder = totalPeriodInvoices > 0 ? round2(totalPeriodNet / orderCountForUnit) : 0;
    const netRevenueExGstPerOrder = totalPeriodInvoices > 0 ? round2(totalPeriodTaxable / orderCountForUnit) : 0;
    const gstPerOrder = totalPeriodInvoices > 0 ? round2((wkKpis.totalGst || totalPeriodGst) / orderCountForUnit) : 0;
    const cogsPerOrder = totalPeriodInvoices > 0 ? round2((wkKpis.totalCost || 0) / orderCountForUnit) : 0;
    const shippingPerOrder = totalPeriodInvoices > 0 ? round2((wkSum.totalShippingCharge || totalPeriodShipping) / orderCountForUnit) : 0;
    const commissionPerOrder = totalPeriodInvoices > 0 ? round2((wkKpis.totalIncomePaid || 0) / orderCountForUnit) : 0;
    const cm1PerOrder = round2(netRevenueExGstPerOrder - cogsPerOrder);
    const cm2PreOpexEbitdaPerOrder = totalPeriodInvoices > 0 ? round2(preOpexEbitda / orderCountForUnit) : 0;

    const grossMarginCm1Pct = totalSalesExGst > 0 ? round2((grossProfitCm1 / totalSalesExGst) * 100) : 0;
    const ebitdaMarginOnExGstPct = totalSalesExGst > 0 ? round2((preOpexEbitda / totalSalesExGst) * 100) : 0;
    const ebitdaMarginOnGrossPct = (wkKpis.totalBusiness || 0) > 0 ? round2((preOpexEbitda / wkKpis.totalBusiness) * 100) : 0;

    const stateBreakdown = Array.from(stateMap.values())
        .sort((a, b) => b.netAmount - a.netAmount)
        .slice(0, 15)
        .map(st => ({
            ...st,
            sharePct: totalPeriodNet > 0 ? round2((st.netAmount / totalPeriodNet) * 100) : 0
        }));

    const statusBreakdown = Array.from(statusMap.entries())
        .map(([status, count]) => ({
            status,
            count,
            pct: totalPeriodInvoices > 0 ? round2((count / totalPeriodInvoices) * 100) : 0
        }))
        .sort((a, b) => b.count - a.count);

    const weekdayBreakdown = Array.from(weekdayMap.values()).map(d => ({
        weekday: d.weekday,
        orders: d.orders,
        netAmount: d.netAmount,
        avgRevenuePerOccurrence: d.activeDays.size > 0 ? round2(d.netAmount / d.activeDays.size) : 0,
        occurrences: d.activeDays.size
    }));

    return {
        daily: {
            seriesAsc: dailyAsc,
            seriesDesc: dailyDesc,
            summary: {
                activeDaysCount,
                totalOrders: totalPeriodInvoices,
                uniqueBuyers: periodBuyers.size,
                totalGrossSales: round2(totalPeriodGross),
                totalDiscount: round2(totalPeriodDiscount),
                totalTaxableRevenue: round2(totalPeriodTaxable),
                totalGst: round2(totalPeriodGst),
                totalShippingCharged: round2(totalPeriodShipping),
                totalNetAmount: round2(totalPeriodNet),
                avgDailyRevenue,
                avgDailyOrders,
                overallAov: aovGrossPerOrder,
                activationOrders,
                repurchaseOrders,
                repeatOrderSharePct: totalPeriodInvoices > 0 ? round2((repurchaseOrders / totalPeriodInvoices) * 100) : 0,
                reversedOrders,
                reversedValue: round2(reversedValue),
                reversalRatePct: totalPeriodInvoices > 0 ? round2((reversedOrders / totalPeriodInvoices) * 100) : 0,
                intraOrders,
                interOrders,
                bestDay,
                busiestOrderDay
            },
            stateBreakdown,
            statusBreakdown,
            weekdayBreakdown
        },
        monthly: {
            seriesAsc: monthlyAsc,
            seriesDesc: monthlyDesc,
            gstSummaryOfficial: gstSummary || [],
            summary: {
                monthsCount: monthlyAsc.length,
                latestFullMonth,
                firstFullMonth,
                mtdMonth,
                cmgrPct,
                totalInvoices: monthlyAsc.reduce((a, x) => a + x.invoices, 0),
                totalGrossSales: round2(monthlyAsc.reduce((a, x) => a + x.grossSales, 0)),
                totalTaxableRevenue: round2(monthlyAsc.reduce((a, x) => a + x.taxableRevenue, 0)),
                totalCogs: round2(monthlyAsc.reduce((a, x) => a + x.cogs, 0)),
                totalGrossProfitCm1: round2(monthlyAsc.reduce((a, x) => a + x.grossProfitCm1, 0)),
                totalCommissionPayout: round2(monthlyAsc.reduce((a, x) => a + x.commissionPayout, 0)),
                totalPreOpexEbitda: round2(monthlyAsc.reduce((a, x) => a + x.preOpexEbitda, 0))
            }
        },
        dashboard: dashboard || null,
        sharkTank: {
            periodDays: activeDaysCount,
            periodMonthsExactApprox: Math.max(1, round2((weeklyAnalytics.weeks?.length || 1) / 4.345)),
            runRates: {
                dailyRunRate: avgDailyRevenue,
                avgOrdersPerDay: avgDailyOrders,
                latestMonthRunRate: latestFullMonth?.netCollected || 0,
                latestMonthLabel: latestFullMonth?.monthLabel || 'Latest Completed Month',
                mtdLabel: mtdMonth?.monthLabel || null,
                mtdActualToDate: mtdMonth?.netCollected || 0,
                mtdProjectedFullMonth: mtdMonth?.projectedFullMonthNet || 0,
                mtdElapsedDays: mtdMonth?.elapsedDaysInMonth || 0,
                arrGross: arrFromLatestMonth,
                arrExGst: arrExGstFromLatestMonth,
                arrFromRecent4Weeks: arrFromRecentWeeks,
                cmgrPct
            },
            pnl: {
                totalOrders: totalPeriodInvoices,
                grossMerchandiseSales: round2(totalPeriodNet),
                totalDiscount: round2(totalPeriodDiscount),
                netRevenueExGst: totalSalesExGst,
                weeklyBusinessBase: wkKpis.totalBusiness || 0,
                gstTotal: wkKpis.totalGst || round2(totalPeriodGst),
                cogs: wkKpis.totalCost || 0,
                grossProfitCm1,
                grossMarginCm1Pct,
                grossCommission: wkSum.totalGrossIncome || 0,
                tdsCollected: wkSum.totalTds || 0,
                adminFeeRetained: wkSum.totalAdminCharge || 0,
                repurchaseRetained: wkSum.totalRepurchase || 0,
                netCommissionPaid: wkKpis.totalIncomePaid || 0,
                shippingCharged: wkSum.totalShippingCharge || round2(totalPeriodShipping),
                preOpexEbitda,
                ebitdaMarginOnGrossPct,
                ebitdaMarginOnExGstPct
            },
            unitEconomics: {
                aovInclGst: aovGrossPerOrder,
                gstPerOrder,
                netRevenueExGstPerOrder,
                cogsPerOrder,
                cm1PerOrder,
                grossMarginCm1Pct,
                commissionPerOrder,
                shippingPerOrder,
                cm2PreOpexEbitdaPerOrder
            },
            customerHealth: {
                totalMembers: dashboard?.totalMembers || 0,
                activeMembers: dashboard?.activeMembers || 0,
                activeMemberPct: dashboard?.activeMemberPct || 0,
                joinedToday: dashboard?.joinedToday || 0,
                joinedThisMonth: dashboard?.joinedThisMonth || 0,
                uniqueBuyersInPeriod: periodBuyers.size,
                ordersPerBuyer: periodBuyers.size > 0 ? round2(totalPeriodInvoices / periodBuyers.size) : 0,
                activationOrders,
                repurchaseOrders,
                repeatOrderSharePct: totalPeriodInvoices > 0 ? round2((repurchaseOrders / totalPeriodInvoices) * 100) : 0,
                deliverySuccessPct: totalPeriodInvoices > 0 ? round2(((totalPeriodInvoices - reversedOrders) / totalPeriodInvoices) * 100) : 100,
                reversalRatePct: totalPeriodInvoices > 0 ? round2((reversedOrders / totalPeriodInvoices) * 100) : 0,
                walletLiability: dashboard?.walletLiability || 0,
                earningWallet: dashboard?.earningWallet || 0,
                fundWallet: dashboard?.fundWallet || 0,
                incomeCreditedTotal: dashboard?.incomeCreditedTotal || 0,
                incomeCreditedThisMonth: dashboard?.incomeCreditedThisMonth || 0,
                paidOutToDate: dashboard?.paidOutToDate || 0,
                payoutsPending: dashboard?.payoutsPending || 0
            }
        }
    };
}

/**
 * Fetches live Weekly, Monthly (GST Summary), Daily (CA Sales Register), and Dashboard data
 * from Avira Global in parallel, saves snapshots to PostgreSQL, and falls back gracefully on timeout/network loss.
 */
async function fetchAndSyncWeeklyReport(options = {}) {
    const cleanFrom = sanitizeIsoQueryDate(options.from);
    const cleanTo = sanitizeIsoQueryDate(options.to);
    const mode = String(options.mode || 'live').toLowerCase();
    const cacheKey = (cleanFrom || cleanTo) ? `${cleanFrom || 'start'}_${cleanTo || 'latest'}` : 'default';

    const withTimeout = (promise) => Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Avira Global request timed out')), DEFAULT_TIMEOUT_MS))
    ]);

    if (mode !== 'cache') {
        try {
            const weeklyQs = new URLSearchParams();
            if (cleanFrom) weeklyQs.set('from', cleanFrom);
            if (cleanTo) weeklyQs.set('to', cleanTo);
            const weeklyUrl = weeklyQs.toString() ? `/AVGControl/weekly?${weeklyQs.toString()}` : '/AVGControl/weekly';

            // Pre-authenticate once before firing parallel requests so only 1 login occurs on cold boot
            await withTimeout(orderSyncBot.getAuthenticatedCookies(false));

            // First get weekly + gst-summary + dashboard in parallel; then align sales window to cover boundary weeks
            const [weeklyHtml, gstHtml, dashHtml] = await withTimeout(Promise.all([
                orderSyncBot.fetchWithAuth(weeklyUrl),
                orderSyncBot.fetchWithAuth('/AVGControl/ca/gst-summary').catch(() => ''),
                orderSyncBot.fetchWithAuth('/AVGControl/dashboard').catch(() => '')
            ]));

            const parsedWeekly = parseWeeklyReportHtml(weeklyHtml);
            const weeklyAnalytics = computeWeeklyAnalytics(parsedWeekly.weeks, parsedWeekly.kpis);

            const effectiveFrom = cleanFrom || parsedWeekly.filterFrom || weeklyAnalytics.chronologicalWeeks[0]?.weekStart || '';
            const effectiveTo = cleanTo || parsedWeekly.filterTo || weeklyAnalytics.weeks[0]?.weekEnd || '';

            const salesFetchFrom = [effectiveFrom, weeklyAnalytics.chronologicalWeeks[0]?.weekStart].filter(Boolean).sort()[0] || '2026-06-01';
            const salesFetchTo = [effectiveTo, weeklyAnalytics.weeks[0]?.weekEnd].filter(Boolean).sort().pop() || '2026-12-31';

            const salesHtml = await withTimeout(
                orderSyncBot.fetchWithAuth(`/AVGControl/ca/sales?from=${encodeURIComponent(salesFetchFrom)}&to=${encodeURIComponent(salesFetchTo)}`)
            ).catch(() => '');

            const salesRows = parseCaSalesHtml(salesHtml);
            const gstSummary = parseGstSummaryHtml(gstHtml);
            const dashboard = parseDashboardHtml(dashHtml);

            const executive = buildExecutiveIntelligence({
                weeklyAnalytics,
                salesRows,
                gstSummary,
                dashboard,
                range: { from: effectiveFrom, to: effectiveTo }
            });

            const fullPayload = {
                success: true,
                source: 'live',
                warning: null,
                syncedAt: new Date().toISOString(),
                range: { from: effectiveFrom, to: effectiveTo },
                ...weeklyAnalytics,
                ...executive
            };

            // Persist both weekly_report_weeks and full executive snapshot asynchronously (awaited quickly)
            await Promise.all([
                parsedWeekly.weeks.length > 0 ? db.upsertWeeklyReportWeeks(parsedWeekly.weeks).catch(() => {}) : Promise.resolve(),
                db.upsertExecutiveSnapshot(cacheKey, fullPayload).catch(() => {})
            ]);

            return fullPayload;
        } catch (liveErr) {
            console.warn('⚠️ Live Executive Analytics fetch failed, checking PostgreSQL snapshot:', liveErr.message);

            const snap = await db.getExecutiveSnapshot(cacheKey).catch(() => null);
            if (snap?.payload_json) {
                return {
                    ...snap.payload_json,
                    success: true,
                    source: 'cache-fallback',
                    warning: `Live portal fetch failed (${liveErr.message}). Showing synced PostgreSQL snapshot.`,
                    syncedAt: snap.synced_at ? new Date(snap.synced_at).toISOString() : snap.payload_json.syncedAt
                };
            }

            const cachedRows = await db.getCachedWeeklyReportWeeks(cleanFrom, cleanTo).catch(() => []);
            const weeklyAnalytics = computeWeeklyAnalytics(cachedRows, null);
            const fallbackRange = {
                from: cleanFrom || weeklyAnalytics.chronologicalWeeks[0]?.weekStart || '',
                to: cleanTo || weeklyAnalytics.weeks[0]?.weekEnd || ''
            };
            const executive = buildExecutiveIntelligence({
                weeklyAnalytics,
                salesRows: [],
                gstSummary: [],
                dashboard: null,
                range: fallbackRange
            });

            return {
                success: true,
                source: 'cache-fallback',
                warning: `Live portal fetch failed (${liveErr.message}). Showing cached weekly snapshot.`,
                syncedAt: cachedRows[0]?.synced_at ? new Date(cachedRows[0].synced_at).toISOString() : null,
                range: fallbackRange,
                ...weeklyAnalytics,
                ...executive
            };
        }
    }

    const snap = await db.getExecutiveSnapshot(cacheKey).catch(() => null);
    if (snap?.payload_json) {
        return {
            ...snap.payload_json,
            success: true,
            source: 'cache',
            warning: null,
            syncedAt: snap.synced_at ? new Date(snap.synced_at).toISOString() : snap.payload_json.syncedAt
        };
    }

    const cachedRows = await db.getCachedWeeklyReportWeeks(cleanFrom, cleanTo);
    const weeklyAnalytics = computeWeeklyAnalytics(cachedRows, null);
    const fallbackRange = {
        from: cleanFrom || weeklyAnalytics.chronologicalWeeks[0]?.weekStart || '',
        to: cleanTo || weeklyAnalytics.weeks[0]?.weekEnd || ''
    };
    const executive = buildExecutiveIntelligence({
        weeklyAnalytics,
        salesRows: [],
        gstSummary: [],
        dashboard: null,
        range: fallbackRange
    });

    return {
        success: true,
        source: 'cache',
        warning: null,
        syncedAt: cachedRows[0]?.synced_at ? new Date(cachedRows[0].synced_at).toISOString() : null,
        range: fallbackRange,
        ...weeklyAnalytics,
        ...executive
    };
}

module.exports = {
    parseInrNumber,
    normalizeToIsoDate,
    parseWeekDateLabel,
    sanitizeIsoQueryDate,
    parseWeeklyReportHtml,
    parseDashboardHtml,
    parseGstSummaryHtml,
    parseCaSalesHtml,
    computeWeeklyAnalytics,
    buildExecutiveIntelligence,
    fetchAndSyncWeeklyReport
};
