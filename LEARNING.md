# Shelf Spotter learning from its own scans

This branch (`self-learning`) makes Shelf Spotter keep what each scan teaches it. The live page on `main` is untouched until you merge.

## What it does

1. **Every find and every Ask AI answer is logged.** A row goes in the `scans` table: the item, store, how it matched (shelf tag, package words, colours, barcode, learned words, or AI), the score, the box, and the words the reader saw. The frame is shrunk to about 100-200 KB and saved in the private `scan-photos` bucket. Signed-in shoppers only.
2. **"Wrong item?" button.** It shows after every find (it replaces "Undo save"). One tap undoes the auto-saved spot, forgets the barcode or words that find taught, and sends the scan to your review queue. Tapping **Next item** counts as "that was right".
3. **AI answers are reused.** When Ask AI finds an item, the phone reads the words on that package and the barcode on the tag under it, and saves them to the `learned` table. Next time anyone on the team scans that item, those words or that barcode match on the phone, with no AI call. Anything marked wrong or rejected stops being used.
4. **Review queue, only for you.** `review.html` shows each scan waiting for review (every "Wrong item?" tap and every AI answer) with its photo and box. You say whether the item was in the photo, fix the name, tap two corners to fix the box, then Approve or Reject. Only approved scans feed retraining.
5. **Retraining.** `tools/retrain.mjs` replays the phone's matcher on approved scans, tries other match settings, and proposes new ones only if they beat the current settings on a held-back 30% of scans without adding wrong finds. `--apply` writes the new settings line into `index.html`. `--export` downloads approved photos and labels for a future image model.

One line on the start screen tells shoppers their scan photos are kept to improve the app.

## Setup in Supabase (once, about 5 minutes)

1. Supabase → your Shelf Spotter project → **SQL Editor** → **New query**. Paste all of `supabase-learning.sql` and click **Run**. It creates the `scans`, `learned` and `reviewers` tables, the private `scan-photos` bucket, and their rules.
2. Make yourself the reviewer: in a new query, run this one line with your own sign-in email (don't save your email into GitHub):
   `insert into public.reviewers (user_id) select id from auth.users where email = 'YOUR-EMAIL' on conflict do nothing;`
3. Nothing to redeploy: the `shelf-ai` function is unchanged.

## How to test the branch

1. Open the branch version on your phone: https://raw.githack.com/ericgoritz-cmd/shelve-spotter-live/self-learning/index.html
   It's a separate web address, so sign in again with your email and password (Save spot → bottom of the sheet). Spots saved only on the phone under the live address won't show there; the team map will.
2. Scan a pantry item until it says Found it. Tap **Wrong item?** once on purpose. Scan another and tap **Next item**.
3. Tap **Ask AI** on an item the phone doesn't find.
4. In Supabase → **Table Editor** → `scans`: you should see rows with `photo_path` filled in. **Storage** → `scan-photos` should show the photos.
5. Open the review page on the same address: https://raw.githack.com/ericgoritz-cmd/shelve-spotter-live/self-learning/review.html → sign in. The wrong-item scan and the AI scan should be waiting. Approve or reject them.
6. Scan the AI-found item again. If the AI could read the package, the phone now finds it itself and says the words were learned.

## Running the retraining step (once you have 30+ approved scans)

On your computer, with Node 18 or newer, in the repo folder:

```
set SUPABASE_URL=https://wllclgrxmlberpapjnva.supabase.co
set SUPABASE_SERVICE_KEY=<secret key from Supabase → Project Settings → API Keys>
node tools/retrain.mjs
```

The secret key can read everything, so keep it on your computer only. Never put it in GitHub or the page.

## Space on the free plan

- Photos: about 150 KB each, so the free 1 GB holds roughly 6,000 scans. Each photo is capped at 300 KB.
- Rows: a few KB each (mostly the saved words). The free 500 MB database holds well over 50,000.
- To free space later, delete old folders in Storage → `scan-photos` (one folder per shopper, then one per day).
