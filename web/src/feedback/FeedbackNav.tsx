import { useEffect } from 'react';
import { registerPaletteSource } from '../palette/registry.ts';
import { go } from '../ui.tsx';
import { openReport } from './ReportButton.tsx';

/** ⌘K entries for Feedback (the Maintainer page's queue). */
export function useFeedbackPalette() {
  useEffect(() => registerPaletteSource('feedback', () => [
    { id: 'a:report', group: 'Actions', title: 'Report a problem', sub: 'About Workstation — context is attached', keywords: 'feedback bug issue', run: () => { openReport(); } },
    { id: 'f:page', group: 'Feedback', title: 'Open the Maintainer queue', sub: 'Feedback reports and PM proposals', keywords: 'feedback', run: () => go('/dev') },
  ]), []);
}
