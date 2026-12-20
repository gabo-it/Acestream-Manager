' acevlc:// protocol launcher (installed by acevlc-setup.bat)
' ---------------------------------------------------------------------------
' Receives the URL the browser hands over when an "acevlc://..." link is
' clicked, i.e. acevlc://play/<url-encoded stream url>. This script strips
' our prefix, decodes it back to the plain http URL and opens it in VLC.
' The VLC path is read from HKCU\Software\AceVLC\VlcPath (written by the
' setup script); if missing or stale it is re-detected automatically and
' stored again. Runs under wscript.exe: no console window ever flashes.
' No admin rights involved: everything lives under HKCU.

Option Explicit

Dim shell, fs, raw, url, vlcPath

If WScript.Arguments.Count < 1 Then WScript.Quit 1

Set shell = CreateObject("WScript.Shell")
Set fs = CreateObject("Scripting.FileSystemObject")

raw = WScript.Arguments(0)
url = raw
' strip our scheme prefix (first occurrence, case-insensitive)
url = Replace(url, "acevlc://play/", "", 1, 1, vbTextCompare)
url = Replace(url, "acevlc://", "", 1, 1, vbTextCompare)
url = Replace(url, "acevlc:", "", 1, 1, vbTextCompare)
url = Trim(url)
' back from acevlc://play/http%3A%2F%2F... to http://...
url = UrlDecode(url)

' only real network streams make sense for VLC
If Len(url) = 0 Then WScript.Quit 1
If InStr(1, url, "http://", vbTextCompare) <> 1 And InStr(1, url, "https://", vbTextCompare) <> 1 Then WScript.Quit 1

vlcPath = ""
On Error Resume Next
vlcPath = shell.RegRead("HKCU\Software\AceVLC\VlcPath")
If Err.Number <> 0 Then vlcPath = "" : Err.Clear
On Error GoTo 0

If vlcPath = "" Or Not fs.FileExists(vlcPath) Then
  vlcPath = FindVlc()
  If vlcPath <> "" Then
    ' remember for next time
    On Error Resume Next
    shell.RegWrite "HKCU\Software\AceVLC\VlcPath", vlcPath, "REG_SZ"
    On Error GoTo 0
  End If
End If

If vlcPath = "" Then
  MsgBox "VLC was not found on this computer." & vbCrLf & _
         "Run acevlc-setup.bat again (and point it to vlc.exe) to fix the acevlc:// launcher.", _
         16, "AceStream VLC launcher"
  WScript.Quit 1
End If

shell.Run """" & vlcPath & """ """ & url & """", 1, False
WScript.Quit 0


Function FindVlc()
  Dim candidates, p, v
  FindVlc = ""
  ' path registered by the VLC installer (App Paths)
  v = ""
  On Error Resume Next
  v = shell.RegRead("HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\vlc.exe\")
  If Err.Number <> 0 Then v = "" : Err.Clear
  On Error GoTo 0
  If v <> "" Then
    If fs.FileExists(v) Then
      FindVlc = v
      Exit Function
    End If
  End If
  candidates = Array( _
    shell.ExpandEnvironmentStrings("%ProgramFiles%") & "\VideoLAN\VLC\vlc.exe", _
    shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\VideoLAN\VLC\vlc.exe", _
    shell.ExpandEnvironmentStrings("%LocalAppData%") & "\VideoLAN\VLC\vlc.exe" )
  For Each p In candidates
    If fs.FileExists(p) Then
      FindVlc = p
      Exit Function
    End If
  Next
End Function


Function UrlDecode(s)
  Dim i, c, out, hex2
  out = ""
  i = 1
  Do While i <= Len(s)
    c = Mid(s, i, 1)
    If c = "%" And i + 2 <= Len(s) Then
      hex2 = Mid(s, i + 1, 2)
      If IsHex(hex2) Then
        out = out & Chr(CLng("&H" & hex2))
        i = i + 3
      Else
        out = out & c
        i = i + 1
      End If
    Else
      out = out & c
      i = i + 1
    End If
  Loop
  UrlDecode = out
End Function


Function IsHex(s)
  Dim i, c
  IsHex = False
  If Len(s) <> 2 Then Exit Function
  For i = 1 To 2
    c = Mid(s, i, 1)
    If InStr("0123456789abcdefABCDEF", c) = 0 Then Exit Function
  Next
  IsHex = True
End Function
