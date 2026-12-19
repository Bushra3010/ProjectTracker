# Foundly Tracker

A simple online tool for Foundly's leads and client projects, for two people. It replaces the Google Sheet.

## How it runs

The tracker is a website hosted on **Cloudflare Pages**. Its data and logins are in **Supabase**. Only the email addresses in Supabase's `allowed_users` table can sign in. Currently that's you and one teammate.

**First-time setup:** follow [SETUP.md](SETUP.md). It takes about 20 minutes.

| Folder / file | What it is |
|---|---|
| `public/` | The website itself. Cloudflare redeploys it on every push to `main`. |
| `functions/api/meta-webhook.js` | Lead bot: Meta form and WhatsApp leads go into the tracker and get an instant WhatsApp. Runs on Cloudflare. Setup: `LEAD-BOT-SETUP.md`. |
| `functions/api/analyze-call.js` | Call analysis: Claude reads a pasted call transcript and rates the lead. Needs `ANTHROPIC_API_KEY` in Cloudflare (see `LEAD-BOT-SETUP.md`). |
| `lib/vendor/claude-sdk.js` | Anthropic's official SDK and zod packed into one file, so Cloudflare needs nothing installed. Rebuild with `sh tools/build-claude-sdk.sh`. |
| `lib/leadbot-config.js` | Lead bot settings: which keywords mean which service, and which WhatsApp template each service gets. |
| `public/config.js` | Your Supabase address and public key. |
| `supabase/schema.sql` | Sets up the database tables and access rules. Run it once in Supabase. |
| `data/data.json` | Your spreadsheet data without passwords. Import it once, then keep it as an archive. |
| `tools/import_xlsx.py` | The script that made `data.json` from the spreadsheet. |
| `server.js`, `dev/` | Local preview only (`npm run mock`). Not deployed. |

## What's where

| Page | What it's for | Came from sheet |
|---|---|---|
| **Dashboard** | Totals: open pipeline, won value, collected, outstanding and follow-ups due. Also a month-by-month table that shows how many leads moved in and out. | all |
| **Leads by month** | One tab per month. Change a lead's stage inline, search, add leads and move leads. | Potential Leads |
| **Projects** | Won leads on a board: Yet to begin → In progress → Testing → Done / On hold. Drag cards between columns. Each card shows paid vs. due. | Leads Confirmed nov/dec, Bulk Leads |
| **Monthly retainers** | Recurring monthly work, such as reels and ads. | Monthly |
| **Marketing** | Channel, status and response. | Marketing |
| **Expenses** | Business costs. | Expense |
| **To-do** | Tasks and planned spend. | To Do |
| **Credentials** | A checklist of every login and where it is stored in your password manager. It never holds the password itself. | Passwords columns, Credentials tab |

Click any lead or project to open its full record. Each history entry and note shows who made it:

- Details
- Payments, with a running balance
- Timestamped notes
- Client logins (vault references only)
- A **history** timeline: every month move (from → to, when, and why), every stage change, the moment it was won, progress changes and payments

### Lead → project lifecycle

```
New → Contacted → Meeting → Proposal → Almost Done → Won ──► project: Yet to begin → In progress → Testing → Done
                                                     └─► Lost                                     (On hold)
```

When you set a lead to **Won**, it appears on the Projects board automatically.

### Moving leads between months

- **One lead:** click **Move** on its row, or **Move month…** inside the record.
- **Carry several forward at month end:** tick them and click **Move selected…**.
- **Start a month that has no leads yet:** click **+ Month**.

Every move is written to the lead's history. A lead you moved still shows in the month it left, under **"Moved out of <month>"**, and in that month's *Moved out* count on the dashboard.

## About the import

`tools/import_xlsx.py` built `data/data.json` from `Foundly.xlsx` (it needs `pip install openpyxl`). If you run it again, it **overwrites** `data/data.json`.

- 75 leads/projects were imported. Leads that appear in both *Potential Leads* and *Leads Confirmed* were merged into one record (4 clients).
- Rows with no date were put in **Nov 2026** and marked **⚠ needs review**. Rows in *Leads Confirmed* that had a blank status are also marked. Open them, fix them if needed, and click **Mark as checked**.
- Some rows had the deal amount typed into the *Meeting Status* column. It was moved to *Deal amount*.
- *Amount Paid* became one payment each, with the note "date not recorded".
- Total rows and scratch calculations in the side columns were skipped. These were the sheet totals (710000, 37600), the Monthly side totals, the Expense columns C–E and the To Do columns G–J.
- **No passwords were imported.** See CREDENTIALS-SECURITY.md (kept on your computer only, not on GitHub).
