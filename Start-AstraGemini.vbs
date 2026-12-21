Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
Set env = shell.Environment("Process")
If WScript.Arguments.Count > 0 Then env("ASTRA_MODE") = WScript.Arguments(0)
If WScript.Arguments.Count > 1 Then env("ASTRA_BRIDGE_ROOT") = WScript.Arguments(1)
dir = fso.GetParentFolderName(WScript.ScriptFullName)
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & dir & "\tray.ps1"""
shell.Run cmd, 0, False
