/**
 * 📦 AviraCare Stock & Warehouse Inventory Engine
 * - Imports single SKUs directly from Avira Global (/AVGControl/products): Name, Selling Price, PV (Opening Qty = 0)
 * - Smartly resolves Order items_json (including "X Combo: 12 Products Combo" & spelling aliases)
 * - Auto-reserves PENDING order quantities & auto-deducts atomically ONLY on DISPATCHED / REDISPATCHED (SHOPPY does not deduct warehouse stock)
 * - Supports Good Restock (+) vs Damaged Write-off on RETURNED orders, plus manual Opening & Purchase Inward entries
 */

const db = require('../db');
const pool = db.pool;
const orderSyncBot = require('./order_sync');
const { decodeHtmlEntities, stripTags } = require('./order_details_parser');

const SHIPPED_ACTIVE_STATUSES = new Set(['DISPATCHED', 'REDISPATCHED']);
const UNSHIPPED_RESERVED_STATUSES = new Set(['PENDING', 'PACKED', 'WAITING']);
const NON_STOCK_DEDUCTING_STATUSES = new Set(['PENDING', 'PACKED', 'WAITING', 'SHOPPY']);
const REVERSIBLE_DEDUCTED_STATUSES = new Set(['DISPATCHED', 'REDISPATCHED', 'SHOPPY']);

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
 * Parses Avira Global /AVGControl/costmap HTML dropdown to map Avira Product ID & Name -> CostPrice.
 * Costs of 0 or empty values are returned as null so unset items remain blank.
 */
function parseAviraGlobalCostMapHtml(html) {
    const selectBlock = String(html || '').match(/<select[^>]*class="av-select av-cm__pick"[\s\S]*?<\/select>/i)?.[0] || '';
    const optMatches = [...selectBlock.matchAll(/<option\s+value="([^"]*)"(?:\s+data-cost="([^"]*)")?[^>]*>([\s\S]*?)<\/option>/gi)];
    const costById = new Map();
    const costByNameCounts = new Map();
    const costByName = new Map();

    for (const m of optMatches) {
        const id = String(m[1] || '').trim();
        if (!id) continue;
        const parsedCost = parseCleanNumber(m[2], 0);
        const cost = parsedCost > 0 ? parsedCost : null;
        const rawLabel = decodeAllHtmlEntities(stripTags(m[3] || ''))
            .replace(/\s*\(cost\s+[^)]*\)\s*$/i, '')
            .replace(/^\[Combo\]\s*/i, '')
            .trim();

        costById.set(id, cost);
        if (rawLabel) {
            const k = normalizeKey(rawLabel);
            costByNameCounts.set(k, (costByNameCounts.get(k) || 0) + 1);
            costByName.set(k, cost);
        }
    }

    // Drop ambiguous duplicate names so name fallback never picks the wrong pack size
    for (const [k, cnt] of costByNameCounts.entries()) {
        if (cnt > 1) costByName.delete(k);
    }

    return { costById, costByName };
}

/**
 * Parses Avira Global /AVGControl/products HTML rows, extracting single products and combos
 * along with Avira Product ID, Name, Selling Price, PV, SKU, and Pack Size.
 */
