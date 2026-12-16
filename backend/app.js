// backend/app.js
import express from 'express';
import cors from 'cors';
import { Client, WebhooksHelper } from 'square';
import { createSquareCheckoutIncome, withSquarePaymentLock } from './squareCheckoutIncome.js';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import moment from 'moment-timezone';
import path from 'path'; // Import path to handle static file serving
import { fileURLToPath } from 'url'; // Required for ES module __dirname
import bcrypt from 'bcrypt';
import { ensureAppointmentStatusSchema, earnsAppointmentPay, inactiveAppointmentStatuses, cancellationStatus, consumesPackageSession } from './appointmentStatus.js';
import createAppointmentStatusRouter from './routes/appointmentStatus.js';
import cron from 'node-cron';
import createClubZRouter, { ensureClubZSchema, previousWeek, sendClubZWeek } from './clubZReports.js';
import { sendClubZReportEmail, sendEmailCampaign } from './emailService.js';
import { ensureAppointmentReminderSchema, sendDueAppointmentReminders, createSessionConfirmationRouter, cancelUnconfirmedSessions } from './appointmentReminders.js';
import { sendAppointmentConfirmationRequest } from './emailService.js';
import { createAppointmentTextPreferences, createAppointmentTextSender } from './appointmentTexts.js';
import pool from './db.js'; // Import the centralized pool connection
import { expandAvailability, serviceDuration } from './schedulingSlots.js';
import axios from "axios"; // ✅ Import axios
import {sendPortalInviteEmail, sendRegistrationEmail, sendResetEmail, sendUsernameReminderEmail, sendTutoringIntakeEmail, sendTutoringApptEmail, sendTutoringRescheduleEmail,sendCancellationEmail, sendTextMessage,  sendMentorSessionLogEmail} from './emailService.js';
import 'dotenv/config';
import {WebSocketServer} from 'ws';
import http from 'http';
import fs from 'fs';
import stemAssistantRouter from './routes/stemAssistant.js';
import createStudyLibraryRouter from './routes/studyLibrary.js';
import createPortalMessagesRouter from './routes/portalMessages.js';
import createVisitorAlertsRouter from './routes/visitorAlerts.js';
import createCampaignPreferences from './routes/campaignPreferences.js';
import { sendPortalMessageNotification } from './emailService.js';
import { google } from 'googleapis';

const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI
);

oauth2Client.setCredentials({
  refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
});

const TZ = "America/New_York";
const portalTokenSecret = process.env.PORTAL_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');

const normalizeTime = (t) => {
  if (!t) return null;
  const s = String(t);
  if (s.length === 5) return `${s}:00`;
  return s;
};

const computeEndTime = (date, start, end) => {
  if (end) return end;
  const d = new Date(`${date}T${start}`);
  d.setMinutes(d.getMinutes() + 60);
  return d.toTimeString().slice(0, 8);
};

// ✅ always returns "YYYY-MM-DD"
function toDateOnly(value) {
  if (!value) return null;
  // if it's already "YYYY-MM-DD"
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

  // if it's a Date or ISO string
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;

  // IMPORTANT: Use local-ish day (but for date-only fields from DB,
  // this is typically safe). If you want strict NY date-only, we can do moment.tz.
  return d.toISOString().slice(0, 10);
}

// ✅ always returns "HH:MM:SS"
function toTimeSeconds(value) {
  const s = String(value || "").trim();
  if (!s) return null;
  if (/^\d{2}:\d{2}:\d{2}$/.test(s)) return s;
  if (/^\d{2}:\d{2}$/.test(s)) return `${s}:00`;
  // fallback: if someone sends "6" or 6 => "06:00:00"
  const n = Number(s);
  if (Number.isFinite(n)) return `${String(n).padStart(2, "0")}:00:00`;
  return s;
}

function computeEndTimeSafe(dateOnly, startHHMMSS, endHHMMSS) {
  if (endHHMMSS) return endHHMMSS;
  if (!dateOnly || !startHHMMSS) return null;

  const d = new Date(`${dateOnly}T${startHHMMSS}`);
  if (Number.isNaN(d.getTime())) return null;

  d.setMinutes(d.getMinutes() + 60);
  return d.toTimeString().slice(0, 8);
}

async function createGoogleCalendarEventAndStore(appt, client, sendNotifications = true) {
  const dateOnly = toDateOnly(appt.date);
  const start = toTimeSeconds(appt.time);
  const end = computeEndTimeSafe(dateOnly, start, toTimeSeconds(appt.end_time));

  if (!dateOnly || !start || !end) {
    throw new Error(
      `Bad appt datetime for Google event: date=${appt.date} start=${appt.time} end=${appt.end_time}`
    );
  }

  const event = {
    summary: appt.title || "Appointment",
    description: appt.description || "",
    start: { dateTime: `${dateOnly}T${start}`, timeZone: TZ },
    end: { dateTime: `${dateOnly}T${end}`, timeZone: TZ },
    attendees: client?.email ? [{ email: client.email }] : [],
  };

  try {
    const resp = await calendar.events.insert({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      resource: event,
      sendUpdates: sendNotifications && client?.email ? "all" : "none",
    });

    await pool.query(
      `UPDATE appointments
          SET google_event_id = $1,
              google_event_link = $2
        WHERE id = $3`,
      [resp.data.id, resp.data.htmlLink, appt.id]
    );

    return resp.data;
  } catch (e) {
    // ✅ log Google's actual error payload
    console.error("❌ Google insert error body:", e?.response?.data || e?.message || e);
    throw e;
  }
}

async function updateGoogleCalendarEvent(appt, client, sendNotifications = true) {
  if (!appt.google_event_id) return;

  const dateOnly = toDateOnly(appt.date);
  const start = toTimeSeconds(appt.time);
  const end = computeEndTimeSafe(dateOnly, start, toTimeSeconds(appt.end_time));

  if (!dateOnly || !start || !end) {
    throw new Error(
      `Bad appt datetime for Google update: date=${appt.date} start=${appt.time} end=${appt.end_time}`
    );
  }

  try {
    await calendar.events.patch({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      eventId: appt.google_event_id,
      sendUpdates: sendNotifications && client?.email ? "all" : "none",
      resource: {
        summary: appt.title || "Appointment",
        description: appt.description || "",
        start: { dateTime: `${dateOnly}T${start}`, timeZone: TZ },
        end: { dateTime: `${dateOnly}T${end}`, timeZone: TZ },
        attendees: client?.email ? [{ email: client.email }] : [],
      },
    });
  } catch (e) {
    console.error("❌ Google patch error body:", e?.response?.data || e?.message || e);
    throw e;
  }
}

async function deleteGoogleCalendarEvent(appt) {
  if (!appt.google_event_id) return;

  try {
    await calendar.events.delete({
      calendarId: process.env.GOOGLE_CALENDAR_ID,
      eventId: appt.google_event_id,
      sendUpdates: "none",
    });
  } catch (e) {
    console.error("❌ Google delete error body:", e?.response?.data || e?.message || e);
    throw e;
  }
}


const calendar = google.calendar({ version: 'v3', auth: oauth2Client });

function padToSeconds(time) {
  return time.length === 5 ? `${time}:00` : time;
}

function formatDate(date) {
  // Ensures it's in YYYY-MM-DD format even if passed as a Date object
  return new Date(date).toISOString().split('T')[0];
}

function normalizeTimeToSeconds(t) {
  const s = String(t || "").trim();
  if (!s) return null;
  if (s.length === 5) return `${s}:00`;
  return s; // assume HH:MM:SS
}

function isoDateOnly(d) {
  return new Date(d).toISOString().split("T")[0];
}

function makeUsernameInitialLast(fullName) {
  const cleaned = String(fullName || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z\s-]/g, "")
    .replace(/\s+/g, " ");

  if (!cleaned) return null;

  const parts = cleaned.split(" ").filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 18);

  const first = parts[0];
  const last = parts[parts.length - 1].replace(/-/g, "");

  const base = `${first[0] || ""}${last}`.slice(0, 18);
  return base || null;
}

async function ensureUniqueUsername(baseUsername) {
  const base = (baseUsername || `user${Date.now()}`)
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "")
    .slice(0, 18);

  // try base first
  const exists = await pool.query(
    "SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1",
    [base]
  );
  if (exists.rowCount === 0) return base;

  // then base2, base3, ...
  for (let n = 2; n <= 50; n++) {
    const candidate = `${base}${n}`.slice(0, 18);
    const chk = await pool.query(
      "SELECT 1 FROM users WHERE lower(username) = lower($1) LIMIT 1",
      [candidate]
    );
    if (chk.rowCount === 0) return candidate;
  }

  // fallback
  return `${base}${String(Date.now()).slice(-4)}`.slice(0, 18);
}


const jsonPath = path.join(process.cwd(), '../frontend/src/data/appointmentTypes.json');
const appointmentTypes = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
const adminOnlyServiceTitles = new Set(appointmentTypes.filter((item) => item.adminOnly)
  .flatMap(({ title, legacyTitle }) => [title, legacyTitle].filter(Boolean))
  .map((title) => title.toLowerCase()));
const isAdminOnlyService = (title) => {
  const normalized = String(title || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return adminOnlyServiceTitles.has(normalized) || /^(?:bwla|brent wright leadership academy)\b/.test(normalized);
};
const adminOnlyBookingError = 'This session must be scheduled by an administrator.';

async function isSignedAdmin(req) {
  const token = String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token) return false;
  let payload;
  try {
    payload = jwt.verify(token, portalTokenSecret);
  } catch {
    return false;
  }
  const user = await pool.query('SELECT role FROM users WHERE id = $1 LIMIT 1', [payload.userId]);
  return user.rows[0]?.role === 'admin';
}
const serviceTitlesForAvailability = (title) => {
  const service = appointmentTypes.find((item) => item.title === title || item.legacyTitle === title);
  return [...new Set([title, service?.title, service?.legacyTitle].filter(Boolean))].map((value) => value.toLowerCase());
};

const app = express();
const PORT = process.env.PORT || 3001;

// Create HTTP server
const server = http.createServer(app);

// Allow requests from specific origins
const allowedOrigins = [
  'http://localhost:3001',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'https://stemwithlyn.onrender.com',
  'https://www.stemwithlyn.onrender.com',
];

app.use(
  cors({
    origin: function (origin, callback) {
      // allow requests with no origin (like Postman) and allow known origins
      if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "x-user-id",
      "x-username",
    ],
    exposedHeaders: ["Content-Type"],
  })
);

// IMPORTANT: respond to preflight
app.options("*", cors());


// Attach WebSocket server to the same HTTP server
const wss = new WebSocketServer({ server });

wss.on('connection', (ws, req) => {
    const urlParams = new URLSearchParams(req.url.split('?')[1]);
    const token = urlParams.get('token');

    if (!token || token !== process.env.REACT_APP_AUTH_TOKEN) {
        console.error('Invalid or missing token');
        ws.close();
        return;
    }

    console.log('WebSocket connection authenticated');
    ws.send('Connection authenticated');
});

app.use(express.json({ verify: (req, _res, buffer) => { req.rawBody = buffer.toString('utf8'); } }));
app.set('trust proxy', 1);
await ensureAppointmentStatusSchema(pool);
await ensureClubZSchema(pool);
app.use('/api/club-z-reports', createClubZRouter(pool, portalTokenSecret, sendClubZReportEmail));
const runClubZReports = async () => {
  try {
    const local = moment().tz(TZ);
    if (local.isoWeekday() === 1 && local.hour() < 9) return;
    const settings = await pool.query('SELECT enabled,first_week::text AS first_week FROM club_z_settings WHERE id=1');
    const week = previousWeek();
    if (settings.rows[0]?.enabled && week >= settings.rows[0].first_week) await sendClubZWeek(pool, sendClubZReportEmail, week);
  } catch (error) { console.error('Club Z weekly report:', error.message); }
};
cron.schedule('0 * * * *', runClubZReports, { timezone: TZ });
void runClubZReports();
await ensureAppointmentReminderSchema(pool);
app.use('/session-confirmation', createSessionConfirmationRouter(pool));
const sendAppointmentText = createAppointmentTextSender();
app.use('/api/appointment-text-preferences', createAppointmentTextPreferences(pool, portalTokenSecret, Boolean(sendAppointmentText)));
const runAppointmentReminders = () => sendDueAppointmentReminders(pool, sendAppointmentConfirmationRequest, sendAppointmentText)
  .catch(error => console.error('Appointment confirmation check failed:', error.message));
cron.schedule('*/5 * * * *', runAppointmentReminders, { timezone: TZ });
void runAppointmentReminders();
const runConfirmationCutoff = () => cancelUnconfirmedSessions(pool, deleteGoogleCalendarEvent)
  .catch(error => console.error('Midnight confirmation cutoff failed:', error.message));
cron.schedule('* * * * *', runConfirmationCutoff, { timezone: TZ });
void runConfirmationCutoff();
app.use('/appointments', createAppointmentStatusRouter(pool, portalTokenSecret, deleteGoogleCalendarEvent, async appt => {
  const result = await pool.query('SELECT email FROM clients WHERE id = $1', [appt.client_id]);
  if (appt.google_event_id) await updateGoogleCalendarEvent(appt, result.rows[0], false);
  else await createGoogleCalendarEventAndStore(appt, result.rows[0], false);
}));

app.use('/api/stem-assistant', stemAssistantRouter);
app.use('/api/study', createStudyLibraryRouter(pool, portalTokenSecret));
app.use('/api/messages', createPortalMessagesRouter(pool, portalTokenSecret, sendPortalMessageNotification));
app.use('/api/visitor-alerts', createVisitorAlertsRouter(pool, portalTokenSecret));
const campaignPreferences = createCampaignPreferences(pool, portalTokenSecret);
app.use('/api/campaign-preferences', campaignPreferences);

// Define __filename and __dirname for ES modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);


// Test route to check server health
app.get('/api/health', (req, res) => {
    res.status(200).json({ message: 'Server is running and healthy!' });
});


// Test database connection
(async () => {
    try {
        // pool.query releases its client automatically. Using pool.connect()
        // here leaked a checked-out startup client that could later crash the
        // process when its TCP/TLS connection was reset.
        const result = await pool.query('SELECT NOW() AS server_time');
        console.log('Connected to PostgreSQL');
        console.log(`Database time: ${result.rows[0]?.server_time || 'available'}`);
    } catch (err) {
        console.error('PostgreSQL startup connection failed:', {
          code: err?.code,
          message: err?.message,
        });
    }
})();

app.get("/google/oauth", (req, res) => {
  const scopes = ["https://www.googleapis.com/auth/calendar"];

  const url = oauth2Client.generateAuthUrl({
    access_type: "offline",   // 🔴 REQUIRED
    prompt: "consent",        // 🔴 REQUIRED (forces refresh token)
    scope: scopes,
  });

  res.redirect(url);
});

app.get("/google/oauth/callback", async (req, res) => {
  try {
    const { code } = req.query;
    const { tokens } = await oauth2Client.getToken(code);

    console.log("🔥 GOOGLE TOKENS:", tokens);

    res.send(`
      <h2>Success!</h2>
      <p>Refresh token logged in server console.</p>
      <p>You can close this window.</p>
    `);
  } catch (err) {
    console.error("OAuth error:", err);
    res.status(500).send("OAuth failed");
  }
});

