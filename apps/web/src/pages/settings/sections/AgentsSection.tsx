import { Bot, Box, FolderGit2, ListChecks, Plug, ShieldAlert, Users, Webhook } from 'lucide-react';
import { Callout } from '@moonpie/ui';
import { useSettingsDraft } from '../draft';
import { SchemaFields, useRestKeys } from '../SchemaForm';
import { ConfigGate, SetCard } from '../shared';

const SWITCHES = ['enabled', 'expose_public_api', 'allow_unsandboxed'] as const;

/** `config.agents`: every field, default and limit comes from the schema the server serves for the section. */
function Inner() {
  const { get } = useSettingsDraft();
  const unsandboxed = get(['agents', 'allow_unsandboxed']) === true;
  const rest = useRestKeys(['agents'], [...SWITCHES, 'sandbox', 'sessions', 'fleets', 'projects', 'workspace', 'mcp']);
  return (
    <div className="set-stack">
      {unsandboxed && (
        <Callout tone="danger" icon={<ShieldAlert size={17} aria-hidden />} title="Agents may run commands without a sandbox">
          With this on, a machine without bubblewrap runs agent commands as the server user, with that user's access to every file. Turn it off unless this machine is yours alone.
        </Callout>
      )}
      <SetCard icon={<Bot size={18} />} title="Agents on this server" description="Agents that run here, in projects kept on the server. The desktop app's agents run on the desktop and only use the models.">
        <SchemaFields path={['agents']} only={SWITCHES} />
      </SetCard>
      <SetCard icon={<Box size={18} />} title="Sandbox" description="Every command an agent runs is confined to its project folder. A change applies to sessions loaded after it.">
        <SchemaFields path={['agents', 'sandbox']} />
      </SetCard>
      <SetCard icon={<Users size={18} />} title="Sessions" description="How many agents run at once, how far they may go without asking, and how long they wait for you.">
        <SchemaFields path={['agents', 'sessions']} />
      </SetCard>
      <SetCard icon={<ListChecks size={18} />} title="Fleets" description="Batches of sessions started together.">
        <SchemaFields path={['agents', 'fleets']} />
      </SetCard>
      <SetCard icon={<FolderGit2 size={18} />} title="Projects" description="Quotas of a project folder, the trash, and cloning from git.">
        <SchemaFields path={['agents', 'projects']} />
      </SetCard>
      <SetCard icon={<Plug size={18} />} title="Workspace and MCP" description="The remote workspace that desktop agents connect to, and the MCP servers a project may start.">
        <SchemaFields path={['agents', 'workspace']} />
        <SchemaFields path={['agents', 'mcp']} />
      </SetCard>
      <SetCard
        icon={<Webhook size={18} />}
        title="Incoming webhooks"
        description="Secret URLs (/hooks/in/…) that an outside system, such as your website's server, calls to start an agent run or a job. Set them up in the desktop app under Hooks; see docs/WEBHOOKS.md."
      >
        <SchemaFields path={['webhooks']} />
      </SetCard>
      <SetCard icon={<ListChecks size={18} />} title="Daily Slice" description="The briefing under Workflows: whether the language model words it, how long it may be, and whether the video format is offered.">
        <SchemaFields path={['daily_slice']} />
      </SetCard>
      {rest.length > 0 && (
        <SetCard icon={<ListChecks size={18} />} title="More" description="Settings of this section that have no card of their own yet.">
          <SchemaFields path={['agents']} only={rest} />
        </SetCard>
      )}
    </div>
  );
}

export default function AgentsSection() {
  return <ConfigGate><Inner /></ConfigGate>;
}
