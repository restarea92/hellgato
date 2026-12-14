#ifndef BundleDir
  #error BundleDir is required
#endif
#ifndef StreamDeckExe
  #error StreamDeckExe is required
#endif
#ifndef UsbIpInstaller
  #error UsbIpInstaller is required
#endif
#ifndef SetupMessages
  #error SetupMessages is required
#endif
#define StreamDeckDownloads "https://www.elgato.com/downloads"
#include "version.iss"
#ifndef ReleaseVersion
  #define ReleaseVersion AppVersion
#endif
#ifndef ReleaseVersionNumeric
  #define ReleaseVersionNumeric AppVersionNumeric
#endif
[Setup]
AppId={{FB7179C2-B55A-487C-B462-C50E15F91B1B}
AppName=Hellgato Stream Dog
AppVersion={#ReleaseVersion}
VersionInfoVersion={#ReleaseVersionNumeric}
AppPublisher=Hellgato
DefaultDirName={autopf}\Hellgato
DefaultGroupName=Hellgato
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.19041
OutputDir=..\dist
OutputBaseFilename=Hellgato-{#ReleaseVersion}-Setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ShowLanguageDialog=yes
SetupIconFile=..\app\assets\icons\stream-dog.ico
UninstallDisplayIcon={app}\assets\hellgato-app.ico
CloseApplications=no
RestartApplications=no
UsePreviousAppDir=no
DisableDirPage=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "korean"; MessagesFile: "compiler:Languages\Korean.isl"

#include SetupMessages

[Files]
Source: "{#BundleDir}\bundle-manifest.json"; Flags: dontcopy
Source: "{#BundleDir}\native\HellgatoHostWorker.exe"; Flags: dontcopy
Source: "setup-user.ps1"; Flags: dontcopy
Source: "setup-rust-user.ps1"; Flags: dontcopy
Source: "{#BundleDir}\HellgatoStreamDog.exe"; Flags: dontcopy
Source: "{#UsbIpInstaller}"; DestName: "usbip-win2-setup.exe"; Flags: dontcopy
Source: "{#BundleDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\app\assets\icons\hellgato-app.ico"; DestDir: "{app}\assets"; Flags: ignoreversion

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked
Name: "autostart"; Description: "{cm:setup_start_at_sign_in}"; Flags: unchecked

[Icons]
Name: "{group}\Hellgato Stream Dog"; Filename: "{app}\HellgatoStreamDog.exe"; IconFilename: "{app}\assets\hellgato-app.ico"
Name: "{autodesktop}\Hellgato Stream Dog"; Filename: "{app}\HellgatoStreamDog.exe"; IconFilename: "{app}\assets\hellgato-app.ico"; Tasks: desktopicon

[Registry]
Root: HKLM; Subkey: "Software\Hellgato\Installer\StartupShortcuts"; ValueType: string; ValueName: "{code:GetStartupShortcut}"; ValueData: "{code:GetStartupShortcut}"; Flags: uninsdeletekey

[Run]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ""{app}\tools\setup-rust-user.ps1"" -Mode Launch -InstallDir ""{app}"""; Description: "{cm:LaunchProgram,Hellgato Stream Dog}"; Flags: postinstall nowait skipifsilent runhidden runasoriginaluser

[Code]
const
  StreamDeckExe = '{#StringChange(StreamDeckExe, "'", "''")}';
  StreamDeckDownloadUrl = '{#StreamDeckDownloads}';
var
  StreamDeckPage: TWizardPage;
  UsbIpRestartPending: Boolean;
  AutostartInitialized, SilentAutostartError: Boolean;
  UserContext: String;
  StartupShortcut: String;
  PostInstallFailures: String;

procedure OpenStreamDeckDownloads(Sender: TObject; const Link: String; LinkType: TSysLinkType);
var Code: Integer;
begin
  if not ShellExecAsOriginalUser('open', StreamDeckDownloadUrl, '', '', SW_SHOWNORMAL, ewNoWait, Code) then
    MsgBox(FmtMessage(CustomMessage('setup_stream_deck_missing'), [StreamDeckExe, StreamDeckDownloadUrl]), mbInformation, MB_OK);
end;

procedure InitializeWizard;
var Download: TNewLinkLabel;
begin
  StreamDeckPage := CreateCustomPage(wpWelcome, CustomMessage('setup_stream_deck_title'), CustomMessage('setup_stream_deck_instructions'));
  Download := TNewLinkLabel.Create(StreamDeckPage);
  Download.Parent := StreamDeckPage.Surface;
  Download.Caption := '<a href="' + StreamDeckDownloadUrl + '">' + CustomMessage('setup_stream_deck_download') + '</a>';
  Download.OnLinkClick := @OpenStreamDeckDownloads;
  Download.TabStop := True;
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := (PageID = StreamDeckPage.ID) and (WizardSilent or FileExists(StreamDeckExe));
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := (CurPageID <> StreamDeckPage.ID) or FileExists(StreamDeckExe);
  if not Result then
    MsgBox(FmtMessage(CustomMessage('setup_stream_deck_missing'), [StreamDeckExe, StreamDeckDownloadUrl]), mbInformation, MB_OK);
end;

function GetStartupShortcut(Param: String): String;
begin Result := StartupShortcut; end;
function RunUserSetup(const Mode: String; var Failure: String): Boolean;
var Code: Integer; Params, ErrorKey: String;
begin
  Params := '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ExpandConstant('{tmp}\setup-rust-user.ps1') +
    '" -Mode ' + Mode + ' -InstallDir "' + ExpandConstant('{app}') + '" -ContextFile "' + UserContext + '" -Autostart ' + IntToStr(Ord(WizardIsTaskSelected('autostart')));
  if Mode = 'Prepare' then Params := Params + ' -ExpectedStartupShortcut "' + StartupShortcut + '"';
  if Mode = 'Configure' then begin
    if ActiveLanguage = 'korean' then
      Params := Params + ' -InitialLanguage ko'
    else
      Params := Params + ' -InitialLanguage en';
  end;
  ErrorKey := Mode + 'Error';
  if Mode = 'Prepare' then ErrorKey := 'PreflightError';
  Result := False;
  try
    if not ExecAsOriginalUser(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Params,
      ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, Code) then
      Failure := Format('Could not start the original-user helper (%d): %s', [Code, SysErrorMessage(Code)])
    else if Code <> 0 then
      Failure := GetIniString('User', ErrorKey, Format('Original-user helper exited with code %d.', [Code]), UserContext)
    else
      Result := True;
  except
    Failure := GetExceptionMessage;
  end;
end;

function PrepareUserContext: Boolean;
var Code: Integer;
begin
  if UserContext <> '' then begin Result := True; exit; end;
  ExtractTemporaryFile('setup-user.ps1');
  ExtractTemporaryFile('setup-rust-user.ps1');
  UserContext := ExpandConstant('{tmp}\hellgato-user.ini');
  Result := Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ExpandConstant('{tmp}\setup-user.ps1') + '" -ContextFile "' + UserContext + '"',ExpandConstant('{tmp}'),SW_HIDE,ewWaitUntilTerminated,Code) and (Code = 0);
  if not Result then UserContext := '';
end;

function HasAutostartOverride: Boolean;
var I: Integer; Arg, Inf: String; Merged: TStringList;
begin
  Result := False;
  Inf := '';
  Merged := TStringList.Create;
  try
    for I := 1 to ParamCount do begin
      Arg := ParamStr(I);
      if Pos('/TASKS=', Uppercase(Arg)) = 1 then Result := True
      else if Pos('/MERGETASKS=', Uppercase(Arg)) = 1 then begin
        Merged.CommaText := Lowercase(Copy(Arg, Length('/MERGETASKS=') + 1, Length(Arg)));
        Result := (Merged.IndexOf('autostart') >= 0) or (Merged.IndexOf('!autostart') >= 0) or (Merged.IndexOf('*autostart') >= 0);
      end
      else if Pos('/LOADINF=', Uppercase(Arg)) = 1 then Inf := Copy(Arg, Length('/LOADINF=') + 1, Length(Arg));
    end;
    if Inf <> '' then
      if GetIniString('Setup', 'Tasks', '$', ExpandFileName(Inf)) <> '$' then Result := True;
  finally
    Merged.Free;
  end;
end;

procedure CurPageChanged(CurPageID: Integer);
var Failure: String;
begin
  if (CurPageID <> wpSelectTasks) or AutostartInitialized then exit;
  AutostartInitialized := True;
  if HasAutostartOverride then exit;
  if not PrepareUserContext or not RunUserSetup('ReadAutostart', Failure) then begin
    SilentAutostartError := WizardSilent;
    if Failure <> '' then Log('ReadAutostart failed: ' + Failure);
    if not WizardSilent then
      MsgBox(CustomMessage('setup_choose_autostart'), mbInformation, MB_OK);
    exit;
  end;
  if GetIniString('User', 'Autostart', '0', UserContext) = '1' then
    WizardSelectTasks('autostart')
  else
    WizardSelectTasks('!autostart');
end;

function UsbIpReady: Boolean;
var Client: String; Code: Integer;
begin
  Client := ExpandConstant('{commonpf64}\USBip\usbip.exe');
  Result := False;
  if not FileExists(Client) then exit;
  if ExecAsOriginalUser(Client, 'port', ExtractFileDir(Client), SW_HIDE, ewWaitUntilTerminated, Code) then
    Result := Code = 0;
  if not Result then Log('USBip port check failed (code ' + IntToStr(Code) + ')');
end;

function PrepareUsbIp: String;
var Code: Integer;
begin
  Result := '';
  if UsbIpReady then exit;
  if UsbIpRestartPending then begin Result := CustomMessage('setup_usbip_restart'); exit; end;
  if IsArm64 then begin Result := CustomMessage('setup_usbip_arm64'); exit; end;
  Result := CustomMessage('setup_usbip_missing');
  if WizardSilent then exit;
  if MsgBox(CustomMessage('setup_usbip_install'), mbConfirmation, MB_YESNO or MB_DEFBUTTON2) <> IDYES then exit;

  ExtractTemporaryFile('usbip-win2-setup.exe');
  if not Exec(ExpandConstant('{tmp}\usbip-win2-setup.exe'), '/NORESTART /RESTARTEXITCODE=3010',
      ExpandConstant('{tmp}'), SW_SHOWNORMAL, ewWaitUntilTerminated, Code) or
      ((Code <> 0) and (Code <> 3010)) then begin
    Result := FmtMessage(CustomMessage('setup_usbip_failed'), [IntToStr(Code)]);
    exit;
  end;
  UsbIpRestartPending := Code = 3010;
  if UsbIpReady then begin
    Result := '';
    if UsbIpRestartPending then MsgBox(CustomMessage('setup_usbip_restart_later'), mbInformation, MB_OK);
  end else if UsbIpRestartPending then
    Result := CustomMessage('setup_usbip_restart');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var Code: Integer; Failure: String;
begin
  if not FileExists(StreamDeckExe) then begin
    Result := FmtMessage(CustomMessage('setup_stream_deck_missing'), [StreamDeckExe, StreamDeckDownloadUrl]);
    Log(Result);
    exit;
  end;
  if not PrepareUserContext then begin Result := CustomMessage('setup_user_context_unavailable'); exit; end;
  if not RunUserSetup('Preflight', Failure) then begin
    Log('Preflight failed: ' + Failure);
    Result := CustomMessage('setup_paths_unavailable');
    Log(Result);
    exit;
  end;
  StartupShortcut := GetIniString('User','StartupShortcut','',UserContext);
  if (ExtractFileName(StartupShortcut) <> 'Hellgato Stream Dog.lnk') or (Pos(':\',StartupShortcut) <> 2) or (Pos('"',StartupShortcut) <> 0) then begin
    Result := CustomMessage('setup_paths_unavailable');
    Log(Result);
    exit;
  end;
  Result := PrepareUsbIp;
  if Result <> '' then begin Log(Result); exit; end;
  if SilentAutostartError then begin Result := CustomMessage('setup_read_autostart_failed'); exit; end;
  ExtractTemporaryFile('HellgatoStreamDog.exe');
  if not RunUserSetup('Prepare', Failure) then begin
    Log('Prepare failed: ' + Failure);
    Result := CustomMessage('setup_preparation_failed');
    Log(Result);
    exit;
  end;
  if FileExists(ExpandConstant('{app}\bundle-manifest.json')) then begin
    ExtractTemporaryFile('bundle-manifest.json');
    ExtractTemporaryFile('HellgatoHostWorker.exe');
    if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
      '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ExpandConstant('{tmp}\setup-rust-user.ps1') +
      '" -Mode PruneBundle -InstallDir "' + ExpandConstant('{app}') + '"', ExpandConstant('{app}'),
      SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then begin
      Result := CustomMessage('setup_bundle_cleanup_failed');
      exit;
    end;
  end;
end;

procedure RunPostInstallStep(const Mode, MessageName: String);
var Failure: String;
begin
  if RunUserSetup(Mode, Failure) then
    Log('Post-install step ' + Mode + ' completed.')
  else begin
    Log('Post-install step ' + Mode + ' failed: ' + Failure);
    if PostInstallFailures <> '' then PostInstallFailures := PostInstallFailures + #13#10;
    PostInstallFailures := PostInstallFailures + CustomMessage(MessageName);
  end;
end;

function GetCustomSetupExitCode: Integer;
begin
  Result := 0;
  if PostInstallFailures <> '' then Result := 20;
end;

procedure CurStepChanged(Step: TSetupStep);
var Summary: String;
begin
  if Step = ssPostInstall then begin
    RunPostInstallStep('MigrateProfiles', 'setup_profile_migration_failed');
    RunPostInstallStep('Configure', 'setup_user_configuration_failed');
  end;
  if Step = ssDone then begin
    if GetIniString('User', 'StreamDeckWasRunning', '0', UserContext) = '1' then
      RunPostInstallStep('Restart', 'setup_host_restart_failed');
    if PostInstallFailures <> '' then begin
      Summary := FmtMessage(CustomMessage('setup_post_install_incomplete'), [PostInstallFailures]);
      Log(Summary);
      if not WizardSilent then SuppressibleMsgBox(Summary, mbError, MB_OK, IDOK);
    end;
  end;
end;

procedure CurUninstallStepChanged(Step: TUninstallStep);
var Code,I: Integer; Names: TArrayOfString; Shell,Link: Variant; Shortcut: String;
begin
  if Step = usUninstall then begin
    if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ExpandConstant('{app}\tools\setup-rust-user.ps1') + '" -Mode RemoveHost -InstallDir "' + ExpandConstant('{app}') + '"',ExpandConstant('{app}'),SW_HIDE,ewWaitUntilTerminated,Code) or (Code <> 0) then RaiseException(CustomMessage('setup_host_removal_failed'));
    if RegGetValueNames(HKLM,'Software\Hellgato\Installer\StartupShortcuts',Names) then begin
      Shell := CreateOleObject('WScript.Shell');
      for I := 0 to GetArrayLength(Names)-1 do begin
        Shortcut := Names[I];
        if (ExtractFileName(Shortcut) = 'Hellgato Stream Dog.lnk') and (Pos(':\',Shortcut) = 2) and FileExists(Shortcut) then begin
          Link := Shell.CreateShortcut(Shortcut);
          if CompareText(Link.TargetPath,ExpandConstant('{app}\HellgatoStreamDog.exe')) = 0 then DeleteFile(Shortcut);
        end;
      end;
    end;
  end;
end;

[UninstallRun]
Filename: "{app}\HellgatoStreamDog.exe"; Parameters: "--stop"; Flags: runhidden waituntilterminated
