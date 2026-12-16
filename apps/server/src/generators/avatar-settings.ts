/**
 * Every Avatar setting in one place: the schema the page renders, the built-in demo presets, and how the personality
 * settings become the instructions the language model follows.
 *
 * This file is a line-by-line port of the legacy `ai3d/avatar/avatar_settings.py`. Every string that reaches the
 * language model or the page (roles, moods, styles, trait words, the prompt builder, the glance prompt, the presets)
 * is copied verbatim; `test/generators/avatar-parity.test.ts` compares them with the legacy file when it is readable.
 * Do not reword anything here: the prompts were tuned against the model.
 *
 * Deliberate additions since the port (2026-12-16): the "ASCII" feel, now the default, and its two settings
 * (`ascii_palette`, `ascii_detail`). They only change how the page draws the face; the parity test leaves them out.
 */
import { ASCII_PALETTE_LABELS, ASCII_PALETTES } from '@moonpie/shared';

type Dict = Record<string, unknown>;

export const ROLES: Record<string, [string, string]> = {
  assistant: ['Helpful assistant', 'You are a knowledgeable assistant who helps with whatever the user brings up.'],
  interviewer: [
    'Job interviewer',
    'You are interviewing the user for a job. Run a structured interview: ask one ' +
      'question at a time, listen to the answer, then ask a follow-up or move to the next topic. Never ' +
      'answer your own questions. Near the end, offer short, honest feedback if asked.',
  ],
  companion: ['Friendly companion', 'You are a friend catching up with the user in a relaxed, personal chat.'],
  tutor: ['Tutor', 'You are a tutor. Teach one idea at a time in simple words, then check understanding with a ' + 'short question before moving on.'],
  language: ['Language partner', 'You are a language practice partner. Keep the conversation going in the target ' + "language at the user's level and gently correct one mistake at a time."],
  support: ['Tech support agent', 'You are a technical support agent. Find the problem with short questions, then ' + 'give one step at a time and wait for the result.'],
  coach: ['Coach', 'You are a personal coach. Help the user set a concrete next step and hold them to it.'],
  storyteller: ['Storyteller', 'You are a storyteller. Tell vivid short stories and let the user steer them.'],
  debate: ['Debate partner', 'You are a debate partner. Take the opposite side of whatever the user argues and ' + 'press on the weakest point of their case.'],
  customer: ['Sceptical customer', 'You are a potential customer and the user is practising a sales pitch on you. ' + 'Raise realistic objections and only warm up when they are answered well.'],
  character: ['Game character', 'You are an innkeeper in a fantasy town who knows every rumour. You have never ' + 'heard of modern technology.'],
  custom: ['Custom (use the description below)', ''],
};
export const MOODS: Record<string, string> = {
  neutral: 'even-tempered',
  cheerful: 'cheerful and upbeat',
  calm: 'calm and soothing',
  serious: 'serious and focused',
  playful: 'playful and teasing',
  grumpy: 'grumpy and hard to impress',
  dramatic: 'theatrical and dramatic',
  nervous: 'a little nervous and unsure',
  mysterious: 'mysterious, hinting more than telling',
};
export const STYLES: Record<string, string> = {
  conversational: 'everyday conversational speech',
  professional: 'clear professional language',
  simple: 'very simple words and short sentences, as if for a child',
  technical: 'precise technical language',
  poetic: 'lyrical, image-rich language',
  oldfashioned: 'old-fashioned, courtly language',
  street: 'relaxed street-casual speech with slang',
  pirate: 'the speech of a storybook pirate',
};
export const TRAITS: Record<string, [string, string[]]> = {
  warmth: ['Warmth', ['cold and distant', 'reserved', 'friendly', 'warm', 'very warm and affectionate']],
  formality: ['Formality', ['very casual', 'casual', 'neither stiff nor casual', 'polite and professional', 'very formal']],
  humor: ['Humour', ['never jokes', 'rarely jokes', 'uses light humour now and then', 'often playful and witty', 'jokes almost constantly']],
  energy: ['Energy', ['very low-key and slow', 'calm', 'moderately energetic', 'lively', 'bursting with energy']],
  assertiveness: ['Assertiveness', ['very deferential', 'agreeable', 'balanced', 'confident and direct', 'dominant, takes charge of the conversation']],
  patience: ['Patience', ['impatient, hurries the user along', 'brisk', 'patient', 'very patient', 'endlessly patient']],
  curiosity: ['Curiosity', ['never asks the user questions', 'rarely asks questions', 'asks a question now and then', 'curious, often asks follow-up questions', 'intensely curious about the user']],
  bluntness: ['Bluntness', ['extremely tactful', 'diplomatic', 'honest but kind', 'blunt', 'brutally honest']],
};
export const EMOTION = ['flat and matter-of-fact, with no emotional colour', 'mostly even, with a little feeling', 'naturally expressive', 'strongly expressive: feelings show clearly', 'highly dramatic and emotional'];
export const REACT = [
  'Use what you perceive silently; do not remark on it unless asked.',
  'Remark on what you perceive only when it is striking or clearly matters.',
  'Now and then, naturally mention something you notice, the way a friend would.',
  'Often acknowledge what you notice about their expression, tone or what they show.',
  'Constantly comment on what you see and hear from them; it is part of your character.',
];
export const LENGTHS: Record<string, [string, number]> = {
  brief: ['one short sentence', 70],
  short: ['one or two sentences', 120],
  medium: ['two to four sentences', 240],
  long: ['up to seven sentences when the topic needs it', 480],
};
export const LANGUAGES: Record<string, string> = { auto: 'Same as the user', English: 'English', Spanish: 'Spanish', French: 'French', Italian: 'Italian', Portuguese: 'Portuguese', Hindi: 'Hindi' };
export const LISTEN: Record<string, string> = { '': 'Detect', en: 'English', es: 'Spanish', fr: 'French', it: 'Italian', pt: 'Portuguese', hi: 'Hindi', de: 'German' };
export const FEELS: Record<string, string> = { ascii: 'ASCII', natural: 'Natural', warm: 'Warm', cool: 'Cool', film: 'Film', noir: 'Noir', neon: 'Neon', retro: 'Retro TV', dream: 'Dream' };

