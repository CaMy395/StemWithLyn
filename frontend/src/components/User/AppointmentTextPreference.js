import React, { useEffect, useState } from 'react';

const api = process.env.REACT_APP_API_URL || 'http://localhost:3001';

async function request(clientId, options) {
  const response = await fetch(`${api}/api/appointment-text-preferences?clientId=${encodeURIComponent(clientId)}`, {
    ...options,
    headers: { Authorization: `Bearer ${localStorage.getItem('portalToken') || ''}`, 'Content-Type': 'application/json' },
  });
  if (!response.ok) throw new Error('Could not load or save your appointment text preference.');
  return response.json();
}

export default function AppointmentTextPreference({ clientId }) {
  const [preference, setPreference] = useState(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    request(clientId, { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setPreference(value);
    }).catch(error => { if (!controller.signal.aborted) setMessage(error.message); });
    return () => controller.abort();
  }, [clientId]);

  async function change(enabled) {
    setSaving(true);
    setMessage('');
    try {
      setPreference(await request(clientId, { method: 'PUT', body: JSON.stringify({ enabled }) }));
    } catch (error) { setMessage(error.message); }
    finally { setSaving(false); }
  }

  if (!preference?.available && !preference?.enabled) return message ? <p role="status">{message}</p> : null;
  return <section className="portal-card">
    <h2>Appointment confirmations</h2>
    <label><input type="checkbox" checked={preference.enabled}
      disabled={saving || (!preference.enabled && !preference.hasMobile)}
      onChange={event => change(event.target.checked)} /> Text me a link to confirm or cancel upcoming sessions</label>
    {!preference.hasMobile && <p>Add a valid U.S. mobile number to your profile to enable texts.</p>}
    {message && <p role="status">{message}</p>}
  </section>;
}
