/**
 * The shape of Moon-Pie's settings help: plain-English explanations, risks and misuse examples for every setting,
 * kept as data so the web UI, the desktop app, the installer and the docs all show the same words.
 *
 * Plain data only (no zod, no functions): the web bundle imports this without a schema library.
 */

/** How much a setting can hurt when it is set the wrong way. */
export type HelpRisk = 'safe' | 'caution' | 'danger';

export interface HelpLink {
  /** What the link says ("Default network", "Security guide"). */
  label: string;
  /** Another entry of the registry, by its path (`agents.sandbox.default_network`, `ui.keys.scopes.admin`). */
  setting?: string;
  /** A file of the repository's docs, with an optional heading anchor (`docs/SECURITY.md#api-keys`). */
  doc?: string;
  /** A page of the web UI (`/keys`, `/settings/tunnel`). */
  page?: string;
}

/** For a number: its unit and what happens at either end. */
export interface HelpRange {
  /** "seconds", "MiB", "requests per minute per IP". */
  unit: string;
  /** A sensible range for most owners ("300 to 900"). */
  typical: string;
  /** What happens when it is very small (or 0, when 0 has a meaning). */
  low: string;
  /** What happens when it is very large. */
  high: string;
}

/**
 * Which values of a setting are the risky ones. Saving a `danger` setting into such a value asks for an explicit
 * confirmation first, and the risk table in docs/SECURITY.md names them.
 */
export type RiskyWhen =
  /** The value is one of these (`true`, `"bypass"`, `"0.0.0.0"`). */
  | { equals: readonly (string | number | boolean | null)[] }
  /** A list holds one of these (`"*"` in the CORS origins). */
  | { contains: readonly (string | number)[] }
  /** A number above this. */
  | { above: number }
  /** A number below this. */
  | { below: number }
  /** Any change at all (a command line the server runs). */
  | { changed: true };

export interface SettingHelp {
  /** Overrides the label drawn from the config key, when the key says too little. */
  title?: string;
  /** One line, shown under the label as today. */
  summary: string;
  /** What it does and how it works here, in plain English: 2 to 5 sentences. */
  details: string;
  /** When you would turn it on or off, or change it. */
  when: string;
  risk: HelpRisk;
  /** What you open up, in plain words. Required for `caution` and `danger`. */
  risks?: readonly string[];
  /** Concrete, honest examples of misuse or failure. Required for `caution` and `danger`. */
  examples?: readonly string[];
  /** The safe choice for most owners, and why. */
  recommended: string;
  related?: readonly HelpLink[];
  /** Units and sensible values. Required for numbers. */
  range?: HelpRange;
  /** Which values are risky (see `RiskyWhen`). Required for `danger` settings that a value can switch on. */
  riskyWhen?: RiskyWhen;
  /**
   * Set when the setting is read once at start: why a change waits for a restart. Filled in from
   * `RESTART_REQUIRED_SETTINGS` (help/restart.ts); do not set it in an area's file.
   */
  restart?: string;
  /** Extra words the settings search should find this by ("firewall", "internet"). */
  keywords?: readonly string[];
}

/** Registry entries by path. Paths are config paths; `*` stands for any key of a record or any index of a list. */
export type HelpTable = Readonly<Record<string, SettingHelp>>;

/** The "What do these mean?" overview at the top of a settings section. */
export interface SectionHelp {
  /** Two to four sentences: what this section is for, in plain English. */
  intro: string;
  /** Short points a new owner should know (the riskiest settings, what is safe to leave alone). */
  points: readonly string[];
}
