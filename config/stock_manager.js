/**
 * 📦 AviraCare Stock & Warehouse Inventory Engine
 * - Imports single SKUs directly from Avira Global (/AVGControl/products): Name, Selling Price, PV (Opening Qty = 0)
 * - Smartly resolves Order items_json (including "X Combo: 12 Products Combo" & spelling aliases)
 * - Auto-reserves PENDING/WAITING order quantities & auto-deducts atomically on DISPATCHED / SHOPPY / REDISPATCHED
 * - Supports Good Restock (+) vs Damaged Write-off on RETURNED orders, plus manual Opening & Purchase Inward entries
 */

const db = require('../db');
const pool = db.pool;
const orderSyncBot = require('./order_sync');
const { decodeHtmlEntities, stripTags } = require('./order_details_parser');

const SHIPPED_ACTIVE_STATUSES = new Set(['DISPATCHED', 'SHOPPY', 'REDISPATCHED']);
const UNSHIPPED_RESERVED_STATUSES = new Set(['PENDING', 'WAITING']);

// Verified 12 individual component products inside "12 Products Combo" (AV-CB-001)
const TWELVE_PRODUCTS_COMBO_COMPONENTS = [
    'Choco Brain Powder',
    '24 Herbs Shampoo',
    'Sanitary Napkins',
    'Neem Soap',
    '5 in 1 Face Wash',
    'Premium Tea Leaves',
    'Night Cream',
    'Salicylic Acid Face Cleanser',
    'Neemadent ToothPaste',
    'BLACK Mahendi',
    '34 Herbs Regrowth Hair Oil',
    'Multi Vitamin Capsule'
];

// Built-in fallback normalizations for known order invoice typos & marketing titles
const BUILTIN_NAME_SYNONYMS = {
    '5 in 1 fach wash': '5 in 1 face wash',
    '34 herb hair oil': '34 herbs regrowth hair oil',
    '34 herbs kshirpak root regrowth elixir': '34 herbs regrowth hair oil',
    'onion hair oil': 'red onion hair oil',
    'cold-pressed red onion & kalonji hair oil': 'red onion hair oil',
    'cold pressed red onion & kalonji hair oil': 'red onion hair oil',
    'cold pressed red onion kalonji hair oil': 'red onion hair oil',
    '24 herbs follicle rejuvenating cleanser': '24 herbs shampoo',
    'avira de addiction': 'avira de-addiction',
    'fat loss capsules': 'fat loss capsule',
    'kashmiri wild rose grade 1 bathing bar': 'rose soap',
    'kashmiri wild rose grade-1 bathing bar': 'rose soap',
    'purifying neem & aloe skin defender bar': 'neem soap',
    'purifying neem aloe skin defender bar': 'neem soap',
    'neemadent pure clove & babool herbal paste': 'neemadent toothpaste',
    'neemadent pure clove babool herbal paste': 'neemadent toothpaste',
    'radiance niacinamide & zinc clarifying wash': 'niacinamide face-wash',
    'radiance niacinamide zinc clarifying wash': 'niacinamide face-wash',
    'pure himalayan shilajit & ashwagandha elixir': 'maxx power capsule',
    'pure himalayan shilajit ashwagandha elixir': 'maxx power capsule',
    'face cleanser': 'salicylic acid face cleanser',
    'women special': 'women special powder',
    '4999/-': '12 products combo'
};

/**
 * Decodes decimal, hexadecimal (e.g. &#xB7;, &#x2B;), and named HTML entities cleanly.
 */
function decodeAllHtmlEntities(str) {
    return decodeHtmlEntities(String(str || ''))
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/&middot;/gi, '·')
        .replace(/&nbsp;/gi, ' ')
        .trim();
}

/**
 * Normalizes a numeric price/qty string into a clean number rounded to 2 decimal places.
 */
function parseCleanNumber(val, fallback = 0) {
    if (val === null || val === undefined || val === '') return fallback;
    const cleaned = decodeAllHtmlEntities(val).replace(/[₹,\s]/g, '').trim();
    const num = Number(cleaned);
    if (!Number.isFinite(num)) return fallback;
    return Math.round((num + Number.EPSILON) * 100) / 100;
}

/**
 * Normalizes a product string for flexible case- and punctuation-insensitive lookup.
 */
