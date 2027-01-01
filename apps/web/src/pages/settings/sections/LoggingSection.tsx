import { Activity, BellRing, CircleDollarSign, EyeOff, History, ListChecks, ScrollText, ShieldAlert, Thermometer } from 'lucide-react';
import { Link } from 'react-router';
import { Callout } from '@moonpie/ui';
import { useSettingsDraft } from '../draft';
import { SchemaFields, useRestKeys } from '../SchemaForm';
import { ConfigGate, SetCard } from '../shared';

const SAMPLING = ['enabled', 'fast_interval_s', 'idle_interval_s', 'slow_interval_s', 'store_interval_s', 'slow_store_interval_s', 'gpu_power_interval_s', 'gpu_power_watched_interval_s', 'process_scan_interval_s'] as const;
const SENSORS = ['nvidia_smi', 'sensors_file', 'sensors_stale_s', 'legacy_power_file', 'disks', 'storage_scan_hours'] as const;

function Inner() {
  const { get } = useSettingsDraft();
  const bodies = get(['settings', 'logging', 'store_bodies']) === true;
  const rest = useRestKeys(['monitor'], [...SAMPLING, ...SENSORS, 'retention', 'price_per_kwh', 'prices', 'alerts', 'tunnel_check']);
  return (
    <div className="set-stack">
      <SetCard
        icon={<ScrollText size={18} />} title="Server log and request records" tone={bodies ? 'warn' : undefined}
        description={<>How much the server writes to its own log, and what it keeps of each request. The request list itself is on the <Link className="set-link" to="/monitor">monitor</Link>. Logs never contain keys or passwords.</>}
      >
        <SchemaFields path={['settings', 'logging']} />
        {bodies ? (
          <Callout tone="warn" icon={<ShieldAlert size={17} aria-hidden />} title="Prompts are written to disk">
            Everything people and agents send, and everything the models answer, is stored in the database and is part of every backup. Tell the people who use this server.
          </Callout>
        ) : (
          <Callout tone="ok" title="Prompts are not stored">Only counts and timings are kept. The text of a request exists in memory while it runs and nowhere after.</Callout>
        )}
      </SetCard>
      <SetCard
        icon={<EyeOff size={18} />} title="Incognito"
        description={<>Chats, studio jobs and agent sessions a person marks incognito keep no prompts, answers, client address or transcript, and their media is deleted when the session ends. Only counts for quotas stay. See docs/INCOGNITO.md.</>}
      >
        <SchemaFields path={['settings', 'incognito']} />
      </SetCard>
      <SetCard icon={<Activity size={18} />} title="Monitor: sampling" description="The sampler behind the Monitor page: how often it looks while someone watches, and while nobody does.">
        <SchemaFields path={['monitor']} only={SAMPLING} />
      </SetCard>
      <SetCard icon={<History size={18} />} title="Monitor: history" description="How long telemetry is kept. It is thinned as it ages, so a year of history stays small.">
        <SchemaFields path={['monitor', 'retention']} />
      </SetCard>
      <SetCard icon={<Thermometer size={18} />} title="Monitor: sensors and disks" description="Where the GPU, power and temperature readings come from, and which disks are watched.">
        <SchemaFields path={['monitor']} only={SENSORS} />
      </SetCard>
      <SetCard icon={<CircleDollarSign size={18} />} title="Monitor: prices" description="What electricity costs here, and what a comparable hosted API would charge. The savings figures on the monitor are worked out from these.">
        <SchemaFields path={['monitor']} only={['price_per_kwh']} />
        <SchemaFields path={['monitor', 'prices']} />
      </SetCard>
      <SetCard icon={<BellRing size={18} />} title="Monitor: alerts" description="Rules such as a hot GPU, a full disk or an unhealthy service, and where a change of state is sent.">
        <SchemaFields path={['monitor', 'alerts']} />
        <SchemaFields path={['monitor']} only={['tunnel_check']} />
      </SetCard>
      {rest.length > 0 && (
        <SetCard icon={<ListChecks size={18} />} title="Monitor: more" description="Settings of the monitor that have no card of their own yet.">
          <SchemaFields path={['monitor']} only={rest} />
        </SetCard>
      )}
    </div>
  );
}

export default function LoggingSection() {
  return <ConfigGate><Inner /></ConfigGate>;
}