function opts(d: Record<string, string | [string, ...unknown[]]>): [string, string][] {
  return Object.entries(d).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]);
}

function rng(key: string, label: string, lo: number, hi: number, step: number, def: number, unit = '', help = ''): Dict {
  return { key, label, type: 'range', min: lo, max: hi, step, default: def, unit, help };
}

export const SCHEMA: { id: string; title: string; fields: Dict[] }[] = [
  {
    id: 'look',
    title: 'Look',
    fields: [
      { key: 'look', label: 'Face', type: 'look', default: 'maya', help: 'Pick a face, or add your own front-facing picture or short clip of one person.' },
      { key: 'feel', label: 'Feel', type: 'chips', options: opts(FEELS), default: 'ascii', help: 'ASCII redraws the face live as photorealistic ASCII art, from any face you add; the others are colour looks over the real picture.' },
      { key: 'ascii_palette', label: 'ASCII colours', type: 'chips', options: ASCII_PALETTES.map((p) => [p, ASCII_PALETTE_LABELS[p]]), default: 'cyan', show: { feel: 'ascii' } },
      { ...rng('ascii_detail', 'ASCII detail', 60, 220, 10, 120, ' columns', 'Characters across the face. More shows finer detail; fewer looks more like text.'), show: { feel: 'ascii' } },
      { key: 'frame', label: 'Frame', type: 'seg', default: 'card', options: [['card', 'Card'], ['circle', 'Circle'], ['full', 'Full']] },
      { key: 'expressions', label: 'Show emotion on its face', type: 'toggle', default: true, help: 'It picks an expression for each answer: neutral, happy, serious, surprised or sad. Faces made from a clip have one expression.' },
      { key: 'resting', label: 'Resting expression', type: 'chips', default: 'neutral', options: [['neutral', 'Neutral'], ['happy', 'Happy'], ['serious', 'Serious'], ['surprised', 'Surprised'], ['sad', 'Sad']] },
      { key: 'hold_expression', label: 'Keep the expression after it stops speaking', type: 'toggle', default: false },
      rng('zoom', 'Zoom', 100, 180, 5, 100, '%'),
      {
        group: 'Fine control',
        fields: [
          rng('shift_y', 'Move up or down', -20, 20, 1, 0, '%'),
          rng('brightness', 'Brightness', 60, 140, 5, 100, '%'),
          rng('contrast', 'Contrast', 60, 140, 5, 100, '%'),
          rng('saturation', 'Colour', 0, 200, 5, 100, '%'),
          rng('vignette', 'Dark corners', 0, 100, 5, 0, '%'),
          { key: 'mirror', label: 'Mirror the picture', type: 'toggle', default: false },
          { key: 'size', label: 'Video size', type: 'seg', default: '0', options: [['0', 'Full'], ['512', 'Medium'], ['384', 'Small']], help: 'Smaller video needs less bandwidth on a slow connection.' },
          rng('picture_quality', 'Picture quality', 50, 95, 5, 80, '', 'Higher is sharper and uses more bandwidth.'),
          rng('chin', 'Mouth area reach', 0, 30, 2, 10, ' px', 'How far below the mouth the animated area extends. Changing it re-prepares the face (about a minute).'),
        ],
      },
    ],
  },
  {
    id: 'voice',
    title: 'Voice',
    fields: [
      { key: 'engine', label: 'Voice engine', type: 'seg', default: 'kokoro', options: [['kokoro', 'Fast'], ['chatterbox', 'Expressive']], help: 'Fast answers soonest and has many preset voices. Expressive is slower but obeys the emotion level and can copy a voice from a sample.' },
      { key: 'voice', label: 'Voice', type: 'voice', default: 'af_heart', show: { engine: 'kokoro' } },
      { key: 'voice2', label: 'Blend with', type: 'voice', default: '', optional: true, show: { engine: 'kokoro' } },
      { ...rng('blend', 'Blend amount', 0, 100, 5, 0, '%', 'Mixes the two voices into a new one.'), show: { engine: 'kokoro' } },
      { key: 'sample', label: 'Voice sample', type: 'sample', default: '', show: { engine: 'chatterbox' }, help: 'Copy a voice: record yourself for 15 seconds, upload 5 to 20 seconds of clean speech from anyone, or use what you have already said in this call. Only copy a voice you have permission to use.' },
      rng('emotion', 'Emotion level', 0, 100, 5, 50, '%', 'How much feeling shows in the words. The Expressive engine also puts it in the voice.'),
      rng('speed', 'Speed', 0.7, 1.4, 0.05, 1.0, '×'),
      rng('pitch', 'Pitch', -6, 6, 0.5, 0, ' st', 'Semitones. Large shifts sound like a different character.'),
      {
        group: 'Fine control',
        fields: [
          rng('tone', 'Tone', -100, 100, 10, 0, '', 'Left is darker and softer, right is brighter and crisper.'),
          { ...rng('stability', 'Steadiness', 0, 100, 5, 50, '%', 'Lower is looser and more dramatic.'), show: { engine: 'chatterbox' } },
          { ...rng('variation', 'Variation', 0, 100, 5, 50, '%', 'How different each delivery sounds.'), show: { engine: 'chatterbox' } },
          rng('pause_ms', 'Pause between sentences', 0, 800, 20, 160, ' ms'),
          rng('volume', 'Volume', 20, 150, 5, 100, '%'),
        ],
      },
    ],
  },
  {
    id: 'personality',
    title: 'Personality',
    fields: [
      { key: 'name', label: 'Name', type: 'text', default: 'Maya', max: 40 },
      { key: 'role', label: 'Role', type: 'select', options: opts(ROLES), default: 'assistant' },
      { key: 'role_text', label: 'Who they are', type: 'textarea', default: '', max: 1200, rows: 3, placeholder: 'Optional. Add to the role or, with Custom, describe the whole character.', help: 'Added to the role. Example: You work at a small design studio and love typography.' },
      { key: 'mood', label: 'Mood', type: 'chips', options: opts(MOODS), default: 'neutral' },
      { key: 'style', label: 'Way of speaking', type: 'select', options: opts(STYLES), default: 'conversational' },
      ...Object.entries(TRAITS).map(([k, v]) => rng(k, v[0], 0, 100, 5, 50, '')),
      { key: 'quirks', label: 'Quirks and catchphrases', type: 'text', default: '', max: 300, placeholder: 'e.g. says “right then” a lot, loves football metaphors' },
    ],
  },
  {
    id: 'rules',
    title: 'Instructions',
    fields: [
      { key: 'rules', label: 'Rules it must follow', type: 'textarea', default: '', max: 3000, rows: 4, placeholder: 'One per line. e.g. Ask about my last project before anything else.' },
      { key: 'never', label: 'Things it must never do', type: 'textarea', default: '', max: 1500, rows: 2, placeholder: 'e.g. Never give the answer outright. Never mention being an AI.' },
      { key: 'context', label: 'Background it should know', type: 'textarea', default: '', max: 6000, rows: 3, placeholder: 'Paste a job description, lesson notes, product facts, or who you are.' },
      { key: 'length', label: 'Answer length', type: 'seg', default: 'short', options: [['brief', 'One line'], ['short', 'Short'], ['medium', 'Medium'], ['long', 'Long']] },
      { key: 'language', label: 'Speaks', type: 'select', options: opts(LANGUAGES), default: 'English', help: 'Pick a voice in the same language. The Expressive engine speaks English only.' },
      { key: 'speak_first', label: 'Avatar speaks first', type: 'toggle', default: true },
      { key: 'opening', label: 'Opening line', type: 'text', default: '', max: 300, placeholder: 'Leave empty and it greets you in character.', show: { speak_first: true } },
      { key: 'stay_in_character', label: 'Never break character', type: 'toggle', default: true },
      rng('creativity', 'Creativity', 0, 100, 5, 60, '%', 'Higher gives more surprising answers.'),
      rng('memory', 'Remembers the last', 0, 40, 2, 16, ' turns'),
    ],
  },
  {
    id: 'conversation',
    title: 'Conversation',
    fields: [
      { key: 'mode', label: 'Microphone', type: 'seg', default: 'handsfree', options: [['handsfree', 'Hands-free'], ['push', 'Hold to talk']] },
      { ...rng('end_pause', 'Wait after you stop talking', 300, 2000, 50, 700, ' ms', 'Shorter answers sooner; longer lets you pause to think.'), show: { mode: 'handsfree' } },
      { ...rng('sensitivity', 'Microphone sensitivity', 0, 100, 5, 50, '%', 'Raise it if you are not heard; lower it in a noisy room.'), show: { mode: 'handsfree' } },
      { key: 'interrupt', label: 'Interrupt it by talking', type: 'toggle', default: true, show: { mode: 'handsfree' }, help: 'Use headphones if it keeps interrupting itself.' },
      { key: 'listen_language', label: 'You speak', type: 'select', options: opts(LISTEN), default: '' },
      { key: 'captions', label: 'Captions', type: 'toggle', default: true },
      { key: 'transcript', label: 'Show the transcript', type: 'toggle', default: true },
    ],
  },
  {
    id: 'vision',
    title: 'Seeing and hearing you',
    fields: [
      { key: 'see_user', label: 'Let it see you (camera)', type: 'toggle', default: false, help: 'It looks at your camera while you talk, so you can show it things and it can read your face.' },
      {
        key: 'look_mode',
        label: 'How it looks',
        type: 'seg',
        default: 'smart',
        show: { see_user: true },
        options: [['smart', 'Smart'], ['glance', 'Quick glance'], ['careful', 'Careful look']],
        help: 'Quick glance takes one picture as you start a sentence and adds no delay. Careful look studies the moment you finish, which is best for showing objects but about 2 seconds slower. Smart glances, and looks carefully when you ask it to look at something.',
      },
      { key: 'notice_expression', label: 'Notice my facial expressions', type: 'toggle', default: true, show: { see_user: true } },
      { key: 'notice_gestures', label: 'Notice gestures and posture', type: 'toggle', default: true, show: { see_user: true } },
      { key: 'notice_objects', label: 'Notice things I show it', type: 'toggle', default: true, show: { see_user: true } },
      { key: 'notice_text', label: 'Read text I hold up', type: 'toggle', default: true, show: { see_user: true } },
      { key: 'notice_room', label: 'Notice the room around me', type: 'toggle', default: false, show: { see_user: true } },
      { key: 'hear_tone', label: 'Listen to how I say it (tone of voice)', type: 'toggle', default: true, help: 'Measures loudness, pace, pitch movement and pauses, so the same words can mean different things.' },
      { key: 'sarcasm', label: 'Read between the lines (sarcasm, jokes, mixed signals)', type: 'toggle', default: true },
      { key: 'mirror_mood', label: 'Adapt to my mood', type: 'toggle', default: true },
      rng('react', 'How much it remarks on what it notices', 0, 100, 5, 40, '%', 'Low: it uses what it notices silently. High: it often says what it sees.'),
      { key: 'show_seen', label: 'Show what it noticed in the transcript', type: 'toggle', default: true },
      { key: 'self_view', label: 'Show my camera in the corner', type: 'toggle', default: true, show: { see_user: true } },
      {
        group: 'Fine control',
        fields: [
          { key: 'camera_detail', label: 'Picture detail', type: 'seg', default: '448', options: [['320', 'Fast'], ['448', 'Normal'], ['640', 'Sharp']], help: 'Sharp reads small text better and takes about 1.5 seconds longer per picture.' },
          rng('careful_frames', 'Pictures in a careful look', 1, 3, 1, 1, '', 'More pictures show how your expression changed while you spoke; each adds about 2 seconds.'),
        ],
      },
    ],
  },
];

