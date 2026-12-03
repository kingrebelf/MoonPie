import type { AppExplainer } from '../registry';

const explainer: AppExplainer = {
  slug: 'settings',
  title: 'Settings',
  tagline: 'Your account and sign-in security, the look of the app, and how the server is set up.',
  routes: ['/settings'],
  video: '/explainers/app-settings.mp4',
  poster: '/explainers/app-settings.jpg',
};

export default explainer;
