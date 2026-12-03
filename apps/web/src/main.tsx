import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@moonpie/ui/styles.css';
import './app/app.css';
import { ThemeProvider, initTheme } from '@moonpie/ui';
import { configureTransport, initApi } from './api';
import { App } from './app/App';
import { watchForNewBuild } from './app/stale-build';

initTheme();
watchForNewBuild();

// `/v1/*` goes through the server's `/api/v1/*` alias: behind the tunnel `/v1/*` of this hostname may reach an
// API-key-only listener, where the session cookie is not accepted. The mock serves `/v1/*` directly.
if (import.meta.env.VITE_MOCK !== '1') configureTransport({ prefix: '/api' });

void initApi().then(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ThemeProvider>
        <App />
      </ThemeProvider>
    </StrictMode>,
  );
});
