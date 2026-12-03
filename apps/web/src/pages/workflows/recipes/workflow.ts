import { createElement } from 'react';
import { ChefHat } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

const entry: WorkflowEntry = {
  slug: 'recipes',
  title: 'Recipes',
  tagline: 'Chain the studios into a one-click pipeline, then run it from a button, a schedule, a webhook or a text message.',
  description:
    'On any finished result, "How this was made" shows the chain of steps behind it and saves it as a recipe with a blank. Fill the blank and press Bake: one card shows the chain filling in, and every step is an ordinary job you can open, redo or swap.',
  icon: createElement(ChefHat, { size: 18 }),
  tone: 'gold',
  group: 'Automate',
  scope: 'images',
  keywords: 'pipeline chain bake how this was made schedule webhook agent tool export import steps',
  explainer: '/explainers/recipes.mp4',
  poster: '/explainers/recipes.jpg',
  badge: 'New',
  order: 10,
  load: () => import('./RecipesPage'),
};

export default entry;
