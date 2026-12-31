# Selling files

## One-time setup
1. Cloudflare dashboard: enable R2 (it may ask for a payment card), then create a bucket named `vr-store-files`. Keep it private.
2. In this folder: `npx wrangler deploy`, then `npx wrangler secret put PAYSTACK_SECRET` (start with the TEST secret key).
3. Put the Worker URL in `storeApiUrl` in `assets/js/site-config.js`. Commit.
4. Buy a product with a Paystack test card and check the file downloads. Then swap in the LIVE secret key.

## Each new product
1. Zip it and name it `<product-id>.zip`. Remove .env files, API keys and client data first.
2. Upload it to the `vr-store-files` bucket. **Never commit it to this repo.**
3. Add the product in `assets/data/products.json` (or /admin) with the same `id`, category `script`, and `priceNgn`.

Download links work for 7 days. A buyer who shares their link shares the file, so treat this as convenience, not copy protection.

## PayPal for foreign buyers (USD)
1. In Nigeria, link your PayPal account to a verified Paga wallet so you can receive and withdraw.
2. developer.paypal.com > Apps & Credentials: create an app. Put the sandbox client ID in `wrangler.toml`, run `npx wrangler deploy`, then `npx wrangler secret put PAYPAL_SECRET`.
3. Set `paypalAutoDownload: true` in `assets/js/site-config.js`.
4. Do a sandbox purchase. Then switch `PAYPAL_API` and both credentials to live and deploy again.

The product's `price` field is the USD amount. The money is taken when the buyer returns to the thank-you page.

## Webhooks and sale emails
1. resend.com: add and verify `vibrantrevolve.com` (add the DNS records it shows), create an API key, then `npx wrangler secret put RESEND_API_KEY`.
2. Paystack dashboard > Settings > API Keys & Webhooks: Webhook URL = `<worker URL>/webhook/paystack` (set it for test mode and live mode).
3. PayPal developer dashboard > your app > Webhooks: URL = `<worker URL>/webhook/paypal`, events `Checkout order approved` and `Payment capture completed`. Put the webhook ID in `PAYPAL_WEBHOOK_ID`, then `npx wrangler deploy`.
4. Test purchase: close the page before returning, and check that both emails arrive.

With the PayPal webhook on, an approved payment is taken even if the buyer never returns, and the link is emailed to them.

## Dashboard
Open `<worker URL>/dashboard` and sign in with your email and password. The browser labels the email box "Username".
Once `RESEND_API_KEY` and `MAIL_FROM` are set, it then emails a 6-digit code to `DASH_EMAIL` (works 10 minutes, 5 tries). A correct code keeps you signed in for 12 hours. Without those two settings the dashboard uses the password only and says so.
1. `npx wrangler secret put DASH_EMAIL` (a private address, not one shown on the site) and `npx wrangler secret put DASH_PASSWORD` (long and unique). Both are required.
2. Cloudflare > My Profile > API Tokens: create a token with only **Account Analytics: Read**, then `npx wrangler secret put CF_API_TOKEN`.
3. `npx wrangler secret put CF_ACCOUNT_ID` (shown on your Cloudflare account home).

Sales appear once the webhooks are set up. Visitor numbers come from Cloudflare Web Analytics, which skips visitors who block it or send Do Not Track.

## Adding products (no GitHub needed)
Dashboard > Products: fill in the form, attach the ZIP, press Publish. This replaces the manual upload steps above.
Edit changes a product; Hide removes it from the store. Your store shows these once `storeApiUrl` is set.
