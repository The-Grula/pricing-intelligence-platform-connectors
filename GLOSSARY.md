# Grula ERP connectors

Copies Grula's prices into the price lists of a company's ERP system, and sends the prices of its orders and invoices to Grula. Words such as Price List, Customer Deal, Pricing Date, Pricing Version, Sales Line, Sales Step and Discrepancy Case mean what the Pricing Intelligence Platform's glossary says.

## Language

**Price Copy**:
The prices of one Environment, written into an ERP as dated prices for the chosen customers and products.
_Avoid_: Sync, export, price import

**Copied Price List**:
A price list in the ERP that the connector created and keeps up to date. The connector changes no other price list, and a manual change in this one doesn't last.
_Avoid_: Grula price list, managed list; also not a Price List, which is in Grula

**Price Group**:
The customers who pay in the same currency and get the same price for every product, because no rule in Grula tells them apart. They share one Copied Price List.
_Avoid_: Customer group, segment, Customer Price Group (Business Central's own term)

**Unmatched Value**:
A customer or product in the ERP that has no equal driver value in Grula.
_Avoid_: Unknown customer, missing item, mapping error

**Missing Price**:
A chosen product for which Grula gives a Price Group no price. It is left out of the Copied Price List and reported, never copied as zero.
_Avoid_: Null price, gap, error

**Competing Price**:
A price the ERP already had that it would use instead of the copied one.
_Avoid_: Conflict, duplicate price, old price

**Switch-over**:
The moment a customer's record in the ERP is first pointed at a Copied Price List. A person starts it after seeing a preview; later moves between Price Groups happen by themselves.
_Avoid_: Activation, go-live, assignment

**Hand-back**:
Undoing a customer's Switch-over, so that the ERP uses the price list it had before.
_Avoid_: Release, which is a Price Release in Grula; rollback, undo

**Driver Mapping**:
What says where each driver's value comes from in the ERP: a customer field, a product field, a fixed value or, for Sales Lines only, an order field. A driver can be left out on purpose. Its rules then never apply to copied prices, and Sales Lines that need it can't be checked.
_Avoid_: Field mapping, configuration
