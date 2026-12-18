# Building the desktop app on Windows (NNTin fork)

How to build and install the AO desktop app from this fork on Windows, then connect it
to `https://ao.nntin.xyz` with an Authentik sign-in. The build is unsigned and meant for
personal use.

What the fork changes in the desktop app (see
[authentik-remote-auth.md](authentik-remote-auth.md)):

- **Remote hosts without AO Cloud:** no AO Cloud account is needed for remote hosts.
- **Authentik sign-in:** adding a host with an empty password signs in through
  Authentik in the browser, when the host advertises it.
- **No auto-update:** the app doesn't update itself from upstream's release feed.
  Update by pulling and rebuilding ([Updating](#updating)).

## GitHub release

After the checks for `main` pass, dispatch
`gh workflow run nntin-windows.yml --repo NNTin/ao --ref main`. The workflow
builds the unsigned Windows x64 installer and uploads it with a SHA-256
checksum as `desktop-v<version>-<commit>`. Download the artifact, verify the
checksum, and attach both files to the release on the tested commit. Published
installers are listed on the [releases page](https://github.com/NNTin/ao/releases).

## Local build

### 1. Install the tools

| Tool | Version | Get it |
| --- | --- | --- |
| Git | any recent | <https://git-scm.com/download/win> |
| Node.js | 24 (with npm 10+) | <https://nodejs.org/> (LTS 24.x installer) |
| Go | 1.27.1 or newer | <https://go.dev/dl/> |

Open a **new** PowerShell window afterwards and check:

```powershell
git --version
node --version   # v24.x
npm --version    # 10.x or newer
go version       # go1.27.1 or newer
```

The build needs no admin rights. Use a short path without spaces (for example
`C:\src`); long paths can break `node_modules` on Windows.

### 2. Get the code

```powershell
mkdir C:\src -Force
cd C:\src
git clone https://github.com/NNTin/ao.git
cd ao
```

### 3. Install dependencies

```powershell
cd C:\src\ao\packages\product-ui
npm ci
cd C:\src\ao\packages\cloud-client
npm ci
cd C:\src\ao\frontend
npm ci
```

`npm ci` in `frontend` also downloads Electron (about 100 MB).

### 4. Build the installer

```powershell
cd C:\src\ao\frontend
npm run make
```

`npm run make` first builds the bundled pieces:
- the AO daemon, from `backend/` with Go
- the browser extension
- the agent browser runtime
- cloudflared
- the ACP runtime

It then packages the app and builds the NSIS installer. The first run takes a while
(roughly 10–20 minutes) and downloads several hundred MB.

The installer lands in `C:\src\ao\frontend\out\make\`: the `.exe` whose name
contains `Setup`.

### 5. Install

Run the `Setup` `.exe` from `out\make\`. Windows SmartScreen warns about an unknown publisher,
because the build is unsigned. Choose **More info → Run anyway**. The installer is
per-user and needs no admin rights.

If the official AO desktop app is installed, quit it first. Both use `%USERPROFILE%\.ao`.

### 6. Connect to ao.nntin.xyz

1. Start **Agent Orchestrator**.
2. Open **Settings → Remote hosts** and turn on **Connect to remote hosts**.
3. Under **Add host**:
   - **Name:** `NUC`
   - **Address:** `https://ao.nntin.xyz`
   - **Connection password:** leave it empty
4. Click **Add host**. Your browser opens the Authentik sign-in at `auth.nntin.xyz`.
   Sign in. The page then says *Signed in*, and you can close the tab.
5. The host appears under **Saved hosts** and in the sidebar, with its projects and
   orchestrators.

Your Authentik account must be in the group `ao-users`.

The app keeps the sign-in: it renews the access token (10 minutes) in the background
with the refresh token (30 days, renewed on use). The refresh token is saved in
`%USERPROFILE%\.ao\remotes.json`, encrypted with Windows data protection for your
Windows account. A build from before this encryption saved it in plaintext; the first
start of a newer build encrypts it.

## Updating

```powershell
cd C:\src\ao
git pull
cd frontend
npm ci
npm run make
```

Then run the new installer from `out\make\`. It replaces the installed app and
keeps your settings and saved hosts.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `go: go.mod requires go >= 1.27` | Install Go 1.27.1+ and open a new PowerShell window. |
| `npm ci` fails with engine or syntax errors | Node.js must be 24.x (`node --version`). |
| Path or `EPERM` errors during `npm ci` | Clone to a short path such as `C:\src\ao`; close editors that lock `node_modules`, then run `npm ci` again. |
| *The host rejected the password* when adding with an empty password | The address doesn't advertise Authentik. Check `https://ao.nntin.xyz/api/v1/identity` in a browser: it must show `"auth":{"type":"oidc",…}`. |
| Browser shows an Authentik error about the redirect URI | The Authentik provider `ao-remote` must allow `http://127.0.0.1:<port>/callback` (blueprint `40-ao-remote-oidc.yaml` in nntin-labs). |
| Access denied after signing in | Your Authentik user isn't in `ao-users`. |
| Host shows *offline* after a long break | The refresh token expired (30 days unused). Edit the host and click **Save host**; the app signs in again. |
| Host shows *offline* after copying `remotes.json` from another computer or Windows account | The saved sign-in was encrypted for that account and cannot be read here. Edit the host and click **Save host**; the app signs in again. |
