; TIMS installer. Built by packages/installer/scripts/build.mjs, which passes:
;   /DAppName=...  /DAppVersion=...  /DPublisher=...  /DStageDir=...  /DOutputDir=...
; Works offline: everything (Node, PostgreSQL, the app, the window) is inside Setup.exe.

#ifndef AppName
  #define AppName "TIMS"
#endif
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef Publisher
  #define Publisher ""
#endif

[Setup]
AppId={{6F3C2A1E-4B7D-4E59-9C1A-7D2E5B8F0A13}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
#if Publisher != ""
AppPublisher={#Publisher}
#endif
DefaultDirName={autopf}\{#AppName}
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
; Windows 10 version 1809 or later (also covers Windows 11)
MinVersion=10.0.17763
WizardStyle=modern
#ifdef IconFile
SetupIconFile={#IconFile}
#endif
#ifdef Sign
SignTool=tims
SignedUninstaller=yes
#endif
Compression=lzma2/max
SolidCompression=yes
LZMANumBlockThreads=4
OutputDir={#OutputDir}
OutputBaseFilename=tims-setup
UninstallDisplayName={#AppName}
UninstallDisplayIcon={app}\desktop\{#AppName}.exe
CloseApplications=yes
RestartApplications=no
SetupLogging=yes

[Languages]
Name: "en"; MessagesFile: "compiler:Default.isl"

[InstallDelete]
; files of an older version that the new one no longer has (already set aside when upgrade.mjs ran)
Type: filesandordirs; Name: "{app}\api"
Type: filesandordirs; Name: "{app}\web"

[UninstallDelete]
Type: filesandordirs; Name: "{app}\previous"
Type: filesandordirs; Name: "{app}\services"
Type: filesandordirs; Name: "{app}\node"

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\desktop\{#AppName}.exe"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\desktop\{#AppName}.exe"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Put {#AppName} on the desktop"

[Run]
Filename: "{app}\desktop\{#AppName}.exe"; Description: "Open {#AppName} now"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{app}\node\node.exe"; Parameters: """{app}\runtime\remove.mjs"" --app ""{app}"""; Flags: runhidden waituntilterminated; RunOnceId: "RemoveServices"

[Code]
type
  TMemoryStatusEx = record
    dwLength: DWORD;
    dwMemoryLoad: DWORD;
    ullTotalPhys: Int64;
    ullAvailPhys: Int64;
    ullTotalPageFile: Int64;
    ullAvailPageFile: Int64;
    ullTotalVirtual: Int64;
    ullAvailVirtual: Int64;
    ullAvailExtendedVirtual: Int64;
  end;

function GlobalMemoryStatusEx(var lpBuffer: TMemoryStatusEx): BOOL;
  external 'GlobalMemoryStatusEx@kernel32.dll stdcall';

const
  // "8 GB" PCs report a little less (memory reserved for graphics), so accept 7 GB and above.
  MinMemoryBytes = 7516192768;

function InitializeSetup(): Boolean;
var
  ms: TMemoryStatusEx;
  gb: Integer;
begin
  Result := True;
  ms.dwLength := 64;
  if GlobalMemoryStatusEx(ms) then
  begin
    if ms.ullTotalPhys < MinMemoryBytes then
    begin
      gb := ms.ullTotalPhys div 1073741824;
      MsgBox('{#AppName} needs a PC with at least 8 GB of memory.' + #13#10#13#10 +
        'This PC has about ' + IntToStr(gb) + ' GB, so {#AppName} would run too slowly and could stop reading attendance.' + #13#10#13#10 +
        'Install {#AppName} on a PC with 8 GB or more, or ask your hardware supplier to add memory.',
        mbError, MB_OK);
      Result := False;
    end;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  rc: Integer;
  app: String;
begin
  Result := '';
  app := ExpandConstant('{app}');
  if FileExists(app + '\runtime\upgrade.mjs') and FileExists(app + '\node\node.exe') then
  begin
    // Upgrade: save the data, stop TIMS and set the installed version aside, so a failed upgrade can go back.
    if not Exec(app + '\node\node.exe', '"' + app + '\runtime\upgrade.mjs" prepare --app "' + app + '"', ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, rc) or (rc <> 0) then
      Result := '{#AppName} could not save your data before the update, so nothing was changed. The installed version keeps working.' + #13#10#13#10 +
        'Restart the PC and run Setup again. If it fails again, send this file to your support contact:' + #13#10 + ExpandConstant('{commonappdata}\TIMS\logs\install.log');
  end
  else
  begin
    // First install, or an upgrade cut off before the new files arrived: only make sure nothing is running.
    Exec(ExpandConstant('{sys}\sc.exe'), 'stop TIMS-Reader', '', SW_HIDE, ewWaitUntilTerminated, rc);
    Exec(ExpandConstant('{sys}\sc.exe'), 'stop TIMS-API', '', SW_HIDE, ewWaitUntilTerminated, rc);
    Exec(ExpandConstant('{sys}\sc.exe'), 'stop TIMS-Database', '', SW_HIDE, ewWaitUntilTerminated, rc);
    Sleep(3000);
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  rc: Integer;
  logPath: String;
begin
  if CurStep = ssPostInstall then
  begin
    WizardForm.StatusLabel.Caption := 'Setting up the {#AppName} database and background service. This can take a minute...';
    logPath := ExpandConstant('{commonappdata}\TIMS\logs\install.log');
    if not Exec(ExpandConstant('{app}\node\node.exe'),
        '"' + ExpandConstant('{app}\runtime\configure.mjs') + '" --app "' + ExpandConstant('{app}') + '"',
        ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, rc) or (rc <> 0) then
    begin
      if rc = 3 then
        MsgBox('The update did not work, so {#AppName} went back to the version you had. Your data is as it was before the update.' + #13#10#13#10 +
          'You can keep working. Please send this file to your support contact:' + #13#10 + logPath, mbError, MB_OK)
      else
      MsgBox('{#AppName} was copied to this PC, but its database or background service could not be set up.' + #13#10#13#10 +
        'Restart the PC and run Setup again. Your data is not deleted.' + #13#10#13#10 +
        'If it fails again, send this file to your support contact:' + #13#10 + logPath,
        mbError, MB_OK);
    end;
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  dataDir: String;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    dataDir := ExpandConstant('{commonappdata}\TIMS');
    if DirExists(dataDir) and not UninstallSilent then
    begin
      if MsgBox('Delete all {#AppName} data from this PC?' + #13#10#13#10 +
          'This removes attendance, salary records, users and settings in ' + dataDir + '.' + #13#10 +
          'Choose No to keep them, for example if you will install {#AppName} again.' + #13#10#13#10 +
          'Deleted data cannot be recovered unless you have a backup.',
          mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
      begin
        DelTree(dataDir, True, True, True);
      end;
    end;
  end;
end;
