import type { HelpTable, SectionHelp, SettingHelp } from '../types.js';

const DOC = 'docs/OPERATIONS.md#thermals-fans-and-quiet-hours';
const PAGE = '/settings/thermal';
const MONITOR = '/monitor';

/**
 * Help for `config.thermal`: GPU thermal governor, profiles, quiet hours, the BIOS fan profile
 * (apps/server/src/thermal/, packages/shared/src/thermal.ts, sensors/moonpie-thermal.py).
 */

type ProfileName = 'quiet' | 'balanced' | 'performance';

const PROFILE_WORDS: Record<ProfileName, { cap: string; target: string; mem: string; risk: SettingHelp['risk'] }> = {
  quiet: { cap: '145', target: '74', mem: '80', risk: 'safe' },
  balanced: { cap: '185', target: '78', mem: '82', risk: 'safe' },
  performance: { cap: '250', target: '80', mem: '83', risk: 'caution' },
};

function profileHelp(name: ProfileName): HelpTable {
  const w = PROFILE_WORDS[name];
  const base = `thermal.profiles.${name}`;
  const perf = name === 'performance';
  return {
    [base]: {
      title: `${name[0]?.toUpperCase()}${name.slice(1)} profile`,
      summary: `Power cap, target temperatures and batch hold of the ${name} profile.`,
      details: perf
        ? 'Lets each card draw up to its hardware maximum (250 W on a V100) while it is cool; the governor pulls it back as it nears the target. The shared power budget still applies, so with all four cards busy each gets about a quarter of it.'
        : name === 'quiet'
          ? 'Lower power caps make less heat, so the chassis fans (which follow the CPUs and the board, not the GPUs) stay slower and the cards stay cooler. Jobs take longer.'
          : 'The everyday profile: the power cap this server has always used, with the governor guarding the temperature.',
      when: perf ? 'Use it for a long job you want done fast, when nobody minds the extra heat and noise.' : name === 'quiet' ? 'Use it at night or while you are in the room with the server.' : 'Leave it as the default.',
      risk: w.risk,
      ...(perf
        ? {
            risks: ['More heat in the case and the room; the chassis fans and PSUs work harder.', 'Higher wall power: the power budget keeps the sum of all GPU limits below what the PSUs were sized for, so do not raise that budget along with it.'],
            examples: ['Four cards busy at 250 W each would exceed the 740 W the cards were capped to after the October power fault; the budget prevents that by sharing 740 W between them.'],
          }
        : {}),
      recommended: `Power cap ${w.cap} W, target ${w.target} °C, memory target ${w.mem} °C.`,
      related: [{ label: 'Thermals, fans and quiet hours', doc: DOC }],
    },
    [`${base}.power_cap_w`]: {
      title: 'Power cap',
      summary: 'Power limit per GPU in watts while this profile is active. The governor never goes above it.',
      details: 'This is the starting point and the ceiling: the governor lowers a hot card below it and lets it come back up as it cools. The helper also clamps it to its own hard maximum and to the card\'s hardware range (100 to 250 W on a V100). Power caps trade speed for heat: a lower cap costs some speed on every job, but far less than the card slowing itself down at 83 °C.',
      when: perf ? 'Lower it if the cards spend their time at the governor\'s limit anyway.' : 'Lower it for less heat and noise; raise it for speed.',
      risk: perf ? 'caution' : 'safe',
      ...(perf
        ? { risks: ['Above 185 W per card the GPUs make noticeably more heat; the shared budget, not this value, protects the PSUs.'], examples: ['250 W on a card that is already at 80 °C only makes the governor pull it back again: no gain, just more heat in the case.'] }
        : {}),
      recommended: `${w.cap}.`,
      range: { unit: 'watts per GPU', typical: '130 to 250', low: '100: about half the speed, very little heat.', high: '250 (V100 maximum): fastest when cool, most heat.' },
      keywords: ['power limit', 'nvidia-smi -pl', 'watts', 'tdp'],
    },
    [`${base}.target_c`]: {
      title: 'Target temperature',
      summary: 'GPU core temperature (°C) the governor holds each card at or below.',
      details: 'The governor starts lowering a card\'s power limit as it approaches this temperature and raises it again once the card is a few degrees below. The V100 starts slowing itself down at about 83 °C, which costs far more speed than a slightly lower power limit, so the target sits below that.',
      when: 'Lower it for quieter, cooler running; raise it a little if cards are held back while the room is cool.',
      risk: 'safe',
      recommended: `${w.target}.`,
      range: { unit: '°C', typical: '72 to 80', low: '60: cards spend most of their time held back.', high: '83: the card\'s own slowdown starts here; the governor then has no room to act first.' },
    },
    [`${base}.memory_target_c`]: {
      title: 'Memory target',
      summary: 'GPU memory (HBM) temperature (°C) the governor also keeps below.',
      details: 'The V100\'s HBM is rated to 85 °C and can run hotter than the core in a passively cooled card. Whichever of core and memory is further over its target drives the governor.',
      when: 'Lower it if memory temperatures are high while the core is fine.',
      risk: 'safe',
      recommended: `${w.mem}.`,
      range: { unit: '°C', typical: '78 to 84', low: '60: cards are held back for their memory most of the time.', high: '85: the rated maximum; no margin left.' },
    },
    [`${base}.hold_batch`]: {
      title: 'Hold back batch work',
      summary: 'While this profile is active, queued `batch` class work (the batch API, scheduled agent runs) waits.',
      details: 'Interactive and standard requests still run. Held work stays queued (the batch class may wait up to 24 hours by default) and starts when a profile without the hold takes over, for example when quiet hours end. A model may still be loaded for it, which makes little heat.',
      when: 'Turn it on for the quiet profile if nightly batch jobs make the server loud.',
      risk: 'caution',
      risks: ['Batch work waits; a batch job that waits longer than the batch class maximum wait fails with `queue_timeout`.'],
      examples: ['A nightly scheduled agent run at 02:00 does not start until quiet hours end at 07:00.'],
      recommended: 'Off, or on for the quiet profile only.',
      related: [{ label: 'Queue waits', setting: 'settings.queue.max_wait_s' }],
    },
  };
}

