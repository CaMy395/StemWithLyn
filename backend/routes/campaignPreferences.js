import express from 'express';
import jwt from 'jsonwebtoken';

const eligibility = `lower(btrim(c.category)) = 'stemwithlyn' AND EXISTS (
  SELECT 1 FROM appointments a WHERE a.client_id = c.id AND a.paid IS TRUE AND a.price > 0
)`;
const currentEmail = "lower(btrim(c.email))";
const currentPhone = "regexp_replace(coalesce(c.phone, ''), '[^0-9+]', '', 'g')";

export default function createCampaignPreferences(pool, secret) {
  const router = express.Router();
  let setup;
  const ready = () => setup ||= pool.query(`
    CREATE TABLE IF NOT EXISTS campaign_preferences (
      client_id integer PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
      email text,
      phone text,
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `).catch(error => { setup = null; throw error; });

  const findClient = async userId => (await pool.query(`
    SELECT c.id, ${currentEmail} AS email, ${currentPhone} AS phone,
      (${eligibility}) IS TRUE AS eligible,
      (p.email = ${currentEmail}) IS TRUE AS email_opt_in,
      (p.phone = ${currentPhone}) IS TRUE AS sms_opt_in
    FROM clients c LEFT JOIN campaign_preferences p ON p.client_id = c.id
    WHERE c.user_id = $1 AND (lower(btrim(c.category)) = 'stemwithlyn' OR p.client_id IS NOT NULL)
    ORDER BY eligible DESC, c.id DESC LIMIT 1
  `, [userId])).rows[0];
  const preferences = client => ({
    eligible: Boolean(client?.eligible),
    canEmail: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(client?.email || ''),
    canSms: /^(?:\+?1)?[2-9][0-9]{9}$/.test(client?.phone || ''),
    email: Boolean(client?.email_opt_in),
    sms: Boolean(client?.sms_opt_in),
  });

  router.listRecipients = async () => {
    await ready();
    const { rows } = await pool.query(`
      SELECT c.full_name, c.id,
        CASE WHEN p.email = ${currentEmail} THEN p.email END AS email,
        CASE WHEN p.phone = ${currentPhone} THEN p.phone END AS phone
      FROM campaign_preferences p JOIN clients c ON c.id = p.client_id
      JOIN users u ON u.id = c.user_id AND u.role <> 'admin'
      WHERE ${eligibility} AND (p.email = ${currentEmail} OR p.phone = ${currentPhone})
      ORDER BY c.full_name, c.id
    `);
    const emails = new Set();
    const phones = new Set();
    return rows.flatMap(row => {
      const digits = row.phone?.replace(/^\+?1(?=[0-9]{10}$)/, '');
      const phone = digits && !phones.has(digits) ? row.phone : null;
      const email = row.email && !emails.has(row.email) ? row.email : null;
      if (email) emails.add(email);
      if (phone) phones.add(digits);
      return email || phone ? [{ ...row, email, phone }] : [];
    });
  };

  router.use(async (req, res, next) => {
    let token;
    try {
      token = jwt.verify(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''), secret);
    } catch { return res.status(401).json({ error: 'Please sign in again.' }); }
    try {
      req.campaignUser = (await pool.query('SELECT id, role FROM users WHERE id = $1', [token.userId])).rows[0];
      if (!req.campaignUser) return res.sendStatus(401);
      res.set('Cache-Control', 'no-store');
      next();
    } catch (error) { next(error); }
  });

  const handle = fn => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  router.get('/audience', handle(async (req, res) => {
    if (req.campaignUser.role !== 'admin') return res.sendStatus(403);
    res.json({ recipients: await router.listRecipients() });
  }));

  router.get('/', handle(async (req, res) => {
    if (req.campaignUser.role === 'admin') return res.sendStatus(403);
    await ready();
    res.json(preferences(await findClient(req.campaignUser.id)));
  }));

  router.put('/', handle(async (req, res) => {
    if (req.campaignUser.role === 'admin') return res.sendStatus(403);
    const { email, sms } = req.body || {};
    if (typeof email !== 'boolean' || typeof sms !== 'boolean') return res.sendStatus(400);
    await ready();
    const client = await findClient(req.campaignUser.id);
    const status = preferences(client);
    if (!client || ((email || sms) && !status.eligible)) {
      return res.status(403).json({ error: 'Campaigns are available to paying StemWithLyn clients.' });
    }
    if ((email && !status.canEmail) || (sms && !status.canSms)) {
      return res.status(400).json({ error: 'Update the missing contact details before opting in.' });
    }
    await pool.query(`
      INSERT INTO campaign_preferences (client_id, email, phone) VALUES ($1, $2, $3)
      ON CONFLICT (client_id) DO UPDATE SET email = EXCLUDED.email, phone = EXCLUDED.phone, updated_at = now()
    `, [client.id, email ? client.email : null, sms ? client.phone : null]);
    res.json(preferences(await findClient(req.campaignUser.id)));
  }));

  router.use((error, _req, res, _next) => {
    console.error('Campaign preferences failed:', error.code || error.name);
    res.status(503).json({ error: 'Campaign preferences are unavailable. Please try again.' });
  });
  return router;
}
