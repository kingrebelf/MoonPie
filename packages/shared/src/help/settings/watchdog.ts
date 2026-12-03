import type { HelpRange, HelpTable, SectionHelp, SettingHelp } from '../types.js';

const CHECKS = { label: 'Watchdog checks', doc: 'docs/WATCHDOG.md#checks' } as const;
const NOTIFY = { label: 'Notifications', doc: 'docs/WATCHDOG.md#notifications' } as const;
const PUSH = { label: 'Push to your phone', doc: 'docs/WATCHDOG.md#push-to-your-phone' } as const;
const GUARD = { label: 'Download guard', doc: 'docs/WATCHDOG.md#download-guard' } as const;
const INCIDENTS = { label: 'Incidents page', page: '/incidents' } as const;

type Extra = Partial<Omit<SettingHelp, 'summary' | 'details' | 'when' | 'recommended'>>;

/** A safe entry: most watchdog settings only change what you are told and when. */
const safe = (summary: string, details: string, when: string, recommended: string, extra: Extra = {}): SettingHelp => ({ summary, details, when, risk: 'safe', recommended, related: [CHECKS], ...extra });
const range = (unit: string, typical: string, low: string, high: string): HelpRange => ({ unit, typical, low, high });
const severity = (what: string): SettingHelp =>
  safe(
    `Least severe alert sent ${what}: info, warning or critical.`,
    'Alerts below this level still show on the Incidents page and in the web UI. Critical means the server or the public site is down or losing data; warning means it is degrading; info is for the record.',
    'Raise it to critical for a channel that wakes you up; lower it to info for a log-like channel.',
    'warning for most channels; critical for one that pages you at night.',
    { related: [NOTIFY] },
  );

