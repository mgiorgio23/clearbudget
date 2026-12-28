# ClearBudget

A fast, private, offline-ready **monthly budgeting PWA** built for **iPhone and Mac** with zero external dependencies.

## Use on iPhone (Free, Saves Locally)
Open **[https://mgiorgio23.github.io/clearbudget/](https://mgiorgio23.github.io/clearbudget/)** in Safari, then tap **Share → Add to Home Screen**. All data saves locally in `localStorage` (`clearbudget_state_v1`) on your device and works offline.

## Use on Mac (Standalone Dock App)
- **Safari (macOS Sonoma+):** Open **[https://mgiorgio23.github.io/clearbudget/](https://mgiorgio23.github.io/clearbudget/)**, then click **File → Add to Dock** for a standalone Mac window, Dock icon, and Spotlight launch.
- **Chrome / Edge:** Open the link and click the **Install** icon in the address bar.
- **Mac-native workflow:** Widescreen sidebar + multi-column dashboard, keyboard shortcuts (`1`–`4` tabs, `N` add item, `[` / `]` months, `⌘S` sync, `⌘E` export, `⌘,` settings, `?` shortcuts guide), and drag-and-drop import from Finder for `.xlsx`, `.csv`, and backup `.json` files.

## Sync iPhone ↔ Mac (End-to-End Encrypted, Free)
ClearBudget includes zero-knowledge **End-to-End Encrypted Cloud Sync** (`AES-256-GCM` + `PBKDF2-SHA256` via Web Crypto) powered by your own free Cloudflare Worker ([`worker/SETUP.md`](./worker/SETUP.md)):
1. Deploy or update [`worker/plaid-sync.js`](./worker/plaid-sync.js) in your Cloudflare account.
2. On your **iPhone**, open **Settings → iPhone ↔ Mac Cloud Sync**, enter a **Sync Encryption Passphrase** (never sent to Cloudflare), and tap **Enable & Sync**.
3. Tap **Copy Setup Code** on your iPhone, then open ClearBudget on your **Mac → Settings → Paste Setup Code → Connect & Pull**.

## Features
- **Month-by-month tracking:** Switch across months, copy previous month's categories in one tap, and compare Income vs. Expenses in the **Overview** tab.
- **Editable fields with inline math:** Edit any item name, category, type (`+` Income / `−` Expense), or amount directly—type expressions like `120+45.50` or `200-35` straight in any box.
- **Quick Add / Subtract sheet:** Tap **`− Subtract`** or **`+ Add`** on any row for one-tap presets (`10`/`25`/`50`/`100`), custom amounts, notes, and undoable history logs.
- **Privacy & backups:** End-to-end encrypted optional sync, per-device offline storage, currency selector, and **Export / Import JSON** backups in **Settings**.