function parseAviraGlobalProductsHtml(html) {
    const tbody = String(html || '').match(/<tbody[\s\S]*?<\/tbody>/i)?.[0] || '';
    const trs = tbody.match(/<tr[\s\S]*?<\/tr>/gi) || [];
    const parsed = [];

    for (const tr of trs) {
        const tds = tr.match(/<td[\s\S]*?<\/td>/gi) || [];
        if (tds.length < 7) continue;

        const avgProductId = tr.match(/href="\/AVGControl\/products\?edit=(\d+)/i)?.[1] || '';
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
            avgProductId,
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
            avgProductId: item.avgProductId,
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
 * Syncs Name, Selling Price, PV, SKU, Pack Size, and Cost Price of Avira Global products into stock_products.
 * Preserves local opening/current stock by default unless importStock=true is passed explicitly.
 * Fills unset last_cost_price automatically, or overwrites non-zero costs when importCost=true.
 */
async function syncProductsFromAviraGlobal({ importStock = false, importCost = false, actor = 'admin' } = {}) {
    await db.ensureStockSchema();
    const [html, costmapHtml] = await Promise.all([
        orderSyncBot.fetchWithAuth('/AVGControl/products'),
        orderSyncBot.fetchWithAuth('/AVGControl/costmap').catch(err => {
            console.warn('⚠️ Avira costmap fetch warning:', err.message);
            return '';
        })
    ]);
    const items = parseAviraGlobalProductsHtml(html);

    if (items.length === 0) {
        throw new Error('No individual products parsed from /AVGControl/products.');
    }

    const { costById, costByName } = parseAviraGlobalCostMapHtml(costmapHtml);

    let addedCount = 0;
    let updatedCount = 0;
    let costUpdatedCount = 0;
    const stockImportEntries = [];

    const client = await db.connectWithRetry();
    try {
        await client.query('BEGIN');
        for (const item of items) {
            const aviraCost = (item.avgProductId && costById.has(item.avgProductId))
                ? costById.get(item.avgProductId)
                : (costByName.get(normalizeKey(item.baseName)) ?? costByName.get(normalizeKey(item.name)) ?? null);

            const costConflictSql = importCost
                ? 'COALESCE(EXCLUDED.last_cost_price, stock_products.last_cost_price)'
                : 'COALESCE(stock_products.last_cost_price, EXCLUDED.last_cost_price)';

            const res = await client.query(`
                INSERT INTO stock_products (avg_sku, name, category, pack_size, selling_price, pv, last_cost_price, is_combo, combo_items_json, opening_qty, current_qty, synced_at, updated_at)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 0, 0, NOW(), NOW())
                ON CONFLICT (avg_sku) DO UPDATE SET
                    name = EXCLUDED.name,
                    category = EXCLUDED.category,
                    pack_size = EXCLUDED.pack_size,
                    selling_price = EXCLUDED.selling_price,
                    pv = EXCLUDED.pv,
                    last_cost_price = ${costConflictSql},
                    is_combo = EXCLUDED.is_combo,
                    combo_items_json = CASE
                        WHEN jsonb_array_length(EXCLUDED.combo_items_json) > 0 THEN EXCLUDED.combo_items_json
                        ELSE stock_products.combo_items_json
                    END,
                    synced_at = NOW(),
                    updated_at = NOW()
                RETURNING id, (xmax = 0) AS inserted, last_cost_price
            `, [item.avgSku, item.name, item.category, item.packSize, item.sellingPrice, item.pv, aviraCost, Boolean(item.isCombo), JSON.stringify(item.comboItems || [])]);

            const row = res.rows[0];
            if (row?.inserted) addedCount++;
            else updatedCount++;
            if (aviraCost !== null && row?.last_cost_price !== null) costUpdatedCount++;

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
        costUpdatedCount,
        stockUpdatedCount,
        msg: importStock
            ? `Imported stock for ${stockUpdatedCount} SKUs from Avira Global (${items.length} products synced).`
            : `Synced ${items.length} products from Avira Global (${addedCount} new, ${updatedCount} updated, ${costUpdatedCount} costs synced; Opening Stock preserved).`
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
 * Applies multiple stock ledger movements atomically inside a provided pg client using
 * 1 batch row lock, 1 bulk stock_products UPDATE, and 1 bulk stock_ledger INSERT.
 */
async function applyBatchProductDeltasTx(client, adjustments = []) {
    if (!Array.isArray(adjustments) || adjustments.length === 0) return [];

    const uniqueIds = [...new Set(
        adjustments.map(a => parseInt(a.productId, 10)).filter(id => !isNaN(id))
    )].sort((a, b) => a - b);

    if (uniqueIds.length === 0) return [];

    const prodRes = await client.query(
        'SELECT id, name, is_combo, current_qty, opening_qty, last_cost_price FROM stock_products WHERE id = ANY($1::int[]) ORDER BY id ASC FOR UPDATE',
        [uniqueIds]
    );

    const stateMap = new Map();
    for (const row of prodRes.rows) {
        stateMap.set(row.id, {
            id: row.id,
            name: row.name,
            is_combo: Boolean(row.is_combo),
            current_qty: parseCleanNumber(row.current_qty, 0),
            opening_qty: parseCleanNumber(row.opening_qty, 0),
            last_cost_price: row.last_cost_price,
            dirty: false
        });
    }

    const ledgerRows = [];
    const results = [];

    for (const adj of adjustments) {
        const pid = parseInt(adj.productId, 10);
        const cur = stateMap.get(pid);
        if (!cur) throw new Error(`Stock product #${pid} not found.`);
        if (cur.is_combo) {
            throw new Error(`${cur.name} is a Combo Kit managed via its individual single items.`);
        }

        const prevQty = cur.current_qty;
        const delta = parseCleanNumber(adj.qtyDelta, 0);
        const newQty = parseCleanNumber(prevQty + delta, 0);
        const hasValidCost = adj.unitCost !== null && adj.unitCost !== undefined && adj.unitCost !== '' && Number(adj.unitCost) > 0;
        const nextCost = hasValidCost ? parseCleanNumber(adj.unitCost, null) : cur.last_cost_price;

        cur.current_qty = newQty;
        cur.last_cost_price = nextCost;
        if (adj.setOpeningQty !== null && adj.setOpeningQty !== undefined) {
            cur.opening_qty = parseCleanNumber(adj.setOpeningQty, 0);
        }
        cur.dirty = true;

        const ledgerItem = {
            stock_product_id: pid,
            movement_type: adj.movementType,
            qty_delta: delta,
            damaged_qty: parseCleanNumber(adj.damagedQty, 0),
            balance_after: newQty,
            unit_cost: hasValidCost ? parseCleanNumber(adj.unitCost, null) : null,
            supplier_name: String(adj.supplierName || '').trim(),
            bill_no: String(adj.billNo || '').trim(),
            order_no: String(adj.orderNo || '').trim().toUpperCase(),
            order_item_label: String(adj.orderItemLabel || '').trim(),
            note: String(adj.note || '').trim(),
            created_by: String(adj.createdBy || 'admin').trim()
        };
        ledgerRows.push(ledgerItem);
        results.push({ newQty, ledger: ledgerItem });
    }

    const dirtyProds = Array.from(stateMap.values()).filter(s => s.dirty);
    if (dirtyProds.length > 0) {
        await client.query(`
            UPDATE stock_products AS sp
            SET opening_qty = u.opening_qty,
                current_qty = u.current_qty,
                last_cost_price = u.last_cost_price,
                updated_at = NOW()
            FROM unnest($1::int[], $2::numeric[], $3::numeric[], $4::numeric[]) AS u(id, opening_qty, current_qty, last_cost_price)
            WHERE sp.id = u.id
        `, [
            dirtyProds.map(p => p.id),
            dirtyProds.map(p => p.opening_qty),
            dirtyProds.map(p => p.current_qty),
            dirtyProds.map(p => p.last_cost_price)
        ]);
    }

    if (ledgerRows.length > 0) {
        const insRes = await client.query(`
            INSERT INTO stock_ledger (
                stock_product_id, movement_type, qty_delta, damaged_qty, balance_after,
                unit_cost, supplier_name, bill_no, order_no, order_item_label, note, created_by
            )
            SELECT * FROM unnest(
                $1::int[], $2::varchar[], $3::numeric[], $4::numeric[], $5::numeric[],
                $6::numeric[], $7::varchar[], $8::varchar[], $9::varchar[], $10::varchar[], $11::text[], $12::varchar[]
            )
            RETURNING *
        `, [
            ledgerRows.map(r => r.stock_product_id),
            ledgerRows.map(r => r.movement_type),
            ledgerRows.map(r => r.qty_delta),
            ledgerRows.map(r => r.damaged_qty),
            ledgerRows.map(r => r.balance_after),
            ledgerRows.map(r => r.unit_cost),
            ledgerRows.map(r => r.supplier_name),
            ledgerRows.map(r => r.bill_no),
            ledgerRows.map(r => r.order_no),
            ledgerRows.map(r => r.order_item_label),
            ledgerRows.map(r => r.note),
            ledgerRows.map(r => r.created_by)
        ]);
        for (let i = 0; i < results.length && i < insRes.rows.length; i++) {
            results[i].ledger = insRes.rows[i];
        }
    }

    return results;
}

/**
 * Applies a single atomic stock ledger movement inside a provided pg client.
 */
async function applyProductDeltaTx(client, singleAdjustment) {
    const res = await applyBatchProductDeltasTx(client, [singleAdjustment]);
    return res[0] || null;
}

/**
 * Bulk-synchronizes stock balances idempotently across 1 or many orders using batch SQL operations:
 * - DISPATCHED / REDISPATCHED: auto-deducts matched items once per dispatch cycle
 * - PENDING / WAITING / SHOPPY: never cuts warehouse stock; reverses active dispatch deduction if already cut earlier
 * - RETURNED: supports returnCondition ('GOOD' -> restock +, 'DAMAGED' -> loss log, 'PENDING_REVIEW' -> queued)
 */
async function syncStockForOrdersBatch({ orders = [], nextStatus = '', returnCondition = 'PENDING_REVIEW', note = '', actor = 'admin', prefetchedItemsMap = null, prefetchedStockProducts = null } = {}) {
    const normalized = [];
    const seen = new Map();
    for (const o of (Array.isArray(orders) ? orders : [])) {
        const cleanOrd = String(typeof o === 'string' ? o : (o?.orderNo || o?.order_no || '')).trim().toUpperCase();
        const target = String((typeof o === 'object' ? o?.nextStatus : '') || nextStatus || '').trim().toUpperCase();
        if (!cleanOrd || !target) continue;
        const entry = {
            orderNo: cleanOrd,
            nextStatus: target,
            returnCondition: String((typeof o === 'object' ? o?.returnCondition : '') || returnCondition || 'PENDING_REVIEW').toUpperCase().trim(),
            note: String((typeof o === 'object' ? o?.note : '') || note || '').trim()
        };
        seen.set(cleanOrd, entry);
    }
    normalized.push(...seen.values());

    if (normalized.length === 0) return [];

    await db.ensureStockSchema();

    const orderNosAll = normalized.map(n => n.orderNo);
    const missingItemsOrdNos = prefetchedItemsMap
        ? orderNosAll.filter(no => !prefetchedItemsMap.has(no))
        : orderNosAll;

    const [ordsRes, prodsRes] = await Promise.all([
        missingItemsOrdNos.length > 0
            ? db.query('SELECT UPPER(TRIM(order_no)) AS order_no, items_json FROM orders_master WHERE UPPER(TRIM(order_no)) = ANY($1::varchar[])', [missingItemsOrdNos])
            : Promise.resolve({ rows: [] }),
        prefetchedStockProducts
            ? Promise.resolve({ rows: prefetchedStockProducts })
            : db.query('SELECT * FROM stock_products WHERE is_active = TRUE')
    ]);

    const itemsByOrd = new Map(prefetchedItemsMap || []);
    for (const r of ordsRes.rows) {
        itemsByOrd.set(r.order_no, r.items_json || []);
    }

    const stockProducts = prodsRes.rows || [];
    if (stockProducts.length === 0) {
        return normalized.map(n => ({ orderNo: n.orderNo, applied: false, reason: 'no-stock-catalog' }));
    }

    const client = await db.connectWithRetry();
    try {
        await client.query('BEGIN');

        const dedRes = await client.query(
            'SELECT * FROM stock_order_deductions WHERE order_no = ANY($1::varchar[]) FOR UPDATE',
            [orderNosAll]
        );
        const dedMap = new Map(dedRes.rows.map(d => [String(d.order_no || '').toUpperCase().trim(), d]));

        const batchDeltas = [];
        const deductionUpserts = [];
        const outcomeList = [];

        for (const reqItem of normalized) {
            const { orderNo: cleanOrd, nextStatus: target, returnCondition: cond, note: itemNote } = reqItem;
            const itemsJson = itemsByOrd.get(cleanOrd) || [];
            const prevDed = dedMap.get(cleanOrd) || null;
            const prevDedStatus = String(prevDed?.deducted_status || '').toUpperCase();

            // Case 1: Order shipped / re-dispatched via courier (SHOPPY never deducts warehouse stock)
            if (SHIPPED_ACTIVE_STATUSES.has(target)) {
                if (SHIPPED_ACTIVE_STATUSES.has(prevDedStatus)) {
                    outcomeList.push({ orderNo: cleanOrd, applied: false, reason: 'already-deducted' });
                    continue;
                }

                const { resolved, unmatched } = resolveOrderItemsList(itemsJson, stockProducts);
                for (const item of resolved) {
                    batchDeltas.push({
                        productId: item.stock_product_id,
                        movementType: 'DISPATCH_OUT',
                        qtyDelta: -Math.abs(item.qty),
                        orderNo: cleanOrd,
                        orderItemLabel: item.labels.join(', '),
                        note: itemNote || `Auto-deducted on ${target}`,
                        createdBy: actor
                    });
                }

                deductionUpserts.push({
                    order_no: cleanOrd,
                    deducted_status: target,
                    return_condition: '',
                    items_resolved_json: JSON.stringify(resolved),
                    unmatched_items_json: JSON.stringify(unmatched)
                });
                outcomeList.push({ orderNo: cleanOrd, applied: true, action: 'DISPATCH_OUT', deductedCount: resolved.length, unmatched });
                continue;
            }

            // Case 2: Order moved to PENDING, WAITING, or SHOPPY (never cuts warehouse stock; reverses prior deduction if any)
            if (NON_STOCK_DEDUCTING_STATUSES.has(target)) {
                if (!REVERSIBLE_DEDUCTED_STATUSES.has(prevDedStatus)) {
                    outcomeList.push({ orderNo: cleanOrd, applied: false, reason: 'nothing-to-reverse' });
                    continue;
                }

                const prevItems = Array.isArray(prevDed.items_resolved_json) ? prevDed.items_resolved_json : [];
                for (const item of prevItems) {
                    batchDeltas.push({
                        productId: item.stock_product_id,
                        movementType: 'DISPATCH_REVERSAL',
                        qtyDelta: Math.abs(parseCleanNumber(item.qty, 0)),
                        orderNo: cleanOrd,
                        orderItemLabel: (item.labels || [item.name]).join(', '),
                        note: itemNote || `Reversed back to ${target}`,
                        createdBy: actor
                    });
                }

                deductionUpserts.push({
                    order_no: cleanOrd,
                    deducted_status: 'REVERSED',
                    return_condition: '',
                    items_resolved_json: JSON.stringify(prevDed.items_resolved_json || []),
                    unmatched_items_json: JSON.stringify(prevDed.unmatched_items_json || [])
                });
                outcomeList.push({ orderNo: cleanOrd, applied: true, action: 'DISPATCH_REVERSAL', reversedCount: prevItems.length });
                continue;
            }

            // Case 3: Order moved to RETURNED
            if (target === 'RETURNED') {
                const computed = resolveOrderItemsList(itemsJson, stockProducts);
                const sourceItems = (prevDed && Array.isArray(prevDed.items_resolved_json) && prevDed.items_resolved_json.length > 0)
                    ? prevDed.items_resolved_json
                    : computed.resolved;
                const unmatched = prevDed?.unmatched_items_json || computed.unmatched;

                if ((cond === 'GOOD' && prevDedStatus === 'RETURN_GOOD') || (cond === 'DAMAGED' && prevDedStatus === 'RETURN_DAMAGE')) {
                    outcomeList.push({ orderNo: cleanOrd, applied: false, reason: 'return-already-recorded' });
                    continue;
                }

                if (cond === 'GOOD') {
                    for (const item of sourceItems) {
                        batchDeltas.push({
                            productId: item.stock_product_id,
                            movementType: 'RETURN_RESTOCK',
                            qtyDelta: Math.abs(parseCleanNumber(item.qty, 0)),
                            orderNo: cleanOrd,
                            orderItemLabel: (item.labels || [item.name]).join(', '),
                            note: itemNote || 'Returned in Good Condition (Restocked)',
                            createdBy: actor
                        });
                    }
                    deductionUpserts.push({
                        order_no: cleanOrd,
                        deducted_status: 'RETURN_GOOD',
                        return_condition: 'GOOD',
                        items_resolved_json: JSON.stringify(sourceItems),
                        unmatched_items_json: JSON.stringify(unmatched)
                    });
                    outcomeList.push({ orderNo: cleanOrd, applied: true, action: 'RETURN_RESTOCK', count: sourceItems.length });
                    continue;
                }

                if (cond === 'DAMAGED') {
                    for (const item of sourceItems) {
                        batchDeltas.push({
                            productId: item.stock_product_id,
                            movementType: 'RETURN_DAMAGE',
                            qtyDelta: 0,
                            damagedQty: Math.abs(parseCleanNumber(item.qty, 0)),
                            orderNo: cleanOrd,
                            orderItemLabel: (item.labels || [item.name]).join(', '),
                            note: itemNote || 'Returned Damaged / Expired (Not Restocked)',
                            createdBy: actor
                        });
                    }
                    deductionUpserts.push({
                        order_no: cleanOrd,
                        deducted_status: 'RETURN_DAMAGE',
                        return_condition: 'DAMAGED',
                        items_resolved_json: JSON.stringify(sourceItems),
                        unmatched_items_json: JSON.stringify(unmatched)
                    });
                    outcomeList.push({ orderNo: cleanOrd, applied: true, action: 'RETURN_DAMAGE', count: sourceItems.length });
                    continue;
                }

                deductionUpserts.push({
                    order_no: cleanOrd,
                    deducted_status: 'RETURN_PENDING',
                    return_condition: 'PENDING_REVIEW',
                    items_resolved_json: JSON.stringify(sourceItems),
                    unmatched_items_json: JSON.stringify(unmatched)
                });
                outcomeList.push({ orderNo: cleanOrd, applied: true, action: 'RETURN_PENDING', count: sourceItems.length });
                continue;
            }

            outcomeList.push({ orderNo: cleanOrd, applied: false, reason: 'no-stock-rule-for-status' });
        }

        if (batchDeltas.length > 0) {
            await applyBatchProductDeltasTx(client, batchDeltas);
        }

        if (deductionUpserts.length > 0) {
            await client.query(`
                INSERT INTO stock_order_deductions (order_no, deducted_status, return_condition, items_resolved_json, unmatched_items_json, updated_at)
                SELECT order_no, deducted_status, return_condition, items_resolved_json::jsonb, unmatched_items_json::jsonb, NOW()
                FROM unnest($1::varchar[], $2::varchar[], $3::varchar[], $4::text[], $5::text[])
                    AS u(order_no, deducted_status, return_condition, items_resolved_json, unmatched_items_json)
                ON CONFLICT (order_no) DO UPDATE SET
                    deducted_status = EXCLUDED.deducted_status,
                    return_condition = EXCLUDED.return_condition,
                    items_resolved_json = EXCLUDED.items_resolved_json,
                    unmatched_items_json = EXCLUDED.unmatched_items_json,
                    updated_at = NOW()
            `, [
                deductionUpserts.map(d => d.order_no),
                deductionUpserts.map(d => d.deducted_status),
                deductionUpserts.map(d => d.return_condition),
                deductionUpserts.map(d => d.items_resolved_json),
                deductionUpserts.map(d => d.unmatched_items_json)
            ]);
        }

        await client.query('COMMIT');
        return outcomeList;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.warn(`⚠️ Batch stock sync warning (${nextStatus}):`, err.message);
        return normalized.map(n => ({ orderNo: n.orderNo, applied: false, error: err.message }));
    } finally {
        client.release();
    }
}

/**
 * Synchronizes stock balances idempotently for a single order transition.
 */
async function syncStockForOrderStatusChange({ orderNo, nextStatus, returnCondition = 'PENDING_REVIEW', note = '', actor = 'admin' }) {
    const outcomes = await syncStockForOrdersBatch({
        orders: [{ orderNo, nextStatus, returnCondition, note }],
        nextStatus,
        returnCondition,
        note,
        actor
    });
    return outcomes[0] || { applied: false, reason: 'missing-order-or-status' };
}

/**
 * Bulk-saves user-entered Opening Stock quantities in 1 batch lock + 1 bulk UPDATE + 1 bulk ledger INSERT.
 */
async function saveBulkOpeningStock(entries = [], actor = 'admin') {
    await db.ensureStockSchema();
    const cleanEntries = [];
    for (const entry of entries) {
        const productId = parseInt(entry.id, 10);
        if (!isNaN(productId)) cleanEntries.push({ ...entry, productId });
    }
    if (cleanEntries.length === 0) return { success: true, updatedCount: 0 };

    const client = await db.connectWithRetry();
    let updatedCount = 0;

    try {
        await client.query('BEGIN');
        const uniqueIds = [...new Set(cleanEntries.map(e => e.productId))].sort((a, b) => a - b);
        const prodRes = await client.query(
            'SELECT id, is_combo, current_qty, opening_qty, low_stock_threshold, last_cost_price FROM stock_products WHERE id = ANY($1::int[]) ORDER BY id ASC FOR UPDATE',
            [uniqueIds]
        );
        const prodMap = new Map(prodRes.rows.map(r => [r.id, r]));

        const metaUpdates = [];
        const qtyAdjustments = [];

        for (const entry of cleanEntries) {
            const cur = prodMap.get(entry.productId);
            if (!cur || cur.is_combo) continue;

            const newQty = entry.qty !== undefined && entry.qty !== '' ? parseCleanNumber(entry.qty, null) : null;
            const newThreshold = entry.low_stock_threshold !== undefined && entry.low_stock_threshold !== ''
                ? Math.max(0, parseInt(entry.low_stock_threshold, 10) || 0)
                : cur.low_stock_threshold;
            const hasCostField = entry.cost_price !== undefined && entry.cost_price !== '' && Number(entry.cost_price) >= 0;
            const newCost = hasCostField
                ? (Number(entry.cost_price) === 0 ? null : parseCleanNumber(entry.cost_price, null))
                : undefined;

            const metaChanged = newThreshold !== cur.low_stock_threshold || (newCost !== undefined && newQty === null);
            if (metaChanged) {
                metaUpdates.push({
                    id: cur.id,
                    threshold: newThreshold,
                    cost: newCost !== undefined ? newCost : cur.last_cost_price
                });
            }

            if (newQty !== null) {
                const prevCurrent = parseCleanNumber(cur.current_qty, 0);
                const delta = parseCleanNumber(newQty - prevCurrent, 0);
                if (delta !== 0 || parseCleanNumber(cur.opening_qty, 0) !== newQty) {
                    qtyAdjustments.push({
                        productId: cur.id,
                        movementType: 'OPENING',
                        qtyDelta: delta,
                        unitCost: newCost,
                        note: entry.note || `Opening Stock set to ${newQty}`,
                        createdBy: actor,
                        setOpeningQty: newQty
                    });
                    cur.current_qty = newQty;
                    cur.opening_qty = newQty;
                    updatedCount++;
                }
            }
        }

        if (metaUpdates.length > 0) {
            await client.query(`
                UPDATE stock_products AS sp
                SET low_stock_threshold = u.threshold,
                    last_cost_price = u.cost,
                    updated_at = NOW()
                FROM unnest($1::int[], $2::int[], $3::numeric[]) AS u(id, threshold, cost)
                WHERE sp.id = u.id
            `, [
                metaUpdates.map(m => m.id),
                metaUpdates.map(m => m.threshold),
                metaUpdates.map(m => m.cost)
            ]);
        }

        if (qtyAdjustments.length > 0) {
            await applyBatchProductDeltasTx(client, qtyAdjustments);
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

    const client = await db.connectWithRetry();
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
    const client = await db.connectWithRetry();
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

    const client = await db.connectWithRetry();
    let released = false;
    const safeRelease = () => {
        if (!released) {
            released = true;
            client.release();
        }
    };
    let products = [];
    let settingsRows = [];
    let ordersRes, pendingReturnsRes, ledgerRes, sold30Res;

    try {
        let prodRes = await client.query('SELECT * FROM stock_products WHERE is_active = TRUE ORDER BY name ASC, id ASC');
        if (prodRes.rows.length === 0) {
            safeRelease();
            await syncProductsFromAviraGlobal();
            return await getStockOverview();
        }
        products = prodRes.rows;

        const settingsRes = await client.query(`SELECT key, value FROM stock_settings WHERE key IN ('baseline_max_order_id', 'baseline_at')`);
        settingsRows = settingsRes.rows;
        const settingsMapTemp = new Map(settingsRows.map(r => [r.key, r.value]));
        const baseId = parseInt(settingsMapTemp.get('baseline_max_order_id') || '0', 10) || 0;

        ordersRes = await client.query(`
            SELECT id, order_no, member_id, name, order_date, dispatch_status, items_json
            FROM orders_master
            WHERE items_json IS NOT NULL
              AND jsonb_array_length(items_json) > 0
              AND (
                  UPPER(TRIM(COALESCE(dispatch_status, 'PENDING'))) IN ('PENDING', 'PACKED')
                  OR id > $1::bigint
              )
        `, [baseId]);

        pendingReturnsRes = await client.query(`
            SELECT d.*, om.name AS customer_name, om.member_id, om.order_date
            FROM stock_order_deductions d
            LEFT JOIN orders_master om ON UPPER(TRIM(om.order_no)) = d.order_no
            WHERE d.return_condition = 'PENDING_REVIEW'
            ORDER BY d.updated_at DESC
        `);

        ledgerRes = await client.query(`
            SELECT l.*, sp.name AS product_name, sp.avg_sku
            FROM stock_ledger l
            JOIN stock_products sp ON sp.id = l.stock_product_id
            ORDER BY l.id DESC
            LIMIT 120
        `);

        sold30Res = await client.query(`
            SELECT stock_product_id, COALESCE(SUM(ABS(qty_delta)), 0)::numeric AS sold_qty
            FROM stock_ledger
            WHERE movement_type = 'DISPATCH_OUT'
              AND created_at >= NOW() - INTERVAL '30 days'
            GROUP BY stock_product_id
        `);
    } finally {
        safeRelease();
    }

    const settingsMap = new Map(settingsRows.map(r => [r.key, r.value]));
    const baselineMaxOrderId = parseInt(settingsMap.get('baseline_max_order_id') || '0', 10) || 0;
    const baselineAt = settingsMap.get('baseline_at') || null;

    const reservedMap = new Map();
    const pendingOrderCountMap = new Map();
    const recentSold30Map = new Map(sold30Res.rows.map(r => [r.stock_product_id, parseCleanNumber(r.sold_qty, 0)]));
    const productsWithLedgerSet = new Set(ledgerRes.rows.map(l => l.stock_product_id));
    const unmatchedCounter = new Map();

    for (const ord of ordersRes.rows) {
        const status = String(ord.dispatch_status || 'PENDING').toUpperCase().trim();
        const isPendingDispatch = status === 'PENDING' || status === 'PACKED';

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

        const positivePhysical = physical > 0 ? physical : 0;
        const mrpValue = !p.is_combo ? parseCleanNumber(positivePhysical * sellingPrice, 0) : null;
        const costValue = !p.is_combo && costPrice !== null ? parseCleanNumber(positivePhysical * costPrice, 0) : null;

        return {
            ...p,
            selling_price: sellingPrice,
            pv: parseCleanNumber(p.pv, 0),
            last_cost_price: costPrice,
            opening_qty: openingQty,
            current_qty: physical,
            mrp_value: mrpValue,
            cost_value: costValue,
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
    parseAviraGlobalCostMapHtml,
    syncProductsFromAviraGlobal,
    resolveOrderItemToStockProduct,
    resolveOrderItemsList,
    syncStockForOrderStatusChange,
    syncStockForOrdersBatch,
    saveBulkOpeningStock,
    recordManualStockMovement,
    addOrderItemAliasToProduct,
    resetAllStockToZero,
    getStockOverview
};
