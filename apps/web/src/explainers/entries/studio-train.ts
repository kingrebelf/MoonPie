import type { AppExplainer } from '../registry';

/** The "How it works" video of this page. Sources: `docs/explainers/app-studio-train/`. */
const explainer: AppExplainer = {
  slug: 'studio-train',
  title: 'Train studio',
  tagline: 'Teach a language model your own data on this server: datasets, runs, and the LoRA you chat with afterwards.',
  routes: ['/studio/train'],
  video: '/explainers/app-studio-train.mp4',
  poster: '/explainers/app-studio-train.jpg',
};

export default explainer;
