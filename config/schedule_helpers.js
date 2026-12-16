/**
 * Shared IST (Asia/Kolkata, UTC+05:30) fixed-time schedule helpers
 * used across Avira Tracking Update Bot & India Post Portal Bot.
 */

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function normalizeDailyTimeHHMM(raw, fallback = '22:00') {
    const m = String(raw || '').trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return fallback;
    const hh = parseInt(m[1], 10);
    const mm = parseInt(m[2], 10);
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return fallback;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function formatDailyTimeLabel(hhmm, fallback = '22:00') {
    const clean = normalizeDailyTimeHHMM(hhmm, fallback);
    const [hh, mm] = clean.split(':').map(Number);
    const suffix = hh >= 12 ? 'PM' : 'AM';
    const h12 = hh % 12 === 0 ? 12 : hh % 12;
    return `${h12}:${String(mm).padStart(2, '0')} ${suffix} IST`;
}

function formatMultiDailyLabel(times = [], fallback = ['10:00', '20:00']) {
    const list = (Array.isArray(times) && times.length > 0 ? times : fallback)
        .map((t, idx) => formatDailyTimeLabel(t, fallback[idx] || fallback[0]))
        .map(s => s.replace(/\s+IST$/i, ''));
    return `${list.join(' & ')} IST`;
}

function computeNextDailyRunIso(hhmm, fromMs = Date.now(), fallback = '22:00') {
    const clean = normalizeDailyTimeHHMM(hhmm, fallback);
    const [hh, mm] = clean.split(':').map(Number);
    const istNow = new Date(fromMs + IST_OFFSET_MS);
    let targetMs = Date.UTC(
        istNow.getUTCFullYear(),
        istNow.getUTCMonth(),
        istNow.getUTCDate(),
        hh,
        mm,
        0,
        0
    ) - IST_OFFSET_MS;
    if (targetMs <= fromMs + 1000) {
        targetMs += 24 * 60 * 60 * 1000;
    }
    return new Date(targetMs).toISOString();
}

function computeNextMultiDailyRunIso(times = ['10:00', '20:00'], fromMs = Date.now()) {
    const cleanList = [...new Set(
        (Array.isArray(times) && times.length > 0 ? times : ['10:00', '20:00'])
            .map((t, idx) => normalizeDailyTimeHHMM(t, idx === 0 ? '10:00' : '20:00'))
    )].sort();

    let earliestMs = Infinity;
    let earliestSlot = cleanList[0];

    for (const slot of cleanList) {
        const iso = computeNextDailyRunIso(slot, fromMs, slot);
        const ts = Date.parse(iso);
        if (ts < earliestMs) {
            earliestMs = ts;
            earliestSlot = slot;
        }
    }

    return {
        nextRunIso: new Date(earliestMs).toISOString(),
        nextSlotHHMM: earliestSlot,
        nextSlotLabel: formatDailyTimeLabel(earliestSlot, earliestSlot)
    };
}

module.exports = {
    IST_OFFSET_MS,
    normalizeDailyTimeHHMM,
    formatDailyTimeLabel,
    formatMultiDailyLabel,
    computeNextDailyRunIso,
    computeNextMultiDailyRunIso
};
