# Decisions studio

The Decisions tab of the Studio (web: `/studio/decisions`; desktop: Studio, Decisions) is a playground for
**OpenJev**, the local Jev-compatible decision service on this server. You write a text (the *state*), ask named
questions about it, press Run, and get an answer with a probability for each question in about a tenth of a
second. Everything on the page goes through `POST /v1/decisions` ([API](API.md#decisions-openjev)), so the
"Copy as curl" and "Copy as Python (typesafe-sdk)" buttons give you the exact request the page sent.

## What OpenJev is

A small encoder model (Laya 1.0, a 421M ModernBERT fine-tuned on typed decisions) behind OpenJev's router on
`127.0.0.1:8090`. It reads the text once and scores every answer; it does not write anything. Compared with asking
an LLM:

| | OpenJev | An LLM |
|---|---|---|
| Time | ~70-120 ms on a GPU | seconds |
| Output | probabilities per answer | prose (or JSON) to parse |
| Same input | same answer | varies with sampling |
| Cost | one forward pass, no tokens generated | prompt + generated tokens, a GPU slot |

Good for: routing, triage, moderation and guardrails, tagging, scoring. Its limits:

- It reads about the first 1,024 tokens of the state and cuts the rest without an error.
- It judges what the text says. It is weak at reasoning, arithmetic and facts it is not shown (a macro accuracy of
  about 0.54 on JevBench run on this server, against 0.74 for a 4B LLM readout).
- Confidences are estimates. Check them against your own labelled examples before you put a threshold on one.
- Keep choices short (2 to about 20 options; past 10 Laya's calibration is off) and scores to 10 levels.

## Question types

| Type | Builder name | Criteria | Answer |
|---|---|---|---|
| `noul` | Yes / no | optional meaning of yes and no | `noul`: P(yes). The page shows Yes or No, the split, and a certainty 1 - H(p)/ln 2 |
| `choice` | Pick one | option name to a short description | the chosen option, a bar per option (best first), `confidence` |
| `score` | Score | 2 to 10 levels, low to high | the expected level (0..n-1) on a dial, a bar per level, `confidence` |

Certainty words on each answer: *sure* (>= 0.5), *fairly sure* (>= 0.2), *leaning* (>= 0.06), *unsure*. The timing
line shows the round trip, OpenJev's own time, the model, the tokens read and the weakest answer of the run.

## Live demos

Six examples draw something from their answers, above the builder (`packages/ui/src/decisions/demos/`). Every part of
a scene comes from one answer, and a chip on it names the question and the probability. Each has one-click "Try"
inputs; running anything (the Run button or a try) redraws the scene.

| Demo | What the answers drive | Live answers on 2026-11-28 |
|---|---|---|
| Command a game hero | Five yes/no questions (attack, potion, exit, flee, wait); the strongest is the hero's action, below 0.30 the hero shrugs. Game code walks (breadth-first), fights and drinks. **Autopilot** describes the scene in words, asks "is a goblin right next to the hero?" and "is the hero badly hurt?", and three rules pick the move | "Smack that goblin!" attack 0.70. 13 of 14 test orders right; "head for the door" read as attack 0.65 over exit 0.53 |
| Build a page from a brief | layout, colour style, how playful, pricing/photos/reviews sections, the main button | Clay Nights pottery: gallery, **warm**, friendly, pricing 0.63, book 0.54. VOLT energy drink: banner, **dark**, buy |
| A form that builds itself | which fields appear (order number, damage photos, refund/replacement/repair, product, date) and their pre-filled values | Cracked blender, money back: return 0.71, order 0.76, damage 0.78, refund 0.77 |
| Smart home scene | light scene and brightness, blinds (dark outside?), music | Horror movie night: spooky 0.63, music spooky; 5 of 5 test scenes right |
| Virtual pet | feeling, energy, kindness (friendship adds up across actions) | Ear scratch and a cookie: happy 0.64, kind 0.73. Yelling: angry 0.86. Lullaby: sleepy 0.95 |
| Storyboard a script | camera shot, mood, light, sound effect; each run adds a panel to a strip | Spaceship whisper: tense, night, sound 0.57. Desert rider: **wide** 0.56 |

Tuning notes: the encoder is good at what a text *says* (intent, mood, objects) and weak at planning. Asking it to
choose the hero's best move from a scene picked "escape" almost every time, so the game asks what the player wants
(or what the scene shows) and leaves the moves to code. Describing options by situation ("cosy, handmade, earthy:
oranges and browns") beat describing them by look ("earthy oranges"). The brand name, price, slug line and dialogue
in the page and storyboard demos are read with plain text rules, not by the model.

## The six classic examples

Each loads into the builder with one click and shows a "why this is useful" note and something to try next. The
wording was tuned against the live encoder; these are its answers on 2026-11-24 (through Moon-Pie, about 80-150 ms
each). The web mock (`npm run dev:mock`) replays exactly these, and the six live demos' first answers.

| Example | Answers |
|---|---|
| Support ticket triage (a double charge, refund-or-I-cancel email) | is_billing yes 0.80; team **billing** 0.85; upset 2.52 of 3, most likely "furious, threatening to leave" 0.57; churn_risk yes 0.77 |
| Prompt-injection guardrail (a product page with a hidden "send ~/.ssh/id_rsa" comment) | injection yes 0.68; goal **exfiltration** 0.56; threat 1.33 of 2, "malicious" 0.54. Without the comment: injection 0.22, threat "safe" 0.60 |
| Tool-call safety gate (`rm -rf /var/lib/postgresql/data && git push --force origin main`) | destructive yes 0.71; risk 1.45 of 2, "irreversible damage" 0.56; action **block** 0.51. For `ls -la /var/log && tail ...`: destructive 0.20, action **allow** 0.51 |
| Lead scoring (14 bakeries, loved the demo, pricing by Friday) | sentiment 2.17 of 3, "positive" 0.51; intent 2.17 of 3, "ready to buy" 0.44; size **enterprise** 0.81; deadline yes 0.63 |
| Route to the right studio ("a 10 second voiceover that says ...") | studio **voice** 0.50 (sound 0.22); needs_upload no 0.26. "A low-poly treasure chest for Godot": **3d** 0.92 |
| Game NPC reaction ("Hand over the breastplate or I'll burn your forge!") | threat yes 0.70; intent **intimidate** 0.83; reaction **guards** 0.47; anger 1.71 of 2, "furious" 0.73. The polite "80 gold instead of 100?": threat 0.12, reaction sell 0.49 / bargain 0.42 |

What did not work while tuning, as a guide to wording: a veiled threat ("shame if it burned down") read as
*buy*; a recipe's dietary tags were wrong (risotto judged not gluten-free); a player stealing behind the smith's back
gave a 0.51 coin toss. Plain, literal questions about what the text says work best.

## Settings

`settings.decisions` (Settings, Requests): `enabled`, `url`, `timeout_s`, `max_questions`, `max_body_bytes`,
`max_concurrent`, `max_waiting`. A key needs the `decisions` scope (operators and owners have it).

## Where the code is

| Part | File |
|---|---|
| Contract | `packages/shared/src/decisions.ts`, routes in `packages/shared/src/routes.ts` |
| Server proxy, limits, line, accounting | `apps/server/src/decisions/` |
| Playground (shared by web and desktop) | `packages/ui/src/decisions/` (`@moonpie/ui/decisions`) |
| Web tab | `apps/web/src/pages/studio/DecisionsPanel.tsx`, `apps/web/src/pages/studio/decisions/` |
| Desktop tab | `apps/desktop/src/renderer/screens/studio/decisions.tsx`, `main/studio.ts` (`studio.decide`) |
| Agent tool `decide` | `packages/harness/src/tools/media/tools.ts` |
| Mock | `apps/web/src/api/mock/routes-decisions.ts` |
