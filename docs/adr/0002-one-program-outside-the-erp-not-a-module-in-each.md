---
status: accepted
---

# One program outside the ERP, not a module in each

SAP Business One, Business Central and Odoo are each extended in their own language and packaging. Because prices are copied in advance (ADR-0001), almost nothing has to happen inside the ERP. We decided on one TypeScript program with an adapter per ERP, shipped as a Docker image that the customer runs. What makes prices right or wrong, such as grouping customers, dates and the checks before writing, then exists once and is tested once.

The customer runs it because SAP Business One and self-hosted Odoo usually sit behind a firewall. The program only calls out, to Grula and to the ERP, and asks for the Pricing Version instead of receiving webhooks.

## Considered Options

- **A native module per ERP**: rejected. The same rules would be written three times, in AL, Python and for SAP, and Odoo Online accepts no custom modules.
- **Running it in Grula's own cloud**: rejected. Customers would have to open their ERP to the internet and hand over its credentials.

## Consequences

- Business Central still needs a small AL extension, because its standard API has no price lists.
- Each customer has to keep a container running and update it.
