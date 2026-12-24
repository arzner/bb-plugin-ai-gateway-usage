# Releasing

A release is a version in `package.json` that reaches `main`. The `release`
job of `.github/workflows/ci.yml` then tags the commit `vX.Y.Z` and publishes
a GitHub release whose notes are the version's `CHANGELOG.md` section. The bb
marketplace lists the plugin from these tags and reads its screenshots from
the latest release only.

## In the release pull request

1. `package.json`: set `version`. Raise `engines.bb` only when the plugin
   needs a newer bb.
2. `CHANGELOG.md`: a new section on top, `## X.Y.Z (bb A.B.C)`, where `A.B.C`
   is the bb version the release was checked against (`livecheck:bb` runs
   that version by default). The release job copies this section, up to the
   next `## `, into the GitHub release.
3. Run every check:

   ```sh
   npm test && npm run typecheck && npm run build
   bb plugin publish --check
   npm run livecheck
   npm run livecheck:bb
   ```

   Before a release, also run `livecheck:bb` against a real gateway with
   dedicated test keys (see [docs/LIVECHECK.md](LIVECHECK.md)). Put only a sanitized summary into
   the pull request: no URLs, host names or keys. A release that changes no
   runtime code (`src/`, `server.ts`, `package.json` dependencies) may waive
   the real-gateway check; say so in the PR.
4. CI must be green (`check`, `livecheck` and `windows`).

## Screenshots and repository images

The marketplace gallery (`screenshots/`, listed in `bbMarketplace.screenshots`
of `package.json`), `docs/hero.png` (README header) and
`docs/social-preview.png` (1280x640; the maintainer uploads it under the
repository's Settings → Social preview) come from the throwaway bb of the
live check, never from any other bb:

```sh
npm run build
npm run livecheck:bb -- --keep   # leaves a throwaway bb on port 39906 and livecheck-report/kept-bb.json
npm run repo-images              # captures all six images from it
# then stop that bb with the command the live check printed
```

| Image | What it shows |
| --- | --- |
| `screenshots/provider-usage.png` | The Provider usage card, all accounts: Codex and Claude Code through `AI Gateway`, the list scrolling on to Antigravity |
| `screenshots/quota-shares.png` | The Claude Code tab: subscription windows, Quota Share slices, and the key's 7d spend |
| `screenshots/failed-readings.png` | A revoked Codex key and an Antigravity gateway error, shown as such and never as `0%` |
| `screenshots/plugin-settings.png` | The plugin's settings with `https://gateway.example.com` and masked keys |
| `docs/hero.png` | The card of each provider tab side by side, at 2x |
| `docs/social-preview.png` | The plugin's icon and name and the same three cards |

`tools/repo-images.mjs` runs headless Chrome (`/usr/bin/google-chrome`, or
`--chrome <path>` / `CHROME_PATH`) through `playwright-core`, a development
dependency only. The images are 1152x720 frames at 1.25x (1440x900 PNGs), in
English, light theme, UTC.

- **Which bb.** Once the throwaway bb has started and holds its demo project,
  and every check passed and bb is still serving when the live check ends
  (launcher running, the pid in `bb-app-runtime.json` alive, the server
  answering), `--keep` writes `livecheck-report/kept-bb.json` (mode `0600`,
  written to a new file and renamed into place, never through an existing
  file or symlink): the bb's port, its work and data directories and a
  random nonce, which is also in the name of the demo project
  (`livecheck-demo-<nonce>`). A run that fails (a busy port, a start timeout,
  a failed check, a bb that died) stops its bb, removes its directory, and
  leaves an earlier marker as it was. The script reads the marker (a regular
  file owned by you, mode `0600`), checks that the data directory's
  `bb-app-runtime.json` names the same port with a running pid, and refuses
  ports 38885-38887. Before anything that writes, the bb must list exactly
  one project, the demo project of that nonce at the marker's demo
  directory, and the data directory's `host-id` must be among its machines.
  Only that project's threads are archived. `--base` is optional and must
  name the same bb.
- **No other destination.** The script's own HTTP call (a preflight of `/`)
  never follows a redirect and refuses one. The bb CLI (as its server) and
  Chrome (as its only proxy: `--proxy-server` with `<-loopback>`, so loopback
  and WebSockets go through it too) reach bb only through a loopback guard
  proxy. It forwards to that one port only, answers any other destination
  (another port or host, a `CONNECT` elsewhere) with `403`, and every
  redirect (and any upgrade that is not a `101`) with `502`. Chrome's
  contexts block service workers and abort any other origin before it
  reaches the network.
- **Isolation.** The bb CLI and Chrome run with an allow-listed environment
  (no `BB_*`, provider, `XDG_*` or `GIT_*` variable, no directory of `~/.bb`
  on `PATH`) and the run's own empty HOME. The script refuses to run when a
  variable would make Playwright use a remote browser (`SELENIUM_REMOTE_URL`,
  `PW_TEST_CONNECT_*`, `PLAYWRIGHT_SERVICE_*`, ...) or `NODE_USE_ENV_PROXY`
  is set, and removes them, and `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and
  `NO_PROXY` (any case), before it loads Playwright or makes a request. Its
  own connections use explicit direct agents, never the global agent or
  `fetch()`. The run owns its cleanup and its signals (Playwright's own
  handlers are off): bb CLI calls (killed by process group, also on a
  timeout), Chrome, the proxy, the demo gateway and the temporary directory
  end on every exit path, `SIGINT`, `SIGTERM` and `SIGHUP` included.
- **What it changes there.** The machine is renamed to `workstation`, the
  demo project's threads are archived, and the plugin reads a local demo
  gateway (`tools/repo-images/demo-gateway.mjs`: the test gateway serving the
  neutral `tests/fixtures/omniroute/demo-*.json` fixtures for three random
  demo keys that are only ever shown masked), with local discovery off and
  no extra targets. For the failed readings, the demo gateway then answers
  the Codex key with `401` and the Antigravity key with `503`. For the
  settings page, the plugin points at `https://gateway.example.com`.
- **Text preflight.** Each frame is settled first (pointer away, a pause),
  then its text is checked, the frame is captured, and the same text is
  checked again before the file is written: the page title, the text, input
  values, placeholders and `title`, `alt` and `aria-label` attributes must
  not contain the machine's or user's name, the home directory, the git
  identity, a temporary path, the proxy's or demo gateway's address, a demo
  or live check key, or `livecheck`. The hero and the social preview are
  made from captured card frames that passed it. The preflight reads text,
  not pixels, and it matches only complete values of at least 4 characters,
  case-insensitively: a shorter value (a two-letter user name), a value the
  UI shortens or truncates, or a name that appears only in an image passes
  it. That is why the visual inspection below is mandatory.

**Release step: look at every final PNG** (`screenshots/*.png`,
`docs/hero.png`, `docs/social-preview.png`) before committing it: no e-mail
addresses, home paths, host or machine names, account names, real project or
thread names, or keys. Ship new images with a version bump:
`bb plugin publish --check` reports `Screenshots: 4`.

## After the merge

The maintainer squash-merges. On the push to `main` the `release` job runs
after `check`, `livecheck` and `windows` passed for that commit: it creates the annotated tag `vX.Y.Z`
on that commit (or accepts an existing tag that is on `main` with the same
version) and the GitHub release with the changelog section, unless that
release exists already. Re-running the job is safe. Bump the version for
every change that should reach users.
