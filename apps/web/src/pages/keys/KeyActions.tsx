import { useEffect, useState } from 'react';
import { RefreshCw, Trash2 } from 'lucide-react';
import { Button, Callout, ConfirmDialog, Dialog, Field, Input, useToast } from '@moonpie/ui';
import { api, invalidateQueries, type ApiKey, type ApiKeyWithSecret } from '../../api';
import { KeyReveal, keyErrorText, type ConnectModels } from './CreateKeyDialog';
import { maskedKey } from './keyMeta';

export type KeyAction = { type: 'rotate' | 'delete' | 'toggle'; key: ApiKey } | null;

/** The confirm dialogs behind the row menu and the detail header: rotate (then show once), disable / enable, delete. */
export function KeyActionDialogs({ action, onClose, connect, onDeleted }: { action: KeyAction; onClose: () => void; connect: ConnectModels; onDeleted?: (id: string) => void }) {
  const toast = useToast();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [rotated, setRotated] = useState<ApiKeyWithSecret | null>(null);
  const key = action?.key;

  useEffect(() => {
    setTyped('');
    setBusy(false);
  }, [action]);

  const fail = (what: string) => (e: unknown) => {
    toast.error(what, keyErrorText(e));
    throw e;
  };

  return (
    <>
      <ConfirmDialog
        open={action?.type === 'rotate' && !rotated}
        onClose={onClose}
        title={<><RefreshCw size={18} style={{ verticalAlign: '-3px', marginRight: 8 }} aria-hidden />Rotate “{key?.name}”?</>}
        description="A new secret is made and the old one stops working at once. Every client that uses this key needs the new one."
        confirmLabel="Rotate key"
        danger
        onConfirm={async () => {
          if (!key) return;
          const r = await api.keys.rotate(key.id).catch(fail('The key was not rotated'));
          setRotated(r);
          invalidateQueries('keys');
        }}
      >
        {key?.legacy && <Callout tone="info" title="This is an imported key">After rotating it becomes an ordinary Moon-Pie key (<code>mp_…</code>) and loses the legacy flag.</Callout>}
        {key && <p className="mp-muted mp-mono" style={{ marginTop: 10 }}>{maskedKey(key)}</p>}
      </ConfirmDialog>

      <Dialog open={!!rotated} onClose={() => { setRotated(null); onClose(); }} dismissable={false} width={760} className="keys-dialog keys-dialog--reveal">
        {rotated && <KeyReveal result={rotated} verb="rotated" connect={connect} onDone={() => { setRotated(null); onClose(); }} />}
      </Dialog>

      <ConfirmDialog
        open={action?.type === 'toggle'}
        onClose={onClose}
        title={key?.enabled ? `Disable “${key?.name}”?` : `Enable “${key?.name}”?`}
        description={key?.enabled ? 'Requests with this key get 401 until you enable it again. Nothing is deleted.' : 'The key starts working again with the same secret and limits.'}
        confirmLabel={key?.enabled ? 'Disable key' : 'Enable key'}
        danger={!!key?.enabled}
        onConfirm={async () => {
          if (!key) return;
          await api.keys.setEnabled(key.id, !key.enabled).catch(fail('The key was not changed'));
          invalidateQueries('keys');
          toast.ok(key.enabled ? 'Key disabled' : 'Key enabled', key.name);
        }}
      />

      <Dialog
        open={action?.type === 'delete'}
        onClose={onClose}
        width={480}
        title={<><Trash2 size={18} style={{ verticalAlign: '-3px', marginRight: 8 }} aria-hidden />Delete “{key?.name}”?</>}
        description="The key stops working at once and leaves the list. Its past requests stay in the monitor. This cannot be undone."
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button
              variant="danger"
              data-testid="key-delete-confirm"
              disabled={typed.trim() !== key?.name}
              loading={busy}
              onClick={async () => {
                if (!key) return;
                setBusy(true);
                try {
                  await api.keys.remove(key.id);
                  // Leave the key's page first, then refetch the list alone: refetching the key's own usage or
                  // request queries would ask the server about a key that no longer exists.
                  onDeleted?.(key.id);
                  onClose();
                  invalidateQueries((k) => k === 'keys');
                  toast.ok('Key deleted', key.name);
                } catch (e) {
                  toast.error('The key was not deleted', keyErrorText(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              Delete key
            </Button>
          </>
        }
      >
        <Field label={<>Type <strong className="keys-typename">{key?.name}</strong> to confirm</>}>
          <Input data-testid="key-delete-name" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={key?.name} autoComplete="off" spellCheck={false} data-autofocus />
        </Field>
      </Dialog>
    </>
  );
}
