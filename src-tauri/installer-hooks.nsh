; NSIS install/uninstall hooks (referenced by bundle.windows.nsis.installerHooks in tauri.conf.json).
; Kept ASCII-only on purpose: NSIS may misread a UTF-8 script that has no BOM.
;
; When the user turns on "start at login" in the app settings, the app writes a value under
; HKCU\Software\Microsoft\Windows\CurrentVersion\Run. Tauri's NSIS template does not remove it on
; uninstall, so Windows would keep trying to launch a program that no longer exists at every login.
; Remove it right after uninstall.
;
; The value name MUST match AUTOSTART_NAME in src-tauri/src/lib.rs (it is pinned there on purpose,
; so it does not change when productName changes).
!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "QuickNote"
!macroend