/** `watchdog.*`: the health watchdog (packages/shared/src/watchdog.ts, apps/server/src/watchdog/). */
export const WATCHDOG_HELP: HelpTable = {
  watchdog: safe(
    'The health watchdog: checks that run on a schedule, incidents with log excerpts, and notifications that tell you when something is wrong.',
    'The watchdog adds checks to the monitor\'s alerts (the public address through Cloudflare, the tunnel, the internet line, models that fail to load, jobs that keep failing, the database, certificates, GPU driver errors) and sends every alert to the channels you choose, with what is wrong, since when, the likely cause and what to do, and a follow-up when it is resolved.',
    'Set up at least one channel that reaches you away from the browser: email, a webhook, the push topic or a linked chat.',
    'On, with email or push set up.',
    { related: [CHECKS, NOTIFY, INCIDENTS] },
  ),
  'watchdog.enabled': safe('Run the watchdog\'s checks and send notifications.', 'Off: no probes run and nothing is sent; the monitor\'s own alerts still show in the web UI banner.', 'Turn it off only while you debug the checks themselves.', 'On.'),
  'watchdog.interval_s': safe(
    'Seconds between watchdog probe rounds.',
    'Each round fetches the public address once, reads cloudflared\'s metrics and new log lines, the interface counters, a small database read and write and the job history. Alerts are evaluated every 10 seconds on the newest results.',
    'Lower it for faster detection of an outage; raise it on a slow line.',
    '30.',
    { range: range('seconds', '15 to 60', 'Minimum 10: the public address is fetched every 10 s.', 'Up to 600: an outage is noticed minutes late.') },
  ),
  'watchdog.public': safe('The end-to-end check of the public address through Cloudflare.', 'The server fetches its own public URL through the internet, as a visitor would. A timeout or a Cloudflare error page (502, 503, 530) counts as a failure.', 'Leave it on while the site is public.', 'On.'),
  'watchdog.public.enabled': safe('Fetch the public address through Cloudflare on every round.', 'Only while the tunnel is enabled, or `urls` names addresses. The fetch goes out of the home line and back in through Cloudflare, so it also fails when the line is saturated.', 'Turn it off if the server has no public address.', 'On.'),
  'watchdog.public.urls': safe('Public URLs to fetch. Empty: every tunnel hostname with `path`.', 'Use full https URLs. Each one is its own alert, so one broken hostname does not hide another.', 'Set it when the public address is not served by Moon-Pie\'s own tunnel (a reverse proxy, another tunnel).', 'Empty.'),
  'watchdog.public.path': safe('Path fetched on each tunnel hostname when `urls` is empty.', 'A cheap path that needs no sign-in: the server\'s own /health.', 'Change it only if /health is not routed through the tunnel.', '/health.'),
  'watchdog.public.timeout_s': safe('Seconds one public fetch may take before it counts as failed.', 'A saturated line makes fetches slow before it makes them fail.', 'Raise it on a slow line that produces false alarms.', '10.', { range: range('seconds', '5 to 15', 'Minimum 2: slow but working fetches count as failures.', 'Up to 60: a hanging edge is noticed late.') }),
  'watchdog.public.failures': safe('Failed fetches in a row before the public address counts as down.', 'This is the debounce: with the default 30 s rounds, 3 failures mean about a minute and a half of outage before anyone is told, and a single blip is never reported.', 'Raise it if short hiccups of your line page you; lower it to be told sooner.', '3.', { range: range('fetches in a row', '2 to 5', '1: a single failed fetch alerts.', '20: about ten minutes of outage before you hear.') }),
  'watchdog.tunnel': safe('Thresholds for cloudflared\'s own numbers.', 'cloudflared, the tunnel process Moon-Pie runs, reports its edge connections and request errors on its loopback metrics port and writes timeouts to logs/cloudflared.log.', 'Tune when the tunnel alerts are too noisy or too quiet.', 'The defaults.'),
  'watchdog.tunnel.min_connections': safe('Fewer cloudflared edge connections than this is a warning.', 'cloudflared normally holds 4 connections to two Cloudflare locations. Losing some still serves traffic; losing all is the critical "Tunnel is down" alert.', 'Lower it to 1 if your network often drops one connection.', '2.', { range: range('connections', '1 to 3', '0: only a full loss alerts.', '4: any lost connection alerts.') }),
  'watchdog.tunnel.errors_per_min': safe('cloudflared request errors and network timeouts per minute that count as a problem.', 'Counted from cloudflared\'s metrics (failed requests) and its log ("no recent network activity" and similar). Clients that hang up also count, so a few per minute are normal.', 'Raise it if busy streaming clients cause alerts.', '20.', { range: range('errors per minute', '10 to 60', '0: this check is off.', 'Hundreds: only a total breakdown alerts.') }),
  'watchdog.tunnel.log_file': safe('The cloudflared log to read. Default: logs/cloudflared.log in the data directory.', 'Only new lines are read on each round; lines go into incident excerpts with anything that looks like a token removed.', 'Set it only if cloudflared logs somewhere else.', 'Empty (the default file).'),
  'watchdog.network': safe('Internet line saturation.', 'The watchdog reads the counters of the internet interface, compares them with your line\'s capacity and, when the line is nearly full, names the processes holding the most internet connections. A full line starves the Cloudflare tunnel, which is how the public site went down on 2026-11-29.', 'Set `line_down_mb_s` to your real line speed.', 'On, with your line speed.'),
  'watchdog.network.enabled': safe('Watch the internet interface for saturation.', 'Reads /proc/net/dev every round; walks /proc for connections only while the line is busy.', 'Turn it off on a server with a fast line it never fills.', 'On.'),
  'watchdog.network.interface': safe('Network interface to watch. Default: the one with the default route.', 'An interface name such as enp5s0 or eth0, as `ip link` shows it.', 'Set it when the server has several uplinks.', 'Empty.'),
  'watchdog.network.line_down_mb_s': safe('Download capacity of the internet line, in MB/s.', 'Megabytes, not megabits: a 160 Mbit/s line is 20 MB/s. Measure it once when the line is quiet (a speed test) and enter the result.', 'Whenever your internet plan changes.', 'Your measured line speed; 20 here.', { range: range('MB/s', '5 to 120', 'Too low: every download alerts.', 'Too high: saturation is never noticed.') }),
  'watchdog.network.line_up_mb_s': safe('Upload capacity of the internet line, in MB/s. Empty: upload is not judged.', 'Uploads matter for the tunnel too: every page and stream the public site serves goes up this line.', 'Set it if you serve large files or video through the tunnel.', 'Empty, or your measured upload speed.', { range: range('MB/s', '1 to 50', 'Too low: every busy hour alerts.', 'Too high: saturation is never noticed.') }),
  'watchdog.network.saturation_pct': safe('Throughput above this share of the line counts as saturated.', 'Lines rarely reach their nominal speed, and the tunnel suffers before 100 %.', 'Lower it if the tunnel suffers before the alert comes.', '85.', { range: range('% of the line', '75 to 90', '10: almost any traffic alerts.', '100: only a measured overload alerts.') }),
  'watchdog.network.for_s': safe('Seconds the line must stay saturated before the alert fires.', 'Short bursts (a page of images, a quick update) are normal and are not reported.', 'Raise it if bursts still alert.', '90.', { range: range('seconds', '60 to 300', '0: any busy sample alerts.', '3600: only an hour-long saturation alerts.') }),
  'watchdog.jobs': safe('Generator jobs that keep failing.', 'Looks at the jobs table: when the newest jobs of one model all failed, something is wrong with that model or its worker.', 'Tune when one flaky model alerts too often.', 'The defaults.'),
  'watchdog.jobs.failure_streak': safe('Failed jobs of one model in a row before it is reported.', 'Counted from the newest job backwards; one success ends the streak.', 'Raise it for a model whose jobs often fail on bad input.', '3.', { range: range('jobs', '3 to 5', '1: every failed job alerts.', '100: only a long-dead model alerts.') }),
  'watchdog.jobs.window_min': safe('Minutes of job history looked at for failure streaks.', 'Older failures do not count, so an alert resolves once the model has had no failures for this long.', 'Raise it for models used rarely.', '30.', { range: range('minutes', '30 to 120', '1: streaks are almost never seen.', '1440: one bad hour keeps the alert up all day.') }),
  'watchdog.gpu': safe('GPU checks beyond the monitor\'s temperature and ECC alerts.', 'Xid errors are the NVIDIA driver\'s own reports of failing memory, a fallen-off bus or a program crash on the GPU.', 'Leave it on.', 'On.'),
  'watchdog.gpu.xid': safe('Read NVIDIA Xid errors from the kernel log.', 'Runs `journalctl -k` every 5 minutes. The service user needs to be in the systemd-journal or adm group to see kernel messages; without it the check switches itself off quietly.', 'Turn it off if journalctl is not available.', 'On.'),
  'watchdog.db': safe('Database health.', 'Each round reads and writes one small row of the server database and looks for database errors in the log.', 'Tune `slow_ms` if the disk is slow by nature.', 'The default.'),
  'watchdog.db.slow_ms': safe('A database probe slower than this (ms) counts as a problem.', 'A small read and write normally take a few milliseconds; seconds mean the disk is overloaded or nearly full.', 'Raise it on a slow or shared disk.', '2000.', { range: range('milliseconds', '1000 to 5000', '50: busy moments alert.', 'Very high: a stalling disk is noticed late.') }),
  'watchdog.expiry': safe('Certificates nearing expiry.', 'The public address\'s certificate (Cloudflare renews it), a locally managed tunnel\'s cert.pem and any files you list. Tunnel tokens do not expire.', 'Add certificate files you manage yourself.', 'The defaults.'),
  'watchdog.expiry.warn_days': safe('Warn this many days before a certificate expires.', 'Checked every 5 minutes; one alert per certificate.', 'Raise it if renewing takes you a while.', '14.', { range: range('days', '7 to 30', '1: the warning comes the day before.', '365: certificates always warn.') }),
  'watchdog.expiry.cert_files': safe('Extra PEM certificate files whose expiry is watched.', 'Absolute paths. Only the first certificate in each file is read; nothing of the file is shown or sent.', 'Add a certificate of a reverse proxy or a mail relay you run.', 'Empty.'),
  'watchdog.excerpt_lines': safe('Log lines kept with each incident.', 'From the server log, cloudflared\'s log and the failing model\'s log, taken when the incident opens (logs rotate later). Anything that looks like a token or key is removed.', 'Raise it to see more context; 0 keeps none.', '40.', { range: range('lines per log', '20 to 100', '0: no excerpts.', '400: big incident pages and emails.') }),
  'watchdog.notify': safe('Where alerts go and how often.', 'Channels: email, webhooks, linked chats, the push topic, the desktop app and the web UI. Every alert says what is wrong, since when, the likely cause and what to do, and gets a follow-up when it resolves.', 'Set up at least one channel that reaches you away from the browser.', 'Email or push, plus the desktop app.', { related: [NOTIFY] }),
  'watchdog.notify.min_severity': severity('anywhere outside the web UI'),
  'watchdog.notify.send_resolved': safe('Send a follow-up when an incident resolves.', 'The follow-up says how long it lasted.', 'Turn it off if you only want to hear about problems.', 'On.', { related: [NOTIFY] }),
  'watchdog.notify.repeat_min': safe('Minutes between reminders of a critical incident that is still open.', 'Stops once someone acknowledges the incident on the Incidents page.', 'Lower it for a server people depend on; 0 never reminds.', '120.', { related: [NOTIFY], range: range('minutes', '60 to 240', '0: never remind.', '10080: once a week.') }),
  'watchdog.notify.severity': safe('Per-check severity: { "<rule id>": "info" | "warning" | "critical" }.', 'Changes how loud one check is, for example `network_saturated` to critical if your tunnel always suffers from it. Rule ids are on the Incidents page.', 'When a check is louder or quieter than it deserves for you.', 'Empty.', { related: [NOTIFY, INCIDENTS] }),
  'watchdog.notify.muted': safe('Checks that never notify: rule ids, or alert ids such as `disk_low:/mnt/models`.', 'Muted alerts still open incidents and show on the Incidents page. For a temporary mute (an hour, a day) use the Mute buttons there instead.', 'Mute a check that cannot be fixed on this machine.', 'Empty.', { related: [NOTIFY, INCIDENTS] }),
  'watchdog.notify.max_per_hour': safe('Notifications one channel may send per hour.', 'A storm of alerts (everything fails at once) is capped; what is cut is in the incident\'s delivery log and the next digest.', 'Raise it if you have many separate checks that can fail together.', '30.', { related: [NOTIFY], range: range('messages per hour', '10 to 60', '1: one message an hour per channel.', '1000: no practical cap.') }),
  'watchdog.notify.quiet_hours': safe('Hold notifications at night and send one summary when quiet hours end.', 'Critical alerts still go out unless you turn that off.', 'Turn it on if warnings wake you up.', 'On, with critical passing through.', { related: [NOTIFY] }),
  'watchdog.notify.quiet_hours.enabled': safe('Hold notifications during quiet hours.', 'Held alerts are sent as one summary message at the end of quiet hours, on every channel.', 'Turn it on if night alerts bother you.', 'Off until you want it.', { related: [NOTIFY] }),
  'watchdog.notify.quiet_hours.start': safe('Start of quiet hours, server local time, HH:MM.', 'Quiet hours may span midnight (23:00 to 07:00).', 'Set it to when you go to sleep.', '23:00.', { related: [NOTIFY] }),
  'watchdog.notify.quiet_hours.end': safe('End of quiet hours, server local time, HH:MM.', 'The summary of held alerts goes out at this time.', 'Set it to when you get up.', '07:00.', { related: [NOTIFY] }),
  'watchdog.notify.quiet_hours.critical': safe('Critical alerts still go out during quiet hours.', 'Off holds everything until morning, even the public site going down.', 'Turn it off only if you could not act at night anyway.', 'On.', { related: [NOTIFY] }),
  'watchdog.notify.digest': safe('A daily summary of the last 24 hours of incidents.', 'Sent to email, webhooks, chats and push. Says "all clear" on a quiet day, so silence is never ambiguous.', 'Turn it on to know the watchdog is alive.', 'On, in the morning.', { related: [NOTIFY] }),
  'watchdog.notify.digest.enabled': safe('Send the daily digest.', 'One message a day at `hour`.', 'Turn it on to hear from the watchdog even on good days.', 'On.', { related: [NOTIFY] }),
  'watchdog.notify.digest.hour': safe('Hour of the day the digest is sent, server local time.', 'Sent once during that hour.', 'Pick when you read your mail.', '8.', { related: [NOTIFY], range: range('hour of the day, 0 to 23', '7 to 9', '0 is midnight.', '23 is 11 pm.') }),
  'watchdog.notify.email': safe('Email alerts through outgoing mail (Settings, Mail).', 'Sent to the verified recovery email of every owner, or to `to`. Each message has a log excerpt.', 'Turn it on once outgoing mail works (send a test from Settings, Mail).', 'On, for warnings and above.', { related: [NOTIFY, { label: 'Outgoing mail', page: '/settings/mail' }] }),
  'watchdog.notify.email.enabled': safe('Email alerts.', 'Needs outgoing mail set up; the Notifications settings say what is missing.', 'Turn it on once mail works.', 'On.', { related: [NOTIFY] }),
  'watchdog.notify.email.to': safe('Addresses to email. Empty: the verified recovery email of every owner.', 'Plain addresses, one per entry.', 'Add a shared or on-call address.', 'Empty.', { related: [NOTIFY] }),
  'watchdog.notify.email.min_severity': severity('by email'),
  'watchdog.notify.webhooks': {
    summary: 'Outgoing webhooks for alerts: Slack, Discord, an ntfy topic or your own JSON endpoint.',
    details: 'Each alert and its follow-up is POSTed. Only public http(s) addresses are allowed (no private or loopback ones). `monitor.alerts.webhook_url` still works beside these.',
    when: 'Add one for the chat or paging service you already use.',
    risk: 'caution',
    risks: ['The message text (what is wrong, host name, log lines with tokens removed) goes to that service.'],
    examples: ['A Slack webhook in a public channel shows your server\'s problems to everyone in it.'],
    recommended: 'A private channel or your own ntfy topic.',
    related: [NOTIFY],
  },
  'watchdog.notify.webhooks.*.url': safe('Public http(s) URL the alert is POSTed to.', 'For Slack and Discord, the incoming-webhook URL; for ntfy, the topic URL.', 'Copy it from the service.', 'A private endpoint.', { related: [NOTIFY] }),
  'watchdog.notify.webhooks.*.format': safe('Body shape: json, slack, discord or ntfy.', '`json` is Moon-Pie\'s own (`WatchdogEvent`, docs/API.md); `slack` and `discord` send text; `ntfy` posts the text with title, priority and tags headers.', 'Pick the one that matches the URL.', 'json for your own code, else the service\'s name.', { related: [NOTIFY] }),
  'watchdog.notify.webhooks.*.min_severity': severity('to this webhook'),
  'watchdog.notify.chat': safe('Alerts in the owners\' linked chats (Telegram, Discord, Slack, Matrix).', 'Uses the chat connectors of Settings, Channels and the chats each owner linked with notifications on.', 'Turn it on if you already chat with your agents from your phone.', 'On, if you have a linked chat.', { related: [NOTIFY] }),
  'watchdog.notify.chat.enabled': safe('Send alerts to linked chats.', 'Only chats with notifications on get them.', 'Turn it on once a chat is linked.', 'On.', { related: [NOTIFY] }),
  'watchdog.notify.chat.min_severity': severity('to chats'),
  'watchdog.notify.push': {
    summary: 'A private push topic served by Moon-Pie for the ntfy phone app. No account anywhere.',
    details: 'Moon-Pie serves an ntfy-compatible topic at /ntfy/<topic> on its own address. In the ntfy app, subscribe with "Use another server" set to this server\'s public URL and the topic from the Notifications settings. The topic name is long and random and acts as the password; make a new one if it leaks.',
    when: 'Turn it on for alerts on your phone without email or a chat app.',
    risk: 'caution',
    risks: ['Anyone who learns the topic name can read the alerts (titles, causes, host name) until you make a new topic.', 'The route is on the public address while it is on.'],
    examples: ['A screenshot of the phone setup shared online lets others read your alerts.'],
    recommended: 'On, if you use the ntfy app. Keep the topic private.',
    related: [PUSH],
  },
  'watchdog.notify.push.enabled': {
    summary: 'Serve the push topic. Off: /ntfy answers 404.',
    details: 'Messages of the last 12 hours are kept in memory for the app to catch up after it was offline.',
    when: 'Turn it on when you set up the ntfy app.',
    risk: 'caution',
    risks: ['Whoever has the topic name can read the alerts.'],
    examples: ['The topic URL pasted into a public chat.'],
    recommended: 'On while you use it.',
    riskyWhen: { equals: [true] },
    related: [PUSH],
  },
  'watchdog.notify.push.min_severity': severity('to the push topic'),
  'watchdog.notify.desktop': safe('Desktop apps connected to this server show alerts as system notifications.', 'The Moon-Pie desktop app listens to the server\'s alert stream and shows a native notification; clicking it opens the incident.', 'Turn it off if the desktop app should stay quiet about server health.', 'On.', { related: [NOTIFY] }),
  'watchdog.notify.desktop.enabled': safe('Show alerts in connected desktop apps.', 'Each desktop app can also switch them off in its own settings.', 'Leave it on.', 'On.', { related: [NOTIFY] }),
  'watchdog.notify.desktop.min_severity': severity('to desktop apps'),
};