// POST endpoint for registration
app.post('/register', async (req, res) => {
  // Everyone is a "user". user_type controls student vs tech-client.
  const { name, username, email, phone, password, user_type } = req.body;

  // ✅ Force role
  const role = 'user';

  // ✅ Validate user_type
  const normalizedUserType = user_type ? String(user_type).toLowerCase().trim() : null;
  const allowedUserTypes = new Set(['student', 'client', null]);
  if (!allowedUserTypes.has(normalizedUserType)) {
    return res.status(400).json({ error: "Invalid user_type. Use 'student' or 'client'." });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Check if the username or email already exists
    const existingUser = await client.query(
      'SELECT id FROM users WHERE lower(username) = lower($1) OR lower(email) = lower($2) LIMIT 1',
      [username, email]
    );

    if (existingUser.rowCount > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Username or email already exists' });
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Insert user (✅ role forced to 'user', ✅ store user_type)
    const newUserRes = await client.query(
      `INSERT INTO users (name, username, email, phone, password, role, user_type)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, name, username, email, phone, role, user_type, created_at`,
      [name, username, email, phone || null, hashedPassword, role, normalizedUserType]
    );

    const newUser = newUserRes.rows[0];

    // ✅ If they registered as a STUDENT, ensure there is a linked clients row
    // This is what prevents "Client profile not linked yet" in tutoring portal.
    if (normalizedUserType === 'student') {
      // Try to find existing StemwithLyn client record by email
      const existingClient = await client.query(
        `SELECT id, user_id
           FROM clients
          WHERE category = 'StemwithLyn'
            AND email IS NOT NULL
            AND lower(email) = lower($1)
          ORDER BY id DESC
          LIMIT 1`,
        [email]
      );

      if (existingClient.rowCount > 0) {
        const c = existingClient.rows[0];

        // If already linked to someone else, don't overwrite
        if (c.user_id && Number(c.user_id) !== Number(newUser.id)) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            error: "This email is already linked to another student portal account. Please contact support.",
          });
        }

        await client.query(
          `UPDATE clients
              SET user_id = $1,
                  full_name = COALESCE(full_name, $2),
                  phone = COALESCE(phone, $3)
            WHERE id = $4`,
          [newUser.id, name, phone || null, c.id]
        );
      } else {
        // Create a new client row linked to this user
        await client.query(
          `INSERT INTO clients (full_name, email, phone, category, user_id)
           VALUES ($1, $2, $3, 'StemwithLyn', $4)`,
          [name, email, phone || null, newUser.id]
        );
      }
    }

    await client.query('COMMIT');

    // Send registration email (outside transaction is OK)
    try {
      await sendRegistrationEmail(email, username, name);
      console.log(`Welcome email sent to ${email}`);
    } catch (emailError) {
      console.error('Error sending registration email:', emailError.message);
    }

    return res.status(201).json(newUser);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Error during registration:', error);
    return res.status(500).json({ error: 'Internal server error' });
  } finally {
    client.release();
  }
});


app.post('/login', async (req, res) => {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');

    if (!username || !password) return res.status(400).send('Username and password are required');

    try {
        const result = await pool.query('SELECT * FROM users WHERE lower(username) = lower($1) LIMIT 1', [username]);

        if (result.rowCount === 0) {
            return res.status(404).send('User not found');
        }

        const user = result.rows[0];

        const passwordMatch = await bcrypt.compare(password, user.password);

        if (!passwordMatch) {
            return res.status(401).send('Invalid password');
        }


      return res.status(200).json({
        id: user.id,
        name: user.name,
        username: user.username,
        email: user.email,
        role: user.role,
        portalToken: jwt.sign({ userId: user.id }, portalTokenSecret, { expiresIn: '7d' }),
      });

    } catch (error) {
        console.error('Error during login:', error);
        res.status(500).send('Internal server error');
    }
});

// Forgot Password Route
app.post('/forgot-password', async (req, res) => {
    const { email } = req.body;

    // Check if the email exists in the database
    const user = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    if (user.rows.length === 0) { // Make sure to check if user exists
        return res.status(400).send('Email not found');
    }

    // Generate a unique reset token
    const resetToken = crypto.randomBytes(20).toString('hex'); // Generate a random token (20 bytes)
    const expiration = Date.now() + 3600000; // Token expiration time (1 hour)

    // Save the token and expiration to the database
    await pool.query('UPDATE users SET reset_token = $1, reset_token_expiry = $2 WHERE email = $3', [resetToken, expiration, email]);

    // Generate the reset link
    const frontendUrl = process.env.REACT_APP_API_URL || 'http://localhost:3000'; // Dynamically handle the frontend URL
    const resetLink = `${frontendUrl}/reset-password?token=${resetToken}`;

    // Send the reset email
    sendResetEmail(email, resetLink);

    res.status(200).send('Password reset email sent');
});

// Reset Password Route
app.post('/reset-password', async (req, res) => {
    const { token, newPassword } = req.body;

    // Find the user by the reset token and check expiration
    const user = await pool.query('SELECT * FROM users WHERE reset_token = $1 AND reset_token_expiry > $2', [token, Date.now()]);
    if (user.rows.length === 0) {
        return res.status(400).send('Invalid or expired token');
    }

    // Hash the new password (you should hash the password before storing it)
    const hashedPassword = bcrypt.hashSync(newPassword, 10);  // Assuming you use bcrypt for hashing passwords

    // Update the user's password in the database and clear the reset token
    await pool.query('UPDATE users SET password = $1, reset_token = NULL, reset_token_expiry = NULL WHERE email = $2', [hashedPassword, user.rows[0].email]);

    res.status(200).send('Password updated successfully');
});

// Route for getting users
app.get('/users', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM users'); // Adjust the query as necessary
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching users:', error);
        res.status(500).send('Server Error');
    }
});

/* ============================
   CLIENT PORTAL / INVITES
   ============================ */

// ✅ Client Portal Auth Helper
async function requireClientUser(req) {
  try {
    const userIdRaw = req.headers["x-user-id"];
    const usernameRaw = req.headers["x-username"];

    let user = null;

    if (userIdRaw) {
      const id = Number(userIdRaw);
      if (!Number.isFinite(id)) {
        return { ok: false, status: 401, error: "Invalid user id." };
      }

      const u = await pool.query(
        "SELECT id, name, username, email, phone, role FROM users WHERE id = $1 LIMIT 1",
        [id]
      );
      user = u.rows[0] || null;
    } else if (usernameRaw) {
      const u = await pool.query(
        "SELECT id, name, username, email, phone, role FROM users WHERE username = $1 LIMIT 1",
        [String(usernameRaw)]
      );
      user = u.rows[0] || null;
    }

    if (!user) return { ok: false, status: 401, error: "Not authenticated." };

    // ✅ Only block admins
    if (user.role === "admin") {
      return { ok: false, status: 403, error: "Admins do not use the client portal." };
    }

    return { ok: true, user };
  } catch (err) {
    console.error("❌ requireClientUser error:", err);
    return { ok: false, status: 500, error: "Auth error." };
  }
}

// helper: make a username from a name + id fallback
function makeUsernameFromName(fullName, fallbackId) {
  const base = String(fullName || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ".")
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 22);

  return base ? `${base}` : `client_${fallbackId || Date.now()}`;
}

// helper: require a logged-in user from headers (simple, matches your current style)
// Frontend will send: x-user-id and x-username (stored after login)
async function requireLoggedInUser(req) {
  const userId = Number(req.headers["x-user-id"]);
  const username = String(req.headers["x-username"] || "").trim();

  if (!userId || !username) {
    return { ok: false, status: 401, error: "Not logged in." };
  }

  const u = await pool.query(
    "SELECT id, username, email, role, name, phone FROM users WHERE id = $1 AND username = $2 LIMIT 1",
    [userId, username]
  );

  if (u.rowCount === 0) {
    return { ok: false, status: 401, error: "Invalid session." };
  }

  const user = u.rows[0];

  // only you are admin
  if (user.role === "admin") {
    return { ok: false, status: 403, error: "Admins do not use the client portal." };
  }

  return { ok: true, user };
}

/**
 * ADMIN: Invite an existing client to create a portal login
 * POST /admin/clients/:clientId/invite-login
 * body: { }  (optional: { force: true })
 *
 * - Creates a users row with role=client (if missing)
 * - Links clients.user_id
 * - Generates reset_token and emails reset link
 */
app.post("/admin/clients/:clientId/invite-login", async (req, res) => {
  const { clientId } = req.params;
  const force = Boolean(req.body?.force);

  try {
    const cRes = await pool.query(
      "SELECT id, full_name, email, user_id FROM clients WHERE id = $1 LIMIT 1",
      [clientId]
    );

    if (cRes.rowCount === 0) {
      return res.status(404).json({ error: "Client not found." });
    }

    const clientRow = cRes.rows[0];

    if (!clientRow.email) {
      return res.status(400).json({ error: "Client has no email on file." });
    }

    let userId = clientRow.user_id;

    if (!userId || force) {
      // If a user already exists by email, link them
      const existingU = await pool.query(
        "SELECT id FROM users WHERE lower(email) = lower($1) LIMIT 1",
        [clientRow.email]
      );

      if (existingU.rowCount > 0) {
        userId = existingU.rows[0].id;
        await pool.query("UPDATE clients SET user_id = $1 WHERE id = $2", [
          userId,
          clientRow.id,
        ]);
      } else {
        // Create new user
        const tempPassword = crypto.randomBytes(12).toString("hex");
        const hashed = await bcrypt.hash(tempPassword, 10);

        const base = makeUsernameInitialLast(clientRow.full_name) || `client${clientRow.id}`;
        const usernameToCreate = await ensureUniqueUsername(base);

        const newU = await pool.query(
          `INSERT INTO users (name, username, email, phone, password, role)
           VALUES ($1,$2,$3,$4,$5,'client')
           RETURNING id`,
          [clientRow.full_name, usernameToCreate, clientRow.email, null, hashed]
        );

        userId = newU.rows[0].id;

        await pool.query("UPDATE clients SET user_id = $1 WHERE id = $2", [
          userId,
          clientRow.id,
        ]);
      }
    }

    // Fetch username (now guaranteed correct)
    const uRes = await pool.query(
      "SELECT username FROM users WHERE id = $1 LIMIT 1",
      [userId]
    );
    const username = uRes.rows[0]?.username || "";

    // Reset token (invite)
    const resetToken = crypto.randomBytes(20).toString("hex");
    const expiration = Date.now() + 1000 * 60 * 60 * 24 * 7; // 7 days

    await pool.query(
      "UPDATE users SET reset_token = $1, reset_token_expiry = $2 WHERE id = $3",
      [resetToken, expiration, userId]
    );

    const frontendUrl =
      process.env.REACT_APP_API_URL ||
      (process.env.NODE_ENV === "production"
        ? "https://stemwithlyn.onrender.com"
        : "http://localhost:3000");

    const resetLink = `${frontendUrl}/reset-password?token=${resetToken}`;

    await sendPortalInviteEmail(clientRow.email, clientRow.full_name, username, resetLink);

    return res.json({
      success: true,
      message: "Invite sent.",
      clientId: clientRow.id,
      username,
      email: clientRow.email,
    });
  } catch (err) {
    console.error("❌ invite-login error:", err);
    return res.status(500).json({ error: "Failed to send invite." });
  }
});



/**
 * CLIENT: Get my client profile
 * GET /client/me
 */
/**
 * CLIENT: Get my client profile
 * GET /client/me
 */
app.get("/client/me", async (req, res) => {
  try {
    const auth = await requireClientUser(req); // your helper
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

    const { user } = auth;

    // 1) Try linked by user_id
    let cRes = await pool.query(
      `SELECT id, full_name, email, phone, category, user_id
         FROM clients
        WHERE user_id = $1
        LIMIT 1`,
      [user.id]
    );

    // 2) Try match by email (case-insensitive)
    if (cRes.rowCount === 0 && user.email) {
      const match = await pool.query(
        `SELECT id, full_name, email, phone, category, user_id
           FROM clients
          WHERE email IS NOT NULL
            AND lower(email) = lower($1)
          ORDER BY id DESC
          LIMIT 1`,
        [user.email]
      );

      if (match.rowCount > 0) {
        const row = match.rows[0];

        // already linked to someone else?
        if (row.user_id && Number(row.user_id) !== Number(user.id)) {
          return res.status(409).json({
            error: "This email is already linked to another portal account. Please contact support.",
          });
        }

        // link it
        await pool.query(`UPDATE clients SET user_id = $1 WHERE id = $2`, [user.id, row.id]);

        cRes = await pool.query(
          `SELECT id, full_name, email, phone, category, user_id
             FROM clients
            WHERE user_id = $1
            LIMIT 1`,
          [user.id]
        );
      }
    }

    // 3) Still nothing? AUTO-CREATE the client profile from the user record
    if (cRes.rowCount === 0) {
      const created = await pool.query(
        `INSERT INTO clients (full_name, email, phone, category, user_id)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, full_name, email, phone, category, user_id`,
        [
          user.name || user.username || "Client",
          user.email || null,
          user.phone || null,
          "StemwithLyn",
          user.id,
        ]
      );

      cRes = { rowCount: 1, rows: [created.rows[0]] };
    }

    return res.json({
      user: { id: user.id, name: user.name, username: user.username, email: user.email, role: user.role },
      client: cRes.rows[0],
    });
  } catch (err) {
    console.error("❌ /client/me error:", err);
    return res.status(500).json({ error: "Failed to load client profile." });
  }
});

app.post("/admin/clients/:clientId/create-login", async (req, res) => {
  const { clientId } = req.params;

  const db = await pool.connect();
  try {
    await db.query("BEGIN");

    const cRes = await db.query(
      `SELECT id, full_name, email, phone, user_id
         FROM clients
        WHERE id = $1
        LIMIT 1`,
      [clientId]
    );

    if (cRes.rowCount === 0) {
      await db.query("ROLLBACK");
      return res.status(404).json({ error: "Client not found." });
    }

    const c = cRes.rows[0];

    if (!c.email) {
      await db.query("ROLLBACK");
      return res.status(400).json({ error: "Client must have an email to create a login." });
    }

    let userRow = null;
    let createdNewUser = false;

    if (c.user_id) {
      const u = await db.query(
        `SELECT id, username, email, role, name
           FROM users
          WHERE id = $1
          LIMIT 1`,
        [c.user_id]
      );
      if (u.rowCount > 0) userRow = u.rows[0];
    }

    if (!userRow) {
      const existingUser = await db.query(
        `SELECT id, username, email, role
           FROM users
          WHERE lower(email) = lower($1)
          LIMIT 1`,
        [c.email]
      );

      if (existingUser.rowCount > 0) {
        userRow = existingUser.rows[0];

        if (userRow.role === "admin") {
          await db.query("ROLLBACK");
          return res.status(409).json({ error: "That email belongs to an admin account." });
        }

        await db.query(`UPDATE clients SET user_id = $1 WHERE id = $2`, [userRow.id, c.id]);
      } else {
        // ✅ Create new user with first initial + last name
        const base = makeUsernameInitialLast(c.full_name) || String(c.email).split("@")[0].slice(0, 12);
        const username = await ensureUniqueUsername(base);

        const tempPassword = Math.random().toString(36).slice(-10) + "A1!";
        const hashed = await bcrypt.hash(tempPassword, 10);

        const uRes = await db.query(
          `INSERT INTO users (name, username, email, phone, password, role)
           VALUES ($1, $2, $3, $4, $5, 'client')
           RETURNING id, username, email, role`,
          [c.full_name, username, c.email, c.phone || null, hashed]
        );

        userRow = uRes.rows[0];
        createdNewUser = true;

        await db.query(`UPDATE clients SET user_id = $1 WHERE id = $2`, [userRow.id, c.id]);
      }
    }

    const resetToken = crypto.randomBytes(20).toString("hex");
    const expiration = Date.now() + 1000 * 60 * 60 * 24 * 7;

    await db.query(
      "UPDATE users SET reset_token = $1, reset_token_expiry = $2 WHERE id = $3",
      [resetToken, expiration, userRow.id]
    );

    await db.query("COMMIT");

    const frontendUrl =
      process.env.REACT_APP_API_URL ||
      (process.env.NODE_ENV === "production"
        ? "https://stemwithlyn.onrender.com"
        : "http://localhost:3000");

    const resetLink = `${frontendUrl}/reset-password?token=${resetToken}`;

    await sendPortalInviteEmail(c.email, c.full_name, userRow.username, resetLink);

    return res.json({
      success: true,
      createdNewUser,
      user: userRow,
    });
  } catch (err) {
    await db.query("ROLLBACK");
    console.error("❌ create-login error:", err);
    return res.status(500).json({ error: "Failed to create login." });
  } finally {
    db.release();
  }
});



