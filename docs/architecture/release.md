# Release

How a change gets from a branch to phones. Three things reach prod, on three clocks: migrations and edge functions go live as soon as `npm run release` applies them, JavaScript reaches installed apps over the air, and native changes wait for App Store review. Migration rules for that gap: `docs/architecture/data-model.md`.

## `npm run release`

`scripts/release.mjs` is the only path to prod. `.claude/settings.json` and `.codex/rules/release.rules` block `gh pr merge`, pushing to `main` and `supabase db push` for agents. Any failing step stops the rest and says what to do. It is safe to rerun.

| Step | What it does |
|---|---|
| 1 | Merges `origin/main` into the branch |
| 2 | `npm run check` |
| 3 | `scripts/check-migrations.mjs --strict`: a destructive migration needs its `-- destructive-ok:` line |
| 4 | Re-dates new migration files older than prod's newest, rebuilds locally if it did, pushes the branch |
| 5 | Waits for CI (`.github/workflows/ci.yml`), applies migrations to prod, deploys changed edge functions |
| 6 | Squash-merges the PR, deletes the remote branch |
| 7 | Waits for the EAS workflow run on the merge commit (`confirmEas`) and reports it |

- A change to `supabase/functions/_shared/` redeploys every function (`changedFunctions`).
- `--dry-run` runs steps 1-4, which do commit and push, then step 5 as `db push --dry-run`, then stops.
- On `main`, it runs steps 1, 2, 3 and 5 only, to catch prod up. It deploys no functions there: it stops and lists any with commits newer than their deployed version (`checkFunctionsCatchUp`).
- A lock in the git common dir lets one release run at a time across worktrees.
- Settings live in `kit` in `package.json`: `prodProjectRef`, `deployFunctions`, `deploy`, `restoredMigrations`.
- Prod access uses `SUPABASE_ACCESS_TOKEN`, from the environment or from `.envrc` through direnv.
- The release, doctor and migration-check scripts use the CLI's `--linked`, `--local` and `--project-ref` flags. CLI 3.x still accepts them but warns on stderr that v4 removes them for `--remote`, so moving to CLI 4 means changing the scripts first.
- A CLI bump also runs `npx supabase stack update`, so `supabase/supabase.lock` (the local service versions) matches, or the doctor fails. When the new lock asks for a newer Postgres build, each folder's existing local database refuses to start; the doctor says to run `npm run db:destroy`, then `npm run db:start`.

## The deploy workflow

`.eas/workflows/deploy.yml` runs on EAS on every push to `main`. It is the Expo docs' deploy-to-production example, iOS jobs only.

- A `fingerprint` job hashes the native project.
- `get_ios_build` looks for a production build with that hash.
- A match means the change is JS-only: `publish_ios_update` publishes an OTA update to the `production` branch.
- No match means a native change: `build_ios` builds, and `submit_ios_build` submits to App Store Connect.

- `submit_ios_build` uploads the build to App Store Connect (`eas submit`). It doesn't submit it for review: that, the What's New text and the release are done by hand in App Store Connect.
- `ios.config.usesNonExemptEncryption: false` in `app.config.js` writes `ITSAppUsesNonExemptEncryption = false` to Info.plist, so App Store Connect doesn't ask the export compliance question for each build. It is native: changing it needs a store build.
- Step 7 of `npm run release` waits up to 75 minutes for the run and prints "Submitted to the App Store" when the submit job passed, "Deploy live" otherwise.

To pause shipping for a release, remove the three jobs after `get_ios_build` on that release's branch and say so at the top of the file; step 7 then prints "Deploy live" with nothing reaching phones.

## What can ship over the air

