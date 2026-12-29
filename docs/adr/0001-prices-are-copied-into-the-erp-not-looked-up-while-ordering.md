---
status: accepted
---

# Prices are copied into the ERP, not looked up while someone enters an order

Grula computes a price for each combination of driver values and never lists them all, so the platform expects its clients to ask for each price (platform ADR-0004). The connectors do the opposite: they work out the prices in advance and write them into the ERP's own price lists, with start and end dates for the next 90 days. Orders then get their price from the ERP itself, also while Grula can't be reached, and nothing has to run inside order entry.

To keep the number of prices manageable, customers that no rule in Grula tells apart form one Price Group with one Copied Price List.

## Considered Options

- **Asking Grula for each order line**: rejected. It covers every rule and is never out of date, but order entry would depend on Grula and need code inside each ERP, which Odoo Online doesn't allow.
- **One price list per customer**: rejected. Most customers share their prices with others, and every extra list has to be written and kept in the ERP.
- **Today's prices only**: rejected. One missed run would leave last year's prices in place on 1 January.

## Consequences

- The ERP is behind Grula for a short time after each change. The connector compares the Pricing Version every 15 minutes and recalculates only if it went up, a new day began in the ERP or the configuration changed.
- The last known price has no end date. A longer outage then leaves the latest price in place instead of none, and rows aren't rewritten every day.
- Prices of the last 90 days stay in the Copied Price List, so a backdated document gets the price of its day.
- SAP Business One price lists have no dates, so they hold only the price of today. See ADR-0003.
- A rule that depends on something known only on the order, such as the delivery method, can't be copied. A run stops at a driver that has no Driver Mapping, unless it is left out on purpose.
- The connector has to change customer records: one field that says which price list applies. It remembers the old value, so a Hand-back can restore it.
- The copied price is already net of discounts, so ERP discounts on top are blocked where the ERP allows it and reported as Competing Prices elsewhere.
- An ERP day gets the price that applies at noon in the company's time zone. Grula's days are in UTC, but people schedule prices from their own midnight, and noon is right for both.
- Where Grula has no price, the copied one is removed and reported, and the ERP falls back to its own. If more than 5% of a Copied Price List would disappear in one run, the run stops and changes nothing.
- The ERP can hold a Competing Price. Business Central, for example, takes the lowest one that matches. The connector reports these prices without changing them, and doesn't switch a customer over until they are resolved.
