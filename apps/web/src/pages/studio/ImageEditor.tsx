import { ImageEditor as Editor } from '@moonpie/ui/media';
import type { ImageEditSave } from '@moonpie/ui/media';
import { api } from '../../api';
import { useBlobUrl } from './blobs';
import { downloadFile, errorText, sizeOf, titleOf } from './util';
import type { Job } from './util';

export interface ImageEditorProps {
  /** The library image to edit; null keeps the dialog closed. */
  job: Job | null;
  onClose: () => void;
  /** The new image the server made (the original stays as it was). */
  onSaved: (made: Job) => void;
}

/**
 * The Studio's image editor (crop, turn, flip, resize): the shared dialog of `@moonpie/ui/media`, fed with the
 * picture's file and saved with `POST /v1/images/{id}/derive`. "Save & download" then fetches the new image, in
 * another format through `/v1/images/{id}/file?format=`.
 */
export function ImageEditor({ job, onClose, onSaved }: ImageEditorProps) {
  const file = useBlobUrl(job ? (job.result_url ?? api.jobs.urls.result(job.id)) : null);
  const save = async ({ body, download }: ImageEditSave): Promise<void> => {
    if (!job) return;
    const made = await api.studio.imageDerive(job.id, body);
    onSaved(made);
    if (!download) return;
    const url = download.format === 'png' ? (made.result_url ?? api.jobs.urls.result(made.id)) : api.jobs.urls.imageFile(made.id, { format: download.format, quality: download.quality });
    await downloadFile(url, titleOf(made), download.format);
  };
  return (
    <Editor
      open={!!job}
      onClose={onClose}
      src={file.src}
      loadError={file.error ? errorText(file.error) : null}
      size={job ? sizeOf(job) : null}
      transparent={job?.kind === 'cutout'}
      sourceName={job ? titleOf(job) : ''}
      onSave={save}
      errorText={errorText}
    />
  );
}