export const THERMAL_HELP: HelpTable = {
  thermal: {
    title: 'Thermals and quiet hours',
    summary: 'GPU thermal governor, power profiles, quiet hours and the BIOS fan profile.',
    details:
      'On this HPE ML350 Gen9 the iLO drives the chassis fans and cannot see the GPUs, so the fans never react to GPU temperature, and iLO 4 offers no supported way to set a fan speed live. What can be set live is each GPU\'s power limit. The root helper `moonpie-thermal` uses that as the feedback loop: it lowers a card\'s limit as it nears the target and raises it as it cools. The only fan setting is the BIOS profile, which applies at the next reboot.',
    when: 'Pick a profile, set quiet hours for the night, and leave the governor on.',
    risk: 'safe',
    recommended: 'Balanced by day, Quiet from 23:00 to 07:00, governor on.',
    related: [{ label: 'Thermals, fans and quiet hours', doc: DOC }, { label: 'Thermal settings', page: PAGE }, { label: 'Monitor', page: MONITOR }],
    keywords: ['fan', 'fans', 'noise', 'quiet', 'temperature', 'throttle', 'throttling', 'cooling', 'heat', 'ilo', 'bios'],
  },
  'thermal.enabled': {
    title: 'Thermal control',
    summary: 'Send profiles to the root helper and show its state. Off: Moon-Pie leaves the helper alone.',
    details: 'With it off the helper keeps running with the last profile it was given (it remembers it across restarts), and the GPU pool stops looking at temperatures. To stop the governor itself, stop the `moonpie-thermal` service; it puts every card back to its configured cap as it exits.',
    when: 'Turn it off to rule Moon-Pie out while you test the helper by hand.',
    risk: 'safe',
    recommended: 'On.',
  },
  'thermal.profile': {
    title: 'Profile',
    summary: 'The profile outside quiet hours: `quiet`, `balanced` or `performance`.',
    details: 'Quiet lowers the power caps and the target (less heat and noise, slower jobs). Balanced is the 185 W this server has always run at, with the governor guarding temperatures. Performance allows up to 250 W per card while it is cool, within the shared power budget. A profile change takes effect within seconds; it does not change the chassis fans, only how much heat the GPUs make.',
    when: 'Switch to performance for a long job you want done quickly; to quiet when you are near the server.',
    risk: 'caution',
    risks: ['`performance` makes more heat and noise and draws more power from the wall.'],
    examples: ['Leaving the server on performance overnight in a bedroom: louder, warmer, for a few percent more speed.'],
    riskyWhen: { equals: ['performance'] },
    recommended: '`balanced`.',
    related: [{ label: 'Quiet hours', setting: 'thermal.quiet_hours' }],
  },
  'thermal.profiles': {
    title: 'Profiles',
    summary: 'Power cap, target temperatures and batch hold of each profile.',
    details: 'Each profile has a power cap per GPU, a core and a memory target for the governor, and whether batch work waits while it is active.',
    when: 'Adjust a profile when it is too loud or too slow for you.',
    risk: 'safe',
    recommended: 'The defaults: quiet 145 W at 74 °C, balanced 185 W at 78 °C, performance 250 W at 80 °C.',
  },
  ...profileHelp('quiet'),
  ...profileHelp('balanced'),
  ...profileHelp('performance'),
  'thermal.quiet_hours': {
    title: 'Quiet hours',
    summary: 'A daily window that switches to a quieter profile, for example 23:00 to 07:00.',
    details: 'Uses the same time-zone arithmetic as scheduled tasks. A window whose end is earlier than its start crosses midnight and ends the next morning. A manual override from the Thermals card or the Monitor beats quiet hours until the override ends or the next quiet-hours change.',
    when: 'Turn it on if you sleep near the server.',
    risk: 'safe',
    recommended: 'On, 23:00 to 07:00, every day, profile quiet.',
    keywords: ['night', 'sleep', 'schedule', 'noise'],
  },
  'thermal.quiet_hours.enabled': {
    title: 'Quiet hours on',
    summary: 'Switch to the quiet-hours profile every day between start and end.',
    details: 'Off: the configured profile applies all day, unless you override it.',
    when: 'Turn it on for nights.',
    risk: 'safe',
    recommended: 'On for a server in a bedroom.',
  },
  'thermal.quiet_hours.start': {
    title: 'Start',
    summary: 'Local time quiet hours begin (HH:MM, 24-hour).',
    details: 'In the time zone below, or the server\'s own.',
    when: 'Set it to when you go to bed.',
    risk: 'safe',
    recommended: '23:00.',
  },
  'thermal.quiet_hours.end': {
    title: 'End',
    summary: 'Local time quiet hours end (HH:MM). Earlier than the start means the next morning.',
    details: 'At this time the configured profile takes over again and held batch work starts.',
    when: 'Set it to when you get up.',
    risk: 'safe',
    recommended: '07:00.',
  },
  'thermal.quiet_hours.days': {
    title: 'Days',
    summary: 'Days on which quiet hours start (0 = Sunday ... 6 = Saturday).',
    details: 'A window that crosses midnight belongs to the day it starts on: with only Friday chosen, quiet hours run from Friday night to Saturday morning.',
    when: 'Leave out nights you do not need it.',
    risk: 'safe',
    recommended: 'Every day.',
  },
  'thermal.quiet_hours.timezone': {
    title: 'Time zone',
    summary: 'IANA time zone of start and end. Null: the server\'s own.',
    details: 'For example America/Chicago. The server\'s own zone is right unless the server runs in UTC and you do not.',
    when: 'Set it if the server\'s clock is in another zone than you.',
    risk: 'safe',
    recommended: 'Null.',
  },
  'thermal.quiet_hours.profile': {
    title: 'Quiet-hours profile',
    summary: 'The profile used during quiet hours.',
    details: 'Usually quiet. Choosing balanced makes quiet hours change nothing but the batch hold of the balanced profile.',
    when: 'Change it only if quiet is too slow for the work you run at night.',
    risk: 'safe',
    recommended: '`quiet`.',
  },
  'thermal.governor': {
    title: 'GPU thermal governor',
    summary: 'Adjusts each GPU\'s power limit to hold it at the profile\'s target temperature.',
    details: 'A per-card controller in the root helper reads temperatures every 2 seconds. Above the target it lowers the power limit (fast); a few degrees below it raises the limit again (slowly), never above the profile\'s cap or the shared budget. If the helper cannot read a card it sets a conservative limit; when it stops, it puts every card back to its configured cap.',
    when: 'Leave it on. Turn it off only to compare against fixed caps.',
    risk: 'safe',
    recommended: 'On.',
    keywords: ['pi controller', 'feedback loop', 'throttle', 'power cap'],
  },
  'thermal.governor.enabled': {
    title: 'Governor on',
    summary: 'Hold each card at the target by adjusting its power limit. Off: fixed caps from the profile.',
    details: 'With it off the cards run at the profile\'s power cap and slow themselves down when they reach about 83 °C, which costs much more speed than the governor\'s small reductions.',
    when: 'Turn it off only to measure the difference.',
    risk: 'caution',
    risks: ['Without it, a busy passively cooled V100 in this case reaches its own thermal slowdown and loses up to half its speed.'],
    examples: ['A long video job with the governor off: a card reaches its 83 °C slowdown and its clocks drop sharply until the job ends.'],
    riskyWhen: { equals: [false] },
    recommended: 'On.',
  },
  'thermal.governor.power_budget_w': {
    title: 'Power budget',
    summary: 'Most power all GPU limits may add up to, in watts. The helper\'s own hard maximum wins.',
    details: 'A power supply fault reset this server on 27 October, after which the cards were capped at 185 W so that four busy cards stay inside the 2 x 800 W power supplies (4 x 185 = 740 W). The governor shares this budget: idle cards keep a modest limit and busy ones get the rest, up to the profile cap. The helper is started with its own maximum (`--max-total-w`), which a setting here cannot exceed.',
    when: 'Lower it if the power supplies or the circuit are under strain.',
    risk: 'caution',
    risks: ['Raising it toward 1000 W lets four busy cards draw what the 185 W cap was introduced to prevent.'],
    examples: ['A budget of 1000 W with the performance profile: four busy cards at 250 W each, and the power supplies are pushed past what they were capped for after the reset on 27 October.'],
    recommended: '740.',
    range: { unit: 'watts (sum of all GPU limits)', typical: '560 to 740', low: '400: four busy cards are held near 100 W each.', high: 'Capped by the helper\'s --max-total-w (740 by default).' },
    keywords: ['psu', 'power supply', 'budget'],
  },
  'thermal.governor.min_power_w': {
    title: 'Lowest limit',
    summary: 'The governor never lowers a GPU below this, in watts.',
    details: 'If a card is still too hot at this limit, the card\'s own thermal slowdown takes over and an alert fires. The V100 accepts 100 to 250 W.',
    when: 'Raise it if you prefer the card\'s own slowdown to a very low limit.',
    risk: 'safe',
    recommended: '110.',
    range: { unit: 'watts', typical: '100 to 140', low: '100: the hardware minimum.', high: 'The governor has little room; the card throttles itself sooner.' },
  },
  'thermal.governor.slew_down_w': {
    title: 'Step down',
    summary: 'Largest reduction per governor tick (2 s), in watts.',
    details: 'Reductions are fast so a card that heats up quickly is caught before its own slowdown starts.',
    when: 'Lower it if limits swing too much.',
    risk: 'safe',
    recommended: '12.',
    range: { unit: 'watts per 2 s', typical: '8 to 20', low: '1: a hot card is caught late.', high: '50: large jumps in speed.' },
  },
  'thermal.governor.slew_up_w': {
    title: 'Step up',
    summary: 'Largest increase per governor tick (2 s), in watts. Slow on purpose.',
    details: 'A passive card in this case takes minutes to heat up, so raising the limit slowly avoids overshooting the target and then having to cut again.',
    when: 'Raise it if cards stay held back too long after they cooled.',
    risk: 'safe',
    recommended: '4.',
    range: { unit: 'watts per 2 s', typical: '2 to 8', low: '1: a card takes minutes to get back to full power.', high: '25: overshoot and oscillation.' },
  },
  'thermal.governor.hysteresis_c': {
    title: 'Hysteresis',
    summary: 'Band below the target (°C) in which the governor holds the limit still.',
    details: 'Between target minus this band and the target nothing changes, so the limit does not hunt up and down with every degree.',
    when: 'Widen it if the limits move constantly at a steady load.',
    risk: 'safe',
    recommended: '2.',
    range: { unit: '°C', typical: '1 to 3', low: '0.5: the limit moves at almost every tick.', high: '6: cards stay held back long after they cooled.' },
  },
  'thermal.pool': {
    title: 'Pool and temperatures',
    summary: 'How temperatures steer which GPU gets new work.',
    details: 'When the pool may choose between GPUs (same cost to load), it avoids a card the governor is holding back and prefers one that is clearly cooler.',
    when: 'Leave it on.',
    risk: 'safe',
    recommended: 'On, with an 8 °C margin.',
  },
  'thermal.pool.prefer_cooler': {
    title: 'Prefer cooler GPUs',
    summary: 'When the pool can choose, prefer the cooler GPU and avoid cards held back by the governor.',
    details: 'Only breaks ties: it never evicts a model or moves a running job for temperature. A model\'s home GPU keeps its priority unless another card is cooler by the margin.',
    when: 'Turn it off if you want placement to follow the model\'s order strictly.',
    risk: 'safe',
    recommended: 'On.',
  },
  'thermal.pool.cooler_margin_c': {
    title: 'Cooler by',
    summary: 'How much cooler (°C) another GPU must be before it is preferred over the usual order.',
    details: 'Small differences are ignored so that models stay where they usually live.',
    when: 'Lower it to spread heat more eagerly.',
    risk: 'safe',
    recommended: '8.',
    range: { unit: '°C', typical: '5 to 12', low: '1: placement follows every degree of difference.', high: '30: only a card held back by the governor is avoided.' },
  },
  'thermal.bios': {
    title: 'BIOS fan profile',
    summary: 'The HPE BIOS option ThermalConfig: the only fan control on this server. Applies at the next reboot.',
    details: 'Optimal cooling runs the fans as slowly as iLO thinks is safe for the CPUs and board; Increased cooling runs them faster; Maximum cooling runs them at full speed all the time. None of them makes the fans react to the GPUs. This server is on Increased cooling (changed from Optimal on 26 October). Moon-Pie can stage a change; it never reboots by itself.',
    when: 'Stage Increased or Maximum cooling only if the governor holds the cards back a lot and you can live with the noise.',
    risk: 'safe',
    recommended: 'Increased cooling (current). Maximum cooling only for a server that is not in a bedroom.',
    related: [{ label: 'Thermals, fans and quiet hours', doc: DOC }],
  },
  'thermal.bios.allow_reboot': {
    title: 'Allow reboot from the app',
    summary: 'Allow the "Reboot now" button (typed confirmation) that applies a staged BIOS fan profile.',
    details: 'Even when on, the reboot is only done if the root helper was started with --allow-reboot, the owner types the confirmation phrase, and the request is audited. Moon-Pie never reboots by itself. Every model, job and agent session is interrupted by a reboot.',
    when: 'Turn it on only for the moment you want to apply a staged BIOS change from the app.',
    risk: 'danger',
    risks: ['Anyone with the owner\'s session can restart the whole machine: running jobs and agent sessions are lost.'],
    examples: ['A stolen owner session reboots the server in the middle of a long training run.'],
    riskyWhen: { equals: [true] },
    recommended: 'Off. Reboot from a terminal when you are ready.',
  },
  'thermal.helper': {
    title: 'Root helper',
    summary: 'Where the root helper `moonpie-thermal` listens and writes its state.',
    details: 'Setting a GPU power limit needs root (CAP_SYS_ADMIN in the NVIDIA driver), so a small helper does it. Moon-Pie talks to it through a Unix socket that only accepts the server\'s user and root, and reads a state file it checks is owned by root and not writable by anyone else.',
    when: 'Change only if you installed the helper somewhere else.',
    risk: 'safe',
    recommended: 'The defaults.',
  },
  'thermal.helper.socket': {
    title: 'Socket',
    summary: 'Unix socket of the root helper.',
    details: 'The socket must be owned by root. Requests are one line of JSON; the helper checks the caller\'s user id.',
    when: 'Change only for a non-standard install.',
    risk: 'safe',
    recommended: '`/run/moonpie-thermal/control.sock`.',
  },
  'thermal.helper.state_file': {
    title: 'State file',
    summary: 'State file the helper writes; ignored unless owned by root and not writable by others.',
    details: 'Holds temperatures, limits, the governor\'s recent actions and the BIOS profile.',
    when: 'Change only for a non-standard install.',
    risk: 'safe',
    recommended: '`/run/moonpie-thermal/state.json`.',
  },
  'thermal.helper.sensors_file': {
    title: 'Sensors file',
    summary: 'The moonpie-sensors JSON with fans and BMC temperatures. Null: the monitor\'s sensors file.',
    details: 'Fan duty and inlet, CPU and exhaust temperatures come from the BMC through the moonpie-sensors helper, not from moonpie-thermal.',
    when: 'Change only if the monitor reads its sensors file elsewhere and you want another one here.',
    risk: 'safe',
    recommended: 'Null.',
  },
};