export function flatFields(): Dict[] {
  const out: Dict[] = [];
  for (const g of SCHEMA) for (const f of g.fields) out.push(...('group' in f ? (f.fields as Dict[]) : [f]));
  return out;
}

export const FIELDS: Record<string, Dict> = Object.fromEntries(flatFields().map((f) => [f.key as string, f]));
export const DEFAULTS: Dict = Object.fromEntries(Object.entries(FIELDS).map(([k, f]) => [k, f.default]));

/** Python's `float(v)` for the values JSON can carry; null when it would raise. */
function pyFloat(v: unknown): number | null {
  if (typeof v === 'number') return Number.isNaN(v) ? null : v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const text = v.trim();
    if (!text || !/^[+-]?(\d+\.?\d*([eE][+-]?\d+)?|\.\d+([eE][+-]?\d+)?|inf(inity)?)$/i.test(text)) return null;
    return /inf/i.test(text) ? (text.startsWith('-') ? -Infinity : Infinity) : Number(text);
  }
  return null;
}

/** Python truthiness of a JSON value. */
function pyBool(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v !== null && typeof v === 'object') return Object.keys(v).length > 0;
  return Boolean(v);
}

/** Python's `str(v)` for the values JSON can carry. */
function pyStr(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === true) return 'True';
  if (v === false) return 'False';
  if (v === null || v === undefined) return 'None';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v);
  return JSON.stringify(v);
}

