# ASUR press release dates

Reads the client's Dropbox handover of ASUR press releases and works out the publication
date of each one. Produces a single CSV.

**This is a dry run only.** The script reads Dropbox and writes one CSV. It never touches
the CMS, never writes to any repo, and never modifies anything in Dropbox.

## Requirements

- **Node 20 or newer.** The script checks this on startup and tells you if it isn't met.
- Network access to Dropbox.

## Run it

```bash
# 1. install the one dependency (first time only)
npm install

# 2a. quick check — 40 files spread across the archive, finishes in about a minute
node press-release-dates.js --limit 40

# 2b. or the full run — every file in the archive
node press-release-dates.js
```

Both are dry runs. There is no other mode: the script cannot write to the CMS or to
Dropbox.

Or via npm:

```bash
npm run dry-run        # 40-file sample
npm run dry-run:all    # everything
```

**First run takes a few minutes** — it walks all 626 Dropbox folders to build the file list,
then downloads the PDFs it needs to read. Both are cached in `.cache/`, so every later run
starts in seconds.

## What you get

Counts and a full worklist printed to the terminal, plus `press_release_dates.csv`:

| Column | Meaning |
|---|---|
| `no.` | row number |
| `filename` | the PDF's filename |
| `year`, `month`, `date` | the publication date, split into three columns |
| `status` | blank = confirmed; `HUMAN REVIEW NEEDED` = a person must check or supply the date |
| `reason` | why the row needs attention |
| `location` | the Dropbox folder the file sits in |

Filter on `status` to get the review queue. The terminal also prints the counts and lists
every file needing attention, with its location and reason.

## How the date is decided

1. **Filename already has year + month + day** → taken as-is, the PDF is not opened.
2. **Otherwise the PDF is read**, and the dateline printed on page 1 is the date —
   e.g. `Ciudad de México a 8 de marzo de 2018` or `Mexico City, January 7, 2008`.
3. **No date printed in the document** → `year`, `month` and `date` are left **empty** and
   the row is flagged `HUMAN REVIEW NEEDED`. The `reason` column records what the filename
   and folder do say, e.g. `filename/folder says 2003-04`, as a starting point.

**No date is ever invented.** A day is never defaulted to the 1st and a month is never
guessed from the folder. If the document does not print a publication date — or prints
several dates with no dateline, as the *convocatoria* notices do — the row stays blank for a
person to fill in. A guessed date written into the CSV is indistinguishable from a real one,
which is the failure this avoids.

The PDF's *creation timestamp* is deliberately not used. In this archive it is often a later
re-export, and once written into the CSV it would be indistinguishable from a real date.

### Why the filename alone is not enough

The year/month in a filename or folder path is the **reporting period**, not the publication
date. `Trafico-Pasajeros-Oct-22.pdf` sits in `/2022/10/` but was published 7 November 2022;
the notice for the April 2018 shareholders' meeting sits in `/2018/4/` but was published
8 March 2018. Only about a fifth of filenames carry a real day, so for the rest the
document text is the only source.

## Options

| Flag | Effect |
|---|---|
| `--limit N` | process N files, spread evenly across the archive |
| `--batch N` | files per batch (default 100) — each batch is a checkpoint |
| `--workers N` | concurrent downloads (default 12) |
| `--out FILE` | CSV path (default `press_release_dates.csv`) |
| `--refresh` | re-crawl Dropbox for the file list |
| `--no-resume` | ignore the checkpoint and start clean |
| `--help` | usage |

Runs resume by default: an interrupted run picks up where it stopped rather than
re-downloading. Delete `.cache/progress.json` or pass `--no-resume` to start over.

If downloads start failing with HTTP 4xx, the Dropbox preview links in the cached inventory
have expired — re-run with `--refresh`. Already-downloaded PDFs are unaffected.

## Notes

- `.cache/` holds the downloaded PDFs and the inventory. It is gitignored and safe to
  delete; it will be rebuilt.
- `package-lock.json` is gitignored, so `npm install` resolves `unpdf` fresh. PDF text
  extraction is the core of this tool, so if results ever differ between machines, check
  that everyone is on the same `unpdf` version first.
- Dropbox folder listing uses the same endpoint the Dropbox web UI calls. It is undocumented
  and not suitable for a production import — for that, use app-authenticated
  `files/list_folder` with the `shared_link` parameter. It is used here for a one-off
  read-only inventory of a link the client gave us.