/**
 * CLIENT: My appointments (history + upcoming)
 * GET /client/appointments
 */
app.get("/client/appointments", async (req, res) => {
  try {
    const auth = await requireClientUser(req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
    const { user } = auth;

    const cRes = await pool.query("SELECT id FROM clients WHERE user_id = $1 LIMIT 1", [user.id]);
    if (cRes.rowCount === 0) return res.status(404).json({ error: "Client not linked." });

    const clientId = cRes.rows[0].id;

    const appts = await pool.query(
      `SELECT a.*
       FROM appointments a
       WHERE a.client_id = $1
       ORDER BY a.date DESC, a.time DESC`,
      [clientId]
    );

    return res.json(appts.rows);
  } catch (err) {
    console.error("❌ /client/appointments error:", err);
    return res.status(500).json({ error: "Failed to load appointments." });
  }
});

/**
 * POST /client/appointments/:id/cancel
 */
// Client cancellation retains the appointment outcome and removes the calendar event.
app.post("/client/appointments/:id/cancel", async (req, res) => {
  const { id } = req.params;

  try {
    const auth = await requireClientUser(req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
    // 1) Load appointment (need google_event_id)
    const apptRes = await pool.query(
      `SELECT *
         FROM appointments
        WHERE id = $1
        LIMIT 1`,
      [id]
    );

    if (apptRes.rowCount === 0) {
      return res.status(404).json({ error: "Appointment not found" });
    }

    const appt = apptRes.rows[0];
    const owner = await pool.query('SELECT id FROM clients WHERE id = $1 AND user_id = $2', [appt.client_id, auth.user.id]);
    if (!owner.rowCount) return res.status(403).json({ error: 'This appointment belongs to another client.' });
    if (['cancelled', 'no_show'].includes(appt.status)) return res.json({ success: true, status: appt.status });
    const cancelledStatus = cancellationStatus(appt);
    if (appt.paid && packageDetails(appt.title)) await loadPackagePurchases(pool, appt.client_id);

    // 2) Increment client cancel count
    // (If your column name differs, change it here)
    try {
      await pool.query(
        `UPDATE appointments
            SET client_cancel_count = COALESCE(client_cancel_count, 0) + 1
          WHERE id = $1`,
        [id]
      );
    } catch (e) {
      console.error("⚠️ Could not increment client_cancel_count:", e?.message || e);
      // do not block cancellation
    }

    // 3) Remove the calendar event while retaining a retry reference if it fails.
    let calendarRemoved = false;
    try {
      await deleteGoogleCalendarEvent(appt);
      calendarRemoved = true;
    } catch (e) {
      console.error("❌ Google calendar delete failed (client cancel):", e?.message || e);
      // do not block cancellation
    }

    // 4) Retain the canceled appointment and payment record
    await pool.query(`UPDATE appointments SET status = $4, status_updated_at = now(), google_event_id = CASE WHEN $3 THEN NULL ELSE google_event_id END,
      status_history = status_history || jsonb_build_array(jsonb_build_object('from', status, 'to', $4::text, 'at', now(), 'userId', $2::int))
      WHERE id = $1`, [id, auth.user.id, calendarRemoved, cancelledStatus]);

    return res.json({ success: true, status: cancelledStatus });
  } catch (error) {
    console.error("❌ Error cancelling appointment:", error);
    return res.status(500).json({ error: "Failed to cancel appointment." });
  }
});


/**
 * CLIENT: Reschedule appointment (only once)
 * POST /client/appointments/:id/reschedule
 * body: { date, time, end_time }
 */
app.post("/client/appointments/:id/reschedule", async (req, res) => {
  try {
    const auth = await requireClientUser(req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
    const { user } = auth;

    const cRes = await pool.query("SELECT id, full_name, email FROM clients WHERE user_id = $1 LIMIT 1", [user.id]);
    if (cRes.rowCount === 0) return res.status(404).json({ error: "Client not linked." });
    const client = cRes.rows[0];

    const { id } = req.params;
    const { date, time, end_time } = req.body || {};

    if (!date || !time) return res.status(400).json({ error: "date and time are required." });
    if (date <= getBusinessDateKey()) {
      return res.status(400).json({ error: "Same-day rescheduling is unavailable. Please choose tomorrow or a later date." });
    }

    const apptRes = await pool.query(
      `SELECT * FROM appointments WHERE id = $1 AND client_id = $2 LIMIT 1`,
      [id, client.id]
    );
    if (apptRes.rowCount === 0) return res.status(404).json({ error: "Appointment not found." });

    const appt = apptRes.rows[0];
    if (isAdminOnlyService(appt.title)) return res.status(403).json({ error: adminOnlyBookingError });
    if ((appt.client_reschedule_count || 0) >= 1) {
      return res.status(403).json({ error: "Reschedule limit reached. Please contact us." });
    }

    const normalizeTime = (t) => {
      const s = String(t);
      if (s.length === 5) return `${s}:00`;
      return s;
    };

    const newTime = normalizeTime(time);
    const duration = appt.end_time && timeToMinutes(appt.end_time) > timeToMinutes(appt.time)
      ? timeToMinutes(appt.end_time) - timeToMinutes(appt.time) : serviceDuration(appt.title);
    const newEnd = minutesToTime(timeToMinutes(newTime) + duration);
    const weekday = new Date(`${date}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long' });
    const availability = await pool.query(
      `SELECT * FROM weekly_availability WHERE lower(weekday) = lower($1) AND lower(appointment_type) = ANY($2::text[])`,
      [weekday, serviceTitlesForAvailability(appt.title)]
    );
    if (!expandAvailability(availability.rows, duration).some((slot) => slot.start_time.slice(0, 5) === newTime.slice(0, 5))) {
      return res.status(409).json({ error: 'This time is no longer available. Please choose another time.' });
    }

    const blockRows = await pool.query(
      `SELECT time_slot, label FROM schedule_blocks WHERE date = $1`,
      [date]
    );
    const requestedStart = timeToMinutes(newTime);
    const requestedEnd = newEnd ? timeToMinutes(newEnd) : requestedStart + 30;
    const overlapsBlock = blockRows.rows.some((block) => {
      const blockStart = timeToMinutes(extractBlockedStartTime(block.time_slot));
      const durationHours = Number(String(block.label || '').match(/\(([\d.]+)\s*hours?\)/i)?.[1]) || 1;
      return requestedStart < blockStart + (durationHours * 60) && requestedEnd > blockStart;
    });
    if (overlapsBlock) return res.status(409).json({ error: "That time overlaps a blocked period." });

    // prevent conflicts
    const conflict = await pool.query(
      `SELECT id FROM appointments WHERE status NOT IN ('cancelled', 'not_completed', 'no_show', 'reschedule_needed') AND date = $1 AND time < $4::time AND COALESCE(end_time, time + interval '30 minutes') > $2::time AND id <> $3 LIMIT 1`,
      [date, newTime, id, newEnd]
    );
    if (conflict.rowCount > 0) return res.status(409).json({ error: "That time slot is already booked." });

    await pool.query(
      `UPDATE appointments
       SET date = $1, time = $2, end_time = $3, status = 'rescheduled', status_updated_at = now(), status_history = status_history || jsonb_build_array(jsonb_build_object('from', status, 'to', 'rescheduled', 'at', now(), 'oldDate', date, 'oldTime', time)), client_reschedule_count = COALESCE(client_reschedule_count, 0) + 1
       WHERE id = $4
       RETURNING *`,
      [date, newTime, newEnd, id]
    );

    // send reschedule email
    await sendTutoringRescheduleEmail({
      title: appt.title,
      email: client.email,
      full_name: client.full_name,
      old_date: appt.date,
      old_time: appt.time,
      new_date: date,
      new_time: newTime,
      end_time: newEnd,
      description: appt.description,
    });

    return res.json({ success: true, message: "Appointment rescheduled." });
  } catch (err) {
    console.error("❌ reschedule error:", err);
    return res.status(500).json({ error: "Failed to reschedule appointment." });
  }
});

// POST route for creating a task
app.post('/tasks', async (req, res) => {
    const { text, priority, dueDate, category } = req.body;

    try {
        const result = await pool.query(
            'INSERT INTO tasks (text, priority, due_date, category) VALUES ($1, $2, $3, $4) RETURNING *',
            [text, priority, dueDate, category]
        );

        const newTask = result.rows[0];
        console.log("✅ New Task Created:", newTask); // Debugging

        // Send an immediate notification to the assigned user
        await notifyNewTask(newTask);

        res.status(201).json(newTask);
    } catch (error) {
        console.error('Error adding task:', error);
        res.status(500).json({ error: 'Failed to add task' });
    }
});


const users = {
    "Lyn": { phone: "3059655863", carrier: "att" }
};

async function notifyNewTask(task) {
    console.log("🔍 Full Task Object:", task); // Debugging - Ensure task data is correct

    try {
        if (!task || !task.category || !task.due_date) {
            console.error("❌ Missing task fields:", task);
            return;
        }

        const user = users[task.category]; // Get the assigned user

        if (user) {
            // Convert `due_date` from UTC to `America/New_York`
            const formattedDueDate = moment.utc(task.due_date).tz('America/New_York').format('YYYY-MM-DD hh:mm A');

            // Pass correct task values to sendTaskTextMessage
            await sendTaskTextMessage({ 
                phone: user.phone, 
                carrier: user.carrier, 
                task: task.text, 
                due_date: formattedDueDate
            });

            console.log(`📩 New task notification sent to ${task.category} for task: ${task.text}`);
        } else {
            console.log(`⚠️ No user found for category: ${task.category}`);
        }
    } catch (error) {
        console.error('❌ Error sending new task notification:', error);
    }
}

// Function to check for upcoming tasks and send reminders
async function checkAndSendTaskReminders() {
    try {
        const now = new Date();
        const today = now.toISOString().split('T')[0]; // Format as YYYY-MM-DD
        const tomorrow = new Date(now);
        tomorrow.setDate(now.getDate() + 1);
        const formattedTomorrow = tomorrow.toISOString().split('T')[0];

        // Query tasks that are due today, tomorrow, OR overdue but not completed
        const tasksResult = await pool.query(
            `SELECT * FROM tasks 
             WHERE (due_date <= $1 OR due_date = $2) 
             AND completed = false`,
            [today, formattedTomorrow]
        );       

        for (const task of tasksResult.rows) {
            const user = users[task.category];

            if (user) {
                // Convert `due_date` to local time and format properly
                const formattedDueDate = moment.utc(task.due_date).tz('America/New_York').format('YYYY-MM-DD hh:mm A');

                // Customize message for overdue tasks
                const isOverdue = new Date(task.due_date) < now;
                const message = isOverdue
                    ? `⏳ Overdue Task Reminder: "${task.text}" was due on ${formattedDueDate}. Please complete it as soon as possible!`
                    : `🔔 Task Reminder: "${task.text}" is due on ${formattedDueDate}.`;

                await sendTextMessage({ phone: user.phone, carrier: user.carrier, message });

                console.log(`Reminder sent to ${task.category} for task: ${task.text} (Due: ${formattedDueDate})`);
            }
        }
    } catch (error) {
        console.error('Error sending task reminders:', error);
    }
}

/* Schedule the function to run every day at 8 AM
cron.schedule('0 9 * * *', () => {
    console.log('Checking and sending task reminders...');
    checkAndSendTaskReminders();
}, {
    timezone: "America/New_York"
});

cron.schedule('0 8 * * *', async () => {
    console.log('⏰ Running daily appointment reminder check...');

    const tomorrow = moment().tz('America/New_York').add(1, 'day').format('YYYY-MM-DD');

    try {
        const result = await pool.query(`
            SELECT a.*, c.full_name, c.email
            FROM appointments a
            JOIN clients c ON a.client_id = c.id
            WHERE a.date = $1 AND a.status NOT IN ('cancelled', 'not_completed', 'no_show', 'reschedule_needed')
        `, [tomorrow]);

        for (const appt of result.rows) {
            if (appt.email) {
                await sendAppointmentReminderEmail({
                    email: appt.email,
                    full_name: appt.full_name,
                    date: appt.date,
                    time: appt.time,
                    title: appt.title
                });
            }
        }

        console.log(`✅ Sent ${result.rows.length} appointment reminders for ${tomorrow}`);
    } catch (error) {
        console.error('❌ Error sending appointment reminders:', error.message);
    }
}, {
    timezone: "America/New_York"
});
*/

// // PATCH endpoint to update task completion status
app.patch('/tasks/:id', async (req, res) => {
    const { id } = req.params;  // Extract the task ID from the URL
    const { completed } = req.body;  // Get the completed status from the request body

    try {
        // Update the task's completion status
        const query = 'UPDATE tasks SET completed = $1 WHERE id = $2 RETURNING *';
        const values = [completed, id];
        const result = await pool.query(query, values);  // Execute the query

        if (result.rowCount === 0) {
            // Task not found
            return res.status(404).json({ error: 'Task not found' });
        }

        // Return the updated task
        res.json(result.rows[0]);
    } catch (error) {
        console.error('Error updating task:', error.message);
        res.status(500).json({ error: 'Failed to update task' });
    }
});

app.get('/tasks', async (req, res) => {
    try {
        const result = await pool.query(`SELECT * FROM tasks`);
const tasks = result.rows.map(task => ({
    ...task,
    due_date: task.due_date 
        ? new Date(task.due_date).toLocaleDateString("en-US", { timeZone: "America/New_York" }) 
        : null
}));

console.log("📅 Sending Adjusted Tasks:", tasks);
res.json(tasks);

    } catch (error) {
        console.error('Error fetching tasks:', error);
        res.status(500).json({ error: 'Failed to fetch tasks' });
    }
});

// PUT endpoint to update task completion
app.put('/tasks/:id', async (req, res) => {
    const { id } = req.params;
    const { completed } = req.body;  // Status of task completion (true/false)

    try {
        const query = 'UPDATE tasks SET completed = $1 WHERE id = $2 RETURNING *';
        const values = [completed, id];
        const result = await pool.query(query, values);

        if (result.rowCount === 0) {
            return res.status(404).json({ error: 'Task not found' });
        }

        const updatedTask = result.rows[0];
        res.json(updatedTask);
    } catch (error) {
        console.error('Error updating task:', error.message);
        res.status(500).json({ error: 'Failed to update task' });
    }
});

// DELETE endpoint to delete a task
app.delete('/tasks/:id', async (req, res) => {
    const { id } = req.params;  // Get the task ID from the request parameters
    console.log('Attempting to delete task with ID:', id);  // Log the ID for debugging

    try {
        // Query to delete the task
        const result = await pool.query('DELETE FROM tasks WHERE id = $1 RETURNING *', [id]);

        if (result.rowCount === 0) {
            // If no rows were deleted, return 404
            return res.status(404).json({ error: 'Task not found' });
        }

        // Return a success message
        res.status(200).json({ message: 'Task deleted successfully' });
    } catch (error) {
        console.error('Error deleting task:', error);
        res.status(500).json({ error: 'Failed to delete task' });
    }
});

// Save blocked times to the database
app.post("/api/schedule/block", async (req, res) => {
    if (Array.isArray(req.body?.blockedTimes) && req.body.blockedTimes.length > 0) {
        const entries = req.body.blockedTimes;
        if (entries.length > 31 || entries.some(entry => !entry || !/^\d{4}-\d{2}-\d{2}$/.test(entry.date) ||
            typeof entry.timeSlot !== 'string' || !entry.timeSlot.startsWith(`${entry.date}-`) ||
            !/^\d{4}-\d{2}-\d{2}-\d{2}:\d{2}$/.test(entry.timeSlot) ||
            typeof entry.label !== 'string' || !entry.label.trim() || entry.label.length > 200)) {
            return res.status(400).json({ success: false, error: 'Choose a valid range of up to 31 days.' });
        }
        let db;
        try {
            db = await pool.connect();
            await db.query('BEGIN');
            for (const entry of entries) {
                await db.query(`INSERT INTO schedule_blocks (time_slot, label, date) VALUES ($1,$2,$3)
                    ON CONFLICT ON CONSTRAINT unique_block_time DO UPDATE SET label = EXCLUDED.label`,
                    [entry.timeSlot, entry.label.trim(), entry.date]);
            }
            await db.query('COMMIT');
            return res.json({ success: true, blockedTimes: entries });
        } catch (error) {
            if (db) await db.query('ROLLBACK');
            console.error('Block range failed:', error);
            return res.status(500).json({ success: false, error: 'Could not save blocked dates.' });
        } finally { db?.release(); }
    }
    try {
        const { blockedTimes } = req.body;

        if (!Array.isArray(blockedTimes) || blockedTimes.length === 0) {
            return res.status(400).json({ success: false, error: "Invalid blockedTimes format" });
        }

        await pool.query("BEGIN");

        // ✅ Delete only the affected time slots for the given date
        const existingTimeSlots = blockedTimes.map(bt => bt.timeSlot);
        if (existingTimeSlots.length > 0) {
            await pool.query(`DELETE FROM schedule_blocks WHERE time_slot = ANY($1) AND date = $2`, [existingTimeSlots, blockedTimes[0].date]);
        }

        // ✅ Insert new blocked times with date
        const query = `
        INSERT INTO schedule_blocks (time_slot, label, date) 
        VALUES ($1, $2, $3) 
        ON CONFLICT ON CONSTRAINT unique_block_time 
        DO UPDATE SET label = EXCLUDED.label
        `;

    
    for (const entry of blockedTimes) {
        if (!entry.timeSlot || !entry.label || !entry.date) continue; // Skip invalid entries
    
        // ✅ Convert `HH:MM:SS` to `YYYY-MM-DD-HH`
        let formattedTimeSlot = entry.timeSlot.trim();
        
        if (formattedTimeSlot.match(/^\d{2}:\d{2}:\d{2}$/)) {
            formattedTimeSlot = `${entry.date}-${formattedTimeSlot.split(":")[0]}`;
        }
    
        await pool.query(query, [formattedTimeSlot, entry.label, entry.date]);
    }
    

        await pool.query("COMMIT");
        res.json({ success: true, blockedTimes });
    } catch (error) {
        await pool.query("ROLLBACK");
        console.error("❌ Error saving blocked times:", error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// Fetch blocked times from the database
app.get('/api/schedule/block', async (req, res) => {
    try {
        const { date } = req.query;
        let result;

        if (date) {
            result = await pool.query(
                `SELECT time_slot, label, date FROM schedule_blocks WHERE date = $1 ORDER BY time_slot`, [date]
            );
        } else {
            result = await pool.query(
                `SELECT time_slot, label, date FROM schedule_blocks ORDER BY date, time_slot`
            );
        }

        const blockedTimes = result.rows.map(row => ({
            timeSlot: row.time_slot.trim(),
            label: row.label ? row.label.trim() : "Blocked",
            date: row.date
        }));

        return res.json({ blockedTimes });

    } catch (error) {
        console.error("❌ Error fetching blocked times:", error);
        return res.status(500).json({ error: "Failed to fetch blocked times." });
    }
});

app.delete('/api/schedule/block', async (req, res) => {
    try {
        const { timeSlot, date } = req.body;

        if (!timeSlot || !date) {
            return res.status(400).json({ error: "Both timeSlot and date are required for deletion." });
        }

        console.log(`🗑️ Deleting blocked time: ${timeSlot} on ${date}`);

        const result = await pool.query(
            `DELETE FROM schedule_blocks WHERE time_slot = $1 AND date = $2 RETURNING *`,
            [timeSlot, date]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({ error: "Blocked time not found." });
        }

        console.log(`✅ Blocked time deleted: ${timeSlot} on ${date}`);
        res.json({ success: true });

    } catch (error) {
        console.error("❌ Error deleting blocked time:", error);
        res.status(500).json({ error: "Failed to delete blocked time." });
    }
});

// POST /api/tutoring-intake
// POST /api/tutoring-intake  ✅ (FULL paste-in)
app.post('/api/tutoring-intake', async (req, res) => {
  try {
    const {
      fullName,
      email,
      phone,
      haveBooked,
      whyHelp,
      learnDisable,
      whatDisable,
      age,
      grade,
      subject,
      mathSubject,
      scienceSubject,
      currentGrade,
      additionalDetails
    } = req.body;

    // -----------------------------
    // REQUIRED VALIDATION (DB-SAFE)
    // -----------------------------
    if (!haveBooked) {
      return res.status(400).json({ error: 'haveBooked is required.' });
    }

    // Only enforce full intake if NEW client
    if (haveBooked === 'no') {
      if (!fullName || !email || !phone) {
        return res.status(400).json({
          error: 'Full name, email, and phone are required.'
        });
      }

      if (!whyHelp || !String(whyHelp).trim()) {
        return res.status(400).json({
          error: 'whyHelp is required.'
        });
      }

      if (!age || !grade || !subject || !currentGrade) {
        return res.status(400).json({
          error: 'Age, grade, subject, and current grade are required.'
        });
      }

      if (learnDisable === 'yes' && !whatDisable) {
        return res.status(400).json({
          error: 'Disability details are required.'
        });
      }
    }

    // -----------------------------
    // INSERT
    // -----------------------------
    const insertQuery = `
      INSERT INTO tutoring_intake_forms (
        full_name,
        email,
        phone,
        why_help,
        learn_disability,
        what_disability,
        age,
        grade,
        subject,
        math_subject,
        science_subject,
        current_grade,
        additional_details,
        have_booked
      )
      VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14
      )
      RETURNING id;
    `;

    const values = [
      fullName || null,
      email || null,
      phone || null,

      // 🔒 NEVER NULL — DB requires this
      String(whyHelp || '').trim(),

      learnDisable || null,
      whatDisable || null,
      age || null,
      grade || null,
      subject || null,
      mathSubject || null,
      scienceSubject || null,
      currentGrade || null,
      additionalDetails || null,
      haveBooked
    ];

    const result = await pool.query(insertQuery, values);

    // ✅ SEND EMAIL (non-blocking to user success)
    try {
      await sendTutoringIntakeEmail({
        fullName,
        email,
        phone,
        haveBooked,
        whyHelp,
        learnDisable,
        whatDisable,
        age,
        grade,
        subject,
        mathSubject,
        scienceSubject,
        currentGrade,
        paymentMethod: "N/A", // email template expects it; safe placeholder
        additionalDetails
      });
      console.log("📧 Tutoring intake email queued/sent.");
    } catch (e) {
      console.error("❌ sendTutoringIntakeEmail failed:", e?.message || e);
      // don't fail the request if email fails
    }

    return res.status(201).json({
      success: true,
      intakeId: result.rows[0].id
    });

  } catch (error) {
    console.error('❌ Error saving tutoring intake form submission:', error);
    return res.status(500).json({
      error: 'Failed to save tutoring intake form.'
    });
  }
});


app.post('/api/tech-intake', async (req, res) => {
    const {
        fullName,
        email,
        phone,
        helpType,
        platform,
        experienceLevel,
        deadline,
        paymentMethod,
        additionalDetails,
        haveBooked
    } = req.body;

    const insertQuery = `
        INSERT INTO tech_intake_forms (
            full_name,
            email,
            phone,
            help_type,
            platform,
            experience_level,
            deadline,
            payment_method,
            additional_details,
            have_booked
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    `;

    try {
        await pool.query(insertQuery, [
            fullName,
            email,
            phone,
            helpType,
            platform,
            experienceLevel,
            deadline || null,
            paymentMethod || 'Not provided',
            additionalDetails || null,
            haveBooked === 'yes'
        ]);

        res.status(201).json({ message: 'Tech intake form submitted successfully' });
    } catch (error) {
        console.error('❌ Error saving tech intake form:', error);
        res.status(500).json({ error: 'Failed to save tech intake form' });
    }
});

app.post('/api/clients', async (req, res) => {
  let { full_name, email, phone, payment_method, category } = req.body || {};

  // Required
  if (!full_name || !String(full_name).trim()) {
    return res.status(400).json({ error: 'Full name is required' });
  }

  // Normalize
  full_name = String(full_name).trim();
  email = (email ?? '').toString().trim().toLowerCase();
  if (email === '') email = null; // empty string -> NULL
  phone = (phone ?? '').toString().trim() || null;
  payment_method = (payment_method ?? '').toString().trim() || null;
  category = (category ?? 'StemwithLyn').toString().trim() || 'StemwithLyn';

  // Categories that may share emails (multiple kids per parent)
  const TUTORING_CATEGORIES = new Set(['StemwithLyn', 'Club Z', 'United Mentors', 'Above & beyond Learning']);
  const isTutoring = email && TUTORING_CATEGORIES.has(category);

  try {
    if (!email) {
      // No email, just insert (cannot dedupe without email)
      const ins = await pool.query(
        `INSERT INTO clients (full_name, email, phone, payment_method, category)
         VALUES ($1, NULL, $2, $3, $4)
         RETURNING id, full_name, email, phone, payment_method, category`,
        [full_name, phone, payment_method, category]
      );
      return res.status(201).json(ins.rows[0]);
    }

    if (isTutoring) {
      // Tutoring portal: allow duplicate emails, but prevent exact duplicate person
      // Relies on the unique index: uniq_clients_email_name_tutor
      const upsertTutoring = await pool.query(
        `
        INSERT INTO clients (full_name, email, phone, category)
        VALUES ($1, $2, $3, $4)
        RETURNING id, full_name, email, phone, category
        `,
        [full_name, email, phone, category]
      );
      return res.status(201).json(upsertTutoring.rows[0]);
    } else {
      // Non-tutoring: email must be unique → upsert by email
      const upsertNonTutoring = await pool.query(
        `
        INSERT INTO clients (full_name, email, phone, category)
        VALUES ($1, $2, $3, $4)
        RETURNING id, full_name, email, phone, category
        `,
        [full_name, email, phone, category]
      );
      return res.status(201).json(upsertNonTutoring.rows[0]);
    }
  } catch (err) {
    console.error('❌ Error adding/updating client:', err);
    return res.status(500).json({
      error: 'Failed to add client',
      details: err?.detail || err?.message || 'Unknown database error'
    });
  }
});

app.get('/api/clients', async (req, res) => {
    try {
        const result = await pool.query(`SELECT c.id, c.full_name, c.email, c.phone, c.category, c.user_id,
          u.username FROM clients c LEFT JOIN users u ON u.id = c.user_id ORDER BY c.id DESC`);
        res.status(200).json(result.rows);
    } catch (error) {
        console.error('Error fetching clients:', error);
        res.status(500).json({ error: 'Failed to fetch clients' });
    }
});

app.patch('/api/clients/:id', async (req, res) => {
    const { id } = req.params;
    const updates = req.body;

    let updateQuery = "UPDATE clients SET ";
    const values = [];
    let counter = 1;

    for (const key in updates) {
        updateQuery += `${key} = $${counter}, `;
        values.push(updates[key]);
        counter++;
    }

    updateQuery = updateQuery.slice(0, -2); // Remove trailing comma
    updateQuery += ` WHERE id = $${counter} RETURNING *`;
    values.push(id);

    try {
        const result = await pool.query(updateQuery, values);
        if (result.rowCount === 0) {
            return res.status(404).json({ error: 'Client not found' });
        }
        res.status(200).json(result.rows[0]);
    } catch (error) {
        console.error('Error updating client:', error);
        res.status(500).json({ error: 'Failed to update client' });
    }
});

app.delete('/api/clients/:id', async (req, res) => {
    const { id } = req.params;

    try {
        const result = await pool.query(
            'DELETE FROM clients WHERE id = $1 RETURNING *',
            [id]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({ error: 'Client not found' });
        }

        res.status(200).json({ message: 'Client deleted successfully' });
    } catch (error) {
        console.error('Error deleting client:', error);
        res.status(500).json({ error: 'Failed to delete client' });
    }
});


app.post("/api/send-campaign", async (req, res) => {
    try {
        if (!(await isSignedAdmin(req))) return res.sendStatus(403);
        const { subject, message, sendTo } = req.body || {};
        if (typeof subject !== 'string' || !subject.trim() || typeof message !== 'string' || !message.trim() ||
            !['clients', 'both'].includes(sendTo)) {
            return res.status(400).json({ error: 'Subject, message, and a supported recipient type are required.' });
        }
        const recipients = (await campaignPreferences.listRecipients()).filter(client => client.email);
        const footer = '\n\nTo manage email offers, sign in at https://stemwithlyn.com/client-portal and open Campaign preferences.';
        if (recipients.length) await sendEmailCampaign(recipients, subject, message + footer);
        res.status(200).json({ message: "Campaign processed", recipientCount: recipients.length });
    } catch (error) {
        console.error("❌ Error sending campaign:", error);
        res.status(500).json({ error: "Failed to send campaign" });
    }
});

// GET endpoint to fetch all intake forms
app.get('/api/tutoring-intake', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM tutoring_intake_forms ORDER BY created_at DESC');
        res.json(result.rows);
    } catch (error) {
        console.error('Error fetching tutroing intake forms:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
});

app.delete('/api/tutoring-intake/:id', async (req, res) => {
    try {
        const { id } = req.params;
        // Logic to delete the form from your database
        const result = await pool.query('DELETE FROM tutoring_intake_forms WHERE id = $1', [id]);

        if (result.rowCount > 0) {
            res.status(200).send('Form deleted successfully');
        } else {
            res.status(404).send('Form not found');
        }
    } catch (error) {
        console.error('Error deleting form:', error);
        res.status(500).send('Failed to delete form');
    }
});

const client = new Client({
    accessToken: process.env.SQUARE_ACCESS_TOKEN, // Use the token from environment variables
    environment: process.env.NODE_ENV === 'production' ? 'production' : 'sandbox',
});

const checkoutApi = client.checkoutApi;
const squareCheckoutIncome = createSquareCheckoutIncome(pool, client);


app.post('/api/finalize-payment-and-book', async (req, res) => {
  const {
    transactionId,
    appointmentData
  } = req.body;

  if (isAdminOnlyService(appointmentData?.title)) return res.status(403).json({ error: adminOnlyBookingError });

  if (!transactionId) {
    return res.status(400).json({ error: 'Missing Square transactionId.' });
  }

  try {
    // 1️⃣ Verify payment with Square
    const paymentResp = await client.paymentsApi.getPayment(transactionId);
    const payment = paymentResp?.result?.payment;

    if (!payment || payment.status !== 'COMPLETED') {
      return res.status(400).json({ error: 'Payment not completed.' });
    }

    const amountPaid =
      Number(payment.amountMoney.amount) / 100;

    // 2️⃣ Extract appointment info
    const {
      title,
      client_name,
      client_email,
      client_phone,
      date,
      time,
      end_time,
      description
    } = appointmentData;

    if (!title || !client_name || !client_email || !date || !time) {
      return res.status(400).json({ error: 'Incomplete appointment data.' });
    }

    const formattedTime =
      time.length === 5 ? `${time}:00` : time;
    const formattedEndTime =
      end_time?.length === 5 ? `${end_time}:00` : (end_time || formattedTime);

    // 3️⃣ Availability safety check
    const booked = await pool.query(
      `SELECT 1 FROM appointments WHERE status NOT IN ('cancelled', 'not_completed', 'no_show', 'reschedule_needed') AND date=$1 AND time=$2`,
      [date, formattedTime]
    );
    if (booked.rowCount > 0) {
      return res.status(409).json({ error: 'Time slot already booked.' });
    }

    await pool.query('BEGIN');

    // 4️⃣ Upsert client
    const clientRes = await pool.query(
      `SELECT id FROM clients WHERE email=$1`,
      [client_email]
    );

    let clientId;
    if (clientRes.rowCount === 0) {
      const insertClient = await pool.query(
        `INSERT INTO clients (full_name, email, phone, payment_method)
         VALUES ($1,$2,$3,'Square')
         RETURNING id`,
        [client_name, client_email, client_phone || '']
      );
      clientId = insertClient.rows[0].id;
    } else {
      clientId = clientRes.rows[0].id;
    }

    // 5️⃣ Create appointment (PAID)
    const apptRes = await pool.query(
      `INSERT INTO appointments
        (title, client_id, date, time, end_time, description, price, paid)
       VALUES ($1,$2,$3,$4,$5,$6,$7,true)
       RETURNING *`,
      [title, clientId, date, formattedTime, formattedEndTime, description || '', amountPaid]
    );

    // 6️⃣ Insert profit
    await pool.query(
      `INSERT INTO profits
        (category, description, amount, type, processor, processor_txn_id)
       VALUES
        ('Income', $1, $2, 'Tutoring Payment', 'Square', $3)`,
      [
        `Square Payment – ${title} (${date} ${formattedTime})`,
        amountPaid,
        transactionId
      ]
    );

    await pool.query('COMMIT');

    return res.json({
      success: true,
      appointment: apptRes.rows[0]
    });

  } catch (err) {
    await pool.query('ROLLBACK');
    console.error('❌ Finalize payment error:', err);
    return res.status(500).json({ error: 'Failed to finalize payment.' });
  }
});

app.post('/api/create-payment-link', async (req, res) => {
  const { email, amount, itemName, appointmentData } = req.body || {};

  if (isAdminOnlyService(itemName) || isAdminOnlyService(appointmentData?.title)) {
    return res.status(403).json({ error: adminOnlyBookingError });
  }

  const baseCents = Math.round(Number(amount) * 100);
  if (!email || !Number.isSafeInteger(baseCents) || baseCents <= 0 || baseCents > 100000000) {
    return res.status(400).json({ error: 'Email and valid amount are required.' });
  }

  try {
    const baseAmount = baseCents / 100;
    const checkoutRef = crypto.randomUUID();
    const processingFee = (baseAmount * 0.029) + 0.30;
    const grossCents = Math.round((baseAmount + processingFee) * 100);

    const frontendBase =
      process.env.NODE_ENV === 'production'
        ? 'https://stemwithlyn.onrender.com'
        : 'http://localhost:3000';

    // ✅ success page reads localStorage; these params are just a bonus for display/debug
    const redirectUrl =
      `${frontendBase}/payment-success?checkoutRef=${checkoutRef}` +
      `&email=${encodeURIComponent(email)}` +
      `&title=${encodeURIComponent(appointmentData?.title || itemName || "Appointment")}` +
      `&amount=${encodeURIComponent(String(baseAmount))}`;

    const response = await checkoutApi.createPaymentLink({
      idempotencyKey: `${Date.now()}-${crypto.randomUUID()}`,
      quickPay: {
        name: itemName || 'Payment for Services',
        description: 'Please complete your payment.',
        priceMoney: {
          amount: grossCents,
          currency: 'USD',
        },
        locationId: process.env.SQUARE_LOCATION_ID,
      },
      checkoutOptions: {
        redirectUrl,
      },
    });

    const { url, orderId } = response?.result?.paymentLink || {};

    if (!url || !orderId) {
      return res.status(500).json({ error: 'Failed to create payment link (missing url).' });
    }

    await squareCheckoutIncome.register(orderId, checkoutRef, appointmentData?.title || itemName || 'Tutoring', baseCents, grossCents);
    return res.status(200).json({ url });
  } catch (error) {
    console.error('❌ Error creating payment link:', error);
    return res.status(500).json({ error: 'Failed to create payment link' });
  }
});

app.post('/api/square/record-checkout-income', async (req, res) => {
  const checkoutRef = req.body?.checkoutRef;
  if (typeof checkoutRef !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(checkoutRef)) {
    return res.status(400).json({ error: 'Missing checkout reference.' });
  }
  try {
    if (!(await squareCheckoutIncome.confirm(checkoutRef))) {
      return res.status(409).json({ error: 'Square has not confirmed this checkout yet.' });
    }
    return res.json({ recorded: true });
  } catch (error) {
    console.error('Square checkout income error:', error.code || error.name);
    return res.status(503).json({ error: 'Could not verify the Square payment.' });
  }
});

app.post('/appointments', async (req, res) => {
  try {
    console.log("✅ Received appointment request:", req.body);

    const {
      title,
      client_id,
      client_name,
      client_email,
      client_phone,
      date,
      time,
      end_time,
      description,
      addons,

      // payment info (do NOT store on appointments table)
      amount_paid,

      // recurrence (admin uses this)
      recurrence = '',
      occurrences = 1,
      weekdays = [],

      // admin flag
      isAdmin: requestedAdmin = false,
      send_notification = false,
    } = req.body;
    const adminOnly = isAdminOnlyService(title);
    const isAdmin = adminOnly ? await isSignedAdmin(req) : requestedAdmin;
    if (adminOnly && !isAdmin) return res.status(403).json({ error: adminOnlyBookingError });
    const shouldNotifyClient = isAdmin ? send_notification === true : true;

    // ----------------------------
    // Validate minimum required fields
    // ----------------------------
    if (!title || !client_email || !client_name || !date || !time) {
      return res.status(400).json({
        error: "Missing required fields: title, client_name, client_email, date, time",
      });
    }

    if (!isAdmin && /\bSCHEDULING\b/i.test(title)) {
      return res.status(403).json({ error: 'Book package sessions through your client portal.' });
    }

    // Public/client bookings require at least one full day's notice.
    // Admin-created appointments remain exempt so staff can manage the calendar.
    if (!isAdmin && date <= getBusinessDateKey()) {
      return res.status(400).json({
        error: "Same-day booking is unavailable. Please choose tomorrow or a later date.",
      });
    }

    // ----------------------------
    // Normalize times for DB "time" type
    // ----------------------------
    const normalizeTime = (t) => {
      if (t == null || t === "") return null;
      const s = String(t).trim();
      if (s.length === 5) return `${s}:00`;        // HH:MM -> HH:MM:SS
      if (s.length === 8) return s;                // HH:MM:SS
      // If someone passes "10" or 10, treat as HH:00:00
      const n = Number(s);
      if (Number.isFinite(n)) return `${String(n).padStart(2, "0")}:00:00`;
      return s;
    };

    const formattedTime = normalizeTime(time);
    const formattedEndTime = normalizeTime(end_time);
    const requestedStart = timeToMinutes(formattedTime);
    const requestedEnd = timeToMinutes(formattedEndTime);
    if (!formattedEndTime || !Number.isFinite(requestedStart) || !Number.isFinite(requestedEnd) ||
        requestedEnd <= requestedStart || requestedEnd - requestedStart > 6 * 60) {
      return res.status(400).json({ error: 'Choose an end time after the start time. Appointments cannot exceed 6 hours.' });
    }

    // ----------------------------
    // Upsert client by email
    // ----------------------------
    let finalClientId = client_id;

    const clientRes = await pool.query(
      `SELECT id FROM clients WHERE email = $1`,
      [client_email]
    );

    if (clientRes.rowCount === 0) {
      const newClient = await pool.query(
        `INSERT INTO clients (full_name, email, phone)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [client_name, client_email, client_phone || ""]
      );
      finalClientId = newClient.rows[0].id;
    } else {
      finalClientId = clientRes.rows[0].id;

      // Optional: keep client info fresh (safe update)
      try {
        await pool.query(
          `UPDATE clients
              SET full_name = COALESCE(NULLIF($1,''), full_name),
                  phone = COALESCE(NULLIF($2,''), phone)
            WHERE id = $3`,
          [client_name || "", client_phone || "", finalClientId]
        );
      } catch {}
    }

    // ----------------------------
    // Price / paid logic
    // ----------------------------
    const paidAmount = Number(amount_paid ?? 0);
    const safePaidAmount = Number.isFinite(paidAmount) ? paidAmount : 0;

    const price = Number(req.body.price ?? safePaidAmount ?? 0) || 0;
    const isPaid = safePaidAmount > 0;

    // ----------------------------
    // Build list of dates to create (supports admin recurrence)
    // ----------------------------
    const buildDates = () => {
      const out = [];

      // Base start date
      const start = new Date(date + "T12:00:00"); // noon prevents timezone shifting
      const occ = Math.max(1, parseInt(occurrences, 10) || 1);

      const weekdayMap = {
        Sunday: 0,
        Monday: 1,
        Tuesday: 2,
        Wednesday: 3,
        Thursday: 4,
        Friday: 5,
        Saturday: 6,
      };

      // Weekly/Biweekly with selected weekdays
      if (
        (recurrence === "weekly" || recurrence === "biweekly") &&
        Array.isArray(weekdays) &&
        weekdays.length > 0
      ) {
        const intervalDays = recurrence === "weekly" ? 7 : 14;

        // Interpret "occurrences" as number of weeks
        for (let w = 0; w < occ; w++) {
          const weekStart = new Date(start);
          weekStart.setDate(start.getDate() + w * intervalDays);

          for (const wd of weekdays) {
            const targetDow = weekdayMap[wd];
            if (targetDow === undefined) continue;

            const d = new Date(weekStart);
            const currentDow = d.getDay();
            const diff = targetDow - currentDow;
            d.setDate(d.getDate() + diff);

            const yyyy = d.getFullYear();
            const mm = String(d.getMonth() + 1).padStart(2, "0");
            const dd = String(d.getDate()).padStart(2, "0");
            out.push(`${yyyy}-${mm}-${dd}`);
          }
        }

        // de-dupe + sort
        return Array.from(new Set(out)).sort();
      }

      // Monthly recurrence (occurrences months)
      if (recurrence === "monthly") {
        for (let i = 0; i < occ; i++) {
          const d = new Date(start);
          d.setMonth(start.getMonth() + i);

          const yyyy = d.getFullYear();
          const mm = String(d.getMonth() + 1).padStart(2, "0");
          const dd = String(d.getDate()).padStart(2, "0");
          out.push(`${yyyy}-${mm}-${dd}`);
        }
        return out;
      }

      // Default: single date
      return [date];
    };

    const datesToCreate = buildDates();

    // ----------------------------
    // Create appointments (skip conflicts instead of crashing)
    // ----------------------------
    const created = [];

    for (const d of datesToCreate) {
      if (!isAdmin) {
        const blockRows = await pool.query(
          `SELECT time_slot, label FROM schedule_blocks WHERE date = $1`,
          [d]
        );
        const requestedStart = timeToMinutes(formattedTime);
        const requestedEnd = formattedEndTime ? timeToMinutes(formattedEndTime) : requestedStart + 30;
        const overlapsBlock = blockRows.rows.some((block) => {
          const blockStart = timeToMinutes(extractBlockedStartTime(block.time_slot));
          const durationHours = Number(String(block.label || '').match(/\(([\d.]+)\s*hours?\)/i)?.[1]) || 1;
          const blockEnd = blockStart + (durationHours * 60);
          return requestedStart < blockEnd && requestedEnd > blockStart;
        });
        if (overlapsBlock) {
          return res.status(409).json({
            error: "That time overlaps a blocked period. Please choose another time.",
          });
        }
      }

      // conflict check (date + time)
      const conflict = await pool.query(
        `SELECT id FROM appointments WHERE status NOT IN ('cancelled', 'not_completed', 'no_show', 'reschedule_needed') AND date = $1 AND time = $2 LIMIT 1`,
        [d, formattedTime]
      );

      if (conflict.rowCount > 0) {
        // Admin: skip; Client: treat as conflict
        if (!isAdmin) {
          return res.status(409).json({ error: "That time slot is already booked." });
        }
        continue;
      }

      const insertRes = await pool.query(
        `INSERT INTO appointments
          (title, client_id, date, time, end_time, description, paid, price, addons)
         VALUES
          ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING *`,
        [
          title,
          finalClientId,
          d,
          formattedTime,
          formattedEndTime,
          description || "",
          // Only mark paid for paid flow; admin can create unpaid appointments
          isAdmin ? false : isPaid,
          // Store amount on appointment as price (for paid flow); admin can still set price if you want
          isAdmin ? (Number(req.body.price) || 0) : price,
          addons ? JSON.stringify(addons) : JSON.stringify([]),
        ]
      );

      created.push(insertRes.rows[0]);
    }

    if (created.length === 0) {
      return res.status(409).json({
        error: "No appointment was created (all requested slots were already booked).",
      });
    }

    if (isPaid && packageDetails(title)) await loadPackagePurchases(pool, finalClientId);

    // ----------------------------
    // ✅ Create Google Calendar event(s) AFTER DB insert
    // (requires createGoogleCalendarEventAndStore + google_event_id column)
    // ----------------------------
    try {
      const cRes = await pool.query(
        `SELECT id, full_name, email, phone FROM clients WHERE id = $1 LIMIT 1`,
        [finalClientId]
      );
      const clientRow = cRes.rows[0] || null;

      for (const appt of created) {
        // Only create if missing (prevents duplicates if re-hit)
        if (!appt.google_event_id) {
          await createGoogleCalendarEventAndStore(appt, clientRow, shouldNotifyClient);
        }
      }
    } catch (e) {
      console.error("❌ Google calendar create failed:", e?.message || e);
    }

    // ----------------------------
    // ✅ Send "Appointment Scheduled" email ONCE (first created appt)
    // - only for client flow (not admin)
    // - idempotent-ish (won't double-send on retries if appt_email_sent exists)
    // ----------------------------
    if (!isAdmin || shouldNotifyClient) {
      try {
        const first = created[0];
        let alreadySent = false;

        // If you have column appointments.appt_email_sent boolean default false,
        // this will prevent double emails.
        try {
          const chk = await pool.query(
            `SELECT COALESCE(appt_email_sent, false) AS sent
               FROM appointments
              WHERE id = $1
              LIMIT 1`,
            [first.id]
          );
          alreadySent = chk.rowCount > 0 ? Boolean(chk.rows[0].sent) : false;
        } catch {
          alreadySent = false;
        }

        if (!alreadySent) {
          await sendTutoringApptEmail({
            title: first.title,
            email: client_email,
            full_name: client_name,
            date: first.date,
            time: first.time,
            end_time: first.end_time,
            description: first.description,
          });

          // Mark as sent if column exists
          try {
            await pool.query(
              `UPDATE appointments
                  SET appt_email_sent = true
                WHERE id = $1`,
              [first.id]
            );
          } catch {}

          console.log("📧 Appointment scheduled email sent.");
        } else {
          console.log("📧 Appointment email already sent. Skipping.");
        }
      } catch (e) {
        console.error("❌ sendTutoringApptEmail failed:", e?.message || e);
      }
    }

    // ✅ Return both shapes so ALL frontends are happy
    return res.status(201).json({
      appointment: created[0],
      appointments: created,
    });
  } catch (error) {
    console.error("❌ Error creating appointment:", error);
    return res.status(500).json({ error: "Failed to create appointment." });
  }
});


// Get all appointments (WITH client info)
app.get('/appointments', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const result = await pool.query(`
      SELECT
        a.*,
        c.full_name AS client_name,
        c.email     AS client_email,
        c.phone     AS client_phone,
        c.category  AS client_category
      FROM appointments a
      LEFT JOIN clients c ON c.id = a.client_id
      ORDER BY a.date, a.time;
    `);

    const visibleAppointments = await isSignedAdmin(req) ? result.rows
      : result.rows.filter((appointment) => !isAdminOnlyService(appointment.title));
    res.status(200).json(visibleAppointments);
  } catch (error) {
    console.error('❌ Error fetching all appointments:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});


// Get filtered appointments (WITH client info)
app.get('/appointments/by-date', async (req, res) => {
  try {
    const { date } = req.query;

    if (!date) {
      return res.status(400).json({ error: "Date is required to fetch appointments." });
    }

    const result = await pool.query(`
      SELECT
        a.*,
        c.full_name AS client_name,
        c.email     AS client_email,
        c.phone     AS client_phone,
        c.category  AS client_category
      FROM appointments a
      LEFT JOIN clients c ON c.id = a.client_id
      WHERE a.date = $1 AND a.status NOT IN ('cancelled', 'not_completed', 'no_show', 'reschedule_needed')
      ORDER BY a.time;
    `, [date]);

    res.json(result.rows.map((appointment) => {
      if (!isAdminOnlyService(appointment.title)) return appointment;
      const { id, time, end_time } = appointment;
      return { id, time, end_time };
    }));
  } catch (error) {
    console.error("❌ Error fetching appointments by date:", error);
    res.status(500).json({ error: "Failed to fetch appointments." });
  }
});


const timeToMinutes = (value) => {
    const [hours, minutes] = String(value || '00:00').slice(0, 5).split(':').map(Number);
    return (hours * 60) + (minutes || 0);
};
const minutesToTime = (value) => `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
const extractBlockedStartTime = (timeSlot) => {
    const match = String(timeSlot || '').match(/(\d{2})(?::(\d{2}))?$/);
    return match ? `${match[1]}:${match[2] || '00'}` : '00:00';
};
const getBusinessDateKey = () => {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: process.env.BUSINESS_TIME_ZONE || 'America/New_York',
        year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date()).reduce((out, part) => ({ ...out, [part.type]: part.value }), {});
    return `${parts.year}-${parts.month}-${parts.day}`;
};

app.get('/blocked-times', async (req, res) => {
    try {
        const { date } = req.query;

        if (!date) {
            return res.status(400).json({ error: "Date is required to fetch blocked times." });
        }

        // ✅ Fetch manually blocked times from `schedule_blocks`
        const blockedTimesResult = await pool.query(
            `SELECT time_slot, label FROM schedule_blocks WHERE date = $1`,
            [date]
        );
        const blockedTimes = blockedTimesResult.rows.map(row => row.time_slot);
        const blockIntervals = blockedTimesResult.rows.map(row => {
            const start = extractBlockedStartTime(row.time_slot);
            const durationHours = Number(String(row.label || '').match(/\(([\d.]+)\s*hours?\)/i)?.[1]) || 1;
            return {
                start,
                end: minutesToTime(timeToMinutes(start) + (durationHours * 60)),
                label: row.label || 'Blocked'
            };
        });

        // ✅ Fetch already booked appointments from `appointments`
        const bookedTimesResult = await pool.query(
            `SELECT time FROM appointments WHERE status NOT IN ('cancelled', 'not_completed', 'no_show', 'reschedule_needed') AND date = $1`,
            [date]
        );
        const bookedTimes = bookedTimesResult.rows.map(row => row.time);

        // ✅ Merge both lists and remove duplicates
        const allUnavailableTimes = [...new Set([...blockedTimes, ...bookedTimes])];

        
        res.json({ blockedTimes: allUnavailableTimes, blockIntervals });

    } catch (error) {
        console.error("❌ Error fetching blocked times:", error);
        res.status(500).json({ error: "Failed to fetch blocked times." });
    }
});

app.patch('/appointments/:id', async (req, res) => {
    const appointmentId = req.params.id;
    const { title, description, date, time, end_time, client_id, price, send_notification = false } = req.body;
    const shouldNotifyClient = send_notification === true;
    const requestedStart = timeToMinutes(time);
    const requestedEnd = timeToMinutes(end_time);
    if (end_time && (!Number.isFinite(requestedStart) || !Number.isFinite(requestedEnd) ||
        requestedEnd <= requestedStart || requestedEnd - requestedStart > 6 * 60)) {
        return res.status(400).json({ error: 'Choose an end time after the start time. Appointments cannot exceed 6 hours.' });
    }
    const expectedPayout = price === undefined ? null : Number(price);
    if (expectedPayout !== null && (!Number.isFinite(expectedPayout) || expectedPayout < 0)) {
        return res.status(400).json({ error: 'Expected payout must be a nonnegative amount.' });
    }
    if (expectedPayout !== null || shouldNotifyClient) {
        try {
            const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
            const payload = jwt.verify(token, portalTokenSecret);
            const user = await pool.query('SELECT role FROM users WHERE id = $1 LIMIT 1', [payload.userId]);
            if (user.rows[0]?.role !== 'admin') return res.status(403).json({ error: 'Admin account required for this update.' });
        } catch { return res.status(401).json({ error: 'Please sign in again to complete this update.' }); }
    }

    try {
        // Check if the appointment exists
        const existingAppointmentResult = await pool.query(
            'SELECT * FROM appointments WHERE id = $1',
            [appointmentId]
        );

        if (existingAppointmentResult.rowCount === 0) {
            return res.status(404).json({ error: 'Appointment not found' });
        }

        const existingAppointment = existingAppointmentResult.rows[0];
        if ((isAdminOnlyService(title) || isAdminOnlyService(existingAppointment.title)) && !(await isSignedAdmin(req))) {
            return res.status(403).json({ error: adminOnlyBookingError });
        }
        if (inactiveAppointmentStatuses.includes(existingAppointment.status)) {
          const conflict = await pool.query(`SELECT id FROM appointments WHERE id <> $1 AND date = $2
            AND status <> ALL($5::text[]) AND time < COALESCE($4::time, $3::time + interval '30 minutes')
            AND COALESCE(end_time, time + interval '30 minutes') > $3::time LIMIT 1`,
          [appointmentId, date, time, end_time || null, inactiveAppointmentStatuses]);
          if (conflict.rowCount) return res.status(409).json({ error: 'That time is already booked. Please choose another time.' });
        }
        const scheduleChanged = title !== existingAppointment.title || description !== existingAppointment.description ||
          String(date).slice(0, 10) !== new Date(existingAppointment.date).toISOString().slice(0, 10) ||
          String(time).slice(0, 5) !== String(existingAppointment.time).slice(0, 5) ||
          String(end_time || '').slice(0, 5) !== String(existingAppointment.end_time || '').slice(0, 5) ||
          Number(client_id) !== Number(existingAppointment.client_id);

        // Update the appointment
        const result = await pool.query(
            `UPDATE appointments 
             SET title = $1, description = $2, date = $3, time = $4, end_time = $5, client_id = $6,
                 price = COALESCE($8, price),
                 status_updated_at = CASE WHEN date IS DISTINCT FROM $3::date OR time IS DISTINCT FROM $4::time OR end_time IS DISTINCT FROM $5::time THEN now() ELSE status_updated_at END,
                 status_history = CASE WHEN date IS DISTINCT FROM $3::date OR time IS DISTINCT FROM $4::time OR end_time IS DISTINCT FROM $5::time THEN status_history || jsonb_build_array(jsonb_build_object('from', status, 'to', 'rescheduled', 'at', now(), 'oldDate', date, 'oldTime', time)) ELSE status_history END,
                 status = CASE WHEN date IS DISTINCT FROM $3::date OR time IS DISTINCT FROM $4::time OR end_time IS DISTINCT FROM $5::time THEN 'rescheduled' ELSE status END
             WHERE id = $7 
             RETURNING *`,
            [title, description, date, time, end_time, client_id, appointmentId, expectedPayout]
        );

        const updatedAppointment = result.rows[0];
        if (!scheduleChanged) return res.status(200).json(updatedAppointment);

        // ✅ Update Google event if linked
try {
  const apptRes = await pool.query(
    `SELECT a.*, c.email, c.full_name
       FROM appointments a
       LEFT JOIN clients c ON c.id = a.client_id
      WHERE a.id = $1
      LIMIT 1`,
    [updatedAppointment.id]
  );

  if (apptRes.rowCount > 0) {
    const appt = apptRes.rows[0];
    if (appt.google_event_id) await updateGoogleCalendarEvent(appt, { email: appt.email }, shouldNotifyClient);
    else if (appt.status === 'rescheduled') await createGoogleCalendarEventAndStore(appt, { email: appt.email }, shouldNotifyClient);
  }
} catch (e) {
  console.error("❌ Google calendar update failed:", e?.message || e);
}

        // Fetch the client's email and full name
        const clientResult = await pool.query(
            `SELECT email, full_name FROM clients WHERE id = $1`,
            [client_id]
        );

        if (clientResult.rowCount === 0) {
            return res.status(400).json({ error: 'Client not found' });
        }

        const client = clientResult.rows[0];

        const rescheduleDetails = {
            title: updatedAppointment.title,
            email: client.email,
            full_name: client.full_name,
            old_date: existingAppointment.date,
            old_time: existingAppointment.time,
            new_date: updatedAppointment.date,
            new_time: updatedAppointment.time,
            end_time: updatedAppointment.end_time,
            description: updatedAppointment.description,
        };
        
        if (shouldNotifyClient) await sendTutoringRescheduleEmail(rescheduleDetails);

        // Send success response
        return res.status(200).json(updatedAppointment);
    } catch (error) {
        console.error('Error updating appointment:', error);
        return res.status(500).json({ error: 'Failed to update appointment' });
    }
});

app.patch('/appointments/:id/paid', async (req, res) => {
  const { id } = req.params;
  const { paid } = req.body;

  try {
    // 1) Fetch appointment
    const apptRes = await pool.query(
      `SELECT id, title, price, client_id, date, time, paid
       FROM appointments
       WHERE id = $1`,
      [id]
    );

    if (apptRes.rowCount === 0) {
      return res.status(404).json({ error: 'Appointment not found' });
    }

    const appt = apptRes.rows[0];
    const price = Number(appt.price || 0);

    // 2) Update paid flag
    await pool.query(`UPDATE appointments SET paid = $1 WHERE id = $2`, [paid, id]);

    // 3) If paid=true and price>0 → insert profit (idempotent)
    if (paid === true && price > 0) {
      const description = `Tutoring Payment: ${appt.title} (${appt.date} ${appt.time})`;

      const exists = await pool.query(
        `SELECT id FROM profits WHERE description = $1 LIMIT 1`,
        [description]
      );

      if (exists.rowCount === 0) {
        await pool.query(
          `INSERT INTO profits (category, description, amount, type)
           VALUES ($1, $2, $3, $4)`,
          ['Income', description, price, 'Tutoring Payment']
        );
      }
    }

    return res.json({
      message: 'Payment status updated and profits synced.',
      appointmentId: appt.id,
      paid: paid === true,
    });
  } catch (error) {
    console.error('Error updating appointment paid status:', error);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
});

// ✅ Admin deletes an appointment (deletes Google event + DB row)
app.post('/appointments/bulk-delete', async (req, res) => {
  try {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const payload = jwt.verify(token, portalTokenSecret);
    const user = await pool.query('SELECT role FROM users WHERE id = $1 LIMIT 1', [payload.userId]);
    if (user.rows[0]?.role !== 'admin') return res.status(403).json({ error: 'Admin account required.' });
  } catch { return res.status(401).json({ error: 'Please sign in again.' }); }
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500 ||
      ids.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
      new Set(ids).size !== ids.length) {
    return res.status(400).json({ error: 'Choose 1 to 500 valid appointment IDs.' });
  }
  try {
    const found = await pool.query('SELECT * FROM appointments WHERE id = ANY($1::int[])', [ids]);
    for (const clientId of new Set(found.rows.filter((appt) => appt.paid && packageDetails(appt.title)).map((appt) => appt.client_id))) {
      await loadPackagePurchases(pool, clientId);
    }
    const removed = await pool.query('DELETE FROM appointments WHERE id = ANY($1::int[]) RETURNING id', [ids]);
    const removedIds = new Set(removed.rows.map((row) => row.id));
    const calendarFailures = [];
    for (const appt of found.rows) {
      if (!removedIds.has(appt.id)) continue;
      try { await deleteGoogleCalendarEvent(appt); }
      catch (error) { calendarFailures.push(appt.id); console.error('Bulk calendar deletion failed:', appt.id, error); }
    }

    return res.json({ deletedIds: [...removedIds], calendarFailures });
  } catch (error) {
    console.error('Bulk appointment deletion failed:', error);
    return res.status(500).json({ error: 'Failed to delete appointments.' });
  }
});

app.post('/forgot-username', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const response = { message: 'If that email is linked to an account, the username has been sent.' };
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }
  try {
    const result = await pool.query('SELECT name, username, email FROM users WHERE lower(email) = $1 LIMIT 1', [email]);
    if (result.rowCount) {
      const user = result.rows[0];
      await sendUsernameReminderEmail(user.email, user.name, user.username);
    }
    return res.json(response);
  } catch (error) {
    console.error('Forgot username failed:', error);
    return res.status(500).json({ error: 'The username reminder could not be sent. Please try again.' });
  }
});

app.get('/api/tech-intake', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM tech_intake_forms ORDER BY created_at DESC');
    return res.json(result.rows);
  } catch (error) {
    console.error('Error fetching tech intake forms:', error);
    return res.status(500).json({ error: 'Failed to load tech intake forms.' });
  }
});

app.delete('/api/tech-intake/:id', async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM tech_intake_forms WHERE id = $1 RETURNING id', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Form not found.' });
    return res.json({ deletedId: result.rows[0].id });
  } catch (error) {
    console.error('Error deleting tech intake form:', error);
    return res.status(500).json({ error: 'Failed to delete tech intake form.' });
  }
});

const packageDetails = (title) => {
  const match = String(title || '').match(/^(Virtual Tutoring Package|In-Person Tutoring|Group Tutoring - Virtual Package|Group Tutoring - In-Person Package) \((6|10) sessions/i);
  if (!match) return null;
  return { key: `${match[1]}:${match[2]}`, title: `${match[1]} (${match[2]} sessions - SCHEDULING)`, total: Number(match[2]) };
};

const loadPackagePurchases = async (db, clientId) => {
  await db.query(`CREATE TABLE IF NOT EXISTS tutoring_package_purchases (
    id bigserial PRIMARY KEY,
    source_appointment_id integer UNIQUE NOT NULL,
    client_id integer NOT NULL,
    title text NOT NULL,
    total integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`);
  const appointments = await db.query('SELECT id, title, paid, price, date, time, end_time, status FROM appointments WHERE client_id = $1', [clientId]);
  for (const appt of appointments.rows) {
    const details = packageDetails(appt.title);
    if (!details || !appt.paid || Number(appt.price) <= 0 || /SCHEDULING/i.test(appt.title)) continue;
    await db.query(`INSERT INTO tutoring_package_purchases (source_appointment_id, client_id, title, total)
      VALUES ($1,$2,$3,$4) ON CONFLICT (source_appointment_id) DO NOTHING`, [appt.id, clientId, appt.title, details.total]);
  }
  const purchases = await db.query('SELECT title, total FROM tutoring_package_purchases WHERE client_id = $1', [clientId]);
  return { purchases: purchases.rows, appointments: appointments.rows };
};

const packageBalances = (purchases, appointments) => {
  const balances = new Map();
  for (const purchase of purchases) {
    const details = packageDetails(purchase.title);
    if (!details) continue;
    const current = balances.get(details.key) || { ...details, purchased: 0, booked: 0, used: 0, reserved: 0, completed: 0, noShows: 0 };
    current.purchased += Number(purchase.total);
    balances.set(details.key, current);
  }
  for (const appt of appointments.filter(item => consumesPackageSession(item.status))) {
    for (const balance of balances.values()) {
      const matches = appt.title === balance.title || (packageDetails(appt.title)?.key === balance.key && appt.paid && Number(appt.price) > 0);
      if (!matches) continue;
      balance.booked += 1;
      if (appt.status === 'completed' || appt.status === 'no_show') {
        balance.used += 1;
        if (appt.status === 'completed') balance.completed += 1;
        else balance.noShows += 1;
      } else balance.reserved += 1;
    }
  }
  return [...balances.values()].map((balance) => ({ ...balance, remaining: Math.max(0, balance.purchased - balance.booked) }));
};

const requireSignedClientUser = async (req) => {
  try {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const payload = jwt.verify(token, portalTokenSecret);
    const result = await pool.query('SELECT id, role FROM users WHERE id = $1 LIMIT 1', [payload.userId]);
    const user = result.rows[0];
    if (!user || user.role === 'admin') return { ok: false, status: 403, error: 'Client account required.' };
    return { ok: true, user };
  } catch { return { ok: false, status: 401, error: 'Please sign in again to manage your package.' }; }
};

app.get('/client/packages', async (req, res) => {
  const auth = await requireSignedClientUser(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
  const client = await pool.query('SELECT id FROM clients WHERE user_id = $1 LIMIT 1', [auth.user.id]);
  if (!client.rowCount) return res.json([]);
  try {
    const data = await loadPackagePurchases(pool, client.rows[0].id);
    return res.json(packageBalances(data.purchases, data.appointments));
  } catch (error) { console.error('Package balance failed:', error); return res.status(500).json({ error: 'Could not load packages.' }); }
});

app.get('/admin/clients/:clientId/portal-preview', async (req, res) => {
  try {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const payload = jwt.verify(token, portalTokenSecret);
    const user = await pool.query('SELECT role FROM users WHERE id = $1 LIMIT 1', [payload.userId]);
    if (user.rows[0]?.role !== 'admin') return res.status(403).json({ error: 'Admin account required.' });
  } catch { return res.status(401).json({ error: 'Please sign in again.' }); }

  const clientId = Number(req.params.clientId);
  if (!Number.isSafeInteger(clientId) || clientId <= 0) return res.status(400).json({ error: 'Invalid client.' });
  try {
    const clientResult = await pool.query(`SELECT c.id, c.full_name, c.email, c.phone, c.category, c.user_id, u.username
      FROM clients c LEFT JOIN users u ON u.id = c.user_id WHERE c.id = $1 LIMIT 1`, [clientId]);
    if (!clientResult.rowCount) return res.status(404).json({ error: 'Client not found.' });
    const appointmentResult = await pool.query(`SELECT id, title, description, date, time, end_time, paid, price, status, status_note
      FROM appointments WHERE client_id = $1 ORDER BY date, time`, [clientId]);
    const packageData = await loadPackagePurchases(pool, clientId);
    return res.json({ client: clientResult.rows[0], appointments: appointmentResult.rows,
      packages: packageBalances(packageData.purchases, packageData.appointments) });
  } catch (error) {
    console.error('Admin client portal preview failed:', error);
    return res.status(500).json({ error: 'Could not load the client portal preview.' });
  }
});

app.post('/client/packages/book', async (req, res) => {
  const auth = await requireSignedClientUser(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
  const { title, date, time, end_time } = req.body || {};
  if (isAdminOnlyService(title)) return res.status(403).json({ error: adminOnlyBookingError });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '') || date <= getBusinessDateKey() ||
      !/^\d{2}:\d{2}(:\d{2})?$/.test(time || '') || !/^\d{2}:\d{2}(:\d{2})?$/.test(end_time || '')) {
    return res.status(400).json({ error: 'Choose an available date and time after today.' });
  }
  if (timeToMinutes(time) >= timeToMinutes(end_time)) return res.status(400).json({ error: 'Choose a valid time slot.' });
  const db = await pool.connect();
  let created;
  let client;
  try {
    await db.query('BEGIN');
    const clientResult = await db.query('SELECT id, full_name, email FROM clients WHERE user_id = $1 LIMIT 1', [auth.user.id]);
    if (!clientResult.rowCount) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Client profile not found.' }); }
    client = clientResult.rows[0];
    await db.query('SELECT pg_advisory_xact_lock($1)', [client.id]);
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`package-slot:${date}:${time}`]);
    const packageData = await loadPackagePurchases(db, client.id);
    const balance = packageBalances(packageData.purchases, packageData.appointments).find((item) => item.title === title);
    if (!balance || balance.remaining < 1) { await db.query('ROLLBACK'); return res.status(409).json({ error: 'No package sessions remain for this service.' }); }
    const weekday = new Date(`${date}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long', timeZone: process.env.BUSINESS_TIME_ZONE || 'America/New_York' });
    const slot = await db.query(`SELECT * FROM weekly_availability WHERE lower(weekday) = lower($1) AND appointment_type = $2`, [weekday, title]);
    if (!expandAvailability(slot.rows, serviceDuration(title)).some((item) => item.start_time.slice(0, 5) === time.slice(0, 5) && item.end_time.slice(0, 5) === end_time.slice(0, 5))) { await db.query('ROLLBACK'); return res.status(409).json({ error: 'This time is no longer available.' }); }
    const conflict = await db.query(`SELECT 1 FROM appointments WHERE status NOT IN ('cancelled', 'not_completed', 'no_show', 'reschedule_needed') AND date = $1 AND time < $3::time AND COALESCE(end_time, time + interval '30 minutes') > $2::time LIMIT 1`, [date, time, end_time]);
    const blocks = await db.query('SELECT time_slot, label FROM schedule_blocks WHERE date = $1', [date]);
    const start = timeToMinutes(time), end = timeToMinutes(end_time);
    const blocked = blocks.rows.some((block) => { const blockStart = timeToMinutes(extractBlockedStartTime(block.time_slot)); const hours = Number(String(block.label || '').match(/\(([\d.]+)\s*hours?\)/i)?.[1]) || 1; return start < blockStart + hours * 60 && end > blockStart; });
    if (conflict.rowCount || blocked) { await db.query('ROLLBACK'); return res.status(409).json({ error: 'This time is already booked or blocked.' }); }
    const result = await db.query(`INSERT INTO appointments (title, client_id, date, time, end_time, description, paid, price, addons) VALUES ($1,$2,$3,$4,$5,$6,true,0,'[]') RETURNING *`, [title, client.id, date, time, end_time, 'Booked from tutoring package']);
    created = result.rows[0];
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    console.error('Package booking failed:', error);
    return res.status(500).json({ error: 'Could not book the package session.' });
  } finally { db.release(); }
  try { await createGoogleCalendarEventAndStore(created, client); }
  catch (error) { console.error('Package calendar event failed:', error); }
  return res.status(201).json({ appointment: created });
});

app.delete("/appointments/:id", async (req, res) => {
  const { id } = req.params;
  const appointmentId = parseInt(id, 10);

  if (!appointmentId) {
    return res.status(400).json({ error: "Invalid appointment id." });
  }

  try {
    // 1) Load appointment first (need google_event_id)
    const appointmentResult = await pool.query(
      `SELECT *
         FROM appointments
        WHERE id = $1
        LIMIT 1`,
      [appointmentId]
    );

    if (appointmentResult.rowCount === 0) {
      return res.status(404).json({ error: "Appointment not found." });
    }

    const appt = appointmentResult.rows[0];

    if (appt.paid && packageDetails(appt.title)) await loadPackagePurchases(pool, appt.client_id);

    // 2) Delete Google Calendar event FIRST
    try {
      await deleteGoogleCalendarEvent(appt);
    } catch (e) {
      console.error("❌ Google calendar delete failed (admin delete):", e?.message || e);
      // do not block deletion
    }

    // 3) Delete DB row
    await pool.query(`DELETE FROM appointments WHERE id = $1`, [appointmentId]);

    return res.json({ success: true });
  } catch (error) {
    console.error("❌ Error deleting appointment:", error);
    return res.status(500).json({ error: "Failed to delete appointment." });
  }
});

//Availability
// Endpoint to get available time slots
app.get('/schedule/availability', async (req, res) => {
    const { date } = req.query;

    if (!date) {
        return res.status(400).json({ error: 'Date parameter is required' });
    }

    try {
        // Fetch blocked times for the given date
        const blockedTimesResult = await pool.query(
            `SELECT time_slot FROM schedule_blocks WHERE time_slot LIKE $1`,
            [`${date}-%`]
        );
        const blockedTimes = blockedTimesResult.rows.map(row => row.time_slot);

        // Fetch booked appointments for the given date
        const appointmentsResult = await pool.query(
            `SELECT time FROM appointments WHERE status NOT IN ('cancelled', 'not_completed', 'no_show', 'reschedule_needed') AND date = $1`,
            [date]
        );
        const bookedTimes = appointmentsResult.rows.map(row => `${date}-${row.time}`);

        // Define available slots (assuming time slots from 9 AM - 6 PM)
        const allSlots = Array.from({ length: 10 }, (_, i) => `${date}-${9 + i}`);

        // Filter available slots
        const availableSlots = allSlots.filter(slot => !blockedTimes.includes(slot) && !bookedTimes.includes(slot));

        res.json({ availableSlots });
    } catch (error) {
        console.error('Error fetching availability:', error);
        res.status(500).json({ error: 'Failed to fetch available time slots' });
    }
});

// =========================
// ADMIN WEEKLY AVAILABILITY
// =========================

// Get admin availability (optionally filtered)
app.get('/admin-availability', async (req, res) => {
  try {
    const { weekday, appointmentType } = req.query;

    let query = `
      SELECT *
      FROM weekly_availability
      WHERE 1=1
    `;
    const values = [];
    let i = 1;

    if (weekday) {
      query += ` AND LOWER(weekday) = LOWER($${i})`;
      values.push(String(weekday).trim());
      i++;
    }

    if (appointmentType) {
      query += ` AND LOWER(appointment_type) = ANY($${i}::text[])`;
      values.push(serviceTitlesForAvailability(String(appointmentType).trim()));
      i++;
    }

    query += ` ORDER BY weekday, start_time`;

    const result = await pool.query(query, values);
    res.json(result.rows);
  } catch (error) {
    console.error("❌ Error fetching admin availability:", error);
    res.status(500).json({ success: false, error: "Failed to fetch availability for admin." });
  }
});

// Add weekly availability
app.post('/admin-availability/standard-hours', async (req, res) => {
  const days = ['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
  const types = Array.isArray(req.body?.appointment_types) ? [...new Set(req.body.appointment_types.map(String))] : [];
  if (!types.length || types.length > 100) return res.status(400).json({ error: 'Choose at least one appointment type.' });
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('DELETE FROM weekly_availability WHERE weekday = ANY($1::text[]) AND appointment_type = ANY($2::text[])', [days, types]);
    for (const appointmentType of types) {
      for (const day of days) {
        if (day === 'Saturday' || day === 'Sunday') {
          await db.query(`INSERT INTO weekly_availability (weekday,start_time,end_time,appointment_type)
            VALUES ($1,'08:00','22:00',$2)`, [day, appointmentType]);
        } else {
          await db.query(`INSERT INTO weekly_availability (weekday,start_time,end_time,appointment_type)
            VALUES ($1,'08:00','10:00',$2),($1,'15:00','22:00',$2)`, [day, appointmentType]);
        }
      }
    }
    await db.query('COMMIT');
    return res.json({ success: true, days: days.length, appointmentTypes: types.length, slots: types.length * 12 });
  } catch (error) {
    await db.query('ROLLBACK');
    console.error('Standard availability failed:', error);
    return res.status(500).json({ error: 'Could not apply standard hours.' });
  } finally { db.release(); }
});

const ensureWeekendRequests = () => pool.query(`CREATE TABLE IF NOT EXISTS weekend_booking_requests (
  id bigserial PRIMARY KEY, title text NOT NULL, client_name text NOT NULL, client_email text NOT NULL,
  client_phone text, client_id integer, date date NOT NULL, time time NOT NULL, end_time time NOT NULL,
  description text, price numeric(10,2) NOT NULL DEFAULT 0, status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now(), reviewed_at timestamptz
)`);

app.post('/api/weekend-booking-requests', async (req, res) => {
  const data = req.body || {};
  if (isAdminOnlyService(data.title)) return res.status(403).json({ error: adminOnlyBookingError });
  const day = /^\d{4}-\d{2}-\d{2}$/.test(data.date || '') ? new Date(`${data.date}T12:00:00`).getDay() : -1;
  if (![0,6].includes(day) || !data.title || !data.client_name || !data.client_email || !data.time || !data.end_time) {
    return res.status(400).json({ error: 'Complete the weekend appointment request.' });
  }
  try {
    await ensureWeekendRequests();
    const result = await pool.query(`INSERT INTO weekend_booking_requests
      (title,client_name,client_email,client_phone,client_id,date,time,end_time,description,price)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [data.title,data.client_name,data.client_email,data.client_phone || '',data.client_id || null,data.date,data.time,data.end_time,data.description || '',Number(data.price)||0]);
    return res.status(201).json(result.rows[0]);
  } catch (error) { console.error('Weekend request failed:', error); return res.status(500).json({ error: 'Could not submit weekend request.' }); }
});

app.get('/api/weekend-booking-requests', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    await ensureWeekendRequests();
    const result = await pool.query("SELECT * FROM weekend_booking_requests WHERE status='pending' ORDER BY date,time");
    return res.json(await isSignedAdmin(req) ? result.rows : result.rows.filter((item) => !isAdminOnlyService(item.title)));
  }
  catch (error) { return res.status(500).json({ error: 'Could not load weekend requests.' }); }
});

app.patch('/api/weekend-booking-requests/:id', async (req, res) => {
  const action = req.body?.action;
  if (!['approve','decline'].includes(action)) return res.status(400).json({ error: 'Choose approve or decline.' });
  const db = await pool.connect();
  try {
    await ensureWeekendRequests(); await db.query('BEGIN');
    const found = await db.query("SELECT * FROM weekend_booking_requests WHERE id=$1 AND status='pending' FOR UPDATE", [req.params.id]);
    if (!found.rowCount) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Pending request not found.' }); }
    const item = found.rows[0];
    if (action === 'approve') {
      if (isAdminOnlyService(item.title) && !(await isSignedAdmin(req))) {
        await db.query('ROLLBACK');
        return res.status(403).json({ error: adminOnlyBookingError });
      }
      let clientId = item.client_id;
      if (!clientId) { const client = await db.query('SELECT id FROM clients WHERE lower(email)=lower($1) LIMIT 1',[item.client_email]); clientId = client.rows[0]?.id; }
      if (!clientId) { const client = await db.query('INSERT INTO clients(full_name,email,phone) VALUES($1,$2,$3) RETURNING id',[item.client_name,item.client_email,item.client_phone||'']); clientId=client.rows[0].id; }
      await db.query(`INSERT INTO appointments(title,client_id,date,time,end_time,description,paid,price,addons)
        VALUES($1,$2,$3,$4,$5,$6,false,$7,'[]')`,[item.title,clientId,item.date,item.time,item.end_time,`${item.description || ''} (Weekend request approved)`.trim(),item.price]);
    }
    await db.query("UPDATE weekend_booking_requests SET status=$1,reviewed_at=now() WHERE id=$2",[action === 'approve' ? 'approved':'declined',item.id]);
    await db.query('COMMIT'); return res.json({ success:true,status:action === 'approve' ? 'approved':'declined' });
  } catch(error){ await db.query('ROLLBACK'); console.error('Weekend review failed:',error); return res.status(500).json({error:'Could not review request.'}); }
  finally { db.release(); }
});

app.post('/admin-availability', async (req, res) => {
  try {
    const { weekday, start_time, end_time, appointment_type } = req.body || {};

    if (!weekday || !start_time || !end_time || !appointment_type) {
      return res.status(400).json({
        success: false,
        error: "weekday, start_time, end_time, and appointment_type are required.",
      });
    }

    const result = await pool.query(
      `
      INSERT INTO weekly_availability (weekday, start_time, end_time, appointment_type)
      VALUES ($1, $2, $3, $4)
      RETURNING *
      `,
      [weekday, start_time, end_time, appointment_type]
    );

    res.status(201).json({ success: true, availability: result.rows[0] });
  } catch (error) {
    console.error("❌ Error adding weekly availability:", error);
    res.status(500).json({ success: false, error: "Failed to add availability." });
  }
});

// Edit weekly availability
app.patch('/admin-availability/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { weekday, start_time, end_time, appointment_type } = req.body || {};

    if (!weekday || !start_time || !end_time || !appointment_type) {
      return res.status(400).json({
        success: false,
        error: "weekday, start_time, end_time, and appointment_type are required.",
      });
    }

    const existing = await pool.query(
      `SELECT * FROM weekly_availability WHERE id = $1 LIMIT 1`,
      [id]
    );

    if (existing.rowCount === 0) {
      return res.status(404).json({ success: false, error: "Availability row not found." });
    }

    const result = await pool.query(
      `
      UPDATE weekly_availability
      SET weekday = $1,
          start_time = $2,
          end_time = $3,
          appointment_type = $4
      WHERE id = $5
      RETURNING *
      `,
      [weekday, start_time, end_time, appointment_type, id]
    );

    res.json({ success: true, availability: result.rows[0] });
  } catch (error) {
    console.error("❌ Error updating weekly availability:", error);
    res.status(500).json({ success: false, error: "Failed to update availability." });
  }
});

// Delete weekly availability
app.delete('/admin-availability/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const result = await pool.query(
      `DELETE FROM weekly_availability WHERE id = $1 RETURNING *`,
      [id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ success: false, error: "Availability row not found." });
    }

    res.json({ success: true, message: "Availability removed successfully." });
  } catch (error) {
    console.error("❌ Error deleting weekly availability:", error);
    res.status(500).json({ success: false, error: "Failed to delete availability." });
  }
});

app.get('/availability', async (req, res) => {
    try {
        const { weekday, appointmentType } = req.query;
        if (typeof weekday !== 'string' || typeof appointmentType !== 'string') {
          return res.status(400).json({ error: 'weekday and appointmentType are required.' });
        }
        const duration = Number(req.query.duration) || serviceDuration(appointmentType);
        if (!Number.isInteger(duration) || duration < 15 || duration > 360) {
          return res.status(400).json({ error: 'Invalid session duration.' });
        }

        const availabilityQuery = `
            SELECT * FROM weekly_availability
            WHERE LOWER(weekday) = LOWER($1) 
            AND LOWER(appointment_type) = ANY($2::text[])
            ORDER BY start_time
        `;
        
        const queryParams = [weekday.trim(), serviceTitlesForAvailability(appointmentType.trim())];

        const result = await pool.query(availabilityQuery, queryParams);

        if (result.rowCount === 0) {
            console.log("⚠️ No availability found for the given filters.");
            return res.json([]); // ✅ Return empty array instead of 400 error
        }

        console.log("✅ Sending Availability Data:", result.rows);
        res.json(expandAvailability(result.rows, duration));
    } catch (error) {
        console.error("❌ Error fetching availability:", error);
        res.status(500).json({ error: "Failed to fetch availability." });
    }
});

app.delete("/availability/:id", async (req, res) => {
    const { id } = req.params;

    try {
        await pool.query(`DELETE FROM availability WHERE id = $1`, [id]);
        res.json({ success: true, message: "Availability removed successfully" });
    } catch (error) {
        console.error("❌ Error deleting availability:", error);
        res.status(500).json({ error: "Failed to delete availability" });
    }
});

// API endpoint to handle form submissions
app.post('/mentors-log', async (req, res) => {
    try {
        const formData = req.body;

        // Validate required fields
        if (!formData.email || !formData.mentorName || !formData.studentName) {
            return res.status(400).json({ error: 'Missing required fields' });
        }

        // Send email notification
        await sendMentorSessionLogEmail(formData);

        res.status(200).json({ message: "Session log submitted and email sent." });
    } catch (error) {
        console.error("❌ Error handling mentor session log:", error);
        res.status(500).json({ error: "Failed to submit session log." });
    }
});

// ✅ Backend (add to app.js)
app.get("/api/square-confirm/:checkoutId", async (req, res) => {
    const { checkoutId } = req.params;

    try {
        const response = await client.checkoutApi.retrievePaymentLink(checkoutId);
        const payment = response.result.paymentLink;

        if (!payment || payment.status !== 'ACTIVE') {
            return res.status(400).json({ error: 'Invalid or incomplete payment.' });
        }

        const metadata = payment.checkoutOptions?.metadata;
        if (!metadata?.appointmentData) {
            return res.status(400).json({ error: 'Missing appointment metadata.' });
        }

        const appointmentData = JSON.parse(metadata.appointmentData);

        const appointmentRes = await axios.post(`${process.env.API_URL || 'http://localhost:3001'}/appointments`, appointmentData);

        res.status(200).json({ message: "Appointment confirmed!", data: appointmentRes.data });
    } catch (error) {
        console.error("❌ Error confirming Square payment:", error);
        res.status(500).json({ error: "Failed to confirm payment." });
    }
});

app.post('/api/profits', async (req, res) => {
    const { category, description, amount, type } = req.body;

    if (!amount || isNaN(amount)) {
        return res.status(400).json({ error: 'Valid amount is required.' });
    }

    try {
        const query = `
            INSERT INTO profits (category, description, amount, type)
            VALUES ($1, $2, $3::FLOAT, $4)
            RETURNING *;
        `;
        const values = [category, description, amount, type];
        const result = await pool.query(query, values);
        res.status(201).json(result.rows[0]);
    } catch (error) {
        console.error('Error adding to profits:', error);
        res.status(500).json({ error: 'Failed to add to profits.' });
    }
});

app.get('/api/profits', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, category, description, amount, type, created_at,
             gross_amount, fee_amount, net_amount, processor, processor_txn_id
      FROM profits
      ORDER BY created_at DESC;
    `);
    res.status(200).json(result.rows);
  } catch (error) {
    console.error('Error fetching profits data:', error);
    res.status(500).json({ error: 'Failed to fetch profits data.' });
  }
});


// Helper: Calculate the correct profit amount
function determineProfitAmount(appointment, clientCategory) {
  if (!earnsAppointmentPay(appointment.status)) return 0;
  const category = String(clientCategory || '').toLowerCase();
  const rate = category.includes('club z') ? 25
    : category.includes('above') && category.includes('beyond') ? 40
    : category.includes('united mentor') || category.includes('bwla') ? 30 : null;
  if (rate === null) {
    if (!category || category.includes('stemwithlyn') || category.includes('stem with lyn')) {
      const match = String(appointment.title || '').match(/\$(\d+(?:\.\d{1,2})?)/);
      return match ? Number(match[1]) : null;
    }
    return null;
  }
  const start = timeToMinutes(String(appointment.time || '').slice(0, 5));
  const end = timeToMinutes(String(appointment.end_time || '').slice(0, 5));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  return Math.round(rate * (end - start) / 60 * 100) / 100;
  }

app.get('/api/appointment-earnings', async (req, res) => {
  try {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const payload = jwt.verify(token, portalTokenSecret);
    const user = await pool.query('SELECT role FROM users WHERE id = $1 LIMIT 1', [payload.userId]);
    if (user.rows[0]?.role !== 'admin') return res.status(403).json({ error: 'Admin account required.' });
    const result = await pool.query(`SELECT a.id, a.title, a.date, a.time, a.end_time, a.status, a.status_note,
      c.full_name AS client_name, c.category AS client_category
      FROM appointments a JOIN clients c ON c.id = a.client_id
      WHERE c.category ILIKE ANY(ARRAY['%club z%', '%above%beyond%', '%united mentor%', '%bwla%'])
      ORDER BY a.date DESC, a.time DESC`);
    return res.json(result.rows.map((appointment) => ({
      ...appointment,
      estimated_pay: determineProfitAmount(appointment, appointment.client_category),
    })));
  } catch (error) {
    if (error.name === 'JsonWebTokenError' || error.name === 'TokenExpiredError') return res.status(401).json({ error: 'Please sign in again.' });
    console.error('Appointment earnings failed:', error);
    return res.status(500).json({ error: 'Could not load appointment earnings.' });
  }
});
  
// Update profits for already paid appointments
app.post('/api/update-profits-for-old-payments', async (req, res) => {
    try {
      // Fetch all paid appointments and join with client categories
      const appointmentsResult = await pool.query(`
        SELECT a.id, a.title, a.price, a.time, a.end_time, a.status, c.category
        FROM appointments a
        JOIN clients c ON a.client_id = c.id
        WHERE a.paid = true
          AND NOT EXISTS (
            SELECT 1 FROM profits
            WHERE profits.description LIKE CONCAT('%', a.title, '%')
            AND profits.amount = a.price
          )
      `);
  
      for (const appt of appointmentsResult.rows) {
        const calculatedAmount = determineProfitAmount(appt, appt.category);
        if (calculatedAmount === null || !earnsAppointmentPay(appt.status)) continue;
  
        const isThirdParty = appt.category && appt.category !== 'StemwithLyn';
  
        await pool.query(
          `INSERT INTO profits (category, description, amount, type)
           VALUES ($1, $2, $3, $4)`,
          [
            isThirdParty ? 'Income (Third Party)' : 'Income',
            `Payment for Tutoring: ${appt.title}`,
            calculatedAmount,
            'Tutoring Payment',
          ]
        );
      }
  
      res.json({ message: 'Profits table updated successfully based on paid appointments.' });
    } catch (error) {
      console.error('Error updating profits for old payments:', error);
      res.status(500).json({ error: 'Failed to update profits.' });
    }
  });
  

// Serve static files (hashed assets can be cached long-term)
app.use(
  express.static(path.join(__dirname, '../frontend/build'), {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('index.html')) {
        // ❗ NEVER cache index.html
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      } else {
        // ✅ Cache hashed JS/CSS forever
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  })
);

// React Router fallback
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '../frontend/build', 'index.html'));
});


