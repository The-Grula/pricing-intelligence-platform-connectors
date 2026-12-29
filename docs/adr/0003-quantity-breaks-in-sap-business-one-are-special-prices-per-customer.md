---
status: accepted
---

# Quantity Breaks in SAP Business One are special prices per customer

Price lists in SAP Business One hold one price per item, without dates or quantities. Both exist in "period and volume discounts" per price list, but Service Layer can't update these (SAP describes it as a limitation in Note 3006734). So a Copied Price List there holds only the price of today, and a product with a Quantity Break also gets a special price for each switched-over customer of the Price Group, with all dates and quantities.

## Considered Options

- **Everything as special prices per customer**: rejected. It would keep the 90 days, but 500 customers with 2,000 items need a million records.
- **Leaving Quantity Breaks out**: rejected. The customers with a Customer Deal are the ones who would notice.

## Consequences

- In SAP Business One the connector has to run on the day a price changes. If it doesn't, yesterday's price stays.
- Special prices belong to one customer, so they are written at the Switch-over and removed at the Hand-back. The state file remembers which ones the connector wrote.
- A special price that someone else entered is a Competing Price and is never overwritten.
