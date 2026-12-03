import type { AppExplainer } from '../registry';

const entry: AppExplainer = {
  slug: 'api',
  title: 'API docs and explorer',
  tagline: 'Make a key, try a call in the page, and use Moon-Pie from other apps.',
  routes: ['/docs', '/api-explorer'],
  video: '/explainers/app-api.mp4',
  poster: '/explainers/app-api.jpg',
};

export default entry;
