import { Clapperboard, Eraser, ListChecks, Sparkles, Webhook, Wrench } from 'lucide-react';
import { Link } from 'react-router';
import { SchemaFields, useRestKeys } from '../SchemaForm';
import { ConfigGate, SetCard } from '../shared';

const JOBS = ['max_attempts', 'cancel_grace_s', 'gpu_constraint_wait_s', 'max_active'] as const;
const TOOLS = ['ffmpeg', 'studio_3d_url', 'voice_model'] as const;

/** `config.generators`: every field is drawn from the schema the server serves for the section. */
function Inner() {
  const rest = useRestKeys(['generators'], [...JOBS, ...TOOLS, 'retention', 'avatar', 'callbacks']);
  return (
    <div className="set-stack">
      <SetCard icon={<Sparkles size={18} />} title="Jobs" description={<>Applies to every image, 3D, sound, video and voice job. Which GPU a generator lives on is set under <Link className="set-link" to="/settings/pool">GPU pool</Link>.</>}>
        <SchemaFields path={['generators']} only={JOBS} />
      </SetCard>
      <SetCard icon={<Eraser size={18} />} title="Clean-up" description="When finished jobs and their files are deleted. The library keeps what succeeded unless you say otherwise.">
        <SchemaFields path={['generators', 'retention']} />
      </SetCard>
      <SetCard icon={<Wrench size={18} />} title="Tools and links" description="Programs and models the generator routes lean on.">
        <SchemaFields path={['generators']} only={TOOLS} />
      </SetCard>
      <SetCard icon={<Clapperboard size={18} />} title="Avatar" description={<>The talking avatar on the <Link className="set-link" to="/studio/avatar">Avatar</Link> page.</>}>
        <SchemaFields path={['generators', 'avatar']} />
      </SetCard>
      <SetCard icon={<Webhook size={18} />} title="Job webhooks" description={<>A job submitted with <code>callback_url</code> calls that address when it finishes. How long a call may take, how often it is retried, and whether it may reach your own network.</>}>
        <SchemaFields path={['generators', 'callbacks']} />
      </SetCard>
      <SetCard icon={<Sparkles size={18} />} title="Pie Radio" description={<>Stations under <Link className="set-link" to="/workflows/pie-radio">Workflows</Link>: whether new songs are composed in the background, how many, and how long unliked ones are kept.</>}>
        <SchemaFields path={['radio']} />
      </SetCard>
      {rest.length > 0 && (
        <SetCard icon={<ListChecks size={18} />} title="More" description="Settings of this section that have no card of their own yet.">
          <SchemaFields path={['generators']} only={rest} />
        </SetCard>
      )}
    </div>
  );
}

export default function GeneratorsSection() {
  return <ConfigGate><Inner /></ConfigGate>;
}
