import React, { useEffect, useState } from 'react';

const api = process.env.REACT_APP_API_URL || 'http://localhost:3001';

async function request(path = '', options = {}) {
  const response = await fetch(`${api}/api/campaign-preferences${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${localStorage.getItem('portalToken') || ''}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (!response.ok) throw new Error('Could not load or save campaign preferences. Please try again.');
  return response.json();
}

export function CampaignPreferences() {
  const [settings, setSettings] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    request('', { signal: controller.signal }).then(current => {
      if (controller.signal.aborted) return;
      setShowForm(current.eligible || current.email || current.sms);
      setSettings(current);
    }).catch(error => {
      if (!controller.signal.aborted) setMessage(error.message);
    });
    return () => controller.abort();
  }, []);

  async function save(event) {
    event.preventDefault();
    setSaving(true);
    setMessage('');
    try {
      const current = await request('', { method: 'PUT',
        body: JSON.stringify({ email: settings.email, sms: settings.sms }) });
      setSettings(current);
      setMessage('Campaign preferences saved.');
    } catch (error) { setMessage(error.message); }
    finally { setSaving(false); }
  }

  if (!settings || !showForm) {
    return message ? <p role="status" className="portal-card">{message}</p> : null;
  }
  return <section className="portal-card" aria-labelledby="campaign-preferences-heading">
    <h2 id="campaign-preferences-heading">Campaign preferences</h2>
    <p>Choose how you’d like to receive StemWithLyn news and tutoring offers. You can change either choice here at any time.</p>
    <form onSubmit={save}>
      <p><label><input type="checkbox" checked={settings.email}
        disabled={saving || ((!settings.eligible || !settings.canEmail) && !settings.email)}
        onChange={event => setSettings({ ...settings, email: event.target.checked })} /> Email me news and offers</label></p>
      <p><label><input type="checkbox" checked={settings.sms}
        disabled={saving || ((!settings.eligible || !settings.canSms) && !settings.sms)}
        onChange={event => setSettings({ ...settings, sms: event.target.checked })} /> Text me news and offers</label></p>
      {settings.eligible && !settings.canSms && <p>Add a valid U.S. mobile number to your client profile to opt in to texts.</p>}
      <button className="portal-book-cta" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save preferences'}</button>
    </form>
    {message && <p role="status">{message}</p>}
  </section>;
}

export function CampaignAudience() {
  const [recipients, setRecipients] = useState(null);
  const [message, setMessage] = useState('');

  async function load() {
    setMessage('Loading campaign audience…');
    try {
      setRecipients((await request('/audience')).recipients);
      setMessage('');
    } catch (error) {
      setRecipients(null);
      setMessage(error.message);
    }
  }

  return <section className="hub-intro" aria-labelledby="campaign-audience-heading">
    <h2 id="campaign-audience-heading">Campaign audience</h2>
    <button type="button" onClick={load}>Load or refresh opt-ins</button>
    {message && <p role="status">{message}</p>}
    {recipients && <>
      <p>{recipients.filter(person => person.email).length} email opt-ins · {recipients.filter(person => person.phone).length} SMS opt-ins</p>
      {recipients.length > 0 && <ul>{recipients.map(person => <li key={person.id}>
        <strong>{person.full_name}</strong>{person.email && <> · Email {person.email}</>}{person.phone && <> · SMS {person.phone}</>}
      </li>)}</ul>}
    </>}
  </section>;
}