function normalizeKey(raw) {
    return decodeAllHtmlEntities(raw)
        .toLowerCase()
        .replace(/\s*\+\s*/g, '+')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Strips "Combo: ..." suffixes and extra punctuation to extract the base product name from an invoice line item.
 */
function extractBaseOrderItemName(rawProductName) {
    let text = decodeAllHtmlEntities(rawProductName).trim();
    const comboMatch = text.match(/^(.*?)\s+combo\s*:\s*.+$/i);
    if (comboMatch && comboMatch[1]) {
        text = comboMatch[1].trim();
    }
    return text;
}

/**
 * Parses Avira Global /AVGControl/products HTML rows, keeping ONLY single tracked products
 * (excluding combos like "12 Products Combo"). Extracts Name, Selling Price, PV, SKU, and Pack Size.
 */
function parseAviraGlobalProductsHtml(html) {
    const tbody = String(html || '').match(/<tbody[\s\S]*?<\/tbody>/i)?.[0] || '';
    const trs = tbody.match(/<tr[\s\S]*?<\/tr>/gi) || [];
    const parsed = [];

    for (const tr of trs) {
        const tds = tr.match(/<td[\s\S]*?<\/td>/gi) || [];
        if (tds.length < 7) continue;

        const boldName = decodeAllHtmlEntities(stripTags(tds[1].match(/<b[^>]*>([\s\S]*?)<\/b>/i)?.[1] || ''));
        const subMeta = decodeAllHtmlEntities(stripTags(tds[1].match(/<div[^>]*>([\s\S]*?)<\/div>/i)?.[1] || ''));
        const category = decodeAllHtmlEntities(stripTags(tds[2]));
        const mrp = parseCleanNumber(stripTags(tds[3]), 0);
        const dp = parseCleanNumber(stripTags(tds[4]), 0);
        const pv = parseCleanNumber(stripTags(tds[5]), 0);
        const stockText = decodeAllHtmlEntities(stripTags(tds[6]));

        if (!boldName) continue;
        const isCombo = stockText.toLowerCase().includes('not tracked') || category.toUpperCase() === 'COMBO';
        const aviraStock = !isCombo ? parseCleanNumber(stockText, null) : null;

        // subMeta format: "NONISO-092745 · 100 gm · featured" or "AV-CB-001 · 12in1 · combo · featured"
        const metaParts = subMeta.split(/[\u00b7•]/).map(p => p.trim()).filter(p => p && !['featured', 'combo'].includes(p.toLowerCase()));
        const avgSku = metaParts[0] || boldName.toUpperCase().replace(/[^A-Z0-9]+/g, '-').slice(0, 40);
        const packSize = metaParts.slice(1).join(' · ');

        const comboItems = (isCombo && normalizeKey(boldName) === '12 products combo')
            ? [...TWELVE_PRODUCTS_COMBO_COMPONENTS]
            : [];

        parsed.push({
            avgSku,
            baseName: boldName,
            packSize,
            category,
            sellingPrice: dp > 0 ? dp : mrp,
            pv,
            isCombo,
            comboItems,
            aviraStock
        });
    }

    // Disambiguate duplicate base names (e.g. "Avira Bloom+" 100 ml vs 250 ml Liquid)
    const nameCounts = new Map();
    for (const item of parsed) {
        const key = normalizeKey(item.baseName);
        nameCounts.set(key, (nameCounts.get(key) || 0) + 1);
    }

    return parsed.map(item => {
        const count = nameCounts.get(normalizeKey(item.baseName)) || 0;
        const displayName = (count > 1 && item.packSize)
            ? `${item.baseName} (${item.packSize})`
            : item.baseName;
        return {
            avgSku: item.avgSku,
            name: displayName,
            baseName: item.baseName,
            packSize: item.packSize,
            category: item.category,
            sellingPrice: item.sellingPrice,
            pv: item.pv,
            isCombo: item.isCombo,
            comboItems: item.comboItems,
            aviraStock: item.aviraStock
        };
    });
}

/**
 * Syncs Name, Selling Price, PV, SKU, and Pack Size of Avira Global products into stock_products.
 * Preserves local opening/current stock by default unless importStock=true is passed explicitly.
 */
async function syncProductsFromAviraGlobal({ importStock = false, actor = 'admin' } = {}) {
    await db.ensureStockSchema();
    const html = await orderSyncBot.fetchWithAuth('/AVGControl/products');
    const items = parseAviraGlobalProductsHtml(html);

    if (items.length === 0) {
        throw new Error('No individual products parsed from /AVGControl/products.');
    }

    let addedCount = 0;
    let updatedCount = 0;
    const stockImportEntries = [];

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        for (const item of items) {
            const res = await client.query(`
                INSERT INTO stock_products (avg_sku, name, category, pack_size, selling_price, pv, is_combo, combo_items_json, opening_qty, current_qty, synced_at, updated_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 0, 0, NOW(), NOW())
                ON CONFLICT (avg_sku) DO UPDATE SET
                    name = EXCLUDED.name,
                    category = EXCLUDED.category,
                    pack_size = EXCLUDED.pack_size,
                    selling_price = EXCLUDED.selling_price,
                    pv = EXCLUDED.pv,
                    is_combo = EXCLUDED.is_combo,
                    combo_items_json = CASE
                        WHEN jsonb_array_length(EXCLUDED.combo_items_json) > 0 THEN EXCLUDED.combo_items_json
                        ELSE stock_products.combo_items_json
                    END,
                    synced_at = NOW(),
                    updated_at = NOW()
                RETURNING id, (xmax = 0) AS inserted
            `, [item.avgSku, item.name, item.category, item.packSize, item.sellingPrice, item.pv, Boolean(item.isCombo), JSON.stringify(item.comboItems || [])]);

            const row = res.rows[0];
            if (row?.inserted) addedCount++;
            else updatedCount++;

            if (importStock && row?.id && !item.isCombo && item.aviraStock !== null) {
                stockImportEntries.push({
                    id: row.id,
                    qty: item.aviraStock,
                    note: 'Imported from Avira Global (/AVGControl/products)'
                });
            }
        }
        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }

    let stockUpdatedCount = 0;
    if (importStock && stockImportEntries.length > 0) {
        const stockRes = await saveBulkOpeningStock(stockImportEntries, actor);
        stockUpdatedCount = stockRes.updatedCount || 0;
    }

    return {
        success: true,
        totalFetched: items.length,
        addedCount,
        updatedCount,
        stockUpdatedCount,
        msg: importStock
            ? `Imported stock for ${stockUpdatedCount} SKUs from Avira Global (${items.length} products synced).`
            : `Synced ${items.length} products from Avira Global (${addedCount} new, ${updatedCount} updated; Opening Stock preserved).`
    };
}

/**
 * Matches a raw order invoice line item (with optional rate) against the stock_products catalog.
 */
