import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

export default function ClubZReports() {
  const api = process.env.REACT_APP_API_URL || 'http://localhost:3001';
  const base = `${api}/api/club-z-reports`;
  const [week,setWeek]=useState(''); const [report,setReport]=useState(null); const [message,setMessage]=useState(''); const [busy,setBusy]=useState(false);
  const [drafts, setDrafts] = useState({});
  const hasEdits = Object.keys(drafts).length > 0;
  const request=async(path='',method='GET',body,root=base)=>{
    const response=await fetch(`${root}${path}`,{method,headers:{Authorization:`Bearer ${localStorage.getItem('portalToken')||''}`,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
    if(!response.ok){const error=await response.json();throw new Error(error.error||'Club Z request failed.');} return response;
  };
  const load=async(value=week)=>{const data=await(await request(value?`?week=${value}`:'')).json();setReport(data);setWeek(data.start);};
  useEffect(()=>{load().catch(error=>setMessage(error.message));},[]); // eslint-disable-line react-hooks/exhaustive-deps
  const act=async(fn)=>{setBusy(true);setMessage('');try{await fn();}catch(error){setMessage(error.message);}finally{setBusy(false);}};
  const edit=(id,key,value)=>setDrafts(current=>({...current,[id]:{...current[id],[key]:value}}));
  const isDraft = Boolean(report && (report.issues.length || !report.weekEnded));
  const canDownload = report?.completed.some(row => row.hours);
  const deliveryState = report?.delivery?.state;
  const saveDetails = row => act(async () => {
    const { id, parent_name, subject, notes } = { ...row, ...drafts[row.id] };
    await request('/details','PUT',{id,parent_name,subject,notes});
    setDrafts(current => {
      const remaining = { ...current };
      delete remaining[id];
      return remaining;
    });
    await load(report.start);
    setMessage('Details saved.');
  });
  const updateStatus = (row, status) => act(async () => {
    await request(`/${row.id}/status`, 'PATCH', { status, note: row.status_note || '' }, `${api}/appointments`);
    await load(report.start);
    setMessage('Session status saved.');
  });
  return <section className="finance-panel" style={{padding:24,marginBottom:24}}>
    <h2>Club Z weekly reports</h2>
    <p>Attendance and invoice to clubzbrowardmiami@gmail.com. Completed sessions only, $25/hour. Monday 9 AM Eastern for the previous Monday–Sunday; retries hourly if details need attention.</p>
    <p>Add parent names, subjects, and notes below and save each edited row. You can also finalize pending sessions here or in <Link to="/admin/scheduling-page">Schedule</Link>.</p>
    <label>Week starting Monday <input type="date" value={week} disabled={busy} onChange={event=>setWeek(event.target.value)}/></label>{' '}
    <button disabled={busy || hasEdits} onClick={()=>act(()=>load())}>Load week</button>
    {report&&<>
      <p><label><input type="checkbox" checked={report.enabled} disabled={busy} onChange={event=>{const enabled=event.target.checked;act(async()=>{await request('/settings','PUT',{enabled});setReport(current=>({...current,enabled}));});}}/> Automatically email weekly reports</label></p>
      <p>Automatic reporting starts with the week of {report.first_week}. Earlier weeks can be emailed manually after review.</p>
      <p>{report.start} – {report.end} · {report.completed.length} completed · ${report.total.toFixed(2)} · {report.delivery?.state||'Not sent'}</p>
      {report.delivery?.error&&<p role="alert">{report.delivery.error}</p>}
      <div style={{overflowX:'auto'}}><table><thead><tr><th>Student / session</th><th>Parent</th><th>Subject</th><th>Notes</th><th/></tr></thead>
        <tbody>{report.sessions.map(row=><tr key={row.id}>
          <td>{row.student}<br/>{row.date} {String(row.time).slice(0,5)} · {row.status || 'scheduled'}
            {row.needsFinalStatus && <><br/><select aria-label={`Final status for ${row.student} on ${row.date} at ${row.time}`}
              value="" disabled={busy} onChange={event=>updateStatus(row,event.target.value)}>
              <option value="" disabled>Set final status</option>
              <option value="completed">Completed</option>
              <option value="not_completed">Not completed</option>
              <option value="no_show">No-show</option>
            </select></>}
          </td>
          {['parent_name','subject','notes'].map(key=><td key={key}><input aria-label={`${key} for ${row.student} ${row.date} at ${row.time}`}
            maxLength={500} disabled={busy} value={drafts[row.id]?.[key] ?? row[key]} onChange={event=>edit(row.id,key,event.target.value)}/></td>)}
          <td><button disabled={busy || !drafts[row.id]} onClick={()=>saveDetails(row)}>Save</button>
            {drafts[row.id] && <button disabled={busy} onClick={()=>setDrafts(current=>{
              const remaining = { ...current };
              delete remaining[row.id];
              return remaining;
            })}>Discard edits</button>}
          </td>
        </tr>)}</tbody></table></div>
      {report.issues.length>0&&<ul>{report.issues.map((issue,index)=><li key={index}>{issue}</li>)}</ul>}
      {hasEdits && <p role="status">Save or discard your edited rows before downloading or emailing.</p>}
      {!report.weekEnded && <p>Email becomes available after the week ends.</p>}
      {deliveryState === 'sent' && <p>This week has already been emailed.</p>}
      {deliveryState === 'sending' && <p>Check the sent mailbox before retrying. The previous delivery outcome is uncertain.</p>}
      {!canDownload && <p>Add a completed session with valid start and end times to download a report.</p>}
      {isDraft && canDownload && <p>The draft includes completed sessions with valid times and leaves the tutor signature blank.</p>}
      <button disabled={busy||hasEdits||!canDownload} onClick={()=>act(async()=>{const response=await request(`/pdf?week=${report.start}${isDraft?'&draft=1':''}`);const url=URL.createObjectURL(await response.blob());const link=document.createElement('a');link.href=url;link.download=`Club-Z-${report.start}${isDraft?'-draft':''}.pdf`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);})}>{isDraft?'Download draft PDF':'Download PDF'}</button>{' '}
      <button disabled={busy||hasEdits||!report.completed.length||isDraft||['sent','sending'].includes(deliveryState)} onClick={()=>act(async()=>{const result=await(await request('/send','POST',{week:report.start})).json();await load(report.start);setMessage(result.alreadySent?'Already emailed.':'Emailed to Club Z.');})}>Email this week to Club Z</button>
    </>}
    {message&&<p role="status">{message}</p>}
  </section>;
}