// Export app for server startup
export default app;

// Start the server
app.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
});

app.post('/api/square/webhook', async (req, res) => {
  const signatureKey = process.env.SQUARE_WEBHOOK_SIGNATURE_KEY;
  const notificationUrl = process.env.SQUARE_WEBHOOK_NOTIFICATION_URL || 'https://stemwithlyn.onrender.com/api/square/webhook';
  const signature = String(req.headers['x-square-hmacsha256-signature'] || '');
  if (!signatureKey) return res.status(503).json({ error: 'Square webhook is not configured.' });
  if (!(await WebhooksHelper.isValidWebhookEventSignature(req.rawBody || JSON.stringify(req.body), signature, signatureKey, notificationUrl))) {
    return res.status(403).json({ error: 'Invalid Square webhook signature.' });
  }
  const eventId = String(req.body?.event_id || '');
  const eventType = String(req.body?.type || '');
  if (!eventId || !eventType) return res.status(400).json({ error: 'Invalid Square event.' });
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS square_webhook_events (
      event_id text PRIMARY KEY, event_type text NOT NULL, payload jsonb NOT NULL, received_at timestamptz NOT NULL DEFAULT now()
    )`);
    await pool.query(`INSERT INTO square_webhook_events (event_id, event_type, payload)
      VALUES ($1,$2,$3::jsonb) ON CONFLICT (event_id) DO NOTHING`, [eventId, eventType, JSON.stringify(req.body)]);
    const payment = req.body?.data?.object?.payment;
    if (['payment.created', 'payment.updated'].includes(eventType) && payment?.status === 'COMPLETED' &&
        payment.order_id && payment.id) {
      await squareCheckoutIncome.record(payment.order_id, payment.id);
    }
    return res.sendStatus(200);
  } catch (error) {
    console.error('Square webhook processing failed:', error);
    return res.status(500).json({ error: 'Webhook processing failed.' });
  }
});

app.post('/api/profits/square-payment', async (req, res) => {
  try {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const payload = jwt.verify(token, portalTokenSecret);
    const user = await pool.query('SELECT role FROM users WHERE id = $1 LIMIT 1', [payload.userId]);
    if (user.rows[0]?.role !== 'admin') return res.status(403).json({ error: 'Admin account required.' });
  } catch { return res.status(401).json({ error: 'Please sign in again.' }); }

  const paymentId = String(req.body?.paymentId || '').trim();
  const profitId = req.body?.profitId == null ? null : Number(req.body.profitId);
  if (!paymentId || paymentId.length > 100 || (profitId !== null && (!Number.isSafeInteger(profitId) || profitId <= 0))) {
    return res.status(400).json({ error: 'Enter a valid Square payment ID.' });
  }
  try {
    const response = await client.paymentsApi.getPayment(paymentId);
    const payment = response?.result?.payment;
    if (payment?.status !== 'COMPLETED' || payment.amountMoney?.currency !== 'USD') {
      return res.status(400).json({ error: 'A completed USD payment is required.' });
    }
    if (!Array.isArray(payment.processingFee) || payment.processingFee.length === 0) {
      return res.status(409).json({ error: 'Square has not posted the processing fee yet. Try again later.' });
    }
    const grossCents = Number(payment.amountMoney.amount);
    const feeCents = payment.processingFee.reduce((sum, item) => sum + Number(item.amountMoney?.amount || 0), 0);
    if (!Number.isSafeInteger(grossCents) || !Number.isSafeInteger(feeCents)) {
      return res.status(422).json({ error: 'Square returned an invalid payment amount or fee.' });
    }
    const saved = await withSquarePaymentLock(pool, paymentId, async db => {
      const existing = await db.query('SELECT id FROM profits WHERE processor_txn_id = $1 LIMIT 1', [paymentId]);
      if (existing.rowCount && existing.rows[0].id !== profitId) {
        return { status: 409, error: 'This Square payment is already recorded in profits.' };
      }
      const gross = grossCents / 100, fee = feeCents / 100, net = (grossCents - feeCents) / 100;
      const description = `Square payment ${paymentId}`;
      let result;
      if (profitId !== null) {
        result = await db.query(`UPDATE profits SET amount = $1, gross_amount = $2, fee_amount = $3, net_amount = $1,
          processor = 'Square', processor_txn_id = $4, type = 'Tutoring Payment', category = 'Income',
          description = replace(description, '(Square fee estimated)', '(Square fee verified)')
          WHERE id = $5 RETURNING *`, [net, gross, fee, paymentId, profitId]);
        if (!result.rowCount) return { status: 404, error: 'Profit record not found.' };
      } else {
        result = await db.query(`INSERT INTO profits (category, description, amount, type, processor, processor_txn_id,
          gross_amount, fee_amount, net_amount, created_at)
          VALUES ('Income', $1, $2, 'Tutoring Payment', 'Square', $3, $4, $5, $2, COALESCE($6::timestamptz, now())) RETURNING *`,
          [description, net, paymentId, gross, fee, payment.createdAt || null]);
      }
      return { row: result.rows[0] };
    });
    return saved.error ? res.status(saved.status).json({ error: saved.error }) : res.json(saved.row);
  } catch (error) {
    console.error('Square profit reconciliation failed:', error);
    return res.status(502).json({ error: 'Could not retrieve the Square payment.' });
  }
});

app.patch('/api/profits/:id', async (req, res) => {
  const { id } = req.params;
  const { category, description, amount, type } = req.body || {};
  const numericAmount = Number(amount);

  if (!category || !description || !Number.isFinite(numericAmount) || !type) {
    return res.status(400).json({ error: 'Category, description, valid amount, and type are required.' });
  }

  try {
    const result = await pool.query(
      `UPDATE profits SET category=$1, description=$2, amount=$3, type=$4 WHERE id=$5 RETURNING id, category, description, amount, type, created_at`,
      [category.trim(), description.trim(), numericAmount, type.trim(), id]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Transaction not found.' });
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating profit transaction:', error);
    res.status(500).json({ error: 'Failed to update transaction.' });
  }
});

app.delete('/api/profits/:id', async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM profits WHERE id=$1 RETURNING id', [req.params.id]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Transaction not found.' });
    res.json({ success: true, id: result.rows[0].id });
  } catch (error) {
    console.error('Error deleting profit transaction:', error);
    res.status(500).json({ error: 'Failed to delete transaction.' });
  }
});
