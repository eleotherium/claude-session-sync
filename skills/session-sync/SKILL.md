---
name: session-sync
description: Set up, use and troubleshoot session-sync, which carries Claude Code conversations between machines through S3-compatible storage (Cloudflare R2, S3, B2, MinIO) or a shared folder. Use when the user wants to continue a conversation on another computer, is looking for a past conversation and does not know which project it was in, asks why a session from another machine does not show up in /resume, wants to configure the storage, check what is synced, or a resumed conversation refers to paths that do not exist on this machine.
---

# session-sync

Claude Code keeps each conversation in a local file:
`<claude dir>/projects/<working directory with separators turned into dashes>/<session id>.jsonl`.
The folder name depends on the path, and the path differs on every machine.
session-sync stores transcripts remotely under a key taken from the **git remote**
(`github.com/owner/repo`), so the same repository finds its conversations wherever it is cloned.

The script is `scripts/session-sync.mjs`, two levels above this skill's base directory
(`<base directory>/../../scripts/session-sync.mjs`). It needs Node 18+ and nothing else.
Below, `session-sync` stands for `node <that path>`.

## What runs by itself

The plugin's hooks call `session-sync hook`:

| Hook | What it does |
|---|---|
| SessionStart (new session) | Pulls this project's sessions that are newer or missing here, then pushes the local backlog in the background. Prints a line only when something arrived. |
| SessionStart (any) | Also pulls every other project in the remote, in the background, at most once every 5 minutes. |
| SessionStart (resume) | The first time a downloaded session is resumed here, tells Claude the working directory changed: old absolute paths may not exist. |
| Stop, SessionEnd | Pushes the current session in a detached process, so the turn is not delayed. |
| UserPromptSubmit, PostToolUse | Same push while a turn is running, at most once every `hooks.midTurnSeconds` (default 60). |

Without a config file the hooks do nothing.

## Commands

Run them inside the project folder (or pass `--cwd <path>`).

| Command | Use |
|---|---|
| `session-sync status` | Key for this folder and the state of each session (`in-sync`, `local-ahead`, `remote-ahead`, `local-only`, `remote-only`, `both-changed`). |
| `session-sync pull` | Bring sessions from the remote. Run it before `claude --resume` or `claude --continue`, because those pick the session before any hook runs. |
| `session-sync push` | Send sessions. `--session <id>` for one. |
| `session-sync sync` | Both. |
| `session-sync find <words>` | Search titles and text of every conversation, in all projects, here and in the remote. Prints how to open each match. **First thing to run when the user is looking for a conversation.** |
| `session-sync status --everywhere` | Every project in the remote, its folder on this machine and what is missing. |
| `session-sync pull --everywhere` | Pull all projects, each into its own folder. `--everything` also ignores the age window. |
| `session-sync doctor` | Writes, lists, reads and deletes a test object. First thing to run when something fails. |
| `session-sync init ...` | Writes the config (see below). |

`--all` ignores the age window (default: sessions changed in the last 30 days).
`--key <key>` overrides the key. `--json` prints machine-readable output.

## Setting it up for a user

1. They need a private bucket and an access key limited to it. For Cloudflare R2:
   R2 > Create bucket; then R2 > Manage API tokens > Create token, permission
   "Object Read & Write", limited to that bucket. The page shows the Access Key ID, the
   Secret Access Key and the endpoint (`https://<account id>.r2.cloudflarestorage.com`) once.
2. `session-sync init --endpoint <url> --bucket <name> --access-key-id <id> --secret-access-key <secret>`
   (add `--region <region>` for AWS S3; R2 uses `auto`, the default).
   Or `session-sync init --dir <folder>` when a folder is already synced by another tool.
3. `session-sync doctor`.
4. Repeat steps 2 and 3 on each machine. The config is per machine and holds the credentials:
   `<claude dir>/session-sync/config.json`. Never commit it, never paste its contents into the chat.

Do not ask the user to paste the secret into the conversation if they can run `init` themselves:
the transcript is exactly what gets uploaded.

## Moving to another machine

1. On the first machine, just stop working: each turn was already pushed. Commit and push the
   code too. session-sync moves the conversation, not the files.
2. On the second machine: `cd` into the repository, start `claude`, then `/resume`.
3. Claude is told the working directory changed. Check paths, branches and uncommitted work
   before relying on what the conversation says about the disk.

## How conflicts are handled

Uploads are incremental: each one sends only the lines added since the last, as a segment under
`.seg/<session id>/`, and rewrites the small `<session id>.json` index. Transcripts only grow. If one side is the beginning of the other, the longer one wins.
If the same session was continued on two machines without syncing in between, nothing is
overwritten: this machine keeps its version under the original id, and the other version
becomes a separate session titled "diverged copy of ...", visible in `/resume` on both.
A local file replaced by a different remote version is first saved in
`<claude dir>/session-sync/backups/`.

## Troubleshooting

- Not sure which project the conversation was in: `session-sync find <words>`.
- "no folder on this machine": the repository is not cloned here, or Claude Code was never
  opened in it. Clone it and open `claude` there.
- Session missing in `/resume`: run `session-sync status` in the folder. Compare the key on
  both machines; a different remote (fork, different host alias) gives a different key. Fix
  with `--key`, or a `keys` entry in the config mapping a folder to a key.
- `remote-only` but not pulled: older than the window. `session-sync pull --all`.
- Folder without a git remote: the key is `_local/<folder name>`, or `_home` for the home
  directory. Same folder name on both machines means same key.
- Errors and every run are logged in `<claude dir>/session-sync/sync.log`.
- A session open in two Claude Code windows at once will diverge. One writer at a time.

## Config reference

```json
{
  "backend": "s3",
  "s3": { "endpoint": "", "bucket": "", "region": "auto", "accessKeyId": "", "secretAccessKey": "" },
  "prefix": "sessions",
  "maxAgeDays": 30,
  "keys": { "/absolute/folder": "custom/key" },
  "exclude": ["_local/*"],
  "hooks": { "pullOnStart": true, "pullEverywhere": true, "pushOnStop": true, "midTurnSeconds": 60 }
}
```

Every value can also come from the environment: `SESSION_SYNC_ENDPOINT`, `SESSION_SYNC_BUCKET`,
`SESSION_SYNC_REGION`, `SESSION_SYNC_ACCESS_KEY_ID`, `SESSION_SYNC_SECRET_ACCESS_KEY`,
`SESSION_SYNC_PREFIX`, `SESSION_SYNC_MAX_AGE_DAYS`, `SESSION_SYNC_DIR`, `SESSION_SYNC_HOME`.
