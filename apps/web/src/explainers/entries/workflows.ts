import type { AppExplainer } from '../registry';

const entry: AppExplainer = {
  slug: 'workflows',
  title: 'Workflows',
  tagline: 'Bigger jobs built from the studios, in four groups, each with a short video.',
  routes: ['/workflows'],
  // Each workflow page has its own explainer (pages/workflows/registry.ts); this one is the hub's.
  exact: true,
  video: '/explainers/app-workflows.mp4',
  poster: '/explainers/app-workflows.jpg',
};

export default entry;
