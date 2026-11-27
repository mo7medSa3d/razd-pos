; RAZD POS & ERP v7.3.0 — Inno Setup 1-Click Windows Installer Script
[Setup]
AppName=RAZD POS & ERP
AppVersion=7.3.0
DefaultDirName={autopf}\RAZD_POS
DefaultGroupName=RAZD POS
OutputDir=Output
OutputBaseFilename=RAZD_POS_Setup_7.3.0
Compression=lzma2
SolidCompression=yes
PrivilegesRequired=lowest

[Files]
Source: "..\dist\RAZD_POS\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\RAZD POS"; Filename: "{app}\RAZD_POS.exe"
Name: "{autodesktop}\RAZD POS"; Filename: "{app}\RAZD_POS.exe"
Name: "{userstartup}\RAZD POS"; Filename: "{app}\RAZD_POS.exe"

[Run]
Filename: "{app}\RAZD_POS.exe"; Description: "Launch RAZD POS & ERP"; Flags: nowait postinstall skipifsilent
