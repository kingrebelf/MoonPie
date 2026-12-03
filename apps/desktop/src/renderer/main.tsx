import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@moonpie/ui/styles.css';
import './styles/app.css';
import App from './App';
import { AppProviders } from './Root';
import { platform } from './lib/ipc';
import { startDesktopExtras } from './lib/desktop-extras';

// macOS draws its own window buttons (traffic lights) over the title bar; styles/app.css makes room for them.
document.documentElement.dataset.platform = platform;
// Links opened from outside (moonpie://new) and other desktop extras.
startDesktopExtras();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AppProviders>
      <App />
    </AppProviders>
  </StrictMode>,
);
