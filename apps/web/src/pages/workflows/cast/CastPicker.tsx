/**
 * The Cast picker of the studios: a small button that lists the caller's characters and hands the one chosen to the
 * form (`onPick`), which fills in fields it already has. It shows nothing where Cast cannot be reached (a role
 * without the `images` scope, the focused studio pages) or while there is no character yet.
 *
 * A studio address with `?cast=<id>` (the "Use in..." links of a character sheet) picks that character once.
 */
import { useEffect, useRef } from 'react';
import { UsersRound } from 'lucide-react';
import { Button, Menu } from '@moonpie/ui';
import type { CastCharacter } from '@moonpie/shared';
import { useQuery } from '../../../api';
import { AuthImg } from '../../studio/blobs';
import { castApi } from './api';
import { castFace, takeCastParam, voiceLine } from './logic';
import './cast.css';

export interface CastPickerProps {
  onPick: (character: CastCharacter) => void;
  /** What picking does here, for the menu's heading: "Add as references", "Speak as". */
  action: string;
  /** Only characters this is true for are offered (a voice picker lists only characters with a usable voice). */
  filter?: (character: CastCharacter) => boolean;
  /** `hint`: what is shown under each name. Default: the voice. */
  hint?: (character: CastCharacter) => string;
}

export function CastPicker({ onPick, action, filter, hint }: CastPickerProps) {
  const list = useQuery(['cast-list'], (signal) => castApi.list(signal));
  const all = list.data?.data ?? [];
  const shown = filter ? all.filter(filter) : all;
  // `?cast=`: read once (it is removed from the address), applied when the list has arrived.
  const wanted = useRef<string | null | undefined>(undefined);
  if (wanted.current === undefined) wanted.current = takeCastParam();
  const pick = useRef(onPick);
  pick.current = onPick;
  useEffect(() => {
    if (!wanted.current || !list.data) return;
    const character = list.data.data.find((entry) => entry.id === wanted.current);
    wanted.current = null;
    if (character && (!filter || filter(character))) pick.current(character);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.data]);

  if (list.error || !shown.length) return null;
  return (
    <Menu
      label={`Cast: ${action}`}
      align="start"
      className="cast-picker"
      trigger={<Button type="button" size="sm" variant="outline" icon={<UsersRound size={14} />} data-testid="cast-picker">Cast</Button>}
      items={[
        { heading: action },
        ...shown.map((character) => {
          const face = castFace(character);
          return {
            id: character.id,
            label: character.name,
            detail: hint ? hint(character) : voiceLine(character),
            icon: face ? <AuthImg className="cast-picker__face" src={face} alt="" /> : <UsersRound size={15} />,
            onSelect: () => onPick(character),
          };
        }),
      ]}
    />
  );
}