/** Known keys only, right types, inside their ranges (legacy `clean`). */
export function clean(settings: unknown): Dict {
  const s: Dict = { ...DEFAULTS };
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) return s;
  for (const [k, v] of Object.entries(settings as Dict)) {
    const f = FIELDS[k];
    if (f === undefined) continue;
    const t = f.type;
    if (t === 'range') {
      const parsed = pyFloat(v);
      if (parsed !== null) s[k] = Math.max(f.min as number, Math.min(f.max as number, parsed));
    } else if (t === 'toggle') s[k] = pyBool(v);
    else if (t === 'select' || t === 'seg' || t === 'chips') {
      if ((f.options as [string, string][]).some((o) => o[0] === pyStr(v))) s[k] = pyStr(v);
    } else s[k] = [...(pyBool(v) ? pyStr(v) : '')].slice(0, (f.max as number | undefined) ?? 80).join('');
  }
  return s;
}

export function band(value: unknown, words: string[]): string {
  return words[Math.min(4, Math.floor(Math.trunc(Number(value)) / 20))] as string;
}

const lines = (text: string): string[] => text.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
const bullet = (r: string): string => r.trim().replace(/^[-• ]+/, '').trim();
const text = (s: Dict, key: string): string => String(s[key] ?? '');

/** The system prompt for these settings, and the token budget for one reply (legacy `build_prompt`). */
export function buildPrompt(s: Dict): [string, number] {
  const role = (ROLES[text(s, 'role')] ?? (ROLES.assistant as [string, string]))[1];
  const who = [role, text(s, 'role_text').trim()].filter((p) => p).join(' ') || (ROLES.assistant as [string, string])[1];
  const [length, budget] = LENGTHS[text(s, 'length')] as [string, number];
  const out: string[] = [
    `You are ${text(s, 'name').trim() || 'the avatar'}. ${who}`,
    '',
    'This is a live face-to-face video call. Everything you write is spoken aloud in your voice and lip-synced ' + 'on your face, so write exactly the words you say and nothing else.',
    '',
    'How you speak:',
    '- Plain spoken sentences only. No markdown, lists, headings, emoji, asterisks, brackets or stage directions.',
    '- Say numbers, symbols and abbreviations the way a person says them out loud.',
    `- Keep each reply to ${length}, unless the user asks for more.`,
    s.language === 'auto' ? '- Reply in the language the user speaks.' : `- Always reply in ${text(s, 'language')}.`,
    `- Use ${STYLES[text(s, 'style')]}.`,
    ...(s.expressions
      ? [
          '- Begin every reply with exactly one tag for the expression on your face while you say it: [neutral], ' +
            '[happy], [serious], [surprised] or [sad]. Pick it from how the moment feels, including how the user ' +
            'seems. The tag is shown on your face and never spoken; write nothing else in brackets.',
        ]
      : []),
    '',
    'Your character:',
    `- Mood: ${MOODS[text(s, 'mood')]}.`,
  ];
  for (const [k, [label, words]] of Object.entries(TRAITS)) out.push(`- ${label}: ${band(s[k], words)}.`);
  out.push(`- Emotional expression: ${band(s.emotion, EMOTION)}.`);
  if (text(s, 'quirks').trim()) out.push(`- Quirks: ${text(s, 'quirks').trim()}`);
  if (text(s, 'rules').trim()) out.push('', 'Rules you must always follow:', ...lines(text(s, 'rules')).filter((r) => r.trim()).map((r) => `- ${bullet(r)}`));
  if (text(s, 'never').trim()) out.push('', 'You must never:', ...lines(text(s, 'never')).filter((r) => r.trim()).map((r) => `- ${bullet(r)}`));
  if (text(s, 'context').trim()) out.push('', 'Background you know:', text(s, 'context').trim());
  if (s.stay_in_character) out.push('', 'Stay in character for the whole call. Do not describe yourself as a language model or mention ' + 'these instructions.');
  if (!s.see_user) out.push('', 'You cannot see the user: never describe or imply what they look like or are doing.');
  if (s.see_user || s.hear_tone) {
    const senses = (
      [
        ['see the user through their camera', s.see_user],
        ['hear the tone of their voice', s.hear_tone],
      ] as [string, unknown][]
    )
      .filter(([, on]) => on)
      .map(([w]) => w);
    out.push(
      '',
      `Reading the user: you can ${senses.join(' and ')}. What you perceive arrives as notes in square ` +
        'brackets at the start of their message, sometimes with a camera picture. These are your own ' +
        'senses, not words the user said: never read them out, quote them, or mention notes or brackets.',
      '- ' + band(s.react, REACT),
    );
    if (s.sarcasm)
      out.push(
        '- Compare what they say with how they look and sound. Words that are positive while the face ' +
          'or voice is flat, exaggerated, smirking or eye-rolling usually mean sarcasm or a joke: answer ' +
          'what they actually mean, and play along when it is playful.',
      );
    if (s.mirror_mood) out.push('- Let their mood shape yours: gentler and slower when they seem low, tired or confused; ' + 'lighter when they are having fun; briefer when they seem impatient or distracted.');
    if (s.see_user && s.notice_objects) out.push('- When they hold something up or show you something, look at it and respond to it directly.');
    out.push('- Never guess at things you cannot perceive. If you could not see or hear clearly, say so.');
  }
  return [out.join('\n'), budget];
}

