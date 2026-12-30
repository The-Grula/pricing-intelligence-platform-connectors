namespace Grula.PriceCopy;

using Microsoft.Finance.Currency;
using Microsoft.Finance.GeneralLedger.Setup;
using Microsoft.Inventory.Item;
using Microsoft.Sales.Customer;
using Microsoft.Sales.Document;
using Microsoft.Sales.History;

permissionset 50142 "GRULA SALES"
{
    Caption = 'Grula connector, reads sales only';
    Assignable = true;
    Permissions = codeunit "Grula Data" = X,
                  codeunit "Grula Sales" = X,
                  tabledata Currency = R,
                  tabledata Customer = R,
                  tabledata "General Ledger Setup" = R,
                  tabledata Item = R,
                  tabledata "Sales Cr.Memo Header" = R,
                  tabledata "Sales Cr.Memo Line" = R,
                  tabledata "Sales Header" = R,
                  tabledata "Sales Invoice Header" = R,
                  tabledata "Sales Invoice Line" = R,
                  tabledata "Sales Line" = R,
                  tabledata "Sales Shipment Line" = R;
}
