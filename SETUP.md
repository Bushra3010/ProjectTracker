# Putting Foundly Tracker online (Supabase + Cloudflare)

Setup takes about 20 minutes, and you only do it once. When it's finished, you and your teammate each sign in at your own web address, for example `https://foundly-tracker.pages.dev`.

- **Supabase** stores the data and handles the two logins.
- **Cloudflare Pages** hosts the website.

Both are free at this size.

---

## Step 1 — Create the Supabase project (5 min)

1. Go to **supabase.com** and sign up. Signing in with GitHub or Google is fine.
2. Click **New project**.
   - **Name:** `foundly-tracker`
   - **Database password:** click *Generate*, then save it in Bitwarden. You won't need it day to day.
   - **Region:** **South Asia (Mumbai)**
3. Wait about 2 minutes for the project to start.

## Step 2 — Create the tables and access rules (3 min)

1. Open the project and click **SQL Editor** in the left menu, then **New query**.
2. Open the file `supabase/schema.sql` from this folder and copy all of it.
3. Paste it into the editor.
4. **At the very bottom**, replace `you@example.com` and `teammate@example.com` with your two real email addresses.
5. Click **Run**. You should see "Success. No rows returned".

Only these two email addresses can ever read or change the data. To add or change a person later, run this in the SQL Editor:

```sql
insert into allowed_users (email) values ('new.person@gmail.com');
delete from allowed_users where email = 'old.person@gmail.com';
```

## Step 3 — Lock down sign-ups and create the 2 logins (3 min)

1. Go to **Authentication → Sign In / Providers** and turn **off** "Allow new users to sign up".
2. Go to **Authentication → Users → Add user → Create new user**:
   - Enter **your email** and a strong password (save it in Bitwarden). Tick **Auto Confirm User**.
   - Do the same for **your teammate's email**. Send them the password privately, and ask them to change it after first sign-in. There's a **Change password** button in the tracker's sidebar.

## Step 4 — Connect the tracker to Supabase (2 min)

1. In Supabase, open **Project Settings → API**. You can also use the **Connect** button at the top.
2. Copy the **Project URL** and the **anon / public** key.
3. Open `public/config.js` in this folder and paste them in:
   ```js
   SUPABASE_URL: 'https://abcdefgh.supabase.co',
   SUPABASE_ANON_KEY: 'eyJhbGciOi...',
   ```

> The **anon** key is meant to be public, and it's safe in the website. The access rules from Step 2 protect your data.
> **Never** use the **service_role** key anywhere in this project. It bypasses all the rules.

## Step 5 — Put it on Cloudflare Pages (5 min)

**Option A — from this folder (recommended).**

1. Create a free account at **dash.cloudflare.com**.
2. Run this in the Terminal:

   ```bash
   cd "/Users/bushrakhan/Documents/Project Management" && npm run deploy
   ```

   - The first time, a browser window opens. Log in to Cloudflare and click **Allow**.
   - If it asks to create the project `foundly-tracker`, say yes.
3. It prints your address, e.g. `https://foundly-tracker.pages.dev`.

**Option B — drag and drop, without the Terminal.**

1. In Cloudflare, go to **Workers & Pages → Create → Pages → Upload assets**.
2. Name the project `foundly-tracker`.
3. Drag in the **`public`** folder. Upload only that folder, not the whole project.

## Step 6 — Tell Supabase your web address (1 min)

1. In Supabase, go to **Authentication → URL Configuration**.
2. Set **Site URL** to your Cloudflare address, e.g. `https://foundly-tracker.pages.dev`.

The "Email me a sign-in link" button needs this so its link opens your tracker.

## Step 7 — Bring in your data (1 min)

1. Open your Cloudflare address and sign in.
2. The tracker sees an empty database and shows **Bring in your existing data**.
3. Choose `data/data.json` from this folder.

That's everything from the spreadsheet, without the passwords. Only one of you needs to do this.

Done. Send your teammate the address.

---

## Day to day

- **Two people at once:** changes from one person appear on the other's screen within a second or two.
- **Who changed what:** every move, stage change and payment shows the name of the person who made it, in the record's **History**.
- **Editing the same lead at the same moment:** the second person to save sees *"was changed by your teammate at the same moment"*. Their screen shows the teammate's version, so they make their change again. Nothing is silently overwritten.
- **Backups:** the free Supabase plan does **not** give you downloadable backups. Click **Download backup** in the sidebar once a week and keep the file somewhere safe. A backup file can be imported the same way as in Step 7 if you ever need to restore.
- **Paused project:** a free Supabase project pauses after about 7 days with nobody signing in. If that happens, open supabase.com and click **Restore project**. Nothing is lost.
- **Forgot password:** on the sign-in page, type your email and click **Email me a sign-in link**. Then set a new password from the sidebar.

## Updating the website later

After any change to the files in `public/`, run:

```bash
cd "/Users/bushrakhan/Documents/Project Management" && npm run deploy
```

If you used drag and drop, upload the `public` folder again as a new deployment.

## Testing without Supabase

To try the tracker with a pretend database, without touching real data, run:

```bash
cd "/Users/bushrakhan/Documents/Project Management" && npm run mock
```

Then open http://127.0.0.1:4546 and sign in with `owner@foundly.test` / `test-password-123`. The pretend database lives only in that browser.
