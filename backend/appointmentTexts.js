import express from 'express';
import jwt from 'jsonwebtoken';

export function mobileNumber(value) {
  const digits = String(value || '').replace(/[^0-9]/g, '');
  const national = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  return /^[2-9][0-9]{9}$/.test(national) ? `+1${national}` : null;
}

export function createAppointmentTextSender(env = process.env, fetcher = fetch) {
  const key = env.BREVO_API_KEY;
  const sender = env.BREVO_APPOINTMENT_SMS_SENDER;
  if (!key || !sender) return null;
  return async ({ phone, confirmationUrl }) => {
    const response = await fetcher('https://api.brevo.com/v3/transactionalSMS/send', {
      method: 'POST',
      headers: { 'api-key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender, recipient: phone.slice(1), type: 'transactional',
        content: `StemWithLyn: Confirm or cancel your upcoming tutoring session: ${confirmationUrl}` }),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error(`Brevo SMS HTTP ${response.status}`);
  };
}

export function createAppointmentTextPreferences(pool, secret, smsAvailable) {
  const router = express.Router();
  router.use(async (req, res, next) => {
    let userId;
    try {
      userId = jwt.verify(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''), secret).userId;
    } catch { return res.sendStatus(401); }
    const clientId = Number(req.query.clientId);
    if (!Number.isSafeInteger(clientId) || clientId < 1) return res.sendStatus(400);
    try {
      const { rows } = await pool.query(`SELECT c.id, c.phone, c.appointment_text_phone
        FROM clients c JOIN users u ON u.id = c.user_id
        WHERE c.id = $1 AND u.id = $2 AND u.role <> 'admin'`, [clientId, userId]);
      if (!rows.length) return res.sendStatus(404);
      req.textClient = rows[0];
      next();
    } catch (error) { next(error); }
  });
  const payload = client => ({
    available: smsAvailable,
    hasMobile: Boolean(mobileNumber(client.phone)),
    enabled: Boolean(client.appointment_text_phone && client.appointment_text_phone === mobileNumber(client.phone)),
  });
  router.get('/', (req, res) => res.json(payload(req.textClient)));
  router.put('/', async (req, res, next) => {
    const { enabled } = req.body || {};
    const profile = req.textClient;
    const phone = mobileNumber(profile.phone);
    if (typeof enabled !== 'boolean' || (enabled && (!smsAvailable || !phone))) return res.sendStatus(400);
    try {
      await pool.query('UPDATE clients SET appointment_text_phone = $1 WHERE id = $2', [enabled ? phone : null, profile.id]);
      res.json(payload({ ...profile, appointment_text_phone: enabled ? phone : null }));
    } catch (error) { next(error); }
  });
  return router;
}
