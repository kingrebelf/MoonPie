// The narration of the Train studio explainer. narration.json is made from this file:
//   node -e "global.window={};require('./docs/explainers/app-studio-train/narration.js');require('fs').writeFileSync('docs/explainers/app-studio-train/narration.json',JSON.stringify(window.NARRATION,null,2)+'\n')"
window.NARRATION = [
  { at: 0.5, text: 'The Train studio teaches a language model your own data, right on this server.' },
  { at: 6.4, text: 'The overview shows the graphics cards, what is training now, and recipes to start from.' },
  { at: 13.2, text: 'Training starts with data. The dataset library keeps your own files, sets from Hugging Face, and ones you make by hand.' },
  { at: 22.0, text: 'An example: a support bot for a bike shop. In a new run, choose fine-tune, a small base model, and the shop\'s answers.' },
  { at: 31.0, text: 'The estimate says it fits on one card. Review, and start training.' },
  { at: 36.4, text: 'Watch the loss fall. Checkpoints answer your sample questions, so you can see it learn.' },
  { at: 44.2, text: 'When it is done, export it. What you trained is a LoRA: a small add-on to the base model.' },
  { at: 51.8, text: 'Add it to your models, and talk to it in chat. Train, under Studio.' },
];
