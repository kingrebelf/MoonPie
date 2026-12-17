import { useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router';
import { LiveStage } from '@moonpie/ui/live';
import { useAuth } from '../../app/auth';
import { webLiveBackend, webSpeech, webTranscribe } from './backend';
import { conversationModel } from './conversation-model';

export function LivePane({ callId, models, active, onSaved }: {
  callId: string | null;
  models: readonly { id: string; label?: string | null; capabilities: { chat: boolean } }[];
  active: string | null;
  onSaved: (id: string) => void;
}) {
  const { user, has } = useAuth();
  const navigate = useNavigate();
  const backend = useMemo(() => webLiveBackend({ userName: user?.username ?? null, userKey: user?.id ?? 'anon' }), [user?.id, user?.username]);
  useEffect(() => () => backend.close(), [backend]);
  return (
    <LiveStage
      backend={backend}
      callId={callId}
      onSaved={onSaved}
      models={models}
      defaultVoice={conversationModel(active, models)}
      defaultWorker={active ?? 'Server default'}
      speech={has('voice') ? webSpeech : null}
      transcribe={has('voice') ? webTranscribe : null}
      onOpenWork={(id) => navigate(`/agents/sessions/${encodeURIComponent(id)}`)}
      storageKey={`moonpie.live.${user?.id ?? 'anon'}`}
    />
  );
}
