/**
 * What the Studio's gallery, job drawer and lightbox can do with a job (StudioView.tsx): open, rename, favourite,
 * retry, download, send it to another tab, cancel, and the selection's mass actions. Moved out of StudioView
 * unchanged (UI-41); the object keeps one identity while its inputs do not change.
 */
import { useMemo } from 'react';
import { useToast } from '@moonpie/ui';
import { api } from '../../api';
import type { JobKind } from '../../api';
import type { GalleryActions } from './Gallery';
import { editRequestOf } from './music-edit-model';
import { TAB_OF } from './kinds';
import type { StudioTabId } from './kinds';
import type { Handoff } from './forms';
import { downloadFile, errorText, filesOf, titleOf } from './util';
import type { Body, Job, ResultFile } from './util';
import { isStemsJob, retrySplit } from './stems';
import { askTranslate } from './translate';
import type { useVideoExtend } from './videoExtend';
import type { SendTarget } from './sendTo';

export type StudioActions = GalleryActions & { cancel(job: Job): void; load(job: Job): void; join(ids: string[], trim: boolean): Promise<unknown>; open(id: string): void };

export interface StudioActionsInput {
  allowed: boolean;
  has3d: boolean;
  favorites: GalleryActions['favorites'];
  setDrawer: (id: string | null) => void;
  setLightbox: (id: string | null) => void;
  setConfirm: (job: Job | null) => void;
  setRenaming: (job: Job | null) => void;
  setEditing: (job: Job | null) => void;
  /** Open "ASCII art" for a picture (AsciiArt.tsx). */
  setAscii: (job: Job | null) => void;
  setMixing: (job: Job | null) => void;
  patch: (job: Job) => void;
  adopt: (make: () => Promise<Job[]>) => Promise<string | null>;
  again: (job: Job) => void;
  sendTo: (job: Job, to: SendTarget) => void;
  reachable: GalleryActions['reachable'];
  goTab: (tab: StudioTabId) => void;
  give: (target: StudioTabId, action: Handoff['action'], job: Job, mode?: string) => void;
  submit: (kind: JobKind, body: Body) => Promise<string | null>;
  /** A bigger copy of a picture; null when the server has no upscaler (GET /v1/capabilities). */
  upscale: ((job: Job, scale: number) => void) | null;
  tabId: StudioTabId;
  refetch: () => Promise<unknown> | void;
  video: ReturnType<typeof useVideoExtend>;
  forget: (id: string) => void;
  drawerId: string | null;
  lightbox: string | null;
}

