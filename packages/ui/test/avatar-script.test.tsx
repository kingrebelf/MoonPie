import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AVATAR_RECORDING_STEPS } from '@moonpie/shared';
import {
  PROMPTER_DEFAULTS, PROMPTER_LIMITS, Recorder, SCRIPT_TEMPLATES, ScriptPrompter, parseScript, prompterProgress, readPrompterPrefs, scriptSeconds,
  scriptWords, templateForStep,
} from '../src/avatar-studio';

const spoken = (text: string): string => parseScript(text).flat().map((t) => (t.kind === 'text' ? t.text : ' ')).join(' ').toLowerCase();

describe('avatar training scripts', () => {
  it('has a ready-made script for every recording step', () => {
    for (const step of AVATAR_RECORDING_STEPS) expect(templateForStep(step.id).step).toBe(step.id);
    expect(new Set(SCRIPT_TEMPLATES.map((t) => t.id)).size).toBe(SCRIPT_TEMPLATES.length);
  });

  it('fits each script to its step: about the time the step asks for', () => {
    for (const step of AVATAR_RECORDING_STEPS) {
      const seconds = scriptSeconds(templateForStep(step.id).text);
      expect(seconds, step.id).toBeGreaterThan(step.seconds * 0.5);
      expect(seconds, step.id).toBeLessThan(step.seconds * 1.4);
    }
  });

  it('the talking script covers the mouth shapes lip-sync needs, with pauses and several tones', () => {
    const talk = templateForStep('talk').text;
    const words = spoken(talk);
    // Lips closed (p/b/m), teeth on lip (f/v), tongue (th), rounded (oo/oh/w), wide (ee), open (ah).
    for (const re of [/\bp/, /\bb/, /\bm/, /\bf/, /v/, /th/, /oo|ou/, /\bw/, /ee|ea/, /a/]) expect(words, String(re)).toMatch(re);
    const tokens = parseScript(talk).flat();
    expect(tokens.filter((t) => t.kind === 'pause').length).toBeGreaterThanOrEqual(4);
    const tones = new Set(tokens.filter((t) => t.kind === 'cue').map((t) => (t.kind === 'cue' ? t.text : '')));
    expect(tones.size).toBeGreaterThanOrEqual(4);
    // The expressions script has several emotional tones too, and the gestures one tells the hands what to do.
    expect(parseScript(templateForStep('expressions').text).flat().filter((t) => t.kind === 'cue').length).toBeGreaterThanOrEqual(5);
    expect(templateForStep('gestures').text).toMatch(/\[(count|point|hands)/);
  });

  it('parses paragraphs, pauses and cues; cues and pauses are not read', () => {
    const paras = parseScript('[smile] Hello   there. [pause] Bye.\n\n\n  Second line ...  end [] \r\n\r\n   ');
    expect(paras).toEqual([
      [{ kind: 'cue', text: 'smile' }, { kind: 'text', text: ' Hello there. ' }, { kind: 'pause' }, { kind: 'text', text: ' Bye.' }],
      [{ kind: 'text', text: 'Second line' }, { kind: 'pause' }, { kind: 'text', text: ' end' }],
    ]);
    expect(scriptWords('[smile] Hello there, friend! [pause] — 42')).toBe(4);
    expect(parseScript('')).toEqual([]);
    expect(parseScript('plain text with no markup')).toEqual([[{ kind: 'text', text: 'plain text with no markup' }]]);
  });

  it('times a script from its words, pauses and cues, at the chosen speed', () => {
    const words = 'word '.repeat(130);
    expect(scriptSeconds(words, 130)).toBe(60);
    expect(scriptSeconds(words, 65)).toBe(scriptSeconds(words, PROMPTER_LIMITS.minWpm)); // clamped
    expect(scriptSeconds(`${words} [pause]`, 130)).toBeCloseTo(60 + PROMPTER_LIMITS.pauseSeconds);
    expect(scriptSeconds('[turn left]')).toBeGreaterThan(0);
    expect(scriptSeconds('   ')).toBe(0);
  });

  it('teleprompter progress waits for the lead-in, then runs to the end and stays there', () => {
    expect(prompterProgress(0, 60)).toBe(0);
    expect(prompterProgress(1.5, 60)).toBe(0);
    expect(prompterProgress(32, 60)).toBeCloseTo(0.5);
    expect(prompterProgress(500, 60)).toBe(1);
    expect(prompterProgress(10, 0)).toBe(0);
    expect(prompterProgress(Number.NaN, 60)).toBe(0);
  });

  it('reads saved settings safely: off by default, odd values fall back', () => {
    expect(readPrompterPrefs(null)).toEqual(PROMPTER_DEFAULTS);
    expect(PROMPTER_DEFAULTS.show).toBe(false);
    expect(readPrompterPrefs('not json')).toEqual(PROMPTER_DEFAULTS);
    expect(readPrompterPrefs('[1,2]')).toEqual(PROMPTER_DEFAULTS);
    expect(readPrompterPrefs(JSON.stringify({ show: true, useOwn: true, own: 'Hi', scroll: false, wpm: 999, size: 'l' })))
      .toEqual({ show: true, useOwn: true, own: 'Hi', scroll: false, wpm: PROMPTER_LIMITS.maxWpm, size: 'l' });
    expect(readPrompterPrefs(JSON.stringify({ show: 'yes', wpm: 'fast', size: 'xl', own: 5 }))).toEqual(PROMPTER_DEFAULTS);
    expect(readPrompterPrefs(JSON.stringify({ own: 'x'.repeat(50_000) })).own.length).toBe(20_000);
  });
});

describe('script prompter', () => {
  it('shows the ready-made script of the step being recorded, with cues and pauses', () => {
    const html = renderToStaticMarkup(<ScriptPrompter prefs={{ ...PROMPTER_DEFAULTS, show: true }} onPrefs={() => undefined} step="expressions" recording={false} />);
    expect(html).toContain(templateForStep('expressions').label);
    expect(html).toContain('mp-avs-script__cue');
    expect(html).toContain('mp-avs-script__pause');
    expect(html).toContain('really happy');
    expect(html).not.toContain('Your script');
  });

  it('shows the person’s own script, with a box to write it in', () => {
    const html = renderToStaticMarkup(<ScriptPrompter prefs={{ ...PROMPTER_DEFAULTS, useOwn: true, own: 'My very own words. [smile]' }} onPrefs={() => undefined} step="talk" />);
    expect(html).toContain('My very own words.');
    expect(html).toContain('aria-label="Your script"');
    const empty = renderToStaticMarkup(<ScriptPrompter prefs={{ ...PROMPTER_DEFAULTS, useOwn: true }} onPrefs={() => undefined} />);
    expect(empty).toContain('Your script is empty');
  });

  it('without a step (for uploads) lets the person pick any ready-made script', () => {
    const html = renderToStaticMarkup(<ScriptPrompter prefs={PROMPTER_DEFAULTS} onPrefs={() => undefined} />);
    expect(html).toContain('aria-label="Ready-made script"');
    for (const t of SCRIPT_TEMPLATES) expect(html).toContain(t.label);
  });

  it('the recorder works without a script: the switch is there, off, and no script shows', () => {
    const html = renderToStaticMarkup(<Recorder framing="half_body" onTake={async () => undefined} />);
    expect(html).toContain('Show a script to read');
    expect(html).not.toContain('mp-avs-script__text');
    expect(html).toContain('Turn on the camera');
  });
});
