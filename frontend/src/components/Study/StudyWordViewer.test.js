import React from 'react';
import { render, screen } from '@testing-library/react';
import mammoth from 'mammoth';
import StudyWordViewer from './StudyWordViewer';

jest.mock('mammoth', () => ({
  convertToHtml: jest.fn(),
  images: { imgElement: jest.fn() },
}));

const file = { arrayBuffer: async () => new ArrayBuffer(1) };

test('renders the Word preview as readable markup and removes active content', async () => {
  mammoth.convertToHtml.mockResolvedValueOnce({
    value: '<h2>Algebra notes</h2><p><strong>Practice</strong></p><a href="javascript:void(0)">Link</a>',
  });
  render(<StudyWordViewer file={file} />);
  expect(await screen.findByRole('heading', { name: 'Algebra notes' })).toBeInTheDocument();
  expect(screen.getByText('Practice').tagName).toBe('STRONG');
  expect(screen.getByText('Link')).not.toHaveAttribute('href');
});

test('preserves the download option when conversion fails', async () => {
  mammoth.convertToHtml.mockRejectedValueOnce(new Error('Invalid document'));
  render(<StudyWordViewer file={file} />);
  expect(await screen.findByText(/still download the original/i)).toBeInTheDocument();
});
