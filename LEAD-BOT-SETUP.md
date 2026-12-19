# Lead bot setup — Meta leads into the tracker + instant WhatsApp

What it does once set up:

1. Someone fills in your **Meta lead form** (Facebook / Instagram ad), or **messages your business WhatsApp**.
2. Within seconds they appear in **Leads by month** (this month, stage New, source "Meta form", "WhatsApp" or "WhatsApp ad").
3. They get the **WhatsApp template for the service they asked about** — ERP, app, website, digital marketing, or a general intro.
4. The lead's history shows what was sent, or why it couldn't be sent (orange ⚠ line).
5. If someone who is already a lead messages again, the message is added to that lead's notes. No second auto-message.

The code is `functions/api/meta-webhook.js`. Which keywords pick which service, and the template names, are in
`lib/leadbot-config.js`.

You need admin access to your Meta Business account, your Facebook page and the Cloudflare account that has the
`foundly-tracker` Pages project. Do the steps in order.

---

## 1. WhatsApp Business API number

- In **Meta Business Suite → WhatsApp Manager** (or through a provider such as Interakt, AiSensy or Gupshup), add a
  business phone number for the **WhatsApp Business API** and verify it.
- A number already used in the normal WhatsApp or WhatsApp Business app usually has to be moved over or used through
  Meta's "coexistence" option. Ask the provider which suits you before you move your main number.
- Note the **Phone number ID** (WhatsApp Manager → API setup / Phone numbers). It is not the phone number itself.

## 2. Message templates (one per service)

In **WhatsApp Manager → Message templates**, create these templates. The names must match exactly:

| Template name | Sent to leads about |
|---|---|
| `erp_details` | ERP / CRM / billing / inventory software |
| `app_details` | Mobile apps |
| `website_details` | Websites |
| `digital_marketing_details` | Digital marketing, SEO, social media, ads |
| `foundly_intro` | Anything else (general intro) |

Rules for each template:

- Language: **English** (code `en`). If you pick another language, change `TEMPLATE_LANGUAGE` in `lib/leadbot-config.js`.
- The body must have **exactly one variable, `{{1}}`**, which the bot fills with the client's first name.
  Example: `Hi {{1}}, thanks for your interest in our ERP software! Here is our brochure with features and pricing…`
- Put the brochure in the template's **document header**, or add a **link button** to a page about the service.
- Meta has to approve each template, which usually takes minutes to a day. Templates that share details or offers are
  usually in the **Marketing** category.

To add a service, or change the keywords, edit `lib/leadbot-config.js`.

## 3. A Meta app and an access token

1. Go to **developers.facebook.com → My Apps → Create app** and choose a Business app linked to your business account.
   Add the **WhatsApp** and **Webhooks** products.
2. Note the **App secret** (App settings → Basic).
3. In **Business Settings → Users → System users**, create a system user (Admin). Assign it to your **Facebook page**,
   your **WhatsApp account** and the **app**.
4. **Generate a token** for the system user, for this app, with these permissions:
   `whatsapp_business_messaging`, `whatsapp_business_management`, `leads_retrieval`, `pages_show_list`,
   `pages_read_engagement`, `pages_manage_metadata`, `pages_manage_ads`.
   Choose a token that **never expires**. Save it in your password manager.
5. In **Business Settings → Integrations → Leads access**, give the app (or the system user) access to the page's leads.

## 4. Cloudflare settings (secrets go here, never in the code)

Go to **Cloudflare dashboard → Workers & Pages → foundly-tracker → Settings → Variables and secrets**.
Add these to **Production** as type **Secret**:

| Name | Value |
|---|---|
| `META_VERIFY_TOKEN` | any long phrase you invent, e.g. `foundly-leads-7f3k9`. You'll type it again in step 5 |
| `META_APP_SECRET` | the App secret from step 3 |
| `META_ACCESS_TOKEN` | the system-user token from step 3 |
| `WHATSAPP_PHONE_NUMBER_ID` | the Phone number ID from step 1 |
| `SUPABASE_URL` | `https://crsgwrqulfxgkzehpbwj.supabase.co` |
| `SUPABASE_SERVICE_KEY` | Supabase → Project settings → API keys → a **secret** key (`sb_secret_…`) |

Optional: `AUTO_WHATSAPP` = `off` adds leads but sends no WhatsApp, which is useful while testing.

The Supabase secret key can change anything in the database. Keep it only in Cloudflare and your password manager.

Then go to **Deployments**, open the latest one, and choose **Retry deployment**. New settings only apply to new
deployments.

Check: open `https://foundly-tracker.pages.dev/api/meta-webhook?check=1`. Every setting should say `set` and
`ready` should be `true`.

## 5. Point Meta's webhooks at the tracker

In the Meta app → **Webhooks**, for both **WhatsApp Business Account** and **Page**:

- Callback URL: `https://foundly-tracker.pages.dev/api/meta-webhook`
- Verify token: the same phrase as `META_VERIFY_TOKEN`
- Subscribe to the field **`messages`** (WhatsApp) and **`leadgen`** (Page).

Also connect the page to the app for lead forms. Meta's "Webhooks for Lead Ads" guide shows how; it is one call to
`/{page-id}/subscribed_apps` with `subscribed_fields=leadgen`.

Switch the app to **Live** mode. In development mode Meta only sends test data.

## 6. Test

- **Lead form:** use Meta's **Lead Ads Testing Tool** (developers.facebook.com/tools/lead-ads-testing). Pick your page
  and form and create a test lead with **your own phone number**. Within a few seconds it should appear in the tracker,
  and the WhatsApp should arrive.
- **WhatsApp:** from a phone that isn't already a lead, send "Hi, I need an ERP" to the business number. A new lead
  should appear, and the ERP template should arrive.
- If a lead appears but its history shows an orange ⚠ line, the line says why. The usual causes are a template that's
  not approved yet, a template name that doesn't match, or an expired token.
- If nothing appears: check that `?check=1` is ready, that Meta's webhook page shows the fields subscribed, and that
  the app is Live. Cloudflare → foundly-tracker → the deployment → **Functions → Real-time logs** shows errors.

## Good practice

- Add a line to your lead form such as "We'll contact you on WhatsApp and phone about your enquiry", so clients expect
  the message.
- WhatsApp can limit or block numbers that many people report as spam. Keep templates useful and personal.
