/**
 * 🧩 Avira Global HTML Parser & Label Slip Rewriter
 * Extracts order metadata, invoice items/qty, and label shipping details
 * from Avira Control Portal HTML pages.
 */

/**
 * Decodes common HTML entities into plain UTF-8 text.
 */
function decodeHtmlEntities(str) {
    if (!str) return '';
    return String(str)
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#x27;|&#39;|&apos;/gi, "'")
        .replace(/&#x20B9;|&#8377;/gi, '₹')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)))
        .trim();
}

/**
 * Strips HTML tags and normalizes whitespace.
 */
function stripTags(html) {
    return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '));
}

/**
 * Extracts an attribute value from an HTML snippet containing a marker (e.g. data-f="Pincode").
 */
function extractInputValue(block, fieldName) {
    const tagRegex = new RegExp(`<input[^>]*data-f=["']${fieldName}["'][^>]*>`, 'i');
    const tagMatch = block.match(tagRegex);
    if (!tagMatch) return '';
    const valMatch = tagMatch[0].match(/value=(?:"([^"]*)"|'([^']*)')/i);
    return valMatch ? decodeHtmlEntities((valMatch[1] ?? valMatch[2]) || '') : '';
}

/**
 * Extracts the selected value from <select name="status">...</select> in an Avira order row/form.
 */
function extractSelectedOrderStatus(htmlSnippet) {
    const selectMatch = String(htmlSnippet || '').match(/<select[^>]*name=["']status["'][^>]*>([\s\S]*?)<\/select>/i);
    const selectHtml = selectMatch ? selectMatch[1] : String(htmlSnippet || '');
    const selectedOptionTag = selectHtml.match(/<option\b[^>]*\bselected\b[^>]*>/i)?.[0] || '';
    const selectedValMatch = selectedOptionTag.match(/\bvalue=(?:"([^"]*)"|'([^']*)')/i);
    return selectedValMatch ? (selectedValMatch[1] ?? selectedValMatch[2] ?? '').trim().toUpperCase() : '';
}

/**
 * Parses rows from /AVGControl/orders?status=ALL&size=all into structured order records.
 * Retains orders on or after 1 September 2026 (same protocol as v1).
 */
function parseOrdersTableRows(html) {
    const rows = String(html || '').match(/<tr[\s\S]*?<\/tr>/gi) || [];
    const parsedOrders = [];
    const minSyncDate = new Date(2026, 8, 1, 0, 0, 0).getTime();

    for (const row of rows) {
        if (row.includes('<th') || !row.includes('ORD-')) continue;

        try {
            const ordMatch = row.match(/data-value="(ORD-[0-9]+)"/i) || row.match(/<b>(ORD-[0-9]+)<\/b>/i);
            const orderNo = ordMatch ? ordMatch[1].trim().toUpperCase() : null;
            if (!orderNo) continue;

            // Internal Avira numeric order ID (e.g. 83507)
            const idMatch =
                row.match(/name="ord"\s+value="(\d+)"/i) ||
                row.match(/value="(\d+)"[^>]*class="av-ordchk"/i) ||
                row.match(/\/AVGControl\/orders\/(\d+)\/(?:invoice|label)/i);
            const avgOrderId = idMatch ? idMatch[1].trim() : null;

            // Invoice number (may be '-' or blank if not issued)
            const invAttrMatch = row.match(/data-label="Invoice"[^>]*data-value="([^"]*)"/i);
            let invoiceNo = invAttrMatch ? decodeHtmlEntities(invAttrMatch[1]) : '';
            if (invoiceNo === '-' || invoiceNo === '—') invoiceNo = '';

            // Order Date
            const dateMatch = row.match(/<td data-value="[0-9-:\s]+">([^<]+)<\/td>/i);
            let orderDate = dateMatch ? stripTags(dateMatch[1]) : '';
            if (!orderDate) {
                const fallbackDate = row.match(/data-value="([0-9]{4}-[0-9]{2}-[0-9]{2}\s+[0-9]{2}:[0-9]{2})"/i);
                orderDate = fallbackDate ? fallbackDate[1].trim() : '';
            }

            // Date Filter: Only retain orders on or after 1 September 2026
            const parsedDate = new Date(orderDate).getTime();
            if (!isNaN(parsedDate) && parsedDate < minSyncDate) {
                continue;
            }

            // Member ID & Name
            const memberMatch = row.match(/members\?q=([A-Za-z0-9]+)/i);
            const memberId = memberMatch ? memberMatch[1].trim().toUpperCase() : '';

            const nameMatch = row.match(/<div style="font-size:\.8rem;color:var\(--av-muted\)">([^<]+)<\/div>/i);
            const name = nameMatch ? decodeHtmlEntities(nameMatch[1]) : '';

            // PV and Amount
            const numValues = [];
            const numRegex = /<td class="av-num" data-value="([^"]+)">/gi;
            let numMatch;
            while ((numMatch = numRegex.exec(row)) !== null) {
                numValues.push(numMatch[1].trim());
            }
            const pv = numValues[0] || '0';
            const amount = numValues[1] || '0';

            const formStatus = extractSelectedOrderStatus(row);

            // Pills: Order Type (+ optional Consistency tag), Payment Status, Portal Order Status
            const pills = [...row.matchAll(/<span class="av-pill[^"]*">([\s\S]*?)<\/span>/gi)]
                .map(m => stripTags(m[1]).toUpperCase())
                .filter(Boolean);

            const orderType = pills[0] || '';
            const avgPaymentStatus = pills.length >= 2 ? pills[pills.length - 2] : (pills[1] || '');
            const avgStatus = formStatus || (pills.length >= 3 ? pills[pills.length - 1] : '');

            parsedOrders.push({
                order_no: orderNo,
                avg_order_id: avgOrderId,
                invoice_no: invoiceNo,
                order_date: orderDate,
                member_id: memberId,
                name,
                order_type: orderType,
                pv,
                amount,
                avg_payment_status: avgPaymentStatus,
                avg_status: avgStatus
            });
        } catch (err) {
            console.warn('⚠️ Error parsing order row:', err.message);
        }
    }

    return parsedOrders;
}

/**
 * Parses Avira invoice HTML (/invoice or /print-bills) into a Map keyed by order_no.
 * Extracts item names, quantities, invoice_no, and fallback phone/address/state/pincode.
 */
function parsePrintBillsHtml(html) {
    const resultMap = new Map();
    const blocks = String(html || '').split(/<div class="av-invoice">/i).slice(1);

    for (const block of blocks) {
        const ordMatch = block.match(/Order:\s*(ORD-[0-9]+)/i);
        const orderNo = ordMatch ? ordMatch[1].trim().toUpperCase() : null;
        if (!orderNo) continue;

        const invMatch = block.match(/Inv\.\s*No\.\s*:\s*([^<\s]+)/i);
        const invoiceNo = invMatch && invMatch[1] !== '-' ? decodeHtmlEntities(invMatch[1]) : '';

        // Parse line items table
        const tbodyMatch = block.match(/<table class="av-bill__grid av-bill__lines">[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/i);
        const items = [];
        if (tbodyMatch) {
            const rowMatches = tbodyMatch[1].matchAll(/<tr>([\s\S]*?)<\/tr>/gi);
            for (const rm of rowMatches) {
                const tds = [...rm[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(c => stripTags(c[1]));
                if (tds.length >= 4 && tds[1]) {
                    items.push({
                        product: tds[1],
                        hsn: tds[2] || '',
                        qty: parseInt(tds[3], 10) || 1,
                        rate: tds[4] || '',
                        pv: tds[6] || '',
                        net_amt: tds[13] || ''
                    });
                }
            }
        }

        // Extract Buyer (0) & Consignee (1) name/phone/address/state/pincode as fallback
        const names = [...block.matchAll(/Name\s*:\s*<\/td>\s*<td>\s*<b>([^<]*)<\/b>/gi)]
            .map(m => decodeHtmlEntities(m[1]));
        const phones = [...block.matchAll(/Phone\s*:\s*<\/td>\s*<td>\s*<b>([^<]*)<\/b>/gi)]
            .map(m => decodeHtmlEntities(m[1]));
        const addresses = [...block.matchAll(/Address\s*:\s*<\/td>\s*<td>\s*<b>([^<]*)<\/b>/gi)]
            .map(m => decodeHtmlEntities(m[1]));
        const states = [...block.matchAll(/STATE\s*:\s*<b>([^<]*)<\/b>/gi)]
            .map(m => decodeHtmlEntities(m[1]));
        const pins = [...block.matchAll(/PINCODE\s*:\s*<b>([^<]*)<\/b>/gi)]
            .map(m => decodeHtmlEntities(m[1]));

        const pickPreferConsignee = (arr) => (arr[1] || arr[0] || '').trim();

        resultMap.set(orderNo, {
            order_no: orderNo,
            invoice_no: invoiceNo,
            items,
            name: pickPreferConsignee(names),
            phone: pickPreferConsignee(phones),
            address: pickPreferConsignee(addresses),
            state: pickPreferConsignee(states),
            pincode: pickPreferConsignee(pins)
        });
    }

    return resultMap;
}

/**
 * Parses Avira label HTML (/label or /print-labels) into a Map keyed by order_no (and avg_order_id fallback).
 * Extracts recipient name, mobile, pincode, address, city, state.
 */
function parsePrintLabelsHtml(html) {
    const byOrderNo = new Map();
    const byAvgId = new Map();
    const blocks = String(html || '').split(/<div class="lbl" data-label/i).slice(1);

    for (const block of blocks) {
        const oidMatch = block.match(/data-order="(\d+)"/i);
        const avgOrderId = oidMatch ? oidMatch[1].trim() : null;

        const ordMatch = block.match(/Order\s+(ORD-[0-9]+)/i) || block.match(/(ORD-[0-9]+)/i);
        const orderNo = ordMatch ? ordMatch[1].trim().toUpperCase() : null;

        const name =
            extractInputValue(block, 'ContactName') ||
            decodeHtmlEntities(block.match(/data-to="name"[^>]*>([^<]*)/i)?.[1] || '');
        const mobile =
            extractInputValue(block, 'ContactMobile') ||
            decodeHtmlEntities(block.match(/data-to="mob"[^>]*>\s*Mob:\s*([^<]+)/i)?.[1] || '');
        const placeText = decodeHtmlEntities(block.match(/data-to="place"[^>]*>([^<]*)/i)?.[1] || '');
        const pincode =
            extractInputValue(block, 'Pincode') ||
            (placeText.match(/-\s*([0-9]{6})\b/)?.[1] || '');
        const address = extractInputValue(block, 'AddressLine');
        const city = extractInputValue(block, 'CityName');
        const state = extractInputValue(block, 'StateName');

        const parsed = {
            avg_order_id: avgOrderId,
            order_no: orderNo,
            name: name.trim(),
            mobile: mobile.trim(),
            pincode: pincode.trim(),
            address: address.trim(),
            city: city.trim(),
            state: state.trim()
        };

        if (orderNo) byOrderNo.set(orderNo, parsed);
        if (avgOrderId) byAvgId.set(avgOrderId, parsed);
    }

    return { byOrderNo, byAvgId };
}

/**
 * Rewrites Avira Global label HTML so it works cleanly inside AviraCare's proxy route
 * while keeping the exact 100x100mm print layout and barcode identical.
 */
function rewriteLabelSlipHtml(html, { backUrl = '/admin/orders/pending', autoprint = false } = {}) {
    let output = String(html || '');

    // Point "Back to orders" button to our app's Orders page
    output = output.replace(/href="\/AVGControl\/orders"/gi, `href="${backUrl}"`);

    // Hide Avira's inline address editor controls & verification token UI (screen-only)
    const hideEditorCss = `<style>.editbtn,.editor,.saved{display:none!important;}</style>`;
    if (output.includes('</head>')) {
        output = output.replace('</head>', `${hideEditorCss}\n</head>`);
    } else {
        output = hideEditorCss + output;
    }

    if (autoprint && !output.includes('window.print()')) {
        const printScript = `<script>window.addEventListener('load',function(){setTimeout(function(){window.print();},250);});</script>`;
        output = output.includes('</body>')
            ? output.replace('</body>', `${printScript}\n</body>`)
            : output + printScript;
    }

    return output;
}

module.exports = {
    decodeHtmlEntities,
    extractSelectedOrderStatus,
    stripTags,
    parseOrdersTableRows,
    parsePrintBillsHtml,
    parsePrintLabelsHtml,
    rewriteLabelSlipHtml
};
