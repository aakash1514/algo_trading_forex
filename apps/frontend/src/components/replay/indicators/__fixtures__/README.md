# Replay indicator fixtures

Real replay-service responses for `/api/replay/sessions/:id/indicators`, recorded by
`tools/replay-verify/src/record-indicator-fixtures.ts` against the running auth-service and replay-service, at commit
`e6309e8`, as a throwaway replayfixture_* user (deleted afterwards with `tools/ops/delete-verification-users.ts`).
Nothing here is written or edited by hand. Bodies are byte for byte; `manifest.json` has each sha256.

| File | What | HTTP | sha256 |
|---|---|---|---|
| indicators-get-200-empty.json | GET /sessions/:id/indicators of a new session | 200 | `145bceecc6d27469cbc7c8910627245968c9887e1f654e46441e90a5138a6c20` |
| indicators-put-200.json | PUT an EMA 20 and an RSI 14 from version 0 | 200 | `e9e892629249a7606bf24ab5cf6c7c1472ccbcc4454ca2d642dc826c99c89fe7` |
| indicators-get-200-saved.json | GET after the save | 200 | `00cbd0b54a80fd96481cb86a36903319f2af3c23791e85ff9fb10ef21c5f190f` |
| indicators-put-400-period.json | PUT with an EMA period of 0 | 400 | `13d8150feae7b8adb618214c95486fcab27172b7841f497b7dd917c429ad0eb7` |
| indicators-put-400-type.json | PUT with an unknown type (VWAP) | 400 | `db34577128abf718f29f9a282517fe28895ad0635387d8002bdd9120e8d07486` |
| indicators-put-409-stale.json | PUT from version 0 after version 1 was saved (another tab) | 409 | `18f764bf0ecfb1cc9a8abf115749091a1e644928cb46793e02c6cc56a1801cf7` |
| indicators-get-404.json | GET for a session that is not the user's | 404 | `53257d7707bc29a6e44446368b4c7681ece615ecc8a278104222b5988b948b20` |
| indicators-put-200-hidden.json | PUT with the EMA hidden from version 1 | 200 | `edcaf72acc9b0ff35450c39f76ea337f94b2659040869857c468cb174afa6067` |
