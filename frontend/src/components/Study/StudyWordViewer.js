import React, { useEffect, useState } from 'react';

const allowedTags = [
  'a', 'b', 'blockquote', 'br', 'code', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'hr', 'i', 'img', 'li', 'ol', 'p', 'pre', 's', 'strong', 'sub', 'sup',
  'table', 'tbody', 'td', 'th', 'thead', 'tr', 'u', 'ul',
];

export default function StudyWordViewer({ file }) {
  const [preview, setPreview] = useState(null);
  useEffect(() => {
    let closed = false;
    setPreview(null);
    async function load() {
      try {
        const [{ default: mammoth }, { default: DOMPurify }, arrayBuffer] = await Promise.all([
          import('mammoth'), import('dompurify'), file.arrayBuffer(),
        ]);
        const { value } = await mammoth.convertToHtml({ arrayBuffer }, {
          convertImage: mammoth.images.imgElement(async image => {
            if (!/^image\/(?:png|jpeg|gif|webp|bmp)$/.test(image.contentType)) return {};
            return { src: `data:${image.contentType};base64,${await image.readAsBase64String()}` };
          }),
        });
        if (!DOMPurify.isSupported) throw new Error('This browser cannot render the document safely.');
        const html = DOMPurify.sanitize(value, {
          ALLOWED_TAGS: allowedTags,
          ALLOWED_ATTR: ['alt', 'src', 'colspan', 'rowspan'],
          ALLOW_DATA_ATTR: false,
          ALLOW_ARIA_ATTR: false,
        });
        if (!closed) setPreview({ html });
      } catch {
        if (!closed) setPreview({ error: 'This Word document could not be previewed. You can still download the original.' });
      }
    }
    load();
    return () => { closed = true; };
  }, [file]);

  if (!preview || preview.error || !preview.html) {
    return <p className="study-word-viewer" role="status">
      {preview ? preview.error || 'There is no content to preview in this document.' : 'Loading Word document…'}
    </p>;
  }
  return <article className="study-word-viewer" aria-label="Word document preview"
    dangerouslySetInnerHTML={{ __html: preview.html }} />;
}
