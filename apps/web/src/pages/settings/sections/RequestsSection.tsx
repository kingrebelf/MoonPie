import { Globe, Layers, ListOrdered, Split } from 'lucide-react';
import { Link } from 'react-router';
import { SchemaFields } from '../SchemaForm';
import { ConfigGate, SetCard } from '../shared';

/** `settings.queue`, `settings.batches`, `settings.web_tools` and `settings.decisions`: every field is drawn from the schema. */
export default function RequestsSection() {
  return (
    <ConfigGate>
      <div className="set-stack">
        <SetCard icon={<ListOrdered size={18} />} title="Queue" description={<>Requests wait here when every slot of a model is busy. The live queue is on the <Link className="set-link" to="/monitor">monitor</Link>.</>}>
          <SchemaFields path={['settings', 'queue']} />
        </SetCard>
        <SetCard icon={<Layers size={18} />} title="Batches" description="Limits of /v1/batches: many requests sent as one job, run at batch priority.">
          <SchemaFields path={['settings', 'batches']} />
        </SetCard>
        <SetCard icon={<Globe size={18} />} title="Web tools" description="/v1/tools/web-search and web-fetch, which agents use to read the web. Fetches refuse private, loopback and link-local addresses.">
          <SchemaFields path={['settings', 'web_tools']} />
        </SetCard>
        <SetCard icon={<Split size={18} />} title="Decisions (OpenJev)" description={<>/v1/decisions and the <Link className="set-link" to="/studio/decisions">Decisions studio</Link>: yes/no, pick-one and score questions answered by the OpenJev encoder on this server.</>}>
          <SchemaFields path={['settings', 'decisions']} />
        </SetCard>
      </div>
    </ConfigGate>
  );
}
