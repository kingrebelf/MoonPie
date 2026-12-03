/** The live demo stage of the Decisions playground: one scene per demo example, plus its one-click inputs. */
import type { ReactNode } from 'react';
import { Clapperboard, Gamepad2, House, LayoutTemplate, ListChecks, PawPrint, Play } from 'lucide-react';
import type { DecisionExample, DemoId } from '../model';
import type { DemoProps } from './common';
import { DungeonDemo } from './Dungeon';
import { FormWizardDemo } from './FormWizard';
import { PageBuilderDemo } from './PageBuilder';
import { PetDemo } from './Pet';
import { RoomDemo } from './Room';
import { StoryboardDemo } from './Storyboard';
import './demos.css';

export type { Answers, Ask, DemoProps } from './common';

const SCENES: Record<DemoId, { title: string; icon: ReactNode; Scene: (p: DemoProps) => ReactNode }> = {
  dungeon: { title: 'Live: the dungeon', icon: <Gamepad2 size={17} />, Scene: DungeonDemo },
  page: { title: 'Live: the page it builds', icon: <LayoutTemplate size={17} />, Scene: PageBuilderDemo },
  form: { title: 'Live: the form it builds', icon: <ListChecks size={17} />, Scene: FormWizardDemo },
  room: { title: 'Live: the living room', icon: <House size={17} />, Scene: RoomDemo },
  pet: { title: 'Live: Mochi', icon: <PawPrint size={17} />, Scene: PetDemo },
  storyboard: { title: 'Live: the panel', icon: <Clapperboard size={17} />, Scene: StoryboardDemo },
};

export function DemoStage({ example, ...props }: DemoProps & { example: DecisionExample }) {
  const scene = example.demo ? SCENES[example.demo] : null;
  if (!scene) return null;
  const { Scene } = scene;
  return (
    <section className="dp-card dd-stage" aria-label={scene.title} data-testid="decisions-demo">
      <header className="dp-card__head">
        <span className="dd-stage__icon" aria-hidden>{scene.icon}</span>
        <h3>{scene.title}</h3>
        <span className="dp-muted dd-stage__sub">Built from the answers below, nothing else</span>
      </header>
      <div className="dp-card__body">
        {example.tries && example.tries.length > 0 && (
          <div className="dd-tries dd-tries--top" aria-label="Try another">
            <span className="dp-muted">Try:</span>
            {example.tries.map((t) => (
              <button key={t.label} type="button" className="dd-try" disabled={props.busy} onClick={() => void props.ask(t.state)} title={t.state}>
                <Play size={11} aria-hidden /> {t.label}
              </button>
            ))}
          </div>
        )}
        <Scene {...props} />
      </div>
    </section>
  );
}
