import type { AppExplainer } from '../registry';

const explainer: AppExplainer = {
  slug: 'chat',
  title: 'Chat',
  tagline: 'Talk to the models on your own server: pick a model, attach files and pictures, switch on thinking, web tools and media.',
  routes: ['/chat'],
  video: '/explainers/app-chat.mp4',
  poster: '/explainers/app-chat.jpg',
};

export default explainer;
