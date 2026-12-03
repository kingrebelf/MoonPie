/**
 * Live controls of a running fleet: switch the permission mode of the whole fleet or of one agent, and give a task a
 * priority. Both go through `fleet.setPermissionMode` / `fleet.setPriority` (main/fleets.ts); "Don't ask" always
 * needs the explicit confirmation dialog.
 */
import { useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Flame, Minus } from 'lucide-react';
import { Badge, Segmented, Tooltip } from '@moonpie/ui';
import { FLEET_PRIORITIES, priorityLabel } from '../../../shared/agent-tuning';
import { PERMISSION_MODES, type FleetInfo, type PermissionMode } from '../../../shared/types';
import { call } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { BypassConfirm, MODE_ICONS } from '../../components/common';
import './fleet-controls.css';

const PRIORITY_ICONS: Record<string, (size: number) => ReactNode> = {
  low: (size) => <ArrowDown size={size} />,
  normal: (size) => <Minus size={size} />,
  high: (size) => <ArrowUp size={size} />,
  urgent: (size) => <Flame size={size} />,
};

export function priorityIcon(priority: number, size = 12): ReactNode {
  const named = FLEET_PRIORITIES.find((p) => p.value === priority);
  if (named) return PRIORITY_ICONS[named.id]!(size);
  return priority > 0 ? <ArrowUp size={size} /> : <ArrowDown size={size} />;
}

/** The mode a task runs in: its own when set on the board, otherwise the fleet's. */
export function taskMode(fleet: FleetInfo, taskId: string): PermissionMode {
  return fleet.tasks.find((t) => t.id === taskId)?.permissionMode ?? fleet.permissionMode;
}

/** The priority of a task (0 = normal). */
export function taskPriority(fleet: FleetInfo, taskId: string): number {
  return fleet.tasks.find((t) => t.id === taskId)?.priority ?? 0;
}

/** Small chip on an agent card when the task is not "Normal" or has its own mode. Nothing otherwise. */
export function TaskChips({ fleet, taskId }: { fleet: FleetInfo; taskId: string }) {
  const priority = taskPriority(fleet, taskId);
  const own = fleet.tasks.find((t) => t.id === taskId)?.permissionMode ?? null;
  if (priority === 0 && !own) return null;
  return (
    <span className="fctl-chips">
      {priority !== 0 && (
        <Badge size="sm" tone={priority > 0 ? 'gold' : 'neutral'} icon={priorityIcon(priority, 11)} data-testid="fleet-card-priority" title={`Priority: ${priorityLabel(priority)}`}>
          {priorityLabel(priority)}
        </Badge>
      )}
      {own && (
        <Badge size="sm" tone={own === 'bypass' ? 'danger' : own === 'auto' ? 'ok' : 'accent'} icon={MODE_ICONS[own](11)} data-testid="fleet-card-mode" title="This agent has its own permission mode">
          {PERMISSION_MODES.find((m) => m.id === own)?.label ?? own}
        </Badge>
      )}
    </span>
  );
}

/**
 * Segmented permission-mode switch. Without `taskId` it changes the whole fleet (every agent, queued ones and
 * retries); with one, only that agent.
 */
export function ModeSwitch({ fleet, taskId, disabled }: { fleet: FleetInfo; taskId?: string; disabled?: boolean }) {
  const fail = useApp((s) => s.fail);
  const toast = useApp((s) => s.toast);
  const [confirming, setConfirming] = useState(false);
  const value = taskId ? taskMode(fleet, taskId) : fleet.permissionMode;
  const apply = async (mode: PermissionMode, confirmBypass = false) => {
    try {
      await call('fleet.setPermissionMode', { fleetId: fleet.id, ...(taskId ? { taskId } : {}), mode, ...(confirmBypass ? { confirmBypass } : {}) });
      const label = PERMISSION_MODES.find((m) => m.id === mode)?.label ?? mode;
      toast('info', taskId ? `This agent now runs in ${label} mode` : `Every agent now runs in ${label} mode`);
    } catch (err) {
      fail(err, 'Could not change the permission mode');
    }
  };
  const locked = disabled || !!fleet.remote;
  const control = (
    <Segmented<PermissionMode>
      size="sm"
      aria-label={taskId ? 'Permission mode of this agent' : 'Permission mode of the whole fleet'}
      value={value}
      onChange={(m) => {
        if (locked || m === value) return;
        if (m === 'bypass') setConfirming(true);
        else void apply(m);
      }}
      options={PERMISSION_MODES.map((m) => ({ value: m.id, label: m.label, icon: MODE_ICONS[m.id](13), title: m.short }))}
    />
  );
  return (
    <div className="fctl" data-testid={taskId ? 'fleet-agent-mode' : 'fleet-mode'} data-mode={value} aria-disabled={locked || undefined}>
      {fleet.remote ? (
        <Tooltip content="A server fleet keeps the mode it started with.">
          <span>{control}</span>
        </Tooltip>
      ) : (
        control
      )}
      <BypassConfirm
        open={confirming}
        onClose={() => setConfirming(false)}
        subject={taskId ? 'this agent' : 'every agent of this fleet'}
        onConfirm={() => {
          setConfirming(false);
          void apply('bypass', true);
        }}
      />
    </div>
  );
}

/** Priority picker for one task: Low, Normal, High, Urgent (higher starts first among queued agents). */
export function PrioritySwitch({ fleet, taskId, disabled }: { fleet: FleetInfo; taskId: string; disabled?: boolean }) {
  const fail = useApp((s) => s.fail);
  const value = taskPriority(fleet, taskId);
  const named = FLEET_PRIORITIES.find((p) => p.value === value)?.id ?? 'normal';
  const locked = disabled || !!fleet.remote;
  return (
    <div className="fctl" data-testid="fleet-agent-priority" data-priority={value} aria-disabled={locked || undefined}>
      <Segmented<string>
        size="sm"
        aria-label="Priority of this agent"
        value={named}
        onChange={(id) => {
          if (locked) return;
          const p = FLEET_PRIORITIES.find((x) => x.id === id);
          if (!p || p.value === value) return;
          void call('fleet.setPriority', { fleetId: fleet.id, taskId, priority: p.value }).catch((err) => fail(err, 'Could not change the priority'));
        }}
        options={FLEET_PRIORITIES.map((p) => ({ value: p.id, label: p.label, icon: PRIORITY_ICONS[p.id]!(13) }))}
      />
    </div>
  );
}
