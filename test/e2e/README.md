# End-to-end tests

They run the connector against a real ERP and a real Grula on this computer. The price copy tests create orders in the ERP and compare every price with Grula. The sales tests plant wrong prices in orders and invoices, and expect Grula to find them.

## Odoo

1. Start the platform locally, with Customer Deals and sales checks turned on, and create an empty Environment. Every run needs a new one.
2. Start Odoo. The first start takes a few minutes:

   ```sh
   docker compose -f test/e2e/odoo/compose.yml up -d --wait
   docker compose -f test/e2e/odoo/compose.yml exec -T odoo odoo shell -d grula --db_host=db --db_user=odoo --db_password=odoo --no-http < test/e2e/odoo/prepare.py
   ```

   The last lines of the output are the `ODOO_API_KEY`, and the `ODOO_SALES_API_KEY` of a user who can only read sales.

3. Run the tests:

   ```sh
   export GRULA_API_URL=http://localhost:8095 GRULA_ENVIRONMENT_ID=... GRULA_E2E_TOKEN_FILE=... ODOO_API_KEY=...
   npm run e2e:odoo
   GRULA_ENVIRONMENT_ID=... ODOO_SALES_API_KEY=... npm run e2e:odoo-sales
   ```

## Business Central

It needs a local Business Central 28 with the demo company CRONUS International Ltd., its API, OData and development services turned on, and a user with the permission set SUPER. Grula is set up as above.

1. Compile the connector's extension and the one that prepares the demo company:

   ```sh
   bash src/erps/business-central/extension/build.sh
   al compile /project:test/e2e/business-central/setup /packagecachepath:build/symbols /out:build/GrulaTestSetup.app
   ```

2. Install both, for example through the development service:

   ```sh
   for app in build/GrulaPriceCopy.app build/GrulaTestSetup.app; do
     curl -f -u "$BC_USER:$BC_PASSWORD" -F "file=@$app" "http://127.0.0.1:7049/BC/dev/apps?SchemaUpdateMode=forcesync"
   done
   ```

3. Run the tests. They turn on the new sales pricing, and create a user for the connector with only the permission sets from the setup guide.

   ```sh
   export BC_URL=http://127.0.0.1:7048/BC BC_API_URL=http://127.0.0.1:7052/BC/api/v2.0 BC_USER=... BC_PASSWORD=...
   npm run e2e:business-central
   GRULA_ENVIRONMENT_ID=... npm run e2e:business-central-sales
   ```