function resolveOrderItemToStockProduct(rawName, rawRate, stockProducts) {
    if (!rawName || !Array.isArray(stockProducts) || stockProducts.length === 0) return null;

    const fullNorm = normalizeKey(rawName);
    const baseName = extractBaseOrderItemName(rawName);
    const baseNorm = normalizeKey(baseName);
    const baseNoParen = normalizeKey(baseName.replace(/\s*\([^)]*\)\s*$/, ''));
    const synonymTarget = BUILTIN_NAME_SYNONYMS[baseNorm] || BUILTIN_NAME_SYNONYMS[baseNoParen] || BUILTIN_NAME_SYNONYMS[fullNorm] || '';
    const itemRate = parseCleanNumber(rawRate, 0);

    // 1. Check explicit custom aliases saved on any stock_product
    for (const sp of stockProducts) {
        const aliases = Array.isArray(sp.aliases_json) ? sp.aliases_json : [];
        if (aliases.some(a => normalizeKey(a) === fullNorm || normalizeKey(a) === baseNorm)) {
            return sp;
        }
    }

    // 2. Exact match on display name or normalized name
    const candidates = stockProducts.filter(sp => {
        const spNorm = normalizeKey(sp.name);
        const spNoParen = normalizeKey(sp.name.replace(/\s*\([^)]*\)\s*$/, ''));
        return (
            spNorm === fullNorm ||
            spNorm === baseNorm ||
            spNoParen === fullNorm ||
            spNoParen === baseNorm ||
            spNoParen === baseNoParen ||
            (synonymTarget && (spNorm === synonymTarget || spNoParen === synonymTarget))
        );
    });

    if (candidates.length === 1) return candidates[0];

    // Disambiguate multi-size variants (e.g. Avira Bloom+ 100ml ₹415 vs 250ml ₹810) by pack text or rate
    if (candidates.length > 1) {
        const packHit = candidates.find(c => c.pack_size && fullNorm.includes(normalizeKey(c.pack_size.split(' ')[0])));
        if (packHit) return packHit;
        if (itemRate > 0) {
            return [...candidates].sort((a, b) =>
                Math.abs(Number(a.selling_price || 0) - itemRate) - Math.abs(Number(b.selling_price || 0) - itemRate)
            )[0];
        }
        return candidates[0];
    }

    // 3. Relaxed alphanumeric comparison (strips hyphens/spaces e.g. "Face-Wash" vs "Face Wash")
    const alphaOnly = (s) => normalizeKey(s).replace(/[^a-z0-9]/g, '');
    const baseAlpha = alphaOnly(baseNorm);
    const synAlpha = synonymTarget ? alphaOnly(synonymTarget) : '';
    const alphaMatches = stockProducts.filter(sp => {
        const spAlpha = alphaOnly(sp.name.replace(/\s*\([^)]*\)\s*$/, ''));
        return spAlpha === baseAlpha || (synAlpha && spAlpha === synAlpha);
    });
    if (alphaMatches.length === 1) return alphaMatches[0];
    if (alphaMatches.length > 1 && itemRate > 0) {
        return [...alphaMatches].sort((a, b) =>
            Math.abs(Number(a.selling_price || 0) - itemRate) - Math.abs(Number(b.selling_price || 0) - itemRate)
        )[0];
    }

    return null;
}

/**
 * Resolves an order's items_json array into merged stock_product quantities and any unmatched labels.
 */
function resolveOrderItemsList(itemsJson, stockProducts) {
    const items = Array.isArray(itemsJson) ? itemsJson : [];
    const byProductId = new Map();
    const unmatched = [];

    const addResolvedProduct = (prod, qty, label) => {
        const existing = byProductId.get(prod.id) || {
            stock_product_id: prod.id,
            name: prod.name,
            avg_sku: prod.avg_sku,
            qty: 0,
            labels: []
        };
        existing.qty = parseCleanNumber(existing.qty + qty, 0);
        if (!existing.labels.includes(label)) existing.labels.push(label);
        byProductId.set(prod.id, existing);
    };

    const singleProducts = stockProducts.filter(sp => !sp.is_combo);

    for (const line of items) {
        const rawName = decodeAllHtmlEntities(line?.product || '').trim();
        const qty = parseCleanNumber(line?.qty, 0);
        if (!rawName || qty <= 0) continue;

        const match = resolveOrderItemToStockProduct(rawName, line?.net_amt || line?.rate, stockProducts);
        if (!match) {
            unmatched.push({ product: rawName, qty, rate: line?.rate || line?.net_amt || '' });
            continue;
        }

        // If matched product is a Combo (e.g. legacy 1-line "12 Products Combo"), explode it across loose single items
        if (match.is_combo && Array.isArray(match.combo_items_json) && match.combo_items_json.length > 0) {
            for (const compName of match.combo_items_json) {
                const compMatch = resolveOrderItemToStockProduct(compName, 0, singleProducts);
                if (compMatch) {
                    addResolvedProduct(compMatch, qty, `${compName} (${rawName})`);
                }
            }
            continue;
        }

        addResolvedProduct(match, qty, rawName);
    }

    return {
        resolved: Array.from(byProductId.values()),
        unmatched
    };
}

/**
 * Applies an atomic stock ledger movement inside a provided pg client.
 */
