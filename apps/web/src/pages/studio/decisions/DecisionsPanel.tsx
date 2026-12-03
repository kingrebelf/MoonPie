import { useCallback, useMemo, useState } from 'react';
import { DecisionsPlayground, type DecisionRequestBody, type DecisionResult, type DecisionRun, type DecisionStatusView } from '@moonpie/ui/decisions';
import { api, useQuery } from '../../../api';
import { BaseUrlField, CopyAction, useBaseUrls } from '../../keys/ConnectClient';
import { errorText } from '../util';
import './decisions-panel.css';

/**
 * The Decisions tab: the shared playground (`@moonpie/ui/decisions`) over `POST /v1/decisions` with the session, the
 * server's base URLs for the snippets (the Keys page's picker) and OpenJev's status.
 */
export default function DecisionsPanel() {
  const statusQ = useQuery('decisions:status', (signal) => api.chat.decisionsStatus({ signal }), { refreshMs: 30_000 });
  const { options } = useBaseUrls();
  const [origin, setOrigin] = useState<string | null>(null);
  const base = options.find((o) => o.value === origin) ?? options[0];
  const baseUrl = base?.value ?? (typeof window === 'undefined' ? 'http://127.0.0.1:7700' : window.location.origin);

  const status = useMemo<DecisionStatusView>(() => {
    const s = statusQ.data;
    if (!s) return statusQ.error ? { state: 'down', detail: errorText(statusQ.error) } : { state: 'unknown' };
    return { state: s.status, model: s.models[0]?.name ?? null, detail: s.detail };
  }, [statusQ.data, statusQ.error]);

  const run = useCallback(async (req: DecisionRequestBody, signal: AbortSignal): Promise<DecisionRun> => {
    const started = performance.now();
    try {
      const { body, serverMs } = await api.chat.decisions({ ...req }, { signal });
      return { response: body as unknown as DecisionResult, ms: performance.now() - started, serverMs };
    } catch (e) {
      throw new Error(errorText(e));
    }
  }, []);

  const limits = statusQ.data?.limits;
  return (
    <DecisionsPlayground
      run={run}
      status={status}
      onRefreshStatus={() => void api.chat.decisionsStatus({ fresh: true }).then(() => statusQ.refetch(), () => statusQ.refetch())}
      baseUrl={baseUrl}
      baseUrlSlot={options.length > 0 ? <BaseUrlField base={base} options={options} value={baseUrl} onChange={setOrigin} testId="decisions-base-url" /> : null}
      renderCopy={(text, label, icon) => <CopyAction text={text} label={label} icon={icon} size="sm" />}
      // Even when the last status said down: the run's own error says what is wrong right now.
      canRun
      {...(limits ? { limits: { max_questions: limits.max_questions, max_choices: limits.max_choices, max_score_levels: limits.max_score_levels } } : {})}
      storageKey="moonpie.studio.decisions"
      className="st-decisions"
    />
  );
}
