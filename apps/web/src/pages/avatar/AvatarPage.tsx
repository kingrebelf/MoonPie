import { KindBadge } from '@moonpie/ui';
import { useAuth } from '../../app/auth';
import { Page } from '../../components/Page';
import { AvatarExperience } from './AvatarExperience';

/** `/avatar` (and the legacy address `/avatar/`): the avatar conversation as a page of its own. */
export default function AvatarPage() {
  const { has } = useAuth();
  return (
    <Page title="Avatar" icon={<KindBadge kind="avatar" size={26} title="" />} description="A face you talk to: it listens, answers in its own voice and moves its lips to the words. Pick a character, switch it on and start talking." width="wide">
      <AvatarExperience canUse={has('avatar')} />
    </Page>
  );
}
