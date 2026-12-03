import { useEffect, useId, useState } from 'react';
import { Button, Callout, Dialog, Field, Input, Textarea } from '@moonpie/ui';
import type { VoiceLibraryEntry } from '@moonpie/shared';
import { api } from '../../../api';
import { errorText } from '../util';
import { parseTags } from '@moonpie/ui/studio';

/** Rename a cloned voice and edit its description, language and tags. */
export function EditVoiceDialog({ entry, onClose, onSaved }: { entry: VoiceLibraryEntry | null; onClose: () => void; onSaved: (entry: VoiceLibraryEntry) => void }) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [language, setLanguage] = useState('');
  const [tags, setTags] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = { name: useId(), desc: useId(), lang: useId(), tags: useId() };
  useEffect(() => {
    if (!entry) return;
    setName(entry.name);
    setDescription(entry.description);
    setLanguage(entry.language);
    setTags(entry.tags.join(', '));
    setError(null);
  }, [entry]);
  const save = async () => {
    if (!entry) return;
    if (!name.trim()) {
      setError('Give the voice a name.');
      return;
    }
    setBusy(true);
    try {
      onSaved(await api.studio.voices.update(entry.id, { name: name.trim(), description: description.trim(), language: language.trim(), tags: parseTags(tags) }));
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={!!entry} onClose={onClose} title="Edit voice" width={480} footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={() => void save()}>Save</Button></>}>
      <form className="vs-clone" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <Field label="Name" htmlFor={ids.name}><Input id={ids.name} value={name} maxLength={40} autoFocus onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Language" htmlFor={ids.lang} optional><Input id={ids.lang} value={language} maxLength={40} onChange={(e) => setLanguage(e.target.value)} /></Field>
        <Field label="Tags" htmlFor={ids.tags} optional hint="Comma separated"><Input id={ids.tags} value={tags} onChange={(e) => setTags(e.target.value)} /></Field>
        <Field label="Description" htmlFor={ids.desc} optional><Textarea id={ids.desc} rows={3} value={description} maxLength={300} onChange={(e) => setDescription(e.target.value)} /></Field>
        {error && <Callout tone="danger">{error}</Callout>}
      </form>
    </Dialog>
  );
}
