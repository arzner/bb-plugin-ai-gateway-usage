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
plugin parses. Identifiers and free text always become aliases (`conn-x1`,
`pool-x1`, `plan-x1`). Fields the plugin reads meaning from (providers, metrics,
window and model names, units, share status) keep only values from explicit
lists; any other value refuses the recording and names the field, never the
value: extend the list in the recorder when a new public name appears.
Timestamps are re-serialized. A response the plugin's own schema rejects,
or a recording that still contains a key, the gateway's host name, an e-mail
address, or a token-like string, is refused. The run replays the recordings
through the built plugin and writes them only when every reading is the
same once the replay's aliases (`pool-x1`, numbers from 9001; never equal
to or part of any value of the run, nor an implicit slot) are mapped back to
the values they replaced. Review each file anyway before copying it here, and replace
timestamps with the placeholders.
