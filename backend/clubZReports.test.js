import test from 'node:test';
import assert from 'node:assert/strict';
import { previousWeek, weekRange, sessionHours, sendClubZWeek, loadClubZWeek, createClubZPdf } from './clubZReports.js';

test('Eastern weeks cross DST and year boundaries correctly',()=>{
  assert.equal(previousWeek(new Date('2026-11-02T13:00:00Z')),'2026-10-26');
  assert.deepEqual(weekRange('2026-12-28'),{start:'2026-12-28',end:'2027-01-03'});
  assert.throws(()=>weekRange('2026-11-03'));
});
test('duration rejects missing and reversed end times',()=>{
  assert.equal(sessionHours({time:'17:00',end_time:'18:30'}),1.5);
  assert.equal(sessionHours({time:'17:00'}),null);
  assert.equal(sessionHours({time:'17:00',end_time:'16:00'}),null);
});
const row={id:1,client_id:1,date:'2026-10-27',student:'Example Student',parent_name:'Example Parent',subject:'Math',notes:'Fractions',time:'17:00',end_time:'18:00',status:'completed'};
function database(sessions=[row],state=null) {
  const db={release(){},async query(sql){
    if(sql.includes('pg_try')) return {rows:[{locked:true}]};
    if(sql.includes('FROM appointments a')) return {rows:sessions};
    if(sql.includes('SELECT state')) return {rows:state?[{state}]:[]};
    return {rows:[]};
  }};return {...db,connect:async()=>db};
}
test('unreviewed booked sessions block an invoice and are not billed',async()=>{
  const report=await loadClubZWeek(database([row,{...row,id:2,status:'scheduled'}]),'2026-10-26');
  assert.equal(report.total,25);assert.equal(report.completed.length,1);assert.equal(report.issues.length,1);
  assert.match(report.issues[0], /Example Student on 2026-10-27 at 17:00/);
  assert.equal(report.sessions[1].needsFinalStatus, true);
  await assert.rejects(()=>sendClubZWeek(database([row,{...row,id:2,status:'scheduled'}]),()=>assert.fail('must not send'),'2026-10-26'),/Review Scheduled/);
});
test('draft PDF contains attendance and invoice pages without the tutor signature',async()=>{
  const pdf=await createClubZPdf({start:'2026-10-26',end:'2026-11-01',total:25,draft:true,completed:[{...row,hours:1}]});
  assert.doesNotMatch(pdf.toString('latin1'),/\/Subtype \/Image/);
  assert.match(pdf.toString('latin1'),/\/Count 2/);
});
test('sent and uncertain deliveries never resend',async()=>{
  assert.deepEqual(await sendClubZWeek(database([row],'sent'),()=>assert.fail('must not send'),'2026-10-26'),{alreadySent:true});
  await assert.rejects(()=>sendClubZWeek(database([row],'sending'),()=>assert.fail('must not send'),'2026-10-26'),/uncertain/);
});
test('signed PDF includes the signature image and paginates four sessions',async()=>{
  const pdf=await createClubZPdf({start:'2026-10-26',end:'2026-11-01',total:100,completed:Array.from({length:4},()=>({...row,hours:1}))});
  const content=pdf.toString('latin1');
  assert.ok(content.startsWith('%PDF-'));
  assert.match(content,/\/Subtype \/Image/);
  assert.match(content,/\/Count 3/);
});
test('email receives signed PDF and is recorded only after successful delivery',async()=>{
  const pool=database(); const queries=[]; const connect=pool.connect;
  pool.connect=async()=>{const db=await connect();const query=db.query;db.query=async(...args)=>{queries.push(args[0]);return query(...args);};return db;};
  let sent=false;
  const result=await sendClubZWeek(pool,async message=>{
    assert.equal(message.to,'clubzbrowardmiami@gmail.com');
    assert.ok(message.attachments[0].content.toString('latin1').includes('/Subtype /Image'));
    assert.ok(!queries.some(sql=>sql.includes("SET state='sent'")));sent=true;
  },'2026-10-26');
  assert.ok(sent);assert.deepEqual(result,{sent:true});assert.ok(queries.some(sql=>sql.includes("SET state='sent'")));
});
test('SMTP uncertainty preserves sending state and releases lock',async()=>{
  const pool=database();const queries=[];const connect=pool.connect;
  pool.connect=async()=>{const db=await connect();const query=db.query;db.query=async(...args)=>{queries.push(args[0]);return query(...args);};return db;};
  await assert.rejects(()=>sendClubZWeek(pool,async()=>{throw new Error('SMTP disconnect');},'2026-10-26'),/SMTP disconnect/);
  assert.ok(queries.some(sql=>sql.includes('SET error=')));
  assert.ok(!queries.some(sql=>sql.includes("SET state='sent'")));
  assert.ok(queries.some(sql=>sql.includes('pg_advisory_unlock')));
});
