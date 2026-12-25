# Agent instructions for bb-plugin-ai-gateway-usage

A BB plugin (`AI Gateway Usage`, plugin ID `ai-gateway-usage`) that shows AI
gateway subscription quota windows, pool shares, and virtual-key spend in BB's
built-in **Provider usage** card (`provider-usage.v1`). Read `README.md` and
`docs/ARCHITECTURE.md` for how it works.

## Language and privacy

- Everything in the repository and on GitHub is strictly English-only: code,
  comments, tests, commit messages, branch names, GitHub issues, pull requests,
  `README.md`, `PLUGIN_OVERVIEW.md`, and `docs/`. Never add `.ru.md` files or
  bilingual sections.
- Never commit private/internal hostnames, private IP addresses, real API keys,
  e-mail addresses, or machine-specific paths. Use neutral examples such as
  `https://gateway.example.com` and `sk-***`.

## Work items

- Open work lives in GitHub issues of `arzner/bb-plugin-ai-gateway-usage`
  (`gh issue list`). A thread takes one issue; start by reading it and the
  issues it links.
- Something found on the way that is out of scope becomes a new issue, not an
  extra change in the current pull request.
- The pull request says `Closes #N`. An issue that needs a person (for example,
  a repository setting) is never closed by an agent.

## Git and pull requests

- One task = one branch = one pull request. Branch names: `feat/…`, `fix/…`,
  `release/…`. Rename the branch before the first commit.
- The maintainer squash-merges. Never merge unless the maintainer says so in
  the thread; never push to `main`.
- No AI attribution anywhere: no `Co-Authored-By` trailers, no "Generated
  with …" lines, no session links in commits, pull requests or comments.
- Never commit `node_modules/`, `dist/` or sandbox dotfiles that may appear in
  the worktree (`.bashrc`, `.profile`, `.zshrc`, `.zprofile`, `.gitconfig`,
  `.gitmodules`, `.mcp.json`, `.ripgreprc`, `.claude/`, `.idea/`, `.vscode/`).
  Stage files by path, not with `git add -A`.

## Security invariants

- Never require or store gateway admin, master, or `manage` credentials on
  client BB machines. Every gateway adapter operates strictly with
  least-privilege, read-only, or key-scoped self-service credentials.
- Keep configured credentials in BB server-side secret settings
  (`secret: true`) and check any optional local key-file readers with `lstat`
  (reject symlinks and files permissive beyond `0600`).
- Parse external HTTP responses and persisted inputs at the boundary with Zod
  schemas and explicit timeouts. Never report missing or failed quota readings
  as `0%`.

## Checks

```sh
npm test && npm run typecheck && npm run build
bb plugin publish --check
npm run livecheck            # built plugin in the SDK's fake host, test gateway
npm run livecheck:bb         # plugin installed into a throwaway bb, test gateway
```

Marketplace screenshots and repository images: `npm run livecheck:bb -- --keep`,
then `npm run repo-images` (see `docs/RELEASE.md`); look at every PNG before
committing it.

`livecheck:bb` starts bb on ports `39906`/`39907` (next to the i18n live check
on `39886`/`39887`) with its own data directory and a fake `HOME`, so it never
reads this machine's real gateway keys. It needs real loopback listeners: run
it outside the command sandbox if it cannot bind. The real-gateway mode
(`--gateway <url> --keys-file <0600 file>`) is for local runs with dedicated
test keys only, never CI; see `docs/LIVECHECK.md`.

CI (`.github/workflows/ci.yml`, jobs `check`, `livecheck` and `windows`) is the
gate on every pull request; `windows` runs the unit tests and the build on
Windows (declare POSIX-only tests with `it.skipIf(ON_WINDOWS)`, see
`tests/helpers/platform.ts`).
Bundled third-party code must be listed in `THIRD_PARTY_NOTICES.md`
(`npm run build`, then
`node scripts/bundle-inventory.mjs dist/server.js.map --check THIRD_PARTY_NOTICES.md`).

## Never touch the bb you work in

The bb that runs this agent listens on port `38886`. Do not install, reload or
configure the plugin there and do not point tools at it. Validate with unit
tests, `bb plugin build`, or `npm run livecheck:bb` (a throwaway bb on its own
ports and data directory).
