/** What a song's licence allows, in plain words, for the job drawer. */
export interface MusicLicenceText {
  tone: 'ok' | 'warn';
  title: string;
  text: string;
}

export function musicLicence(params: Record<string, unknown>): MusicLicenceText {
  const commercial = params['commercial_use'] !== false;
  if (params['license'] === 'user upload') {
    return commercial
      ? { tone: 'ok', title: 'Your upload: commercial use stated', text: 'Made from a song you uploaded, which you said you may use commercially. The rights stay with whoever owns the recording and the voice.' }
      : { tone: 'warn', title: 'Your upload: not for commercial use', text: 'Made from a song you uploaded. Moon-Pie cannot know who owns it, so it is marked not for commercial use.' };
  }
  return commercial
    ? { tone: 'ok', title: 'Commercial use allowed', text: 'Made with ACE-Step 1.5 (MIT licence). You may use this song commercially.' }
    : { tone: 'warn', title: 'Personal use only', text: 'Made with LeVo 2. Its licence allows personal, research and education use only, not commercial or production use.' };
}
