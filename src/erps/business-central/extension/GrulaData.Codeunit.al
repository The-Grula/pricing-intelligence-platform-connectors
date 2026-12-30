namespace Grula.PriceCopy;

using Microsoft.Finance.Currency;
using Microsoft.Finance.GeneralLedger.Setup;

/// <summary>
/// What the web services of the Grula connector have in common.
/// </summary>
codeunit 50143 "Grula Data"
{
    Access = Internal;
    Permissions = tabledata Currency = R,
                  tabledata "General Ledger Setup" = R;

    var
        UnknownFieldErr: Label '%1 has no field "%2".', Comment = '%1 - table name, %2 - field name';

    procedure ReadFields(Records: RecordRef; FieldNames: JsonArray) Values: JsonObject
    var
        Token: JsonToken;
    begin
        foreach Token in FieldNames do
            AddField(Values, FindField(Records, Token.AsValue().AsText()), Token.AsValue().AsText());
    end;

    /// <summary>Leaves out the fields that the table does not have.</summary>
    procedure ReadKnownFields(Records: RecordRef; FieldNames: JsonArray) Values: JsonObject
    var
        Token: JsonToken;
        Field: FieldRef;
    begin
        foreach Token in FieldNames do
            if FindField(Records, Token.AsValue().AsText(), Field) then
                AddField(Values, Field, Token.AsValue().AsText());
    end;

    local procedure AddField(Values: JsonObject; Field: FieldRef; FieldName: Text)
    begin
        if Field.Class = FieldClass::FlowField then
            Field.CalcField();
        if Field.IsEnum then
            Values.Add(FieldName, Field.GetEnumValueNameFromOrdinalValue(Field.Value))
        else
            Values.Add(FieldName, Format(Field.Value, 0, 9));
    end;

    procedure FindField(Records: RecordRef; FieldName: Text) Field: FieldRef
    begin
        if not FindField(Records, FieldName, Field) then
            Error(UnknownFieldErr, Records.Name(), FieldName);
    end;

    local procedure FindField(Records: RecordRef; FieldName: Text; var Field: FieldRef): Boolean
    var
        Index: Integer;
    begin
        for Index := 1 to Records.FieldCount() do begin
            Field := Records.FieldIndex(Index);
            if LowerCase(Field.Name) = LowerCase(FieldName) then
                exit(true);
        end;
    end;

    procedure GetLocalCurrency(): Text
    var
        GeneralLedgerSetup: Record "General Ledger Setup";
    begin
        GeneralLedgerSetup.SetLoadFields("LCY Code");
        GeneralLedgerSetup.Get();
        exit(GeneralLedgerSetup."LCY Code");
    end;

    procedure ToIsoCode(CurrencyCode: Code[10]): Text
    var
        Currency: Record Currency;
    begin
        if CurrencyCode = '' then
            exit(GetLocalCurrency());
        if Currency.Get(CurrencyCode) and (Currency."ISO Code" <> '') then
            exit(Currency."ISO Code");
        exit(CurrencyCode);
    end;

    procedure ToDate(Value: Text) Result: Date
    begin
        if Value <> '' then
            Evaluate(Result, Value, 9);
    end;

    procedure ToText(Answer: JsonObject) Result: Text
    begin
        Answer.WriteTo(Result);
    end;

    procedure ToText(Answer: JsonArray) Result: Text
    begin
        Answer.WriteTo(Result);
    end;
}
