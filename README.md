# claude-session-sync

Carry Claude Code conversations between machines.

Stop working on the desktop, open the laptop, `cd` into the same repository, run `claude`,
type `/resume`, and the conversation is there. No machine has to stay on.

[Português (Brasil)](README.pt-BR.md)

## The problem

Claude Code keeps each conversation in a local file:

```
~/.claude/projects/<working directory, separators turned into dashes>/<session id>.jsonl
```

Two things keep that file from following you:

1. It is local. Remote Control only relays to the process on the machine where the session
   runs, so it stops when that machine is off.
2. The folder name comes from the path. `C:\Users\me\Desktop\work\api` and `/home/me/src/api`
   are different folders, so copying the file across is not enough: `/resume` looks only in
   the folder that matches the current directory.

## How it works

Transcripts are stored remotely under a key taken from the **git remote**, not the path:

```
sessions/github.com/owner/repo/<session id>.json                  index of the session
sessions/github.com/owner/repo/.seg/<session id>/<range>.gz       one piece per upload
```

Each machine translates between that key and its own local folder.

Uploads are incremental. A transcript only grows, so each upload sends just the lines added
since the last one (a few KB, whatever the size of the conversation) and updates the small
index. Downloads fetch only the pieces missing locally. After 32 pieces the next upload
merges them into one.

Hooks do the rest:

| When | What happens |
|---|---|
| You start `claude` in a repository | Sessions that are newer or missing here are downloaded before you type anything. Your local backlog is uploaded in the background. |
| Right after that | Every other project in the remote is downloaded in the background, each into its own folder, at most once every 5 minutes. |
| Claude finishes a turn, or the session ends | The current session is uploaded by a detached process. The turn is not delayed, and the upload survives closing the terminal. |
| During a long turn | What is already written is uploaded at most once a minute, so turning the machine off mid-turn loses little. |
| You resume a session that came from elsewhere | Claude is told the working directory changed, so it re-checks paths instead of trusting the old ones. |

Storage is anything S3-compatible (Cloudflare R2, AWS S3, Backblaze B2, MinIO), or a plain
folder that something else already syncs. No dependencies besides Node 18+.

## Install

In Claude Code:

```
/plugin marketplace add eleotherium/claude-session-sync
/plugin install session-sync@claude-session-sync
```

Then, once per machine, point it at your storage:

```sh
node ~/.claude/plugins/marketplaces/claude-session-sync/scripts/session-sync.mjs init \
  --endpoint https://<account id>.r2.cloudflarestorage.com \
  --bucket <bucket> \
  --access-key-id <id> \
  --secret-access-key <secret>

node ~/.claude/plugins/marketplaces/claude-session-sync/scripts/session-sync.mjs doctor
```

`doctor` writes, lists, reads and deletes a test object. If it says "All good", you are done:
start a new `claude` session and it syncs from there on. Until `init` is run, the hooks do nothing.

You can also ask Claude to do the setup: the plugin ships a skill (`/session-sync:session-sync`)
that knows these steps. Run `init` yourself rather than pasting the secret into the chat,
since the chat is what gets uploaded.

### Getting credentials on Cloudflare R2

1. R2 > Create bucket. Keep it private (the default).
2. R2 > Manage API tokens > Create Account API token. Permission: **Object Read & Write**.
   Scope: **only that bucket**.
3. The page shows the Access Key ID, the Secret Access Key and the endpoint once. Use them in `init`.

R2's free tier (10 GB, 1 million writes a month) is far more than this needs: transcripts
are gzipped, usually to a tenth of their size.

### Without the plugin system

Clone the repository anywhere and add the three hooks to `~/.claude/settings.json`, each running
`node /path/to/claude-session-sync/scripts/session-sync.mjs hook` (see [`hooks/hooks.json`](hooks/hooks.json)).

### A folder instead of a bucket

```sh
node .../session-sync.mjs init --dir /path/to/a/folder/synced/by/something/else
```

## Daily use

There is nothing to do. For the cases the hooks do not cover:

```sh
session-sync status   # this folder's key and the state of each session
session-sync pull     # before `claude --resume` or `claude --continue`
session-sync push
session-sync sync
```

### Every project at once

```sh
session-sync find budget spreadsheet   # which conversation was it, and how to open it
session-sync status --everywhere       # each project in the remote and its folder here
session-sync pull --everywhere         # what the hook does in the background
session-sync pull --everything         # the same, without the 30-day window
```

