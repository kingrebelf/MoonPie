/**
 * The Decisions tab: the shared OpenJev playground (`@moonpie/ui/decisions`, the same as the web Studio's), with
 * every call through main (`studio.decide`, `studio.decisionsStatus`) so the key stays there.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { DecisionsPlayground, type DecisionRequestBody, type DecisionResult, type DecisionRun, type DecisionStatusView } from '@moonpie/ui/decisions';
import type { StudioDecisionsStatus } from '../../../shared/media';
import { call, errorMessage } from '../../lib/ipc';

export function DecisionsPanel({ serverUrl }: { serverUrl: string | null }) {
  const [status, setStatus] = useState<StudioDecisionsStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);

  const refresh = useCallback(async (fresh = false) => {
    try {
      setStatus(await call('studio.decisionsStatus', { fresh }));
      setStatusError(null);
    } catch (e) {
      setStatusError(errorMessage(e));
    }
  }, []);
  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 30_000);
    return () => clearInterval(t);
  }, [refresh]);

  const view = useMemo<DecisionStatusView>(() => {
    if (status) return { state: status.status, model: status.models[0]?.name ?? null, detail: status.detail };
    return statusError ? { state: 'down', detail: statusError } : { state: 'unknown' };
  }, [status, statusError]);

  const run = useCallback(async (req: DecisionRequestBody): Promise<DecisionRun> => {
    try {
      const r = await call('studio.decide', req as unknown as { state: string; questions: Record<string, Record<string, unknown>> });
      return { response: r.body as unknown as DecisionResult, ms: r.ms, serverMs: r.serverMs };
    } catch (e) {
      throw new Error(errorMessage(e));
    }
  }, []);

  return (
    <div className="studio__decisions" data-testid="studio-decisions">
      <DecisionsPlayground
        run={run}
        status={view}
        onRefreshStatus={() => void refresh(true)}
        baseUrl={status?.baseUrl ?? serverUrl ?? 'http://127.0.0.1:7700'}
        canRun
        {...(status ? { limits: { max_questions: status.limits.max_questions, max_choices: status.limits.max_choices, max_score_levels: status.limits.max_score_levels } } : {})}
        storageKey="moonpie.desktop.decisions"
      />
    </div>
  );
}
