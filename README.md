# Vocareum Publisher

Push assignment content from GitHub to Vocareum.

A CLI tool and GitHub Action that enables instructors to maintain assignment content in Git with full version control while seamlessly syncing to Vocareum.

Released components (the CLI and the VS Code extension are versioned independently — see the [CHANGELOG](CHANGELOG.md), [npm](https://www.npmjs.com/package/vocareum-publisher), and the [Releases](https://github.com/ddlin/vocareum-publisher/releases) page for current versions):
- CLI package: [`vocareum-publisher`](https://www.npmjs.com/package/vocareum-publisher) on npm (`npm install -g vocareum-publisher`)
- VS Code extension: `vocgit` — see [vscode-extension/](vscode-extension/) for installation

**[Video Walkthrough](https://www.loom.com/share/2af5f925c0244db0bf9825f8e7e133bd)** - Watch a quick demo of vocgit in action.

## Features

- **Git-First Workflow**: GitHub is the source of truth for all assignment content
- **CLI Tool**: Local development and push via command line
- **GitHub Action**: Automated CI/CD push on git push
- **Change Detection**: Only uploads changed content (efficient)
- **Template-Based Creation**: Create new assignments from templates
- **Validation**: Verify configuration before pushing
- **Machine-Readable Output**: `--json` on `pull`, `push`, `status`, `validate` and `fix` emits one versioned document with coded diagnostics, and exit codes tell retryable failures from terminal ones (see [Machine-readable output](#machine-readable-output))
- **Forward-Compatible Settings**: Unrecognized Vocareum settings fields are preserved under `_unknown_settings` in `vocareum.yaml` and passed back through on push, so new platform features never silently drop out of your config

## Installation

```bash
npm install -g vocareum-publisher
```

## Quick Start

### 1. Initialize a Course Repository

```bash
mkdir my-course && cd my-course
git init
vocgit init              # prompts for region (NA default), org, course, templates
vocgit init --region eu  # EU tenant: writes api_base_url: https://api.eu.vocareum.com
```

`vocgit init` asks which Vocareum tenant the course lives on and records its API
host in `vocareum.yaml`. NA and EU are separate tenants with separate API keys,
and course IDs from one mean nothing on the other. See
[Regions (NA / EU)](#regions-na--eu).

### 2. Create an Assignment

```bash
vocgit new lab1-intro
# Follow interactive prompts
```

### 3. Add Content

Add your files to the generated directory structure:

```
lab1-intro/
├── part1/
│   ├── startercode/   # Student-visible starter code
│   ├── scripts/       # Grading scripts
│   ├── docs/          # Documentation
│   ├── data/          # Datasets
│   └── private/       # Private files
```

`vocgit new` scaffolds one part (`part1`) with default directories:
`startercode`, `scripts`, `docs`, `data`, and `private`.
If needed, add `lib` and `asnlib` manually and include them in `parts[].directories`.

### 4. Validate and Push

```bash
vocgit validate
vocgit push
```

### 5. Commit and Push

```bash
git add .
git commit -m "Add Lab 1"
git push
```

## Configuration

All configuration is stored in `vocareum.yaml`:

```yaml
version: "1.0"

vocareum:
  org_id: "12345"
  course_id: "67890"
  api_base_url: "https://api.vocareum.com"   # NA (default); EU: https://api.eu.vocareum.com
  templates:                        # Named templates for creating new assignments
    - id: "99999"
      name: "Standard Lab"
      course_id: "67890"            # Same course
    - id: "88888"
      name: "Cloud Lab"
      course_id: "11111"            # Template in different course
    - id: "77777"
      name: "Timed Exam"
      course_id: "67890"
  excluded_assignments:       # Assignment IDs to hide from orphan detection
    - "111222"
    - "333444"
  course_settings:            # Optional course metadata sync
    name: "Intro to ML"
    description: "Spring section"

assignments:
  - assignment_id: "11111"
    name: "Lab 1: Introduction"
    path: "lab1-intro"
    sync_settings: true              # Optional override; defaults to publish_options.sync_settings
    settings:                       # Optional assignment settings
      nosubmit: false
      publish: true
      publish_grades: false
      auto_submit: false
      grading_on_submit: true
      exam_mode: "TIMED"            # NO_EXAM, SCHEDULED, TIMED, TIMED_UNRESTRICTED
      exam_duration: 120
      num_attempts: 3
      grading_visibility: "ALL"     # ALL or ASSIGNED
      _observed_settings:           # Pull-only API fields; vocgit does not push these
        description: "Introduction to the course"
    parts:
      - part_id: "22222"
        path: "part1"
        name: "Part 1: Setup"
        sync_settings: true          # Optional part-level override
        settings:                   # Optional part settings
          submission_filters:
            include: ["*.py"]
            exclude: ["*.pyc"]
          session_length: "60"      # minutes
          late_penalty_percent: 10  # Accepted by API; may not echo on read
          late_penalty_percent_rule: "max score"
          deadlinedate: "2025-03-15T23:59:00Z"
          number_of_submissions: 5
          lab_interface:
            panels: ["Console"]
            controls: ["Reset"]
        rubrics:                       # Recorded by `pull`; created/updated by `push` (never deleted)
          - name: "[Tasks 2-5] Prompts were run in the playground"
            seqnum: "1"
            maxscore: "10"
            auto: true
            exclude: false
  - assignment_id: null
    name: "Lab 2: Classification"
    assignment_name_for_lookup: "Lab 2: Classification"  # Optional name-based ID discovery
    path: "lab2-classification"
    parts:
      - part_id: null
        path: "part1"
        name: "Part 1: Implementation"
        settings:
          cloud_labs: true
          session_length: "60"
          labtype: "JupyterLab"
          endlab: true

publish_options:
  on_missing_id: "skip"
  auto_commit: false
  sync_settings: true                # Set false to sync files only, not settings
  sync_rubrics: true                 # Set false to skip fetching/pushing rubrics (at least one extra API call per part)
  sync_deletes: false
  exclude_patterns: []               # Paths vocgit leaves alone on pull, push and drift (see "Excluding files")

publish_history:
  - timestamp: "2026-02-12T22:30:00Z"
    commit_sha: "abc123def456"
    published_by: "github-actions"
    status: "failed"   # success | failed
    content_state:
      "lab1-intro/part1/startercode": "9a7f..."
    failed:
      - type: "file"
        id: "22222/startercode/main.py"
        error: "Timed out after 30000ms waiting for part update (txn=123)"
```

### Excluding files and directories (`exclude_patterns`)

A course can hold trees that vocgit should not move through the files API: a prebuilt virtualenv or Python install in `data/`, build caches, large generated data. List them once under `publish_options.exclude_patterns` and pull, drift detection, `--sync-deletes` and push all leave them alone.

```yaml
publish_options:
  exclude_patterns: ["py313-venv", "uv-python"]
```

- **Course-wide.** The list applies inside each synced directory (`data`, `startercode`, `asnlib`, and so on) of every part. There are no per-part or per-directory lists.
- **A bare name matches at the top of each synced directory.** Patterns match the whole path relative to the synced directory, and a match excludes the entry and everything under it: `venv` excludes `data/venv` and every path beneath it, but not `data/sub/venv`. To match a name at any depth, write `**/venv`.
- **Prefer `venv` or `venv/**` over one-level globs such as `venv/*`.** `venv/*` excludes what is inside `venv` but not `venv` itself, so an unreadable local `venv` directory is still opened, and the drift check for that directory is reported incomplete.
- **Syntax.** `*` matches within one path segment, `?` one character, `**` any number of segments. There is no negation (`!`) and no character classes. Patterns are matched against the path relative to the synced directory, so write `py313-venv`, not `data/py313-venv`. Backslashes count as `/`.
- **Slashes (H3).** Leading, trailing and repeated slashes are ignored: `/venv`, `venv/` and `//venv` all mean `venv`.
- **A pattern that starts with a synced directory name (H6)**, such as `data/py313-venv/**`, matches only a nested path of that name inside a synced directory (`startercode/data/py313-venv/...`), which is almost never what you meant. vocgit warns once per `pull` or `push` run with `exclude_pattern_names_directory`: *starts with the synced directory "data/" … To exclude data/py313-venv/\*\*, write "py313-venv/\*\*"*. The suggestion is the rest of the pattern after the synced directory name (also in the diagnostic's `suggestion` field). A pattern that is only the directory name (`data`, `data/**`) cannot exclude a synced directory itself; the warning says so and has no suggestion.
- **Pull and drift.** An excluded path is never downloaded, never written, overwritten or deleted locally, never reported as drift, and never counts as a pull failure. A path that is *not* excluded and fails still makes the pull incomplete (exit 6).
- **Zip download is off for pulls while the list is non-empty.** Pulled directories are fetched file by file so that excluded trees are never fetched.
- **`--sync-deletes`.** A remote path that the patterns match is never deleted. A remote entry that could only hold matching content (`venv` under `venv/*`, or any top-level name under a leading `**` pattern) is listed first: a directory is kept, with an info line; a file is deleted as normal; if the listing fails, the entry is not deleted and the failure is reported (the run is `partial`). Under a leading-`**` pattern this means a stale remote directory is kept permanently (each run prints the info line) and only stale files are deleted; remove such a directory by hand if you no longer want it.
- **Push and pull agree.** Both compute a directory's content hash with the same patterns, so a directory pulled with exclusions does not look changed to push. A `--content` pull also refreshes the stored hashes of directories that are unchanged, including ones with no stored hash yet, so a first `pull --content` on a repository without stored hashes writes them, and an unattended pull may update `vocareum.yaml` (hash values only).
- **Links.** Excluding a tree does not exclude what its links point to. If a virtualenv links to a Python install, list both (`["py313-venv", "uv-python"]`).
- **Prefer specific names.** A generic name such as `bin` applies in every directory of every part.
- **Do not exclude `lib/publicdata`.** It is already handled as a Vocareum-managed link.

**A directory push replaces the whole remote directory.** See "Push and excluded paths" below: exclusion protects a path from being fetched, written and deleted by vocgit, but not from the replacement a push performs.

## Understanding Settings Sync

vocgit keeps assignment and part settings in sync between `vocareum.yaml` and Vocareum. The fields you set under `settings:` are pushed on `vocgit push`, and `vocgit pull` detects when Vocareum's values have drifted from yours.

Because Vocareum's API treats fields inconsistently — some are writable, some are read-only, some it accepts but never reports back — vocgit sorts every settings field into one of a few groups. After a `pull`, you may notice new keys appear in your YAML. **These are expected and safe to leave alone:**

- **Top-level settings** (e.g. `nosubmit`, `session_length`, `submission_filters`) — fields vocgit both reads and writes. Edit these to change behavior on Vocareum.
- **`_observed_settings`** — fields Vocareum reports on read but does **not** accept on write (or that only apply at create time). vocgit records them so your config reflects the real server state, but it never pushes them. Informational only.

  This is where point totals live. A part's **`max_points`** and an assignment's
  **`total_points`** are *derived* by Vocareum from the part's rubric criteria — the sum of
  each criterion's `maxscore` where `exclude` is not true — and are not storable. Setting
  `max_points` on a part is accepted and silently discarded; setting `total_points` on an
  assignment is rejected outright. **To change a course's points, edit `parts[].rubrics`
  in `vocareum.yaml` and push** — see [Rubrics](#rubrics) below. This is the *only* way
  vocgit can change a course's points, since both point fields are otherwise read-only.

  A container part's **`container_image_id`** and **`container_image_label`** are
  observed too. The image *ID* belongs to one Vocareum tenant: an NA ID means nothing on
  EU. The part-update API ignores both fields, so vocgit keeps them for reference and never
  sends them, including when you push a config pulled from one tenant to another.
- **`_unknown_settings`** — fields vocgit doesn't recognize yet (typically new Vocareum features). vocgit preserves them verbatim and passes them back through unchanged on the next push, so nothing is silently lost. When these appear, vocgit prints an end-of-run notice asking you to [file an issue](https://github.com/ddlin/vocareum-publisher/issues/new) so the field can be promoted to a supported setting.

**Peer review settings** (assignment `settings:`). vocgit checks the limits Vocareum enforces when it loads `vocareum.yaml`, so a mistake fails before the push starts:

| Setting | Values |
|---------|--------|
| `peer_review_toggle` | `true` / `false` |
| `peer_schedule_mode` | `SCHEDULED`, `MANUAL`, `AUTO` |
| `peer_review_start_date`, `peer_review_end_date` | a real date, `YYYY-MM-DD` (a date and time is rejected), or `null` to clear it |
| `peer_hide_code`*, `peer_gallery`*, `peer_grading_toggle`* | `true` / `false` |
| `reviews_number` | reviews each student writes, 1–10 |
| `reviewguide` | guidance text for reviewers |
| `reviewpenalty` | penalty percentage for missing reviews, 0–100 |
| `reviewpenalty_percentrule` | `STUDENT_SCORE`, `MAX_SCORE` |
| `reviewcalc` | `AVERAGE`, `MEDIAN`, `MAXIMUM` |

\* These take effect only while peer review is on. While it is off (set to `false` in the
config, or off in Vocareum when the config does not set it), push sends them as `false` and
warns: Vocareum rejects `true` then, and resets them to `false` when peer review is turned
off.

Dates are checked as written, so an unquoted `2026-12-01` works and `2026-02-30` is an
error rather than a different date.

Part `cleanup_time` is a known setting too: a whole number, 0 or more. Whether Vocareum
stores it depends on the part's labtype, not the course: Vocareum Elite and VM Lab parts store
it (measured); Vocareum Standard and Jupyter Elite parts ignore it and read back 0 (measured),
and so does Basic (the same environment as Standard; not measured). On a labtype that ignores
it, push warns and does not send it. Other labtypes are sent; they have not been measured.

Configs pulled by an older vocgit keep these fields under `_unknown_settings`. vocgit moves
each one to its proper place when it loads the config, so they push as normal settings. A
leftover value that is not valid stays where it is, is not pushed, and vocgit warns about it.
The YAML is written in the new layout the next time a command saves `vocareum.yaml`.

**"Accepted but not confirmed" fields.** Some writable fields (e.g. `exam_mode`, `exam_duration`, `deadlinedate`, `late_penalty_percent`) are accepted by the API on write but are not echoed back on read. vocgit writes them and trusts the success response — it just can't read them back to confirm the value applied, so it won't report drift on them.

### Opting out of settings sync

Set `sync_settings: false` to sync **files only** and leave Vocareum's settings untouched. This is useful when settings are managed in the Vocareum UI and you only want vocgit to push content.

Precedence (most specific wins): **part** → **assignment** → **`publish_options.sync_settings`** → defaults to `true`.

```yaml
publish_options:
  sync_settings: false          # Global: don't sync any settings
assignments:
  - name: "Lab 1"
    sync_settings: true         # ...except this assignment
    parts:
      - path: "part1"
        sync_settings: false    # ...but not this part
```

When settings sync is disabled for an assignment or part, vocgit skips both pushing its settings and reporting settings drift for it on pull. The settings stay in `vocareum.yaml` — they're just ignored until you re-enable sync.

### Rubrics

`vocgit pull` fetches each part's grading rubric and records it under `parts[].rubrics` in `vocareum.yaml`, reporting drift the same way it does for settings. `vocgit push` then keeps Vocareum's rubric rows in sync with what's in `vocareum.yaml`: it **creates** local criteria that don't exist remotely and **updates** ones whose `maxscore`/`auto`/`exclude` drifted — matched by criterion **name**. This is on by default (see [Opting out](#opting-out-of-rubric-sync) below) and it's the only way vocgit can change a course's points, since `max_points`/`total_points` are otherwise read-only derived fields (see [Understanding Settings Sync](#understanding-settings-sync) above).

**`push` never deletes a rubric criterion.** A remote row with no matching local name is reported as an *orphan* and left in place — you'll see it called out by name in the push confirmation, along with the resulting point total ("points would go from 25 to 30"), before anything is written. This matters because **renaming a criterion in `vocareum.yaml` does not rename it on Vocareum** — vocgit has no way to tell "renamed" apart from "deleted one, added another" — so a rename creates a *new* criterion (the old one becomes an orphan) and inflates the part's `max_points`. Watch for that line in the confirmation before you approve it.

A part is refused entirely (nothing is written) if its rubric names collide — either two local criteria share a name, or two remote ones do — since a name match against duplicates is ambiguous and guessing risks updating the wrong row's points. In `--non-interactive` mode, when a part also has orphans, only its **creates** are held back — its updates still proceed, since an update can't duplicate or inflate points the way a create can. The run is logged as a failure; re-run interactively to confirm the held creates.

**Rubric sync does not run for a newly created assignment** in the same push that creates it — the assignment is created from a template that already carries the template's rubrics, and diffing against not-yet-known remote IDs isn't meaningful in the same pass. Run `vocgit push` a second time and it reconciles rubrics for the new assignment normally, same as any other drift.

Every rubric write is recorded in `publish_history[].changes.rubrics`, one entry per part touched or held: which criteria were created and updated (by name), the resulting point delta, and — for a held part — why nothing was written.

The server-assigned rubric ID is deliberately not stored in `vocareum.yaml` — it's course-scoped and must not be reused if the rubric is later recreated in a different course.

#### Opting out of rubric sync

Fetching and writing rubrics costs at least one extra API call per part (more on read if a part has over 100 criteria, since `listRubrics` paginates at 100 rows per page). Set `publish_options.sync_rubrics: false` to disable it — both the `pull`-side fetch/drift-check and the `push`-side create/update — on courses where that matters:

```yaml
publish_options:
  sync_rubrics: false          # Skip fetching and pushing rubrics entirely
```

`sync_rubrics` is nested inside the settings-sync pass, not a separate one — `sync_settings: false` disables rubric sync too, regardless of `sync_rubrics`. There's no independent rubric-only traversal, so if you manage settings by hand in the Vocareum UI but still want rubrics synced from Git, that combination isn't supported yet. This only affects drift detection and push: importing an orphaned assignment on pull records its rubrics whenever `sync_rubrics` is on, the same way it records settings, regardless of `sync_settings`.

The rubrics **write** token permissions (POST, PUT — see [Generating a Token](#generating-a-token)) are required for `push` to create or update criteria; without them, `push` fails the run with an error telling you to regenerate the token, rather than silently leaving points unmigrated. The **read** permission (GET) is also required for `push`: before it can diff local criteria against remote, `push` reads each managed part's rubrics, and a failed read (missing scope included) now fails the run the same way a failed write does — a green push that silently migrated no points is exactly what this feature exists to prevent. GET is optional only for `pull`: a token without it logs a warning and pull continues normally, with settings and content drift unaffected. There are two independent read fetchers on the pull side (drift detection and orphan import), each warning at most once, so a single pull run can log that at most twice; push's own plan-time read is separate from both and is not counted in that limit.

## CLI Commands

| Command | Description |
|---------|-------------|
| `vocgit init` | Initialize a new course repository (`--region na\|eu`, `--api-base-url <url>`) |
| `vocgit new <path>` | Create new assignment structure |
| `vocgit validate` | Validate configuration and structure |
| `vocgit fix` | Fix validation issues (prompts per fix; `--non-interactive` applies them all) |
| `vocgit pull` | Import or exclude orphaned assignments from Vocareum |
| `vocgit status` | Show current local sync status (default command) |
| `vocgit push` | Push content to Vocareum |

```bash
vocgit                  # Same as: vocgit status
vocgit status --verbose # Include per-assignment details
vocgit status --json    # Machine-readable content sync status (for tooling)
```

`vocgit status` shows the API host and region (NA/EU) that `pull` and `push`
will target, and where the host came from (`vocareum.yaml` or
`VOCAREUM_API_BASE_URL`). Check it before pushing if you work with repos on
both tenants. `status --json` reports this in `payload.api`:
`{ base_url, host, region, source, allowlisted, malformed }`.

An unrecognized command is an error (exit 2), not a fall-through to `status`.

### Workspace Root (`--root`)

Assignment and part paths in `vocareum.yaml` resolve against the **workspace
root**. By default this is the current directory, and that only works when the
config file sits directly inside it (the normal case — repo root, GitHub
Action, VS Code extension).

If you run vocgit from somewhere else, or keep the config in a subdirectory,
you must say where the workspace root is — guessing it can corrupt sync state:

```bash
vocgit push --config ../course-repo/vocareum.yaml --root ../course-repo
vocgit status --config configs/vocareum.yaml --root .   # nested config, cwd-relative paths
```

Without `--root` in those situations the command fails with an explanation
rather than hashing the wrong directories. vocgit also refuses to read, upload,
or delete anything outside the workspace root, including via symlinks.

### Validate and Fix

```bash
vocgit validate              # Local checks: YAML, paths, declared directories, orphan folders
vocgit validate --strict     # Treat warnings as failures (exit 5)
vocgit validate --vocareum   # Also check ids against the Vocareum API
vocgit validate --json       # One JSON report on stdout

vocgit fix                   # Prompt before each fix
vocgit fix --non-interactive # Apply every fix without prompting (this writes)
vocgit fix --json            # Same as --non-interactive, with a JSON report
```

`fix` creates what the config declares but the disk lacks: a missing assignment
or part folder, and a missing declared directory (for example a part listing
`directories: [startercode, scripts]` without a `scripts/`). It never creates a
path that resolves outside the workspace, even when that path is also missing.

Everything else is reported as remaining rather than repaired — including orphan
folders (folders with no `vocareum.yaml` entry), which `fix` does not yet add to
the config. There is no dry-run: run `vocgit validate` first to see what `fix`
would act on.

### Push Options

```bash
vocgit push --dry-run           # Preview changes
vocgit push --assignment lab1   # Push specific assignment
vocgit push --force-all         # Re-upload everything
vocgit push --sync-deletes      # Delete files not in Git (experimental)
vocgit push --non-interactive   # Skip confirmation prompt
vocgit push --abort-on-error    # Stop at the first failure
vocgit push --json              # One JSON report on stdout (implies --non-interactive)
vocgit push --verbose           # Detailed logging
```

With `--sync-deletes`, only files the API actually removed are reported as
deleted. A refused deletion leaves the file in place, emits
`delete_sync_failed`, keeps that directory eligible for the next push, and makes
the run partial (exit 6) — you asked for an exact mirror, and it did not happen.
The run still continues with every other part.

A part-settings update that Vocareum rejects at every fallback level is a
failure (exit 6, `part_settings_rejected`), not a skip.

### Push and excluded paths, and file modes

A directory push replaces the whole remote directory (its first upload clears it). Anything created directly on Vocareum inside a pushed directory, such as an environment built in the lab, is removed by the next push of that directory, **even if it matches `exclude_patterns`**. Keep such environments outside the directories vocgit pushes.

Vocareum sets every uploaded file to mode 0770; permissions in your repository are not transmitted.

### Push and dot-named files

Uploading a directory clears it on Vocareum first (`reset: 1`), and that deletes dot-named files (`.env`, `.git/`, `.jupyter/`, ...). vocgit's pushes never re-send what your repository lacks, so before it uploads a directory it reads Vocareum's copy, dot paths included, and **refuses the directory** if Vocareum holds a dot path that the upload would not replace with a regular file from your repository. The run reports `partial` (exit 6) and other directories still go. This applies to every directory that would upload, trusted or not, including `--force-all`. A directory with nothing to upload is not checked, since nothing is sent for it; if files appear in it after the push is planned (while it asks to proceed), the push refuses it and asks you to push again.

The refusal lists the paths (`directory_blocked`, reason `hidden-files`) and offers three ways out:

- Copy the files into the directory in your repository (a dot path in Git is uploaded and replaces the remote one). Files under `.git/`, or matching `exclude_patterns`, are never uploaded, so copying them does not help.
- Remove them in Vocareum's web interface.
- Push with `--replace-hidden <assignment>/<part>/<dir>` (the key the refusal prints) to delete them on purpose. A bare directory name (`--replace-hidden startercode`) applies to that directory in every part; the option is repeatable and comma-separated. Interactive runs list the paths and ask first; `--non-interactive`, `--json`, CI and `--dry-run` accept it as given without asking (a dry run uploads nothing). A value that matches no directory this push plans on an existing part exits 2, and so does an absolute path or a value with a `..` segment (`lab1/../startercode` is rejected, not read as `startercode`).

`--replace-hidden` does not apply to a check that could not finish. If vocgit cannot read Vocareum's copy completely (`directory_blocked`, reason `hidden-check-incomplete`), it cannot know whether dot paths exist, so it refuses regardless. The message names the cause; raise `VOCAREUM_MAX_DOWNLOAD_FILES` only when too many files is the cause (the 500 MiB total byte limit cannot be raised), or retry later. A part whose layout is `unproven` refuses this way every changed directory that has something to upload (one with nothing to upload is not checked). A directory whose stored hash is not trusted may be refused first for another reason (`layout-unverified`), before this check runs.

A directory that had nothing to upload when the push was planned is not read. If it gains files before the upload (for example while "Proceed with push?" waits), push refuses it (`directory_blocked`, reason `changed-since-plan`) rather than upload it unchecked; push again to plan it with its current files.

The cost is one zip read of Vocareum's copy per directory that uploads (this does not depend on `VOCAREUM_PULL_ZIP`).

**Parts created from a template in this push.** The template copy can carry dotfiles of its own. After the copy, vocgit lists the new part's root once to learn its layout, then runs the same check on each directory before uploading. A refusal there asks you to push again now that the part exists; `--replace-hidden` does not apply to a part created in the same run.

With `--abort-on-error` (or `publish_options.abort_on_error`), a refusal stops the rest of that assignment instead of letting other directories go.

### Push and symlinks

Push follows symlinks. For each link in a directory it uploads a copy of what the link points to, never the link itself. The link on Vocareum is lost: Vocareum gets a regular file (or a directory of regular files) at the link's path. Files that pull brought down as plain copies of Vocareum's symlinks are copies already, so nothing changes for them. A hard link is an ordinary file and is uploaded as one.

Following is never silent. Push prints a `symlink_followed` warning for each link it will upload, before it asks to proceed. `status --json` reports the same code for every link it finds, worded as what a push would do: status uploads nothing, and a push of an unchanged directory uploads nothing either. A directory link gets one warning, not one per file under it (a link nested inside it gets its own). Push reports nothing for a directory with nothing to upload, or for a link that `exclude_patterns` excludes.

A link may point anywhere inside the workspace (the directory that holds `vocareum.yaml`), including into another assignment's folder or a shared folder outside the part. Keep secrets out of any folder a link can reach, or put them in dot-named paths, which push never uploads through a link: a dot-named file or folder in anything a link brings in refuses the directory (`dot-key`) until an `exclude_patterns` entry names it. This includes a synced directory that is itself a link, and one under a linked part or assignment path.

Push refuses the whole directory (`directory_blocked`, reason `symlink`; the run reports `partial`, exit 6) when it meets any of these. Nothing in a refused directory is uploaded, so nothing there is deleted on Vocareum, and the other directories still go. The message names the link and the case.

| Case | What it is | Fix |
|------|------------|-----|
| `outside` | The link, or a link it chains through, ends outside the workspace | Point it inside the workspace at a non-dot path, or replace it with a copy |
| `dot-target` | The link ends at a dot-named path (`.env`, `.git`) | Point it at a non-dot path, or replace it with a copy |
| `config-file` | The link ends at `vocareum.yaml`, or `vocareum.yaml` lies in what a link brings in (a linked folder, or a synced directory that is itself a link) | Same |
| `config-in-directory` | `vocareum.yaml` itself (no link involved) lies inside the synced directory | Move the config file out of the synced directory, or point `--config` at a config elsewhere |
| `dot-key` | A dot-named path comes in through a link: the link itself is dot-named, or a linked directory holds a dot-named file or folder (`data/.ipynb_checkpoints/x`) | Add an `exclude_patterns` entry for the link path (`data/.ipynb_checkpoints/**`), or remove the dot path from the linked folder. On macOS, `**/.DS_Store` covers Finder's files |
| `broken` | The link points at nothing | Fix or remove it |
| `loop` | The link loops, or points at a directory that holds the one being walked (`up -> .`, a cycle through sibling folders) | Fix or remove it |
| `not-a-file` | The link ends at something that is neither a file nor a directory | Fix or remove it |
| `not-a-directory` | A synced directory is a link to a file | Fix or remove it |
| `too-large` | The links in one synced directory bring in more than 20,000 files, more than 20,000 directories, or 2 GiB | Exclude part of the linked tree |

Other rules:

- **`exclude_patterns` match the link's path, not its target.** An excluded link is not followed and not reported. A pattern written for a target path does not protect that target from a link somewhere else. Use `exclude_patterns` on the link path.
- **A synced directory that is itself a link** (`startercode -> ../shared/sc`) is checked the same way: its target must be inside the workspace, not dot-named, not `vocareum.yaml`, a directory, and not broken or looping. Its contents count as brought in by that link: a dot-named file or folder in it refuses the directory (`dot-key`) until an `exclude_patterns` entry names it, `vocareum.yaml` is refused (`config-file`), and the link budget (`too-large`) applies. Links inside it follow the rules above. The same holds for a synced directory under a linked part or assignment path.
- **A part path that leaves the workspace through a link** refuses each synced directory under it (`symlink`, case `outside`). A part path written with `../` in `vocareum.yaml` is still an error for the whole assignment.
- **Files changed after the plan was shown.** Push walks each directory again just before it uploads. If the files, or the bytes a link points to, changed since the plan, it refuses that directory (`changed-since-plan`) and asks you to run `vocgit push` again. A link retargeted outside the workspace in that time is refused as `symlink`.
- **`--sync-deletes`** follows links too, so the remote copy of a followed link is never planned for deletion.

**After upgrading.** A directory with a link inside it gets a new content hash, because the link's bytes now count. The next push uploads that directory once (a one-time re-upload), and prints the warnings. If the directory's stored hash is not trusted (see "Layout check after upgrading"), that push first compares Vocareum's copy with the old hash; if they differ, it refuses the directory as `layout-unverified`. A synced directory that was already a link, and a file link replaced with a regular file of the same bytes, keep their hash and upload nothing until something else changes. A synced directory that is a link and holds dot-named files (`.gitignore`, `.env`) used to upload them; it is now refused (`dot-key`) until an `exclude_patterns` entry names them.

### Pull Command

The `pull` command helps you manage assignment sync issues:

1. **Orphaned assignments** - exist in Vocareum but not in your local config
2. **Stale assignments** - exist in your config but were deleted from Vocareum
3. **Settings drift** - settings in Vocareum differ from your local config
4. **Content drift** - files in Vocareum differ from your local files (**opt-in via `--content`**)

This is useful when:
- You've created assignments directly in the Vocareum UI
- You're onboarding an existing course to Git-based management
- Assignments were created or deleted by another team member
- Settings were changed in Vocareum UI and you want to sync them locally
- Files were edited directly in Vocareum and you want to pull those changes

```bash
vocgit pull                # Interactive mode (no content drift check)
vocgit pull --verbose      # Show detailed output
vocgit pull --non-interactive  # Report issues only; change nothing
vocgit pull --json             # Report as JSON (implies --non-interactive)
vocgit pull --batch --json     # Apply defaults, report what was applied
```

**Content drift detection is opt-in.** By default, `vocgit pull` (and `vocgit pull --batch`) does not download remote files to diff them — direct file edits in the Vocareum UI are NOT reconciled unless you ask for them. Add `--content` to enable the check. You can scope it with `--assignment <name|id>` (repeatable) and `--part <part_id>` (a part's `part_id`, not its directory name; requires exactly one `--assignment`):

```bash
vocgit pull --content                                  # check all assignments for content drift
vocgit pull --batch --content                          # batch sync including content drift
vocgit pull --content --assignment lab1                # scope to lab1 only
vocgit pull --content --assignment lab1 --part <part_id>  # scope to one part by its part_id
```

`--skip-content` is a separate flag that controls orphan-import behavior only — it tells vocgit to skip downloading files for newly imported orphan assignments (useful to retry after a failed pull). It has no effect on content drift detection.

Remote content downloads are capped to protect local machines and CI runners
from unexpectedly large or malformed listings: 5,000 files (raise it with
`VOCAREUM_MAX_DOWNLOAD_FILES`), 100 MiB for any single file, and 500 MiB in
total per part. A file over the per-file cap is skipped and reported. When the
file-count or total cap is reached, the download stops, keeps what already
arrived, and reports the rest as not downloaded. Courses that ship Python
environments under `data/` can list tens of thousands of files; raise the cap
for those, for example `VOCAREUM_MAX_DOWNLOAD_FILES=50000 vocgit pull --batch`.

**An incomplete pull exits 6 (partial).** If an import cannot download some
remote files, vocgit still writes the files that did arrive and saves the
assignment to `vocareum.yaml`, but it marks the import `INCOMPLETE`, adds a
`Not downloaded` count to the summary (directories Vocareum reports absent are
counted apart, as `Not read`), records the run in `publish_history` as
`failed` (listing the missed paths), and exits 6. An import that fails outright
is not saved, is counted under `Import failed`, and also exits 6. If vocgit
cannot read an assignment's settings, or `--content` cannot finish the drift
check for one, it names the assignment and exits 6; it never reports "No sync
issues found" for a check it could not do. The warnings above the summary name
each file and the reason.

**Push refuses a directory an incomplete pull left behind.** Push uploads a
changed directory by first clearing it on Vocareum, so uploading a partial copy
would delete every remote file the pull missed. vocgit marks such a directory
`incomplete-pull` in `publish_history.content_state` instead of recording a
hash, and `vocgit push` (even with `--force-all`) reports it as failed and
leaves it untouched until a complete pull replaces the marker. `vocgit status`
lists such directories, and `status --json` reports them as `error`. If a
remote file still cannot be written locally (for example because the local path
is a symlink), the marker stays and the pull exits 6 until that is resolved.

**Pull never touches dot-named files.** It does not write, overwrite or delete any local file or directory whose path has a dot-named segment (`.env`, `.git/`), because Vocareum's file listing does not report them reliably and a local copy kept in Git must survive. One exception: an empty configured directory is scaffolded with a `.gitkeep` when none exists; an existing `.gitkeep` (even a symlink) is never touched. A write or unlink that would reach a dot path through a symlink, including a link to a dot path that does not exist yet, is skipped too (`symlink_skipped`, reason `hidden_target`), whether the link is found while checking or appears before the write. A file skipped that way leaves its directory unsynced: an import marks it `incomplete-pull`, a content pull keeps the old stored hash (or marks the directory `incomplete-pull` when it had none), stops trusting the stored record of Vocareum's copy, and prints `Not written:` (even when that file is the only difference, and whether or not you accept the other changes), and the run exits 6. `pull --json` reports the count as `applied.filesNotWritten`.

**Other symlinks in a pulled directory.** Pull never writes to a local file that is itself a symlink. vocgit's hashes and uploads do follow links (see "Push and symlinks"), so pull reads a file link read-only to decide what to do. When a local file link sits at the path of a Vocareum file and its target is inside the workspace (including a shared folder outside the part), pull compares the target's bytes with Vocareum's file:

- **Equal bytes.** The file counts as compared and unchanged. There is no warning, nothing is written, and the directory's stored hash can be refreshed. After a Vocareum edit to a linked file, make the shared target match Vocareum and pull again to get this result. Reverting Vocareum's copy to match the local files works too: a pull that compares the whole directory as equal restores the dropped `content_source` even when the stored hash is already current (counted under `Hashes refreshed:`). A directory with any skip in it is not restored.
- **Different bytes, or a link pull cannot follow** (outside the workspace, broken, or into a dot-named path). The file is skipped whatever its content (`symlink_skipped`, reason `local_symlink`, or `escapes_part` for a link that leaves the part). Pull also drops the directory's `content_source`, so it stops trusting the stored record of Vocareum's copy, even when nothing else in the directory changed. The run still exits 0 with the warning. The next push that uploads that directory first checks Vocareum's copy and refuses it (`layout-unverified`) while the copy differs; a push with no local change to the directory uploads nothing, so it neither checks nor overwrites Vocareum's copy. A pull whose only effect is dropping a source rewrites `vocareum.yaml` and reports it as applied (`Sources dropped: N`), even with `--non-interactive`; in `pull --json` the part appears in `inspection.contentDrift` with empty `fileDiffs`.

A skip in a directory that also has changes pull writes is different: that directory is not proven to match Vocareum. Pull keeps its stored hash (or marks it `incomplete-pull` when it had none, so push refuses it), counts each Vocareum file it could not write under `Not written:` and the directory under `Not synced:` (`pull --json`: `applied.filesNotWritten`, `applied.directoriesNotSynced`), and exits 6. A local subdirectory that cannot be read is also always exit 6, since its files were not compared. Replace the link with a regular file, or remove it, and pull again. A symlink to a directory inside the part is followed when pull compares and writes. A path that leaves the part through a directory link (including a synced directory that is itself such a link) is compared read-only, by the same rules push follows links by (pull lists what the link brings in first, and reads no file when push would refuse the directory), and is never written or deleted:

- **Equal bytes, and every local file under the link is on Vocareum.** The files count as compared and unchanged: no warning, and the directory's stored hash can be refreshed. After a Vocareum edit under a shared folder, make the shared files match Vocareum and pull again to get this result.
- **Different bytes, a path pull cannot follow, or a local file under the link that Vocareum no longer has.** The path is skipped (`escapes_part`) and pull drops the directory's `content_source`, as it does for a file link. A file link that leaves the part and whose file Vocareum no longer has drops trust the same way. Nothing is deleted locally. When nothing else in its directory changed, the skip is only a warning and the stored hash stays as it was. A local folder reached through the link that cannot be read is reported as not compared, also drops trust, and the run exits 6. An unreadable folder inside the part is reported once, as before, and does not drop trust. Pull checks that each path still resolves where it was listed before it reads it; a link retargeted in between is not compared and drops trust.
- **Under a Vocareum-managed link** (`lib/publicdata`, `asnlib/publicdata`). Vocareum cannot return those files, so local files there are not compared and not treated as missing: trust is kept, and pull reports them as not compared, as it does for such files inside the part.

Pull's other directory-link handling is tracked in [issue #36](https://github.com/ddlin/vocareum-publisher/issues/36).

Known limit: hard links are not detected. A visible file that is a hard link to a dotfile (the same inode under two names) is overwritten in place by a pull that updates the visible name, which changes the dotfile too. Avoid hard links between dotfiles and synced directories.

To complete an incomplete import once the cause is fixed (for example after
raising `VOCAREUM_MAX_DOWNLOAD_FILES`), use content drift. The assignment is
already imported, so a plain `vocgit pull --batch` will not retry it:

```bash
vocgit pull --batch --content --assignment <name>
```

An import that failed outright was not saved, so it is still an orphan: re-run
`vocgit pull --batch`. Either way the run is recorded in `publish_history` as
`failed`, with what was missed or why the import failed.

**For orphaned assignments** (in Vocareum, not in config):
- **Import**: Download content and add to your local repository
- **Exclude**: Hide from future scans (add to `excluded_assignments`)
- **Skip**: Do nothing

**For stale assignments** (in config, deleted from Vocareum):
- **Reset ID**: Clear assignment_id to allow re-creation from template
- **Remove**: Delete the assignment from config entirely
- **Exclude**: Keep in config but skip during sync
- **Skip**: Do nothing

**For settings drift** (local settings differ from Vocareum):
- **Pull**: Update local config with settings from Vocareum
- **Keep**: Keep local settings (will overwrite Vocareum on next push; if the drift included rubrics, `push` also reconciles those — see [Rubrics](#rubrics))
- **Skip**: Do nothing for now

Set `publish_options.sync_settings: false` to skip course, assignment, and part settings sync while still syncing files. Assignments and parts can override this with their own `sync_settings` value; part settings take precedence over assignment settings, which take precedence over the global publish option. Disabled settings remain in `vocareum.yaml` but are ignored for drift detection and push updates.

**For content drift** (files in Vocareum differ from local — requires `--content`):
- **Pull**: Download remote files (overwrites local files)
- **Keep**: Keep local files (will overwrite Vocareum on next push)
- **Skip**: Do nothing for now

Example workflow (with `--content` to include content drift):

```
$ vocgit pull --content

ℹ Scanning for assignment sync issues...
ℹ Found 1 orphaned assignment(s) in Vocareum.

[1/1] Lab 3: Advanced Topics (ID: 555666)
? What would you like to do? Import to local repository
? Local directory name: lab3-advanced
  Part 1/2: downloaded 5 files
  Part 2/2: downloaded 3 files
✓ Imported "Lab 3: Advanced Topics" to lab3-advanced/

ℹ Found 1 stale assignment(s) in config (deleted from Vocareum).

[1/1] Old Lab (ID: 777888, path: old-lab)
? This assignment was deleted from Vocareum. What would you like to do?
  Reset ID (allow re-creation from template)
✓ Reset ID for "Old Lab" - will be re-created on next push

ℹ Found 1 assignment(s) with settings drift.

[1/1] Lab 1: Introduction (ID: 11111)
  Part "Part 1" settings changed:
    - session_length: "60" → "120"
    - cloud_labs: false → true
? What would you like to do? Pull settings from Vocareum (update local config)
✓ Will update local settings for "Lab 1: Introduction"

ℹ Found 1 assignment(s) with content changes on Vocareum.

[1/1] Lab 2: Data Analysis (ID: 22222)
  Content changes:
    ~ docs/README.md (modified)
    + scripts/new_test.py (new on remote)
? What would you like to do? Pull remote files (overwrite local)
✓ Pulled content changes for "Lab 2: Data Analysis"

Summary:
  Imported:        1
  Settings pulled: 1
  Content pulled:  1
  Excluded:        0
  Removed:         0
  Reset:           1
  Skipped:         0

ℹ Updated vocareum.yaml
```

#### Zip download of directories

Content pull downloads each directory as one zip when it can, which is much faster than fetching files one by one. If the zip cannot be trusted, that directory is pulled file by file instead.

Differences from file-by-file download:

- **Directory aliases are kept.** On a Container course, `asnlib/public/docs` and `asnlib/publicdata` arrive through the zip, although the file-by-file download cannot fetch them. They duplicate `docs` and `data` locally, as independent copies.
- **Some symlinks arrive as copies.** The zip includes some symlinked files as copies of their targets, for example `bin/python` → `python3.13` inside a bundled Python whose links point within the same tree. The file-by-file download cannot fetch these. Other symlinks, such as a venv's `lib64` and `bin/python*`, are still missing from both, and they keep the directory marked incomplete. A directory whose only symlinks arrive as copies pulls complete, so pushing it later uploads regular files in place of those symlinks on Vocareum. The file contents are the same.
- **Drift now covers `asnlib`.** `asnlib` is compared like any readable directory. A file deleted on Vocareum is reported `deleted`. A local file under `asnlib` that Vocareum lacks is also reported `deleted`, and applying the pull removes it, with no prompt under `--batch`.
- **Snapshot.** The zip is the directory at the moment Vocareum built it. If a file is replaced by a directory of the same name after that, the old file is kept until the next pull.
- **Transient errors.** A file that a file-by-file download would lose to a server error (5xx) or a dropped connection can arrive intact through the zip.

- Zip is **on by default**. Set `VOCAREUM_PULL_ZIP=0` (or `false`, `off`, `no`) to turn it off.
- `VOCAREUM_ZIP_TIMEOUT_MS` sets how long one directory's zip may take. The default is 600000 (10 minutes). It accepts 1000 to 3600000.
- An invalid value for either variable exits 2 (usage), before any request is sent.
- A small directory can take up to about 8 seconds longer than a file-by-file pull. vocgit waits to confirm the zip file did not change while it was read.
- When a zip is not used, vocgit warns with `zip_not_used` and pulls that directory file by file. A rejection after the zip job starts also pulls the rest of that part file by file, and each later directory of that part reports the reason `quarantined`. The checks before the job starts (`listing_failed`, `listing_over_budget`, `listed_size_over_limit`) affect only that directory.

**Remaining risk.** Vocareum writes every zip of a part to one shared file name per user. vocgit checks that the file is the one it asked for, but three cases cannot be fully ruled out:

- Another process using the same user's token wrote the file just before ours. Ours then replaces it and vocgit rejects the zip, unless the two zips are byte-identical, in which case the files are correct.
- Another process wrote the file between our write and our check, with file names that match our directory, and nothing changed afterwards. vocgit takes it as ours. A later change is caught, unless it restores the exact same bytes before the check ends.
- A write of ours lands more than 5 seconds after Vocareum reports success.

Run only one pull per part per user at a time.

### Throttling the Vocareum API

vocgit schedules all Vocareum API calls through a built-in request throttle to avoid hitting rate limits, especially when pulling or pushing many assignments. The throttle is configurable via a `vocareum.throttle` block in `vocareum.yaml`:

```yaml
vocareum:
  org_id: "..."
  course_id: "..."
  throttle:
    max_concurrency: 1
    min_interval_ms: 300
    jitter: true
```

| Field | Default | Range | Description |
|-------|---------|-------|-------------|
| `max_concurrency` | `1` | 1–5 | Maximum number of concurrent Vocareum API requests |
| `min_interval_ms` | `300` | 0–60000 | Minimum milliseconds between request starts |
| `jitter` | `true` | — | Add random jitter to the start spacing to avoid thundering herd |

Requests are FIFO-scheduled: each request waits until both the concurrency slot and the minimum interval are satisfied before starting. Jitter applies to the start spacing only — it does not affect retry backoff.

**Environment variable overrides** (take precedence over `vocareum.yaml`):

| Variable | Overrides |
|----------|-----------|
| `VOCAREUM_MAX_CONCURRENCY` | `vocareum.throttle.max_concurrency` |
| `VOCAREUM_MIN_REQUEST_INTERVAL_MS` | `vocareum.throttle.min_interval_ms` |
| `VOCAREUM_THROTTLE_JITTER` | `vocareum.throttle.jitter` (`"true"` / `"false"`) |

**CI note:** if you run vocgit from multiple GitHub Actions runners against the same course concurrently, use a `concurrency:` group to serialize them rather than raising `max_concurrency`:

```yaml
concurrency:
  group: vocareum-publish-${{ github.repository }}
  cancel-in-progress: false
```

## GitHub Action

The Action is a **composite** action: it installs the published `vocgit` CLI (pinned to the action's version) and runs `vocgit push`. It supports both v2 token auth and v3 OAuth.

**v2 token auth:**

```yaml
name: Push to Vocareum
on:
  push:
    branches: [main]
    paths: ['lab*/**', 'vocareum.yaml']

jobs:
  push-to-vocareum:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5

      - name: Push to Vocareum
        uses: ddlin/vocareum-publisher@v1
        with:
          config-file: vocareum.yaml
          api-key: ${{ secrets.VOCAREUM_API_KEY }}
          non-interactive: true
```

**v3 OAuth:**

```yaml
      - name: Push to Vocareum (v3 OAuth)
        uses: ddlin/vocareum-publisher@v1
        with:
          auth: oauth
          client-id: ${{ secrets.VOCAREUM_OAUTH_CLIENT_ID }}
          client-secret: ${{ secrets.VOCAREUM_OAUTH_CLIENT_SECRET }}
          non-interactive: true
```

**Replacing remote dot-named files from CI.** When push refuses a directory because Vocareum holds dot-named files the upload would delete (see "Push and dot-named files"), `replace-hidden` passes `--replace-hidden` to delete them on purpose. List the keys the refusal prints, comma-separated or one per line; leave it empty (the default) to keep the refusal. Remove the input again once the run has gone through, so a later dotfile on Vocareum is not deleted unseen.

```yaml
        with:
          api-key: ${{ secrets.VOCAREUM_API_KEY }}
          replace-hidden: |
            lab1/part1/startercode
            lab2/part1/scripts
```

Supported action inputs (`action.yml`): `config-file`, `root` (workspace root, default `.`), `api-key`, `auth`, `client-id`, `client-secret`, `dry-run`, `non-interactive`, `assignment`, `part`, `force-all`, `sync-deletes`, `replace-hidden`, `auto-commit` (ignored in CI), `verbose`. Output: `success`. Requires Node.js (GitHub-hosted runners include it). `api-key` is optional — omit it when using `auth: oauth`.

## Directory Structure

```
course-repo/
├── vocareum.yaml         # Configuration
├── lab1-intro/
│   └── part1/
│       ├── startercode/  # Student-visible starter code
│       ├── scripts/      # Grading scripts
│       ├── lib/          # Grading libraries (hidden)
│       ├── asnlib/       # Assignment libraries
│       ├── docs/         # Documentation
│       ├── data/         # Datasets
│       └── private/      # Private files
└── lab2-analysis/
    └── ...
```

### Supported Directory Types

| Directory | Description | Synced |
|-----------|-------------|--------|
| `startercode` | Student-visible starter files | ✓ |
| `scripts` | Grading and setup scripts | ✓ |
| `lib` | Grading libraries (hidden from students) | ✓ |
| `asnlib` | Assignment libraries | ✓ |
| `docs` | Documentation files | ✓ |
| `data` | Datasets and resources | ✓ |
| `private` | Private course files | ✓ |
| `course` | Course-level shared files | ✗ |

> **Note:** The `course` directory is NOT synced. It contains course-wide shared files (symlinks) that are shared across all assignments. Syncing these would cause infinite update loops. Manage course-level files directly in the Vocareum UI.

Configure which directories to sync per part:

```yaml
parts:
  - part_id: "123"
    path: "part1"
    directories: ["startercode", "scripts", "lib"]  # Only sync these
```

## Important Notes

### All IDs Are Strings

Vocareum API returns all IDs as strings. Always use string types:

```yaml
# Correct
assignment_id: "12345"

# Wrong
assignment_id: 12345
```

### Local Creation, CI/CD Updates

- **Create assignments locally** using `vocgit new`
- **Commit IDs** to Git before CI/CD runs
- **CI/CD only updates** existing assignments

### Template Selection

Templates can exist in any course within your organization. When you have multiple templates configured, `vocgit new` will prompt you to select which template to use:

```
$ vocgit new lab3
Multiple templates available.
? Select template for this assignment:
❯ Standard Lab (99999)
  Cloud Lab (course:11111, id:88888)
  Timed Exam (77777)
```

Templates in the same course as your main `course_id` show just the ID. Templates in different courses show both the course and assignment ID for clarity.

The selected template ID is stored per-assignment in `vocareum.yaml`:

```yaml
assignments:
  - name: "Lab 3"
    path: "lab3"
    template_assignment_id: "88888"  # Selected: Cloud Lab
```

### Never Auto-Commit in CI/CD

The `auto_commit` option should only be used locally. In CI/CD it is force-disabled by the CLI.

### Push Confirmation Behavior

- Local CLI prompts for confirmation before executing push.
- `--non-interactive` skips prompts.
- CI/GitHub Actions automatically run non-interactive.

### API Contract Notes

- Authentication header: `Authorization: Token <token>`
- Base API path: `/api/v2/` on the configured host, NA `https://api.vocareum.com` or EU `https://api.eu.vocareum.com` (see [Regions](#regions-na--eu))
- Assignment copy: `POST /api/v2/courses/{courseId}/assignments` with body:
  - `{ "method": "copy", "source": "<templateAssignmentId>", "name": "<newName>" }`
  - Polls transaction endpoint for up to 60 seconds until complete
- Content updates: part `PUT` with `content[].zipcontent` (base64 zip)
  - Uses `reset: 1` to clear directory before upload (ensures exact Git state)
  - All files in directory uploaded together as a single ZIP
- Part updates may return `transactionid`; CLI polls `GET /api/v2/transaction/{id}`
- Failed push runs are stored in `publish_history` with `status: failed` and `failed[]` entries

### ID Discovery

When an assignment or part ID is missing from config but exists in Vocareum:
- Assignment IDs are discovered by name lookup (prevents duplicate creation)
- Part IDs are discovered by seqnum mapping
- Discovered IDs are automatically saved to `vocareum.yaml`

## API Credentials

To use vocgit, you need a Vocareum Personal Access Token with the appropriate permissions.

### Generating a Token

1. Log in to [Vocareum Labs](https://labs.vocareum.com)
2. Go to **Profile > Settings > Personal Access Tokens**
3. Click **Generate New Token**
4. Enter a description (e.g., "git-api")
5. Set **Token scope** to **Global**
6. Select the required permissions (see below)
7. Click **Generate** and copy the token immediately (it won't be shown again)

### Required Permissions

Select the following permissions when creating your token:

| Category | Permissions | Notes |
|----------|-------------|-------|
| **courses** | GET: List courses | |
| **assignments** | GET: List assignments for a course | |
| | POST: Create or copy an assignment for a course | |
| | PUT: Update an assignment for a course | |
| **parts** | GET: List parts for an assignment | |
| | PUT: Update a part's data content | |
| **files** | GET: Get the URL of a content file | |
| **rubrics** | GET: List rubrics for a part | Required for `push` to diff local rubrics against remote (on by default — see [Rubrics](#rubrics)); without it, `push` fails the run rather than silently skipping points. Recommended for `pull`, which records grading rubrics when present but degrades to a warning without it |
| | POST, PUT: Create/update rubric criteria for a part | Required for `push` to sync rubrics (on by default — see [Rubrics](#rubrics)); without it, `push` fails the run rather than silently skipping points |
| | DELETE | Not used — vocgit never deletes a rubric criterion |

All other permissions are optional.

![Token permissions - part 1](docs/images/token-permissions-1.png)
![Token permissions - part 2](docs/images/token-permissions-2.png)

### Storing Your Token

**For local CLI use:**
```bash
export VOCAREUM_API_KEY="your-token-here"
```

Or add to your shell profile (`~/.bashrc`, `~/.zshrc`).

**For GitHub Actions:**
1. Go to your repository's **Settings > Secrets and variables > Actions**
2. Click **New repository secret**
3. Name: `VOCAREUM_API_KEY`
4. Value: Your token

### Authentication: v2 Token vs v3 OAuth

vocgit supports two authentication modes:

| Mode | Flag / Env | Credential env vars | API base |
|------|-----------|---------------------|----------|
| `token` (default) | `--auth token` / `VOCAREUM_AUTH_MODE=token` | `VOCAREUM_API_KEY` or `VOCAREUM_API_TOKEN` | NA `https://api.vocareum.com/api/v2` or EU `https://api.eu.vocareum.com/api/v2` (see [Regions](#regions-na--eu)) |
| `oauth` (opt-in) | `--auth oauth` / `VOCAREUM_AUTH_MODE=oauth` | `VOCAREUM_OAUTH_CLIENT_ID` + `VOCAREUM_OAUTH_CLIENT_SECRET` | `https://labs.vocareum.com/api/v3` |

**v2 token (default)** — Set `VOCAREUM_API_KEY` (or the alias `VOCAREUM_API_TOKEN`) to your Personal Access Token. Requests carry `Authorization: Token <token>` against the v2 host in `vocareum.api_base_url` (NA `https://api.vocareum.com` by default). No additional configuration is needed for NA; EU courses set the EU host with `vocgit init --region eu`.

**v3 OAuth (opt-in)** — Set `VOCAREUM_OAUTH_CLIENT_ID` and `VOCAREUM_OAUTH_CLIENT_SECRET` and select the mode via `--auth oauth` or `VOCAREUM_AUTH_MODE=oauth`. vocgit performs an OAuth client-credentials exchange at `https://labs.vocareum.com/api/v3/oauth/token`, caches the resulting access token for the lifetime of the process, and retries automatically on a single 401 response. Requests carry `Authorization: Bearer <access_token>` against `https://labs.vocareum.com/api/v3`.

#### Regions (NA / EU)

Vocareum runs two tenants. Each has its own v2 API host and its own API keys:

| Region | `api_base_url` | v2 API |
|--------|----------------|--------|
| `na` (default) | `https://api.vocareum.com` | `https://api.vocareum.com/api/v2` |
| `eu` | `https://api.eu.vocareum.com` | `https://api.eu.vocareum.com/api/v2` |

Both hosts are on vocgit's built-in allowlist, so EU needs no
`VOCAREUM_ALLOW_CUSTOM_BASE_URL` override. Pick the region when you run
`vocgit init` (`--region eu`, `--api-base-url https://api.eu.vocareum.com`, or
the interactive prompt). The host is saved to `vocareum.yaml`, so later
`pull`/`push` runs, including CI, use it automatically.

To point a single run at another host, use `--api-base-url` on `pull`/`push`,
or set `VOCAREUM_API_BASE_URL`. Precedence:
**`--api-base-url` > `VOCAREUM_API_BASE_URL` > `vocareum.yaml` > NA default.**
Overrides must still be HTTPS and allowlisted. If an override differs from the
host in `vocareum.yaml`, vocgit prints a warning naming both hosts.

Wherever it comes from, the base URL must be a plain `https://host[/api/v2]`.
vocgit refuses a URL containing a query (`?`), fragment (`#`), credentials
(`user@`), a backslash or whitespace, even with
`VOCAREUM_ALLOW_CUSTOM_BASE_URL=1`. Error messages show the URL with any such
credentials removed.

The region applies to v2 token auth only. v3 OAuth always targets the NA
`labs.vocareum.com` host; no EU v3 host is supported yet.

`VOCAREUM_ALLOW_CUSTOM_BASE_URL=1` remains an escape hatch for non-Vocareum
hosts (e.g. local testing). It disables the allowlist and sends credentials
to whatever host is configured, so do not use it for EU.

Optional URL overrides for v3 OAuth:

| Variable | Default |
|----------|---------|
| `VOCAREUM_API_V3_BASE_URL` | `https://labs.vocareum.com/api/v3` |
| `VOCAREUM_OAUTH_TOKEN_URL` | `https://labs.vocareum.com/api/v3/oauth/token` |

#### Security guidance

Prefer environment variables or a secrets manager over CLI flags:

- `--client-id` / `--client-secret` CLI flags exist but are **discouraged** — they appear in shell history and process listings.
- **Never** put OAuth credentials in `vocareum.yaml`; the file is committed to Git.

#### Usage examples

```bash
# Opt in per-invocation
vocgit push --auth oauth

# Opt in for the whole shell session
export VOCAREUM_AUTH_MODE=oauth
vocgit pull
vocgit push
```

#### CI / GitHub Actions example

Store credentials as repository secrets (`VOCAREUM_OAUTH_CLIENT_ID`, `VOCAREUM_OAUTH_CLIENT_SECRET`) and pass them as environment variables in your workflow step:

```yaml
- name: Push to Vocareum (v3 OAuth)
  env:
    VOCAREUM_AUTH_MODE: oauth
    VOCAREUM_OAUTH_CLIENT_ID: ${{ secrets.VOCAREUM_OAUTH_CLIENT_ID }}
    VOCAREUM_OAUTH_CLIENT_SECRET: ${{ secrets.VOCAREUM_OAUTH_CLIENT_SECRET }}
  run: vocgit push --non-interactive
```

## Machine-readable output

`pull`, `push`, `status`, `validate` and `fix` accept `--json` (`init` and `new`
are interactive setup commands and do not). stdout carries exactly **one** JSON
document; all human output moves to stderr, so `2>/dev/null` is safe.

```bash
vocgit pull --batch --json 2>/dev/null | jq .result
vocgit --version --json | jq .resolved_from     # which binary am I running?
```

`--json` implies `--non-interactive`: it never prompts.

### Envelope

| field | notes |
|---|---|
| `schema_version` | **string**, versions the envelope (`"1.3"`; `"1.2"` before `symlink_followed` and the `symlink` reason; `"1.1"` before the layout codes and `layout-unverified` were added, `"1.0"` before `exclude_pattern_names_directory`) |
| `command` | `pull` · `push` · `status` · `validate` · `fix`; `null` when the invocation named no command vocgit recognises |
| `generated_at` | ISO-8601 timestamp, always present |
| `result` | `applied` · `partial` · `reported` · `no-op` · `failed` |
| `retryable` | true only for transient API failures |
| `payload` | per-command; carries its own **numeric** `payload_schema_version` |
| `diagnostics` | coded warnings, deduplicated with a `count` |
| `error` | populated when `result` is `failed` or `partial` |

The two version fields are independent, and their types tell them apart: a
string `schema_version` at the top level is the envelope, a number inside
`payload` is that command's own shape.

| command | `payload` contents (`payload_schema_version`) |
|---|---|
| `pull` | `inspection` (orphans, stale entries, drift found) and `applied` (what the run imported, pulled, skipped or refreshed) — `2`. `applied.hashesRefreshed` and `inspection.hashRefresh` list `{ assignmentName, stateKey }` for each stored directory hash a content pull refreshed |
| `push` | `plan` (what was planned) and `applied` (created / updated / failed) — `1` |
| `status` | `scope`, `course`, `auth`, `runtime`, `git`, `last_push`, per-assignment/part/directory content-sync `assignments`, `summary` — `2` |
| `validate` | `strict`, `errors`, `warnings`, `counts` — `1` |
| `fix` | `fixed` (paths created), `remaining` (each with a `reason`: `unfixable`, `declined` or `failed`), `counts` — `1` |

`error` is `{ code, message, retryable }`. For a failed run, `code` is the failure
category that chose the exit code (`internal`, `usage`, `auth`, `transient`,
`findings`, `partial`); a partial push uses `partial_failure` with a counted
summary. `error` is `null` for `applied`, `reported` and `no-op`.

> **Migrating from `status --json` before this release:** the report used to be
> the top-level object with a numeric `schema_version: 1`. It now lives in
> `payload`, versioned by `payload.payload_schema_version: 2`; the top-level
> `schema_version` is the envelope string (`"1.3"` now).

### Exit codes

| code | meaning | what to do |
|---|---|---|
| 0 | success, nothing outstanding | continue |
| 1 | internal error | file a bug |
| 2 | usage or config error | fix the input; do not retry |
| 3 | auth failure | fix credentials |
| 4 | transient API failure | **retry with backoff** |
| 5 | findings outstanding | act on `diagnostics` / the payload |
| 6 | partial success | inspect the per-item failures |

**Findings that were applied are not findings.** `pull --batch --json` that
applies drift exits 0; `pull --non-interactive --json` that reports the same
drift exits 5. The code answers "is anything left for you to do?", which is what
keeps it worth branching on. A stale assignment (in `vocareum.yaml`, gone from
Vocareum) is work left: `pull --batch` skips it by design, so `pull --batch
--json` exits 5 until you resolve it.

**Exit 5 for outstanding findings needs `--json`, except for `validate`.**
Without `--json`, `pull`, `push --dry-run` and `fix` exit 0 when the only thing
left is findings, as they did before 1.5, so existing CI checks keep passing.
`validate` exits 5 for errors in both modes (it exited 1 before). Failures do
not depend on `--json`: an incomplete pull, a fix that could not create a
folder, or a push with failed items exits 6 either way.

A failure still prints an envelope. A non-zero exit with empty stdout would tell
a caller nothing, so `result: "failed"` plus a structured `error` is written even
when the run dies early.

Malformed invocations exit 2, never 0 or 1:

- **An unknown option** (`vocgit validate --bogus`) exits 2, and under `--json`
  writes a failure envelope for the command it was aimed at.
- **An unknown command** (`vocgit pus --json`, a typo for `push`) exits 2 rather
  than falling through to the default `status` command — which used to print a
  status report and exit 0, telling automation a push succeeded when nothing was
  pushed. Under `--json` the envelope's `command` is `status`, because `command`
  is a closed set and the typo names no real command.

Per command, the codes you can expect:

- `validate` — 0 when clean; 5 when there are errors, or warnings under `--strict`.
  Warnings alone still produce `result: "reported"` with exit 0.
- `fix --json` — 0 when everything was fixed (or there was nothing to fix); 5
  when items remain `unfixable` or `declined`; 6 when creating a folder failed.
  Without `--json`, `fix` currently exits 0 in all three cases.
- `pull` — 0 when nothing is left outstanding; 5 when findings were reported but
  not applied (for example under `--non-interactive`, or stale entries that
  `--batch` skips by design).
- `push` — 0 on success; 6 when some items failed, including a part-settings
  update rejected at every fallback level and, with `--sync-deletes`, a deletion
  the API refused.

### Diagnostics

`diagnostics[]` entries carry a stable `code` — branch on that, never on
`message`, which is free to be reworded. Identical `(code, data)` pairs collapse
into one entry with a `count`.

Codes are additive within a major `schema_version`; **removing one, or changing
its severity, is a major bump**. Treat an unknown `code`, `result` or `command`
as "not success" rather than crashing.

Severity never sets the exit code. A `warn` diagnostic is visible without being
fatal — Elite courses legitimately declare a `docs` directory that cannot exist
there, so `directory_unreachable` fires on nearly every Elite pull and must not
fail it.

Each code has one declared severity, and a build-time check fails if any emit
site disagrees with it:

| code | severity | meaning |
|---|---|---|
| `directory_unreachable` | warn | a declared directory does not exist remotely (expected for `docs` on Elite) |
| `download_truncated` | warn | remote nesting exceeded the download depth limit; files below it were not downloaded |
| `download_failed` | warn | a remote file could not be downloaded |
| `upload_incomplete` | error | not every file in a directory upload landed |
| `delete_sync_failed` | warn | `--sync-deletes` asked for a deletion the API refused; the file is still there |
| `part_settings_fallback` | warn | part settings were written with some fields dropped (a safer payload) |
| `part_settings_rejected` | error | every fallback level was rejected; no part settings were written |
| `unknown_settings` | warn | Vocareum returned settings fields vocgit does not model (kept in `_unknown_settings`) |
| `symlink_followed` | warn | push will upload a copy of what a symlink points to, not the link; from `status --json`, a link a push would follow if the directory is pushed (status uploads nothing); see "Push and symlinks" |
| `symlink_skipped` | warn | pull skipped a file because its local path is a symlink or would land outside the part, or (reason `hidden_target`) because writing it would go through a link into a dot-named path |
| `insecure_base_url` | warn | a non-standard or non-HTTPS API base URL is in use |
| `auto_commit_failed` | warn | `--auto-commit` could not commit `vocareum.yaml` |
| `rubric_read_failed` | error | rubrics could not be read |
| `rubric_write_forbidden` | error | the token lacks permission to write rubrics; rubric sync stopped |
| `rubric_write_skipped` | warn | rubrics were not written for a part whose assignment has no id yet |

Pull and push also report these, with structured `data`:

| Code | Severity | `data` | Meaning |
|------|----------|--------|---------|
| `zip_not_used` | warn | `part_id`, `directory`, `reason`, `quarantined` | A directory was pulled file by file although zip is on. `quarantined` is true when this rejection stopped zip for the rest of the part |
| `directory_blocked` | error | `part_id`, `directory`, `reason` (and `detail` for `symlink`, and `"content-changed"` for a `changed-since-plan` caused by edited files) | Push refused to upload a directory. `part_id` is `null` for a part not yet created |
| `layout_unproven` | warn | `parts` (each `{ path, reason }`) | vocgit could not list a part's workspace root, so it guessed that part's API paths from its labtype. Emitted once per run |
| `directory_outside_layout` | warn | `path`, `directory`, `architecture` | Pull: Vocareum reports a configured directory absent, and the part's own layout does not have it (for example `docs` on an Elite part). The directory was not read |
| `exclude_pattern_names_directory` | warn | `pattern`, `directory`, `suggestion` | An `exclude_patterns` entry starts with, or is, a synced directory name. `suggestion` is the pattern to write instead, or `null` when the entry is only the directory name |

`directory_blocked` reasons: `incomplete-pull` (the last pull could not download every file, so uploading would delete them on Vocareum), `container-asnlib` (see "Push and `asnlib`") and `layout-unverified` (the directory's stored hash could not be shown to describe Vocareum's copy; see "Layout check after upgrading"), `hidden-files` (Vocareum holds dot-named files the upload would delete) and `hidden-check-incomplete` (the check for them could not finish); see "Push and dot-named files". `symlink` (a link in the directory is refused; see "Push and symlinks"; `detail` is `<case>: <link path>`). `changed-since-plan` (files changed after the plan was shown; push again).

`zip_not_used` reasons:

| Reason | Meaning |
|--------|---------|
| `listing_failed` | The directory listing failed |
| `listing_over_budget` | The listing is larger than the file budget |
| `listed_size_over_limit` | A listed file is over the per-file size limit |
| `start_failed` | The zip request was refused or failed |
| `poll_failed` | Checking on the zip job failed |
| `deadline` | The zip took longer than `VOCAREUM_ZIP_TIMEOUT_MS` |
| `url_rejected` | The download address was not a plain `https:` address |
| `clock_uncertain` | The server clock could not be trusted (slow answer or cached) |
| `object_stale` | The zip file was left over from an earlier job |
| `object_window` | The zip file was written outside the expected time window |
| `object_headers` | The zip file's headers were missing or unusable |
| `object_changed` | The zip file changed while it was being read |
| `object_download_failed` | Downloading the zip file failed or the size was wrong |
| `object_settle_changed` | The zip file changed during the final check |
| `zip_invalid` | The zip could not be read or had an unsafe entry |
| `zip_over_budget` | The zip is over the size or entry limits |
| `cycle_pattern` | A directory path looks like a link cycle |
| `name_mismatch` | A file in the zip is not in the directory listing |
| `budget` | The files would exceed the remaining count or byte budget |
| `quarantined` | An earlier directory of this part was rejected, so no zip is tried |

In the `push` `--json` plan, `blockedDirectories` is a list of `{ dir, reason }` objects.

### Push and `asnlib`

Push does not upload `asnlib` unless the course root is positively Elite (it lists exactly `resource` and `work`). On a Container course, `asnlib` holds aliases of `docs` and `data`, and an upload could replace them. The refusal looks like this:

> Not pushing `<dir>`: this is a Container course, where `asnlib` holds aliases of `docs` and `data`. Uploading it could replace those aliases on Vocareum. vocgit refuses it until this is verified.

If vocgit cannot tell, it refuses too, and says what it saw (for example, a failed root listing or an unrecognised root). After a failed root listing, the message names the part whose root it listed (the first configured part, when the assignment is new), says `asnlib` was refused this time, and says the next push checks again. If that part no longer exists on Vocareum, fix or remove it in `vocareum.yaml`. An unrecognised root is refused on every push until vocgit recognises it, and the message asks you to report that root listing. For the first assignment of a new repo, no part exists yet to check. The message says the next push checks the new part. Then `asnlib` is uploaded only if the course is Elite.

- When push updates an assignment, a refused `asnlib` is marked `push-incomplete` and planned again on the next push only when vocgit's recorded hash for it is trusted: written by a push, or by a complete zip read through the part's known layout. When push creates an assignment, a refused `asnlib` with any recorded value except `incomplete-pull` is marked, because the new assignment holds the template's copy. An `asnlib` vocgit has never recorded stays unrecorded, and the guard decides again on the next push. `asnlib/publicdata` is a Vocareum-managed link and is not treated as a pull failure. The run reports `partial` and exits 6.
- The plan summary always lists blocked directories with their reason, including a directory blocked by an incomplete pull.
- `vocgit status` does not run this check, and still shows a changed `asnlib` as needing publish.
- The copy Vocareum makes from a template when you create an assignment is not refused.

### Layout check after upgrading

Which API paths a part uses (`/resource/<dir>` or `/voc/<dir>`) follows the
part's own workspace, not its labtype. When `vocareum.architecture` is not set,
vocgit lists each part's workspace root and uses what it finds. If it cannot
list that root it falls back to a guess from the labtype and warns
(`layout_unproven`). Setting `vocareum.architecture` forces one architecture for
every part.

Older versions could store a hash for a directory they had read through the wrong
path. Before a push replaces a directory (its first upload chunk clears it), vocgit
now checks that the directory's stored hash is known to describe what Vocareum holds.
A hash written by a push of this version is trusted, and so is one written by a
pull that read the directory through the part's known layout as a complete zip
download, with no `exclude_patterns` and no file fetched one by one, and found
it matching the local copy. Every other hash is checked on the first push that would
upload the directory, against Vocareum's copy, read as a zip download (this check
does not depend on `VOCAREUM_PULL_ZIP`). If the copies match, the push
continues and the directory is trusted from then on. If they do not match, or
the check cannot run, vocgit refuses that directory (`directory_blocked`, reason
`layout-unverified`) and the run reports `partial` (exit 6); other directories
still go. History entries record where each directory's hash came from in
`content_source`. After an upload, the stored hash is the hash of the files
actually sent; after a push that found nothing to send (an empty directory, or
only excluded files), it is the hash of the local directory and the source is
cleared, so the directory is checked again before its next upload.

What to do with a refused directory:

- **"Vocareum's copy does not match"**, or a `push-incomplete` from an older
  version with nothing to compare against: run
  `vocgit pull --content --assignment <name>` and review what it changes
  (interactive, or `--batch` in CI as before). The pull records Vocareum's copy.
  If that read came wholly from the zip (no file fetched one by one), no
  `exclude_patterns` are set, and the pull either changed the directory's
  stored hash or found the directory equal to Vocareum's copy with nothing
  skipped, the directory is trusted afterwards; otherwise the next push checks
  it again. When the hash did not change, the pull still records the source:
  it reports `applied`, rewrites `vocareum.yaml` and counts the directory under
  `Hashes refreshed:`. That also clears a refusal caused only by a limit of the
  check (below). A pull whose read was not wholly from the zip records nothing
  for an unchanged directory, so such a refusal stays: use the last step. If you changed
  files on both sides, copy your local changes aside, pull, put them back, then
  push.
- **A directory Vocareum does not have** (typically `docs`, `data` or `private`
  on a part whose workspace has none of them, for example in an Elite course):
  pull cannot read it, reports `directory_outside_layout`, and the run is
  partial. Remove the name from that part's `directories` in `vocareum.yaml`.
  Nothing is uploaded or deleted for it.
- **"Could not read Vocareum's copy as a zip"**: retry later; a refusal caused
  by a limit of the check can clear once another directory has uploaded. If it
  keeps failing, compare the local directory with the part's files as Vocareum's
  **web interface** shows them, not with a file-by-file pull, which can read a
  stale copy. Only then assert the local copy by setting
  `content_source["<key>"]: push` in the newest `publish_history` entry of
  `vocareum.yaml` (the key is in the refusal message). The next push of a change
  to that directory uploads it with `reset: 1`, deleting whatever else is there.

Pull also changed. A directory the API reports as absent is read as empty only
when the part's layout is proven and the directory belongs to it. Otherwise it
is **unread**: nothing local is deleted, no hash is stored, and the run reports
`partial` (exit 6). With `vocareum.architecture` set, every absent directory is
unread, so a pull that older versions reported as success can now report
`partial`. An empty directory that Vocareum lists successfully is still empty.

Known limits of the check:

- The check can refuse a directory whose bytes match. Examples: two directories
  of one part whose zip archives are identical (the second is refused until the
  first has uploaded), a path nested deeper than the download limit (10), a
  directory over the download budgets (5000 files, 100 MiB per file, 500 MiB
  total), a remote symlink stored as a link, or a remote file Vocareum serves
  as empty. These refuse safely; use the steps above.
- A remote change made between planning and upload (for example while the
  confirmation prompt is open) is not seen.
- `vocgit status` does not list workspace roots, so it cannot tell whether a
  push will upload or refuse a directory.
- A wrong `vocareum.architecture` whose wrong path happens to list successfully
  is believed. Prefer leaving it unset.
- The layout is proven from the names in the part's workspace root. If a part's
  root lists one layout while its files live under the other prefix, a
  directory the API reports as absent is read as empty: pull removes the local
  copy and a later push can replace Vocareum's copy. No such part has been seen;
  set `vocareum.architecture` if you find one.

### Which build am I running?

```bash
vocgit --version --json
```

Reports the version, the **resolved binary path** (a global npm install and a
local `dist/` build are otherwise indistinguishable), git provenance, and a
capability list you can assert against instead of parsing a version number.
Provenance degrades to `"unavailable"` rather than failing when the build stamp
is absent.

```json
{
  "version": "1.4.0",
  "git_sha": "06f6ba0…",
  "dirty": false,
  "built_at": "2026-11-11T…Z",
  "provenance": "stamped",
  "resolved_from": "/usr/local/lib/node_modules/vocareum-publisher/dist/index.js",
  "capabilities": ["output.json", "exit-codes.v1", "diagnostics.v1", "pull.rubrics",
                   "pull.elite-resource-paths", "push.rubrics", "upload.chunked"]
}
```

`--version --json` is a plain object, not the command envelope. There is no
"published to npm" field: that would need a network call, and every field here is
verifiable offline.

## Environment Variables

| Variable | Description |
|----------|-------------|
| `VOCAREUM_API_KEY` | v2 Personal Access Token (default auth mode) |
| `VOCAREUM_API_TOKEN` | Alias for `VOCAREUM_API_KEY` |
| `VOCAREUM_AUTH_MODE` | Auth mode: `token` (default) or `oauth` |
| `VOCAREUM_API_BASE_URL` | v2 API host for token auth, e.g. `https://api.eu.vocareum.com`. Overrides `vocareum.yaml` `api_base_url`; `--api-base-url` overrides it. Must be allowlisted |
| `VOCAREUM_OAUTH_CLIENT_ID` | v3 OAuth client ID (required when `VOCAREUM_AUTH_MODE=oauth`) |
| `VOCAREUM_OAUTH_CLIENT_SECRET` | v3 OAuth client secret (required when `VOCAREUM_AUTH_MODE=oauth`) |
| `VOCAREUM_API_V3_BASE_URL` | Override the v3 API base URL (default: `https://labs.vocareum.com/api/v3`) |
| `VOCAREUM_OAUTH_TOKEN_URL` | Override the v3 token endpoint URL (default: `https://labs.vocareum.com/api/v3/oauth/token`) |
| `VOCAREUM_MAX_CONCURRENCY` | Override `vocareum.throttle.max_concurrency` (1–5) |
| `VOCAREUM_MIN_REQUEST_INTERVAL_MS` | Override `vocareum.throttle.min_interval_ms` (0–60000 ms) |
| `VOCAREUM_THROTTLE_JITTER` | Override `vocareum.throttle.jitter` (`true` / `false`) |
| `VOCAREUM_MAX_DOWNLOAD_FILES` | Per-part file-count cap for pull downloads (default: 5000, range: 1–1000000) |
| `VOCAREUM_MAX_UPLOAD_CHUNK_BYTES` | Upload chunk size in bytes (default: 33554432, range: 1024–67108864) |
| `VOCAREUM_PULL_ZIP` | Download pulled directories as one zip (default: on). `0`, `false`, `off` or `no` turns it off |
| `VOCAREUM_ZIP_TIMEOUT_MS` | Time limit for one directory's zip (default: 600000, range: 1000–3600000) |
| `VOCAREUM_LOG_LEVEL` | Log level: ERROR, WARN, INFO, DEBUG, TRACE |

## License

MIT License - see [LICENSE](LICENSE) for details.

## Links

- [Documentation](docs/)
- [Examples](examples/)
- [Vocareum API](https://documenter.getpostman.com/view/6736336/S11Exg4b)
- [Issues](https://github.com/ddlin/vocareum-publisher/issues)
