import type { AppExplainer } from '../registry';

/** The "How it works" video of this page. Sources: `docs/explainers/app-studio-voice/`. */
const explainer: AppExplainer = {
  slug: 'studio-voice',
  title: 'Voice studio',
  tagline: 'Text into speech, in a built-in voice or your own: single takes, cloned voices, and whole scripts with a cast.',
  routes: ['/studio/voice'],
  video: '/explainers/app-studio-voice.mp4',
  poster: '/explainers/app-studio-voice.jpg',
};

export default explainer;
