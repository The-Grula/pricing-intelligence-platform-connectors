# Working on this repository

- Use the words in `GLOSSARY.md`, also in commands and messages. The decisions behind the design are in `docs/adr`.
- `src/price-copy.ts` works out the prices, `src/sales.ts` turns documents into Sales Lines, `src/connector.ts` does the rest, and `src/erps` holds one folder per ERP with its adapter. An adapter knows nothing about Grula. The Business Central folder also holds the extension that is installed there.
- `test/fakes` holds the fake systems for the unit tests, and `test/e2e` the tests against real ones. Everything that is generated goes to `dist` or `build`.
- A wrong price is worse than no price. When something can't be known for sure, stop or report it.
- The connector changes only price lists it created, and one field of customers who were switched over. `send-sales` only reads, and has to work with a user who can't write.
- No runtime dependencies, no `any`, no dead code, and comments only where the code can't say why.
- Before you finish, run `npm run typecheck` and `npm test`. If you changed the extension, run `src/erps/business-central/extension/build.sh`.
- `test/fakes/fake-business-central.ts` and `test/fakes/fake-service-layer.ts` price orders by the rules of the ERP. Change them only when the ERP behaves differently, not to make a test pass.
- `npm run e2e:odoo` and `npm run e2e:business-central`, and both with `-sales` at the end, change data in Grula and in the ERP. They refuse anything but a local Grula. See `test/e2e/README.md`.
