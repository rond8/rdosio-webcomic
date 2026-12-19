# Upload backend (Cloudflare Worker)

1. Cloudflare dashboard > Workers & Pages > Create > Worker. Name it `webcomic-api`, deploy, then **Edit code**, paste `worker.js`, Deploy.
2. Worker > Settings > Variables and Secrets. Add:
   - `GITHUB_TOKEN` (secret): fine-grained token for this repo, Contents read/write
   - `SESSION_SECRET` (secret): any long random text
   - `USERS` (secret): `{"yourname":"a-strong-password"}` (add more users with commas)
   - `REPO` (text): `rond8/rdosio-webcomic`
   - `ALLOWED_ORIGIN` (text): `https://webcomic.rdosio.shop`
3. Put the worker's URL (like `https://webcomic-api.YOURNAME.workers.dev`) in `config.js` in this repo.