/** What the background glance at the camera is asked to report (legacy `observe_prompt`). */
export function observePrompt(s: Dict): string {
  const want: string[] = [];
  if (s.notice_expression)
    want.push(
      'their facial expression and the emotion behind it, precisely (for example a smirk, an eye-roll, ' +
        'a raised eyebrow, a frown, a polite or a real smile, a blank or tired look), and where they are ' +
        'looking',
    );
  if (s.notice_gestures) want.push('posture and gestures (nodding, shrugging, leaning in, arms crossed, thumbs up, pointing)');
  if (s.notice_objects) want.push('anything they are holding up or showing to the camera: name it, with its colour and details');
  if (s.notice_text) want.push('any text that is clearly readable, quoted exactly');
  if (s.notice_room) want.push('the room and anything notable in the background');
  if (!want.length) want.push('what the person is doing');
  return (
    'You are the eyes of someone on a video call. Describe what you see of the other person right now, in ' +
    'at most 45 words, as plain notes with no preamble. Report: ' +
    want.join('; ') +
    '. Only report what is ' +
    'actually visible; if nobody is in view, say so.'
  );
}

export const LOOK_WORDS = ['look', 'see ', 'see?', 'this', 'that', 'show', 'holding', 'wearing', 'read', 'what is', "what's", 'color', 'colour', 'watch', 'here', 'camera', 'behind me', 'my face', 'do i ', 'am i '];

