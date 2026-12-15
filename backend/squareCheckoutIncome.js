export function checkoutPaymentAmounts(payment, checkout) {
  if (payment?.status !== 'COMPLETED' || payment.orderId !== checkout.order_id ||
      payment.amountMoney?.currency !== 'USD' || Number(payment.amountMoney.amount) !== checkout.gross_cents ||
      Number(payment.refundedMoney?.amount || 0) !== 0 || !payment.id) return null;
  const verified = Array.isArray(payment.processingFee) && payment.processingFee.length > 0;
  const fee = verified
    ? payment.processingFee.reduce((total, item) => total + Number(item.amountMoney?.amount), 0)
    : checkout.gross_cents - checkout.base_cents;
  if (!Number.isSafeInteger(fee) || fee > checkout.gross_cents) return null;
  return { gross: checkout.gross_cents / 100, fee: fee / 100,
    net: (checkout.gross_cents - fee) / 100, verified };
}

export async function withSquarePaymentLock(pool, paymentId, callback) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`square-profit:${paymentId}`]);
    const result = await callback(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export function createSquareCheckoutIncome(pool, square) {
  let setup;
  const ready = () => setup ||= pool.query(`
    CREATE TABLE IF NOT EXISTS square_tutoring_checkouts (
      order_id text PRIMARY KEY,
      checkout_ref uuid NOT NULL UNIQUE,
      service_title text NOT NULL,
      base_cents integer NOT NULL,
      gross_cents integer NOT NULL,
      recorded_payment_id text
    )
  `).catch(error => { setup = null; throw error; });

  async function register(orderId, checkoutRef, title, baseCents, grossCents) {
    await ready();
    await pool.query(`INSERT INTO square_tutoring_checkouts (order_id, checkout_ref, service_title, base_cents, gross_cents)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT (order_id) DO NOTHING`, [orderId, checkoutRef, title, baseCents, grossCents]);
  }

  async function confirm(checkoutRef) {
    await ready();
    const { rows } = await pool.query('SELECT order_id FROM square_tutoring_checkouts WHERE checkout_ref = $1', [checkoutRef]);
    return rows[0] ? record(rows[0].order_id) : false;
  }

  async function record(orderId, paymentId) {
    await ready();
    const checkout = (await pool.query('SELECT * FROM square_tutoring_checkouts WHERE order_id = $1', [orderId])).rows[0];
    if (!checkout) return false;
    if (!paymentId) {
      const result = await square.ordersApi.retrieveOrder(orderId);
      const tenders = result.result?.order?.tenders || [];
      paymentId = tenders.length === 1 ? tenders[0].paymentId : null;
    }
    if (!paymentId) return false;
    const { result } = await square.paymentsApi.getPayment(paymentId);
    const payment = result?.payment;
    const amounts = checkoutPaymentAmounts(payment, checkout);
    if (!amounts || payment.id !== paymentId) return false;
    return withSquarePaymentLock(pool, paymentId, async db => {
      const locked = (await db.query('SELECT recorded_payment_id FROM square_tutoring_checkouts WHERE order_id = $1 FOR UPDATE', [orderId])).rows[0];
      if (locked.recorded_payment_id && locked.recorded_payment_id !== paymentId) return false;
      const existing = (await db.query('SELECT id, processor FROM profits WHERE processor_txn_id = $1 LIMIT 1', [paymentId])).rows[0];
      if (!existing && !locked.recorded_payment_id) {
        await db.query(`INSERT INTO profits (category, description, amount, type, processor, processor_txn_id,
          gross_amount, fee_amount, net_amount, created_at)
          VALUES ('Income', $1, $2, 'Tutoring Payment', $3, $4, $5, $6, $2, COALESCE($7::timestamptz, now()))`,
        [`StemWithLyn · ${checkout.service_title}`, amounts.net, amounts.verified ? 'Square' : 'Square (estimated)',
          paymentId, amounts.gross, amounts.fee, payment.createdAt || null]);
      } else if (existing?.processor === 'Square (estimated)' && amounts.verified) {
        await db.query(`UPDATE profits SET amount = $1, gross_amount = $2, fee_amount = $3, net_amount = $1,
          processor = 'Square' WHERE id = $4`, [amounts.net, amounts.gross, amounts.fee, existing.id]);
      }
      if (!locked.recorded_payment_id) {
        await db.query('UPDATE square_tutoring_checkouts SET recorded_payment_id = $1 WHERE order_id = $2', [paymentId, orderId]);
      }
      return true;
    });
  }
  return { register, confirm, record };
}
