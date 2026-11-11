import React, { useEffect, useState } from 'react';

export default function ClubZReports() {
  const base = `${process.env.REACT_APP_API_URL || 'http://localhost:3001'}/api/club-z-reports`;
  const [week,setWeek]=useState(''); const [report,setReport]=useState(null); const [message,setMessage]=useState(''); const [busy,setBusy]=useState(false);
  const request=async(path='',method='GET',body)=>{
    const response=await fetch(`${base}${path}`,{method,headers:{Authorization:`Bearer ${localStorage.getItem('portalToken')||''}`,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
    if(!response.ok){const error=await response.json();throw new Error(error.error||'Club Z request failed.');} return response;
  };
  const load=async(value=week)=>{const data=await(await request(value?`?week=${value}`:'')).json();setReport(data);setWeek(data.start);};
  useEffect(()=>{load().catch(error=>setMessage(error.message));},[]); // eslint-disable-line react-hooks/exhaustive-deps
  const act=async(fn)=>{setBusy(true);setMessage('');try{await fn();}catch(error){setMessage(error.message);}finally{setBusy(false);}};
  const edit=(id,key,value)=>setReport(current=>({...current,sessions:current.sessions.map(row=>row.id===id?{...row,[key]:value}:row)}));
  return <section className="finance-panel" style={{padding:24,marginBottom:24}}>
    <h2>Club Z weekly reports</h2>
    <p>Attendance and invoice to clubzbrowardmiami@gmail.com. Completed sessions only, $25/hour. Monday 9 AM Eastern for the previous Monday–Sunday; retries hourly if details need attention.</p>
    <p>Review session statuses in Schedule. Add parent names, subjects, and notes below. Your tutor signature is included automatically; adult signature lines remain blank.</p>
    <label>Week starting Monday <input type="date" value={week} disabled={busy} onChange={event=>setWeek(event.target.value)}/></label>{' '}
    <button disabled={busy} onClick={()=>act(()=>load())}>Load week</button>
    {report&&<>
      <p><label><input type="checkbox" checked={report.enabled} disabled={busy} onChange={event=>{const enabled=event.target.checked;act(async()=>{await request('/settings','PUT',{enabled});setReport(current=>({...current,enabled}));});}}/> Automatically email weekly reports</label></p>
      <p>Automatic reporting starts with the week of {report.first_week}. Earlier weeks can be emailed manually after review.</p>
      <p>{report.start} – {report.end} · {report.completed.length} completed · ${report.total.toFixed(2)} · {report.delivery?.state||'Not sent'}</p>
      {report.delivery?.error&&<p role="alert">{report.delivery.error}</p>}
      <div style={{overflowX:'auto'}}><table><thead><tr><th>Student / session</th><th>Parent</th><th>Subject</th><th>Notes</th><th/></tr></thead><tbody>{report.sessions.map(row=><tr key={row.id}><td>{row.student}<br/>{row.date} {String(row.time).slice(0,5)} · {row.status}</td>{['parent_name','subject','notes'].map(key=><td key={key}><input aria-label={`${key} for ${row.student} ${row.date}`} maxLength={500} value={row[key]} onChange={event=>edit(row.id,key,event.target.value)}/></td>)}<td><button disabled={busy} onClick={()=>act(async()=>{await request('/details','PUT',{id:row.id,parent_name:row.parent_name,subject:row.subject,notes:row.notes});await load(report.start);setMessage('Details saved.');})}>Save</button></td></tr>)}</tbody></table></div>
      {report.issues.length>0&&<ul>{report.issues.map((issue,index)=><li key={index}>{issue}</li>)}</ul>}
      <button disabled={busy||!report.completed.length||report.issues.length>0} onClick={()=>act(async()=>{const response=await request(`/pdf?week=${report.start}`);const url=URL.createObjectURL(await response.blob());const link=document.createElement('a');link.href=url;link.download=`Club-Z-${report.start}.pdf`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);})}>Download PDF</button>{' '}
      <button disabled={busy||!report.completed.length||report.issues.length>0||['sent','sending'].includes(report.delivery?.state)} onClick={()=>act(async()=>{const result=await(await request('/send','POST',{week:report.start})).json();await load(report.start);setMessage(result.alreadySent?'Already emailed.':'Emailed to Club Z.');})}>Email this week to Club Z</button>
    </>}
    {message&&<p role="status">{message}</p>}
  </section>;
}
