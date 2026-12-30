namespace Grula.PriceCopy;

using System.Integration;

codeunit 50141 "Grula Price Copy Install"
{
    Subtype = Install;
    Access = Internal;

    trigger OnInstallAppPerDatabase()
    var
        WebServiceManagement: Codeunit "Web Service Management";
    begin
        WebServiceManagement.CreateTenantWebService(5, Codeunit::"Grula Price Copy", 'GrulaPriceCopy', true);
        WebServiceManagement.CreateTenantWebService(5, Codeunit::"Grula Sales", 'GrulaSales', true);
    end;
}
