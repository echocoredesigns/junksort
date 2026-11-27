# JunkSort: setup guide

**Snap it. Price it. Sort it. Sell it or get rid of it.**

You do this once, on a computer, in about 30 minutes. After that, everything happens on your phone.

You'll create three free accounts: **OpenAI** (the AI), **GitHub** (stores the app's code) and **Cloudflare** (runs the app and stores your photos).

---

## Step 1: OpenAI (the AI brain), about 10 min

Your ChatGPT Plus subscription does **not** cover this. The API is billed separately and is prepaid.

1. Go to **platform.openai.com** and sign in. You can use the same login as ChatGPT.
2. Open **Settings → Billing**. Add a payment method and buy **$10 of credit**. Turn **auto-recharge OFF**. With auto-recharge off, OpenAI can never charge you more than the credit you bought.
3. Open **API keys** (Dashboard → API keys) and click **Create new secret key**. Name it `junksort` and click **Create**.
4. **Copy the key**, which starts with `sk-`. Keep that browser tab open, because you'll paste the key into Cloudflare in Step 3. **Never paste it into ChatGPT, Claude, an email or a document.**

## Step 2: GitHub (holds the code), about 5 min

1. Create a free account at **github.com**.
2. Click **+ → New repository**. Name it `junksort` and choose **Public**. (The code contains no passwords or keys.) Click **Create repository**.
3. On the next page, click **"uploading an existing file"**.
4. Unzip `junksort.zip` on your computer. Open the `junksort` folder, select **everything inside it** (including the `src` and `public` folders), and drag it all onto the GitHub page.
5. Click **Commit changes**.

## Step 3: Cloudflare (runs the app), about 10 min

1. Create a free account at **dash.cloudflare.com**.
2. In the left menu, click **R2 Object Storage** and enable R2. Cloudflare may ask for a card. The free tier includes 10 GB, and JunkSort refuses new photos at 8 GB so you stay inside it.
3. In your browser, open this address, replacing `YOUR-GITHUB-NAME` with your GitHub username:
   `https://deploy.workers.cloudflare.com/?url=https://github.com/YOUR-GITHUB-NAME/junksort`
4. Click **Connect GitHub** and allow access. Keep all the suggested names.
5. When it asks for the two secret values, enter:
   - **OPENAI_API_KEY**: paste the `sk-...` key from Step 1.
   - **APP_PASSCODE**: make up a private passcode (8+ characters). You'll type it once on your phone.
6. Click **Create and deploy**. Cloudflare creates the database (`junksort-db`) and photo storage (`junksort-photos`) for you. After a minute or two you'll get a web address like `https://junksort.yourname.workers.dev`. Send that address to your phone (email or text it to yourself).
7. **Quick check, 1 minute.** In the Cloudflare dashboard, open **Workers & Pages → junksort → Settings → Bindings**. You should see **DB** (D1 database) and **PHOTOS** (R2 bucket). If either one is missing, stop and tell Claude what you see. Don't start scanning yet.

*If you weren't asked for the two secrets:* go to **Workers & Pages → junksort → Settings → Variables and Secrets → Add**, choose type **Secret**, and add `OPENAI_API_KEY` and `APP_PASSCODE` with the values above. Then click **Deploy**.

## Step 4: Put it on your Samsung home screen, 1 min

1. Open the address in **Chrome** on your phone.
2. Type your passcode and tap **Unlock**.
3. Tap **⋮ (top right) → Add to Home screen → Install**.
4. Open JunkSort from its new icon. The first time you scan, allow camera access.

---

## Daily use

- **SCAN ITEM** opens the camera. Take one photo and you're done. JunkSort saves the photo, numbers the item (#001, #002…), identifies it and prices it. You can scan the next item right away.
- If the AI asks for more photos (label, model number, underside…), tap **ADD MORE PHOTOS**.
- Tap **TRASH / DONATE**, **SELL** or **KEEP**. You can change your decision any time, or decide later.
- **SELL** writes a listing for you. Use **COPY**, **SAVE/SHARE PHOTOS** and **OPEN MARKETPLACE**, then post it yourself.
- Once you've posted it, tap **Mark as Listed**. JunkSort will suggest price drops (by default 15% every 7 days, and suggests donating after 21 days). Valuable items get twice as long.
- Tap **Record sale** when it sells.

## How the money side works

| Cost | What | Expected |
|---|---|---|
| OpenAI | Identifying each item | about 1¢ per item ("Best" setting), less on "Economy" |
| OpenAI | Online price research (only when the item may be worth $15+, might be collectible, or is uncertain) | about 2–6¢ per researched item (each web search is 1¢) |
| OpenAI | Writing a listing | under 1¢ |
| Cloudflare | App hosting, database, photo storage | $0 on the free tier (10 GB of photos; JunkSort stops at 8 GB). If a daily free limit is ever reached, Cloudflare pauses the app until the next day. It does not charge you. |
| GitHub | Code storage | $0 |

These per-item costs are **estimates from published pricing, not yet confirmed**. The real numbers will show up during your first 10-item test. In the app, **Settings** shows what you've spent this month, your average cost per item and what's left.

**JunkSort enforces your $10/month limit itself.** Before every paid request, it reserves a deliberately pessimistic worst-case cost for that request: about 4¢ to identify an item and about 15¢ for research. It only sends the request if that reservation fits in what's left of the month. The check and the reservation happen in a single database step, so two requests running at once can't spend the same money. When a request finishes, the real cost replaces the reservation. If JunkSort can't tell whether OpenAI received a request (for example, the connection dropped), it counts the full reservation as spent. When the budget runs out, scanning still works: photos and items are saved, and research resumes next month or when you raise the limit. Deleting items never erases the spending record.

