# Upload backend (Cloudflare Worker "rdosio-webcomic")
Deploys from this repo via wrangler.toml (Workers Builds). In Cloudflare > the Worker > Settings > Variables and Secrets, add secrets:
GITHUB_TOKEN (fine-grained, this repo, Contents read/write), SESSION_SECRET (long random text), OWNER_PASSWORD (your login password).
