namespace Grula.PriceCopy;

using Microsoft.Finance.Currency;
using Microsoft.Finance.GeneralLedger.Setup;
using Microsoft.Finance.VAT.Setup;
using Microsoft.Inventory.Item;
using Microsoft.Pricing.PriceList;
using Microsoft.Sales.Customer;
using Microsoft.Sales.Pricing;

permissionset 50140 "GRULA PRICE COPY"
{
    Caption = 'Grula connector';
    Assignable = true;
    Permissions = codeunit "Grula Data" = X,
                  codeunit "Grula Price Copy" = X,
                  tabledata Currency = R,
                  tabledata Customer = RM,
                  tabledata "Customer Price Group" = RI,
                  tabledata "General Ledger Setup" = R,
                  tabledata Item = R,
                  tabledata "Item Unit of Measure" = R,
                  tabledata "Price List Header" = RIM,
                  tabledata "Price List Line" = RIMD,
                  tabledata "VAT Posting Setup" = R;
}