- `runtimeVersion` uses the `fingerprint` policy (`app.config.js`), so an update only reaches binaries with the same native hash.
- OTA can carry JS fixes, copy, styling, layouts and JS-layer assets such as the bundled KJV JSON.
- OTA can't carry native code or dependency changes, permission changes, or Expo SDK upgrades. Those need a new binary.
- The fingerprint hashes `patches/`, so a patch-package change routes the merge to a store build ([native-recorder.md](native-recorder.md#shipping)).
- Store policy still applies. Changes to the app's behavior need review, and the next native build bakes in all merged JS.
- `checkAutomatically` stays at its default, `ON_LOAD`, so users typically get an update on the second cold start.
- A feature named in What's New must be inside the store build, not only in a live update: the first launch after an App Store install runs the build's own JavaScript.
- Roll back with `eas update:rollback`, to the previous update or to the build's embedded bundle.
- A binary built before `expo-updates` was added can never receive an update.

## Versions

- `eas.json` has `appVersionSource: "remote"` and `autoIncrement` on the `production` profile, so EAS owns the build number. `ios.buildNumber` in `app.config.js` is ignored.
- `version` in `app.config.js` is the marketing version, and it changes the fingerprint, so bumping it routes that merge to a build.
- App Store Connect rejects an upload whose marketing version's train is closed, and the build number is used up anyway. Bump `version` before any native change that follows an approved release.
- `fingerprint.config.js` lists Expo's `balanced` preset skips plus `PackageJsonScriptsAll`, so a `package.json` scripts change ships over the air. A config's skips replace the preset's, so the preset's are listed too. `ExpoConfigVersions` is not skipped, which keeps the `version` rule above.
- EAS builds use the `auto` image, which follows the SDK (`sdk-58`: Xcode 27.1). `eas.json` pins none.
- The minimum iOS is 16.4 (from SDK 56). Phones below it keep the last build they installed and get no store or OTA update after it, so the server must keep answering that build (invariant 11).
- `eas.json` profiles: `development`, `simulator` (`npm run sim -- install`), `preview`, `production` (channel `production`). `npm run sim -- install --local` builds the same simulator dev client with the Mac's Xcode (`expo run:ios`), at no EAS build cost.

## What lives outside the repo

These were interactive steps with no repo artifact, so git can't show them:

- The GitHub repo is linked to the EAS project in the EAS dashboard. The GitHub app only delivers events; workflows run on EAS.
- The App Store Connect API key is configured through `eas credentials --platform ios`. `ascAppId` is in `eas.json`.

Which build and version is live on the App Store is in App Store Connect, not here.

Invite links depend on sendlabs.dev (repo `sendlabs-portfolio`, Vercel): it must serve
`/.well-known/apple-app-site-association` and `/bread/join/[code]` before an app version whose
invite message links there reaches anyone, OTA included. See
[navigation-and-routing.md](navigation-and-routing.md#deep-links).

Prod's `cron_secret` is in its Vault, set by hand (the SQL is in
[notifications.md](../features/notifications.md#cron-and-auth)). The release never writes Vault:
both `db push` calls in `migrate` pass `--skip-vault`. The `[db.vault]` value in
`supabase/config.toml` is public and only for local databases.

The `invite-handoff` function reads the `HANDOFF_SALT` secret (`supabase secrets set`) to key its
network hash. Setting it in prod needs Caelan's yes; until then it uses a plain hash. See
[edge-functions.md](edge-functions.md#secrets).

## Limits

- iOS only. Android isn't shipped, and the Expo example has matching jobs to add when it is.
- Production channel only: no preview or PR channels, no staged OTA rollout.
- No end-to-end tests in the workflow.
- EAS workflows have no shared configs and no matrix builds.

## Decisions

- 2026-08-15 · `fingerprint` runtime version policy · Safest against a forgotten version bump, and the same hash drives the build-or-OTA routing.
- 2026-08-15 · Base the workflow on the Expo deploy-to-production example, not a hand-rolled one · Less to get wrong.
- 2026-08-15 · iOS only · Android isn't shipped.
- 2026-11-22 · Skip `package.json` scripts in the fingerprint, keep `version` · A scripts-only merge (#76) forced a store build for nothing, and a forgotten version bump must still route to a store build.
- 2026-11-22 · No `image` pin in `eas.json` · `auto` follows the SDK, and a pin would need changing at every SDK upgrade.
- 2026-12-10 · `db push --skip-vault` · Otherwise the CLI copies the local `[db.vault]` values in `supabase/config.toml` into prod's Vault.
- 2026-12-10 · `usesNonExemptEncryption: false` · Bread's only encryption is standard HTTPS/TLS, which is exempt; without the key every build waited on "Missing Compliance".
