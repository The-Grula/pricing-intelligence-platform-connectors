# Grula ERP connectors

Copies prices from the [Grula Pricing Intelligence Platform](https://grula.net/en) into the price lists of your ERP, so that orders in the ERP cost what Grula says. For Odoo and Business Central, it can also send the prices of orders and invoices to Grula, which checks them.

| ERP | Versions | Setup |
| --- | --- | --- |
| Odoo | 19 | [docs/setup/odoo.md](docs/setup/odoo.md) |
| Microsoft Dynamics 365 Business Central | 28 and newer, online and on-premises | [docs/setup/business-central.md](docs/setup/business-central.md) |
| SAP Business One | 10.0 with Service Layer, on HANA or SQL Server | [docs/setup/sap-business-one.md](docs/setup/sap-business-one.md) |

## What it does

- It works out the prices of your customers and products in Grula and writes them into price lists it creates. Orders take their price from there, also when Grula can't be reached.
- Customers with the same prices share one price list.
- Discounts and Customer Deals are already in the copied price, with their Quantity Breaks.
- Odoo and Business Central get prices for the next 90 days, so a price change starts on its day. SAP Business One price lists have no dates, so there the connector has to run on the day of a change. Customer Deals with Quantity Breaks are written with their dates everywhere.
- It changes only its own price lists and, for the customers you choose, the field that says which price list applies. In SAP Business One it also writes special prices for Quantity Breaks. `hand-back` undoes this.

A price that depends on something known only on the order, such as the delivery method, can't be copied.

## Start

Try it on a test company or a copy of your database first. The commands are the same there.

1. Prepare the ERP as described in its setup guide.
2. Create a folder with a `connector.json`. The setup guide has an example.
3. In Grula, create a Personal Access Token for a Viewer.
4. Put the secrets into an env file, for example `connector.env`:

   ```
   GRULA_TOKEN=...
   ODOO_API_KEY=...
   ```

5. Build the image and check both connections:

   ```sh
   docker build -t grula-erp .
   docker run --rm --env-file connector.env -v "$PWD:/data" grula-erp check
   ```

   `check` writes a price into a price list of its own, reads it back and removes it.

6. See what would be copied, then copy it. No customer uses the new price lists yet.

   ```sh
   docker run --rm --env-file connector.env -v "$PWD:/data" grula-erp preview
   docker run --rm --env-file connector.env -v "$PWD:/data" grula-erp copy
   ```

7. Switch one customer over, enter an order for it and compare the prices with Grula. Then switch over the others.

   ```sh
   docker run --rm --env-file connector.env -v "$PWD:/data" grula-erp switch-over --customer C0001 --yes
   ```

8. Keep it running. It looks for changes every 15 minutes:

   ```sh
   docker run -d --name grula-erp --restart unless-stopped --env-file connector.env -v "$PWD:/data" grula-erp
   ```

Without Docker, Node.js 22 or newer is enough: `npm ci && npm run build`, then `node dist/main.js check --folder <path>`.

On Linux, the folder must be writable for user 1000, or add `--user "$(id -u):$(id -g)"`.

## Commands

| Command | What it does |
| --- | --- |
| `check` | Checks both connections, and writes, reads back and removes one price |
| `preview` | Shows what a copy would change |
| `copy` | Copies the prices once, or again and again with `--every <minutes>` |
| `switch-over` | Makes customers use their copied price list |
| `hand-back` | Gives customers the price list back they had before |
| `create-values` | Adds customers and products to Grula that it doesn't know yet. Needs the token of a Manager |
| `send-sales` | Sends the prices of orders and invoices to Grula once, or again and again with `--every <minutes>`. Needs the token of an Editor |

`switch-over`, `hand-back` and `create-values` only show what they would do until you add `--yes`. The first two need `--customer <code>`, which can be repeated, or `--all`.

## Configuration

```json
{
  "grula": { "environmentId": "..." },
  "erp": { "type": "odoo", "url": "https://example.odoo.com", "database": "example" },
  "timeZone": "Europe/Warsaw",
  "customers": { "filter": [["category_id.name", "=", "Dealer"]] },
  "products": { "filter": [["sale_ok", "=", true]] },
  "drivers": {
    "Product": { "product": "default_code" },
    "Client": { "customer": "ref" },
    "Country": { "customer": "country_id.code" },
    "Channel": { "value": "B2B" },
    "Delivery": { "leaveOut": true }
  }
}
```

- `drivers` says where the value of each driver in Grula comes from: a field of the customer, a field of the product, or a fixed value. With `leaveOut`, rules with this driver never apply to copied prices. The connector stops if your rules use a driver that isn't listed.
- Values must be the same as in Grula. Upper and lower case don't matter.
- `sales` is optional, and only for [checking orders and invoices](#check-orders-and-invoices).
- `customers` and `products` are optional. What a filter looks like is in the setup guide.
- `timeZone` is the time zone of your company.

## Check orders and invoices

`send-sales` sends the lines of confirmed orders, posted invoices and credit notes from Odoo or Business Central to the sales checks of Grula. Grula compares each net price with the price that was agreed for that customer on that day, and shows where in a sale it first went wrong. The connector changes nothing in the ERP for this, and it works without copying prices.

1. Prepare the ERP as described under "Check orders and invoices" in its setup guide. A user who can only read is enough.
2. In Grula, create a Personal Access Token for an Editor. A Viewer may not send lines.
3. Send the lines of today, then look at **Sales checks** in Grula:

   ```sh
   docker run --rm --env-file connector.env -v "$PWD:/data" grula-erp send-sales
   ```

4. Keep it running. It sends new and changed documents every 15 minutes:

   ```sh
   docker run -d --name grula-erp-sales --restart unless-stopped --env-file connector.env -v "$PWD:/data" grula-erp send-sales --every 15
   ```

It starts with the documents of the first day it runs. `--from 2026-01-31` goes further back, up to 13 months. The connector reads customers and products as they are today, so if a customer has moved to another group since then, an older line can show a difference that wasn't one.

The lines get their driver values from `drivers`. If a price depends on something on the order, such as the delivery method, add it under `sales`:

```json
"sales": {
  "drivers": {
    "Delivery": { "order": "Shipping Agent Code" }
  }
}
```

These entries replace those of the same drivers above, and only for sales checks. If a rule needs a driver whose value isn't known, Grula doesn't check the line and says which driver is missing. When you change a Driver Mapping, all lines are sent again.

What is sent:

- The number and day of the document, the customer number, the product number, quantity, currency, net price and the driver values. No names or addresses, unless you map a driver to a field that holds one.
- The price after line and invoice discounts, without tax, for the base unit of the product.
- Freight, services, down payments and discounts with a line of their own are sent too, but Grula doesn't check them.
- Of quotations and cancelled orders in Odoo only the number, so that Grula can close their cases.
- The filters for customers and products don't apply. All orders and invoices of the company are sent.

A credit note is counted with the invoice line it belongs to. If it doesn't name an invoice, or several different lines could be meant, Grula lists it as unchecked.

## Files in the folder

- `connector.json`: your configuration.
- `state.json`: which price list each customer had before, and until when sales were sent. **Back it up.** Without it, `hand-back` doesn't work.
- `report.json`: everything the last `preview` or `copy` found, including all Missing Prices and Competing Prices.

## When something isn't right

- **Missing Price**: Grula has no price, so the ERP has no copied one. If more than 5% of the prices in one list would disappear, nothing is changed. If that is right, run `copy --accept-missing` once.
- **Unmatched Value**: Grula doesn't know this customer or product. Check the Driver Mapping, or add it with `create-values`.
- **Competing Price**: the ERP has another price or discount that it would use instead. The customer isn't switched over until you remove it.
- **Taken off by hand**: someone changed the price list of a customer. The connector leaves the customer alone from then on.

The exit code is 0 for success, 2 for a wrong setup, 3 if the connector stopped to protect your prices, 4 if a system can't be reached and 1 for anything else.

## License

[MIT](LICENSE)
