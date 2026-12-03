// The narration of the Chat explainer. narration.json is made from this file:
//   node -e "global.window={};require('./docs/explainers/app-chat/narration.js');require('fs').writeFileSync('docs/explainers/app-chat/narration.json',JSON.stringify(window.NARRATION,null,2)+'\n')"
window.NARRATION = [
  { at: 0.5, text: 'Chat is where you talk to the models on your own server. Every chat is saved for you alone.' },
  { at: 7.3, text: 'Pick the model at the top. Each shows its context size, whether it reads images, and how busy it is.' },
  { at: 14.8, text: 'The paperclip attaches text files and pictures. Beside it are three switches: Thinking, Tools and Media.' },
  { at: 22.6, text: 'An example. Ask it to compare two ways of streaming. It thinks first, then writes the answer, with a table.' },
  { at: 30.6, text: 'With Tools on, it can search the web. With Media on, it can make pictures, sound and video.' },
  { at: 37.6, text: 'The ring shows how full the context is. Click it for the side panel: the model, the context split, and what the chat made.' },
  { at: 46.6, text: 'For a chat that leaves nothing behind, start an incognito chat. It lives in this tab only.' },
  { at: 53.4, text: 'What the models know about you is on the Memory page.' },
];
