import type { AppExplainer } from '../registry';

const explainer: AppExplainer = {
  slug: 'keys',
  title: 'API keys',
  tagline: 'Give each app and tool its own key, with the scopes and limits you choose.',
  routes: ['/keys'],
  video: '/explainers/app-keys.mp4',
  poster: '/explainers/app-keys.jpg',
};

export default explainer;
