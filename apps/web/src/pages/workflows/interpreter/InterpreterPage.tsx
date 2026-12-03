/**
 * The Interpreter's page in the Workflows hub: what it does, the languages it speaks here, honest timings, and the
 * door to the live avatar page in Interpreter mode. The mode itself is `pages/avatar/` (interpreter.tsx, call.ts).
 */
import { useState } from 'react';
import { Link } from 'react-router';
import { Languages, Play, Send } from 'lucide-react';
import { Button, Callout } from '@moonpie/ui';
import { api, useQuery } from '../../../api';
import { Page } from '../../../components/Page';
import { stageRows } from '../../avatar/lib/interpreter';
import { ExplainerDialog } from '../WorkflowsPage';
import entry from './workflow';
import '../oven-window/oven-window.css';

export default function InterpreterPage() {
  const [watch, setWatch] = useState(false);
  const optionsQ = useQuery('avatar-interpret-options', (signal) => api.studio.avatar.interpretOptions({ signal }));
  const options = optionsQ.data ?? null;
  const mine = stageRows(null, options?.estimate, 'mine', 'language model');
  const builtin = stageRows(null, options?.estimate, 'builtin', 'language model');
  return (
    <Page title="Interpreter" icon={<Languages size={20} />} description={entry.description} width="wide">
      <div className="itw">
        <section className="itw__main">
          <div className="itw__actions">
            <Link className="mp-btn mp-btn--gold mp-btn--lg" to="/avatar?mode=interpreter" data-testid="interpreter-open"><Languages size={17} aria-hidden /> Open the Interpreter</Link>
            <Button size="lg" variant="ghost" icon={<Play size={16} />} onClick={() => setWatch(true)}>How it works</Button>
          </div>
          <div className="itw__card">
            <h2>How a sentence travels</h2>
            <ol>
              <li>On the live avatar page choose <b>Interpreter</b>, then "I speak English, they speak Spanish".</li>
              <li>Switch the avatar on and say a whole sentence, then pause. The stage shows "translating…".</li>
              <li>A few seconds later your avatar says it in Spanish, lips moving. Captions show both languages, so names and numbers can be checked.</li>
              <li>Turn on <b>Conversation</b> and the other person answers on the same microphone: you read it and hear it in your language. With hold-to-talk each of you has a button; hands-free, the language tells who is speaking.</li>
              <li>Want it faster? Switch from <b>My voice</b> to <b>Built-in</b> and the pause drops to about two seconds.</li>
            </ol>
          </div>
          <div className="itw__card" data-testid="interpreter-times">
            <h2>Where the seconds go</h2>
            <table className="itw__times">
              <thead><tr><th>Stage</th><th>My voice</th><th>Built-in voice</th></tr></thead>
              <tbody>
                {mine.rows.map((row, i) => (
                  <tr key={row.key}><td>{row.label}</td><td className="mp-num">{row.seconds.toFixed(2)} s</td><td className="mp-num">{(builtin.rows[i]?.seconds ?? 0).toFixed(2)} s</td></tr>
                ))}
              </tbody>
              <tfoot><tr><td>To the first moving lips</td><td className="mp-num">about {mine.total.toFixed(1)} s</td><td className="mp-num">about {builtin.total.toFixed(1)} s</td></tr></tfoot>
            </table>
            <p className="av-note">Speech and lips were measured on this hardware; listening and translating are estimates until you try it, and the page then shows the real figures of your last sentence. A cloned voice in a new language also takes about half a minute to load the first time.</p>
          </div>
          <Callout tone="info" title="Video voicemail" icon={<Send size={17} aria-hidden />} action={<Link className="mp-btn mp-btn--sm" to="/studio/avatar">Avatar studio</Link>}>
            For a message rather than a conversation, make a talking video once in the Avatar studio and press Translate on it: the same face and voice, in each language you pick.
          </Callout>
        </section>
        <aside className="itw__side">
          <h2>Languages on this server</h2>
          {options ? (
            <ul className="itw__langs" data-testid="interpreter-languages">
              {options.languages.map((l) => <li key={l.code} data-fast={l.fast ? '1' : '0'} title={`${l.fast ? 'Fast built-in voice' : 'Built-in voice (slower engine)'}${l.clone ? '; your cloned voice' : ''}`}>{l.name}</li>)}
            </ul>
          ) : <p>{optionsQ.error ? 'The avatar did not answer.' : 'Loading…'}</p>}
          <p>Green outline: a fast built-in voice. Every language listed can also be spoken in your cloned voice.</p>
          <h2>Good to know</h2>
          <ul>
            <li>This is consecutive interpreting: speak in whole sentences and wait for the avatar.</li>
            <li>Your own voice needs a voice sample (Voice, engine "Expressive") and permission to use that voice.</li>
            <li>Nothing of an interpreted call is remembered: no conversation memory, no saved audio.</li>
            <li>To use it inside a video call, share this browser tab in the call. A virtual camera and microphone are desktop-app work that is not built yet.</li>
            <li>It runs on the avatar's GPU (face and voice) plus the language model; the other cards stay free.</li>
          </ul>
        </aside>
      </div>
      {watch && <ExplainerDialog entry={entry} open={watch} onClose={() => setWatch(false)} />}
    </Page>
  );
}