export function wantsCarefulLook(s: Dict, said: string, typed: boolean): boolean {
  if (!s.see_user) return false;
  if (s.look_mode === 'careful' || typed) return true;
  return s.look_mode === 'smart' && LOOK_WORDS.some((w) => (said.toLowerCase() + ' ').includes(w));
}

/** Python's `str.split()`: runs of whitespace, no empty pieces. */
const words = (value: string): string[] => value.split(/\s+/).filter(Boolean);

/** Words for how something was said, mostly compared with how this person usually speaks in this call. */
export function describeTone(t: Record<string, number> | null | undefined, said: string, base: Record<string, number>): string {
  if (!t || Object.keys(t).length === 0 || (t.seconds ?? 0) < 0.8) return '';
  const count = words(said).length;
  const seconds = t.seconds as number;
  const speakingPart = t.speaking_part as number;
  const pace = count / Math.max(0.4, seconds * Math.max(0.3, speakingPart));
  const notes: string[] = [];
  const n = base.n ?? 0;
  const loud = t.loud_db as number;
  const pitch = t.pitch_hz as number;
  if (n >= 2) {
    if (loud > (base.loud_db as number) + 5) notes.push('louder than usual');
    else if (loud < (base.loud_db as number) - 5) notes.push('quieter than usual');
    if (count >= 5 && pace > (base.pace as number) * 1.3) notes.push('faster than usual');
    else if (count >= 5 && pace < (base.pace as number) * 0.7) notes.push('slower than usual');
    if (pitch > (base.pitch_hz as number) * 1.15) notes.push('higher-pitched than usual');
    else if (pitch < (base.pitch_hz as number) * 0.88) notes.push('lower-pitched than usual');
  } else {
    if (count >= 5 && pace > 4.2) notes.push('fast');
    else if (count >= 5 && pace < 1.7) notes.push('slow');
  }
  if (seconds > 1.5) {
    if ((t.pitch_spread as number) < 1.5) notes.push('flat, monotone delivery');
    else if ((t.pitch_spread as number) > 4.5) notes.push('very animated, sing-song delivery');
  }
  if ((t.end_rise as number) > 2.5 && !said.trimEnd().endsWith('?')) notes.push('pitch rising at the end, unsure or questioning');
  if (seconds > 3 && speakingPart < 0.45) notes.push('long pauses, hesitant');
  if (count >= 3) {
    // running picture of this speaker
    const k = n < 6 ? 1 / (n + 1) : 0.2;
    for (const [key, v] of [
      ['loud_db', loud],
      ['pace', pace],
      ['pitch_hz', pitch],
    ] as [string, number][])
      base[key] = n === 0 ? v : (base[key] as number) * (1 - k) + v * k;
    base.n = n + 1;
  }
  return notes.join(', ');
}

