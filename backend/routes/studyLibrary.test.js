import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import PDFDocument from 'pdfkit';
import createStudyLibraryRouter from './studyLibrary.js';

test('uploading and retrieving a multipage PDF preserves the entire original file', async () => {
  const doc = new PDFDocument();
  const chunks = [];
  doc.on('data', chunk => chunks.push(chunk));
  const finished = new Promise(resolve => doc.on('end', resolve));
  for (let page = 1; page <= 3; page += 1) {
    if (page > 1) doc.addPage();
    doc.text(`Study notes page ${page}`);
  }
  doc.end();
  await finished;
  const original = Buffer.concat(chunks);
  let saved;
  const pool = { query: async (sql, args) => {
    if (sql.startsWith('SELECT id, role FROM users')) return { rowCount: 1, rows: [{ id: 1, role: 'admin' }] };
    if (sql.startsWith('SELECT id FROM study_folders')) return { rowCount: 1, rows: [{ id: 1 }] };
    if (sql.startsWith('INSERT INTO study_materials')) {
      saved = { id: 1, file_name: args[5], mime_type: args[6], file_data: args[7] };
      return { rows: [{ id: 1 }] };
    }
    if (sql.startsWith('SELECT file_name, mime_type, file_data')) return { rowCount: 1, rows: [saved] };
    return { rowCount: 0, rows: [] };
  } };
  const app = express();
  app.use('/study', createStudyLibraryRouter(pool, 'test-secret'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/study`;
  const headers = { Authorization: `Bearer ${jwt.sign({ userId: 1 }, 'test-secret')}` };
  try {
    const body = new FormData();
    body.append('title', 'Three pages');
    body.append('kind', 'notes');
    body.append('folderId', '1');
    body.append('file', new Blob([original], { type: 'application/pdf' }), 'three-pages.pdf');
    const upload = await fetch(`${base}/materials`, { method: 'POST', headers, body });
    assert.equal(upload.status, 201);
    assert.deepEqual(saved.file_data, original);
    const download = await fetch(`${base}/materials/1/file`, { headers });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'application/pdf');
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), original);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
