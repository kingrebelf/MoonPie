/**
 * `/workflows/recast`: what Recast does, its explainer, and the way in. The form is the Recast mode of the Video
 * studio (`/studio/video?mode=recast`), where the results also appear.
 */
import { Link } from 'react-router';
import { PersonStanding } from 'lucide-react';
import { Callout } from '@moonpie/ui';
import { api, useQuery } from '../../../api';
import '../../studio/recast.css';

export const RECAST_STUDIO_PATH = '/studio/video?mode=recast';

export default function RecastWorkflow() {
  const info = useQuery('recast-info', (signal) => api.recast.info({ signal }), { refreshMs: 60_000 });
  const max = info.data?.max_seconds ?? 30;
  return (
    <div className="rc-page" data-testid="recast-workflow">
      <video className="rc-page__video" src="/explainers/recast.mp4" poster="/explainers/recast.jpg" controls playsInline preload="metadata" />
      <div>
        <h1>Recast</h1>
        <p className="mp-dim">The same video, with a different character doing the same movements.</p>
        <ol className="rc-page__steps">
          <li><span>1</span><span><strong>Add your video.</strong> A clip with one person works best, up to {max} seconds.</span></li>
          <li><span>2</span><span><strong>Show the new character.</strong> One to four pictures, or one of your avatar profiles.</span></li>
          <li><span>3</span><span><strong>Choose the sound.</strong> Keep it, or have the dialogue spoken in a voice from your library at the same timing.</span></li>
          <li><span>4</span><span><strong>Confirm and start.</strong> It is made in parts of 5 seconds that continue from one another, then joined.</span></li>
        </ol>
        {info.data && !info.data.available && (
          <Callout tone="warn" title="Not available on this server">
            {info.data.enabled ? `Missing models: ${info.data.missing.join(', ')}.` : 'Recast is turned off in the server settings.'}
          </Callout>
        )}
        <div className="rc-page__actions">
          <Link className="mp-btn mp-btn--primary" to={RECAST_STUDIO_PATH} data-testid="recast-open">
            <PersonStanding size={16} /> Open Recast in the Video studio
          </Link>
        </div>
        <p className="rc-page__fine">
          Only use videos and pictures of people who agreed, or of yourself: you confirm that before every recast. Each result says inside the file that it was made by AI.
        </p>
      </div>
    </div>
  );
}
