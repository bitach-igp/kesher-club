Task: T-1182 · Branch: claude/t-1182-autopilot-app · Needs: browser | secrets
Why: creating a GitHub App needs a browser signed in to github.com as a bitach-igp owner, and its private key must stay on the PC, never in the cloud or the repo.
Steps (from repo root, PowerShell on Windows unless stated):
1. git fetch origin claude/t-1182-autopilot-app; git checkout claude/t-1182-autopilot-app
2. New-Item -ItemType Directory -Force "$env:USERPROFILE\.zuz" | Out-Null
3. node tools/github-app.mjs --org bitach-igp --name zuz-autopilot --key-out "$env:USERPROFILE\.zuz\zuz-autopilot.private-key.pem" > "$env:USERPROFILE\.zuz\zuz-autopilot.json"
4. While step 3 waits: open http://127.0.0.1:3917/ in the browser signed in to github.com as a bitach-igp owner. GitHub shows "Create GitHub App for bitach-igp"; click **Create GitHub App** (a person must click; the checker may not). If GitHub says the name is taken, stop step 3 (Ctrl+C) and rerun it with `--name zuz-autopilot-bitach` and a new `--key-out` file name.
5. icacls "$env:USERPROFILE\.zuz\zuz-autopilot.private-key.pem" /inheritance:r /grant:r "$($env:USERNAME):R"
6. Open the `install_url` printed in "$env:USERPROFILE\.zuz\zuz-autopilot.json". Choose **bitach-igp** → **Only select repositories** → **zuzime** → **Install** (a person must click).
7. Get-Content "$env:USERPROFILE\.zuz\zuz-autopilot.json"
Expected: step 3 prints JSON with app_id, slug, bot_login, key_fingerprint (sha256:…), and the permissions contents write, pull_requests write, statuses write, issues write, checks read, metadata read; the key file exists only under `%USERPROFILE%\.zuz`; the app is installed on zuzime only.
Report back: the JSON from step 7 (it holds no key material: `key_path` is only the file location and `key_fingerprint` a SHA-256 hash; never paste the key file itself), the installation's repository selection (should be "zuzime" only), and the date. Also copy the key into the team password manager under "zuz-autopilot GitHub App private key".