async function applyProductDeltaTx(client, {
    productId,
    movementType,
    qtyDelta,
    damagedQty = 0,
    unitCost = null,
    supplierName = '',
    billNo = '',
    orderNo = '',
    orderItemLabel = '',
    note = '',
    createdBy = 'admin',
    setOpeningQty = null
}) {
    const prodRes = await client.query(
        'SELECT id, name, is_combo, current_qty, opening_qty, last_cost_price FROM stock_products WHERE id = $1 FOR UPDATE',
        [productId]
    );
    if (prodRes.rows.length === 0) throw new Error(`Stock product #${productId} not found.`);

    const cur = prodRes.rows[0];
    if (cur.is_combo) {
        throw new Error(`${cur.name} is a Combo Kit managed via its individual single items.`);
    }
    const prevQty = parseCleanNumber(cur.current_qty, 0);
    const delta = parseCleanNumber(qtyDelta, 0);
    const newQty = parseCleanNumber(prevQty + delta, 0);

    const nextCost = (unitCost !== null && unitCost !== undefined && unitCost !== '' && Number(unitCost) > 0)
        ? parseCleanNumber(unitCost, null)
        : cur.last_cost_price;

    if (setOpeningQty !== null && setOpeningQty !== undefined) {
        await client.query(`
            UPDATE stock_products
            SET opening_qty = $1,
                current_qty = $2,
                last_cost_price = $3,
                updated_at = NOW()
            WHERE id = $4
        `, [parseCleanNumber(setOpeningQty, 0), newQty, nextCost, productId]);
    } else {
        await client.query(`
            UPDATE stock_products
            SET current_qty = $1,
                last_cost_price = $2,
                updated_at = NOW()
            WHERE id = $3
        `, [newQty, nextCost, productId]);
    }

    const ledgerRes = await client.query(`
        INSERT INTO stock_ledger (
            stock_product_id, movement_type, qty_delta, damaged_qty, balance_after,
            unit_cost, supplier_name, bill_no, order_no, order_item_label, note, created_by
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        RETURNING *
    `, [
        productId,
        movementType,
        delta,
        parseCleanNumber(damagedQty, 0),
        newQty,
        (unitCost !== null && unitCost !== undefined && unitCost !== '' && Number(unitCost) > 0) ? parseCleanNumber(unitCost, null) : null,
        String(supplierName || '').trim(),
        String(billNo || '').trim(),
        String(orderNo || '').trim().toUpperCase(),
        String(orderItemLabel || '').trim(),
        String(note || '').trim(),
        String(createdBy || 'admin').trim()
    ]);

    return { newQty, ledger: ledgerRes.rows[0] };
}

/**
 * Synchronizes stock balances idempotently when an order transitions between dispatch states:
 * - DISPATCHED / SHOPPY / REDISPATCHED: auto-deducts matched items once per dispatch cycle
 * - PENDING / WAITING: reverses active dispatch deduction if unshipped/removed from consignment
 * - RETURNED: supports returnCondition ('GOOD' -> restock +, 'DAMAGED' -> loss log, 'PENDING_REVIEW' -> queued)
 */
