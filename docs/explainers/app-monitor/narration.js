// The narration of the Monitor explainer. narration.json is made from this file:
//   node -e "global.window={};require('./docs/explainers/app-monitor/narration.js');require('fs').writeFileSync('docs/explainers/app-monitor/narration.json',JSON.stringify(window.NARRATION,null,2)+'\n')"
window.NARRATION = [
  { at: 0.5, text: 'Monitor is the live picture of your server: every GPU, queue, token and watt, fresh every two seconds.' },
  { at: 8.0, text: 'Overview has the headline numbers. The tabs jump to a section, and the range switch goes from live back to thirty days.' },
  { at: 17.0, text: 'Each GPU card shows how busy the card is, which models sit in its memory, and its heat, power and fan.' },
  { at: 25.2, text: 'Thermals shows the governor at work. Here GPU one ran over its target, so its power limit was lowered.' },
  { at: 33.4, text: 'An example. A video job seems stuck. Open Queues: it waits for its model, and the reason is written there. No GPU has room yet.' },
  { at: 43.4, text: 'Alerts lists what the server is watching, and what fired in the last hour.' },
  { at: 49.2, text: 'For the full story, open Incidents. To move or cancel a job, open the Job queue.' },
];
