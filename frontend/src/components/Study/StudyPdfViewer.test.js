import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import StudyPdfViewer from './StudyPdfViewer';
import { getDocument } from './studyPdfEngine';

jest.mock('./studyPdfEngine', () => ({ getDocument: jest.fn() }));

afterEach(() => jest.restoreAllMocks());

test('renders every page of a multipage PDF and releases it when closed', async () => {
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({});
  const page = {
    getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }),
    render: jest.fn(() => ({ promise: Promise.resolve(), cancel: jest.fn() })),
    cleanup: jest.fn(),
  };
  const pdf = { numPages: 3, getPage: jest.fn(async () => page) };
  const destroy = jest.fn();
  getDocument.mockReturnValue({ promise: Promise.resolve(pdf), destroy });
  const { unmount } = render(<StudyPdfViewer url="blob:multipage" />);
  await screen.findByText('3 pages');
  expect(pdf.getPage.mock.calls).toEqual([[1], [2], [3]]);
  for (let number = 1; number <= 3; number += 1) {
    expect(screen.getByRole('img', { name: `Page ${number} of 3` })).toBeTruthy();
  }
  expect(page.render).toHaveBeenCalledTimes(3);
  unmount();
  expect(destroy).toHaveBeenCalledTimes(1);
});

test('explains how to access a PDF if previewing fails', async () => {
  getDocument.mockReturnValue({ promise: Promise.reject(new Error('Invalid PDF')), destroy: jest.fn() });
  render(<StudyPdfViewer url="blob:invalid" />);
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Download it to view all pages.'));
});
