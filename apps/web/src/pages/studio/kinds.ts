import type { ModelKind } from '@moonpie/ui';
import type { JobKind, Scope } from '../../api';

export const STUDIO_TAB_IDS = ['images', '3d', 'sound', 'music', 'video', 'avatar', 'voice', 'decisions', 'train'] as const;
export type StudioTabId = (typeof STUDIO_TAB_IDS)[number];

export interface StudioKind {
  id: StudioTabId;
  /** The main job kind (form default) and badge. `decisions` and `train` are not job kinds: they have their own panels. */
  kind: ModelKind;
  /** Every job kind shown in this tab's queue and gallery. */
  jobKinds: JobKind[];
  /** The scope the server asks for on this tab's routes. */
  scope: Scope;
  label: string;
  title: string;
  blurb: string;
  noun: string;
  emptyTitle: string;
  emptyText: string;
}

export const KINDS: Record<StudioTabId, StudioKind> = {
  images: {
    id: 'images', kind: 'image', jobKinds: ['image', 'cutout'], scope: 'images', label: 'Images', title: 'Image studio', noun: 'image',
    blurb: 'Text to image in a few seconds, with up to four reference pictures. Cutout lifts a subject off its background.',
    emptyTitle: 'The gallery wall is bare', emptyText: 'Describe a picture and it will hang here as soon as it is out of the oven.',
  },
  '3d': {
    id: '3d', kind: '3d', jobKinds: ['3d'], scope: '3d', label: '3D', title: '3D studio', noun: 'model',
    blurb: 'A cut-out picture of one object in, a mesh out that you can turn around and download as GLB.',
    emptyTitle: 'No models on the shelf yet', emptyText: 'Drop in a picture of one object and turn it around here when it is done.',
  },
  sound: {
    id: 'sound', kind: 'sound', jobKinds: ['sound'], scope: 'sound', label: 'Sound', title: 'Sound studio', noun: 'sound',
    blurb: 'Sound effects and ambience from a line of text, half a second to thirty seconds long.',
    emptyTitle: 'Quiet in here', emptyText: 'Describe a sound and listen to it here. Variations give you a few takes to choose from.',
  },
  music: {
    id: 'music', kind: 'music', jobKinds: ['music'], scope: 'sound', label: 'Music', title: 'Music studio', noun: 'song',
    blurb: 'Full songs with sung lyrics, or instrumentals, from a style and your words. Two takes per request.',
    emptyTitle: 'No songs yet', emptyText: 'Pick a style, write or generate lyrics, and your first two takes will play here.',
  },
  video: {
    id: 'video', kind: 'video', jobKinds: ['video'], scope: 'video', label: 'Video', title: 'Video studio', noun: 'clip',
    blurb: 'Clips of up to five seconds from text, a start image, keyframes or reference pictures.',
    emptyTitle: 'Nothing on the reel yet', emptyText: 'Write a shot description and the first clip will play here.',
  },
  avatar: {
    id: 'avatar', kind: 'avatar', jobKinds: ['avatar'], scope: 'avatar', label: 'Avatar', title: 'Avatar', noun: 'avatar',
    blurb: 'A talking face that answers in real time. This page shows whether it is switched on and what it is set up with.',
    emptyTitle: '', emptyText: '',
  },
  voice: {
    id: 'voice', kind: 'voice', jobKinds: ['voice'], scope: 'voice', label: 'Voice', title: 'Voice studio', noun: 'line',
    blurb: 'Speech from text. The line plays as soon as the server answers and stays in the list below.',
    emptyTitle: 'No lines recorded', emptyText: 'Type something to say and it will be read aloud here.',
  },
  train: {
    id: 'train', kind: 'train', jobKinds: [], scope: 'training', label: 'Train', title: 'Training studio', noun: 'run',
    blurb: 'Teach a language model your data on the GPUs of this server: fine-tune, align with preferences or rewards, distil a big model into a small one, or build one from scratch.',
    emptyTitle: '', emptyText: '',
  },
  decisions: {
    id: 'decisions', kind: 'decisions', jobKinds: [], scope: 'decisions', label: 'Decisions', title: 'Decisions', noun: 'decision',
    blurb: 'Yes/no, pick-one and score questions about a text, answered in about a tenth of a second by OpenJev, a small encoder on this server.',
    emptyTitle: '', emptyText: '',
  },
};

export const CREATE_ROUTE: Record<JobKind, string> = {
  image: '/v1/images/generations', cutout: '/v1/images/cutout', '3d': '/v1/assets', sound: '/v1/sounds', music: '/v1/music', video: '/v1/videos',
  avatar: '/v1/avatars/turn', voice: '/v1/audio/speech', train: '/v1/training/runs', render: '/v1/renders',
};

/** Tab a job kind lives in. */
export const TAB_OF: Record<JobKind, StudioTabId> = {
  image: 'images', cutout: 'images', '3d': '3d', sound: 'sound', music: 'music', video: 'video', avatar: 'avatar', voice: 'voice',
  // Training runs live in the Train tab (never listed with the media studios' jobs).
  train: 'train',
  // Renders have their own page (Workflows > Render); the 3D tab is the closest studio.
  render: '3d',
};

export function isStudioKindId(v: string | undefined): v is StudioTabId {
  return v !== undefined && Object.prototype.hasOwnProperty.call(KINDS, v);
}
