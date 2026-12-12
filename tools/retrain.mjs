#!/usr/bin/env node
// Shelf Spotter retraining: learn better match settings from scans you approved in the review page.
//
// Shelf Spotter's on-phone matcher is a set of rules with a few settings (the TUNING line in index.html),
// not a neural network. This script replays the matcher on the words saved with each approved scan, tries
// other settings, and proposes new ones ONLY if they beat the current ones on scans held back for testing
// and don't add wrong finds. Day-to-day learning (barcodes and package words the AI found) needs no retraining:
// the app shares that through the "learned" table as it goes.
//
// Run on your computer (Node 18 or newer, no installs):
//   set SUPABASE_URL=https://wllclgrxmlberpapjnva.supabase.co
//   set SUPABASE_SERVICE_KEY=<the secret key from Supabase > Project Settings > API Keys>   (never put this in GitHub or the page)
//   node tools/retrain.mjs                    report only: current vs proposed settings
//   node tools/retrain.mjs --apply            also writes the new TUNING line into index.html (commit it on a branch, test, then merge)
//   node tools/retrain.mjs --include-confirmed  also use finds the shopper moved on from (not reviewed by you)
//   node tools/retrain.mjs --export data      also downloads approved photos + labels.jsonl into ./data, for a future image model
//   node tools/retrain.mjs --from-file scans.json   use rows from a file instead of Supabase (for testing)
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2), flag = f => args.includes(f), opt = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PAGE = join(ROOT, "index.html");
const MIN_EXAMPLES = 30;

// ---------- Load the matcher straight out of index.html, so the replay uses exactly the live code ----------
function loadMatcher(html) {
  const a = html.indexOf("const TagMatch = (() => {"), b = html.indexOf("\n})();", a);
  const c = html.indexOf("function labelMatch("), d = html.indexOf("\n}\n", c);
  const t = html.match(/const TUNING = (\{[^\n]*\});/);
  if (a < 0 || b < 0 || c < 0 || d < 0 || !t) throw new Error("Couldn't find TagMatch, labelMatch or TUNING in index.html");
  const src = html.slice(a, b + 6) + "\n" + html.slice(c, d + 2) + "\nreturn { TagMatch, labelMatch };";
  return { ...new Function(src)(), TUNING: JSON.parse(t[1]), tuningLine: t[0] };
}

// ---------- Get the scans ----------
async function fetchScans() {
  if (opt("--from-file")) return JSON.parse(readFileSync(opt("--from-file"), "utf8"));
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) throw new Error("Set SUPABASE_URL and SUPABASE_SERVICE_KEY first (see the top of this file).");
  const cols = "id,created_at,item,method,found,score,matched,box,frame_w,frame_h,ocr,photo_path,verdict,review,fixed_item,fixed_box,fixed_found";
  const filter = flag("--include-confirmed") ? "or=(review.eq.approved,and(review.eq.none,verdict.eq.right))" : "review=eq.approved";
  const out = [];
  for (let from = 0; ; from += 1000) {
    const r = await fetch(`${url}/rest/v1/scans?select=${cols}&${filter}&order=created_at.asc`, {
      headers: { apikey: key, Authorization: `Bearer ${key}`, Range: `${from}-${from + 999}` } });
    if (!r.ok) throw new Error("Supabase said " + r.status + ": " + (await r.text()).slice(0, 200));
    const rows = await r.json(); out.push(...rows); if (rows.length < 1000) break;
  }
  return out;
}

// ---------- Turn a scan into a test case ----------
function toCase(s) {
  if (!s.ocr || !(s.ocr.w || []).length) return null;
  const words = ws => (ws || []).map(w => ({ text: w.t, conf: w.c < 0 ? null : w.c, x0: w.b[0], y0: w.b[1], x1: w.b[2], y1: w.b[3] }));
  const reviewed = s.review === "approved";
  const present = reviewed && s.fixed_found != null ? s.fixed_found : s.verdict === "wrong" ? null : s.found;
  if (present == null) return null; // shopper said wrong and you didn't say whether it was there: nothing certain to learn
  const truthBox = s.fixed_box || (s.verdict !== "wrong" && s.found ? s.box : null);
  return { id: s.id, item: s.fixed_item || s.item, present, truthBox, w: words(s.ocr.w), tw: words(s.ocr.tw), method: s.method };
}

