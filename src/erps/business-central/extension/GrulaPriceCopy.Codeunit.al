namespace Grula.PriceCopy;

using Microsoft.Finance.Currency;
using Microsoft.Finance.GeneralLedger.Setup;
using Microsoft.Finance.VAT.Setup;
using Microsoft.Inventory.Item;
using Microsoft.Pricing.Asset;
using Microsoft.Pricing.Calculation;
using Microsoft.Pricing.PriceList;
using Microsoft.Pricing.Source;
using Microsoft.Sales.Customer;
using Microsoft.Sales.Pricing;

/// <summary>
/// The web service of the Grula connector. Every procedure is one transaction. Requests and answers are JSON.
/// </summary>
codeunit 50140 "Grula Price Copy"
{
    Permissions = tabledata Currency = R,
                  tabledata Customer = RM,
                  tabledata "Customer Price Group" = RI,
                  tabledata "General Ledger Setup" = R,
                  tabledata Item = R,
                  tabledata "Item Unit of Measure" = R,
                  tabledata "Price List Header" = RIM,
                  tabledata "Price List Line" = RIMD,
                  tabledata "VAT Posting Setup" = R;

    var
        NotOursErr: Label '%1 is not a price list of the Grula connector.', Comment = '%1 - price list code';
        UnknownFieldErr: Label '%1 has no field "%2".', Comment = '%1 - table name, %2 - field name';
        UnknownCurrencyErr: Label 'There is no currency with the ISO code %1.', Comment = '%1 - currency code';
        CodePatternTok: Label 'G????????', Locked = true;

    procedure ReadCompany(): Text
    var
        PriceCalculationMgt: Codeunit "Price Calculation Mgt.";
        Answer: JsonObject;
    begin
        Answer.Add('currency', GetLocalCurrency());
        Answer.Add('usesPriceLists', PriceCalculationMgt.IsExtendedPriceCalculationEnabled());
        Answer.Add('unitPriceDecimals', GetUnitPriceDecimals());
        exit(ToText(Answer));
    end;

    procedure ReadCustomers(request: Text): Text
    var
        Customer: Record Customer;
        Answer: JsonObject;
        Records: JsonArray;
        Customers: RecordRef;
        Entry: JsonObject;
        Left: Integer;
    begin
        Customers.Open(Database::Customer);
        Left := ApplyRequest(Customers, Customer.FieldNo("No."), request);

        if Customers.FindSet() then
            repeat
                Customers.SetTable(Customer);
                Clear(Entry);
                Entry.Add('code', Customer."No.");
                Entry.Add('name', Customer.Name);
                Entry.Add('currency', ToIsoCode(Customer."Currency Code"));
                Entry.Add('priceGroup', Customer."Customer Price Group");
                Entry.Add('discountGroup', Customer."Customer Disc. Group");
                Entry.Add('fields', ReadFields(Customers, request));
                Records.Add(Entry);
                Left -= 1;
            until (Left = 0) or (Customers.Next() = 0);

        Answer.Add('records', Records);
        Answer.Add('hasMore', Left = 0);
        exit(ToText(Answer));
    end;

    procedure ReadItems(request: Text): Text
    var
        Item: Record Item;
        Answer: JsonObject;
        Records: JsonArray;
        Items: RecordRef;
        Entry: JsonObject;
        Left: Integer;
    begin
        Items.Open(Database::Item);
        Left := ApplyRequest(Items, Item.FieldNo("No."), request);

        if Items.FindSet() then
            repeat
                Items.SetTable(Item);
                Clear(Entry);
                Entry.Add('code', Item."No.");
                Entry.Add('name', Item.Description);
                Entry.Add('fields', ReadFields(Items, request));
                Records.Add(Entry);
                Left -= 1;
            until (Left = 0) or (Items.Next() = 0);

        Answer.Add('records', Records);
        Answer.Add('hasMore', Left = 0);
        exit(ToText(Answer));
    end;

    procedure ReadPriceLists(): Text
    var
        PriceListHeader: Record "Price List Header";
        Answer: JsonArray;
        Entry: JsonObject;
    begin
        PriceListHeader.SetFilter(Code, CodePatternTok);
        PriceListHeader.SetRange(Status, PriceListHeader.Status::Active);

        if PriceListHeader.FindSet() then
            repeat
                Clear(Entry);
                Entry.Add('code', PriceListHeader.Code);
                Entry.Add('name', PriceListHeader.Description);
                Answer.Add(Entry);
            until PriceListHeader.Next() = 0;

        exit(ToText(Answer));
    end;

    procedure CreatePriceList(request: Text): Text
    var
        CustomerPriceGroup: Record "Customer Price Group";
        PriceListHeader: Record "Price List Header";
        Body: JsonObject;
        PriceListCode: Code[10];
    begin
        Body.ReadFrom(request);
        PriceListCode := CopyStr(Body.GetText('code'), 1, MaxStrLen(PriceListCode));

        if not CustomerPriceGroup.Get(PriceListCode) then begin
            CustomerPriceGroup.Init();
            CustomerPriceGroup.Code := PriceListCode;
            CustomerPriceGroup.Description := CopyStr(Body.GetText('name'), 1, MaxStrLen(CustomerPriceGroup.Description));
            CustomerPriceGroup."Allow Line Disc." := false;
            CustomerPriceGroup."Allow Invoice Disc." := false;
            CustomerPriceGroup.Insert(true);
        end;

        if PriceListHeader.Get(PriceListCode) then begin
            GetOurPriceList(PriceListHeader, PriceListCode);
            PriceListHeader.Status := PriceListHeader.Status::Active;
            PriceListHeader.Modify(true);
            exit(PriceListCode);
        end;

        PriceListHeader.Init();
        PriceListHeader.Code := PriceListCode;
        PriceListHeader.Description := CustomerPriceGroup.Description;
        PriceListHeader."Price Type" := PriceListHeader."Price Type"::Sale;
        PriceListHeader."Amount Type" := PriceListHeader."Amount Type"::Price;
        PriceListHeader."Source Group" := PriceListHeader."Source Group"::Customer;
        PriceListHeader."Source Type" := PriceListHeader."Source Type"::"Customer Price Group";
        PriceListHeader."Source No." := PriceListCode;
        PriceListHeader."Filter Source No." := PriceListCode;
        PriceListHeader."Assign-to No." := PriceListCode;
        PriceListHeader."Source ID" := CustomerPriceGroup.SystemId;
        PriceListHeader."Currency Code" := FindCurrency(Body.GetText('currency'));
        PriceListHeader.Insert(true);
        PriceListHeader."Allow Line Disc." := false;
        PriceListHeader."Allow Invoice Disc." := false;
        PriceListHeader.Status := PriceListHeader.Status::Active;
        PriceListHeader.Modify(true);
        exit(PriceListCode);
    end;

    procedure ReadPrices(request: Text): Text
    var
        PriceListLine: Record "Price List Line";
        Body: JsonObject;
        Answer: JsonObject;
        Records: JsonArray;
        Entry: JsonObject;
        Left: Integer;
    begin
        Body.ReadFrom(request);
        PriceListLine.SetRange("Price List Code", Body.GetText('priceList'));
        PriceListLine.SetFilter("Line No.", '>%1', Body.GetInteger('after'));
        Left := Body.GetInteger('limit');

        if PriceListLine.FindSet() then
            repeat
                Clear(Entry);
                Entry.Add('line', PriceListLine."Line No.");
                Entry.Add('item', PriceListLine."Asset No.");
                Entry.Add('minQuantity', PriceListLine."Minimum Quantity");
                Entry.Add('from', Format(PriceListLine."Starting Date", 0, 9));
                Entry.Add('to', Format(PriceListLine."Ending Date", 0, 9));
                Entry.Add('price', PriceListLine."Unit Price");
                Entry.Add('isOwn', IsInOurForm(PriceListLine));
                Records.Add(Entry);
                Left -= 1;
            until (Left = 0) or (PriceListLine.Next() = 0);

        Answer.Add('records', Records);
        Answer.Add('hasMore', Left = 0);
        exit(ToText(Answer));
    end;

    procedure ChangePrices(request: Text): Text
    var
        PriceListHeader: Record "Price List Header";
        PriceListLine: Record "Price List Line";
        Body: JsonObject;
        Token: JsonToken;
        Change: JsonObject;
        NextLineNo: Integer;
    begin
        Body.ReadFrom(request);
        GetOurPriceList(PriceListHeader, CopyStr(Body.GetText('priceList'), 1, MaxStrLen(PriceListHeader.Code)));
        PriceListLine.LockTable();

        foreach Token in Body.GetArray('remove') do begin
            PriceListLine.Get(PriceListHeader.Code, Token.AsValue().AsInteger());
            PriceListLine.Delete(false);
        end;

        foreach Token in Body.GetArray('update') do begin
            Change := Token.AsObject();
            PriceListLine.Get(PriceListHeader.Code, Change.GetInteger('line'));
            SetPrice(PriceListLine, Change);
            PriceListLine.Modify(false);
        end;

        PriceListLine.Reset();
        PriceListLine.SetRange("Price List Code", PriceListHeader.Code);
        if PriceListLine.FindLast() then
            NextLineNo := PriceListLine."Line No.";

        foreach Token in Body.GetArray('add') do begin
            Change := Token.AsObject();
            NextLineNo += 1;
            InitLine(PriceListLine, PriceListHeader, NextLineNo, CopyStr(Change.GetText('item'), 1, 20));
            PriceListLine."Minimum Quantity" := Change.GetDecimal('minQuantity');
            SetPrice(PriceListLine, Change);
            PriceListLine.Insert(false);
        end;

        exit('');
    end;

    procedure IsPriceListInUse(request: Text): Boolean
    var
        Customer: Record Customer;
    begin
        Customer.SetRange("Customer Price Group", request);
        exit(not Customer.IsEmpty());
    end;

    /// <summary>
    /// Keeps the price list and its Customer Price Group without prices, because open orders can still name the group.
    /// </summary>
    procedure RetirePriceList(request: Text): Text
    var
        PriceListHeader: Record "Price List Header";
        PriceListLine: Record "Price List Line";
    begin
        GetOurPriceList(PriceListHeader, CopyStr(request, 1, MaxStrLen(PriceListHeader.Code)));
        PriceListLine.SetRange("Price List Code", PriceListHeader.Code);
        PriceListLine.DeleteAll(false);
        PriceListHeader.Status := PriceListHeader.Status::Inactive;
        PriceListHeader.Modify(true);
        exit('');
    end;

    procedure AssignPriceList(request: Text): Text
    var
        Customer: Record Customer;
        Body: JsonObject;
    begin
        Body.ReadFrom(request);
        Customer.Get(Body.GetText('customer'));
        Customer.Validate("Customer Price Group", CopyStr(Body.GetText('priceGroup'), 1, MaxStrLen(Customer."Customer Price Group")));
        Customer.Modify(true);
        exit('');
    end;

    /// <summary>
    /// Active sales prices and discounts of items that do not come from a Customer Price Group. Business Central takes the lowest price
    /// of all of them, after the discount if the line with the price allows one.
    /// </summary>
    procedure ReadOtherPrices(request: Text): Text
    var
        Item: Record Item;
        PriceListLine: Record "Price List Line";
        ItemUnitOfMeasure: Record "Item Unit of Measure";
        Body: JsonObject;
        Answer: JsonObject;
        Records: JsonArray;
        Entry: JsonObject;
        QuantityPerUnit: Decimal;
        Skip: Integer;
        Left: Integer;
    begin
        Body.ReadFrom(request);
        Skip := Body.GetInteger('skip');
        Left := Body.GetInteger('limit');
        PriceListLine.SetRange(Status, PriceListLine.Status::Active);
        PriceListLine.SetRange("Price Type", PriceListLine."Price Type"::Sale);
        PriceListLine.SetFilter("Source Type", '%1|%2|%3|%4|%5', PriceListLine."Source Type"::"All Customers", PriceListLine."Source Type"::Customer, PriceListLine."Source Type"::"Customer Disc. Group", PriceListLine."Source Type"::Contact, PriceListLine."Source Type"::Campaign);
        PriceListLine.SetFilter("Asset Type", '%1|%2', PriceListLine."Asset Type"::Item, PriceListLine."Asset Type"::"Item Discount Group");
        PriceListLine.SetFilter("Ending Date", '%1|>=%2', 0D, Today());

        if PriceListLine.FindSet() then
            if (Skip = 0) or (PriceListLine.Next(Skip) = Skip) then
                repeat
                    Clear(Item);
                    if PriceListLine."Asset Type" = PriceListLine."Asset Type"::Item then begin
                        if Item.Get(PriceListLine."Asset No.") then;
                    end else
                        Item."Item Disc. Group" := CopyStr(PriceListLine."Asset No.", 1, MaxStrLen(Item."Item Disc. Group"));

                    QuantityPerUnit := 1;
                    if PriceListLine."Unit of Measure Code" <> '' then
                        if ItemUnitOfMeasure.Get(PriceListLine."Asset No.", PriceListLine."Unit of Measure Code") then
                            QuantityPerUnit := ItemUnitOfMeasure."Qty. per Unit of Measure";

                    Clear(Entry);
                    Entry.Add('priceList', PriceListLine."Price List Code");
                    Entry.Add('source', PriceListLine."Source Type".Names().Get(PriceListLine."Source Type".Ordinals().IndexOf(PriceListLine."Source Type".AsInteger())));
                    Entry.Add('sourceNo', PriceListLine."Source No.");
                    Entry.Add('item', Item."No.");
                    Entry.Add('itemDiscountGroup', Item."Item Disc. Group");
                    Entry.Add('hasVariant', PriceListLine."Variant Code" <> '');
                    Entry.Add('currency', ToIsoCode(PriceListLine."Currency Code"));
                    Entry.Add('minQuantity', PriceListLine."Minimum Quantity" * QuantityPerUnit);
                    Entry.Add('from', Format(PriceListLine."Starting Date", 0, 9));
                    Entry.Add('to', Format(PriceListLine."Ending Date", 0, 9));
                    Entry.Add('hasPrice', PriceListLine."Amount Type" <> PriceListLine."Amount Type"::Discount);
                    Entry.Add('price', Round(GetNetPrice(PriceListLine, Item) / QuantityPerUnit, 0.00001));
                    Entry.Add('allowsDiscount', PriceListLine."Allow Line Disc.");
                    Entry.Add('discountPercent', PriceListLine."Line Discount %");
                    Records.Add(Entry);
                    Left -= 1;
                until (Left = 0) or (PriceListLine.Next() = 0);

        Answer.Add('records', Records);
        Answer.Add('hasMore', Left = 0);
        exit(ToText(Answer));
    end;

    /// <summary>
    /// Business Central takes the VAT off before it looks for the lowest price.
    /// </summary>
    local procedure GetNetPrice(PriceListLine: Record "Price List Line"; Item: Record Item): Decimal
    var
        VATPostingSetup: Record "VAT Posting Setup";
    begin
        if PriceListLine."Price Includes VAT" then
            if VATPostingSetup.Get(PriceListLine."VAT Bus. Posting Gr. (Price)", Item."VAT Prod. Posting Group") then
                if VATPostingSetup."VAT Calculation Type" <> VATPostingSetup."VAT Calculation Type"::"Reverse Charge VAT" then
                    exit(PriceListLine."Unit Price" / (1 + VATPostingSetup."VAT %" / 100));
        exit(PriceListLine."Unit Price");
    end;

    local procedure GetOurPriceList(var PriceListHeader: Record "Price List Header"; PriceListCode: Code[20])
    begin
        PriceListHeader.LockTable();
        PriceListHeader.Get(PriceListCode);
        if (StrLen(PriceListCode) <> 9) or (CopyStr(PriceListHeader.Description, 1, 6) <> 'Grula ') or
           (PriceListHeader."Source Type" <> PriceListHeader."Source Type"::"Customer Price Group") or (PriceListHeader."Source No." <> PriceListCode)
        then
            Error(NotOursErr, PriceListCode);
    end;

    local procedure InitLine(var PriceListLine: Record "Price List Line"; PriceListHeader: Record "Price List Header"; LineNo: Integer; ItemNo: Code[20])
    var
        Item: Record Item;
    begin
        Item.Get(ItemNo);
        PriceListLine.Init();
        PriceListLine."Price List Code" := PriceListHeader.Code;
        PriceListLine."Line No." := LineNo;
        PriceListLine."Price Type" := PriceListHeader."Price Type";
        PriceListLine."Amount Type" := PriceListHeader."Amount Type";
        PriceListLine."Source Group" := PriceListHeader."Source Group";
        PriceListLine."Source Type" := PriceListHeader."Source Type";
        PriceListLine."Source No." := PriceListHeader."Source No.";
        PriceListLine."Assign-to No." := PriceListHeader."Assign-to No.";
        PriceListLine."Source ID" := PriceListHeader."Source ID";
        PriceListLine."Currency Code" := PriceListHeader."Currency Code";
        PriceListLine."Asset Type" := PriceListLine."Asset Type"::Item;
        PriceListLine."Asset No." := Item."No.";
        PriceListLine."Product No." := Item."No.";
        PriceListLine."Asset ID" := Item.SystemId;
        PriceListLine.Description := Item.Description;
        PriceListLine."Allow Line Disc." := false;
        PriceListLine."Allow Invoice Disc." := false;
        PriceListLine."Price Includes VAT" := false;
        PriceListLine.Status := PriceListLine.Status::Active;
    end;

    local procedure SetPrice(var PriceListLine: Record "Price List Line"; Change: JsonObject)
    begin
        PriceListLine."Starting Date" := ToDate(Change.GetText('from'));
        PriceListLine."Ending Date" := ToDate(Change.GetText('to'));
        PriceListLine."Unit Price" := Change.GetDecimal('price');
    end;

    local procedure IsInOurForm(PriceListLine: Record "Price List Line"): Boolean
    begin
        exit(
            (PriceListLine.Status = PriceListLine.Status::Active) and
            (PriceListLine."Amount Type" = PriceListLine."Amount Type"::Price) and
            (PriceListLine."Asset Type" = PriceListLine."Asset Type"::Item) and
            (PriceListLine."Source Type" = PriceListLine."Source Type"::"Customer Price Group") and
            (PriceListLine."Source No." = PriceListLine."Price List Code") and
            (PriceListLine."Variant Code" = '') and
            (PriceListLine."Unit of Measure Code" = '') and
            not PriceListLine."Allow Line Disc." and
            not PriceListLine."Allow Invoice Disc." and
            not PriceListLine."Price Includes VAT");
    end;

    local procedure ApplyRequest(var Records: RecordRef; KeyFieldNo: Integer; Request: Text): Integer
    var
        Body: JsonObject;
        Filters: JsonObject;
        Codes: JsonArray;
        Token: JsonToken;
        FieldName: Text;
        KeyField: FieldRef;
        Field: FieldRef;
        AnyOf: TextBuilder;
    begin
        Body.ReadFrom(Request);
        Filters := Body.GetObject('filter');

        foreach FieldName in Filters.Keys() do begin
            Field := FindField(Records, FieldName);
            Field.SetFilter(Filters.GetText(FieldName));
        end;

        KeyField := Records.Field(KeyFieldNo);
        Codes := Body.GetArray('codes');

        foreach Token in Codes do begin
            if AnyOf.Length() > 0 then
                AnyOf.Append('|');
            AnyOf.Append('''' + Token.AsValue().AsText().Replace('''', '''''') + '''');
        end;

        Records.FilterGroup(2);
        if AnyOf.Length() > 0 then
            KeyField.SetFilter(AnyOf.ToText());
        Records.FilterGroup(4);
        if Body.GetText('after') <> '' then
            KeyField.SetFilter('>%1', Body.GetText('after'));
        Records.FilterGroup(0);
        exit(Body.GetInteger('limit'));
    end;

    local procedure ReadFields(Records: RecordRef; Request: Text) Values: JsonObject
    var
        Body: JsonObject;
        Token: JsonToken;
        Field: FieldRef;
        FieldName: Text;
    begin
        Body.ReadFrom(Request);

        foreach Token in Body.GetArray('fields') do begin
            FieldName := Token.AsValue().AsText();
            Field := FindField(Records, FieldName);
            if Field.Class = FieldClass::FlowField then
                Field.CalcField();
            if Field.IsEnum then
                Values.Add(FieldName, Field.GetEnumValueNameFromOrdinalValue(Field.Value))
            else
                Values.Add(FieldName, Format(Field.Value, 0, 9));
        end;
    end;

    local procedure FindField(Records: RecordRef; FieldName: Text) Field: FieldRef
    var
        Index: Integer;
    begin
        for Index := 1 to Records.FieldCount() do begin
            Field := Records.FieldIndex(Index);
            if LowerCase(Field.Name) = LowerCase(FieldName) then
                exit(Field);
        end;

        Error(UnknownFieldErr, Records.Name(), FieldName);
    end;

    local procedure GetLocalCurrency(): Text
    var
        GeneralLedgerSetup: Record "General Ledger Setup";
    begin
        GeneralLedgerSetup.SetLoadFields("LCY Code");
        GeneralLedgerSetup.Get();
        exit(GeneralLedgerSetup."LCY Code");
    end;

    local procedure GetUnitPriceDecimals() Decimals: Integer
    var
        GeneralLedgerSetup: Record "General Ledger Setup";
        Precision: Decimal;
    begin
        GeneralLedgerSetup.SetLoadFields("Unit-Amount Rounding Precision");
        GeneralLedgerSetup.Get();
        Precision := GeneralLedgerSetup."Unit-Amount Rounding Precision";

        while (Precision < 1) and (Decimals < 5) do begin
            Precision *= 10;
            Decimals += 1;
        end;
    end;

    local procedure ToIsoCode(CurrencyCode: Code[10]): Text
    var
        Currency: Record Currency;
    begin
        if CurrencyCode = '' then
            exit(GetLocalCurrency());
        if Currency.Get(CurrencyCode) and (Currency."ISO Code" <> '') then
            exit(Currency."ISO Code");
        exit(CurrencyCode);
    end;

    local procedure FindCurrency(IsoCode: Text): Code[10]
    var
        Currency: Record Currency;
    begin
        if IsoCode = GetLocalCurrency() then
            exit('');
        Currency.SetRange("ISO Code", IsoCode);
        if Currency.FindFirst() then
            exit(Currency.Code);
        if Currency.Get(CopyStr(IsoCode, 1, MaxStrLen(Currency.Code))) then
            exit(Currency.Code);
        Error(UnknownCurrencyErr, IsoCode);
    end;

    local procedure ToDate(Value: Text) Result: Date
    begin
        if Value <> '' then
            Evaluate(Result, Value, 9);
    end;

    local procedure ToText(Answer: JsonObject) Result: Text
    begin
        Answer.WriteTo(Result);
    end;

    local procedure ToText(Answer: JsonArray) Result: Text
    begin
        Answer.WriteTo(Result);
    end;
}
