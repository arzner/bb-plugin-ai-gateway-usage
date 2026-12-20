# OmniRoute fixtures

Responses served by the test gateway (`tools/mock-omniroute.mjs`) in both live
checks. The `demo-*.json` fixtures are the readings of the marketplace
screenshots (`tools/repo-images/demo-gateway.mjs`, see `docs/RELEASE.md`). `${FUTURE_5H}`, `${FUTURE_7D}`, and `${PAST}` are replaced with
timestamps relative to the time of the request.

Fixtures must never contain real keys, ids, names, e-mail addresses, or
hostnames. When a fixture is based on a real gateway response, rewrite every
identifier, name, label, and plan by hand and replace timestamps with the
placeholders. A sanitizing recorder is tracked in a separate issue.
