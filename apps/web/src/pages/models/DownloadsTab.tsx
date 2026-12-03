/** Downloads: the transfers (progress, cancel, resume) and, once a model's files are in, the step that adds it. */
import { useMemo, useState } from 'react';
import { CheckCheck, Hourglass, PackagePlus, X } from 'lucide-react';
import { Badge, Button, Card, Skeleton } from '@moonpie/ui';
import { api, useQuery, type RegisterModelRequest } from '../../api';
import { DownloadsCard } from '../settings/sections/ModelDownloads';
import { RegisterDialog, gb, type RegisterDefaults } from './parts';
import { dropPlan, readPlans, readyToAdd } from './plans';

export function DownloadsTab({ takenIds }: { takenIds: readonly string[] }) {
  const downloads = useQuery('model-downloads', (signal) => api.modelDownloads.list({ signal }), { refreshMs: 3000 });
  const reg = useQuery('models-registry', (signal) => api.registry.list({ signal }));
  const [plansVersion, setPlansVersion] = useState(0);
  const [adding, setAdding] = useState<{ source: RegisterModelRequest['source']; defaults: RegisterDefaults } | null>(null);
  const registered = useMemo(() => new Set((reg.data?.models ?? []).flatMap((m) => (m.type === 'llama-server' ? [m.gguf] : []))), [reg.data]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const ready = useMemo(() => readyToAdd(downloads.data?.downloads ?? [], readPlans(), registered), [downloads.data, registered, plansVersion]);

  return (
    <div className="set-stack">
      <Card className="ml-ready" data-testid="ready-to-add">
        <header className="ml-ready__head">
          <span className="set-card__icon" aria-hidden><PackagePlus size={18} /></span>
          <div>
            <h3 className="set-card__title">Ready to add</h3>
            <p className="set-card__desc">Downloaded model files that are not language models yet. Adding one reads its header and fills in context, slots, VRAM, the vision projector and the draft model.</p>
          </div>
        </header>
        {!downloads.data ? <Skeleton height={60} radius={12} /> : ready.length === 0 ? (
          <p className="set-note" data-testid="ready-empty"><CheckCheck size={14} aria-hidden /> Nothing waiting. Start a download from Discover, or from a link below.</p>
        ) : (
          <ul className="ml-ready__list">
            {ready.map((item) => (
              <li key={item.download.id} className="ml-ready__row" data-testid={`ready-${item.download.filename}`}>
                <div className="ml-ready__what">
                  <strong className="mp-truncate">{item.plan?.label ?? item.download.filename}</strong>
                  <span className="mp-dim mp-truncate">{item.plan ? `${item.plan.repo} · ` : ''}{item.download.filename} · {gb(item.download.total ?? item.download.bytes)}</span>
                  <span className="ml-flags">
                    {item.plan?.mmproj && <Badge size="sm" tone={item.mmproj ? 'info' : 'neutral'} outline={!item.mmproj}>{item.mmproj ? 'Vision projector ready' : 'Vision projector downloading'}</Badge>}
                    {item.plan?.draft && <Badge size="sm" tone={item.draft ? 'info' : 'neutral'} outline={!item.draft}>{item.draft ? 'Draft model ready' : 'Draft model downloading'}</Badge>}
                  </span>
                </div>
                {item.complete ? (
                  <Button
                    variant="primary" size="sm" icon={<PackagePlus size={14} />} data-testid={`ready-add-${item.download.filename}`}
                    onClick={() => setAdding({
                      source: { kind: 'download', id: item.download.id },
                      defaults: {
                        label: item.plan?.label,
                        // A downloaded drafter is attached by path; without one the server looks for a drafter beside the model ('auto').
                        ...(item.plan ? { mmproj: item.mmproj ?? null } : {}),
                        ...(item.draft ? { draft: item.draft } : {}),
                        ...(item.plan?.template_repo ? { template_repo: item.plan.template_repo } : {}),
                      },
                    })}
                  >
                    Add as a model
                  </Button>
                ) : <Badge size="sm" icon={<Hourglass size={11} />}>Waiting for the other files</Badge>}
                {item.plan && (
                  <Button size="sm" variant="ghost" icon={<X size={13} />} aria-label="Forget this plan" title="Forget the grouping (the files stay)" onClick={() => { dropPlan(item.download.id); setPlansVersion((v) => v + 1); }} />
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      <DownloadsCard takenIds={takenIds} />
      <RegisterDialog
        open={!!adding} onClose={() => setAdding(null)} source={adding?.source ?? null} defaults={adding?.defaults}
        onDone={(r) => {
          if (adding?.source.kind === 'download') dropPlan(adding.source.id);
          setPlansVersion((v) => v + 1);
          void downloads.refetch();
          void reg.refetch();
          void r;
        }}
      />
    </div>
  );
}
