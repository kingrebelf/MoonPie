import { createElement } from 'react';
import { Aperture } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

/** Render: a Blender scene rendered by Cycles on one or more of the server's GPUs (docs/RENDER.md). */
const entry: WorkflowEntry = {
  slug: 'render',
  title: 'Render',
  tagline: 'Render a Blender scene with Cycles on one, two or three of the GPUs at once.',
  description:
    'Upload a .blend or paste a Blender Python script that builds the scene. A still picture is cut into strips and an animation into runs of frames, each rendered on its own GPU, then joined into one picture or video. Agents can do the same with the render_scene tool.',
  icon: createElement(Aperture, { size: 18 }),
  tone: 'gold',
  group: 'Make',
  scope: 'render',
  keywords: 'render blender cycles 3d scene animation gpu farm ray tracing bpy python still frames',
  explainer: '/explainers/render.mp4',
  poster: '/explainers/render.jpg',
  badge: 'New',
  order: 32,
  load: () => import('./RenderPage'),
};

export default entry;
