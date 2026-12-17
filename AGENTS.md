# Agent instructions for bb-plugin-ai-gateway-usage

`AI Gateway Usage` (`bb-plugin-ai-gateway-usage`, plugin ID `ai-gateway-usage`) is a BB plugin that publishes AI gateway subscription quota windows, pool shares, and virtual-key budgets/spend directly into BB's built-in **Provider usage** card (`provider-usage.v1`).

Read `README.md` and `docs/ARCHITECTURE.md` before designing or changing code.

## Language and privacy

- Communicate with the owner (Alex) in Russian, concisely and action-first.
- Everything committed to this repository MUST be in English: code, comments, tests, commit messages, branch names, pull requests, `README.md`, `PLUGIN_OVERVIEW.md`, and `docs/`.
- This repository is intended to be public-ready (`arzner/bb-plugin-ai-gateway-usage`). Never commit private/internal hostnames, private IP addresses, real API keys, e-mail addresses, or environment-specific paths. Use neutral examples such as `https://gateway.example.com` and `sk-***`.

## Git and pull requests

- One task = one feature branch (`feat/...`, `fix/...`) = one pull request once a remote is configured. Never push directly to protected `main` without owner approval.
- No AI attribution anywhere: no `Co-Authored-By` trailers, no "Generated with ..." lines, and no session links in commits, pull requests, or comments.
- Never commit `node_modules/`, `dist/`, secrets, or sandbox dotfiles (`.bashrc`, `.profile`, `.zshrc`, `.zprofile`, `.gitconfig`, `.gitmodules`, `.mcp.json`, `.ripgreprc`, `.claude/`, `.idea/`, `.vscode/`). Stage files explicitly by path, never with `git add -A`.

## Security invariants

- Never require or store gateway admin/master/manage credentials on client BB machines. Every gateway adapter must operate strictly with least-privilege, read-only, or key-scoped self-service credentials.
- Keep manually configured credentials strictly in BB server-side secret settings (`secret: true`) and validate any optional local key-file readers against symlinks and unsafe permissions (`0600` regular files only).
- Parse all external HTTP payloads and persisted inputs at the boundary with Zod schemas and explicit timeouts. Never report missing or failed quota measurements as `0%`.

## Never touch the BB instance you work in

- The BB server running your agent thread listens on port `38886`. Do not install, reload, or mutate plugins on the live port `38886` instance without explicit owner approval; validate via unit tests (`vitest`), `tsc --noEmit`, `bb plugin build`, `bb plugin publish --check`, or an isolated throwaway BB data directory on another port.
