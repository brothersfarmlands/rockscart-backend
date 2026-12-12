// Price rules, in paise. The server recomputes every total; nothing the phone sends is trusted.
export interface Policy { deliveryFeePaise: number; freeDeliveryMinPaise: number }
export interface CouponRule { kind: 'flat' | 'percent'; value: number; minOrderPaise: number; maxDiscountPaise: number | null }
export interface Line { pricePaise: number; mrpPaise: number; quantity: number }

export const deliveryFee = (subtotal: number, policy: Policy) =>
  subtotal === 0 || subtotal >= policy.freeDeliveryMinPaise ? 0 : policy.deliveryFeePaise;

export const couponDiscount = (coupon: CouponRule | undefined, subtotal: number) => {
  if (!coupon || subtotal < coupon.minOrderPaise) return 0;
  if (coupon.kind === 'flat') return Math.min(coupon.value, subtotal);
  const pct = Math.round((subtotal * coupon.value) / 100);
  return Math.min(coupon.maxDiscountPaise ?? pct, pct, subtotal);
};

/** Bill for a cart. Items added to an existing order pay no delivery fee and take no coupon. */
export function computeBill(lines: Line[], policy: Policy, coupon?: CouponRule, opts: { freeDelivery?: boolean } = {}) {
  const subtotalPaise = lines.reduce((s, l) => s + l.pricePaise * l.quantity, 0);
  const mrpTotalPaise = lines.reduce((s, l) => s + l.mrpPaise * l.quantity, 0);
  const deliveryFeePaise = opts.freeDelivery ? 0 : deliveryFee(subtotalPaise, policy);
  const discountPaise = couponDiscount(coupon, subtotalPaise);
  return {
    subtotalPaise, mrpTotalPaise, productSavingsPaise: mrpTotalPaise - subtotalPaise, deliveryFeePaise, discountPaise,
    totalPaise: subtotalPaise + deliveryFeePaise - discountPaise,
    itemCount: lines.reduce((s, l) => s + l.quantity, 0),
  };
}
