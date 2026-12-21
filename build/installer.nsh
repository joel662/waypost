; Adds an installer page asking "Start Waypost when I sign in to Windows?".
; The in-app Settings toggle writes the same registry entry, so the two stay consistent.
!include nsDialogs.nsh
!include LogicLib.nsh

!ifndef BUILD_UNINSTALLER
  Var WfCheck
  Var WfAutostart

  Function WaypostOptionsCreate
    nsDialogs::Create 1018
    Pop $0
    ${NSD_CreateLabel} 0 0 100% 24u "Choose how Waypost should behave on this PC."
    Pop $0
    ${NSD_CreateCheckbox} 0 30u 100% 12u "Start Waypost when I sign in to Windows (runs quietly in the tray)"
    Pop $WfCheck
    nsDialogs::Show
  FunctionEnd

  Function WaypostOptionsLeave
    ${NSD_GetState} $WfCheck $WfAutostart
  FunctionEnd
!endif

!macro customWelcomePage
  !insertmacro MUI_PAGE_WELCOME
  !ifndef BUILD_UNINSTALLER
    Page custom WaypostOptionsCreate WaypostOptionsLeave
  !endif
!macroend

!macro customInstall
  ${If} $WfAutostart == ${BST_CHECKED}
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Waypost" '"$INSTDIR\${PRODUCT_FILENAME}.exe" --hidden'
  ${EndIf}
!macroend

!macro customUnInstall
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Waypost"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "WorkFlow"
!macroend
