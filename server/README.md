# Volta payments

A small server for the store's owner. Stripe tells it who paid, and the store app asks it who owns what.

1. In Stripe, make a secret key with custom permissions. **Read:** Charges, Checkout Sessions, Disputes, Invoices, Payment Intents, Payment Links, Subscriptions. **Write:** Webhook Endpoints. Start with a test key.
2. [Put the server on Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/OfficialMrVolta/volta-store/tree/main/server) and paste the key where it asks for `STRIPE_KEY`.
3. Open the server's address once. It says if it works, and connects itself to Stripe.
4. In the store app: Developer, Shop, Automatic unlocking. Paste the address there.

Never put a key in a file here or in the app. To change the key later, use the Worker's settings in Cloudflare.
