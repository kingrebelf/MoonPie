/** `/models`: the model library as a page of its own (owners). The same view as Settings → Model library. */
import { Boxes } from 'lucide-react';
import { useAuth } from '../../app/auth';
import { Page } from '../../components/Page';
import { SettingsDraftProvider } from '../settings/draft';
import { ConfigGate, SaveBar } from '../settings/shared';
import { ModelLibraryTabs } from './ModelLibrary';
import '../settings/settings.css';

export default function ModelsPage() {
  const { has } = useAuth();
  return (
    <Page title="Models" icon={<Boxes size={22} />} eyebrow="Manage" description="Find models that fit this server, download them, add files from the server or your computer, and test them." width="wide">
      <SettingsDraftProvider enabled={has('admin')}>
        <ConfigGate>
          <ModelLibraryTabs />
        </ConfigGate>
        <SaveBar />
      </SettingsDraftProvider>
    </Page>
  );
}
