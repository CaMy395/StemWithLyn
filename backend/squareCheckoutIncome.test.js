import assert from 'node:assert/strict';
import test from 'node:test';
import { checkoutPaymentAmounts, createSquareCheckoutIncome } from './squareCheckoutIncome.js';

const checkout = { order_id: 'order-1', service_title: 'Tutoring', base_cents: 10000, gross_cents: 10320 };
const payment = { id: 'payment-1', orderId: 'order-1', status: 'COMPLETED',
  amountMoney: { currency: 'USD', amount: 10320n } };

test('rejects payments that do not match the completed checkout', () => {
  for (const change of [{ status: 'APPROVED' }, { orderId: 'other' }, { refundedMoney: { amount: 100n } },
    { amountMoney: { currency: 'USD', amount: 10000n } }]) {
    assert.equal(checkoutPaymentAmounts({ ...payment, ...change }, checkout), null);
  }
});

test('uses the base price while fees are pending and Square’s net once available', () => {
  assert.deepEqual(checkoutPaymentAmounts(payment, checkout), { gross: 103.2, fee: 3.2, net: 100, verified: false });
  assert.deepEqual(checkoutPaymentAmounts({ ...payment, processingFee: [{ amountMoney: { amount: 290n } }] }, checkout),
    { gross: 103.2, fee: 2.9, net: 100.3, verified: true });
});

test('checkout confirmation and webhook retries share one ledger entry', async () => {
  let recordedPaymentId = null;
  let profit;
  let inserts = 0;
  let verified = false;
  const db = { async query(sql) {
    if (sql.includes('SELECT recorded_payment_id')) return { rows: [{ recorded_payment_id: recordedPaymentId }] };
    if (sql.includes('SELECT id, processor')) return { rows: profit ? [profit] : [] };
    if (sql.includes('INSERT INTO profits')) {
      inserts++;
      profit = { id: 1, processor: 'Square (estimated)' };
    }
    if (sql.includes('UPDATE profits')) profit.processor = 'Square';
    if (sql.includes('UPDATE square_tutoring_checkouts')) recordedPaymentId = payment.id;
  }, release() {} };
  const pool = { connect: async () => db, async query(sql) {
    return { rows: sql.includes('SELECT * FROM') ? [checkout] : [] };
  } };
  const square = {
    ordersApi: { retrieveOrder: async () => ({ result: { order: { tenders: [{ paymentId: payment.id }] } } }) },
    paymentsApi: { getPayment: async () => ({ result: { payment: verified
      ? { ...payment, processingFee: [{ amountMoney: { amount: 290n } }] } : payment } }) },
  };
  const income = createSquareCheckoutIncome(pool, square);
  assert.equal(await income.record(checkout.order_id), true);
  verified = true;
  assert.equal(await income.record(checkout.order_id, payment.id), true);
  assert.equal(inserts, 1);
  assert.equal(profit.processor, 'Square');
});
