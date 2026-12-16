import { AsciiArtDialog } from '@moonpie/ui/media';
import { api } from '../../api';
import { useBlobUrl } from './blobs';
import { errorText, sizeOf, titleOf } from './util';
import type { Job } from './util';

/**
 * "ASCII art" in the Studio: the shared dialog of `@moonpie/ui/media` (live preview, palette, detail), fed with the
 * picture's file and saved with `POST /v1/images/{id}/ascii` as a new library image.
 */
export function AsciiArt({ job, onClose, onSaved }: { job: Job | null; onClose: () => void; onSaved: (made: Job) => void }) {
  const file = useBlobUrl(job ? (job.result_url ?? api.jobs.urls.result(job.id)) : null);
  return (
    <AsciiArtDialog
      open={!!job}
      onClose={onClose}
      src={file.src}
      loadError={file.error ? errorText(file.error) : null}
      size={job ? sizeOf(job) : null}
      sourceName={job ? titleOf(job) : ''}
      onSave={async (body) => {
        if (!job) return;
        onSaved((await api.studio.imageAscii(job.id, body)) as Job);
      }}
      errorText={errorText}
    />
  );
}
