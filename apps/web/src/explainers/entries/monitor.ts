import type { AppExplainer } from '../registry';

const explainer: AppExplainer = {
  slug: 'monitor',
  title: 'Monitor',
  tagline: 'The live picture of your server: every GPU, queue, token and watt, and what is firing.',
  routes: ['/monitor'],
  video: '/explainers/app-monitor.mp4',
  poster: '/explainers/app-monitor.jpg',
};

export default explainer;
