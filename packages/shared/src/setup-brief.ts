/**
 * The "AI setup brief": a sanitised snapshot of one install, written for a coding agent (Claude or any other) that is
 * asked to take the install from "works on the LAN" to "properly online". Built by the server
 * (`moonpie-server setup-brief`, `GET /api/system/setup-brief`, owner session only); the long-form guide it points
 * to is docs/AI-SETUP-BRIEF.md.
 *
 * Nothing in it is secret: it is assembled field by field from an allow-list (never by serialising the config and
 * deleting what looks dangerous), so a key, token, password, TOTP secret or SMTP credential cannot reach it.
 */

/** `ok`: done. `todo`: not done yet (needed for the goal). `warn`: works, but risky or worth a look. `n/a`: does not apply. */
export type SetupCheckStatus = 'ok' | 'todo' | 'warn' | 'n/a';

export interface SetupCheckItem {
  id: string;
  status: SetupCheckStatus;
  title: string;
  /** What was seen, in plain words. */
  detail: string;
  /** What to do, with Moon-Pie's own command or setting where one exists; null when nothing is needed. */
  fix: string | null;
  /** The fix needs the human (money, DNS at a registrar, router ports, a browser login, a password). */
  ask_human: boolean;
}

/** `GET /api/system/setup-brief`. */
export interface SetupBriefResponse {
  generated_at: string;
  version: string;
  /** The brief as Markdown: header, current state, checklist, next step (and the full guide with `?full=1`). */
  markdown: string;
  checklist: SetupCheckItem[];
  /** The first item that is not done, or null when everything checks out. */
  next_step: SetupCheckItem | null;
}
