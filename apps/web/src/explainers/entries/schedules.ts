import type { AppExplainer } from '../registry';

const entry: AppExplainer = {
  slug: 'schedules',
  title: 'Schedules',
  tagline: 'Run an agent task by itself at set times, and hear how each run went.',
  routes: ['/agents/schedules'],
  video: '/explainers/app-schedules.mp4',
  poster: '/explainers/app-schedules.jpg',
};

export default entry;
