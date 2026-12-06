Task: T-1182 · Branch: claude/t-1182-autopilot-app · Needs: browser | secrets
Why: creating a GitHub App needs a browser signed in to github.com as a bitach-igp owner, and its private key must stay on the PC, never in the cloud or the repo.
Who: steps 4 and 6 need Zvi to click in the browser. The checker runs steps 1–3, then writes `## Blocked` ("waiting for Zvi: steps 4–7") and tells Zvi; Zvi finishes 4–7 and the checker (or Zvi) records the `## Result`.
Steps (from repo root, PowerShell on Windows unless stated):
1. git fetch origin claude/t-1182-autopilot-app; git checkout claude/t-1182-autopilot-app
2. New-Item -ItemType Directory -Force "$env:USERPROFILE\.zuz" | Out-Null
3. Start-Process powershell -WorkingDirectory (Get-Location) -ArgumentList '-NoExit', '-Command', 'node tools/github-app.mjs --org bitach-igp --name zuz-autopilot --key-out "$env:USERPROFILE\.zuz\zuz-autopilot.private-key.pem" > "$env:USERPROFILE\.zuz\zuz-autopilot.json"'
4. ZVI ONLY: open http://127.0.0.1:3917/ in the browser signed in to github.com as a bitach-igp owner and click **Create GitHub App**. If GitHub says the name is taken: close the window from step 3, then run
   Start-Process powershell -WorkingDirectory (Get-Location) -ArgumentList '-NoExit', '-Command', 'node tools/github-app.mjs --org bitach-igp --name zuz-autopilot-bitach --key-out "$env:USERPROFILE\.zuz\zuz-autopilot-bitach.private-key.pem" > "$env:USERPROFILE\.zuz\zuz-autopilot.json"'
   and repeat this step (then use `zuz-autopilot-bitach.private-key.pem` in step 5).
5. icacls "$env:USERPROFILE\.zuz\zuz-autopilot.private-key.pem" /inheritance:r /grant:r "$($env:USERNAME):R"
6. ZVI ONLY: (Get-Content "$env:USERPROFILE\.zuz\zuz-autopilot.json" | ConvertFrom-Json).install_url | ForEach-Object { Start-Process $_ } — then choose **bitach-igp** → **Only select repositories** → **zuzime** → **Install**.
7. Get-Content "$env:USERPROFILE\.zuz\zuz-autopilot.json"
Expected: the window from step 3 shows the "Open http://127.0.0.1:3917/" prompt, and after step 4 the browser shows "Created <slug> (id …)"; the file from step 7 holds JSON with app_id, slug, bot_login, key_file, key_fingerprint (sha256:…) and permissions contents write, pull_requests write, statuses write, issues write, checks read, metadata read; the key file exists only under `%USERPROFILE%\.zuz`; the app is installed on zuzime only.
Report back: the JSON from step 7 (it holds no key material: `key_file` is only the file name and `key_fingerprint` a SHA-256 hash), the installation's repository selection (should be "zuzime" only), and the date. Never paste the key file itself.

## Result
Done 2026-12-07 (Asia/Jerusalem). Steps 1-3 run by the checker from the runner worktree; steps 4 and 6 done by Zvi in the browser; step 5 icacls applied (key file readable only by its owner).
Step 7 output (no key material):
- app_id 6090642, slug zuz-autopilot, bot_login zuz-autopilot[bot], owner bitach-igp
- key_file zuz-autopilot.private-key.pem (only under %USERPROFILE%\.zuz on the PC)
- key_fingerprint sha256:7c759e2435d4f604e2b689667bd385a4453c301b7c84edbad74cffddc2a7e196
- permissions: contents write, pull_requests write, statuses write, issues write, checks read, metadata read
- install: Zvi reports installing on bitach-igp, only zuzime; the checker could not verify the repository selection through the API.
