import type { SectionHelp } from './types.js';

/** Overviews of the settings sections that hold no server setting of their own. */
export const GENERAL_SECTIONS: Readonly<Record<string, SectionHelp>> = {
  account: {
    intro: 'Your own sign-in to this web UI: your password, two-factor sign-in and the recovery email. Nothing here changes how the server works for anyone else.',
    points: [
      'Turn on two-factor sign-in: with it, a stolen password alone is not enough to get in.',
      'A recovery email lets you reset a forgotten password yourself once outgoing mail is set up (Settings → Mail).',
      'Changing your password signs out your other sessions.',
    ],
  },
  appearance: {
    intro: 'Theme, colours and motion of the web UI. These are personal display choices: they never change what the server does and carry no risk.',
    points: ['Every palette works in light and dark mode.', 'Reduced motion turns off the larger animations, for comfort or slower devices.'],
  },
  memory: {
    intro: 'Preloading keeps model files in the machine\'s RAM so that swapping a model onto a GPU reads memory instead of the disk. It trades free RAM for faster model swaps.',
    points: [
      'RAM given to preloads is not available to running models or other programs: leave room for what the machine already runs.',
      'Nothing here exposes the server to anyone: the risk is running low on memory, not security.',
    ],
  },
  audit: {
    intro: 'The audit log records who changed what, from which address, and when: sign-ins, key changes, settings saves (with the names of the settings that changed) and admin actions. It is read only.',
    points: [
      'Check it after anything unexpected: a new key, a settings change you did not make, failed sign-ins from an unknown address.',
      'Entries are kept for Logging → Retention days, then deleted.',
    ],
  },
  about: {
    intro: 'Version, uptime, the listeners the server bound and where its files live. Read only.',
    points: ['Useful when asking for help: it says exactly which build and which folders this server uses.'],
  },
};
