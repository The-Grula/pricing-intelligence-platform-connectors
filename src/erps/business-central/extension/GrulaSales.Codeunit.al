namespace Grula.PriceCopy;

using Microsoft.Inventory.Item;
using Microsoft.Sales.Customer;
using Microsoft.Sales.Document;
using Microsoft.Sales.History;

/// <summary>
/// The web service that lets the Grula connector read orders, invoices and credit memos. It changes nothing.
/// Requests and answers are JSON.
/// </summary>
codeunit 50142 "Grula Sales"
{
    Permissions = tabledata Customer = R,
                  tabledata Item = R,
                  tabledata "Sales Cr.Memo Header" = R,
                  tabledata "Sales Cr.Memo Line" = R,
                  tabledata "Sales Header" = R,
                  tabledata "Sales Invoice Header" = R,
                  tabledata "Sales Invoice Line" = R,
                  tabledata "Sales Line" = R,
                  tabledata "Sales Shipment Line" = R;

    var
        GrulaData: Codeunit "Grula Data";

    /// <summary>
    /// Released orders. An order that is being changed is read again once it is released.
    /// </summary>
    procedure ReadOrders(request: Text): Text
    var
        SalesHeader: Record "Sales Header";
        SalesLine: Record "Sales Line";
        Headers: RecordRef;
        Body: JsonObject;
        Records: JsonArray;
        Lines: JsonArray;
        Entry: JsonObject;
        Line: JsonObject;
        Left: Integer;
    begin
        Body.ReadFrom(request);
        Left := Body.GetInteger('limit');
        SalesHeader.SetRange("Document Type", SalesHeader."Document Type"::Order);
        SalesHeader.SetRange(Status, SalesHeader.Status::Released);
        SalesHeader.SetFilter("Order Date", '%1|>=%2', 0D, GrulaData.ToDate(Body.GetText('from')));
        SalesHeader.SetFilter("No.", '>%1', Body.GetText('after'));
        if Body.GetText('changedSince') <> '' then
            SalesHeader.SetFilter(SystemModifiedAt, '>=%1', ToDateTime(Body.GetText('changedSince')));

        if SalesHeader.FindSet() then
            repeat
                Clear(Lines);
                SalesLine.SetRange("Document Type", SalesHeader."Document Type");
                SalesLine.SetRange("Document No.", SalesHeader."No.");
                SalesLine.SetFilter(Type, '<>%1', SalesLine.Type::" ");

                if SalesLine.FindSet() then
                    repeat
                        Line := ToLine(SalesLine."Line No.", SalesLine.Type, SalesLine."No.", SalesLine."Quantity (Base)", SalesLine.Amount, Body);
                        Lines.Add(Line);
                    until SalesLine.Next() = 0;

                Headers.GetTable(SalesHeader);
                Entry := ToDocument(SalesHeader."No.", SalesHeader."Order Date", SalesHeader."Currency Code", SalesHeader."Bill-to Customer No.", Lines, Body);
                if SalesHeader."Order Date" = 0D then
                    Entry.Replace('day', Format(SalesHeader."Document Date", 0, 9));
                Entry.Add('orderFields', GrulaData.ReadFields(Headers, Body.GetArray('orderFields')));
                Records.Add(Entry);
                Left -= 1;
            until (Left = 0) or (SalesHeader.Next() = 0);

        exit(ToAnswer(Records, Left = 0));
    end;

    procedure ReadInvoices(request: Text): Text
    var
        SalesInvoiceHeader: Record "Sales Invoice Header";
        SalesInvoiceLine: Record "Sales Invoice Line";
        Headers: RecordRef;
        Body: JsonObject;
        Records: JsonArray;
        Lines: JsonArray;
        Entry: JsonObject;
        Line: JsonObject;
        Left: Integer;
    begin
        Body.ReadFrom(request);
        Left := Body.GetInteger('limit');
        SalesInvoiceHeader.SetFilter("Posting Date", '>=%1', GrulaData.ToDate(Body.GetText('from')));
        SalesInvoiceHeader.SetFilter("No.", '>%1', Body.GetText('after'));
        if Body.GetText('changedSince') <> '' then
            SalesInvoiceHeader.SetFilter(SystemModifiedAt, '>=%1', ToDateTime(Body.GetText('changedSince')));

        if SalesInvoiceHeader.FindSet() then
            repeat
                Clear(Lines);
                SalesInvoiceLine.SetRange("Document No.", SalesInvoiceHeader."No.");
                SalesInvoiceLine.SetFilter(Type, '<>%1', SalesInvoiceLine.Type::" ");

                if SalesInvoiceLine.FindSet() then
                    repeat
                        Line := ToLine(SalesInvoiceLine."Line No.", SalesInvoiceLine.Type, SalesInvoiceLine."No.", SalesInvoiceLine."Quantity (Base)", SalesInvoiceLine.Amount, Body);
                        AddOrderLine(Line, SalesInvoiceLine);
                        Lines.Add(Line);
                    until SalesInvoiceLine.Next() = 0;

                Headers.GetTable(SalesInvoiceHeader);
                Entry := ToDocument(SalesInvoiceHeader."No.", SalesInvoiceHeader."Posting Date", SalesInvoiceHeader."Currency Code", SalesInvoiceHeader."Bill-to Customer No.", Lines, Body);
                Entry.Add('orderNo', SalesInvoiceHeader."Order No.");
                Entry.Add('orderDay', Format(SalesInvoiceHeader."Order Date", 0, 9));
                Entry.Add('orderFields', GrulaData.ReadKnownFields(Headers, Body.GetArray('orderFields')));
                Records.Add(Entry);
                Left -= 1;
            until (Left = 0) or (SalesInvoiceHeader.Next() = 0);

        exit(ToAnswer(Records, Left = 0));
    end;

    procedure ReadCreditMemos(request: Text): Text
    var
        SalesCrMemoHeader: Record "Sales Cr.Memo Header";
        SalesCrMemoLine: Record "Sales Cr.Memo Line";
        Body: JsonObject;
        Records: JsonArray;
        Lines: JsonArray;
        Entry: JsonObject;
        Line: JsonObject;
        Left: Integer;
    begin
        Body.ReadFrom(request);
        Left := Body.GetInteger('limit');
        SalesCrMemoHeader.SetFilter("Posting Date", '>=%1', GrulaData.ToDate(Body.GetText('from')));
        SalesCrMemoHeader.SetFilter("No.", '>%1', Body.GetText('after'));
        if Body.GetText('changedSince') <> '' then
            SalesCrMemoHeader.SetFilter(SystemModifiedAt, '>=%1', ToDateTime(Body.GetText('changedSince')));

        if SalesCrMemoHeader.FindSet() then
            repeat
                Clear(Lines);
                SalesCrMemoLine.SetRange("Document No.", SalesCrMemoHeader."No.");
                SalesCrMemoLine.SetFilter(Type, '<>%1', SalesCrMemoLine.Type::" ");

                if SalesCrMemoLine.FindSet() then
                    repeat
                        Line := ToLine(SalesCrMemoLine."Line No.", SalesCrMemoLine.Type, SalesCrMemoLine."No.", SalesCrMemoLine."Quantity (Base)", SalesCrMemoLine.Amount, Body);
                        Lines.Add(Line);
                    until SalesCrMemoLine.Next() = 0;

                Entry := ToDocument(SalesCrMemoHeader."No.", SalesCrMemoHeader."Posting Date", SalesCrMemoHeader."Currency Code", SalesCrMemoHeader."Bill-to Customer No.", Lines, Body);
                Entry.Add('creditedInvoice', GetCreditedInvoice(SalesCrMemoHeader));
                Records.Add(Entry);
                Left -= 1;
            until (Left = 0) or (SalesCrMemoHeader.Next() = 0);

        exit(ToAnswer(Records, Left = 0));
    end;

    /// <summary>
    /// The item lines of these invoices, for credit memos that name the invoice only.
    /// </summary>
    procedure ReadInvoiceLines(request: Text): Text
    var
        SalesInvoiceLine: Record "Sales Invoice Line";
        Body: JsonObject;
        Token: JsonToken;
        Answer: JsonArray;
        Entry: JsonObject;
    begin
        Body.ReadFrom(request);

        foreach Token in Body.GetArray('numbers') do begin
            SalesInvoiceLine.SetRange("Document No.", Token.AsValue().AsText());
            SalesInvoiceLine.SetRange(Type, SalesInvoiceLine.Type::Item);

            if SalesInvoiceLine.FindSet() then
                repeat
                    Clear(Entry);
                    Entry.Add('invoice', SalesInvoiceLine."Document No.");
                    Entry.Add('line', SalesInvoiceLine."Line No.");
                    Entry.Add('no', SalesInvoiceLine."No.");
                    Entry.Add('quantity', SalesInvoiceLine."Quantity (Base)");
                    Entry.Add('amount', SalesInvoiceLine.Amount);
                    Answer.Add(Entry);
                until SalesInvoiceLine.Next() = 0;
        end;

        exit(GrulaData.ToText(Answer));
    end;

    /// <summary>
    /// Business Central deletes an order when all of it is invoiced, and also when someone cancels it.
    /// </summary>
    procedure FindDeletedOrders(request: Text): Text
    var
        SalesHeader: Record "Sales Header";
        SalesInvoiceLine: Record "Sales Invoice Line";
        Body: JsonObject;
        Token: JsonToken;
        Answer: JsonArray;
        Entry: JsonObject;
        OrderNo: Code[20];
    begin
        Body.ReadFrom(request);

        foreach Token in Body.GetArray('numbers') do begin
            OrderNo := CopyStr(Token.AsValue().AsText(), 1, MaxStrLen(OrderNo));

            if not SalesHeader.Get(SalesHeader."Document Type"::Order, OrderNo) then begin
                SalesInvoiceLine.SetRange("Order No.", OrderNo);
                Clear(Entry);
                Entry.Add('number', OrderNo);
                Entry.Add('isInvoiced', not SalesInvoiceLine.IsEmpty());
                Answer.Add(Entry);
            end;
        end;

        exit(GrulaData.ToText(Answer));
    end;

    local procedure ToDocument(DocumentNo: Code[20]; DocumentDate: Date; CurrencyCode: Code[10]; CustomerNo: Code[20]; Lines: JsonArray; Body: JsonObject) Entry: JsonObject
    var
        Customer: Record Customer;
        Customers: RecordRef;
    begin
        Customer.Get(CustomerNo);
        Customers.GetTable(Customer);
        Entry.Add('number', DocumentNo);
        Entry.Add('day', Format(DocumentDate, 0, 9));
        Entry.Add('currency', GrulaData.ToIsoCode(CurrencyCode));
        Entry.Add('customer', CustomerNo);
        Entry.Add('customerFields', GrulaData.ReadFields(Customers, Body.GetArray('customerFields')));
        Entry.Add('lines', Lines.Clone());
    end;

    local procedure ToLine(LineNo: Integer; LineType: Enum "Sales Line Type"; No: Code[20]; Quantity: Decimal; Amount: Decimal; Body: JsonObject) Line: JsonObject
    var
        Item: Record Item;
        Items: RecordRef;
    begin
        Line.Add('line', LineNo);
        Line.Add('no', No);
        Line.Add('quantity', Quantity);
        Line.Add('amount', Amount);

        if LineType = LineType::Item then
            if Item.Get(No) then begin
                Items.GetTable(Item);
                Line.Add('isItem', Item.Type <> Item.Type::Service);
                Line.Add('itemFields', GrulaData.ReadFields(Items, Body.GetArray('itemFields')));
                exit;
            end;

        Line.Add('isItem', false);
    end;

    local procedure AddOrderLine(Line: JsonObject; SalesInvoiceLine: Record "Sales Invoice Line")
    var
        SalesShipmentLine: Record "Sales Shipment Line";
    begin
        // An invoice for several shipments names the orders only through them.
        if SalesInvoiceLine."Order No." = '' then
            if SalesShipmentLine.Get(SalesInvoiceLine."Shipment No.", SalesInvoiceLine."Shipment Line No.") then begin
                SalesInvoiceLine."Order No." := SalesShipmentLine."Order No.";
                SalesInvoiceLine."Order Line No." := SalesShipmentLine."Order Line No.";
            end;

        Line.Add('orderNo', SalesInvoiceLine."Order No.");
        Line.Add('orderLine', SalesInvoiceLine."Order Line No.");
    end;

    local procedure GetCreditedInvoice(SalesCrMemoHeader: Record "Sales Cr.Memo Header"): Code[20]
    begin
        if SalesCrMemoHeader."Applies-to Doc. Type" = SalesCrMemoHeader."Applies-to Doc. Type"::Invoice then
            exit(SalesCrMemoHeader."Applies-to Doc. No.");
    end;

    local procedure ToAnswer(Records: JsonArray; HasMore: Boolean): Text
    var
        Answer: JsonObject;
    begin
        Answer.Add('records', Records);
        Answer.Add('hasMore', HasMore);
        exit(GrulaData.ToText(Answer));
    end;

    local procedure ToDateTime(Value: Text) Result: DateTime
    begin
        Evaluate(Result, Value, 9);
    end;
}
