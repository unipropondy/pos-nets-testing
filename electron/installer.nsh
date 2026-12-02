!macro customInit
  InitPluginsDir
  ; Preserve existing database config, NETS ECR2/ECR3 config, and unresolved transaction files during upgrades
  ${If} ${FileExists} "$INSTDIR\resources\backend\.env"
    CreateDirectory "$PLUGINSDIR\preserve\backend"
    CopyFiles /SILENT "$INSTDIR\resources\backend\.env" "$PLUGINSDIR\preserve\backend\.env"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\resources\backend\config\netsConfig.json"
    CreateDirectory "$PLUGINSDIR\preserve\backend\config"
    CopyFiles /SILENT "$INSTDIR\resources\backend\config\netsConfig.json" "$PLUGINSDIR\preserve\backend\config\netsConfig.json"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\resources\backend\config\netsEcn.json"
    CreateDirectory "$PLUGINSDIR\preserve\backend\config"
    CopyFiles /SILENT "$INSTDIR\resources\backend\config\netsEcn.json" "$PLUGINSDIR\preserve\backend\config\netsEcn.json"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\resources\backend\config\netsUnresolved.json"
    CreateDirectory "$PLUGINSDIR\preserve\backend\config"
    CopyFiles /SILENT "$INSTDIR\resources\backend\config\netsUnresolved.json" "$PLUGINSDIR\preserve\backend\config\netsUnresolved.json"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\resources\backend\config\netsUnresolved.json.bak"
    CreateDirectory "$PLUGINSDIR\preserve\backend\config"
    CopyFiles /SILENT "$INSTDIR\resources\backend\config\netsUnresolved.json.bak" "$PLUGINSDIR\preserve\backend\config\netsUnresolved.json.bak"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\resources\backend\config\netsEcr3Unresolved.json"
    CreateDirectory "$PLUGINSDIR\preserve\backend\config"
    CopyFiles /SILENT "$INSTDIR\resources\backend\config\netsEcr3Unresolved.json" "$PLUGINSDIR\preserve\backend\config\netsEcr3Unresolved.json"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\resources\backend\config\netsAuditHistory.json"
    CreateDirectory "$PLUGINSDIR\preserve\backend\config"
    CopyFiles /SILENT "$INSTDIR\resources\backend\config\netsAuditHistory.json" "$PLUGINSDIR\preserve\backend\config\netsAuditHistory.json"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\resources\ecr3-bridge\ECR\Config.xml"
    CreateDirectory "$PLUGINSDIR\preserve\ecr3-bridge\ECR"
    CopyFiles /SILENT "$INSTDIR\resources\ecr3-bridge\ECR\Config.xml" "$PLUGINSDIR\preserve\ecr3-bridge\ECR\Config.xml"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\resources\ecr3-bridge\ECR3\Config.xml"
    CreateDirectory "$PLUGINSDIR\preserve\ecr3-bridge\ECR3"
    CopyFiles /SILENT "$INSTDIR\resources\ecr3-bridge\ECR3\Config.xml" "$PLUGINSDIR\preserve\ecr3-bridge\ECR3\Config.xml"
  ${EndIf}
!macroend

