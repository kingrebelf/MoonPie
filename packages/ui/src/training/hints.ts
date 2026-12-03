/**
 * One short, plain-English line per knob of the Training studio. The people using it are learning: say what the knob
 * does and which way to turn it, not how the maths works.
 */
export const HINTS = {
  // what it starts from
  adapter: 'QLoRA trains a small add-on over a 4-bit copy of the model: least memory. LoRA uses a 16-bit copy: a bit better, twice the memory. Full changes every weight: needs a lot of memory.',
  base_hub: 'The model you start from. Bigger models learn more but need more memory and time.',
  base_run: 'Continue from a model you trained before, e.g. fine-tune first, then align it.',
  chat_template: 'How conversations are written out for the model. Leave it on "the model\'s own" unless the base has none.',
  system_prompt: 'A standing instruction added to every example (e.g. "You are the support bot of Acme"). Use the same one in chat later.',

  // LoRA
  lora_r: 'How big the add-on is. 8-16 is enough for a style or format; 32-64 for teaching lots of new facts. Bigger = more memory.',
  lora_alpha: 'How strongly the add-on speaks. Usually the same as the size (r), or twice it.',
  lora_dropout: 'Randomly ignores part of the add-on while training, against learning the data by heart. 0 is fine for most runs.',
  lora_targets: 'Which parts of each layer get an add-on. All the attention and MLP parts (the default) learns best; fewer saves memory.',
  use_rslora: 'Rank-stabilised LoRA: keeps big add-ons (r 64+) from learning too slowly. Leave off for small ones.',
  use_dora: 'DoRA splits each change into size and direction. Sometimes a bit better, a bit slower.',
  loftq: 'Starts the add-on so it makes up for the 4-bit rounding (QLoRA only). Can help small models; slower start.',

  // length of training
  epochs: 'How many times the model reads all your data. 1-3 is normal; more risks it repeating your examples word for word.',
  max_steps: 'Stop after this many steps instead (0 = use the passes above). Handy for a quick test or for GRPO.',
  learning_rate: 'How big each correction is. Too high and the loss jumps around or the model forgets how to talk; too low and nothing changes.',
  scheduler: 'How the learning rate changes over the run. Cosine eases down smoothly and is a safe default.',
  warmup: 'Starts with tiny corrections and ramps up, so the first noisy steps do no harm. 3-5% of the run is typical.',
  warmup_steps: 'The same warmup counted in steps (0 = use the percentage).',

  // batches
  batch_size: 'Examples the GPU handles at once. Bigger is faster but uses more memory.',
  grad_accum: 'Adds up several batches before each correction: a bigger effective batch without more memory.',
  effective_batch: 'Examples per correction = batch x accumulation x GPUs. 8-32 is a good range.',
  max_seq_len: 'Longest example in tokens; longer ones are cut. Longer = more memory. Check your longest rows.',
  packing: 'Joins short examples into full-length ones: much faster for short rows, a little less exact.',
  completion_only: 'Learn only from the answers, not from re-reading the questions. Usually better for chat data.',

  // optimiser
  weight_decay: 'Gently pulls weights toward zero so the model does not over-fit. 0.01 is the usual value.',
  optimizer: 'The method that applies corrections. 8-bit AdamW saves memory and is the usual choice.',
  max_grad_norm: 'Caps the size of one correction so a strange example cannot throw the model off. 1.0 is standard.',
  neftune_alpha: 'Adds a little noise while fine-tuning, which often makes chat answers better. 5 is a good try; 0 = off.',
  seed: 'Makes the run repeatable: the same seed and data give the same model.',
  gradient_checkpointing: 'Recomputes some values instead of keeping them: much less memory, a bit slower. "Unsloth" is the best version.',
  logging_steps: 'Record the loss every this many steps.',

  // evaluation and saving
  eval_split: 'Share of your data kept aside to test on. If its loss starts rising while training loss falls, the model is memorising.',
  eval_dataset: 'A separate dataset to test on instead of holding part of the training data back.',
  eval_steps: 'Test every this many steps (0 = once per pass).',
  save_steps: 'Save a checkpoint every this many steps (0 = once per pass). You can try and export any checkpoint.',
  save_total_limit: 'Keep only the newest checkpoints (the best one is always kept). Saves disk.',
  early_stopping: 'Stop when the test loss has not improved this many times in a row (0 = off). Prevents over-training.',

  // methods
  beta: 'How far the model may move from where it started. Lower = bolder changes; 0.1 is standard.',
  dpo_loss: 'The exact formula for preferences. "Sigmoid" is the original DPO and the safe pick.',
  simpo_gamma: 'How much better the good answer must score than the bad one. 0.5 is typical.',
  kto_desirable_weight: 'How much a thumbs-up example counts. Raise it if you have far fewer good than bad examples.',
  kto_undesirable_weight: 'How much a thumbs-down example counts.',
  num_generations: 'Answers the model tries per prompt; it learns by comparing them. More = better signal, more memory.',
  max_prompt_len: 'Longest prompt in tokens (longer ones are cut).',
  max_completion_len: 'Longest answer the model may write while practising. Room to "think" costs memory.',
  temperature: 'How adventurous the practice answers are. Around 1 gives useful variety.',
  rewards: 'How each practice answer is scored. The model learns to get higher scores, so reward exactly what you want.',
  train_embeddings: 'Also trains the word table and the output layer, at a smaller rate. Helps for a new language or lots of new words.',
  embedding_lr: 'Learning rate of the word table when it is trained. Keep it 10-50x smaller than the main one.',
  distill_mode: '"Data": the teacher writes examples and the student is fine-tuned on them. "Probabilities": the student copies the teacher\'s word-by-word odds (same tokenizer needed).',
  teacher_hf: 'The teacher as a Hugging Face repo. It must use the same tokenizer as the student (e.g. a bigger Qwen3 for a small Qwen3).',
  distill_alpha: 'Mix of copying the teacher (1) and learning the data\'s answers (0).',
  distill_temperature: 'Softens the teacher\'s odds so the student also learns its second choices. 2 is typical.',
  pretrain_preset: 'Size of the new model. Even Nano needs millions of words of text to say anything sensible.',
  tokenizer_from: 'The new model reuses this model\'s tokenizer (how text is split into tokens).',
  arch_hidden: 'Width of each layer. Must divide evenly by the attention heads.',
  arch_layers: 'How many layers deep. Deeper = smarter and slower.',
  arch_heads: 'Attention heads per layer.',
  arch_kv_heads: 'Key/value heads, shared by groups of attention heads to save memory. Must divide the heads evenly.',
  arch_intermediate: 'Width of the feed-forward part, usually about 2.7x the hidden size.',
  arch_context: 'The longest text the new model can read at once.',

  // where and after
  gpus: '"Any free" takes the first free card. Two cards train together (each must hold the whole model).',
  sample_prompts: 'Prompts the model answers at every checkpoint, so you can watch it change. Use questions like the ones you care about.',
  export_merged: 'Bake the add-on into a full 16-bit copy of the model. Needed for GGUF and most other apps.',
  export_gguf: 'Files for llama.cpp, LM Studio and Ollama. Q4_K_M is small and good; Q8_0 is near-perfect and twice the size.',
  export_adapter: 'Keep the small add-on on its own too (a few hundred MB), to load over the base model elsewhere.',
  export_register: 'Add the first GGUF to this server\'s model library so it shows up in chat.',
} as const;

export type HintId = keyof typeof HINTS;
