// The narration of the Job queue explainer. narration.json is made from this file:
//   node -e "global.window={};require('./docs/explainers/app-queue/narration.js');require('fs').writeFileSync('docs/explainers/app-queue/narration.json',JSON.stringify(window.NARRATION,null,2)+'\n')"
window.NARRATION = [
  { at: 0.5, text: 'The Job queue shows every image, sound, video and voice job the server is working on, live.' },
  { at: 7.3, text: 'On top: how many jobs run, load their model, or wait. Below: who is waiting, in the order they are served.' },
  { at: 15.2, text: 'Each model has its own line. Jobs that run come first, then the waiting ones, each with its owner and priority.' },
  { at: 23.6, text: 'An example. This job is fifth in line, and someone needs it now. Press Move to the front.' },
  { at: 30.4, text: 'It becomes number one, with Interactive priority. The other jobs keep their order.' },
  { at: 36.8, text: 'The gauge changes a job\'s priority. The cross cancels it. To cancel several, tick them and confirm.' },
  { at: 44.4, text: 'You start on Only mine. Switch to Everyone to see every user\'s jobs.' },
  { at: 49.9, text: 'To see why jobs wait, open Monitor. New jobs come from the Studio.' },
];