export function useStudioActions({ allowed, has3d, favorites, setDrawer, setLightbox, setConfirm, setRenaming, setEditing, setAscii, setMixing, patch, adopt, again, sendTo, reachable, goTab, give, submit, upscale, tabId, refetch, video, forget, drawerId, lightbox }: StudioActionsInput): StudioActions {
  const toast = useToast();
  return useMemo<StudioActions>(() => ({
    canWrite: allowed,
    has3d,
    favorites,
    details: (job) => setDrawer(job.id),
    view: (job) => setLightbox(job.id),
    remove: (job) => setConfirm(job),
    rename: (job) => setRenaming(job),
    edit: (job) => { setLightbox(null); setEditing(job); },
    ascii: (job) => { setLightbox(null); setAscii(job); },
    favorite: (job, on) => {
      // Shown at once; the server's answer (or its refusal) settles it.
      patch({ ...job, favorite: on });
      api.jobs.update(job.id, { favorite: on }).then(patch, (e: unknown) => {
        patch(job);
        toast.toast({ tone: 'danger', title: 'Could not change the favourite', description: errorText(e) });
      });
    },
    // A split re-splits the same song (or asks for the upload again); anything else runs again on the server with
    // the inputs it kept (no re-upload), the form being the fallback (see `again`).
    retry: (job) => {
      // A song edit runs again through its own route (POST /v1/music/edit), on the same source song.
      const songEdit = job.kind === 'music' ? editRequestOf(job) : null;
      if (songEdit) {
        void adopt(async () => (await api.studio.musicEdit(songEdit)).jobs as unknown as Job[]).then((failure) => { if (failure) toast.toast({ tone: 'danger', title: 'The server did not take that', description: failure }); });
        return;
      }
      if (isStemsJob(job)) {
        retrySplit(job, adopt, (title, description) => toast.toast({ tone: 'info', title, description }));
        return;
      }
      again(job);
    },
    again,
    sendTo,
    reachable,
    download: (job, file?: ResultFile) => {
      const f = file ?? filesOf(job)[0];
      if (!f) return;
      const base = titleOf(job);
      // A converted file (MP3, FLAC, a GLB export) is made on the server first: say so when it takes a moment, so a
      // click never looks like it did nothing.
      let pending: number | null = null;
      const slow = window.setTimeout(() => {
        pending = toast.toast({ tone: 'info', title: `Preparing ${f.label}…`, description: 'The download starts when the file is ready.', duration: 0 });
      }, 500);
      const done = (): void => {
        window.clearTimeout(slow);
        if (pending !== null) toast.dismiss(pending);
      };
      return downloadFile(f.url, ['result', 'glb', 'video', 'wav', 'jpg', 'webp', 'flac', 'mp3', 'ogg'].includes(f.id) ? base : `${base}-${f.id}`, f.ext)
        .then(done, (e: unknown) => {
          done();
          toast.toast({ tone: 'danger', title: 'Download failed', description: errorText(e) });
        });
    },
    to3d: (job) => {
      goTab('3d');
      give('3d', 'source', job);
    },
    cutout: (job) => void submit('cutout', { image_id: job.id }).then((failure) => { if (failure) toast.toast({ tone: 'danger', title: 'Could not remove the background', description: failure }); }),
    ...(upscale ? { upscale } : {}),
    reference: (job) => {
      if (job.kind === 'music' || job.kind === 'sound') {
        if (tabId !== 'music') goTab('music');
        give('music', 'reference', job);
        toast.toast({ tone: 'ok', title: 'Style reference set', description: titleOf(job) });
        return;
      }
      give('images', 'reference', job);
      toast.toast({ tone: 'ok', title: 'Added as a reference', description: titleOf(job) });
    },
    voice: (job) => {
      if (tabId !== 'music') goTab('music');
      give('music', 'voice', job);
    },
    stems: (job) => {
      if (tabId !== 'music') goTab('music');
      give('music', 'stems', job);
    },
    translate: (job) => askTranslate({ id: job.id, name: titleOf(job), kind: job.kind }),
    mix: (job) => setMixing(job),
    editSong: (job, mode) => {
      if (tabId !== 'music') goTab('music');
      give('music', 'edit', job, mode);
    },
    cancel: (job) => {
      api.jobs.cancel(job.id).then(
        (j) => { patch(j); toast.toast({ title: j.state === 'cancelled' ? 'Job cancelled' : `Job is ${j.state}`, description: titleOf(j) }); void refetch(); },
        (e: unknown) => toast.toast({ tone: 'danger', title: 'Could not cancel', description: errorText(e) }),
      );
    },
    load: (job) => {
      if (TAB_OF[job.kind] !== tabId) goTab(TAB_OF[job.kind]);
      give(TAB_OF[job.kind], 'load', job);
    },
    extend: video.extend,
    join: video.join,
    open: (id) => setDrawer(id),
    // Mass actions of the gallery (selection mode): it calls the bulk routes itself and reports back here.
    forget: (ids) => {
      for (const id of ids) forget(id);
      if (drawerId && ids.includes(drawerId)) setDrawer(null);
      if (lightbox && ids.includes(lightbox)) setLightbox(null);
      void refetch();
    },
    patch,
    refresh: () => void refetch(),
  }), [allowed, has3d, favorites, setDrawer, toast, tabId, goTab, give, submit, upscale, adopt, patch, refetch, again, sendTo, reachable, video.extend, video.join, forget, drawerId, lightbox]);
}
