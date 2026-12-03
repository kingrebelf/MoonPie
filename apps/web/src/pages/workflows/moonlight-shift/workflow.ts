import { createElement } from 'react';
import { Moon } from 'lucide-react';
import type { WorkflowEntry } from '../registry';

const entry: WorkflowEntry = {
  slug: 'moonlight-shift',
  title: 'Moonlight Shift',
  tagline: 'Leave wishes during the day; the idle GPUs work through them at night and serve a breakfast tray of the best results.',
  description:
    'A moon button beside every Create button adds the request to a wish list instead of running it now, with an estimate of GPU time. The list runs in the hours the owner chose, as batch work that stops when someone needs the GPUs, and the results wait in the morning.',
  icon: createElement(Moon, { size: 18 }),
  tone: 'ice',
  group: 'Automate',
  scope: 'images',
  keywords: 'night wish list tonight batch idle gpu breakfast tray surprise moon later',
  explainer: '/explainers/moonlight-shift.mp4',
  poster: '/explainers/moonlight-shift.jpg',
  badge: 'New',
  order: 20,
  load: () => import('./MoonlightPage'),
};

export default entry;
