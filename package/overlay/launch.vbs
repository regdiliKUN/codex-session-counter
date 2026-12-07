Option Explicit
Dim fileSystem, shell, installFolder, watcherFile, overlayFile
Set fileSystem = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
installFolder = fileSystem.GetParentFolderName(WScript.ScriptFullName)
watcherFile = fileSystem.BuildPath(installFolder, "CodexCounterWatcher.exe")
overlayFile = fileSystem.BuildPath(installFolder, "CodexCounterOverlay.exe")
If Not fileSystem.FileExists(watcherFile) Or Not fileSystem.FileExists(overlayFile) Then
    WScript.Quit 2
End If
shell.CurrentDirectory = installFolder
shell.Run Chr(34) & watcherFile & Chr(34), 0, False
shell.Run Chr(34) & overlayFile & Chr(34), 0, False
