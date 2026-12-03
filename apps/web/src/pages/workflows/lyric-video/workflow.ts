import { createElement } from 'react';
import { Captions } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

/** Lyric Video: "Make video" on a song (docs/LYRIC-VIDEO.md). Also on every song row of the Studio and in its details. */
const entry: WorkflowEntry = {
  slug: 'lyric-video',
  title: 'Lyric Video',
  tagline: 'Turn any song into a video you can post: karaoke lyrics, a visualiser, or a looping scene per verse.',
  description: 'Pick a song and a style, watch the preview play at once, choose tall, square or wide, and render. The MP4 lands in the Library next to the song.',
  icon: createElement(Captions, { size: 18 }),
  tone: 'rose',
  group: 'Make',
  scope: 'sound',
  keywords: 'lyric video karaoke visualiser visualizer music video song lyrics mp4 tall square wide',
  explainer: '/explainers/lyric-video.mp4',
  poster: '/explainers/lyric-video.jpg',
  badge: 'New',
  load: () => import('./LyricVideoPage'),
  order: 40,
};

export default entry;
