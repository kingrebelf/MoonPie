import { useCallback, useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { CHAT_HISTORY_ROUTES, type ChatConversationList, type DatasetImage, type ImageLoraRequest, type VoiceTrainTarget } from '@moonpie/shared';
import { TrainingStudio, datasetLibrary as dsLib, type LibraryHost, type LibraryMode, type TrainingHost, type TrainingTab, type TrainingView } from '@moonpie/ui/training';
import { ApiError, api, isAbortError, request } from '../../../api';
import { modelChoice } from '../../chat/lib/store';
import { errorText } from '../util';

const TABS: readonly TrainingTab[] = ['overview', 'datasets', 'new', 'runs', 'media'];
const LIBRARY_MODES: readonly LibraryMode[] = ['library', 'browse', 'new'];

/** An Error a person can read that keeps the HTTP status (the row editor needs to see a 409). */
function readable(e: unknown): Error {
  const err = new Error(errorText(e)) as Error & { status?: number };
  if (e instanceof ApiError) err.status = e.status;
  return err;
}

/** The Dataset Library through the web client. Image URLs are the server's own (same origin, cookie session). */
export function webLibraryHost(): LibraryHost {
  const wrap = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    try {
      return await fn(...a);
    } catch (e) {
      throw readable(e);
    }
  };
  const l = api.training.library;
  // The URLs a page of images handed out (the mock gives data URLs; the server its own paths with a version).
  const known = new Map<string, { thumb: string; file: string }>();
  const remember = (list: readonly DatasetImage[]) => {
    for (const img of list) known.set(img.id, { thumb: img.thumb_url, file: img.url });
    return list;
  };
  return {
    hub: {
      curated: wrap(() => l.hub.curated()),
      search: wrap((q) => l.hub.search(q)),
      dataset: wrap((repo) => l.hub.dataset(repo)),
      preview: wrap((repo, config, split) => l.hub.preview(repo, config, split)),
      avatarSrc: (name) => l.hub.avatarUrl(name),
      assetSrc: (url) => url,
    },
    download: wrap((req) => l.download(req)),
    downloads: wrap(() => l.downloads()),
    resume: wrap((id) => l.resume(id)),
    cancel: wrap((id) => l.cancel(id)),
    create: wrap((req) => l.create(req)),
    patch: wrap((id, p) => l.patch(id, p)),
    tags: wrap(() => l.tags()),
    templates: wrap(() => l.templates()),
    parse: wrap((req) => l.parse(req)),
    editRows: wrap((id, edit) => l.editRows(id, edit)),
    rawRows: wrap((id, offset, limit) => l.rawRows(id, offset, limit)),
    chats: wrap(async () => {
      const list = await request<ChatConversationList>('GET', CHAT_HISTORY_ROUTES.list, { incognito: null });
      return list.conversations.filter((c) => !c.deleted).map((c) => ({ id: c.id, title: c.title, messages: c.messages, updated_at: c.updated_at }));
    }),
    fromChats: wrap((id, req) => l.fromChats(id, req)),
    versions: wrap((id) => l.versions(id)),
    snapshot: wrap((id, note) => l.snapshot(id, note)),
    restore: wrap((id, v) => l.restore(id, v)),
    dropVersion: wrap((id, v) => l.dropVersion(id, v)),
    split: wrap((id, req) => l.split(id, req)),
    dedupe: wrap((id, req) => l.dedupe(id, req)),
    filter: wrap((id, req) => l.filter(id, req)),
    exports: wrap((id) => l.exports(id)),
    exportStart: wrap((id, req) => l.exportStart(id, req)),
    async exportSave(id, file) {
      const a = document.createElement('a');
      a.href = file.url || l.exportUrl(id, file.file);
      a.download = file.file;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
    },
    exportRemove: wrap((id, file) => l.exportRemove(id, file)),
    images: wrap(async (id, q) => {
      const page = await l.images(id, q);
      remember(page.images);
      return page;
    }),
    addImages: wrap(async (id, files, onProgress) => {
      // The screens send batches already; a bigger list is split the same way here.
      const total = files.reduce((n, f) => n + f.file.size, 0);
      const out = { added: 0, corrupt: 0, captions: 0, skipped: [] as { name: string; error: string }[], dataset: null as unknown as Awaited<ReturnType<typeof l.addImages>>['dataset'] };
      let sent = 0;
      for (const batch of dsLib.batchFiles(files.map((f) => ({ ...f, name: f.file.name, size: f.file.size })))) {
        const r = await l.addImages(id, batch.map((b) => (b.path ? { file: b.file, path: b.path } : { file: b.file })));
        out.added += r.added;
        out.corrupt += r.corrupt;
        out.captions += r.captions;
        out.skipped.push(...r.skipped);
        out.dataset = r.dataset;
        sent += batch.reduce((n, b) => n + b.size, 0);
        onProgress?.(sent, total);
      }
      return out;
    }),
    patchImage: wrap(async (id, image, p) => {
      const img = await l.patchImage(id, image, p);
      remember([img]);
      return img;
    }),
    bulkImages: wrap((id, b) => l.bulkImages(id, b)),
    removeImage: wrap((id, image) => l.removeImage(id, image)),
    imageSrc: (id, image, kind, v) => {
      const hit = known.get(image);
      if (hit && (kind === 'thumb' || kind === 'file') && hit[kind]) {
        const url = hit[kind];
        return url.startsWith('data:') || v == null ? url : `${url}${url.includes('?') ? '&' : '?'}v=${v}`;
      }
      return l.imageUrl(id, image, kind, v);
    },
    putImageFile: wrap(async (id, image, kind, file) => remember([await l.putImageFile(id, image, kind, file)])[0]!),
    removeImageFile: wrap(async (id, image, kind) => remember([await l.removeImageFile(id, image, kind)])[0]!),
    caption: wrap((id, req) => l.caption(id, req)),
    check: wrap((id, req) => l.check(id, req)),
    buckets: wrap((id, req) => l.buckets(id, req)),
    captionModels: wrap(() => l.captionModels()),
  };
}

