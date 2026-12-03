import type { AppExplainer } from '../registry';

/** The "How it works" video of this page. Sources: `docs/explainers/app-studio-avatar/`. */
const explainer: AppExplainer = {
  slug: 'studio-avatar',
  title: 'Avatar studio',
  tagline: 'A face for Moon-Pie: talk to it live, or make talking videos of you from a script.',
  routes: ['/studio/avatar', '/avatar'],
  video: '/explainers/app-studio-avatar.mp4',
  poster: '/explainers/app-studio-avatar.jpg',
};

export default explainer;