async function syncStockForOrderStatusChange({ orderNo, nextStatus, returnCondition = 'PENDING_REVIEW', note = '', actor = 'admin' }) {
    const cleanOrd = String(orderNo || '').trim().toUpperCase();
    const target = String(nextStatus || '').trim().toUpperCase();
    if (!cleanOrd || !target) return { applied: false, reason: 'missing-order-or-status' };

    await db.ensureStockSchema();
    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const ordRes = await client.query(
            'SELECT order_no, items_json FROM orders_master WHERE UPPER(TRIM(order_no)) = $1 LIMIT 1',
            [cleanOrd]
        );
        const itemsJson = ordRes.rows[0]?.items_json || [];

        const dedRes = await client.query(
            'SELECT * FROM stock_order_deductions WHERE order_no = $1 FOR UPDATE',
            [cleanOrd]
        );
        const prevDed = dedRes.rows[0] || null;
        const prevDedStatus = String(prevDed?.deducted_status || '').toUpperCase();

        const prodsRes = await client.query('SELECT * FROM stock_products WHERE is_active = TRUE');
        const stockProducts = prodsRes.rows;

        if (stockProducts.length === 0) {
            await client.query('COMMIT');
            return { applied: false, reason: 'no-stock-catalog' };
        }

        // Case 1: Order shipped / picked up at Shoppy / re-dispatched
        if (SHIPPED_ACTIVE_STATUSES.has(target)) {
            if (SHIPPED_ACTIVE_STATUSES.has(prevDedStatus)) {
                await client.query('COMMIT');
                return { applied: false, reason: 'already-deducted' };
            }

            const { resolved, unmatched } = resolveOrderItemsList(itemsJson, stockProducts);
            for (const item of resolved) {
                await applyProductDeltaTx(client, {
                    productId: item.stock_product_id,
                    movementType: 'DISPATCH_OUT',
                    qtyDelta: -Math.abs(item.qty),
                    orderNo: cleanOrd,
                    orderItemLabel: item.labels.join(', '),
                    note: note || `Auto-deducted on ${target}`,
                    createdBy: actor
                });
            }

            await client.query(`
                INSERT INTO stock_order_deductions (order_no, deducted_status, return_condition, items_resolved_json, unmatched_items_json, updated_at)
                VALUES ($1, $2, '', $3::jsonb, $4::jsonb, NOW())
                ON CONFLICT (order_no) DO UPDATE SET
                    deducted_status = EXCLUDED.deducted_status,
                    return_condition = '',
                    items_resolved_json = EXCLUDED.items_resolved_json,
                    unmatched_items_json = EXCLUDED.unmatched_items_json,
                    updated_at = NOW()
            `, [cleanOrd, target, JSON.stringify(resolved), JSON.stringify(unmatched)]);

            await client.query('COMMIT');
            return { applied: true, action: 'DISPATCH_OUT', deductedCount: resolved.length, unmatched };
        }

        // Case 2: Order moved back to PENDING or WAITING (reverse active deduction)
        if (UNSHIPPED_RESERVED_STATUSES.has(target)) {
            if (!SHIPPED_ACTIVE_STATUSES.has(prevDedStatus)) {
                await client.query('COMMIT');
                return { applied: false, reason: 'nothing-to-reverse' };
            }

            const prevItems = Array.isArray(prevDed.items_resolved_json) ? prevDed.items_resolved_json : [];
            for (const item of prevItems) {
                await applyProductDeltaTx(client, {
                    productId: item.stock_product_id,
                    movementType: 'DISPATCH_REVERSAL',
                    qtyDelta: Math.abs(parseCleanNumber(item.qty, 0)),
                    orderNo: cleanOrd,
                    orderItemLabel: (item.labels || [item.name]).join(', '),
                    note: note || `Reversed back to ${target}`,
                    createdBy: actor
                });
            }

            await client.query(`
                UPDATE stock_order_deductions
                SET deducted_status = 'REVERSED', return_condition = '', updated_at = NOW()
                WHERE order_no = $1
            `, [cleanOrd]);

            await client.query('COMMIT');
            return { applied: true, action: 'DISPATCH_REVERSAL', reversedCount: prevItems.length };
        }

        // Case 3: Order moved to RETURNED
        if (target === 'RETURNED') {
            const cond = String(returnCondition || 'PENDING_REVIEW').toUpperCase().trim();
            const sourceItems = (prevDed && Array.isArray(prevDed.items_resolved_json) && prevDed.items_resolved_json.length > 0)
                ? prevDed.items_resolved_json
                : resolveOrderItemsList(itemsJson, stockProducts).resolved;
            const unmatched = prevDed?.unmatched_items_json || resolveOrderItemsList(itemsJson, stockProducts).unmatched;

            // Avoid duplicate restock/damage if already finalized with the same condition
            if ((cond === 'GOOD' && prevDedStatus === 'RETURN_GOOD') || (cond === 'DAMAGED' && prevDedStatus === 'RETURN_DAMAGE')) {
                await client.query('COMMIT');
                return { applied: false, reason: 'return-already-recorded' };
            }

            if (cond === 'GOOD') {
                for (const item of sourceItems) {
                    await applyProductDeltaTx(client, {
                        productId: item.stock_product_id,
                        movementType: 'RETURN_RESTOCK',
                        qtyDelta: Math.abs(parseCleanNumber(item.qty, 0)),
                        orderNo: cleanOrd,
                        orderItemLabel: (item.labels || [item.name]).join(', '),
                        note: note || 'Returned in Good Condition (Restocked)',
                        createdBy: actor
                    });
                }
                await client.query(`
                    INSERT INTO stock_order_deductions (order_no, deducted_status, return_condition, items_resolved_json, unmatched_items_json, updated_at)
                    VALUES ($1, 'RETURN_GOOD', 'GOOD', $2::jsonb, $3::jsonb, NOW())
                    ON CONFLICT (order_no) DO UPDATE SET
                        deducted_status = 'RETURN_GOOD',
                        return_condition = 'GOOD',
                        items_resolved_json = EXCLUDED.items_resolved_json,
                        unmatched_items_json = EXCLUDED.unmatched_items_json,
                        updated_at = NOW()
                `, [cleanOrd, JSON.stringify(sourceItems), JSON.stringify(unmatched)]);
                await client.query('COMMIT');
                return { applied: true, action: 'RETURN_RESTOCK', count: sourceItems.length };
            }

            if (cond === 'DAMAGED') {
                for (const item of sourceItems) {
                    await applyProductDeltaTx(client, {
                        productId: item.stock_product_id,
                        movementType: 'RETURN_DAMAGE',
                        qtyDelta: 0,
                        damagedQty: Math.abs(parseCleanNumber(item.qty, 0)),
                        orderNo: cleanOrd,
                        orderItemLabel: (item.labels || [item.name]).join(', '),
                        note: note || 'Returned Damaged / Expired (Not Restocked)',
                        createdBy: actor
                    });
                }
                await client.query(`
                    INSERT INTO stock_order_deductions (order_no, deducted_status, return_condition, items_resolved_json, unmatched_items_json, updated_at)
                    VALUES ($1, 'RETURN_DAMAGE', 'DAMAGED', $2::jsonb, $3::jsonb, NOW())
                    ON CONFLICT (order_no) DO UPDATE SET
                        deducted_status = 'RETURN_DAMAGE',
                        return_condition = 'DAMAGED',
                        items_resolved_json = EXCLUDED.items_resolved_json,
                        unmatched_items_json = EXCLUDED.unmatched_items_json,
                        updated_at = NOW()
                `, [cleanOrd, JSON.stringify(sourceItems), JSON.stringify(unmatched)]);
                await client.query('COMMIT');
                return { applied: true, action: 'RETURN_DAMAGE', count: sourceItems.length };
            }

            // Default: queued for manual review inside Stock Page
            await client.query(`
                INSERT INTO stock_order_deductions (order_no, deducted_status, return_condition, items_resolved_json, unmatched_items_json, updated_at)
                VALUES ($1, 'RETURN_PENDING', 'PENDING_REVIEW', $2::jsonb, $3::jsonb, NOW())
                ON CONFLICT (order_no) DO UPDATE SET
                    deducted_status = 'RETURN_PENDING',
                    return_condition = 'PENDING_REVIEW',
                    items_resolved_json = EXCLUDED.items_resolved_json,
                    unmatched_items_json = EXCLUDED.unmatched_items_json,
                    updated_at = NOW()
            `, [cleanOrd, JSON.stringify(sourceItems), JSON.stringify(unmatched)]);
            await client.query('COMMIT');
            return { applied: true, action: 'RETURN_PENDING', count: sourceItems.length };
        }

        await client.query('COMMIT');
        return { applied: false, reason: 'no-stock-rule-for-status' };
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.warn(`⚠️ Stock sync warning for ${cleanOrd} (${target}):`, err.message);
        return { applied: false, error: err.message };
    } finally {
        client.release();
    }
}

