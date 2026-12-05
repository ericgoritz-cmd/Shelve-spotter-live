# Turning on AI for Shelf Spotter (about 15 minutes, at the computer)

Everything is done in the Supabase website. No installs needed.

1. **Get your Anthropic key.** On the Windows desktop, open Command Prompt and type `echo %ANTHROPIC_API_KEY%`. Copy what it prints (starts with `sk-ant-`).
2. **Save it in Supabase as a secret.** supabase.com → your Shelf Spotter project → **Edge Functions** → **Secrets** → **Add new secret**. Name: `ANTHROPIC_API_KEY`. Value: paste the key. Save.
3. **Create the function.** **Edge Functions** → **Deploy a new function** → **Via Editor**. Name it exactly `shelf-ai`.
4. **Paste the code.** Open `supabase/functions/shelf-ai/index.ts` from this GitHub repo, copy all of it, replace everything in the editor with it, then click **Deploy**.
5. **Tell Claude it's deployed.** Claude then adds the "Ask AI" button to the Shelf Spotter page and checks it works.

Safety: the key stays in Supabase, never in the public page. Only people signed in to Shelf Spotter can use it. Auto-reload is off on your Anthropic account, so when the credit runs out it just stops; it can't charge you more.
