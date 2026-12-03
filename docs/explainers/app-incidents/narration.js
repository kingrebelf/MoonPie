// The narration of the Incidents explainer. narration.json is made from this file:
//   node -e "global.window={};require('./docs/explainers/app-incidents/narration.js');require('fs').writeFileSync('docs/explainers/app-incidents/narration.json',JSON.stringify(window.NARRATION,null,2)+'\n')"
window.NARRATION = [
  { at: 0.5, text: 'Incidents is where the watchdog reports. It checks the server every thirty seconds, and tells you when something is wrong.' },
  { at: 9.4, text: 'Each check is a card: green is fine, amber is firing. Under them is a timeline of every incident, open and resolved.' },
  { at: 18.2, text: 'An example. A model failed to load. Click it, and you see what is wrong, since when, the likely cause, and what to do.' },
  { at: 27.2, text: 'Below are the log lines that prove it, and which notifications went out.' },
  { at: 33.0, text: 'Press Acknowledge to stop the reminders. The incident still closes by itself when the check passes.' },
  { at: 40.6, text: 'Is a check too noisy? Mute it for an hour, a day, or until you unmute it. Check now runs every check at once.' },
  { at: 49.0, text: 'The fix is usually on Monitor. Where alerts are sent is set in Settings, under Notifications.' },
];
