import React from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { FaClipboardList, FaFileAlt, FaFileInvoice } from 'react-icons/fa';
import ClubZReports from './ClubZReports';

export default function AdminForms() {
  const [params] = useSearchParams();
  if (params.get('form') === 'club-z') {
    return <main className="hub-workspace">
      <Link to="/admin/forms">← All forms</Link>
      <ClubZReports />
    </main>;
  }

  return <main className="hub-workspace">
    <header className="hub-header"><div><h1>Forms</h1></div></header>
    <div className="hub-grid">
      <Link className="hub-card" to="/admin/intake-forms">
        <span className="hub-icon gold"><FaClipboardList /></span>
        <div><strong>Intake forms</strong><p>Review submitted tutoring and tech intake forms.</p></div>
      </Link>
      <Link className="hub-card" to="/admin/mentors-log">
        <span className="hub-icon indigo"><FaFileAlt /></span>
        <div><strong>United Mentors session log</strong><p>Open the mentor session form.</p></div>
      </Link>
      <Link className="hub-card" to="/admin/forms?form=club-z">
        <span className="hub-icon teal"><FaFileInvoice /></span>
        <div><strong>Club Z weekly reports</strong><p>Review attendance, download PDFs, and email weekly invoices.</p></div>
      </Link>
    </div>
  </main>;
}
