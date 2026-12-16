import { useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router';
import { Radio } from 'lucide-react';
import { LiveStage } from '@moonpie/ui/live';
import { useAuth } from '../../app/auth';
import { Page } from '../../components/Page';
import { webLiveBackend, webSpeech, webTranscribe } from './backend';

/**
 * `/live`: Live mode. A character talks with you while an agent session does the work in the background
 * (docs/LIVE-MODE.md).
 */
export default function LivePage() {
  const { user, has } = useAuth();
  const navigate = useNavigate();
  const backend = useMemo(() => webLiveBackend({ userName: user?.username ?? null, userKey: user?.id ?? 'anon' }), [user?.id, user?.username]);
  useEffect(() => () => backend.close(), [backend]);
  const canSpeak = has('voice');
  return (
    <Page title="Live" icon={<Radio size={22} />} description="Talk with a character while an agent does the work in the background. Interrupt any time; watch the work scroll by underneath." width="wide">
      <LiveStage
        backend={backend}
        speech={canSpeak ? webSpeech : null}
        transcribe={canSpeak ? webTranscribe : null}
        onOpenWork={() => {
          const link = backend.worker.link();
          if (link) navigate(link);
        }}
        storageKey={`moonpie.live.${user?.id ?? 'anon'}`}
      />
    </Page>
  );
}
