# Chase Sync Setup (Plaid Trial + Cloudflare Worker)

Everything runs **free** on your personal Cloudflare account and Plaid Trial plan—and **no secrets ever touch GitHub or ClearBudget's public repo**.

## 1. Set Up Plaid Redirect URI (1 min)
1. Go to **[dashboard.plaid.com](https://dashboard.plaid.com)** → confirm your **Trial plan** is approved.
2. Go to **Developers → API → Allowed redirect URIs** and add:
   ```text
   https://mgiorgio23.github.io/clearbudget/
   ```
3. Go to **Developers → Keys** and note (do **not** share in chat!):
   - `client_id`
   - **Production** `secret` *(Trial uses Production endpoints for live Chase accounts)*

## 2. Create a Free Cloudflare KV Namespace (1 min)
1. Go to **[dash.cloudflare.com](https://dash.cloudflare.com)** → **Storage & Databases → KV**.
2. Tap **Create a namespace**, name it `PLAID_KV`, and save.

## 3. Create & Deploy the Worker (2 min — right from your phone!)
1. In Cloudflare, go to **Compute (Workers) → Workers & Pages → Create → Create Worker**.
2. Name it `clearbudget-plaid` and tap **Deploy**.
3. Tap **Edit code**, select all, delete the starter code, paste the full contents of **[`worker/plaid-sync.js`](./plaid-sync.js)**, and tap **Deploy**.
4. Copy your Worker URL (looks like `https://clearbudget-plaid.<your-subdomain>.workers.dev`).

## 4. Add Bindings & Secrets in Cloudflare
Inside your `clearbudget-plaid` Worker → **Settings**:

1. **Bindings → Add → KV namespace**
   - Variable name: `PLAID_KV`
   - KV namespace: select `PLAID_KV`
2. **Variables and Secrets → Add** (choose **Secret** for all three!):
   - `PLAID_CLIENT_ID` → your Plaid `client_id`
   - `PLAID_SECRET` → your Plaid **Production** `secret`
   - `APP_PASSCODE` → invent a strong passcode (at least 6 characters, e.g. 20+ random chars—only you know it!)
3. *(Optional plaintext variables)*:
   - `ALLOWED_ORIGIN` → `https://mgiorgio23.github.io` *(default)*
   - `PLAID_ENV` → `production` *(default; set to `sandbox` if you want to test with fake data first)*

## 5. Connect Chase in ClearBudget
1. Open **https://mgiorgio23.github.io/clearbudget/** → **Settings → Check for Update (Keeps Data)**.
2. Under **Chase Sync (Plaid)**:
   - Enter your **Worker URL** (`https://clearbudget-plaid.<you>.workers.dev`)
   - Enter your **App Passcode**
   - Tap **Save & Test** (should show *Ready to connect*)
3. Tap **Connect Chase** → sign in directly with Chase's OAuth screen (**ClearBudget never sees your Chase password**).
4. Tap **Sync Chase** anytime to review and import new transactions!

### Important Plaid Trial tip
- Trial allows **10 lifetime Production Items** (deleting an Item doesn't refund a slot). All accounts under your single Chase login count as **1 Item**. If Chase ever asks to re-verify 2FA, tap **Re-verify Chase (Update)** instead of linking a brand-new connection!

## 6. Optional: Daily Automatic Sync (Cloudflare Cron Trigger)
Because ClearBudget stores your budget on your phone, the daily cron job pulls new Chase transactions in the background and parks them in `PLAID_KV`—then ClearBudget shows a **1-tap review banner** the next time you open it (no re-linking needed, zero extra Trial slots used).

1. Open your `clearbudget-plaid` Worker → **Edit code** → replace with the latest **[`worker/plaid-sync.js`](./plaid-sync.js)** → **Deploy**.
2. Go to **Settings → Trigger Events → Cron Triggers → + Add**.
3. Enter a daily UTC schedule:
   - `0 14 * * *` → **6:00 AM PST** *(winter Pacific)*
   - `0 15 * * *` → **7:00 AM PST**
   - `0 16 * * *` → **8:00 AM PST**
   - `0 11 * * *` → **6:00 AM EST** *(winter Eastern)*
4. Tap **Add Trigger**, then tap **Check for Update (Keeps Data)** in ClearBudget Settings!

