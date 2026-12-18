# Android app (NNTin fork)

How the Android APK is built from this fork, how to install it, and how to connect it to
`https://ao.nntin.xyz` with an Authentik sign-in.

What the fork changes in the mobile app (see
[authentik-remote-auth.md](authentik-remote-auth.md)):

- **Authentik sign-in:** connecting to a machine with an empty password signs in through
  Authentik in the browser, when the machine advertises it. The refresh token is kept in
  the Android Keystore, per machine.
- **No over-the-air updates:** the app doesn't fetch upstream's updates. Update by
  installing a newer APK.
- **Own app identity:** package `xyz.nntin.ao`, name **AO (NNTin)**, URL scheme
  `ao-nntin`. It installs next to the official app without replacing it.

## Build

**In CI (normal)**. After the checks for `main` pass, dispatch
`gh workflow run nntin-apk.yml --repo NNTin/ao --ref main`. The workflow builds
and signs the APK and uploads it with a SHA-256 checksum as
`android-v<version>-<run>`. Download the artifact, verify the checksum, and
publish both files to a release with that tag on the tested commit.

```bash
gh release list --repo NNTin/ao
gh release download <tag> --repo NNTin/ao --pattern '*.apk'
```

It signs with the existing release key, from the repository secrets
`ANDROID_RELEASE_KEYSTORE` (the keystore, base64) and
`ANDROID_RELEASE_KEYSTORE_PASSWORD`, and refuses to build without them: an APK
signed with another key cannot update the installed app.

**On the NUC (by hand)**, needs only Docker:

```bash
cd projects/ao
packages/mobile/scripts/nntin-build-apk.sh
```

The script:

1. creates the release signing key on its first run, in `~/.config/ao-android/`
   (`release.keystore` plus `password`, mode 600). **Keep both:** an update installs over
   the previous APK only when it is signed with the same key.
2. runs `npm ci`, `expo prebuild` and the Gradle release build (`arm64-v8a`) inside the
   `reactnativecommunity/react-native-android` image. Gradle and npm caches live in the
   Docker volume `ao-mobile-build-cache`, so later builds are faster.
3. aligns and signs the APK with the release key and writes
   `packages/mobile/build/ao-nntin-<version>-<commit>.apk`, plus its SHA-256 in `.sha256`.

## Install

1. Copy the APK to the phone (download, USB, or a file share).
2. Open it. Android asks to allow installs from that source (the browser or file
   manager); allow it for this install.
3. Play Protect may warn about an unknown developer: **Install anyway**.

Updating works the same way: open the newer APK; it installs over the old one and keeps
the paired machines.

## Connect to ao.nntin.xyz

1. Open **AO (NNTin)** and choose **Connect manually**.
2. Fill in:
   - **Machine name:** `NUC`
   - **Host:** `ao.nntin.xyz`
   - **API port:** `443`
   - **Use TLS (https / wss):** on
   - **Password:** leave it empty
3. Tap **Connect**. The browser opens the Authentik sign-in at `auth.nntin.xyz`. Sign in; the
   app comes back on its own (`ao-nntin://auth/callback`) and connects.

Your Authentik account must be in the group `ao-users`.

The app renews the 10-minute access token in the background with the refresh token
(30 days, renewed on use). Removing the machine in the app deletes its sign-in.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| *Password rejected* with an empty password | The address doesn't advertise Authentik: `https://ao.nntin.xyz/api/v1/identity` must show `"auth":{"type":"oidc",…}`. Check API port 443 and *Use TLS* on. |
| Browser stays on Authentik after signing in | The provider `ao-remote` must allow the redirect `ao-nntin://auth/callback` (blueprint `40-ao-remote-oidc.yaml` in nntin-labs). |
| Access denied after signing in | Your Authentik user isn't in `ao-users`. |
| *App not installed* when updating | The new APK is signed with a different key (for example after `~/.config/ao-android` was lost). Uninstall the app, then install the new APK and connect again. |
| Machine goes offline after a long break | The refresh token expired (30 days unused). Edit the machine and connect again; the app signs in again. |
