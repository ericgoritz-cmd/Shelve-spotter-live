// Shelf Spotter AI helper (Supabase Edge Function "shelf-ai").
// The page sends one camera frame + the item name; Claude looks at the shelf and says where it is.
// The Anthropic key lives ONLY here, as the secret ANTHROPIC_API_KEY. It never goes in the public page.
// Only people signed in to Shelf Spotter can use it, so strangers can't spend your credit.
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// Which Claude model answers. Opus 5.5 for now (Eric, Dec 14: reliable first, cheaper later).
// To change it without touching code: Edge Functions > Secrets > add SHELF_AI_MODEL, e.g. claude-sonnet-5-5 or claude-haiku-5-5.
const MODEL = Deno.env.get("SHELF_AI_MODEL") || "claude-opus-5-5";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  // Signed-in Shelf Spotter users only.
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  });
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return json({ error: "Sign in to Shelf Spotter first." }, 401);

  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return json({ error: "ANTHROPIC_API_KEY secret is not set in Supabase." }, 500);

  let item = "", image = "";
  try { ({ item, image } = await req.json()); } catch { return json({ error: "Bad request" }, 400); }
  item = String(item || "").slice(0, 300).trim();
  image = String(image || "").replace(/^data:image\/\w+;base64,/, "");
  if (!item || !image) return json({ error: "Need item and image" }, 400);
  if (image.length > 1_500_000) return json({ error: "Image too big; send a smaller frame" }, 413);

  // Free AI reads: each account starts with 50, counted here on the server (table profiles), so a reinstall can't reset it.
  // If the counting table isn't set up yet, the read still goes ahead and no count is shown.
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  let readsLeft: number | null = null;
  const took = await admin.rpc("shelfie_take_read", { uid: user.id });
  if (!took.error) {
    readsLeft = Number(took.data);
    if (readsLeft < 0) return json({ error: "You've used all 50 of your free AI reads.", out_of_reads: true, reads_left: 0 }, 402);
  }
  const giveBack = async () => { if (readsLeft !== null) { await admin.rpc("shelfie_give_back_read", { uid: user.id }); readsLeft += 1; } };

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 2048,
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: image } },
          { type: "text", text:
            `I'm a grocery shopper looking for: "${item}".\n` +
            `Look at this photo of a store shelf. If there is a white strip on the left, it shows the product I want: match its look (colours, logo, shape). ` +
            `The item may be half hidden behind other things or in a back row; count it as found if any part of it shows.\n` +
            `Reply with JSON only, no other text:\n` +
            `{"found": true|false, "where": "short spot, e.g. 'bottom shelf, left side' or 'top shelf, 3rd from right'", ` +
            `"shelf": "top|middle|bottom|unknown", "confidence": "high|medium|low", "tip": "one short tip if not found, e.g. 'multi-packs are usually on the bottom shelf'", ` +
            `"box": [left, top, right, bottom] as percent (0-100) of the whole image around the item, or null if not found}` },
        ],
      }],
    }),
  });
  if (!r.ok) {
    const t = await r.text();
    const out = /credit|balance/i.test(t) ? "AI credit has run out (auto-reload is off)." : "AI error " + r.status;
    await giveBack();
    return json({ error: out, reads_left: readsLeft }, 502);
  }
  const data = await r.json();
  const text = (data.content || []).map((c: { text?: string }) => c.text || "").join("");
  try { return json({ ...JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)), model: MODEL, reads_left: readsLeft, stop: data.stop_reason || null }); }
  catch {
    // A cut-off or untidy answer: still pass on what it said, so a "found" is never shown as "not in this shot".
    const pick = (k: string) => (new RegExp(`"${k}"\\s*:\\s*"([^"]*)`).exec(text) || [])[1] || "";
    const found = /"found"\s*:\s*true/.test(text);
    const box = /"box"\s*:\s*\[([\d.\s,]+)\]/.exec(text);
    return json({ found, where: pick("where"), shelf: pick("shelf") || "unknown", confidence: pick("confidence") || "low",
      tip: found ? "" : pick("tip") || "The AI's answer came back garbled. Tap Ask AI again.",
      box: box ? box[1].split(",").map(Number) : null, model: MODEL, partial: true, stop: data.stop_reason || null, reads_left: readsLeft });
  }
});
