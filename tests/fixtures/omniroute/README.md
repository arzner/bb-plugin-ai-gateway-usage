# OmniRoute fixtures

Responses served by the test gateway (`tools/mock-omniroute.mjs`) in both live
checks. The `demo-*.json` fixtures are the readings of the marketplace
screenshots (`tools/repo-images/demo-gateway.mjs`, see `docs/RELEASE.md`). `${FUTURE_5H}`, `${FUTURE_7D}`, and `${PAST}` are replaced with
timestamps relative to the time of the request.

Fixtures must never contain real keys, ids, names, e-mail addresses, or
hostnames. To start a fixture from a real gateway response, record it:

```sh
npm run livecheck:bb -- --gateway <url> --keys-file <0600 file> --record <new dir>
```

The recorder (`tools/recording-sanitizer.mjs`) keeps only the fields the
plugin parses, only public enum values and window names, and turns every
identifier and free-text value into an alias (`conn-1`, `plan-1`, `window-1`);
it refuses a file that still contains a key, the gateway's host name, an
e-mail address, or a token-like string. The run also replays the recordings
through the built plugin and fails unless it shows the same windows. Review
each file anyway before copying it here, and replace timestamps with the
placeholders.
