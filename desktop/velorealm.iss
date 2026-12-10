; VeloRealm desktop installer (Inno Setup 6). Built by desktop/build.py, which passes AppVersion, AppDir (the
; @electron/packager output folder), IconFile and OutputDir.
; Per-user install without admin rights. Rides, history and settings live in %APPDATA%\VeloRealm (the window's
; storage) and are kept on uninstall.

#ifndef AppVersion
  #error AppVersion is required
#endif

[Setup]
AppId={{5E5232A7-4DF8-4CFD-8FFF-DC26290C3F1E}
AppName=VeloRealm
AppVersion={#AppVersion}
AppPublisher=VeloRealm
DefaultDirName={localappdata}\Programs\VeloRealm
DefaultGroupName=VeloRealm
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir={#OutputDir}
OutputBaseFilename=VeloRealm-{#AppVersion}-windows-x64-setup
SetupIconFile={#IconFile}
UninstallDisplayIcon={app}\VeloRealm.exe
Compression=lzma2
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes

[Languages]
; Inno Setup ships no official Simplified Chinese messages file, so the wizard is in English.
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#AppDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\VeloRealm"; Filename: "{app}\VeloRealm.exe"; WorkingDir: "{app}"
Name: "{autodesktop}\VeloRealm"; Filename: "{app}\VeloRealm.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Registry]
; The velorealm:// app link scheme; Windows passes the link as an argument.
Root: HKCU; Subkey: "Software\Classes\velorealm"; ValueType: string; ValueName: ""; ValueData: "URL:VeloRealm Protocol"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\velorealm"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\velorealm\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: """{app}\VeloRealm.exe"",0"
Root: HKCU; Subkey: "Software\Classes\velorealm\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\VeloRealm.exe"" ""%1"""

[Run]
Filename: "{app}\VeloRealm.exe"; WorkingDir: "{app}"; Description: "{cm:LaunchProgram,VeloRealm}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{app}\resources"
