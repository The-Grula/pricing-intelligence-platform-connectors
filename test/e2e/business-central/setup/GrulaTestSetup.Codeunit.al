namespace Grula.EndToEndTest;

using Microsoft.Foundation.Shipping;
using Microsoft.Foundation.UOM;
using Microsoft.Inventory.Item;
using Microsoft.Pricing.PriceList;
using Microsoft.Sales.Customer;
using Microsoft.Sales.Document;
using Microsoft.Sales.History;
using Microsoft.Sales.Posting;
using System.Environment.Configuration;
using System.Integration;
using System.Security.AccessControl;

codeunit 50190 "Grula Test Setup"
{
    Subtype = Install;

    trigger OnInstallAppPerDatabase()
    var
        WebServiceManagement: Codeunit "Web Service Management";
    begin
        WebServiceManagement.CreateTenantWebService(5, Codeunit::"Grula Test Setup", 'GrulaTestSetup', true);
    end;

    /// <summary>
    /// What an administrator does in Feature Management.
    /// </summary>
    procedure EnablePriceLists()
    var
        FeatureKey: Record "Feature Key";
        FeatureDataUpdateStatus: Record "Feature Data Update Status";
        FeatureManagementFacade: Codeunit "Feature Management Facade";
    begin
        if FeatureManagementFacade.IsEnabled('SalesPrices') then
            exit;
        FeatureKey.Get('SalesPrices');
        FeatureKey.Enabled := FeatureKey.Enabled::"All Users";
        FeatureKey.Modify(true);
        FeatureManagementFacade.GetFeatureDataUpdateStatus(FeatureKey, FeatureDataUpdateStatus);
        FeatureDataUpdateStatus."Background Task" := false;
        FeatureDataUpdateStatus."Use Default Price Lists" := false;
        FeatureManagementFacade.UpdateData(FeatureDataUpdateStatus);
    end;

    procedure PrepareCustomer(customerNo: Code[20])
    var
        Customer: Record Customer;
        Example: Record Customer;
    begin
        Example.Get('10000');
        Customer.Get(customerNo);
        Customer.Validate("Gen. Bus. Posting Group", Example."Gen. Bus. Posting Group");
        Customer.Validate("VAT Bus. Posting Group", Example."VAT Bus. Posting Group");
        Customer.Validate("Customer Posting Group", Example."Customer Posting Group");
        Customer.Modify(true);
    end;

    /// <summary>
    /// Makes the item ready for orders, by the piece and in packs of six.
    /// </summary>
    procedure PrepareItem(itemNo: Code[20])
    var
        Item: Record Item;
        Example: Record Item;
        ItemUnitOfMeasure: Record "Item Unit of Measure";
        UnitOfMeasure: Record "Unit of Measure";
    begin
        Example.Get('1896-S');
        Item.Get(itemNo);
        Item.Validate("Gen. Prod. Posting Group", Example."Gen. Prod. Posting Group");
        Item.Validate("VAT Prod. Posting Group", Example."VAT Prod. Posting Group");
        if Item.IsInventoriableType() then
            Item.Validate("Inventory Posting Group", Example."Inventory Posting Group");
        if Item."Base Unit of Measure" = '' then
            Item.Validate("Base Unit of Measure", Example."Base Unit of Measure");
        Item.Modify(true);

        if not UnitOfMeasure.Get('GRULA6') then begin
            UnitOfMeasure.Code := 'GRULA6';
            UnitOfMeasure.Insert(true);
        end;
        ItemUnitOfMeasure.Validate("Item No.", itemNo);
        ItemUnitOfMeasure.Validate(Code, 'GRULA6');
        ItemUnitOfMeasure.Validate("Qty. per Unit of Measure", 6);
        ItemUnitOfMeasure.Insert(true);
    end;

    /// <summary>
    /// Enters an order like a person on the order page. The standard API can't set the order date, which decides the price.
    /// </summary>
    procedure EnterOrder(request: Text): Text
    var
        SalesHeader: Record "Sales Header";
        SalesLine: Record "Sales Line";
        Body: JsonObject;
        Line: JsonObject;
        Entry: JsonObject;
        Token: JsonToken;
        Lines: JsonArray;
        Answer: Text;
    begin
        Body.ReadFrom(request);
        SalesHeader."Document Type" := SalesHeader."Document Type"::Order;
        SalesHeader.Insert(true);
        SalesHeader.Validate("Sell-to Customer No.", CopyStr(Body.GetText('customer'), 1, 20));
        SalesHeader.Validate("Order Date", Body.GetDate('day'));
        SalesHeader.Modify(true);

        foreach Token in Body.GetArray('lines') do begin
            Line := Token.AsObject();
            SalesLine.Init();
            SalesLine."Document Type" := SalesHeader."Document Type";
            SalesLine."Document No." := SalesHeader."No.";
            SalesLine."Line No." += 10000;
            SalesLine.Validate(Type, SalesLine.Type::Item);
            SalesLine.Validate("No.", CopyStr(Line.GetText('item'), 1, 20));
            if Line.GetText('unit') <> '' then
                SalesLine.Validate("Unit of Measure Code", CopyStr(Line.GetText('unit'), 1, 10));
            SalesLine.Validate(Quantity, Line.GetDecimal('quantity'));
            SalesLine.Insert(true);
            Clear(Entry);
            Entry.Add('price', SalesLine."Unit Price");
            Entry.Add('discount', SalesLine."Line Discount %");
            Lines.Add(Entry);
        end;

        Lines.WriteTo(Answer);
        exit(Answer);
    end;

    /// <summary>
    /// Enters an order with prices typed in by hand, and releases it. Returns its number.
    /// </summary>
    procedure ReleaseOrder(request: Text): Text
    var
        SalesHeader: Record "Sales Header";
        SalesLine: Record "Sales Line";
        ReleaseSalesDocument: Codeunit "Release Sales Document";
        Body: JsonObject;
        Line: JsonObject;
        Token: JsonToken;
    begin
        Body.ReadFrom(request);
        SalesHeader."Document Type" := SalesHeader."Document Type"::Order;
        SalesHeader.Insert(true);
        SalesHeader.Validate("Sell-to Customer No.", CopyStr(Body.GetText('customer'), 1, 20));
        SalesHeader.Validate("Prices Including VAT", Body.GetBoolean('includesVat'));
        SalesHeader.Validate("Shipping Agent Code", CopyStr(Body.GetText('shippingAgent'), 1, 10));
        SalesHeader."External Document No." := SalesHeader."No.";
        SalesHeader.Modify(true);

        foreach Token in Body.GetArray('lines') do begin
            Line := Token.AsObject();
            SalesLine.Init();
            SalesLine."Document Type" := SalesHeader."Document Type";
            SalesLine."Document No." := SalesHeader."No.";
            SalesLine."Line No." += 10000;
            SalesLine.Validate(Type, SalesLine.Type::Item);
            SalesLine.Validate("No.", CopyStr(Line.GetText('item'), 1, 20));
            if Line.GetText('unit') <> '' then
                SalesLine.Validate("Unit of Measure Code", CopyStr(Line.GetText('unit'), 1, 10));
            SalesLine.Validate(Quantity, Line.GetDecimal('quantity'));
            SalesLine.Validate("Unit Price", Line.GetDecimal('price'));
            SalesLine.Validate("Line Discount %", Line.GetDecimal('discount'));
            SalesLine.Insert(true);
        end;

        if Body.GetBoolean('isReleased') then
            ReleaseSalesDocument.PerformManualRelease(SalesHeader);
        exit(SalesHeader."No.");
    end;

    /// <summary>
    /// Ships and invoices an order after a price was changed by hand. Returns the number of the invoice.
    /// </summary>
    procedure PostOrder(orderNo: Code[20]; itemNo: Code[20]; price: Decimal; quantityToShip: Decimal): Text
    var
        SalesHeader: Record "Sales Header";
        SalesLine: Record "Sales Line";
        ReleaseSalesDocument: Codeunit "Release Sales Document";
    begin
        SalesHeader.Get(SalesHeader."Document Type"::Order, orderNo);
        ReleaseSalesDocument.PerformManualReopen(SalesHeader);
        SalesLine.SetRange("Document Type", SalesHeader."Document Type");
        SalesLine.SetRange("Document No.", orderNo);
        SalesLine.SetRange("No.", itemNo);
        if SalesLine.FindFirst() then begin
            SalesLine.Validate("Unit Price", price);
            if quantityToShip > 0 then
                SalesLine.Validate("Qty. to Ship", quantityToShip);
            SalesLine.Modify(true);
        end;
        SalesHeader.Ship := true;
        SalesHeader.Invoice := true;
        Codeunit.Run(Codeunit::"Sales-Post", SalesHeader);
        exit(SalesHeader."Last Posting No.");
    end;

    /// <summary>
    /// What "Cancel" on a posted invoice does.
    /// </summary>
    procedure CancelInvoice(invoiceNo: Code[20])
    var
        SalesInvoiceHeader: Record "Sales Invoice Header";
        CorrectPostedSalesInvoice: Codeunit "Correct Posted Sales Invoice";
    begin
        SalesInvoiceHeader.Get(invoiceNo);
        CorrectPostedSalesInvoice.CancelPostedInvoice(SalesInvoiceHeader);
    end;

    procedure DeleteOrder(orderNo: Code[20])
    var
        SalesHeader: Record "Sales Header";
        ReleaseSalesDocument: Codeunit "Release Sales Document";
    begin
        SalesHeader.Get(SalesHeader."Document Type"::Order, orderNo);
        ReleaseSalesDocument.PerformManualReopen(SalesHeader);
        SalesHeader.Delete(true);
    end;

    procedure AddShippingAgent(agent: Code[10])
    var
        ShippingAgent: Record "Shipping Agent";
    begin
        if ShippingAgent.Get(agent) then
            exit;
        ShippingAgent.Code := agent;
        ShippingAgent.Insert(true);
    end;

    /// <summary>
    /// A price or a discount from outside the connector.
    /// </summary>
    procedure AddForAllCustomers(itemNo: Code[20]; price: Decimal; discountPercent: Decimal; includesVat: Boolean)
    var
        Example: Record Customer;
        PriceListHeader: Record "Price List Header";
        PriceListLine: Record "Price List Line";
    begin
        PriceListHeader.Validate("Price Type", PriceListHeader."Price Type"::Sale);
        PriceListHeader.Validate("Source Group", PriceListHeader."Source Group"::Customer);
        PriceListHeader.Validate("Source Type", PriceListHeader."Source Type"::"All Customers");
        PriceListHeader.Validate("Amount Type", PriceListHeader."Amount Type"::Any);
        PriceListHeader.Insert(true);
        PriceListLine.Init();
        PriceListLine."Price List Code" := PriceListHeader.Code;
        PriceListLine.CopyFrom(PriceListHeader);
        PriceListLine.Validate("Asset Type", PriceListLine."Asset Type"::Item);
        PriceListLine.Validate("Asset No.", itemNo);
        if discountPercent = 0 then begin
            PriceListLine.Validate("Amount Type", PriceListLine."Amount Type"::Price);
            PriceListLine.Validate("Unit Price", price);
        end else begin
            PriceListLine.Validate("Amount Type", PriceListLine."Amount Type"::Discount);
            PriceListLine.Validate("Line Discount %", discountPercent);
        end;
        if includesVat then begin
            Example.Get('10000');
            PriceListLine."Price Includes VAT" := true;
            PriceListLine."VAT Bus. Posting Gr. (Price)" := Example."VAT Bus. Posting Group";
        end;
        PriceListLine.Status := PriceListLine.Status::Active;
        PriceListLine.Insert(true);
        PriceListHeader.Status := PriceListHeader.Status::Active;
        PriceListHeader.Modify();
    end;

    procedure RemoveForAllCustomers(itemNo: Code[20])
    var
        PriceListLine: Record "Price List Line";
    begin
        PriceListLine.SetRange("Source Type", PriceListLine."Source Type"::"All Customers");
        PriceListLine.SetRange("Asset No.", itemNo);
        PriceListLine.DeleteAll();
    end;

    /// <summary>
    /// The user of the connector, with only the permission sets from the setup guide.
    /// </summary>
    procedure CreateConnectorUser(userName: Text[50]; password: Text; permissionSets: Text)
    var
        User: Record User;
        AccessControl: Record "Access Control";
        AggregatePermissionSet: Record "Aggregate Permission Set";
    begin
        User."User Security ID" := CreateGuid();
        User."User Name" := userName;
        User."License Type" := User."License Type"::"Full User";
        User.Insert(true);
        SetUserPassword(User."User Security ID", password);
        AccessControl.SetRange("User Security ID", User."User Security ID");
        AccessControl.DeleteAll(true);

        AggregatePermissionSet.SetFilter("Role ID", permissionSets);
        AggregatePermissionSet.FindSet();
        repeat
            AccessControl.Init();
            AccessControl."User Security ID" := User."User Security ID";
            AccessControl."Role ID" := AggregatePermissionSet."Role ID";
            AccessControl."App ID" := AggregatePermissionSet."App ID";
            AccessControl.Scope := AggregatePermissionSet.Scope;
            AccessControl.Insert(true);
        until AggregatePermissionSet.Next() = 0;
    end;
}
