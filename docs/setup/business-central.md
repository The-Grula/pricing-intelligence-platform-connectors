# Business Central 28 and newer

1. Turn on **Feature Management > New sales pricing experience**, if it isn't on already.
2. Install the extension **Grula Price Copy**: upload `GrulaPriceCopy.app` under **Extension Management**. It adds one web service and one permission set, and no pages or tables. To build it yourself, run `src/erps/business-central/extension/build.sh`, which writes it to `build`.
3. Give the connector access.

## Online

1. In Microsoft Entra, register an app. Under **API permissions**, add **Dynamics 365 Business Central > Application permissions > API.ReadWrite.All** and grant admin consent. Create a client secret.
2. In Business Central, open **Microsoft Entra Applications**, add the client ID, set the state to **Enabled**, and assign the permission sets **GRULA PRICE COPY** and **D365 READ**.

```json
"erp": { "type": "businessCentral", "tenantId": "...", "environment": "Production", "company": "My Company" }
```

Set `BC_CLIENT_ID` and `BC_CLIENT_SECRET`.

## On-premises

1. Create a user with the permission sets **GRULA PRICE COPY** and **D365 READ**, and a web service access key.
2. Turn on OData Services for the server instance.

```json
"erp": { "type": "businessCentral", "url": "https://bc.example.com:7048/BC", "company": "My Company" }
```

Set `BC_USER` and `BC_PASSWORD` (the web service access key).

## Good to know

- **Filters** name fields and use Business Central's filter language: `{ "Customer Posting Group": "DOMESTIC", "Blocked": " " }`.
- **Fields** are the English field names of the tables Customer and Item, such as `No.` or `Country/Region Code`. Fields of other extensions work too.
- Every Price Group becomes a Customer Price Group and a price list with the same code, such as `G1A2B3C4D`. A customer who already had a Customer Price Group gets it back with `hand-back`.
- Prices are per base unit of measure, and Business Central converts them.
- Business Central always takes the lowest price that matches. The connector reports every price of another price list that is lower than Grula's, also one that is lower only without VAT or after a line discount, and Quantity Breaks whose price goes up. Line and invoice discounts are turned off for copied prices.
- Business Central prices an order by its **Order Date**. Its standard API stores `orderDate` only as the document date, so an order imported that way gets the price of the day it is imported.
