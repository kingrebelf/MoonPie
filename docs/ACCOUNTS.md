# Accounts: users, priority and limits

The owner adds the people who share the server and decides, per person, what they may use and who goes first when
the GPUs are busy. Everything here is in **Settings → Users** in the web UI, and on the **Server** screen of the
desktop app (an `admin` key; owner accounts stay read-only there).

## What an owner can do with an account

| Action | Route | Notes |
|---|---|---|
| List accounts, their last sign-in and what they used | `GET /api/auth/users` | `usage[<id>]`: tokens this month, jobs today, running now |
| Add | `POST /api/auth/users` | The new user chooses their own password at first sign-in (default) |
| Change the role | `PATCH /api/auth/users/{id}` `{"role"}` | Never leaves the server without an enabled owner (409) |
| Disable or enable | `PATCH … {"disabled": true \| false}` | See below. You cannot disable your own account |
| Priority, limits, models, studios | `PATCH … {"priority", "rank", "limits", "models", "scopes"}` | Only the fields sent change |
| Reset a password | `POST /api/auth/users/{id}/password` | Ends the user's sessions; `must_change_password` defaults to true |
| See what a delete would take | `GET /api/auth/users/{id}/impact` | Keys, waiting and finished jobs, agent sessions, schedules, webhooks |
| Delete | `DELETE /api/auth/users/{id}` (body `{"delete_keys": true}` or `?delete_keys=true` to remove the keys too) | You cannot delete your own account, nor the last owner |

All of them need the `admin` scope. Changing an **owner** account in any way, and making someone an owner, needs a
signed-in owner: an `admin` API key gets 403, so a leaked key cannot raise itself.

Every change is in the audit log: `user.create`, `user.role` (from, to), `user.disable`, `user.enable`,
`user.access` (each changed field, from and to), `user.password_reset`, `user.delete` (how many keys it had, how
many were removed, how much running work was stopped).

### Disabling

A disabled account cannot sign in, its sessions end at once, and **its API keys rest**: every key it made (and every
key those made) answers 401 `this API key belongs to a user account that is disabled` (audited as
`creator_disabled`). Its waiting and running work is left to finish. Enabling the account brings it all back.

### Deleting

- The user is signed out and cannot sign in again; their sessions, chat history and preferences are removed.
- Their keys stop working at once (`creator_removed`). With `delete_keys` they are removed as well; otherwise they
  stay listed, so you can see what they were.
- Their waiting and running generator jobs are cancelled.
- Finished jobs and their files stay in the library, and usage history and the audit log keep their name.
- Agent sessions, schedules and webhooks they own stay, but can no longer run as them.

## Per-account access

| Field | Default | Meaning |
|---|---|---|
| `priority` | `interactive` | The highest queue class the user's requests get: web chat, the studios, agents, and their keys. A request may ask for less (`X-MoonPie-Priority`), never more |
| `rank` | 0 for an owner, 5 for everyone else | Order inside a class, 0 first (0 – 9) |
| `limits.max_concurrent` | 0 | Requests and jobs running at once, all the account's keys included |
| `limits.rpm` | 0 | Generation requests per minute (chat, studios, agents; browsing the UI is not counted) |
| `limits.tpm` | 0 | Tokens per minute |
| `limits.monthly_token_quota` | 0 | Tokens per calendar month (UTC) |
| `limits.daily_job_quota` | 0 | Generator jobs per UTC day |
| `models` | `[]` | Language-model allow-list; empty means every model |
| `scopes` | `null` | The studios and areas the user may use; `null` means everything the role allows. Never wider than the role; an owner always keeps every scope |

0 means no limit. The Users page offers ready-made priorities:

| Preset | Class | Rank |
|---|---|---|
| First call (the owner's default) | interactive | 0 |
| VIP | interactive | 2 |
| Normal (new users) | interactive | 5 |
| Background | batch | 9 |

**Limits hold the whole account.** Tokens, jobs, request rate and concurrency are counted over the user's web
sessions and every key they made together. Over a limit a request answers 429 (`quota_exceeded` or `rate_limited`,
with `Retry-After`).

**Keys are capped by their account.** A key whose `created_by` leads back to a user (directly, or through keys made
by keys) is held to that account: its scopes are cut to the account's, its class is the lower of the two, each limit
is the stricter of the two, and its models are those both allow-lists allow. The stored key is not changed: lifting
the account's cap gives the key back its own settings. `GET /api/auth/whoami` reports the capped values, and
`account` names the person behind the key with their own limits and usage. A key no account stands behind (made by
the CLI, imported at cutover, `system`) is not capped and ranks 0.

A user sees their own priority and limits, and how much of them they used, under **Settings → Your account**.

## Who goes first

Every model has one queue (see [ARCHITECTURE.md](ARCHITECTURE.md) and [GPU-POOL.md](GPU-POOL.md)). A waiting request
is served in this order:

1. **Class**: interactive, then standard, then batch. Waiting work moves up a class after `queue.aging_s`, so batch
   work is delayed but never starved.
2. **Rank** of its account, lower first. A flood of requests from a rank-5 user never goes ahead of the owner's
   request in the same class, and aged work keeps its rank in its new class.
3. **Fair turns** between accounts and keys of the same class and rank (weighted fair queueing), so one key with
   100 requests does not push a key with one behind all of them.

An admin can still move a waiting job to the very front (Job queue → Move to front): it then goes ahead of every
class and rank.

The **GPU pool** uses the same order when it decides what to load and what to evict: a model's demand is its most
urgent waiter's class plus its account rank / 20 (`DemandSignal.top_rank`), so the owner's waiting work (0) outranks
another user's in the same class (0.25). The owner's request can therefore take a GPU from another user's model of the
same class without waiting out `min_residency_s`; a busy replica is drained, never killed: running jobs finish first.

The **Job queue** page shows who is waiting, per account and in serving order, with LLM requests included, and each
job's account and rank.

## Upgrading

Migration 12 adds the account columns to `users` (all defaulting to "as before": interactive, no limits, every model,
the role's scopes; owners rank 0, others 5) and `usage_events.user_id`, filled in for earlier rows from each key's
maker so this month's quotas count from the start.

What changes on upgrade:

- Requests of non-owner accounts and of keys made by non-owners now rank 5: in the same class, the owner's requests
  are served first. Keys with no account behind them rank 0 as before.
- Keys of a **disabled** account stop working until it is enabled (before, only deleting the account stopped them).
- `GET /api/auth/users` answers `{ users, usage }` (it answered `{ users }`; `usage` is new).