**About OpenAI's own billing:** prepaid credit with auto-recharge off is a strong safety net, but not an absolute guarantee. OpenAI's billing checks can lag slightly, so a small negative balance is possible. JunkSort's own limit (above) is the main protection. You can also set a monthly budget alert in OpenAI under Settings → Limits.

## Backups

All your data lives in your private Cloudflare database and photo storage, not just on your phone. Even so, about once a week go to **Settings → Download backup ZIP**. The ZIP has every item, all research, a spreadsheet (`inventory.csv`) and every photo. Keep a copy in Google Drive.

To restore: **Settings → Restore from backup ZIP**. This works on a fresh install too. The app reports exactly how many items and photos were restored. If any photos fail, a **Retry failed photos** button appears. Running a restore twice is safe: it never replaces an item with an older copy. If a backup couldn't download every photo, the file name ends in `-INCOMPLETE` and the app tells you.

## Privacy and security

- Your OpenAI key lives only in Cloudflare's encrypted secrets. It never reaches your phone, the code or GitHub.
- The app and its AI connection only work after you enter your passcode. Five wrong guesses locks it for 15 minutes.
- Photos are stored privately in Cloudflare R2. When the AI needs to see a photo, it gets a signed link that expires after 2 hours. JunkSort sends only the photos and the item details to OpenAI. It does not send your name or address, only your city for local pricing.

## If something goes wrong

- **"OpenAI rejected the API key"**: re-enter `OPENAI_API_KEY` in Cloudflare (Step 3, "If you weren't asked…").
- **"OpenAI account is out of credit"**: add credit at platform.openai.com → Billing.
- **"model name is not available"**: OpenAI renamed its models. In GitHub, open the junksort repository that Cloudflare connected, open `wrangler.jsonc`, click ✏️ and change the model names under `"vars"`. Cloudflare redeploys automatically.
- **Research failed on one item**: open the item and tap **Retry**.

## Free-tier limits JunkSort is designed around

- Cloudflare Workers (free): 100,000 requests a day, 10 ms of processing per request, and a scheduled background job once a minute. JunkSort keeps each request small and refreshes only what changed, to stay inside these limits.
- Cloudflare D1 database (free): 5 million rows read and 100,000 rows written per day, and 5 GB of storage. If a limit is reached, the database pauses until midnight UTC. There's no charge.
- Cloudflare R2 photo storage (free): 10 GB, with free downloads.

## Known limitations (version 1.1)

- Facebook Marketplace sale prices aren't public, so local values are **estimates** based on eBay sold prices, local asking prices, retail prices and condition. The app always labels them as estimates.
- **"Reported sold" isn't independently verified.** JunkSort keeps a source link only if it came from the AI's own web search. It can't confirm that the page really shows that price or a completed sale, so open the link before relying on it. "Sold" claims without a source are shown as **SOLD? NO SOURCE** and treated as unconfirmed.
- OpenAI documents a cap on searches per research request (4 in JunkSort), but some users report the cap being exceeded occasionally. The budget reservation allows for 2 extra searches, and the actual cost is always what gets recorded.
- Before you trash or donate an item that's unidentified, still being researched, possibly collectible, or flagged "needs more research", JunkSort shows a warning and offers to research it first.
- Price accuracy hasn't been proven yet. That will take real sales.
- The app doesn't send push notifications. Overdue price drops show inside the app, under **My Items → ⏰ Overdue**.
- A single backup ZIP can hold up to 4 GB. That's plenty for 500 items.
- AI models: `gpt-6.1-terra` (identification) and `gpt-6-luna` (research and listings). These are OpenAI API model IDs, checked against OpenAI's developer documentation on 27 Nov 2026, including prices, image input, structured outputs, web search and background mode. They haven't yet been tested against a live OpenAI account. The first scan is that test.
- **Not yet tested for real:** the live OpenAI connection and the one-click Cloudflare setup. Everything else was tested with a simulated AI and a simulated database. That included concurrency, connection drops, outdated results, and restoring a backup with photos into an empty database (including failed photos and retrying them).

## First test checklist (about 10 items)

Turn on **Settings → Test mode** first, so test items are marked TEST and can be deleted in one tap afterwards.
Pick a mix: one bulky appliance, one small electronic, one video game or collectible, one piece of clothing, one tool, one thing with a visible model number, one obvious junk item, one mystery item, one fragile item, one item you've already sold before.

For each item, check:
- [ ] The camera opens straight away and the photo saves.
- [ ] Identification is correct, or the app asks for a sensible extra photo.
- [ ] The value range feels realistic for Buffalo.
- [ ] The marketplace and ship/no-ship call make sense (bulky → Facebook, small/collectible → maybe eBay).
- [ ] Sources open, and "Sold" vs "Asking" labels are honest.
- [ ] Time until the first result, and time until research finished.
- [ ] The SELL listing is accurate, with no invented details and no "works great" unless you confirmed it.
- [ ] Copy, Share Photos and Open Marketplace all work.
- [ ] Close the app mid-research, reopen it, and the result still arrives.
- [ ] Settings → actual cost per item.
- [ ] A backup ZIP downloads and opens.

Then turn Test mode off, tap **Delete all TEST items**, and start sorting for real.
