import { createElement } from 'react';
import { Languages } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

/** Interpreter: a mode of the live avatar page (`/avatar?mode=interpreter`); this card explains it and opens it. */
const entry: WorkflowEntry = {
  slug: 'interpreter',
  title: 'Interpreter',
  tagline: 'Speak your language; your avatar answers in theirs, with your face and your own voice.',
  description: 'A mode of the live avatar. You say a sentence; it is heard, translated by the language model and spoken by your avatar in the other language a few seconds later, lips moving, in your cloned voice or a faster built-in one. In conversation mode the other person answers and you read and hear it in your language.',
  icon: createElement(Languages, { size: 18 }),
  tone: 'ice',
  group: 'Make',
  scope: 'avatar',
  keywords: 'interpreter translate live avatar language spanish french german voice clone lip sync conversation captions voicemail',
  explainer: '/explainers/interpreter.mp4',
  poster: '/explainers/interpreter.jpg',
  badge: 'New',
  load: () => import('./InterpreterPage'),
  order: 60,
};

export default entry;
