/**
 * The Oven Window's page in the Workflows hub: what it is, a live miniature of it, and the door to `/oven`.
 * The wall view itself is `pages/oven/OvenPage.tsx`.
 */
import { useState } from 'react';
import { Link } from 'react-router';
import { Expand, Flame, Play } from 'lucide-react';
import { Button, Callout } from '@moonpie/ui';
import { ovenSummary } from '@moonpie/shared';
import { api, useQuery } from '../../../api';
import { useAuth } from '../../../app/auth';
import { Page } from '../../../components/Page';
import { ExplainerDialog } from '../WorkflowsPage';
import { ovenFace } from '../../oven/model';
import entry from './workflow';
import './oven-window.css';

export default function OvenWindowPage() {
  const { has, role } = useAuth();
  const [watch, setWatch] = useState(false);
  const viewQ = useQuery('oven-view', (signal) => api.oven.view({ signal }), { refreshMs: 5000 });
  const off = viewQ.error !== null && !viewQ.data;
  const view = viewQ.data;
  return (
    <Page title="Oven Window" icon={<Flame size={20} />} description={entry.description} width="wide">
      <div className="ovw">
        <section className="ovw__main">
          <div className="ovw__actions">
            <Link className="mp-btn mp-btn--gold mp-btn--lg" to="/oven" data-testid="oven-open"><Expand size={17} aria-hidden /> Open the wall view</Link>
            <Button size="lg" variant="ghost" icon={<Play size={16} />} onClick={() => setWatch(true)}>How it works</Button>
          </div>
          {off ? (
            <Callout tone="warn" title="The Oven Window is switched off">An owner can switch it on under Settings, Generators, Oven Window.</Callout>
          ) : (
            <div className="ovw__now" aria-live="polite" data-testid="oven-now">
              <h2>Right now</h2>
              {!view ? <p>Looking into the ovens…</p> : (
                <>
                  <p className="ovw__summary">{ovenSummary(view)}{typeof view.power_w === 'number' ? ` · ${Math.round(view.power_w)} W` : ''}</p>
                  <ul>
                    {view.gpus.map((gpu) => {
                      const face = ovenFace(gpu);
                      return (
                        <li key={gpu.index} data-state={face.state}>
                          <span className="mp-num">GPU {gpu.index}</span>
                          <b>{face.title}</b>
                          <small>{face.progress !== null ? `${Math.round(face.progress * 100)}% · ` : ''}{face.line}{gpu.temp_c !== null ? ` · ${Math.round(gpu.temp_c)}°C` : ''}</small>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </div>
          )}
        </section>
        <aside className="ovw__side">
          <h2>Putting it on a wall</h2>
          <ol>
            <li>Open <code className="mp-mono">/oven</code> on the spare monitor, tablet or TV and sign in. Press <b>Wall mode</b> for full screen; the controls fade after a few seconds.</li>
            <li>For a screen that only watches, sign it in with a <b>viewer</b> account{role === 'owner' ? ' (Settings, Users)' : ''}: it sees how busy each oven is, and no names or pictures of anyone's work.</li>
            <li>Signed in as you, it shows your own jobs by name and your finished results on the shelf. Other people's jobs appear as "a picture" or "a song", never with their words.</li>
          </ol>
          <h2>What it never shows</h2>
          <ul>
            <li>Incognito jobs, at all.</li>
            <li>Pictures, when <b>Names only</b> is on (a button on the screen; an owner can set it for every screen).</li>
            <li>Anything you can click to change the server. It is a window, not a control panel.</li>
          </ul>
          {has('admin') && <p className="ovw__owner">Owner settings: <Link to="/settings/generators">Settings, Generators</Link> has "Oven Window", "Pictures on the Oven Window" and "Other people's jobs on the Oven Window".</p>}
        </aside>
      </div>
      {watch && <ExplainerDialog entry={entry} open={watch} onClose={() => setWatch(false)} />}
    </Page>
  );
}
