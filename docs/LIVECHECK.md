# Live checks

Unit tests cover parsing and security rules; the live checks run the built
plugin end to end against a loopback test gateway, and, by hand before a
release, against a real OmniRoute.

| Command | What it runs | Where |
|---|---|---|
| `npm run livecheck` | the built plugin in the SDK's fake host, test gateway | locally and in CI (`check`) |
| `npm run livecheck:bb` | the plugin installed into a throwaway bb, test gateway | locally and in CI (`livecheck`) |
| `npm run livecheck:bb -- --gateway <url> --keys-file <file>` | the same against a real OmniRoute | locally, by hand, never in CI |

## Test gateway

The test gateway (`tools/mock-omniroute.mjs`) serves fixtures from `tests/fixtures/omniroute/`: Codex, Claude Code, and Antigravity windows, plus 401, 500, non-JSON, and out-of-range responses that must never show as `0%` (with an in-range twin of the out-of-range payload that must succeed).

## Throwaway bb

`livecheck:bb` starts bb (by default the version named in the newest `CHANGELOG.md` entry) on ports `39906`/`39907` with a temporary data directory and a fake `HOME` (provider variables such as `CODEX_HOME` and `OPENAI_*` are not passed through), installs the plugin from the checkout, and reads every resource with `bb plugin rpc call`. Codex and Antigravity keys come from secret settings, the Claude Code key only from the fake `HOME`'s standard discovery files, and the error scenarios from `0600` key files. It checks that no key appears in RPC output, plugin settings, plugin logs, or any log under bb's data directory, and deletes the fake `HOME` on every exit path, including signals. It refuses ports `38886`/`38887` (the bb you work in). Options: `--port`, `--bb-version`, `--bb-app`, `--out <dir>` (see below), `--keep` (test gateway only: once every check passed, leaves bb running with a demo project and writes `livecheck-report/kept-bb.json` for `npm run repo-images`; a failed run stops bb as usual).

## Real gateway

For the real-gateway mode, create dedicated key-scoped test keys in OmniRoute (`self:usage`, optionally `self:account-quota`, a minimal budget, nothing else) and put them in a `0600` dotenv file outside the repository: `OMNIROUTE_API_KEY` (Codex), `OMNIROUTE_CLAUDE_KEY` (Claude Code), `GEMINI_API_KEY` (Antigravity), any subset. The keys file is read like the plugin reads key files (no symlinks, private path, checked on the open descriptor), and the keys go into the fake `HOME`'s discovery files, never onto a command line. Every key must read usage successfully, or the run fails. The keys file takes bare `NAME=value` lines only, so the checked key is exactly the key sent. The plugin talks to the gateway through a local proxy that forwards only `/v1/me/status` and `/v1/me/quota/<provider>`, only with keys from the file, and never follows redirects; `--gateway` may not use a port of a bb on this machine. A key found anywhere in the output (also reformatted, for example in a plan label) fails the run without printing it.

## Recordings

`--record <dir>` (real-gateway mode only, a new or empty directory) also writes sanitized `0600` copies of the gateway's responses, as a starting point for fixtures: only the fields the plugin parses are kept, identifiers and free text become aliases, and fields the plugin reads meaning from keep only publicly known values, so a private window name, model version, or other unlisted value refuses the recording (naming the field, never the value). A response the plugin's own schema rejects, or a file that still contains a key, the gateway's host name, an e-mail address, or a token-like string, is refused too. The run waits for every proxied request, replays the recordings through the built plugin in the SDK's fake host, and writes them only when every resource shows the same reading: status, plan label (only its spend when the plan was aliased), and every window exactly (id, label, kind, model, percentage, reset, cost) after mapping the replay's aliases back to the values they replaced; a request after recording stopped fails the run. The files appear with one directory rename, all or none, at the very end of a run that passed. See [tests/fixtures/omniroute/README.md](../tests/fixtures/omniroute/README.md).

## In CI

The `livecheck` job runs `npm run livecheck:bb -- --out livecheck-report`
after `check` passed and uploads the report. `--out <dir>` writes
`report.md` (passed or failed, with the summary lines; keys redacted; a
failure's message stays in the CI log, since it may name local paths). A
failed report is written first, before any other check (`--out` is read
from the raw arguments, and must be given once), and replaced only by the
final one, so a run that stops early, also on invalid options or a refused
proxy variable, never leaves an earlier report. Every existing component of
the `--out` path must be a real directory (no symlinks); missing ones are
created `0700`. The file is written atomically (new `0600` file, then a
rename), never through an existing file or symlink.
For pull requests from this repository, `livecheck-comment` keeps one
comment with that report up to date; it never checks out or runs the pull
request's code. The release job needs `check`, `livecheck` and `windows`
(unit tests and build on Windows; there is no live check there).
