// The narration of the Decisions studio explainer. narration.json is made from this file:
//   node -e "global.window={};require('./docs/explainers/app-studio-decisions/narration.js');require('fs').writeFileSync('docs/explainers/app-studio-decisions/narration.json',JSON.stringify(window.NARRATION,null,2)+'\n')"
window.NARRATION = [
  { at: 0.3, text: 'The Decisions studio answers simple questions about a text, in about a tenth of a second.' },
  { at: 6.8, text: 'There are three kinds of question: yes or no, pick one, and a score. Every answer says how sure it is.' },
  { at: 15.0, text: 'An example. A customer writes: charged twice, and cancelling by Friday.' },
  { at: 20.8, text: 'Four questions. Is it about billing? Which team? How upset? Will they leave?' },
  { at: 27.4, text: 'Press Run. Billing: yes. Team: billing. Upset: nearly furious. Likely to leave: yes.' },
  { at: 36.0, text: 'It is fast enough to steer things live. Type an order in your own words, and the hero acts on it.' },
  { at: 43.4, text: 'Use it to route, sort, guard and score, before a slower model is ever asked.' },
  { at: 49.6, text: 'Whatever you build here is one request in your own code. Copy it as curl or Python.' },
  { at: 56.3, text: 'Decisions, under Studio.' },
];
