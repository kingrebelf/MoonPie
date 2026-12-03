/**
 * Monitor → "Thermals": each GPU against its target with the power limit the governor set, the chassis fans, the BMC
 * temperatures, the active profile and quiet hours, and the governor's recent actions (`GET /api/thermal`,
 * `monitor:read`, every ~5 s). Hidden when the server has no thermal routes or the request fails.
 */
import { Thermometer } from 'lucide-react';
import { Badge, formatClock } from '@moonpie/ui';
import type { ThermalStatus } from '../../api';
import { PROFILE_WORDS, SOURCE_WORDS, bmcName, fanAverage, groupBmcTemps, helperProblem, hotGpus, overrideUntilText } from '../../components/thermal/logic';
import { BmcTemps, FanList, GpuThermalGrid, ThermalTimeline } from '../../components/thermal/ThermalViews';
import { useThermalStatus } from '../../components/thermal/useThermal';
import { Panel } from './Panel';
import { useLive } from './store';
import './thermal-panel.css';

export function ThermalPanelBody({ status, expanded }: { status: ThermalStatus; expanded?: boolean }) {
  const p = status.profile;
  const qh = status.quiet_hours;
  const problem = helperProblem(status);
  const g = groupBmcTemps(status.bmc_temps);
  const key = [...g.inlet.slice(0, 1), ...g.cpu, ...g.exhaust.slice(0, 1)];
  return (
    <div className="mon-th" data-testid="monitor-thermal">
      <div className="mon-th__strip">
        <span className="mon-th__profile" data-testid="monitor-thermal-profile">
          <span className="mp-eyebrow">Profile</span>
          <b>{PROFILE_WORDS[p.active].label}</b>
          <Badge size="sm" tone={p.source === 'override' ? 'gold' : p.source === 'quiet_hours' ? 'info' : 'neutral'}>{SOURCE_WORDS[p.source]}</Badge>
          <span className="mp-muted mp-num">cap {p.applied?.power_cap_w ?? p.values.power_cap_w} W · target {p.values.target_c} °C{p.override ? ` · ${overrideUntilText(p.override, (ms) => formatClock(ms, { seconds: false }))}` : ''}</span>
        </span>
        <span className="mon-th__quiet mp-num">
          <span className="mp-eyebrow">Quiet hours</span>
          {qh.enabled ? <>{qh.start} to {qh.end} {qh.active ? <Badge size="sm" tone="info">on now</Badge> : null}{qh.next_change != null && <span className="mp-muted"> · {qh.active ? 'ends' : 'starts'} {formatClock(qh.next_change * 1000, { seconds: false })}</span>}</> : <span className="mp-muted">off</span>}
        </span>
        <span className="mon-th__air mp-num">
          {key.map((t) => <span key={t.name}><span className="mp-muted">{bmcName(t.name).replace(/ Ambient$/, '')}</span> <b>{Math.round(t.temp_c)} °C</b></span>)}
        </span>
      </div>
      {problem && <p className="mon-th__problem" data-testid="monitor-thermal-problem">{problem.title}. {problem.text}</p>}
      <GpuThermalGrid status={status} />
      <div className="mon-th__cols">
        <div className="mon-th__col">
          <span className="mp-eyebrow">Chassis fans</span>
          <FanList fans={status.fans} />
          <span className="mp-eyebrow">Board temperatures (iLO)</span>
          <BmcTemps temps={status.bmc_temps} />
        </div>
        <div className="mon-th__col">
          <span className="mp-eyebrow">Governor actions</span>
          <ThermalTimeline actions={status.actions} limit={expanded ? 50 : 12} />
        </div>
      </div>
    </div>
  );
}

export function ThermalPanel({ order }: { order?: number }) {
  const live = useLive();
  const q = useThermalStatus({ enabled: live });
  const s = q.data;
  if (!s) return null;
  const hot = hotGpus(s);
  const capped = s.gpus.filter((x) => x.capped).length;
  const avg = fanAverage(s.fans.units);
  return (
    <Panel
      id="thermals" icon={<Thermometer size={18} />} iconTone="rose" title="Thermals" span={12} order={order}
      subtitle="GPU temperatures and the power limits the governor sets; the fans cannot see the GPUs"
      value={<>{capped > 0 ? `${capped} held back` : 'none held back'} <small>fans {avg == null ? '--' : `${Math.round(avg)}%`}</small></>}
      tone={hot.length > 0 || s.helper.status !== 'ok' ? 'gold' : undefined}
    >
      {(x) => <ThermalPanelBody status={s} expanded={x} />}
    </Panel>
  );
}
