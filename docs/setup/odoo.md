# Odoo 19

Works with Odoo Online (the Custom plan, which includes the external API), Odoo.sh and your own server. Nothing has to be installed in Odoo.

1. Turn on **Sales > Configuration > Settings > Pricelists**.
2. Make sure there is at least one price list of your own, such as "Default". Odoo gives it to customers without a price list.
3. Create a user for the connector with the right **Sales: Administrator**, and access to only the company whose prices are copied.
4. Sign in as this user and create an API key under **My Profile > Account Security**. Odoo's keys last three months at most, and the connector warns you two weeks before the end.

```json
"erp": { "type": "odoo", "url": "https://example.odoo.com", "database": "example" }
```

Add `"companyId"` if the user has access to several companies.

- Set `ODOO_API_KEY`.
- **Filters** are Odoo domains, such as `[["category_id.name", "=", "Dealer"]]`. Without a filter, all customers that have bought something or were created as customers, and all products that can be sold, are chosen.
- **Fields** are Odoo's technical names. A dot follows a link, as in `country_id.code`. `attribute:Color` is the value of a product attribute.
- The currency of a customer is the one of the price list they have. Without one it is the company's.
- Prices are per unit of measure of the product, and Odoo converts them for packs.
- Products whose sales price includes tax, and combos, are left out and reported.
- Promotions and loyalty programs can still lower a price on the order. The connector warns when there are any.

## Check orders and invoices

For `send-sales` alone, the user needs only the right **Sales: User: All Documents**, and the price list settings above don't matter.

- **Order fields** are the technical names of the sales order, such as `client_order_ref` or `carrier_id.name`: `"sales": { "drivers": { "Delivery": { "order": "carrier_id.name" } } }`.
- An order counts from the day it was confirmed, an invoice from its invoice date.
- The customer is the company, also when a contact of it ordered.
- An invoice line belongs to an order line if it was created from exactly one.
- Combos aren't checked, because Odoo splits their price among the parts.
