import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { Segmented } from '../components/core';
import { LiveFace } from './LiveFace';
import { MODES, ROLES, type Meeting, type MeetingMode, type Member } from './meeting';
import type { LiveState } from './director';
import { PERSONAS, personaById } from './personas';

const help: Record<MeetingMode, string> = {
  discussion: 'One person opens. Others can chime in or pass.',
  round: 'Everyone gets one turn, in the order shown.',
  consensus: 'Compare views, revisit the idea, then summarize agreement and open questions.',
};
const quiet = () => 0;

function RolePicker({ member, onChange }: { member: Member; onChange: (role: string) => void }) {
  const preset = Object.hasOwn(ROLES, member.role);
  const [custom, setCustom] = useState(!preset);
  const name = personaById(member.id).name;
  return <>
    <select className="live-switch" aria-label={`${name} role`} title={preset ? ROLES[member.role as keyof typeof ROLES] : member.role}
      value={custom ? '' : member.role} onChange={(e) => {
        setCustom(!e.target.value);
        if (e.target.value) onChange(e.target.value);
      }}>
      {Object.keys(ROLES).map((r) => <option key={r}>{r}</option>)}
      <option value="">Custom role…</option>
    </select>
    {custom && <input className="live-switch" aria-label={`${name} custom role`} maxLength={100} placeholder="Describe a role"
      defaultValue={preset ? '' : member.role} onBlur={(e) => {
        const role = e.target.value.trim();
        if (role) onChange(role);
        else { setCustom(!preset); e.target.value = preset ? '' : member.role; }
      }} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />}
  </>;
}

interface RoomProps {
  meeting: Meeting;
  change: (next: Meeting) => void;
  target: string;
  address: (id: string) => void;
  models: readonly { id: string; label?: string | null }[];
  state: LiveState;
  live: boolean;
  level: () => number;
  vowel: () => number;
  heard: (() => number) | undefined;
}

export function MeetingRoom({ meeting, change, target, address, models, state, live, level, vowel, heard }: RoomProps) {
  const { members, mode } = meeting;
  const free = PERSONAS.filter((p) => !members.some((m) => m.id === p.id));
  const floor = state.floor;
  const speaking = state.phase === 'speaking';
  const active = floor?.id ?? (speaking ? members[0]?.id : null);
  const panel = useRef<HTMLElement>(null);
  const speaker = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const container = panel.current;
    const face = speaker.current;
    if (!container || !face) return;
    // Keep the current speaker in view without taking focus or scrolling the chat.
    const area = container.getBoundingClientRect();
    const portrait = face.getBoundingClientRect();
    if (portrait.top < area.top) container.scrollTop -= area.top - portrait.top + 10;
    else if (portrait.bottom > area.bottom) container.scrollTop += portrait.bottom - area.bottom + 10;
  }, [active]);
  return (
    <section ref={panel} className="live-room" aria-label="Meeting participants">
      <Segmented size="sm" aria-label="Meeting style" value={mode}
        options={(Object.keys(MODES) as MeetingMode[]).map((value) => ({ value, label: MODES[value], title: help[value] }))}
        onChange={(value) => change({ ...meeting, mode: value as MeetingMode })} />
      <div className="live-room__status" role="status">
        {active ? <>{personaById(active).name} {speaking ? 'is speaking' : floor?.kind === 'conclude' ? 'is summarizing' : 'is thinking'}
          {floor && floor.total > 1 && ` · ${floor.index} of ${floor.total}`}</> :
          state.phase === 'hearing' ? 'Listening to you' : help[mode]}
      </div>
      <div className="live-room__grid">
        {members.map((member) => {
          const p = personaById(member.id);
          const selected = target === p.id;
          const current = active === p.id;
          const update = (patch: Partial<Member>) => change({ ...meeting, members: members.map((m) => m === member ? { ...m, ...patch } : m) });
          return (
            <div key={p.id} className="live-seat" data-active={current} data-addressed={selected}>
              <button type="button" ref={current ? speaker : null} className="live-seat__portrait" aria-label={`Ask ${p.name} next`}
                aria-pressed={selected} onClick={() => address(selected ? '' : p.id)} title={`Ask ${p.name} next`}>
                <LiveFace persona={p} mood={current ? state.mood : live ? 'listening' : p.resting}
                  level={current ? level : quiet} vowel={current ? vowel : quiet} heard={heard}
                  attentive={state.phase === 'hearing'} speaking={current && speaking} nods={state.nods}
                  still={!live && !current} columns={members.length > 3 ? 72 : 88} className="live-seat__face" />
                <span>{p.name}{selected && ' · Next'}</span>
              </button>
              {members.length > 2 && <button type="button" className="live-seat__remove" aria-label={`Remove ${p.name}`}
                onClick={() => change({ ...meeting, members: members.filter((m) => m !== member) })}><X size={14} /></button>}
              <RolePicker member={member} onChange={(role) => update({ role })} />
              <select className="live-switch" aria-label={`${p.name} model`} value={member.model}
                title={member.model || 'Use the selected voice model'} onChange={(e) => update({ model: e.target.value })}>
                <option value="">Use voice model</option>
                {member.model && !models.some((m) => m.id === member.model) && <option value={member.model}>{member.model} (unavailable)</option>}
                {models.map((m) => <option key={m.id} value={m.id}>{m.label || m.id}</option>)}
              </select>
            </div>
          );
        })}
      </div>
      {free.length > 0 && <select className="live-switch" aria-label="Add participant" value="" onChange={(e) => {
        if (e.target.value) change({ ...meeting, members: [...members, { id: e.target.value, model: '', role: 'Second opinion' }] });
      }}>
        <option value="" disabled>+ Add participant</option>
        {free.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>}
    </section>
  );
}
