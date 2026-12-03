import type { AppExplainer } from '../registry';

/** The "How it works" video of this page. Sources: `docs/explainers/app-studio-decisions/`. */
const explainer: AppExplainer = {
  slug: 'studio-decisions',
  title: 'Decisions studio',
  tagline: 'Yes/no, pick-one and score questions about a text, answered in about a tenth of a second.',
  routes: ['/studio/decisions'],
  video: '/explainers/app-studio-decisions.mp4',
  poster: '/explainers/app-studio-decisions.jpg',
};

export default explainer;
