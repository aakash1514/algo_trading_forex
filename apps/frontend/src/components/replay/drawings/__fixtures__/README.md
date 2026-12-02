# Replay drawing fixtures

Real replay-service responses for `/api/replay/sessions/:id/drawings`, `/contract` and `/trades`, recorded by
`tools/replay-verify/src/record-drawing-fixtures.ts` against the running auth-service and replay-service, at commit
`2588797`, as a throwaway replayfixture_* user (deleted afterwards with `tools/ops/delete-verification-users.ts`).
Nothing here is written or edited by hand. Bodies are byte for byte; `manifest.json` has each sha256.

| File | What | HTTP | sha256 |
|---|---|---|---|
| drawings-get-200-empty.json | GET /sessions/:id/drawings of a new session | 200 | `78333a39fd1d98fe752dec363e36ab709ad8129c8fd8a4c4ff8a68e1c8bd3471` |
| drawings-put-200.json | PUT a trend line, a note and a long position from version 0 | 200 | `06f1db00c940a55c8dd3c42cfbcd8489cfb63a27fb3560eb8212ec9f61532b7d` |
| drawings-get-200-saved.json | GET after the save | 200 | `9de9aa96aa6879a8a412700182d3ab4b400941db428d0106a03b14ec5abb68a7` |
| drawings-put-400-pixels.json | PUT with pixel coordinates (x 350, y 212) as an anchor | 400 | `0d03d531c84edbd9ab5b123d34a00eaadf3625f5f401c2f1bb2c015b3409a009` |
| drawings-put-409-stale.json | PUT from version 0 after version 1 was saved (another tab) | 409 | `d252a8f588e491e4143e4b2a147157479a7f88fb8c2c5180cce733287aea1f03` |
| drawings-get-404.json | GET for a session that is not the user's | 404 | `53257d7707bc29a6e44446368b4c7681ece615ecc8a278104222b5988b948b20` |
| drawings-put-200-removed.json | PUT with the note removed from version 1 | 200 | `abd2b2c79a7459c2b721e651eaa86402ce9abbe504d4847eb1a27c0b15703c6d` |
| contract-200-eurusd.json | GET /sessions/:id/contract (EUR/USD) | 200 | `37b1b76ffb95e4fd74253abdacdb8e22aa6f7edd3936b4a5cc0f30fece3afb6d` |
| contract-404.json | GET /sessions/:id/contract for a session that is not the user's | 404 | `53257d7707bc29a6e44446368b4c7681ece615ecc8a278104222b5988b948b20` |
| trades-200-eurusd-levels.json | GET /sessions/:id/trades: a BUY and a SELL (1 lot, 8 pips to SL and TP) closed at their levels | 200 | `870467d358ed198f7e963760983d011afd2e3fca95e8de48cfe0c9f27108d7ce` |
| contract-200-usdjpy.json | GET /sessions/:id/contract (USD/JPY) | 200 | `33511d9441140cbf84456a90943e8021d0be4a10d2535d506c39e47bbeea4505` |
| trades-200-usdjpy-levels.json | GET /sessions/:id/trades: a BUY and a SELL (1 lot, 15 pips to SL and TP) closed at their levels | 200 | `cbbd95a9f333f15cdc0c847f3fe06c3ae3aa41393fa58c0e0f2d255a2cf9fc26` |
| contract-200-xauusd.json | GET /sessions/:id/contract (XAU/USD) | 200 | `6b089133957ee34543bcf55ac0ab2deebe40a9fd414d06f53eef1c941298187d` |