// What the matcher would say on this frame with these settings (package words first, then shelf tags, like the app).
function predict(M, T, c) {
  const lab = M.labelMatch(c.item, c.w);
  if (lab && (lab.score >= T.LABEL_AT || (lab.vcov >= T.LABEL_VCOV_AT && !lab.odd && lab.score >= T.LABEL_LOW_AT))) return lab.box;
  const best = M.TagMatch.find(c.item, c.tw.length ? c.tw : c.w)[0];
  return best && best.score >= T.MATCH_AT ? best.box : null;
}
// A tag sits under its product, so a predicted box counts as right if it's in the same column, on or just below the item.
function near(p, t) {
  const w = t[2] - t[0], h = t[3] - t[1], cx = (p[0] + p[2]) / 2, cy = (p[1] + p[3]) / 2;
  return cx >= t[0] - w * 0.5 && cx <= t[2] + w * 0.5 && cy >= t[1] - h * 0.5 && cy <= t[3] + h * 2;
}
function evaluate(M, T, cases) {
  const r = { right: 0, wrong: 0, missed: 0, correctNo: 0, unchecked: 0 };
  for (const c of cases) {
    let p = null; try { p = predict(M, T, c); } catch {}
    if (!c.present) { if (p) r.wrong++; else r.correctNo++; continue; }
    if (!p) { r.missed++; continue; }
    if (!c.truthBox) { r.unchecked++; continue; }
    if (near(p, c.truthBox)) r.right++; else r.wrong++;
  }
  r.score = r.right + r.correctNo + 0.5 * r.unchecked - 3 * r.wrong; // a wrong find costs a shopper more than a miss
  return r;
}
const range = (a, b, s) => { const o = []; for (let v = a; v <= b + 1e-9; v += s) o.push(Math.round(v * 100) / 100); return o; };
function search(M, base, cases) {
  let best = { T: base, r: evaluate(M, base, cases) };
  for (const MATCH_AT of range(0.45, 0.75, 0.05)) for (const LABEL_AT of range(0.35, 0.6, 0.05))
    for (const LABEL_LOW_AT of range(0.25, 0.4, 0.05)) for (const LABEL_VCOV_AT of range(0.4, 0.7, 0.1)) {
      if (LABEL_LOW_AT > LABEL_AT) continue;
      const T = { ...base, MATCH_AT, MAYBE_AT: Math.round((MATCH_AT - 0.1) * 100) / 100, LABEL_AT, LABEL_LOW_AT, LABEL_VCOV_AT };
      const r = evaluate(M, T, cases); if (r.score > best.r.score) best = { T, r };
    }
  return best;
}
const testSet = id => parseInt(createHash("sha1").update(String(id)).digest("hex").slice(0, 8), 16) % 10 < 3; // 30% held back
const line = (name, r) => `  ${name.padEnd(9)} right ${r.right}, wrong ${r.wrong}, missed ${r.missed}, correctly not found ${r.correctNo}, found but spot unchecked ${r.unchecked}  (score ${r.score})`;

// ---------- Main ----------
const html = readFileSync(PAGE, "utf8"), M = loadMatcher(html);
const scans = await fetchScans();
const cases = scans.map(toCase).filter(Boolean);
console.log(`${scans.length} scans pulled, ${cases.length} usable (approved, with the words saved).`);
if (opt("--export")) await exportData(scans, opt("--export"));
if (cases.length < MIN_EXAMPLES) {
  console.log(`Need at least ${MIN_EXAMPLES} usable scans before changing settings. Keep reviewing in review.html.`);
  process.exit(0);
}
const train = cases.filter(c => !testSet(c.id)), test = cases.filter(c => testSet(c.id));
const found = search(M, M.TUNING, train);
const oldTest = evaluate(M, M.TUNING, test), newTest = evaluate(M, found.T, test);
console.log(`Practice set (${train.length}):\n${line("current", evaluate(M, M.TUNING, train))}\n${line("proposed", found.r)}`);
console.log(`Held-back test set (${test.length}):\n${line("current", oldTest)}\n${line("proposed", newTest)}`);
const beats = newTest.score > oldTest.score && newTest.wrong <= oldTest.wrong && JSON.stringify(found.T) !== JSON.stringify(M.TUNING);
if (!beats) { console.log("Result: keep the current settings. The proposed ones don't beat them on the test set without adding wrong finds."); process.exit(0); }
const newLine = "const TUNING = " + JSON.stringify(found.T) + ";";
console.log("Result: the proposed settings beat the current ones.\n  " + newLine);
if (flag("--apply")) { writeFileSync(PAGE, html.replace(M.tuningLine, newLine)); console.log("Wrote it into index.html. Commit it on a branch, test in a store, then merge."); }
else console.log("Run again with --apply to write it into index.html.");

// Photos + labels for a future image model (e.g. when Shelfie becomes an Android app).
async function exportData(rows, dir) {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
  mkdirSync(join(dir, "photos"), { recursive: true });
  const lines = [];
  for (const s of rows.filter(s => s.review === "approved" && s.photo_path)) {
    const file = s.id + ".jpg";
    if (url && key) {
      const r = await fetch(`${url}/storage/v1/object/scan-photos/${s.photo_path}`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
      if (!r.ok) continue; writeFileSync(join(dir, "photos", file), Buffer.from(await r.arrayBuffer()));
    }
    lines.push(JSON.stringify({ file, item: s.fixed_item || s.item, present: s.fixed_found ?? s.found, box: s.fixed_box || s.box, frame: [s.frame_w, s.frame_h], method: s.method }));
  }
  writeFileSync(join(dir, "labels.jsonl"), lines.join("\n") + "\n");
  console.log(`Exported ${lines.length} labelled photos to ${dir}.`);
}
