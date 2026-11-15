# Phase 4: decisions needed

Phase 4 turns Product from an app into a business: accounts, paid plans, a hosted model proxy, cloud agents and team features. These pieces involve your money, your accounts and your users' data, so the choices below are yours. Once they're made, building them is straightforward.

## 1. Business model
- **Bring your own key only** (simplest, no servers): users paste their own API keys. This is how Product works today.
- **Subscription with included usage**: Product pays the model providers, and users pay you monthly. This needs accounts, billing, a model proxy and usage limits.
- **Both**: free with your own key, paid for convenience and extras.

## 2. Accounts and sign-in
An auth provider (e.g. Supabase Auth, Clerk, Auth0) or your own. Product signs in through the browser and keeps a token in the OS keychain (like API keys today).

## 3. Payments
A payment provider (e.g. Stripe, Razorpay for India, Paddle or Lemon Squeezy as merchant of record so they handle VAT and GST). Decide plan names, prices and included usage.

## 4. Model proxy hosting
A small service that holds your provider keys, checks the user's plan, streams responses through and meters usage. It could run on a serverless platform or a small VM. You'll need accounts with each model provider you want to offer.

## 5. Cloud agents
Agents that keep running in the cloud need containers per task (a container platform, or a VM pool) and access to the user's repo (a GitHub App). This is the most expensive piece to run, so it's usually a paid-plan feature.

## 6. Distribution
- **Code signing certificate** for Windows (removes the SmartScreen warning) and an Apple Developer account for macOS.
- **Auto-update**: the repo is private, so the app can't check its releases. Either make releases public (a separate public "releases" repo works) or host updates on your own server.
- **Domain and website** for downloads and accounts.

## 7. Legal
Privacy policy and terms (you'll be handling users' code), a decision on whether prompts and code are ever stored, and data processing terms with the model providers.

## What can be built without these decisions
- The PR review bot as a GitHub Action that uses `product-agent` with the repo's own API key secret
- macOS and Linux builds (unsigned)
- Telemetry-free crash reporting to a GitHub issue template
