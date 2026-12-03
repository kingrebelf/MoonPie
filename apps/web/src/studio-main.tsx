/**
 * The focused single-studio entry (`studio.html`), served by `studio:<kind>` listeners: one studio, authenticated
 * with an API key, no app shell, no router, no session.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@moonpie/ui/styles.css';
import './app/app.css';
import { ThemeProvider, initTheme } from '@moonpie/ui';
import { initApi } from './api';
import { StudioApp } from './studio/StudioApp';
import { watchForNewBuild } from './app/stale-build';

initTheme();
watchForNewBuild();

void initApi().then(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <ThemeProvider>
        <StudioApp />
      </ThemeProvider>
    </StrictMode>,
  );
});
