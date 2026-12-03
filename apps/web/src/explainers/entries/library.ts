import type { AppExplainer } from '../registry';

/** The "How it works" video of this page. Sources: `docs/explainers/app-library/`. */
const explainer: AppExplainer = {
  slug: 'library',
  title: 'Library',
  tagline: 'Everything you have made, from every studio: find it, tag it, collect it into albums, download it, and clean up.',
  routes: ['/library'],
  video: '/explainers/app-library.mp4',
  poster: '/explainers/app-library.jpg',
};

export default explainer;
