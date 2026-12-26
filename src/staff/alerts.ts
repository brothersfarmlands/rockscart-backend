import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { badRequest, conflict, notFound } from '../common/http';
import { CONFIG, Config } from '../config';
import { Db, Tx } from '../db';
import { adminWhatsApp, notifyAdmins } from '../notify/notify';
import { RIDER_ACCEPT_MINUTES } from '../orders/orders.service';

/** Problems on an order that the Super Admin must act on: an item that is not available, or no rider accepting in time. */
@Injectable()
export class OrderAlertsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('OrderAlerts');
  private timer?: NodeJS.Timeout;
  constructor(private readonly db: Db, @Inject(CONFIG) private readonly config: Config) {}

  onModuleInit() {
    if (!this.config.worker.enabled || this.config.env === 'test') return;
    this.timer = setInterval(() => void this.raiseOverdue().catch((e) => this.log.error(e instanceof Error ? e.message : String(e))), 15_000);
    this.timer.unref();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async lockOpenOrder(tx: Tx, orderId: string) {
    const o = await tx.one<{ order_number: number; status: string }>(`SELECT order_number, status FROM orders WHERE id=$1 FOR UPDATE`, [orderId]);
    if (!o) throw notFound('Order not found.');
    if (!['placed', 'packed'].includes(o.status)) throw conflict('order_closed', 'This order has already left or was closed.');
    return o;
  }

  /** The packer cannot find a product. Pressing it again does not send a second alert while the first is open. */
  async itemUnavailable(orderId: string, itemId: string, packerId: string) {
    return this.db.tx(async (tx) => {
      const o = await this.lockOpenOrder(tx, orderId);
      const item = await tx.one<{ product_name: string; variant_label: string; quantity: number }>(
        `SELECT product_name, variant_label, quantity FROM order_items WHERE id=$1 AND order_id=$2`, [itemId, orderId]);
      if (!item) throw notFound('This product is not part of the order.');
      const message = `Order #${o.order_number}: ${item.product_name} (${item.variant_label} × ${item.quantity}) is not available.`;
      const made = await tx.one<{ id: string }>(
        `INSERT INTO order_alerts(order_id, kind, order_item_id, message, raised_by) VALUES ($1,'item_unavailable',$2,$3,$4)
         ON CONFLICT (order_item_id) WHERE resolved_at IS NULL AND kind='item_unavailable' DO NOTHING RETURNING id`, [orderId, itemId, message, packerId]);
      if (made) {
        await notifyAdmins(tx, { orderId, eventType: 'item_unavailable', dedupeKey: `alert:${made.id}`, title: `Order #${o.order_number}: item not available`, body: message });
      }
      return this.whatsApp(tx, message);
    });
  }

  /** The packer's "No one is taking this order", offered once the 10 minutes are over. */
  async noRider(orderId: string, packerId: string) {
    return this.db.tx(async (tx) => {
      const o = await this.lockOpenOrder(tx, orderId);
      const a = await tx.one<{ id: string; accepted: boolean; overdue: boolean; name: string }>(
        `SELECT ra.id, ra.accepted_at IS NOT NULL AS accepted, ra.assigned_at <= now() - make_interval(mins => $2) AS overdue, ac.display_name AS name
           FROM rider_assignments ra JOIN accounts ac ON ac.id=ra.rider_id WHERE ra.order_id=$1 AND ra.ended_at IS NULL`, [orderId, RIDER_ACCEPT_MINUTES]);
      if (!a) throw badRequest('rider_required', 'Choose a rider first.');
      if (a.accepted) throw conflict('already_accepted', 'A rider has already accepted this order.');
      if (!a.overdue) throw conflict('too_early', `The rider still has time to accept. You can send this after ${RIDER_ACCEPT_MINUTES} minutes.`);
      const message = noRiderMessage(o.order_number, a.name);
      await this.openRiderAlert(tx, orderId, message, packerId);
      await notifyAdmins(tx, { orderId, eventType: 'no_rider', dedupeKey: `no_rider:packer:${a.id}`, title: `Order #${o.order_number}: no rider yet`, body: message });
      return this.whatsApp(tx, message);
    });
  }

  private openRiderAlert(tx: Tx, orderId: string, message: string, by: string | null) {
    return tx.query(
      `INSERT INTO order_alerts(order_id, kind, message, raised_by) VALUES ($1,'no_rider',$2,$3)
       ON CONFLICT (order_id) WHERE resolved_at IS NULL AND kind='no_rider' DO NOTHING`, [orderId, message, by]);
  }

  /** Runs every few seconds: tells the Super Admin about each chosen rider who has not accepted in time, once. */
  async raiseOverdue(): Promise<number> {
    const due = (await this.db.query<{ order_id: string }>(
      `SELECT ra.order_id FROM rider_assignments ra JOIN orders o ON o.id=ra.order_id
        WHERE ra.ended_at IS NULL AND ra.accepted_at IS NULL AND o.status IN ('placed','packed')
          AND ra.assigned_at <= now() - make_interval(mins => $1)
          AND NOT EXISTS (SELECT 1 FROM order_alerts al WHERE al.order_id=o.id AND al.kind='no_rider' AND al.created_at >= ra.assigned_at) LIMIT 50`,
      [RIDER_ACCEPT_MINUTES])).rows;
    let raised = 0;
    for (const { order_id: orderId } of due) {
      await this.db.tx(async (tx) => {
        const o = await tx.one<{ order_number: number }>(`SELECT order_number FROM orders WHERE id=$1 AND status IN ('placed','packed') FOR UPDATE`, [orderId]);
        // Read again under the lock: the rider may have accepted a moment ago.
        const a = await tx.one<{ id: string; name: string }>(
          `SELECT ra.id, ac.display_name AS name FROM rider_assignments ra JOIN accounts ac ON ac.id=ra.rider_id
            WHERE ra.order_id=$1 AND ra.ended_at IS NULL AND ra.accepted_at IS NULL AND ra.assigned_at <= now() - make_interval(mins => $2)`, [orderId, RIDER_ACCEPT_MINUTES]);
        if (!o || !a) return;
        const message = noRiderMessage(o.order_number, a.name);
        const made = await this.openRiderAlert(tx, orderId, message, null);
        if (!made.rowCount) return;
        await notifyAdmins(tx, { orderId, eventType: 'no_rider', dedupeKey: `no_rider:${a.id}`, title: `Order #${o.order_number}: no rider yet`, body: message });
        raised++;
      });
    }
    return raised;
  }

  /** While WhatsApp cannot send by itself, the packer gets a link that opens WhatsApp with the message written. */
  private async whatsApp(tx: Tx, message: string) {
    const phone = await adminWhatsApp(tx);
    const automatic = Boolean(phone && (this.config.whatsapp.cloud || this.config.whatsapp.webhookUrl));
    return { message, sentOnWhatsapp: automatic, whatsappUrl: phone && !automatic ? `https://wa.me/${phone.replace(/\D/g, '')}?text=${encodeURIComponent(message)}` : null };
  }

  async open() {
    return (await this.db.query(
      `SELECT al.id, al.kind, al.message, al.created_at AS "createdAt", al.order_id AS "orderId", o.order_number::text AS "orderNumber",
              COALESCE(NULLIF(a.display_name, ''), 'Timer') AS "raisedBy"
         FROM order_alerts al JOIN orders o ON o.id=al.order_id LEFT JOIN accounts a ON a.id=al.raised_by
        WHERE al.resolved_at IS NULL ORDER BY al.created_at DESC LIMIT 100`)).rows;
  }

  async resolve(id: string, adminId: string) {
    const r = await this.db.query(`UPDATE order_alerts SET resolved_at=COALESCE(resolved_at, now()), resolved_by=COALESCE(resolved_by, $2) WHERE id=$1`, [id, adminId]);
    if (r.rowCount === 0) throw notFound('Alert not found.');
  }
}

const noRiderMessage = (n: number, rider: string) =>
  `Order #${n}: no rider has accepted in ${RIDER_ACCEPT_MINUTES} minutes${rider ? ` (${rider} was chosen)` : ''}. Please take action.`;
