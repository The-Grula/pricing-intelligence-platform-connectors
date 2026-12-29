# SAP Business One 10.0

Works with Service Layer on SAP HANA and on Microsoft SQL Server. Nothing has to be installed in SAP Business One.

1. Create a user for the connector with a license that allows Service Layer, and full authorization for business partners, items, price lists and special prices.
2. Make sure the connector reaches Service Layer, usually on port 50000.
3. Service Layer often has a certificate of its own. Export it as a PEM file into the folder of the connector and set `NODE_EXTRA_CA_CERTS=/data/sap.pem`.

```json
"erp": { "type": "sapBusinessOne", "url": "https://sap.example.com:50000/b1s/v2", "companyDatabase": "SBO_COMPANY", "user": "grula" }
```

- Set `SAP_PASSWORD`.
- **Filters** use the language of Service Layer: `"GroupCode eq 105"`. Without a filter, all customers and all sales items are chosen.
- **Fields** are the names in Service Layer, such as `CardCode`, `Country`, `ItemCode` or `ItemsGroupCode`. Your own fields start with `U_`.
- Every currency needs a three-letter international code under **Administration > Setup > Financials > Currencies**. Customers with "All Currencies" get prices in the local currency.
- Price lists hold today's price, because they have no dates. Keep the connector running, so that a price change in Grula arrives on its day.
- Quantity Breaks of Customer Deals become special prices of each customer, with their dates. After switching over the first customer with a Quantity Break, enter an order in every unit of measure you sell the item in, and compare the prices with Grula.
- An item without a price in Grula has the price 0 in the copied price list. Look at the Missing Prices in the report before you switch customers over.
- Blanket agreements, discount groups, special prices and a discount on the customer come before price lists or on top of them. The connector reports them as Competing Prices.
- Template bills of materials are left out and reported.
