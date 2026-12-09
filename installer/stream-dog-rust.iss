#ifndef BundleDir
  #error BundleDir is required
#endif
#ifndef StreamDeckExe
  #error StreamDeckExe is required
#endif
#ifndef UsbIpInstaller
  #error UsbIpInstaller is required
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
SetupIconFile=..\app\assets\icons\stream-dog.ico
UninstallDisplayIcon={app}\assets\hellgato-app.ico
CloseApplications=no
RestartApplications=no
UsePreviousAppDir=no
DisableDirPage=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "korean"; MessagesFile: "compiler:Languages\Korean.isl"

[CustomMessages]
english.StreamDeckTitle=Elgato Stream Deck is required
korean.StreamDeckTitle=Elgato Stream Deck 앱이 필요합니다
english.StreamDeckInstructions=Install the Stream Deck app in its default location, then return to this window and click Next.
korean.StreamDeckInstructions=Stream Deck 앱을 기본 위치에 설치한 뒤 이 창으로 돌아와 '다음'을 눌러 주세요.
english.StreamDeckDownload=Open the official Stream Deck download page
korean.StreamDeckDownload=Stream Deck 공식 다운로드 페이지 열기
english.StreamDeckMissing=Stream Deck was not found at %1.%nInstall it from {#StreamDeckDownloads} and try again.
korean.StreamDeckMissing=%1에서 Stream Deck 앱을 찾을 수 없습니다.%n{#StreamDeckDownloads}에서 앱을 설치한 뒤 다시 시도해 주세요.
english.SetupPathsUnavailable=Could not verify the installation and Startup paths. See %LOCALAPPDATA%\Hellgato\setup.log.
korean.SetupPathsUnavailable=설치 경로와 시작프로그램 경로를 확인하지 못했습니다. %LOCALAPPDATA%\Hellgato\setup.log를 확인해 주세요.
english.UsbIpInstall=Hellgato needs the USBip client and driver to connect a device. Open the bundled usbip-win2 installer now?%n%nInstallation restarts all USB 3.0 hubs and may require a Windows restart. Finish any USB transfers or recordings before continuing.
korean.UsbIpInstall=장치를 연결하려면 USBip 클라이언트와 드라이버가 필요합니다. 함께 제공된 usbip-win2 설치 프로그램을 지금 열까요?%n%n설치 중 모든 USB 3.0 허브가 다시 시작되며 Windows를 재시작해야 할 수 있습니다. 진행하기 전에 USB 파일 전송이나 녹음을 마쳐 주세요.
english.UsbIpMissing=Install or repair the official usbip-win2 client in its default location, then retry Hellgato Setup.
korean.UsbIpMissing=공식 usbip-win2 클라이언트를 기본 위치에 설치하거나 복구한 뒤 Hellgato 설치를 다시 시도해 주세요.
english.UsbIpArm64=Install the official ARM64 usbip-win2 client in its default location, then retry Hellgato Setup.
korean.UsbIpArm64=공식 ARM64용 usbip-win2 클라이언트를 기본 위치에 설치한 뒤 Hellgato 설치를 다시 시도해 주세요.
english.UsbIpFailed=USBip setup did not finish (code %1). Retry Hellgato Setup when you are ready.
korean.UsbIpFailed=USBip 설치를 완료하지 못했습니다(코드 %1). 준비되면 Hellgato 설치를 다시 시도해 주세요.
english.UsbIpRestart=Save your work, restart Windows to finish USBip installation, then run Hellgato Setup again.
korean.UsbIpRestart=작업을 저장하고 Windows를 재시작해 USBip 설치를 마친 뒤 Hellgato 설치 프로그램을 다시 실행해 주세요.
english.UsbIpRestartLater=USBip is ready to use and has requested a Windows restart. After Hellgato Setup finishes, save your work and restart Windows.
korean.UsbIpRestartLater=USBip를 사용할 수 있으며 설치 프로그램이 Windows 재시작을 요청했습니다. Hellgato 설치가 끝나면 작업을 저장하고 Windows를 재시작해 주세요.
english.PostInstallIncomplete=Hellgato files were installed. The following setup steps still need attention:%n%n%1%n%nSee the Setup log and %LOCALAPPDATA%\Hellgato\setup.log for details.
korean.PostInstallIncomplete=Hellgato 파일은 설치되었습니다. 다음 설정 작업을 완료하지 못했습니다.%n%n%1%n%n자세한 내용은 설치 로그와 %LOCALAPPDATA%\Hellgato\setup.log를 확인해 주세요.
english.ProfileMigrationFailed=Network profiles could not be copied. The original profiles were kept. Rerun Setup to retry.
korean.ProfileMigrationFailed=네트워크 프로필을 복사하지 못했습니다. 기존 프로필은 보존되었습니다. 설치 프로그램을 다시 실행해 주세요.
english.StartupConfigurationFailed=The Windows sign-in startup setting could not be applied. Set it in Hellgato or rerun Setup.
korean.StartupConfigurationFailed=Windows 로그인 시 자동 실행 설정을 적용하지 못했습니다. Hellgato에서 설정하거나 설치 프로그램을 다시 실행해 주세요.
english.HostRestartFailed=Stream Deck could not be restarted. Start it manually from the Start menu.
korean.HostRestartFailed=Stream Deck를 다시 시작하지 못했습니다. 시작 메뉴에서 직접 실행해 주세요.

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
Name: "desktopicon"; Description: "바탕 화면 바로가기 만들기"; Flags: unchecked
Name: "autostart"; Description: "Windows 시작 시 트레이로 실행"; Flags: unchecked

[Icons]
Name: "{group}\Hellgato Stream Dog"; Filename: "{app}\HellgatoStreamDog.exe"; IconFilename: "{app}\assets\hellgato-app.ico"
Name: "{autodesktop}\Hellgato Stream Dog"; Filename: "{app}\HellgatoStreamDog.exe"; IconFilename: "{app}\assets\hellgato-app.ico"; Tasks: desktopicon

[Registry]
Root: HKLM; Subkey: "Software\Hellgato\Installer\StartupShortcuts"; ValueType: string; ValueName: "{code:GetStartupShortcut}"; ValueData: "{code:GetStartupShortcut}"; Flags: uninsdeletekey

[Run]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ""{app}\tools\setup-rust-user.ps1"" -Mode Launch -InstallDir ""{app}"""; Description: "Hellgato Stream Dog 실행"; Flags: postinstall nowait skipifsilent runhidden runasoriginaluser

[Code]
const
  StreamDeckExe = '{#StringChange(StreamDeckExe, "'", "''")}';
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
  if not ShellExecAsOriginalUser('open', '{#StreamDeckDownloads}', '', '', SW_SHOWNORMAL, ewNoWait, Code) then
    MsgBox(FmtMessage(CustomMessage('StreamDeckMissing'), [StreamDeckExe]), mbInformation, MB_OK);
end;

procedure InitializeWizard;
var Download: TNewLinkLabel;
begin
  StreamDeckPage := CreateCustomPage(wpWelcome, CustomMessage('StreamDeckTitle'), CustomMessage('StreamDeckInstructions'));
  Download := TNewLinkLabel.Create(StreamDeckPage);
  Download.Parent := StreamDeckPage.Surface;
  Download.Caption := '<a href="{#StreamDeckDownloads}">' + CustomMessage('StreamDeckDownload') + '</a>';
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
    MsgBox(FmtMessage(CustomMessage('StreamDeckMissing'), [StreamDeckExe]), mbInformation, MB_OK);
end;

function GetStartupShortcut(Param: String): String;
begin Result := StartupShortcut; end;
function RunUserSetup(const Mode: String; var Failure: String): Boolean;
var Code: Integer; Params: String;
begin
  Params := '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ExpandConstant('{tmp}\setup-rust-user.ps1') +
    '" -Mode ' + Mode + ' -InstallDir "' + ExpandConstant('{app}') + '" -ContextFile "' + UserContext + '" -Autostart ' + IntToStr(Ord(WizardIsTaskSelected('autostart')));
  if Mode = 'Prepare' then Params := Params + ' -ExpectedStartupShortcut "' + StartupShortcut + '"';
  Result := False;
  try
    if not ExecAsOriginalUser(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), Params,
      ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, Code) then
      Failure := Format('Could not start the original-user helper (%d): %s', [Code, SysErrorMessage(Code)])
    else if Code <> 0 then
      Failure := GetIniString('User', Mode + 'Error', Format('Original-user helper exited with code %d.', [Code]), UserContext)
    else
      Result := True;
  except
    Failure := GetExceptionMessage;
  end;
end;

function UserSetup(const Mode: String): Boolean;
var Failure: String;
begin
  Result := RunUserSetup(Mode, Failure);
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
begin
  if (CurPageID <> wpSelectTasks) or AutostartInitialized then exit;
  AutostartInitialized := True;
  if HasAutostartOverride then exit;
  if not PrepareUserContext or not UserSetup('ReadAutostart') then begin
    SilentAutostartError := WizardSilent;
    if not WizardSilent then
      MsgBox('현재 사용자의 자동 실행 설정을 읽지 못했습니다. 원하는 옵션을 직접 선택해 주세요.', mbInformation, MB_OK);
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
  if UsbIpRestartPending then begin Result := CustomMessage('UsbIpRestart'); exit; end;
  if IsArm64 then begin Result := CustomMessage('UsbIpArm64'); exit; end;
  Result := CustomMessage('UsbIpMissing');
  if WizardSilent then exit;
  if MsgBox(CustomMessage('UsbIpInstall'), mbConfirmation, MB_YESNO or MB_DEFBUTTON2) <> IDYES then exit;

  ExtractTemporaryFile('usbip-win2-setup.exe');
  if not Exec(ExpandConstant('{tmp}\usbip-win2-setup.exe'), '/NORESTART /RESTARTEXITCODE=3010',
      ExpandConstant('{tmp}'), SW_SHOWNORMAL, ewWaitUntilTerminated, Code) or
      ((Code <> 0) and (Code <> 3010)) then begin
    Result := FmtMessage(CustomMessage('UsbIpFailed'), [IntToStr(Code)]);
    exit;
  end;
  UsbIpRestartPending := Code = 3010;
  if UsbIpReady then begin
    Result := '';
    if UsbIpRestartPending then MsgBox(CustomMessage('UsbIpRestartLater'), mbInformation, MB_OK);
  end else if UsbIpRestartPending then
    Result := CustomMessage('UsbIpRestart');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var Code: Integer;
begin
  if not FileExists(StreamDeckExe) then begin
    Result := FmtMessage(CustomMessage('StreamDeckMissing'), [StreamDeckExe]);
    Log(Result);
    exit;
  end;
  if not PrepareUserContext then begin Result := '사용자 설치 정보를 준비하지 못했습니다.'; exit; end;
  if not UserSetup('Preflight') then begin
    Result := GetIniString('User','PreflightError',CustomMessage('SetupPathsUnavailable'),UserContext);
    Log(Result);
    exit;
  end;
  StartupShortcut := GetIniString('User','StartupShortcut','',UserContext);
  if (ExtractFileName(StartupShortcut) <> 'Hellgato Stream Dog.lnk') or (Pos(':\',StartupShortcut) <> 2) or (Pos('"',StartupShortcut) <> 0) then begin
    Result := CustomMessage('SetupPathsUnavailable');
    Log(Result);
    exit;
  end;
  Result := PrepareUsbIp;
  if Result <> '' then begin Log(Result); exit; end;
  if SilentAutostartError then begin Result := '현재 사용자의 자동 실행 설정을 읽지 못했습니다.'; exit; end;
  ExtractTemporaryFile('HellgatoStreamDog.exe');
  if not UserSetup('Prepare') then begin
    Result := GetIniString('User','PreflightError','실행 중인 앱의 자동 종료 또는 설치 준비에 실패했습니다. 설치 로그: %LOCALAPPDATA%\Hellgato\setup.log',UserContext);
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
      Result := 'Could not clean up obsolete Hellgato files. See the Setup log and %LOCALAPPDATA%\Hellgato\setup.log.';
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
    RunPostInstallStep('MigrateProfiles', 'ProfileMigrationFailed');
    RunPostInstallStep('Configure', 'StartupConfigurationFailed');
  end;
  if Step = ssDone then begin
    if GetIniString('User', 'StreamDeckWasRunning', '0', UserContext) = '1' then
      RunPostInstallStep('Restart', 'HostRestartFailed');
    if PostInstallFailures <> '' then begin
      Summary := FmtMessage(CustomMessage('PostInstallIncomplete'), [PostInstallFailures]);
      Log(Summary);
      if not WizardSilent then SuppressibleMsgBox(Summary, mbError, MB_OK, IDOK);
    end;
  end;
end;

procedure CurUninstallStepChanged(Step: TUninstallStep);
var Code,I: Integer; Names: TArrayOfString; Shell,Link: Variant; Shortcut: String;
begin
  if Step = usUninstall then begin
    if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'), '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ExpandConstant('{app}\tools\setup-rust-user.ps1') + '" -Mode RemoveHost -InstallDir "' + ExpandConstant('{app}') + '"',ExpandConstant('{app}'),SW_HIDE,ewWaitUntilTerminated,Code) or (Code <> 0) then RaiseException('Stream Deck을 직접 종료한 뒤 제거를 다시 실행해 주세요.');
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