!macro customInstall
  ; Restore preserved customer database config, NETS config, and unresolved transactions on upgrade
  ${If} ${FileExists} "$PLUGINSDIR\preserve\backend\.env"
    CreateDirectory "$INSTDIR\resources\backend"
    CopyFiles /SILENT "$PLUGINSDIR\preserve\backend\.env" "$INSTDIR\resources\backend\.env"
  ${EndIf}
  ${If} ${FileExists} "$PLUGINSDIR\preserve\backend\config\netsConfig.json"
    CreateDirectory "$INSTDIR\resources\backend\config"
    CopyFiles /SILENT "$PLUGINSDIR\preserve\backend\config\netsConfig.json" "$INSTDIR\resources\backend\config\netsConfig.json"
  ${EndIf}
  ${If} ${FileExists} "$PLUGINSDIR\preserve\backend\config\netsEcn.json"
    CreateDirectory "$INSTDIR\resources\backend\config"
    CopyFiles /SILENT "$PLUGINSDIR\preserve\backend\config\netsEcn.json" "$INSTDIR\resources\backend\config\netsEcn.json"
  ${EndIf}
  ${If} ${FileExists} "$PLUGINSDIR\preserve\backend\config\netsUnresolved.json"
    CreateDirectory "$INSTDIR\resources\backend\config"
    CopyFiles /SILENT "$PLUGINSDIR\preserve\backend\config\netsUnresolved.json" "$INSTDIR\resources\backend\config\netsUnresolved.json"
  ${EndIf}
  ${If} ${FileExists} "$PLUGINSDIR\preserve\backend\config\netsUnresolved.json.bak"
    CreateDirectory "$INSTDIR\resources\backend\config"
    CopyFiles /SILENT "$PLUGINSDIR\preserve\backend\config\netsUnresolved.json.bak" "$INSTDIR\resources\backend\config\netsUnresolved.json.bak"
  ${EndIf}
  ${If} ${FileExists} "$PLUGINSDIR\preserve\backend\config\netsEcr3Unresolved.json"
    CreateDirectory "$INSTDIR\resources\backend\config"
    CopyFiles /SILENT "$PLUGINSDIR\preserve\backend\config\netsEcr3Unresolved.json" "$INSTDIR\resources\backend\config\netsEcr3Unresolved.json"
  ${EndIf}
  ${If} ${FileExists} "$PLUGINSDIR\preserve\backend\config\netsAuditHistory.json"
    CreateDirectory "$INSTDIR\resources\backend\config"
    CopyFiles /SILENT "$INSTDIR\resources\backend\config\netsAuditHistory.json" "$INSTDIR\resources\backend\config\netsAuditHistory.json"
  ${EndIf}
  ${If} ${FileExists} "$PLUGINSDIR\preserve\ecr3-bridge\ECR\Config.xml"
    CreateDirectory "$INSTDIR\resources\ecr3-bridge\ECR"
    CopyFiles /SILENT "$PLUGINSDIR\preserve\ecr3-bridge\ECR\Config.xml" "$INSTDIR\resources\ecr3-bridge\ECR\Config.xml"
  ${EndIf}
  ${If} ${FileExists} "$PLUGINSDIR\preserve\ecr3-bridge\ECR3\Config.xml"
    CreateDirectory "$INSTDIR\resources\ecr3-bridge\ECR3"
    CopyFiles /SILENT "$PLUGINSDIR\preserve\ecr3-bridge\ECR3\Config.xml" "$INSTDIR\resources\ecr3-bridge\ECR3\Config.xml"
  ${EndIf}

  ; Standardized persistent log directory for Smart POS across all users and services: C:\ProgramData\SmartPOS\logs
  CreateDirectory "$APPDATA\..\..\ProgramData\SmartPOS\logs"
  
  ; Ensure Desktop and Start Menu shortcuts open the correct persistent log folder
  CreateShortCut "$DESKTOP\Smart POS Logs.lnk" "$WINDIR\explorer.exe" '"$APPDATA\..\..\ProgramData\SmartPOS\logs"' "" "" "" "" "Open Smart POS Logs Folder"
  CreateShortCut "$SMPROGRAMS\Smart POS\Smart POS Logs.lnk" "$WINDIR\explorer.exe" '"$APPDATA\..\..\ProgramData\SmartPOS\logs"' "" "" "" "" "Open Smart POS Logs Folder"
  
  ; Clean up legacy UniPro shortcuts if present
  Delete "$DESKTOP\UniPro POS Logs.lnk"
  Delete "$SMPROGRAMS\UniPro POS\UniPro POS Logs.lnk"
!macroend

!macro customUnInstall
  Delete "$DESKTOP\Smart POS Logs.lnk"
  Delete "$SMPROGRAMS\Smart POS\Smart POS Logs.lnk"
  Delete "$DESKTOP\UniPro POS Logs.lnk"
  Delete "$SMPROGRAMS\UniPro POS\UniPro POS Logs.lnk"
!macroend
