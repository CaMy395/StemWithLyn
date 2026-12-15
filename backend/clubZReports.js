import express from 'express';
import jwt from 'jsonwebtoken';
import moment from 'moment-timezone';
import PDFDocument from 'pdfkit';
import { fileURLToPath } from 'node:url';

const TZ = 'America/New_York';
const signaturePath = fileURLToPath(new URL('./assets/caitlyn-signature.png', import.meta.url));
const pendingStatuses = new Set(['scheduled', 'rescheduled', 'confirmed']);
export const previousWeek = (now = new Date()) => moment(now).tz(TZ).startOf('isoWeek').subtract(1, 'week').format('YYYY-MM-DD');
export function weekRange(start) {
  const day = moment.tz(start, 'YYYY-MM-DD', true, TZ);
  if (!day.isValid() || day.isoWeekday() !== 1) throw new Error('Choose a Monday as the week start.');
  return { start, end: day.clone().add(6, 'days').format('YYYY-MM-DD') };
}
export function sessionHours(row) {
  const minutes = value => { const [h, m] = String(value || '').split(':').map(Number); return h * 60 + m; };
  const duration = minutes(row.end_time) - minutes(row.time);
  return Number.isFinite(duration) && duration > 0 && duration <= 12 * 60 ? duration / 60 : null;
}
export async function ensureClubZSchema(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS club_z_settings (id integer PRIMARY KEY CHECK(id=1), enabled boolean NOT NULL DEFAULT true,
      first_week date NOT NULL DEFAULT date_trunc('week', now() AT TIME ZONE 'America/New_York')::date);
    ALTER TABLE club_z_settings ADD COLUMN IF NOT EXISTS first_week date NOT NULL DEFAULT date_trunc('week', now() AT TIME ZONE 'America/New_York')::date;
    INSERT INTO club_z_settings(id) VALUES(1) ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS club_z_students (client_id integer PRIMARY KEY REFERENCES clients(id), parent_name text NOT NULL DEFAULT '', subject text NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS club_z_session_details (appointment_id integer PRIMARY KEY REFERENCES appointments(id), subject text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS club_z_deliveries (week_start date PRIMARY KEY, state text NOT NULL, sent_at timestamptz, error text, snapshot jsonb)`);
}
export async function loadClubZWeek(db, start) {
  const range = weekRange(start);
  const { rows } = await db.query(`SELECT a.id, a.client_id, a.date::text AS date, a.time, a.end_time, a.status, a.status_note,
    c.full_name AS student, COALESCE(p.parent_name,'') AS parent_name,
    COALESCE(NULLIF(d.subject,''),p.subject,'') AS subject, COALESCE(d.notes,'') AS notes
    FROM appointments a JOIN clients c ON c.id=a.client_id
    LEFT JOIN club_z_students p ON p.client_id=c.id LEFT JOIN club_z_session_details d ON d.appointment_id=a.id
    WHERE lower(trim(c.category)) IN ('club z','club z!','club-z') AND a.date BETWEEN $1::date AND $2::date
    ORDER BY c.full_name,a.date,a.time,a.id`, [range.start, range.end]);
  const sessions = rows.map(row => ({ ...row, hours: sessionHours(row),
    needsFinalStatus: !row.status || pendingStatuses.has(row.status) }));
  const completed = sessions.filter(row => row.status === 'completed');
  const issues = completed.flatMap(row => [!row.parent_name.trim() && `${row.student}: add parent name`, !row.subject.trim() && `${row.student} (${row.date}): add subject`, !row.hours && `${row.student} (${row.date}): correct start/end time`].filter(Boolean));
  for (const row of sessions.filter(row => row.needsFinalStatus)) {
    issues.push(`Review Scheduled/Rescheduled/Confirmed sessions: ${row.student} on ${row.date} at ${String(row.time).slice(0,5)} is ${row.status || 'scheduled'}. Choose its final status before emailing.`);
  }
  const delivery = await db.query('SELECT state,sent_at,error FROM club_z_deliveries WHERE week_start=$1', [start]);
  return { ...range, sessions, completed, issues, weekEnded: moment.tz(TZ).format('YYYY-MM-DD') > range.end,
    total: Math.round(completed.reduce((sum,row) => sum + (row.hours || 0) * 25, 0) * 100) / 100, delivery: delivery.rows[0] || null };
}

export async function createClubZPdf(report) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margin: 45, autoFirstPage: false });
    const chunks = []; doc.on('data', chunk => chunks.push(chunk)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
    const text = (value,x,y,width=500,size=11) => {
      const content=String(value || '');
      doc.font('Helvetica').fillColor('black');
      while(size>6 && doc.fontSize(size).heightOfString(content,{width})>28) size-=0.5;
      doc.fontSize(size);
      // Fail visibly rather than email a report with silently clipped names or notes.
      if(doc.heightOfString(content,{width})>40) throw new Error('Report text is too long. Shorten the student name, subject, or notes.');
      doc.text(content,x,y,{width,height:40});
    };
    const groups = new Map();
    for (const row of report.completed) { if (!groups.has(row.client_id)) groups.set(row.client_id,[]); groups.get(row.client_id).push(row); }
    for (const rows of groups.values()) for (let offset=0; offset<rows.length; offset+=3) {
      doc.addPage(); text(report.draft ? 'DRAFT — Weekly Tutoring Report' : 'Weekly Tutoring Report',45,45,520,18);
      text(`Week of ${report.start} - ${report.end}`,45,75); text(`Student: ${rows[0].student}`,45,105); text('Tutor: Caitlyn Myland',45,135);
      rows.slice(offset,offset+3).forEach((row,index) => {
        const y=180+index*180; doc.rect(45,y,522,170).stroke();
        text(`Subject Area(s): ${row.subject}`,58,y+12,490); text(`Session Date: ${row.date}    Start: ${row.time.slice(0,5)}    End: ${row.end_time.slice(0,5)}`,58,y+43,490);
        text("Adult's Signature: ________________________________________",58,y+73);
        text("Tutor's Signature:",58,y+103,105);
        if (!report.draft) doc.image(signaturePath,164,y+80,{width:94,height:50.6});
        text(`Tutor Notes: ${row.notes}`,58,y+133,490);
      });
    }
    const students=[...groups.values()];
    for(let offset=0; offset<Math.max(students.length,1); offset+=12) {
      doc.addPage(); text(report.draft ? 'DRAFT — INVOICE' : 'INVOICE',45,45,520,20); text(`Invoice: CZ-${report.start}${offset ? `-${offset/12+1}` : ''}    Week: ${report.start} - ${report.end}`,45,80);
      text('From: Caitlyn Myland\n1030 NW 200th Ter, Miami, FL 33169\n(305) 467-3463',45,115);
      text('Bill To: Club Z! In Home Tutoring\n9195 Collins Ave Suite #310\nSurfside, FL 33154',45,180);
      text('Student / Parent',45,250,185); text('Dates tutored',235,250,155); text('Hours',395,250,50); text('Rate',450,250,45); text('Due',505,250,60);
      students.slice(offset,offset+12).forEach((rows,index) => {const y=280+index*32; const hours=rows.reduce((sum,row)=>sum+row.hours,0); text(`${rows[0].student} / ${rows[0].parent_name}`,45,y,185,9); text(rows.map(row=>row.date.slice(5)).join(', '),235,y,155,9); text(hours.toFixed(2),395,y,50,10); text('$25',450,y,45,10); text(`$${(hours*25).toFixed(2)}`,505,y,60,10);});
      text(`Total invoice amount: $${report.total.toFixed(2)}`,45,710,520,13);
    }
    doc.end();
  });
}

export async function sendClubZWeek(pool, sendMail, start) {
  const db=await pool.connect(); let locked=false;
  try {
    locked=(await db.query('SELECT pg_try_advisory_lock(72401935) AS locked')).rows[0].locked;
    if(!locked) throw new Error('Another Club Z delivery is running.');
    const report=await loadClubZWeek(db,start);
    if(report.delivery?.state==='sent') return { alreadySent:true };
    if(report.delivery?.state==='sending') throw new Error('Delivery outcome is uncertain. Check the sent mailbox before retrying.');
    if(!report.weekEnded) throw new Error('This week has not ended yet.');
    if(report.issues.length) throw new Error(report.issues.join('; '));
    if(!report.completed.length) throw new Error('No completed Club Z sessions for this week.');
    const content=await createClubZPdf(report);
    await db.query(`INSERT INTO club_z_deliveries(week_start,state,snapshot) VALUES($1,'sending',$2::jsonb)
      ON CONFLICT(week_start) DO UPDATE SET state='sending',error=NULL,snapshot=EXCLUDED.snapshot`,[start,JSON.stringify(report)]);
    // Keep 'sending' on transport errors: SMTP may have accepted the message before disconnecting.
    try { await sendMail({to:'clubzbrowardmiami@gmail.com',subject:`Club Z weekly attendance and invoice: ${report.start} - ${report.end}`,text:`Attached are the completed-session attendance reports and invoice for ${report.start} through ${report.end}. Total: $${report.total.toFixed(2)}. Tutor signature included; adult signature lines remain available for signing.`,attachments:[{filename:`Club-Z-${start}.pdf`,content}]}); }
    catch(error) {await db.query('UPDATE club_z_deliveries SET error=$2 WHERE week_start=$1',[start,error.message]); throw error;}
    await db.query("UPDATE club_z_deliveries SET state='sent',sent_at=now(),error=NULL WHERE week_start=$1",[start]);
    return {sent:true};
  } finally {if(locked) await db.query('SELECT pg_advisory_unlock(72401935)'); db.release();}
}

export default function createClubZRouter(pool,secret,sendMail) {
  const router=express.Router();
  router.use(async(req,res,next)=>{try {const payload=jwt.verify(String(req.headers.authorization||'').replace(/^Bearer\s+/i,''),secret);const user=await pool.query('SELECT role FROM users WHERE id=$1',[payload.userId]);if(user.rows[0]?.role!=='admin') return res.status(403).json({error:'Admin account required.'});next();}catch{res.status(401).json({error:'Please sign in again.'});}});
  const handle=fn=>async(req,res)=>{try{await fn(req,res);}catch(error){res.status(400).json({error:error.message});}};
  router.get('/',handle(async(req,res)=>res.json({...await loadClubZWeek(pool,req.query.week||previousWeek()),...(await pool.query('SELECT enabled,first_week::text AS first_week FROM club_z_settings WHERE id=1')).rows[0]})));
  router.put('/settings',handle(async(req,res)=>{if(typeof req.body.enabled!=='boolean') throw new Error('Choose enabled or disabled.');await pool.query('UPDATE club_z_settings SET enabled=$1 WHERE id=1',[req.body.enabled]);res.json({saved:true});}));
  router.put('/details',handle(async(req,res)=>{
    const {id,parent_name,subject,notes}=req.body;
    if(!Number.isSafeInteger(id)||[parent_name,subject,notes].some(v=>typeof v!=='string'||v.length>500)) throw new Error('Enter valid details (up to 500 characters).');
    const {rows}=await pool.query("SELECT a.client_id FROM appointments a JOIN clients c ON c.id=a.client_id WHERE a.id=$1 AND lower(trim(c.category)) IN ('club z','club z!','club-z')",[id]);
    if(!rows.length) throw new Error('Club Z session not found.');
    await pool.query('INSERT INTO club_z_students(client_id,parent_name,subject) VALUES($1,$2,$3) ON CONFLICT(client_id) DO UPDATE SET parent_name=EXCLUDED.parent_name,subject=EXCLUDED.subject',[rows[0].client_id,parent_name,subject]);
    await pool.query('INSERT INTO club_z_session_details(appointment_id,subject,notes) VALUES($1,$2,$3) ON CONFLICT(appointment_id) DO UPDATE SET subject=EXCLUDED.subject,notes=EXCLUDED.notes',[id,subject,notes]);res.json({saved:true});
  }));
  router.get('/pdf',handle(async(req,res)=>{
    const report=await loadClubZWeek(pool,req.query.week);
    const draft = req.query.draft === '1';
    if (!draft && report.issues.length) throw new Error(report.issues.join('; '));
    const completed = draft ? report.completed.filter(row => row.hours) : report.completed;
    if (!completed.length) throw new Error('No completed sessions with valid start and end times to download.');
    const total = Math.round(completed.reduce((sum, row) => sum + row.hours * 25, 0) * 100) / 100;
    res.type('pdf').send(await createClubZPdf({ ...report, draft, completed, total }));
  }));
  router.post('/send',handle(async(req,res)=>res.json(await sendClubZWeek(pool,sendMail,req.body.week))));
  return router;
}