/**
 * Bulk-saves user-entered Opening Stock quantities cleanly by delta vs current_qty or direct opening reset.
 * When mode='SET_CURRENT', sets BOTH opening_qty and current_qty to the typed count (ideal for initial count setup!).
 */
async function saveBulkOpeningStock(entries = [], actor = 'admin') {
    await db.ensureStockSchema();
    const client = await pool.connect();
    let updatedCount = 0;

    try {
        await client.query('BEGIN');
        for (const entry of entries) {
            const productId = parseInt(entry.id, 10);
            if (isNaN(productId)) continue;

            const prodRes = await client.query('SELECT id, is_combo, current_qty, opening_qty, low_stock_threshold FROM stock_products WHERE id = $1 FOR UPDATE', [productId]);
            if (prodRes.rows.length === 0 || prodRes.rows[0].is_combo) continue;

            const cur = prodRes.rows[0];
            const newQty = entry.qty !== undefined && entry.qty !== '' ? parseCleanNumber(entry.qty, null) : null;
            const newThreshold = entry.low_stock_threshold !== undefined && entry.low_stock_threshold !== ''
                ? Math.max(0, parseInt(entry.low_stock_threshold, 10) || 0)
                : cur.low_stock_threshold;
            const newCost = (entry.cost_price !== undefined && entry.cost_price !== '' && Number(entry.cost_price) >= 0)
                ? (Number(entry.cost_price) === 0 ? null : parseCleanNumber(entry.cost_price, null))
                : undefined;

            if (newThreshold !== cur.low_stock_threshold) {
                await client.query('UPDATE stock_products SET low_stock_threshold = $1, updated_at = NOW() WHERE id = $2', [newThreshold, productId]);
            }
            if (newCost !== undefined) {
                await client.query('UPDATE stock_products SET last_cost_price = $1, updated_at = NOW() WHERE id = $2', [newCost, productId]);
            }

            if (newQty !== null) {
                const prevCurrent = parseCleanNumber(cur.current_qty, 0);
                const delta = parseCleanNumber(newQty - prevCurrent, 0);
                if (delta !== 0 || parseCleanNumber(cur.opening_qty, 0) !== newQty) {
                    await applyProductDeltaTx(client, {
                        productId,
                        movementType: 'OPENING',
                        qtyDelta: delta,
                        unitCost: newCost,
                        note: entry.note || `Opening Stock set to ${newQty}`,
                        createdBy: actor,
                        setOpeningQty: newQty
                    });
                    updatedCount++;
                }
            }
        }
        await client.query('COMMIT');
        return { success: true, updatedCount };
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

/**
 * Records a manual movement: PURCHASE_IN (+), MANUAL_ADJUST (+/-), or DAMAGE_EXPIRED (-).
 */
async function recordManualStockMovement({ productId, movementType, qty, unitCost = null, supplierName = '', billNo = '', note = '', actor = 'admin' }) {
    await db.ensureStockSchema();
    const id = parseInt(productId, 10);
    const type = String(movementType || '').toUpperCase().trim();
    const rawQty = parseCleanNumber(qty, 0);

    if (isNaN(id)) throw new Error('Valid Product is required.');
    if (rawQty === 0) throw new Error('Quantity cannot be zero.');

    let qtyDelta = rawQty;
    let damagedQty = 0;

    if (type === 'PURCHASE_IN') {
        qtyDelta = Math.abs(rawQty);
    } else if (type === 'DAMAGE_EXPIRED') {
        qtyDelta = -Math.abs(rawQty);
        damagedQty = Math.abs(rawQty);
    } else if (type === 'MANUAL_OUT') {
        qtyDelta = -Math.abs(rawQty);
    } else if (type !== 'MANUAL_ADJUST') {
        throw new Error('Invalid movement type.');
    }

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await applyProductDeltaTx(client, {
            productId: id,
            movementType: type === 'MANUAL_OUT' ? 'MANUAL_ADJUST' : type,
            qtyDelta,
            damagedQty,
            unitCost,
            supplierName,
            billNo,
            note: note || type,
            createdBy: actor
        });
        await client.query('COMMIT');
        return { success: true, ...result };
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

/**
 * Adds a custom order-item alias to a stock_product's aliases_json so future orders auto-match.
 */
async function addOrderItemAliasToProduct(stockProductId, rawAliasLabel) {
    await db.ensureStockSchema();
    const id = parseInt(stockProductId, 10);
    const alias = String(rawAliasLabel || '').trim();
    if (isNaN(id) || !alias) throw new Error('Product and alias label are required.');

    const res = await db.query('SELECT id, name, aliases_json FROM stock_products WHERE id = $1', [id]);
    if (res.rows.length === 0) throw new Error('Target stock product not found.');

    const existing = Array.isArray(res.rows[0].aliases_json) ? [...res.rows[0].aliases_json] : [];
    if (!existing.some(a => normalizeKey(a) === normalizeKey(alias))) {
        existing.push(alias);
    }

    await db.query('UPDATE stock_products SET aliases_json = $1::jsonb, updated_at = NOW() WHERE id = $2', [JSON.stringify(existing), id]);
    return { success: true, productName: res.rows[0].name, aliases: existing };
}

/**
 * Resets all warehouse stock quantities, ledger movements, and order deductions to 0,
 * anchoring a fresh baseline at current max orders_master.id so historical orders don't show negative/old counts.
 */
async function resetAllStockToZero() {
    await db.ensureStockSchema();
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query(`
            UPDATE stock_products
            SET opening_qty = 0,
                current_qty = 0,
                last_cost_price = NULL,
                updated_at = NOW()
        `);
        await client.query('TRUNCATE stock_ledger RESTART IDENTITY');
        await client.query('TRUNCATE stock_order_deductions');

        const maxOrdRes = await client.query('SELECT COALESCE(MAX(id), 0)::bigint AS max_id FROM orders_master');
        const baselineMaxOrderId = String(maxOrdRes.rows[0]?.max_id || 0);
        const baselineAtIso = new Date().toISOString();

        await client.query(`
            INSERT INTO stock_settings (key, value, updated_at)
            VALUES ('baseline_max_order_id', $1, NOW()), ('baseline_at', $2, NOW())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
        `, [baselineMaxOrderId, baselineAtIso]);

        await client.query('COMMIT');
        return {
            success: true,
            baselineMaxOrderId: Number(baselineMaxOrderId),
            baselineAt: baselineAtIso,
            msg: 'All stock quantities, reserved counters, ledger movements, and sales history have been reset to 0.'
        };
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

/**
 * Returns full Stock Dashboard overview: products, Pending/Waiting Reserved & Picking List,
 * Pending Return Reviews, recent Ledger entries, and unmatched order item names since baseline.
 */
async function getStockOverview() {
    await db.ensureStockSchema();

    let prodRes = await db.query('SELECT * FROM stock_products WHERE is_active = TRUE ORDER BY name ASC, id ASC');
    if (prodRes.rows.length === 0) {
        await syncProductsFromAviraGlobal();
        prodRes = await db.query('SELECT * FROM stock_products WHERE is_active = TRUE ORDER BY name ASC, id ASC');
    }

    const products = prodRes.rows;

    const settingsRes = await db.query(`SELECT key, value FROM stock_settings WHERE key IN ('baseline_max_order_id', 'baseline_at')`);
    const settingsMap = new Map(settingsRes.rows.map(r => [r.key, r.value]));
    const baselineMaxOrderId = parseInt(settingsMap.get('baseline_max_order_id') || '0', 10) || 0;
    const baselineAt = settingsMap.get('baseline_at') || null;

    const [ordersRes, pendingReturnsRes, ledgerRes, sold30Res] = await Promise.all([
        db.query(`
            SELECT id, order_no, member_id, name, order_date, dispatch_status, items_json
            FROM orders_master
            WHERE items_json IS NOT NULL
              AND jsonb_array_length(items_json) > 0
              AND (
                  UPPER(TRIM(COALESCE(dispatch_status, 'PENDING'))) = 'PENDING'
                  OR id > $1::bigint
              )
        `, [baselineMaxOrderId]),
        db.query(`
            SELECT d.*, om.name AS customer_name, om.member_id, om.order_date
            FROM stock_order_deductions d
            LEFT JOIN orders_master om ON UPPER(TRIM(om.order_no)) = d.order_no
            WHERE d.return_condition = 'PENDING_REVIEW'
            ORDER BY d.updated_at DESC
        `),
        db.query(`
            SELECT l.*, sp.name AS product_name, sp.avg_sku
            FROM stock_ledger l
            JOIN stock_products sp ON sp.id = l.stock_product_id
            ORDER BY l.id DESC
            LIMIT 120
        `),
        db.query(`
            SELECT stock_product_id, COALESCE(SUM(ABS(qty_delta)), 0)::numeric AS sold_qty
            FROM stock_ledger
            WHERE movement_type = 'DISPATCH_OUT'
              AND created_at >= NOW() - INTERVAL '30 days'
            GROUP BY stock_product_id
        `)
    ]);

    const reservedMap = new Map();
    const pendingOrderCountMap = new Map();
    const recentSold30Map = new Map(sold30Res.rows.map(r => [r.stock_product_id, parseCleanNumber(r.sold_qty, 0)]));
    const productsWithLedgerSet = new Set(ledgerRes.rows.map(l => l.stock_product_id));
    const unmatchedCounter = new Map();

    for (const ord of ordersRes.rows) {
        const status = String(ord.dispatch_status || 'PENDING').toUpperCase().trim();
        const isPendingDispatch = status === 'PENDING';

        const { resolved, unmatched } = resolveOrderItemsList(ord.items_json, products);

        if (isPendingDispatch) {
            for (const r of resolved) {
                reservedMap.set(r.stock_product_id, parseCleanNumber((reservedMap.get(r.stock_product_id) || 0) + r.qty, 0));
                const oSet = pendingOrderCountMap.get(r.stock_product_id) || new Set();
                if (ord.order_no) oSet.add(ord.order_no);
                pendingOrderCountMap.set(r.stock_product_id, oSet);
            }
            for (const u of unmatched) {
                const key = normalizeKey(u.product);
                const cur = unmatchedCounter.get(key) || { label: u.product, pendingQty: 0, totalOccurrences: 0 };
                cur.pendingQty += u.qty;
                cur.totalOccurrences += 1;
                unmatchedCounter.set(key, cur);
            }
        } else {
            for (const u of unmatched) {
                const key = normalizeKey(u.product);
                const cur = unmatchedCounter.get(key) || { label: u.product, pendingQty: 0, totalOccurrences: 0 };
                cur.totalOccurrences += 1;
                unmatchedCounter.set(key, cur);
            }
        }
    }

    let totalPhysicalUnits = 0;
    let totalReservedUnits = 0;
    let totalSellingValue = 0;
    let totalCostValue = 0;
    let lowStockCount = 0;
    let outOfStockCount = 0;

    // First compute single-item enriched rows so Combo capacity can inspect component stock accurately
    const rawEnriched = products.map(p => {
        const openingQty = parseCleanNumber(p.opening_qty, 0);
        const physical = parseCleanNumber(p.current_qty, 0);
        const reserved = parseCleanNumber(reservedMap.get(p.id) || 0, 0);
        const available = parseCleanNumber(physical - reserved, 0);
        const threshold = parseInt(p.low_stock_threshold || 10, 10);
        const sellingPrice = parseCleanNumber(p.selling_price, 0);
        const costPrice = p.last_cost_price !== null ? parseCleanNumber(p.last_cost_price, null) : null;
        const sold30d = parseCleanNumber(recentSold30Map.get(p.id) || 0, 0);
        const avgDailyBurn = sold30d > 0 ? parseCleanNumber(sold30d / 30, 0) : 0;
        const daysLeft = avgDailyBurn > 0 && available > 0 ? Math.floor(available / avgDailyBurn) : null;
        const isInitialized = openingQty !== 0 || physical !== 0 || reserved !== 0 || sold30d !== 0 || productsWithLedgerSet.has(p.id);

        let stockStatus = 'IN_STOCK';
        if (p.is_combo) {
            stockStatus = 'COMBO_KIT';
        } else if (!isInitialized) {
            stockStatus = 'NOT_SET';
        } else if (physical <= 0 || available <= 0) {
            stockStatus = (physical < 0 || available < 0) ? 'SHORTAGE' : 'OUT_OF_STOCK';
            outOfStockCount++;
        } else if (available <= threshold) {
            stockStatus = 'LOW_STOCK';
            lowStockCount++;
        }

        if (!p.is_combo) {
            if (physical > 0) {
                totalPhysicalUnits = parseCleanNumber(totalPhysicalUnits + physical, 0);
                totalSellingValue = parseCleanNumber(totalSellingValue + physical * sellingPrice, 0);
                if (costPrice !== null) {
                    totalCostValue = parseCleanNumber(totalCostValue + physical * costPrice, 0);
                }
            }
            totalReservedUnits = parseCleanNumber(totalReservedUnits + reserved, 0);
        }

        return {
            ...p,
            selling_price: sellingPrice,
            pv: parseCleanNumber(p.pv, 0),
            last_cost_price: costPrice,
            opening_qty: openingQty,
            current_qty: physical,
            reserved_qty: reserved,
            available_qty: available,
            pending_orders_count: pendingOrderCountMap.get(p.id)?.size || 0,
            sold_30d: sold30d,
            days_left: daysLeft,
            stock_status: stockStatus
        };
    });

    const singleEnriched = rawEnriched.filter(x => !x.is_combo);
    const enrichedProducts = rawEnriched.map(p => {
        if (!p.is_combo) return p;
        const compNames = Array.isArray(p.combo_items_json) ? p.combo_items_json : [];
        const comps = compNames
            .map(name => resolveOrderItemToStockProduct(name, 0, singleEnriched))
            .filter(Boolean);

        if (comps.length === 0) {
            return { ...p, combo_capacity_physical: 0, combo_capacity_available: 0, combo_bottleneck: '', current_qty: 0, available_qty: 0 };
        }

        const minPhysical = Math.max(0, Math.floor(Math.min(...comps.map(c => c.current_qty))));
        const minAvailable = Math.max(0, Math.floor(Math.min(...comps.map(c => c.available_qty))));
        const lowestComp = [...comps].sort((a, b) => a.available_qty - b.available_qty)[0];

        return {
            ...p,
            current_qty: minPhysical,
            available_qty: minAvailable,
            combo_capacity_physical: minPhysical,
            combo_capacity_available: minAvailable,
            combo_bottleneck: lowestComp ? `${lowestComp.name} (${lowestComp.available_qty})` : '',
            stock_status: 'COMBO_KIT'
        };
    });

    // Picking List: only products with reserved_qty > 0
    const pickingList = enrichedProducts
        .filter(p => p.reserved_qty > 0)
        .sort((a, b) => b.reserved_qty - a.reserved_qty);

    const unmatchedItems = Array.from(unmatchedCounter.values())
        .sort((a, b) => (b.pendingQty - a.pendingQty) || (b.totalOccurrences - a.totalOccurrences));

    return {
        baseline: {
            maxOrderId: baselineMaxOrderId,
            baselineAt
        },
        kpis: {
            totalSkus: enrichedProducts.length,
            totalPhysicalUnits,
            totalReservedUnits,
            totalSellingValue,
            totalCostValue,
            lowStockCount,
            outOfStockCount,
            pendingReturnsCount: pendingReturnsRes.rows.length,
            unmatchedCount: unmatchedItems.length
        },
        products: enrichedProducts,
        pickingList,
        pendingReturns: pendingReturnsRes.rows,
        recentLedger: ledgerRes.rows,
        unmatchedItems
    };
}

module.exports = {
    SHIPPED_ACTIVE_STATUSES,
    UNSHIPPED_RESERVED_STATUSES,
    parseAviraGlobalProductsHtml,
    syncProductsFromAviraGlobal,
    resolveOrderItemToStockProduct,
    resolveOrderItemsList,
    syncStockForOrderStatusChange,
    saveBulkOpeningStock,
    recordManualStockMovement,
    addOrderItemAliasToProduct,
    resetAllStockToZero,
    getStockOverview
};
