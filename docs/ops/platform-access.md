# Platform access: break-glass and the quarterly review

Owner decision of 2026-11-30 (epic
[#3885](https://github.com/Geoffe-Ga/adepthood/issues/3885)): nobody holds a
standing shell or database console. Every use of one is break-glass, with its
reason recorded first. Roles are least-privilege, and they are reviewed every
quarter (#3888).

This document is for the people who operate the deployment. It is not user
copy, and it promises users nothing.

Most of what follows is procedure. Where a control depends on a platform
setting that nothing in this repository can switch on, it says **the operator
must**. The owner's checklist for those settings is
[#4000](https://github.com/Geoffe-Ga/adepthood/issues/4000).

## 1. Why this repository is in scope

A vault-bound writer's journal entries are also stored in Adepthood's Postgres,
which stays the system of record. They are encrypted with the Fernet keys in
`JOURNAL_ENCRYPTION_KEYS`, read in one place,
`backend/src/services/journal_encryption.py`. Anyone who can reach both the
database and that variable can read every entry
([Journal Encryption at Rest](../../DEPLOYMENT.md#journal-encryption-at-rest),
"Who can read it"). Locking down the vault alone would leave the same text one
hop away.

## 2. What the platforms allow

### Railway

These facts are from Railway's documentation, read on 2026-12-10. Re-read it at
each quarterly review (§6), because nothing in this repository tests them.

- **Console.** `railway connect` opens a database shell for any project member.
  Railway's documentation says: "If the database has no public TCP Proxy,
  railway connect automatically tunnels over SSH instead — no public URL
  required." So turning the public TCP proxy off closes the internet's path to
  the database, but not a member's path. `railway ssh` opens a shell in a
  running service for anyone whose key is registered.
- **Roles.** A project has three roles: Owner, Editor and Viewer. A Viewer
  cannot see variables. Two-factor enforcement is available on paid
  workspaces.
- **Sealed variables.** A sealed variable's value is given to builds and
  deploys. It is never shown again in the dashboard or the API, and
  `railway variables` and `railway run` do not return it. It cannot be
  unsealed, and it is not copied to duplicated or PR environments. Railway's
  own caveat: "Railway still decrypts it to run your service." So a sealed
  value is hidden from the dashboard and the API, but anyone who can open a
  shell in the service can still read it.
- **Audit log.** Railway keeps an audit log for workspace admins, and it can be
  exported. It is kept for 48 hours, 30 days or 18 months, depending on the
  plan. It is the cross-check for the access record (§6).
- **Platform breach.** Railway's own report on its incident of 20 to 21 October
  2026 says an attacker obtained and decrypted a subset of customer variables
  for at most 1.85% of workspaces. The attacker also read stored build
  histories, sealed variables included. Hiding a value from the dashboard does
  not protect it if the platform itself is breached.

**Decision: seal the journal key, and do not build a mounted file for it.** The
managed-vault bearers do use mounted files
([docs/managed-vault-pilot.md](../managed-vault-pilot.md);
`backend/src/services/secure_mounted_secret.py`). But that volume is filled by
hand over an SSH session, which is exactly the access this document removes. A
mounted file also protects against the same readers a sealed variable does.

### Fly

Creek-Vault's managed vaults run in a dedicated Fly organisation. What Fly
allows, its membership rule, its tokens, its break-glass procedure and its
quarterly review are in Creek-Vault's runbook,
[`creek-tools/docs/managed-vault-fly-pilot.md`](https://github.com/Geoffe-Ga/Creek-Vault/blob/main/creek-tools/docs/managed-vault-fly-pilot.md),
in the chapter "Access to the vault organisation"
([Creek-Vault#2214](https://github.com/Geoffe-Ga/Creek-Vault/issues/2214)).
That chapter records into the same access record as this document (§5). It
does not keep a second one.

### Sentry

Sentry receives error reports, and nothing else. Each report is rebuilt from
an allowlist in `backend/src/sentry.py` and `frontend/src/observability/sentryEnvelope.ts`
([Error monitoring](../../DEPLOYMENT.md#error-monitoring)). It carries no
exception message, no source context, no local variables and no request body.
Who is a member of the Sentry organisation is not recorded in this repository,
so the quarterly review (§6) checks it.

### GitHub

No workflow in this repository holds a Railway token, a database URL, a Sentry
auth token or an encryption key. The secrets the workflows do reference are
agent and bot credentials and a personal access token (`.github/workflows/`).

The indirect path is merging. Railway deploys `main` automatically
([3e. Deploy and verify](../../DEPLOYMENT.md#3e-deploy-and-verify)). So whoever,
or whatever, can merge to `main` ships code that runs with the journal key and
the database. The quarterly review counts them.

## 3. Roles

This is the target role for each platform. The operator must hold it; the
review in §6 checks it.

| Platform | Who | Role | Why |
|---|---|---|---|
| Railway | The owner | Workspace admin and project Owner | Holds the variables, the backups and the audit log. |
| Railway | Anyone who needs logs or deploy status | Viewer, or no membership at all | A Viewer cannot see variables. Nobody else is Editor or Owner day to day. |
| Fly | One break-glass identity, held by the owner | The organisation's only member, and its admin | Fly's roles are Member and Admin, with nothing narrower. See the Creek-Vault chapter. |
| Sentry | The people who triage errors | The smallest role that can read issues | Reports are content-free, but membership still decides who reads them and who can change the project. |
| GitHub | Whoever may change `main` | As few as possible, with branch protection on `main` | Merging to `main` deploys to production. |

Two-factor authentication must be required wherever the platform can require
it: on the Railway workspace (paid plans), the Sentry organisation and the
GitHub organisation or account.

## 4. Standing rules

1. **There is no standing console.** Nobody runs `railway connect`,
   `railway ssh` or `railway run` against production, or copies a database URL
   out of the dashboard, except through the break-glass procedure (§5).
   Every step in [DEPLOYMENT.md](../../DEPLOYMENT.md) and
   [RECOVERY-RUNBOOK.md](../../RECOVERY-RUNBOOK.md) that needs one is marked
   break-glass, and the table in §5 lists them all.
2. **The public TCP proxy is off.** The operator must keep the Postgres
   service's public TCP proxy disabled, except during a recorded restore
   (reason `restore`). It is turned off again as soon as the restore is
   verified.
3. **Secrets are sealed.** The operator must seal `JOURNAL_ENCRYPTION_KEYS`,
   `SECRET_KEY`, `OAUTH_SIGNING_KEYS` and every provider secret, including
   `LLM_API_KEY`, `CREEK_VAULT_API_KEY`, `GUMROAD_API_TOKEN`,
   `GUMROAD_WEBHOOK_SECRET` and `SMTP_PASSWORD` (the list
   `backend/src/sentry.py` redacts as secrets). A sealed value
   cannot be read back, so **it must already be in the operator's offline
   escrow before it is sealed**. A journal key that exists only as a sealed
   variable is lost with the Railway account, and so is every backup that
   needs it ([Backups and Restore](../../DEPLOYMENT.md#backups-and-restore)).
4. **Every secret is rotated after a disclosed platform incident.** When
   Railway, Fly, Sentry or GitHub discloses an incident that could have exposed
   variables or tokens, the operator must rotate every secret held there.
   Rotating the journal key is a re-encryption sweep, and the old key stays in
   escrow for the backups that still need it
   ([Journal Encryption at Rest](../../DEPLOYMENT.md#journal-encryption-at-rest),
   "Rotation"). That sweep runs as a [One-off maintenance job](../../DEPLOYMENT.md#one-off-maintenance-job) on the platform, so it
   needs no break-glass (#3998).

## 5. Break-glass

Use this procedure before any step that opens a database console or a shell,
connects to the database, reads or exports a secret, or turns on the public
TCP proxy.

1. **Record the reason first.** Add a `break_glass` entry to
   [`docs/ops/access-record.json`](access-record.json) with the platform, the
   UTC time and a reason from the closed set below. Leave `evidence` empty for
   now. Open the pull request before starting the work. In an outage the work
   need not wait for the merge, but it must not start before the entry exists.
2. **Do the work**, and only the work the reason covers. Use the shortest-lived
   access the platform offers, and close the session as soon as you are done.
3. **Record the evidence after.** Export the platform's audit log for the
   session's window (Railway: the workspace audit log), together with any
   private notes, to the private evidence store. Never put them in this
   repository. Add the export's `sha256:` digest to the entry's `evidence`, and
   validate the record:

   ```bash
   cd backend
   python -m scripts.access_record
   ```

4. **Tell the people affected.** When the work touched one writer's data, the
   operator must tell that writer directly. A read of a writer's vault has its
   own route, the operator grant, which tells them itself
   ([RECOVERY-RUNBOOK.md](../../RECOVERY-RUNBOOK.md#reading-a-writers-vault)).

The reasons are a closed set, shared with Creek-Vault:

| Reason | Used for |
|---|---|
| `restore` | The SQL that verifies a restored database. |
| `key_rotation` | Rotating a secret that only a shell can reach, such as a managed-vault bearer file. |
| `data_repair` | A manual migration outside a deploy, or another one-off fix to stored data. |
| `security_incident` | Work during an incident ([privacy-incident-response.md](privacy-incident-response.md)). |
| `owner_requested_support` | Support a writer asked for that has no route, such as the manual password override. |
| `release_convergence` | Creek-Vault's operator-run converge of vault Machines over `fly ssh console`, until Creek-Vault#2208 removes the shell. |
| `one_time_hardening` | A one-off grant, revoke or role change as the database owner, or making an account an admin. |

These are the steps in this repository's runbooks that are break-glass:

| Step | Where | Reason |
|---|---|---|
| The SQL checks against a restored database | [Verifying a restore](../../DEPLOYMENT.md#verifying-a-restore) | `restore` |
| A manual `alembic upgrade head` outside a deploy | [Applying migrations](../../DEPLOYMENT.md#applying-migrations) | `data_repair` |
| `REVOKE UPDATE, DELETE ON walletaudit` | [Wallet Audit Hardening](../../DEPLOYMENT.md#wallet-audit-hardening-post-deploy) | `one_time_hardening` |
| `CREATE ROLE vault_access_eraser` | [Vault Access Log Copy](../../DEPLOYMENT.md#vault-access-log-copy-append-only) | `one_time_hardening` |
| Making an account an admin (`is_admin`, which no route sets) | `backend/src/models/user.py` | `one_time_hardening` |
| The manual password override | [RECOVERY-RUNBOOK.md, Manual Override](../../RECOVERY-RUNBOOK.md#manual-override) | `owner_requested_support` |
| The `pg_cron` setup as the database superuser | [RECOVERY-RUNBOOK.md, Cron / Cleanup](../../RECOVERY-RUNBOOK.md#cron--cleanup) | `one_time_hardening` |
| Installing or rotating a managed-vault bearer over a Railway SSH/SFTP session | [docs/managed-vault-pilot.md, Enabling a bounded cohort](../managed-vault-pilot.md#enabling-a-bounded-cohort) | `one_time_hardening` (first install) or `key_rotation` |

**No longer break-glass (#3998).** These run as a [One-off maintenance job](../../DEPLOYMENT.md#one-off-maintenance-job): a
temporary service from the backend's image that references the backend's own
variables, so the database URL and the journal key never leave Railway. Each
prints counts and status words only, and the service is deleted after the run.

- The journal-key re-encryption sweep (`audit`, `reencrypt`, `reencrypt --apply`).
- Restore suppression: the tombstone `export` before a restore, and the
  `reapply` after it.
- During a restore, the schema check (`alembic current`) and, when the backup
  is older than the code, `alembic upgrade head`.
- The retention dry run, which runs on the existing cron service with its
  `--dry-run` flag.

**A drill.** The break-glass path must stay usable, so it is drilled once
before launch and once a year after, recorded as a `drill` entry. The restore
drill in [The proven restore](../../DEPLOYMENT.md#the-proven-restore-drill-record)
counts when it is run against a Railway backup.

## 6. Quarterly review

Every quarter, the operator must do the following for each platform. Record
only counts and digests. Raw output, member names and token ids stay in the
private evidence store.

**Railway**

1. List workspace and project members and their roles. Confirm they match §3.
2. List the account, workspace and project tokens and their expiries. Revoke
   any that no longer have a purpose.
3. Confirm two-factor enforcement is on for the workspace.
4. Confirm the Postgres public TCP proxy is off, and every variable in §4 rule
   3 is sealed.
5. Export the audit log for the quarter, or for as much of it as the plan keeps.
   Compare it with the access record. Every console, shell or variable-reveal
   event must match a `break_glass` or `drill` entry. **An event with no entry
   is a privacy incident**
   ([privacy-incident-response.md](privacy-incident-response.md)).

**Fly**: run the quarterly review in the Creek-Vault chapter (§2).

**Sentry**

1. List the organisation's members and roles, and its auth tokens.
2. Confirm two-factor authentication is required.

**GitHub**

1. List who can merge to `main`: collaborators and teams with write access,
   the branch protection or ruleset on `main`, and any bypass list.
2. List deploy keys, GitHub Apps and the tokens the workflows use (repository
   secrets, by name only). Confirm each still has a purpose.
3. Confirm two-factor authentication is required.

Then add one `access_review` entry per platform. Each entry holds the member,
admin and token counts and the digest of that platform's private export.
Validate the record (§5, step 3).

## 7. The access record

[`docs/ops/access-record.json`](access-record.json) is public and appended to
by pull request. `backend/scripts/access_record.py` validates it, and
`backend/tests/scripts/test_access_record.py` runs that validator on the
committed file. Each entry holds only:

- `kind`: `access_review`, `break_glass` or `drill`;
- `platform`: `railway`, `fly`, `sentry` or `github`;
- `observed_at`: a UTC time, `YYYY-MM-DDTHH:MM:SSZ`;
- `reason`, on a `break_glass` entry only, from §5;
- `counts`, on an `access_review` entry only: `members`, `admins` and `tokens`;
- `evidence`: `sha256:` digests of the private artifacts.

Unknown keys and free text are refused, and entries must be in time order.
Never put a credential, a connection string, key material, a member name, a
token id or a host name in it.

```json
[
  {"kind": "access_review", "platform": "railway", "observed_at": "2027-01-04T17:00:00Z",
   "counts": {"members": 1, "admins": 1, "tokens": 2}, "evidence": ["sha256:<64 hex>"]},
  {"kind": "break_glass", "platform": "railway", "observed_at": "2027-01-12T09:30:00Z",
   "reason": "restore", "evidence": ["sha256:<64 hex>"]}
]
```