export const THERMAL_UI_HELP: HelpTable = {
  'ui.thermal.override': {
    title: 'Use a profile now',
    summary: 'Switch profile right away, for a while or until the next quiet-hours change.',
    details: 'An override beats both the configured profile and quiet hours. It does not change the settings; it ends on its own.',
    when: 'Use it for a one-off: performance for a job you are waiting for, quiet for a phone call.',
    risk: 'safe',
    recommended: 'An override with a duration, so it cannot be forgotten.',
  },
  'ui.thermal.bios_stage': {
    title: 'Stage a BIOS fan profile',
    summary: 'Write ThermalConfig to the BIOS pending settings. Nothing changes until the next reboot.',
    details: 'The helper runs ilorest against the local iLO for exactly this one setting. The change is pending until the machine restarts, whenever that is, and it can be withdrawn before that.',
    when: 'Stage a louder profile if the governor holds the cards back a lot; a quieter one if the fans are too loud for the room.',
    risk: 'caution',
    risks: ['Increased and Maximum cooling are louder all day and all night, whatever the GPUs are doing.', 'The change waits for any later reboot, including one you did not plan for this.'],
    examples: ['Maximum cooling staged in the afternoon, a kernel update reboots the server at night: full fan speed next to your bed.'],
    recommended: 'Stay on Increased cooling.',
  },
  'ui.thermal.reboot': {
    title: 'Reboot now',
    summary: 'Restart the machine to apply a staged BIOS profile. Needs typed confirmation.',
    details: 'Everything running stops: models, jobs, agent sessions. The machine is gone for several minutes (an ML350 Gen9 takes a while to POST). Only shown when allowed in the settings and by the helper.',
    when: 'Only when nothing important is running and you are ready to listen to the new fan level.',
    risk: 'danger',
    risks: ['Every running job, model and session is interrupted.'],
    examples: ['A reboot during quiet hours with Maximum cooling staged: the fans run at full speed from then on.'],
    recommended: 'Reboot from a terminal at a time you choose.',
  },
};

export const THERMAL_SECTIONS: Readonly<Record<string, SectionHelp>> = {
  thermal: {
    intro:
      'The GPUs in this server are cooled only by the chassis fans, and the iLO that drives the fans cannot see them. Moon-Pie closes the loop from the other side: a root helper lowers a card\'s power limit as it nears its target temperature and raises it as it cools, so the cards stop slowing themselves down. Profiles and quiet hours decide how much heat (and noise) you accept.',
    points: [
      'Live fan control is not possible on this iLO 4; the BIOS fan profile is, after a reboot. Moon-Pie never reboots on its own.',
      'Performance makes more heat and noise; the shared power budget still protects the power supplies.',
      'Quiet hours switch to the quiet profile at night; a manual override beats them until it ends.',
      'Nothing here works until the moonpie-thermal helper is installed: the card says so.',
    ],
  },
};
