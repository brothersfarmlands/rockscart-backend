# Razorpay payments

Set `ONLINE_PAYMENTS=razorpay`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET` (required in production). Use `rzp_test_…` keys until the Razorpay account is activated.

## Flow (app)

1. `POST /v1/orders` with `paymentMethod: "upi"` or `"card"`. The order is created, stock is reserved and the payment is `pending`.
2. `POST /v1/payments/razorpay/orders/:orderId` → `{ keyId, razorpayOrderId, amountPaise, currency, orderNumber }`. Open Razorpay Checkout (`razorpay_flutter`) with `key=keyId`, `order_id=razorpayOrderId`, `amount=amountPaise`. Calling it again reuses the same Razorpay order (safe for "Pay again").
3. On success, send `{ razorpayOrderId, razorpayPaymentId, razorpaySignature }` to `POST /v1/payments/razorpay/orders/:orderId/verify`. The signature is checked with the key secret and the order is returned with its payment marked `paid`.
4. Razorpay also calls `POST /v1/payments/razorpay/webhook` (`payment.captured` / `order.paid`); either path marks the payment paid exactly once, so a closed app still gets the order paid.
5. If nothing arrives within `PAYMENT_TIMEOUT_MINUTES` (default 30), the order is cancelled, stock and coupon are released. A payment that arrives after that becomes a pending refund in the Super Admin refunds list.

## Not yet

- Online payment for "Forgot to add something?" additions (they are pay-on-delivery while Razorpay is on).
- Refunds through the Razorpay API (the Super Admin marks refunds settled after paying them in the Razorpay dashboard).
