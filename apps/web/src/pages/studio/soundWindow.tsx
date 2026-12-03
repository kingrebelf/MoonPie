import { Gauge } from 'lucide-react';
import { Slider } from '@moonpie/ui';
import { SOUND_WINDOW_AUTO, fitSoundWindow, soundWindowFloor, soundWindowLabel } from '@moonpie/shared';
import './sound-knobs.css';

/**
 * MOSS "denoise window" (`window_seconds`): the model always works on a window of this length and cuts the sound to
 * the chosen length afterwards. Short sounds render faster with a short window. The slider never goes below the
 * sound's own length (the job would fail), and its right end is the automatic 30 s window.
 */
export function MossWindowSlider({ value, seconds, onChange }: { value: number; seconds: number; onChange: (v: number) => void }) {
  const floor = soundWindowFloor(seconds);
  const shown = fitSoundWindow(value, seconds);
  return (
    <div className="st-window" data-testid="sound-window">
      <Slider
        label={<span className="st-window__label"><Gauge size={14} aria-hidden /> Denoise window</span>}
        value={shown}
        onChange={(v) => onChange(v)}
        min={floor}
        max={SOUND_WINDOW_AUTO}
        step={1}
        disabled={floor >= SOUND_WINDOW_AUTO}
        format={soundWindowLabel}
      />
      <p className="st-hint st-window__hint">
        {floor >= SOUND_WINDOW_AUTO
          ? 'A sound this long uses the full 30 s window.'
          : 'MOSS works on a window this long, then trims to your length. Shorter is faster; it can never be shorter than the sound.'}
      </p>
    </div>
  );
}
