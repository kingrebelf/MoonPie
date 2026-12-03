import { Gauge } from 'lucide-react';
import { Slider } from '@moonpie/ui';
import { SOUND_WINDOW_AUTO, fitSoundWindow, soundWindowFloor, soundWindowLabel } from '@moonpie/shared';
import './song-lyrics.css';

/**
 * MOSS "denoise window" (`window_seconds`): the model works on a window of this length and trims to the chosen length.
 * Shorter is faster; the slider never goes below the sound's own length, and its right end is the automatic 30 s.
 */
export function MossWindowSlider({ value, seconds, onChange }: { value: number; seconds: number; onChange: (v: number) => void }) {
  const floor = soundWindowFloor(seconds);
  return (
    <div className="sd-window" data-testid="studio-sound-window">
      <Slider
        label={
          <span className="sd-window__label">
            <Gauge size={14} aria-hidden /> Denoise window
          </span>
        }
        value={fitSoundWindow(value, seconds)}
        onChange={onChange}
        min={floor}
        max={SOUND_WINDOW_AUTO}
        step={1}
        disabled={floor >= SOUND_WINDOW_AUTO}
        format={soundWindowLabel}
      />
      <p className="muted tiny sd-window__hint">
        {floor >= SOUND_WINDOW_AUTO ? 'A sound this long uses the full 30 s window.' : 'MOSS works on a window this long, then trims to your length. Shorter is faster; it can never be shorter than the sound.'}
      </p>
    </div>
  );
}