/** Every call of the host through the web client; errors become sentences a person can read. */
export function webTrainingHost(): TrainingHost {
  const wrap = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    try {
      return await fn(...a);
    } catch (e) {
      throw new Error(errorText(e));
    }
  };
  const t = api.training;
  return {
    info: wrap(() => t.info()),
    estimate: wrap((req) => t.estimate(req)),
    datasets: {
      list: wrap(() => t.datasets.list()),
      get: wrap((id) => t.datasets.get(id)),
      rows: wrap((id, offset, limit) => t.datasets.rows(id, offset, limit)),
      upload: wrap((file, opts) => t.datasets.upload(file, opts)),
      importHub: wrap((req) => t.datasets.importHub(req)),
      synthesize: wrap((req) => t.datasets.synthesize(req)),
      mix: wrap((req) => t.datasets.mix(req)),
      patch: wrap((id, p) => t.datasets.patch(id, p)),
      remove: wrap((id) => t.datasets.remove(id)),
    },
    runs: {
      list: wrap(() => t.runs.list()),
      get: wrap((id) => t.runs.get(id)),
      create: wrap((req) => t.runs.create(req)),
      cancel: wrap((id) => t.runs.cancel(id)),
      resume: wrap((id, p) => t.runs.resume(id, p)),
      sample: wrap((id, req) => t.runs.sample(id, req)),
      export: wrap((id, req) => t.runs.export(id, req)),
      metrics: wrap((id, after) => t.runs.metrics(id, after)),
      // Live points over SSE, like the other event streams; reconnects from the last step after a drop.
      subscribeMetrics(id, onPoint) {
        const ctl = new AbortController();
        let after: number | undefined;
        void (async () => {
          for (let attempt = 0; !ctl.signal.aborted; attempt++) {
            try {
              for await (const p of t.runs.metricStream(id, after, { signal: ctl.signal })) {
                after = p.step;
                attempt = 0;
                onPoint(p);
              }
              return; // the run ended and the server closed the stream
            } catch (e) {
              if (ctl.signal.aborted || isAbortError(e)) return;
              await new Promise((r) => setTimeout(r, Math.min(15_000, 1000 * 2 ** attempt)));
            }
          }
        })();
        return () => ctl.abort();
      },
      logs: wrap((id) => t.runs.logs(id)),
    },
    courses: {
      list: wrap(() => t.courses.list()),
      get: wrap((id) => t.courses.get(id)),
      create: wrap((req) => t.courses.create(req)),
      cancel: wrap((id) => t.courses.cancel(id)),
      resume: wrap((id) => t.courses.resume(id)),
      remove: wrap((id) => t.courses.remove(id)),
    },
    adapters: {
      importHub: wrap((req) => t.adapters.importHub(req)),
      upload: wrap((files, opts) => t.adapters.upload(files, opts)),
      mix: wrap((req) => t.adapters.mix(req)),
    },
    library: webLibraryHost(),
    // Voice models of the caller's voice profiles (the voice scope); a key without it simply sees none.
    voices: {
      list: wrap(async () => (await api.studio.voices.list()).library),
      train: wrap((id: string, target?: VoiceTrainTarget) => api.studio.voices.profiles.train(id, target ? { target } : {})),
      removeModel: wrap((id: string, target?: VoiceTrainTarget) => api.studio.voices.profiles.removeModel(id, target)),
    },
    imageLoras: {
      list: wrap(() => api.training.imageLoras.list()),
      create: wrap((req: ImageLoraRequest) => api.training.imageLoras.create(req)),
      cancel: wrap((id: string) => api.training.imageLoras.cancel(id)),
      remove: wrap((id: string) => api.training.imageLoras.remove(id)),
    },
  };
}

/** The Train tab: the shared Training studio over `/v1/training/*`, its view kept in the URL (`?t=runs&run=tr_…`). */
export default function TrainingPanel() {
  const host = useMemo(() => webTrainingHost(), []);
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const initialView = useMemo<TrainingView>(() => {
    const t = params.get('t') as TrainingTab | null;
    const dv = params.get('dv') as LibraryMode | null;
    return { tab: t && TABS.includes(t) ? t : 'overview', run: params.get('run'), dataset: params.get('ds'), library: dv && LIBRARY_MODES.includes(dv) ? dv : null };
    // Read once: afterwards the studio owns the view and writes it back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const onViewChange = useCallback((v: TrainingView) => {
    setParams((p) => {
      const next = new URLSearchParams(p);
      next.set('t', v.tab);
      if (v.run) next.set('run', v.run);
      else next.delete('run');
      if (v.dataset) next.set('ds', v.dataset);
      else next.delete('ds');
      if (v.library && v.library !== 'library') next.set('dv', v.library);
      else next.delete('dv');
      return next;
    }, { replace: true });
  }, [setParams]);
  const onOpenChat = useCallback((modelId: string) => {
    modelChoice.set(modelId);
    navigate('/chat?new=1');
  }, [navigate]);
  return <TrainingStudio host={host} initialView={initialView} onViewChange={onViewChange} onOpenChat={onOpenChat} storageKey="moonpie.studio.training" header={false} />;
}
