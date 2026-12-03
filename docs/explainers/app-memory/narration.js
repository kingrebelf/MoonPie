// The narration of the Memory explainer. narration.json is made from this file:
//   node -e "global.window={};require('./docs/explainers/app-memory/narration.js');require('fs').writeFileSync('docs/explainers/app-memory/narration.json',JSON.stringify(window.NARRATION,null,2)+'\n')"
window.NARRATION = [
  { at: 0.5, text: 'Memory is what Moon-Pie remembers about you: short notes that chat and your agents read.' },
  { at: 7.3, text: 'Each note has a name, a type and some text. Search them, edit one with the pencil, or delete it.' },
  { at: 14.8, text: 'An example. Press New memory. Name it City, and write: lives in Montreal, use metric units. Save.' },
  { at: 22.4, text: 'From the next message on, chat knows it. Only you can read your memories. Not even an admin can.' },
  { at: 30.0, text: 'Import brings in what another assistant remembers. Drop a file, or paste text, and tick what to keep.' },
  { at: 37.8, text: 'Nothing is saved until you press Import.' },
  { at: 41.6, text: 'Export gives you a file to take along: JSON to import somewhere else, Markdown to read.' },
  { at: 48.4, text: 'Memories are used in Chat and by your Agents. Incognito chats never see them.' },
];
