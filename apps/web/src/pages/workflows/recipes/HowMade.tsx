/**
 * "How this was made": the chain of jobs behind a finished result (prompt, studio, model, settings, the results it
 * fed), and Save as recipe, which turns that chain into a recipe with the first prompt as the blank.
 */
import { useState } from 'react';
import { ChefHat, Route } from 'lucide-react';
import { recipeIssues } from '@moonpie/shared';
import { Button, Callout, Dialog, Skeleton, useToast } from '@moonpie/ui';
import { useQuery } from '../../../api';
import { errorText } from '../../studio/util';
import { recipesApi } from './api';
import { JobTile } from './JobTile';
import './recipes.css';

const KIND_WORD: Record<string, string> = { image: 'Image studio', cutout: 'Cut-out', '3d': '3D studio', sound: 'Sound studio', music: 'Music studio', video: 'Video studio', voice: 'Voice studio', avatar: 'Avatar' };
const HIDE = new Set(['prompt', 'input', 'lyrics', 'reference_ids', 'references']);

function paramsLine(params: Record<string, unknown>): string {
  return Object.entries(params)
    .filter(([key, value]) => !HIDE.has(key) && value !== null && value !== '' && typeof value !== 'object')
    .slice(0, 8)
    .map(([key, value]) => `${key} ${String(value)}`)
    .join(' · ');
}

export function HowMadeDialog({ jobId, open, onClose }: { jobId: string; open: boolean; onClose: () => void }) {
  const toast = useToast();
  const how = useQuery(['how-made', jobId], (signal) => recipesApi.fromJob(jobId, { signal }), { enabled: open });
  const [busy, setBusy] = useState(false);
  const issues = how.data ? recipeIssues(how.data.draft) : [];
  const save = (): void => {
    if (!how.data) return;
    setBusy(true);
    recipesApi.create(how.data.draft)
      .then((saved) => {
        toast.toast({ tone: 'ok', title: 'Saved as a recipe', description: `"${saved.recipe.name}" is on Workflows → Recipes: fill its blank and press Bake.` });
        onClose();
      }, (e: unknown) => toast.toast({ tone: 'danger', title: 'Could not save the recipe', description: errorText(e) }))
      .finally(() => setBusy(false));
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      width={620}
      title="How this was made"
      description="Every step that led to this result, oldest first."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Close</Button>
          <Button variant="primary" icon={<ChefHat size={15} />} loading={busy} disabled={!how.data || issues.length > 0} onClick={save} data-testid="how-save-recipe">Save as recipe</Button>
        </>
      }
    >
      <div className="rcp-how" data-testid="how-made">
        {how.loading ? <Skeleton height={160} radius={12} /> : how.error ? (
          <Callout tone="danger" title="Could not read how this was made">{errorText(how.error)}</Callout>
        ) : how.data ? (
          <>
            <ol className="rcp-how__chain">
              {how.data.chain.map((step, i) => (
                <li className="rcp-how__step" key={step.job_id}>
                  <JobTile id={step.job_id} />
                  <div>
                    <h5>{i + 1}. {KIND_WORD[step.kind] ?? step.kind} · {step.model}</h5>
                    {step.prompt && <p>“{step.prompt}”</p>}
                    <p className="rcp-how__params">{paramsLine(step.params) || 'default settings'}</p>
                  </div>
                </li>
              ))}
            </ol>
            <p className="rcp-dim">
              As a recipe: {how.data.draft.steps.map((step) => step.title || step.kind).join(' → ')}
              {how.data.draft.blanks[0] ? `, with the blank "${how.data.draft.blanks[0].example.slice(0, 80)}"` : ''}.
            </p>
            {how.data.notes.map((note) => <Callout key={note} tone="info" title="Not carried over">{note}</Callout>)}
            {issues.length > 0 && <Callout tone="warn" title="This chain cannot be a recipe as it is">{issues[0]}</Callout>}
          </>
        ) : null}
      </div>
    </Dialog>
  );
}

/** The button for a finished job's drawer. */
export function HowMadeButton({ jobId }: { jobId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" icon={<Route size={15} />} onClick={() => setOpen(true)} data-testid="drawer-how-made">How this was made</Button>
      {open && <HowMadeDialog jobId={jobId} open onClose={() => setOpen(false)} />}
    </>
  );
}
