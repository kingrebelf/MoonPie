/**
 * The visitor's page of a share link (`share.html`, served at `/s/<token>`; docs/SHARE-SLICES.md): one result or one
 * collection, read-only. No app shell, no router, no session, no API key: the only thing it can call is
 * `/api/share/<token>*`, with plain `fetch`.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@moonpie/ui/styles.css';
import { SharePage } from './share/SharePage';
import { tokenFromLocation } from './share/client';

async function boot(): Promise<void> {
  // Mock mode only (never in a real build): the in-app mock server answers `/api/share/*`.
  if (import.meta.env.VITE_MOCK === '1') await (await import('./api/mock')).installMock();
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <SharePage token={tokenFromLocation(window.location)} />
    </StrictMode>,
  );
}

void boot();
