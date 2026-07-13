// config.js — one place to set where the backend lives.
// During local development this is your local server. After deploying to Railway,
// change it to your Railway URL (e.g. https://scopefit-production.up.railway.app).

const CONFIG = {
  API_BASE: "http://localhost:8080",
  // Your Lemon Squeezy hosted checkout link for the Pro plan.
  // From Lemon Squeezy → your Pro product → Share → copy the checkout URL.
  CHECKOUT_URL: "https://YOUR-STORE.lemonsqueezy.com/checkout/buy/YOUR-VARIANT",
};