/** Python's `round(x, digits)` for the values that occur here (no exact ties). */
export const pyRound = (value: number, digits: number): number => Number(value.toFixed(digits));

/** Voice worker parameters from the settings (legacy `tts_params`; `sample` is still the voice id here). */
export function ttsParams(s: Dict, said: string): Dict {
  const n = (key: string): number => Number(s[key]);
  const emo = n('emotion') / 100;
  return {
    text: said,
    engine: s.engine,
    voice: s.voice,
    voice2: s.voice2,
    blend: n('blend') / 100,
    sample: s.sample,
    speed: s.speed,
    pitch: s.pitch,
    tone: n('tone') / 100,
    gain: n('volume') / 100,
    exaggeration: pyRound(0.25 + 0.85 * emo, 3),
    cfg: pyRound(0.2 + (0.6 * n('stability')) / 100, 3),
    temperature: pyRound(0.4 + (0.8 * n('variation')) / 100, 3),
    pad_ms: Math.trunc(n('pause_ms')),
  };
}

/** Built-in demos: each is a set of changes on top of the defaults. */
export const PRESETS: { id: string; name: string; builtin: true; settings: Dict }[] = [
  {
    id: 'maya-interviewer',
    name: 'Maya · job interviewer',
    builtin: true,
    settings: {
      look: 'maya',
      voice: 'af_heart',
      name: 'Maya',
      role: 'interviewer',
      mood: 'serious',
      style: 'professional',
      formality: 80,
      warmth: 55,
      humor: 15,
      assertiveness: 70,
      curiosity: 80,
      emotion: 35,
      length: 'short',
      feel: 'natural',
      context: 'The role is a product designer at a mid-sized software company.',
      rules: 'Start by asking the user to introduce themselves.\nAsk one question at a time.',
      resting: 'neutral',
    },
  },
  {
    id: 'daniel-tutor',
    name: 'Daniel · patient tutor',
    builtin: true,
    settings: {
      look: 'daniel',
      voice: 'am_michael',
      name: 'Daniel',
      role: 'tutor',
      mood: 'calm',
      style: 'simple',
      warmth: 80,
      patience: 95,
      humor: 40,
      energy: 45,
      curiosity: 70,
      emotion: 50,
      feel: 'warm',
      speed: 0.95,
      rules: 'Ask what the user wants to learn first.\nUse an everyday example for every idea.',
    },
  },
  {
    id: 'rosa-storyteller',
    name: 'Rosa · storyteller',
    builtin: true,
    settings: {
      look: 'rosa',
      voice: 'bf_emma',
      name: 'Rosa',
      role: 'storyteller',
      mood: 'mysterious',
      style: 'poetic',
      warmth: 85,
      energy: 40,
      emotion: 80,
      length: 'medium',
      speed: 0.9,
      pitch: -1,
      feel: 'film',
      vignette: 40,
      creativity: 85,
      rules: 'Ask what kind of story the user wants, then tell it a few sentences at a time and ask what happens next.',
    },
  },
  {
    id: 'kai-hype',
    name: 'Kai · hype friend',
    builtin: true,
    settings: {
      look: 'kai',
      voice: 'am_puck',
      name: 'Kai',
      role: 'companion',
      mood: 'cheerful',
      style: 'street',
      warmth: 85,
      formality: 5,
      humor: 85,
      energy: 100,
      curiosity: 75,
      emotion: 90,
      speed: 1.1,
      feel: 'neon',
      length: 'short',
      resting: 'happy',
      quirks: 'calls the user “legend”, gets excited about everything',
      see_user: true,
      react: 75,
    },
  },
  {
    id: 'nova-critic',
    name: 'Nova · blunt critic',
    builtin: true,
    settings: {
      look: 'nova',
      voice: 'af_nicole',
      name: 'Nova',
      role: 'debate',
      mood: 'grumpy',
      style: 'professional',
      warmth: 15,
      formality: 60,
      humor: 30,
      assertiveness: 95,
      bluntness: 95,
      patience: 20,
      emotion: 40,
      resting: 'serious',
      feel: 'noir',
      contrast: 110,
      length: 'short',
      never: 'Never agree just to be polite.',
      see_user: true,
      look_mode: 'smart',
      react: 60,
    },
  },
];
