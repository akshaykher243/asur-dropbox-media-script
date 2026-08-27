#!/usr/bin/env node
/**
 * Extract the publication date of every ASUR press release in the client Dropbox handover.
 *
 * DRY RUN ONLY. This script reads Dropbox and writes one CSV. It never touches the CMS,
 * never writes to the repo, and never modifies anything in Dropbox.
 *
 *     npm install
 *     node press-release-dates.js --limit 40     # quick check
 *     node press-release-dates.js                # full run, all 905 files
 *
 * Output CSV columns:  no., filename, year, month, date
 *
 * Why the date comes from the PDF text and not the filename
 * ---------------------------------------------------------
 * The year/month in the Dropbox folder path and in the filename is the *reporting period*,
 * not the publication date. Traffic for October 2022 lives in /2022/10/ but was published
 * 7 November 2022; the notice for the April 2018 shareholders' meeting lives in /2018/4/ but
 * was published 8 March 2018. Dating these files from their names is systematically about a
 * month wrong, and the result looks correct. So the dateline printed on page 1 of the PDF is
 * the primary source, and the filename is only a fallback.
 *
 * Note on Dropbox access: folder listing uses the same endpoint the Dropbox web UI itself
 * calls. That is undocumented and is not appropriate for a production import — for that, use
 * app-authenticated files/list_folder with the shared_link parameter. It is used here for a
 * one-off read-only inventory of a link the client gave us.
 */

import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { extractText, getDocumentProxy } from "unpdf";

// pdf.js logs a font warning per glyph table it cannot parse — hundreds of lines per run,
// none of them actionable, and they bury the batch progress. Real failures still surface:
// resolve() catches parse errors per file and records them in the row's note.
console.warn = () => {};

// ---------------------------------------------------------------- Dropbox link

const LINK_KEY = "z8tvwerf8x9adgg9y1qyx";
const RLKEY = "rdma4t5e4vv5ucna93do43p0i";
const ROOT_HASH = "AG9zAX4-rrCOOzabDPu9dlw";
const SUBTREE = "/Press Releases";

const ROOT_URL = `https://www.dropbox.com/scl/fo/${LINK_KEY}/${ROOT_HASH}?rlkey=${RLKEY}&dl=0`;
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/126.0 Safari/537.36";

const jar = new Map();
let csrfToken = null;

// The listing endpoint throttles well below the download endpoint, so it gets its own
// (lower) concurrency and a longer retry ladder.
const RETRIES = 7;
const CRAWL_WIDTH = 4;

