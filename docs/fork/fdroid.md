# Fork builds in an F-Droid repo

`.github/workflows/fork-fdroid.yml` builds the phone APK on every push to
`feat/resumable-transcoded-downloads` (or on a manual run), signs it with the
fork's key and publishes it in an F-Droid repo on GitHub Pages. The repo keeps
the newest three APKs.

The fork build keeps upstream's package id, `com.fredrikburmester.streamyfin`,
so it replaces the official app. Its version name reads `<app version>-fork.<run>`
and its version code is `100000 + run number × 10 + attempt`.

## One-time setup

These steps need a person: they create secrets and change repository settings.
Run them from the fork's clone, with `gh` logged in to the account that owns
`NiklasSchubert/streamyfin`.

### 1. Create the two keystores

Keep both files and their passwords outside the repository, in a password
manager. Losing the app key means every user has to uninstall again; losing the
repo key means every client has to add the repo again.

```bash
# The key the APK is signed with. PKCS12 keeps one password for store and key.
keytool -genkeypair -v \
  -keystore streamyfin-fork-app.p12 -storetype PKCS12 \
  -alias streamyfin-fork -keyalg RSA -keysize 4096 -validity 10000 \
  -dname "CN=Niklas Schubert, O=Streamyfin fork"

# The key the F-Droid repo index is signed with.
keytool -genkeypair -v \
  -keystore fdroid-repo.p12 -storetype PKCS12 \
  -alias repokey -keyalg RSA -keysize 4096 -validity 10000 \
  -dname "CN=Streamyfin fork F-Droid repo"
```

`keytool` asks for a password for each store. With PKCS12 the key password is
the store password.

### 2. Add the secrets

```bash
base64 -w0 streamyfin-fork-app.p12 | gh secret set FORK_APP_KEYSTORE_BASE64 -R NiklasSchubert/streamyfin
gh secret set FORK_APP_KEYSTORE_PASSWORD -R NiklasSchubert/streamyfin   # prompts
gh secret set FORK_APP_KEY_PASSWORD -R NiklasSchubert/streamyfin        # same password
gh secret set FORK_APP_KEY_ALIAS -R NiklasSchubert/streamyfin --body streamyfin-fork

base64 -w0 fdroid-repo.p12 | gh secret set FDROID_REPO_KEYSTORE_BASE64 -R NiklasSchubert/streamyfin
gh secret set FDROID_REPO_KEYSTORE_PASSWORD -R NiklasSchubert/streamyfin  # prompts
gh secret set FDROID_REPO_KEY_PASSWORD -R NiklasSchubert/streamyfin       # same password
gh secret set FDROID_REPO_KEY_ALIAS -R NiklasSchubert/streamyfin --body repokey
```

On macOS use `base64 -i <file>` instead of `base64 -w0 <file>`.

### 3. Enable GitHub Pages

Settings → Pages → Build and deployment → Source: **GitHub Actions**. Or:

```bash
gh api -X POST repos/NiklasSchubert/streamyfin/pages -f build_type=workflow
```

Enabling Pages creates the `github-pages` environment, which by default only
lets the default branch deploy. Allow the work branch too:

Settings → Environments → github-pages → Deployment branches and tags → Add
rule → `feat/resumable-transcoded-downloads`. Or:

```bash
gh api -X POST repos/NiklasSchubert/streamyfin/environments/github-pages/deployment-branch-policies \
  -f name=feat/resumable-transcoded-downloads -f type=branch
```

If that call answers that custom policies are off, switch the environment to
"Selected branches and tags" in the settings page first.

### 4. Run the workflow

Push the branch, or start it by hand:

```bash
gh workflow run fork-fdroid.yml -R NiklasSchubert/streamyfin --ref feat/resumable-transcoded-downloads
```

The run's summary shows the repo address with its fingerprint. The repo lives at
`https://niklasschubert.github.io/streamyfin/repo`.

The fingerprint can also be read from the repo keystore:

```bash
keytool -exportcert -keystore fdroid-repo.p12 -alias repokey | sha256sum | cut -d' ' -f1 | tr a-f A-F
```

### 5. On the phone

1. Uninstall the official Streamyfin once. The fork is signed with another
   key, so Android refuses to install it over the official app. Downloads and
   settings of the official app are lost with it.
2. In F-Droid: Settings → Repositories → + → enter
   `https://niklasschubert.github.io/streamyfin/repo?fingerprint=<FINGERPRINT>`
   with the fingerprint from step 4.
3. Install "Streamyfin (fork)" from that repo. Later builds arrive as normal
   F-Droid updates.

## Limits

- Each arm64 APK is about 45 MB (upstream's arm64 CI artifacts on
  2026-12-02), so three stay far below the 1 GB a Pages site may have.
- Earlier APKs are taken from the published site on each run. If the site is
  deleted, the next run starts the repo again with only its own APK.
- Renaming the workflow file restarts the run number at 1; raise
  `VERSION_CODE_BASE` in the same change, or new builds are older than the
  installed one to Android.
