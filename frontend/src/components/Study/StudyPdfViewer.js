import React, { useEffect, useRef, useState } from 'react';
import { getDocument } from './studyPdfEngine';

export default function StudyPdfViewer({ file }) {
  const pagesRef = useRef(null);
  const [status, setStatus] = useState('Loading PDF…');

  useEffect(() => {
    const container = pagesRef.current;
    let loading;
    let disposed = false;
    let renderTask;
    setStatus('Loading PDF…');
    container.replaceChildren();

    const render = async () => {
      try {
        const data = new Uint8Array(await file.arrayBuffer());
        if (disposed) return;
        loading = getDocument({ data });
        const pdf = await loading.promise;
        for (let number = 1; number <= pdf.numPages; number += 1) {
          if (disposed) return;
          const page = await pdf.getPage(number);
          if (disposed) return;
          const original = page.getViewport({ scale: 1 });
          const width = Math.max(1, container.clientWidth - 32);
          const viewport = page.getViewport({ scale: Math.min(width / original.width, 1.5) });
          const ratio = Math.min(window.devicePixelRatio || 1, 2);
          const canvas = document.createElement('canvas');
          canvas.width = Math.ceil(viewport.width * ratio);
          canvas.height = Math.ceil(viewport.height * ratio);
          canvas.style.width = `${viewport.width}px`;
          canvas.setAttribute('role', 'img');
          canvas.setAttribute('aria-label', `Page ${number} of ${pdf.numPages}`);
          container.appendChild(canvas);
          renderTask = page.render({ canvas, viewport,
            transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0] });
          await renderTask.promise;
          page.cleanup();
          if (!disposed) setStatus(number === pdf.numPages ? `${pdf.numPages} page${pdf.numPages === 1 ? '' : 's'}` : `Loading page ${number + 1} of ${pdf.numPages}…`);
        }
      } catch {
        if (!disposed) setStatus('Could not preview this PDF. You can still download the original.');
      }
    };
    render();
    return () => {
      disposed = true;
      renderTask?.cancel();
      loading?.destroy().catch(() => {});
    };
  }, [file]);

  return <div className="study-pdf-viewer"><p role="status">{status}</p><div className="study-pdf-pages" ref={pagesRef} /></div>;
}
