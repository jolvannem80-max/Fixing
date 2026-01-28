# ForroRandi AI Backend (stable)

Build: 20260127-backend-v2

## Run locally
```bash
npm install
npm start
```

## Render health
- `GET /` -> `OK`
- `GET /health` -> JSON with `build`
- `GET /version` -> JSON with `build`

## Important ENV
### Core
- `OPENAI_API_KEY` (recommended)
- `OPENAI_MODEL` (optional, default: `gpt-4.1-mini`)
- `CORS_ORIGINS` (optional, default: `*`)
- `PUBLIC_BASE_URL` (recommended on Render, e.g. `https://your-service.onrender.com`)

### Credits
- `MESSAGE_COST` (optional, default: `10`)

### Stripe LIVE (optional)
- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- Price IDs are read from `config/stripe.packages.json` (edit or replace with your live priceIds)

Webhook endpoint:
- `POST /v1/stripe/webhook`

### Profile images
Backend does NOT host the `/profiles` folder.
If you see backend logs like `GET /profiles/... 404`, it means the frontend is pointing assets to the backend.
You can set:
- `ASSET_ORIGIN=https://forrorandi.hu`
so backend will redirect `/profiles/...` to the frontend.