function cookieHeader() {
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

function storeCookies(response) {
  const raw = response.headers.getSetCookie?.() ?? [];
  for (const cookie of raw) {
    const pair = cookie.split(";")[0];
    const eq = pair.indexOf("=");
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
}

/** Prime the cookie jar and capture the CSRF token the listing endpoint requires. */
async function connect() {
  const response = await fetch(ROOT_URL, { headers: { "User-Agent": UA } });
  storeCookies(response);
  await response.arrayBuffer();
  csrfToken = jar.get("t");
  if (!csrfToken)
    throw new Error(
      "Dropbox did not return a CSRF cookie — the link may have expired",
    );
}

async function listDir(subPath, secureHash) {
  const body = new URLSearchParams({
    t: csrfToken,
    is_xhr: "true",
    link_type: "c",
    link_key: LINK_KEY,
    secure_hash: secureHash,
    sub_path: subPath,
    rlkey: RLKEY,
  });

  for (let attempt = 0; attempt < RETRIES; attempt++) {
    try {
      const response = await fetch(
        "https://www.dropbox.com/list_shared_link_folder_entries",
        {
          method: "POST",
          body,
          headers: {
            "User-Agent": UA,
            "X-Requested-With": "XMLHttpRequest",
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            Referer: ROOT_URL,
            Cookie: cookieHeader(),
          },
        },
      );
      if (response.status === 429 || response.status === 503) {
        // Dropbox throttles the listing endpoint. Honour Retry-After when it sends one,
        // otherwise back off exponentially — a crawl that dies at folder 225 of 626 is
        // worse than one that takes longer.
        const wait =
          Number(response.headers.get("retry-after")) * 1000 ||
          3000 * 2 ** attempt;
        await new Promise((r) => setTimeout(r, wait));
        continue;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      if (attempt === RETRIES - 1) throw error;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
}

async function download(url) {
  const response = await fetch(url, {
    headers: { "User-Agent": UA, Referer: ROOT_URL, Cookie: cookieHeader() },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Walk `subtree` depth-first and return every PDF as { path, filename, url }. */
async function crawl(subtree, width) {
  let subPath = "";
  let hash = ROOT_HASH;
  for (const part of subtree.split("/").filter(Boolean)) {
    const listing = await listDir(subPath, hash);
    subPath = `${subPath}/${part}`;
    hash = listing.share_tokens.find(
      (t) => (t.subPath ?? "") === subPath,
    ).secureHash;
  }

  // Fan out across the folder queue. Sequentially this walk is ~626 round trips at ~3s
  // each — half an hour before a single PDF is read. The queue grows as folders are
  // discovered, so `width` is a hard cap rather than a fixed worker count.
  const files = [];
  const nonPdf = [];
  const extensions = new Map();
  const queue = [[subPath, hash]];
  let scanned = 0;
  let active = 0;

  await new Promise((done, fail) => {
    const drain = () => {
      if (!queue.length && active === 0) return done();

      while (queue.length && active < width) {
        const [path, secureHash] = queue.shift();
        active++;

        listDir(path, secureHash)
          .then((listing) => {
            const hashes = new Map(
              (listing.share_tokens ?? []).map((t) => [
                t.subPath ?? "",
                t.secureHash,
              ]),
            );
            for (const entry of listing.entries ?? []) {
              const child = `${path}/${entry.filename}`;
              if (entry.is_dir) {
                if (hashes.has(child)) queue.push([child, hashes.get(child)]);
                continue;
              }
              // Record EVERY file, not just PDFs. Filtering here would make a folder
              // containing images or video look identical to one that does not.
              const ext = (entry.filename.match(/\.[^.]+$/)?.[0] ?? "(none)").toLowerCase();
              extensions.set(ext, (extensions.get(ext) ?? 0) + 1);
              if (ext === ".pdf") {
                const url = entry.preview?.preview_url;
                if (url) files.push({ path: child, filename: entry.filename, url });
                else nonPdf.push({ path: child, reason: "pdf with no preview url" });
              } else {
                nonPdf.push({ path: child, reason: `not a pdf (${ext})` });
              }
            }
            scanned++;
            if (scanned % 25 === 0)
              console.log(
                `  scanned ${scanned} folders, ${files.length} PDFs so far`,
              );
          })
          .catch(fail)
          .finally(() => {
            active--;
            drain();
          });
      }
    };
    drain();
  });

  console.log(`  scanned ${scanned} folders, ${files.length} PDFs`);
  files.sort((a, b) => a.path.localeCompare(b.path));

  // Prove the "PDFs only" assumption instead of asserting it. Anything that is not a PDF
  // is named here, so a stray image or video cannot pass unnoticed.
  const total = [...extensions.values()].reduce((a, b) => a + b, 0);
  console.log("");
  console.log(`  FILE TYPES under ${subtree} — ${total} files total`);
  for (const [ext, n] of [...extensions].sort((a, b) => b[1] - a[1])) {
    const flag = ext === ".pdf" ? "" : "   <-- NOT A PDF";
    console.log(`    ${ext.padEnd(10)} ${String(n).padStart(5)}  ${((100 * n) / total).toFixed(1).padStart(5)}%${flag}`);
  }
  if (nonPdf.length) {
    console.log("");
    console.log(`  ${nonPdf.length} file(s) are NOT importable PDFs:`);
    for (const f of nonPdf.slice(0, 40)) console.log(`    ${f.reason}  ${f.path}`);
    if (nonPdf.length > 40) console.log(`    … and ${nonPdf.length - 40} more`);
  } else {
    console.log("");
    console.log(`  CONFIRMED: every file under ${subtree} is a PDF. No images, audio,`);
    console.log("  video, Office documents or anything else.");
  }
  console.log("");

  return files;
}

// ------------------------------------------------------------ date extraction

const MONTHS = {
  enero: 1,
  ene: 1,
  january: 1,
  jan: 1,
  febrero: 2,
  feb: 2,
  february: 2,
  marzo: 3,
  mar: 3,
  march: 3,
  abril: 4,
  abr: 4,
  april: 4,
  apr: 4,
  mayo: 5,
  may: 5,
  junio: 6,
  jun: 6,
  june: 6,
  julio: 7,
  jul: 7,
  july: 7,
  agosto: 8,
  ago: 8,
  august: 8,
  aug: 8,
  septiembre: 9,
  setiembre: 9,
  sept: 9,
  sep: 9,
  set: 9,
  september: 9,
  octubre: 10,
  oct: 10,
  october: 10,
  noviembre: 11,
  nov: 11,
  november: 11,
  diciembre: 12,
  dic: 12,
  december: 12,
  dec: 12,
};
const MONTH_RE = Object.keys(MONTHS)
  .sort((a, b) => b.length - a.length)
  .join("|");

// The dateline always follows a city. Anchoring on the city is what stops the extractor
// grabbing a meeting date, a conference-call date or a reporting-period reference.
// "Ciudad de México", "Mexico City", and every punctuation of the old federal-district
// form the archive uses across 25 years: "México D.F.", "México, D. F.", "Mexico D.F".
const CITY = String.raw`(?:ciudad\s+de\s+mexico|mexico\s*,?\s*d\s*\.?\s*f\s*\.?|mexico\s+city)`;

// "8 de marzo de 2018", "7 de Abril 2005"
const DATELINE_DMY = new RegExp(
  // day, then "de", then month, then optional "de", then year. The day may carry an
  // ordinal marker or a stray comma: "21, de Septiembre de 2006".
  `${CITY}[\\s,.:;\\-]*(?:a\\s+)?(\\d{1,2})\\s*(?:o|º|ro|er)?\\s*,?\\s*de\\s+(${MONTH_RE})\\.?\\s*(?:de\\s+)?(\\d{4})`,
  "i",
);
// "August 2, 2010", "Agosto 21, 2007"
const DATELINE_MDY = new RegExp(
  // month, then day (which may be an ordinal: "December 6th, 2004"), then year.
  `${CITY}[\\s,.:;\\-]*(?:a\\s+)?(${MONTH_RE})\\.?\\s+(\\d{1,2})\\s*(?:st|nd|rd|th)?\\s*,?\\s*(\\d{4})`,
  "i",
);

// Older bulletins head the page with "BOLETIN DE PRENSA" and a date instead of a
// city-anchored dateline. That date IS the publication date, so it is safe to read.
const BULLETIN = new RegExp(
  `bolet[ii]n\\s+de\\s+prensa[\\s,.:;\\-]*(\\d{1,2})\\s*,?\\s*de\\s+(${MONTH_RE})\\.?\\s*(?:del?\\s+)?(\\d{4})`,
  "i",
);

const stripAccents = (text) =>
  text.normalize("NFD").replace(/\p{Diacritic}/gu, "");

/** pdf.js can emit ragged spacing, so collapse whitespace before matching. */
const normalise = (text) => stripAccents(text).replace(/\s+/g, " ");

function dateFromText(text) {
  const flat = normalise(text);
  for (const [pattern, order] of [
    [DATELINE_DMY, "dmy"],
    [DATELINE_MDY, "mdy"],
    [BULLETIN, "dmy"],
  ]) {
    const m = flat.match(pattern);
    if (!m) continue;
    const [year, month, day] =
      order === "dmy"
        ? [Number(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1])]
        : [Number(m[3]), MONTHS[m[1].toLowerCase()], Number(m[2])];
    if (year >= 1990 && year <= 2030 && day >= 1 && day <= 31)
      return { year, month, day };
  }
  return null;
}

/** Trailing YY-MM-DD. Verified as year-month-day, not day-month-year. */
function dateFromFilename(name) {
  // "INIF 17" is an accounting standard, not a date. A greedy leftmost match on
  // ...INIF-17-10-08-02.pdf yields 2017 instead of the real 2010.
  const base = stripAccents(name.replace(/\.pdf$/i, "")).replace(
    /INIF[\s\-]*\d+/gi,
    " ",
  );
  let best = null;
  for (const m of base.matchAll(
    /(?<!\d)(\d{2})[\-. _](\d{1,2})[\-. _](\d{1,2})(?!\d)/g,
  )) {
    const [yy, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      best = { year: yy < 90 ? 2000 + yy : 1900 + yy, month, day };
    }
  }
  return best;
}

/**
 * How much of the date the filename itself gives away.
 *
 * This is the number that decides how much work the PDF text has to do: anything short of
 * "full" means the day does not exist in the name and can only come from inside the document.
 */
function filenamePrecision(name) {
  if (dateFromFilename(name)) return "full";
  const base = stripAccents(name.replace(/\.pdf$/i, ""));
  const monthWord = new RegExp(`(?:^|[^a-z])(${MONTH_RE})[^a-z]`, "i");
  const hasYear = /(?:^|\D)(19|20)\d{2}(?:\D|$)/.test(base) || /\D\d{2}\D*$/.test(base);
  const hasMonth = monthWord.test(base) || /(?:^|\D)(19|20)\d{2}[-. _]\d{1,2}(?:\D|$)/.test(base);
  if (hasMonth && hasYear) return "month";
  if (hasYear) return "year";
  return "none";
}

/**
 * Month + year from the filename, with the day defaulted to the 1st.
 *
 * Last-resort only. This is the *reporting period*, not the publication date (see the file
 * header), so the day is a placeholder and the month may be out by one. Rows built this way
 * are marked approximate so nobody mistakes them for a date read off the document.
 */
function dateFromFilenameMonth(name) {
  const base = stripAccents(name.replace(/\.pdf$/i, ""));
  const yearOf = (raw) => (raw.length === 2 ? (+raw < 90 ? 2000 + +raw : 1900 + +raw) : +raw);

  // "TP 2001-11", "2014-03"
  let m = base.match(/(?:^|\D)((?:19|20)\d{2})[-. _](\d{1,2})(?:\D|$)/);
  if (m && +m[2] >= 1 && +m[2] <= 12) {
    return { year: +m[1], month: +m[2], day: 1, approximate: true };
  }
  // "agosto 2006", "January 2026"
  m = base.match(new RegExp(`(${MONTH_RE})[^0-9a-z]{0,3}((?:19|20)\\d{2})`, "i"));
  if (m) {
    return { year: +m[2], month: MONTHS[m[1].toLowerCase()], day: 1, approximate: true };
  }
  // "Abr-18", "Mar-14" — hyphen-joined two digits after a month word is the year, which
  // §4.2 of the research confirmed against the folder paths. A *space*-separated number is
  // a day and is handled by dateFromFilenameDayMonth instead.
  m = base.match(new RegExp(`(${MONTH_RE})[-._](\\d{2})(?:\\D|$)`, "i"));
  if (m) {
    return { year: yearOf(m[2]), month: MONTHS[m[1].toLowerCase()], day: 1, approximate: true };
  }
  // A filename with a year but no month is deliberately NOT handled here. Defaulting its
  // month to January would discard the month the folder path already gives us, so the
  // cascade falls through to dateFromFolder instead — see resolve().
  return null;
}

/**
 * Day + month from the filename, taking the year from the folder when the name omits it.
 *
 * A bare number next to a month word is a day: "June 29 Bolsa Release.pdf" is the 29th of
 * June, not the year 2029. When the filename carries no year, the folder supplies it — but
 * only if the filename month matches the folder month, which keeps us from pinning a date
 * to the wrong year. This yields a genuine day, so the result is not marked approximate.
 */
function dateFromFilenameDayMonth(name, path) {
  const base = stripAccents(name.replace(/\.pdf$/i, ""));
  const period = folderPeriod(path);

  // "24oct05", "7sept04", "28 abril 2005" — day, month, then an explicit year
  let m = base.match(
    new RegExp(`(?<!\\d)(\\d{1,2})[\\s.\\-_]*(${MONTH_RE})\\.?[\\s.\\-_]*((?:19|20)?\\d{2})(?!\\d)`, "i"),
  );
  if (m) {
    const day = +m[1];
    const month = MONTHS[m[2].toLowerCase()];
    const raw = m[3];
    const year = raw.length === 4 ? +raw : +raw < 90 ? 2000 + +raw : 1900 + +raw;
    if (day >= 1 && day <= 31 && year >= 1990 && year <= 2030) {
      return { year, month, day, yearFromName: true };
    }
  }

  // "June 29", "29 June" with no year in the name — borrow the year from the folder
  if (!period.year || !period.month) return null;
  for (const re of [
    new RegExp(`(${MONTH_RE})\\.?\\s+(\\d{1,2})(?!\\d)`, "i"),
    new RegExp(`(?<!\\d)(\\d{1,2})\\s+(${MONTH_RE})(?!a-z)`, "i"),
  ]) {
    const hit = base.match(re);
    if (!hit) continue;
    const monthFirst = MONTHS[hit[1].toLowerCase()] !== undefined;
    const month = MONTHS[(monthFirst ? hit[1] : hit[2]).toLowerCase()];
    const day = +(monthFirst ? hit[2] : hit[1]);
    if (month === period.month && day >= 1 && day <= 31) {
      return { year: period.year, month, day };
    }
  }
  return null;
}

/** Year + month from the folder path, day defaulted to the 1st. Same caveats as above. */
function dateFromFolder(path) {
  const { year, month } = folderPeriod(path);
  if (!year) return null;
  return {
    year,
    month: month ?? 1,
    day: 1,
    approximate: true,
    yearOnly: month == null,
  };
}

/** The Dropbox folder a file sits in, for the review worklists. */
const folderOf = (path) => (path ?? "").split("/").slice(0, -1).join("/") || "/";

/** The /YYYY/M/ in the path — the reporting period, used only to sanity-check. */
function folderPeriod(path) {
  const m = path.match(/\/(19|20)(\d{2})(?:\/(\d{1,2}))?\//);
  if (!m) return {};
  return { year: Number(m[1] + m[2]), month: m[3] ? Number(m[3]) : null };
}

// ---------------------------------------------------------------- per-file work

/** Download (or reuse) one PDF and resolve its publication date. */
/**
 * Resolve one file's publication date.
 *
 * A filename that already carries year + month + day is trusted outright and the PDF is
 * never opened. For every other file the PDF is read, because the printed dateline is the
 * only place a real publication day exists. The month/year implied by a filename or folder
 * is the last resort, and anything built from it is marked approximate.
 */
async function resolve(item, cacheDir) {
  const safe = item.path
    .replace(/^\//, "")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(-150);
  const local = join(cacheDir, safe);
  const row = {
    path: item.path,
    filename: item.filename,
    source: "",
    note: "",
  };
  const period = folderPeriod(item.path);

  // A complete date in the filename — year, month AND day. This is the only case where the
  // PDF is not worth opening, because there is nothing left for it to tell us.
  const dayMonth = dateFromFilenameDayMonth(item.filename, item.path);
  const completeInName = [
    ["filename", dateFromFilename(item.filename)],
    ["filename-day", dayMonth?.yearFromName ? dayMonth : null],
  ];

  // Partial name information — a month, or only a year. Used after the PDF, never before,
  // since these give the reporting period and default the day.
  const partialInName = [
    ["filename-day", dayMonth],
    ["filename-month", dateFromFilenameMonth(item.filename)],
    ["folder", dateFromFolder(item.path)],
  ];

  /** Read the PDF, which requires downloading it first. */
  const fromPdf = async () => {
    try {
      const cached = await stat(local).catch(() => null);
      if (!cached || cached.size === 0) {
        await writeFile(local, await download(item.url));
      }
    } catch (error) {
      row.note = `download failed: ${error.message}`;
      return [];
    }
    let text = "";
    try {
      const buffer = await readFile(local);
      const pdf = await getDocumentProxy(new Uint8Array(buffer));
      const pages = await extractText(pdf, { mergePages: false });
      text = (Array.isArray(pages.text) ? pages.text[0] : pages.text) ?? "";
    } catch (error) {
      row.note = `pdf read failed: ${error.message}`;
    }
    row.readPdf = true;
    // Only the printed date inside the document counts. The PDF creation timestamp is
    // deliberately NOT used: it records when the file was written, which in this archive is
    // frequently a later re-export, and once in the CSV it is indistinguishable from a real
    // published date. A file with no printed date goes to human review instead.
    return [["dateline", dateFromText(text)]];
  };

  let rejected = "";

  /** Accept the first candidate in `cascade` that survives validation. */
  const tryAll = (cascade) => {
    for (const [source, found] of cascade) {
      if (!found) continue;

      let gap = null;
      if (period.year && !found.approximate) {
        gap =
          (found.year - period.year) * 12 +
          (found.month - (period.month ?? found.month));
      }
      const label =
        gap === null
          ? ""
          : `${gap > 0 ? "+" : ""}${gap} months from folder period ${period.year}-${period.month ?? "??"}`;


      // A two-digit group in a filename is not always a year: "June 29 Bolsa Release.pdf"
      // reads 29 as 2029. The folder year is structurally reliable, so let it veto.
      if (found.approximate && period.year && Math.abs(found.year - period.year) > 1) {
        rejected = `filename year ${found.year} contradicts folder ${period.year}`;
        continue;
      }

      Object.assign(row, found, { source });
      if (gap !== null) {
        row.periodGapMonths = gap;
        if (Math.abs(gap) > 2) row.note = label;
      }
      return true;
    }
    return false;
  };

  // 1. A complete date in the filename is taken as-is — no download, no parsing.
  if (tryAll(completeInName)) return row;
  // 2. Otherwise read the document, which is the only place a real day exists.
  if (tryAll(await fromPdf())) return row;
  // 3. Only if the document cannot say, fall back to the month/year the name implies.
  if (tryAll(partialInName)) return row;

  row.note = rejected || row.note || "no date found";
  return row;
}

/**
 * Label every row with the action it needs, so the CSV is a worklist and not just data.
 *
 *   ok      — dated from the document itself, nothing to do
 *   review  — we have a date but something about it does not add up
 *   manual  — no date could be established; a person must supply one
 */
function assignStatus(rows) {
  for (const row of rows) {
    row.precision = filenamePrecision(row.filename);
    // assignStatus is re-run after every batch flush, so derive the note from the
    // resolver's original each time rather than appending to what is already there.
    if (row.rawNote === undefined) row.rawNote = row.note ?? "";
    row.note = row.rawNote;
    if (!row.year) {
      row.status = "manual";
      row.action = "MANUALLY ADD DATE";
      continue;
    }

    // A date is only CONFIRMED when a real day was established — either the filename
    // carried the whole date, or the document was read and its year+month agree with the
    // period the filename/folder names. Everything else goes to a person.
    if (row.approximate) {
      const from = row.source === "folder" ? "folder path" : "filename";
      row.status = "review";
      row.action = "HUMAN REVIEW NEEDED";
      row.note = row.yearOnly
        ? `no day anywhere — year only from ${from}, month and day defaulted to 1 Jan`
        : `no day anywhere — month+year from ${from}, day defaulted to the 1st`;
    } else if (row.note) {
      // resolve() only leaves a note when the document's date is impossible — more than
      // two months from the period the file is filed under. A release published the month
      // after the period it reports on is normal and is not flagged.
      row.status = "review";
      row.action = "HUMAN REVIEW NEEDED";
    } else {
      row.status = "ok";
      row.action = "";
    }
  }
}

// ---------------------------------------------------------------------- output

const csvCell = (value) => {
  const text = String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

async function writeCsv(rows, path) {
  const lines = [
    ["no.", "filename", "year", "month", "date", "status", "reason", "location"].join(
      ",",
    ),
  ];
  rows.forEach((row, i) => {
    lines.push(
      [
        i + 1,
        row.filename,
        row.year ?? "",
        row.month ?? "",
        row.day ?? "",
        row.action ?? "",
        row.note ?? "",
        folderOf(row.path),
      ]
        .map(csvCell)
        .join(","),
    );
  });
  await writeFile(path, lines.join("\n") + "\n", "utf8");
}

const bar = (count, total, width = 28) => {
  const filled = total ? Math.round((width * count) / total) : 0;
  return "#".repeat(filled) + ".".repeat(width - filled);
};

function report(rows, csvPath) {
  const total = rows.length;
  const confirmed = rows.filter((r) => r.status === "ok");
  const confirmDay = [];
  const review = rows.filter((r) => r.status === "review");
  const manual = rows.filter((r) => r.status === "manual");

  const line = (label, n) =>
    console.log(
      `  ${label.padEnd(42)}${String(n).padStart(5)}  ${`${((100 * n) / total).toFixed(1)}%`.padStart(6)}`,
    );

  /** Print one worklist: what the file is, where it is, and why it needs attention. */
  const worklist = (title, items, showDate) => {
    console.log("");
    console.log("-".repeat(76));
    console.log(`  ${title} — ${items.length} file${items.length === 1 ? "" : "s"}`);
    console.log("-".repeat(76));
    if (!items.length) {
      console.log("  none");
      return;
    }
    items.forEach((row, i) => {
      console.log("");
      console.log(`  ${String(i + 1).padStart(3)}. ${row.filename}`);
      if (showDate) {
        console.log(
          `       date  : ${row.year}-${String(row.month).padStart(2, "0")}-${String(row.day).padStart(2, "0")}`,
        );
      }
      console.log(`       where : ${folderOf(row.path)}`);
      console.log(`       why   : ${row.note}`);
    });
  };

  console.log("");
  console.log("=".repeat(76));
  console.log("  DRY RUN — no CMS writes, no Dropbox writes.");
  console.log(`  ${csvPath}`);
  console.log("=".repeat(76));
  console.log("");
  line("Total PDFs", total);
  console.log("");
  line("CONFIRMED — exact date, ready to import", confirmed.length);
  line("CONFIRM DAY — day is a guess", confirmDay.length);
  line("HUMAN REVIEW NEEDED", review.length);
  line("MANUALLY ADD DATE", manual.length);

  worklist("CONFIRM DAY", confirmDay, true);
  worklist("HUMAN REVIEW NEEDED", review, true);
  worklist("MANUALLY ADD DATE", manual, false);
  console.log("");
}

// ------------------------------------------------------------------------ main

function parseArgs(argv) {
  const options = {
    limit: null,
    out: "press_release_dates.csv",
    cache: ".cache/pdfs",
    inventory: ".cache/inventory.json",
    progress: ".cache/progress.json",
    refresh: false,
    resume: true,
    batch: 100,
    workers: 12,
  };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split("=");
    if (flag === "--refresh") {
      options.refresh = true;
      continue;
    }
    if (flag === "--no-resume") {
      options.resume = false;
      continue;
    }
    if (flag === "--help" || flag === "-h") {
      console.log(
        "Usage: node press-release-dates.js [--limit N] [--batch N] [--workers N]\n" +
          "                                   [--out FILE] [--refresh] [--no-resume]",
      );
      process.exit(0);
    }
    const value = inline ?? argv[++i];
    if (flag === "--limit") options.limit = Number(value);
    else if (flag === "--out") options.out = value;
    else if (flag === "--cache") options.cache = value;
    else if (flag === "--inventory") options.inventory = value;
    else if (flag === "--batch") options.batch = Number(value);
    else if (flag === "--workers") options.workers = Number(value);
  }
  return options;
}

/** Run `task` over `items` with at most `size` in flight at once. */
async function pool(items, size, task) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(size, items.length) },
    async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await task(items[index]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

const chunk = (items, size) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, i * size + size),
  );

/**
 * Work through `files` in batches, flushing results after each one.
 *
 * Batching is what makes a 905-file run practical: each batch is a checkpoint, so the CSV
 * is usable while the run is still going and an interrupted run resumes instead of starting
 * over. Concurrency stays capped inside the batch — firing all 100 requests at once would
 * just get us rate-limited.
 */
async function runBatches(files, options, onFlush) {
  const batches = chunk(files, options.batch);
  const rows = [];
  const started = Date.now();

  for (const [index, batch] of batches.entries()) {
    const batchStart = Date.now();
    rows.push(...(await pool(batch, options.workers, (f) => resolve(f, options.cache))));

    const resolved = rows.filter((r) => r.year).length;
    const secs = (Date.now() - batchStart) / 1000;
    const rate = rows.length / ((Date.now() - started) / 1000);
    const left = files.length - rows.length;
    const eta = rate > 0 ? Math.round(left / rate) : 0;

    console.log(
      `  batch ${index + 1}/${batches.length}  ` +
        `${rows.length}/${files.length} files  ` +
        `${resolved} dated (${((100 * resolved) / rows.length).toFixed(0)}%)  ` +
        `${secs.toFixed(0)}s` +
        (left ? `  eta ${Math.floor(eta / 60)}m${String(eta % 60).padStart(2, "0")}s` : ""),
    );

    await onFlush(rows);
  }
  return rows;
}

async function main() {
  // Cookie capture uses Headers.getSetCookie(), added in Node 19.7. On older runtimes it
  // is simply absent, the cookie jar stays empty, and the Dropbox listing fails with a
  // confusing CSRF error — so fail loudly here instead.
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 20) {
    console.error(
      `This script needs Node 20 or newer (found ${process.versions.node}).\n` +
        "Install a current Node — e.g. `nvm install 20 && nvm use 20` — and re-run.",
    );
    process.exit(1);
  }

  const options = parseArgs(process.argv.slice(2));
  await mkdir(options.cache, { recursive: true });
  await mkdir(dirname(options.out) === "." ? "." : dirname(options.out), {
    recursive: true,
  });

  console.log("Connecting to Dropbox shared link …");
  await connect();

  // The full walk is ~626 folder requests and takes minutes, so keep the result. Preview
  // URLs inside it expire, but resolve() only needs one for a file that is not yet cached;
  // pass --refresh when a download starts failing with HTTP 4xx.
  let files = options.refresh
    ? null
    : await readFile(options.inventory, "utf8")
        .then(JSON.parse)
        .catch(() => null);

  if (files) {
    console.log(
      `Reusing inventory of ${files.length} PDFs from ${options.inventory} — pass --refresh to re-crawl.`,
    );
  } else {
    console.log(`Listing ${SUBTREE} …`);
    files = await crawl(SUBTREE, CRAWL_WIDTH);
    await writeFile(options.inventory, JSON.stringify(files), "utf8");
    console.log(
      `Found ${files.length} PDFs, inventory saved to ${options.inventory}.`,
    );
  }

  if (options.limit && options.limit < files.length) {
    // Spread the sample evenly across the sorted paths. Taking the first N instead
    // would land entirely inside one subtree and misrepresent the whole archive.
    const step = files.length / options.limit;
    files = Array.from(
      { length: options.limit },
      (_, i) => files[Math.floor(i * step)],
    );
    console.log(
      `Sampling ${files.length} files spread evenly across the archive.`,
    );
  }

  // Resume: rows already resolved in a previous run are reused, so an interrupted
  // 905-file run picks up where it stopped instead of re-downloading everything.
  const done = options.resume
    ? await readFile(options.progress, "utf8")
        .then(JSON.parse)
        .catch(() => [])
    : [];
  const doneByPath = new Map(done.map((r) => [r.path, r]));
  const todo = files.filter((f) => !doneByPath.has(f.path));

  if (doneByPath.size) {
    console.log(
      `Resuming: ${doneByPath.size} files already done, ${todo.length} to go ` +
        `(delete ${options.progress} to start over).`,
    );
  }

  console.log(
    `Reading ${todo.length} files in batches of ${options.batch}, ` +
      `${options.workers} concurrent per batch …`,
  );

  const flush = async (partial) => {
    const all = [...done, ...partial];
    // Label first, then persist — writing the checkpoint before assignStatus left the
    // rows from the final batch stored without a status.
    assignStatus(all);
    await writeFile(options.progress, JSON.stringify(all), "utf8");
    await writeCsv(all, options.out);
  };

  const fresh = await runBatches(todo, options, flush);
  const rows = [...done, ...fresh];

  assignStatus(rows);
  await writeCsv(rows, options.out);
  report(rows, options.out);
}

main().catch((error) => {
  console.error(`\nFailed: ${error.message}`);
  if (error.message.includes("429")) {
    console.error(
      "Dropbox is throttling the folder listing. Wait a few minutes and re-run —\n" +
        "the PDF cache and any saved inventory are reused, so no work is lost.",
    );
  }
  process.exit(1);
});
