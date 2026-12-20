# OmniRoute fixtures

Responses served by the test gateway (`tools/mock-omniroute.mjs`) in both live
checks. `${FUTURE_5H}`, `${FUTURE_7D}`, and `${PAST}` are replaced with
timestamps relative to the time of the request.

Fixtures must never contain real keys, ids, names, e-mail addresses, or
hostnames. To base a fixture on a real gateway response, record it with
`npm run livecheck:bb -- --gateway <url> --keys-file <file> --record <dir>`
(the recorder sanitizes and refuses anything that still looks like a secret),
then copy the relevant parts here and replace timestamps with the placeholders.
