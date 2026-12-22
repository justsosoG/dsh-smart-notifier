' dsh-smart-notifier hidden click launcher (no console window).
' Windows starts this through HKCU\Software\Classes\dsh-smart-notifier\shell\open\command
' when the user clicks a notification banner, which then runs focus-window.ps1 hidden.
Option Explicit

Dim key, libDir, script, shell, fso, qt
qt = Chr(34)
libDir = ""

Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

On Error Resume Next
libDir = shell.RegRead("HKCU\Software\Classes\dsh-smart-notifier\DshSmartNotifierLibDir")
If libDir = "" Or Not fso.FileExists(libDir & "\focus-window.ps1") Then
  key = "HKCU\Software\Classes\AppUserModelId\DeepSeek.Harness.SmartNotifier"
  libDir = shell.RegRead(key & "\DshSmartNotifierLibDir")
End If
On Error GoTo 0

If libDir = "" Or Not fso.FileExists(libDir & "\focus-window.ps1") Then
  WScript.Quit 3
End If

script = libDir & "\focus-window.ps1"
shell.Run "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File " & qt & script & qt, 0, False
