Option Explicit
Dim fso, runner, baseDir, quote, command, code, localDir, reportName, reportFile, message, reader, launchError, monitorCommand
Set fso = CreateObject("Scripting.FileSystemObject")
Set runner = CreateObject("WScript.Shell")
runner.Environment("PROCESS").Remove "NODE_OPTIONS"
runner.Environment("PROCESS").Remove "NODE_PATH"
runner.Environment("PROCESS").Remove "ELECTRON_RUN_AS_NODE"
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
quote = Chr(34)
If WScript.Arguments.Count = 0 Then
  ' Release the calling CMD immediately; only the hidden monitor waits for Node.
  monitorCommand = quote & fso.BuildPath(runner.ExpandEnvironmentStrings("%SystemRoot%"), "System32\wscript.exe") & quote & _
    " " & quote & WScript.ScriptFullName & quote & " --monitor"
  On Error Resume Next
  runner.Run monitorCommand, 0, False
  launchError = Err.Number
  Err.Clear
  On Error GoTo 0
  If launchError <> 0 Then MsgBox "Cannot start the hidden desktop monitor.", 16, "Qiyu Terminal"
  WScript.Quit launchError
End If
runner.CurrentDirectory = baseDir
localDir = fso.BuildPath(baseDir, ".local")
reportName = "desktop-startup-" & fso.GetTempName & ".txt"
reportFile = fso.BuildPath(localDir, reportName)
command = quote & "node.exe" & quote & " " & quote & fso.BuildPath(baseDir, "src\desktop\launch.mjs") & quote & _
  " --startup-report " & quote & reportName & quote
On Error Resume Next
code = runner.Run(command, 0, True)
launchError = Err.Number
Err.Clear
On Error GoTo 0
If launchError <> 0 Then
  MsgBox "Cannot start Node.js. Please check the Node.js 24 installation and PATH." & vbCrLf & _
    "Application: " & baseDir, 16, "Qiyu Terminal"
ElseIf code <> 0 Then
  If runner.Environment("PROCESS")("QIYU_TEST_SILENT") = "1" Then WScript.Quit code
  message = "The desktop terminal did not start (exit " & code & ")." & vbCrLf & vbCrLf & _
    "Please check:" & vbCrLf & fso.BuildPath(localDir, "desktop-launch.log") & vbCrLf & _
    fso.BuildPath(localDir, "desktop-boot.log")
  On Error Resume Next
  If fso.FileExists(reportFile) Then
    Set reader = fso.OpenTextFile(reportFile, 1, False, -1)
    If Err.Number = 0 Then
      message = reader.ReadAll
      reader.Close
      fso.DeleteFile reportFile, True
    End If
  End If
  Err.Clear
  On Error GoTo 0
  MsgBox message, 16, "Qiyu Terminal"
End If