`find` looks at titles and at what you and Claude wrote (not tool output), ignoring case and
accents, in every project here and in the remote. It keeps a local index in
`~/.claude/session-sync/index/`, so only the first search is slow.

A project's folder is found among the ones where you have already used Claude Code on this
machine. When a repository has several, the root wins, and a session that is already in one of
them stays there. A project without a folder here stays in the remote until you clone it and
open `claude` in it. The background download stops when less than 3 GB of disk is free, and
leaves sessions changed on both machines for when you open that project.

`claude --resume` and `claude --continue` choose the session before any hook runs. Start
plain `claude` and use `/resume`, or run `pull` first.

Options: `--cwd <path>`, `--session <id>`, `--all` (ignore the age window), `--key <key>`, `--json`.

## What happens when both machines changed the same session

Transcripts only grow, so most of the time one copy is simply the beginning of the other and
the longer one wins.

If you continued the same session on two machines without syncing in between, nothing is
overwritten (the index is written conditionally, so even two uploads at the same instant cannot
clobber each other). The machine that notices keeps its version under the original id; the other
version becomes a separate session titled "diverged copy of ...". Both show up in `/resume`
on both machines. A local file that gets replaced by a different remote version is saved
first in `~/.claude/session-sync/backups/`.

## What it does not do

- **It moves the conversation, not your files.** Commit and push your code. Background
  processes, temporary files and uncommitted changes stay on the old machine.
- **One writer at a time.** The same session open in two places at once will diverge (and be
  kept as two sessions, see above).
- **Only the main transcript is synced.** Subagent transcripts and file-edit checkpoints
  (used by rewind) stay local.
- **Sessions older than 30 days are skipped** unless you pass `--all` or change `maxAgeDays`.
- **Same Claude account on both machines.** Transcripts record the account that owns them.

## Security

A transcript contains everything Claude saw: file contents, command output, and any secret
that was printed along the way. Treat the bucket like a backup of your home directory.

- Keep the bucket private and give the access key rights to that bucket only.
- The credentials live in `~/.claude/session-sync/config.json`, readable only by you. Do not
  commit it. If you sync `~/.claude` through git, make sure that folder is ignored.
- Nothing is sent anywhere except the storage you configured.
- Objects are not encrypted client-side (your provider's at-rest encryption still applies).

## Configuration

`~/.claude/session-sync/config.json` (or `$CLAUDE_CONFIG_DIR/session-sync/config.json`):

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

| Setting | Meaning |
|---|---|
| `prefix` | Folder inside the bucket. |
| `maxAgeDays` | Only sessions changed within this many days are synced. `0` means no limit. |
| `keys` | Force a key for a folder, for example when two clones use different remotes. |
| `exclude` | Keys never synced. `*` is a wildcard. |
| `hooks` | Turn the automatic pull or push off. `pullEverywhere: false` limits the pull to the project you open. `midTurnSeconds` is how often a running turn is uploaded (`0` = only when the turn ends). |

How the key is chosen: the `origin` remote (or the first remote), normalized so
`https://github.com/Owner/Repo.git`, `git@github.com:Owner/Repo.git` and
`ssh://git@github.com/Owner/Repo` all give `github.com/owner/repo`. Without a remote the key
is `_local/<folder name>`, and `_home` for the home directory.

Every setting can also come from the environment (`SESSION_SYNC_ENDPOINT`, `SESSION_SYNC_BUCKET`,
`SESSION_SYNC_REGION`, `SESSION_SYNC_ACCESS_KEY_ID`, `SESSION_SYNC_SECRET_ACCESS_KEY`,
`SESSION_SYNC_PREFIX`, `SESSION_SYNC_MAX_AGE_DAYS`, `SESSION_SYNC_DIR`, `SESSION_SYNC_HOME`).

Runs and errors are logged in `~/.claude/session-sync/sync.log`.

## Development

```sh
node --test
```

The tests simulate two machines sharing a folder remote and cover push, pull, divergence,
incremental upload and download, simultaneous writes, half-written lines and the age window,
plus the request signing against the AWS reference vector.

This is an independent community project. It relies on where Claude Code stores transcripts
today, which is not a documented interface and may change.

## License

MIT
