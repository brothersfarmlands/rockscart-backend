import { conflict } from '../common/http';
import { Queryable } from '../db';
import { notify } from '../notify/notify';

const unitLabel = (unit: string, n: number) => (unit === 'g' ? (n >= 1000 ? `${n / 1000} kg` : `${n} g`) : unit === 'ml' ? (n >= 1000 ? `${n / 1000} L` : `${n} ml`) : `${n} pcs`);

/**
 * Opens a low-stock alert (and tells every Super Admin) when a product's available stock reaches its own
 * limit, and closes the alert once stock is back above it. Call after any stock change, in the same transaction.
 */
export async function syncStockAlerts(q: Queryable, productIds: string[]) {
  if (productIds.length === 0) return;
  // Taking the stock rows first means two changes to one product can never open two alerts at once.
  await q.query(`SELECT 1 FROM inventory WHERE product_id = ANY($1::uuid[]) ORDER BY product_id FOR UPDATE`, [productIds]);
  const rows = (await q.query<{ product_id: string; available: number; low_stock_limit: number; is_low_stock: boolean; name: string; stock_unit: string; alert_id: string | null }>(
    `SELECT l.product_id, l.available, l.low_stock_limit, l.is_low_stock, p.name, p.stock_unit, a.id AS alert_id
       FROM inventory_levels l JOIN products p ON p.id = l.product_id
       LEFT JOIN low_stock_alerts a ON a.product_id = l.product_id AND a.resolved_at IS NULL
      WHERE l.product_id = ANY($1::uuid[])`, [productIds])).rows;
  for (const r of rows) {
    if (r.is_low_stock && !r.alert_id) {
      const alert = (await q.query<{ id: string }>(
        `INSERT INTO low_stock_alerts(product_id, available_at_trigger, threshold_at_trigger) VALUES ($1,$2,$3) RETURNING id`,
        [r.product_id, r.available, r.low_stock_limit])).rows[0]!;
      const admins = (await q.query<{ id: string }>(
        `SELECT a.id FROM accounts a JOIN account_roles r ON r.account_id = a.id WHERE r.role_code = 'super_admin' AND a.active`)).rows;
      for (const admin of admins) {
        await notify(q, {
          recipientId: admin.id, stockAlertId: alert.id, eventType: 'low_stock', dedupeKey: `low_stock:${alert.id}`,
          title: `Low stock: ${r.name}`,
          body: `${r.name} has ${unitLabel(r.stock_unit, r.available)} left, at or below its limit of ${unitLabel(r.stock_unit, r.low_stock_limit)}.`,
          channels: ['push'],
        });
      }
    } else if (!r.is_low_stock && r.alert_id) {
      await q.query(`UPDATE low_stock_alerts SET resolved_at = now() WHERE id = $1`, [r.alert_id]);
    }
  }
}

export interface StockNeed { productId: string; productName: string; variantId: string; usage: number; quantity: number }

/** Locks the stock rows (in a fixed order, so two checkouts cannot deadlock) and refuses the order if any item is short. */
export async function lockAndCheckStock(q: Queryable, lines: StockNeed[], lock: boolean) {
  const ids = [...new Set(lines.map((l) => l.productId))].sort();
  const rows = (await q.query<{ product_id: string; available: number }>(
    `SELECT product_id, on_hand - reserved AS available FROM inventory WHERE product_id = ANY($1::uuid[]) ORDER BY product_id ${lock ? 'FOR UPDATE' : ''}`, [ids])).rows;
  const available = new Map(rows.map((r) => [r.product_id, r.available]));
  const needed = new Map<string, number>();
  for (const l of lines) needed.set(l.productId, (needed.get(l.productId) ?? 0) + l.usage * l.quantity);
  const short = lines.filter((l) => (available.get(l.productId) ?? 0) < needed.get(l.productId)!)
    .map((l) => ({ variantId: l.variantId, productName: l.productName, maxQuantity: Math.floor((available.get(l.productId) ?? 0) / l.usage) }));
  if (short.length) throw conflict('insufficient_stock', 'Some items are no longer available in that quantity.', { items: short });
  return needed;
}

/** Moves stock between "on hand" and "reserved" and records why. `scope` makes a retried call harmless. */
export async function moveStock(q: Queryable, needed: Map<string, number>, m: {
  kind: 'reserve' | 'release' | 'sale'; orderId: string; actorId: string | null; scope: string; reason: string;
}) {
  const [onHand, reserved] = m.kind === 'reserve' ? [0, 1] : m.kind === 'release' ? [0, -1] : [-1, -1];
  for (const [productId, amount] of [...needed.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    await q.query(`UPDATE inventory SET on_hand = on_hand + $2, reserved = reserved + $3, updated_at = now() WHERE product_id = $1`,
      [productId, onHand * amount, reserved * amount]);
    await q.query(
      `INSERT INTO inventory_movements(product_id, order_id, actor_id, kind, on_hand_delta, reserved_delta, reason, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [productId, m.orderId, m.actorId, m.kind, onHand * amount, reserved * amount, m.reason, `${m.scope}:${productId}:${m.kind}`]);
  }
}