/** `settings.models.download_*`: the download guard. */
export const DOWNLOAD_GUARD_HELP: HelpTable = {
  'settings.models.download_max_mb_s': {
    title: 'Download speed cap',
    summary: 'MB/s all of Moon-Pie\'s own downloads (model library, Hugging Face) may use together. 0: no cap.',
    details: 'A download that fills the home internet line starves the Cloudflare tunnel and takes the public site down, as on 2026-11-29. The cap keeps room for the tunnel. It applies to model downloads made by the server; workers that fetch weights from Hugging Face are limited in connections instead.',
    when: 'Raise it on a fast line; lower it if the site still slows down during downloads.',
    risk: 'safe',
    recommended: 'About a quarter of your line: 5 MB/s on a 20 MB/s line.',
    range: { unit: 'MB/s', typical: '3 to 10', low: '0 removes the cap: a download may fill the line.', high: 'Close to the line speed: the tunnel suffers during downloads.' },
    related: [GUARD],
  },
  'settings.models.download_max_connections': {
    title: 'Download connections',
    summary: 'Connections Moon-Pie\'s own downloads may hold at once.',
    details: 'Limits how many model downloads run in parallel, and the parallel range requests a worker\'s Hugging Face client may open. Tools that open dozens of connections (hf_transfer, hf_xet in high-performance mode) win against the tunnel\'s few.',
    when: 'Raise it only on a fast line.',
    risk: 'safe',
    recommended: '2.',
    range: { unit: 'connections', typical: '1 to 4', low: '1: one download at a time.', high: '16: downloads can crowd out the tunnel.' },
    related: [GUARD],
  },
};

export const WATCHDOG_SECTIONS: Readonly<Record<string, SectionHelp>> = {
  notifications: {
    intro:
      'The watchdog checks the server on a schedule and tells you when something is wrong: the public site through Cloudflare, the tunnel, the internet line, models that fail to load, jobs that keep failing, the database, certificates and GPU errors. Every alert says what is wrong, since when, the likely cause and what to do, and you get a follow-up when it is fixed.',
    points: [
      'Pick at least one channel that reaches you away from the browser: email, push, a chat or a webhook.',
      'Short blips are never reported: each check waits until a problem has lasted (three failed fetches, 90 seconds of a full line).',
      'Quiet hours hold warnings until morning; critical alerts still go out.',
      'Every incident, with its log excerpts and who was told, is on the Incidents page.',
    ],
  },
};
