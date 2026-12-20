@echo off
setlocal EnableExtensions
title AceStream-Manager - one-click VLC launcher setup

echo ==================================================================
echo  AceStream-Manager - one-click VLC launcher (Windows helper)
echo ==================================================================
echo.
echo This registers a small "acevlc://" launcher for YOUR user account
echo only (HKCU registry, no admin rights). It does NOT touch the .m3u
echo file associations and installs nothing: after this one-time setup,
echo the "Launch VLC now" link on the watch page starts VLC with the
echo stream directly.
echo.

set "VLC_EXE="

rem ---- 1. find vlc.exe: standard folders first, then the installer's App Paths ----
if exist "%ProgramFiles%\VideoLAN\VLC\vlc.exe" set "VLC_EXE=%ProgramFiles%\VideoLAN\VLC\vlc.exe"
if not defined VLC_EXE if exist "%ProgramFiles(x86)%\VideoLAN\VLC\vlc.exe" set "VLC_EXE=%ProgramFiles(x86)%\VideoLAN\VLC\vlc.exe"
if not defined VLC_EXE if exist "%LocalAppData%\VideoLAN\VLC\vlc.exe" set "VLC_EXE=%LocalAppData%\VideoLAN\VLC\vlc.exe"

if defined VLC_EXE goto found_vlc

for /f "tokens=2,*" %%A in ('reg query "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\vlc.exe" /ve 2^>nul ^| findstr /i "REG_SZ"') do set "VLC_EXE=%%B"

if defined VLC_EXE goto found_vlc

echo VLC was not found in the standard folders.
set /p "VLC_EXE=Enter the full path to vlc.exe and press Enter: "

if not defined VLC_EXE goto no_vlc

:found_vlc
if exist "%VLC_EXE%" goto vlc_ok

:no_vlc
echo.
echo ERROR: no valid vlc.exe path given. Nothing was changed.
pause
exit /b 1

:vlc_ok
set "VBS_FILE=%~dp0acevlc-launch.vbs"
if exist "%VBS_FILE%" goto do_register

echo.
echo ERROR: acevlc-launch.vbs was not found next to this script.
echo Keep acevlc-setup.bat and acevlc-launch.vbs in the SAME folder
echo and run this setup again from there.
pause
exit /b 1

:do_register
rem ---- 2. register the acevlc:// protocol for the current user (HKCU) ----
reg add "HKCU\Software\Classes\acevlc" /ve /d "URL:AceStream VLC Launcher" /f >nul
reg add "HKCU\Software\Classes\acevlc" /v "URL Protocol" /d "" /f >nul
reg add "HKCU\Software\Classes\acevlc\DefaultIcon" /ve /d "\"%VLC_EXE%\",0" /f >nul
reg add "HKCU\Software\Classes\acevlc\shell\open\command" /ve /d "\"%SystemRoot%\System32\wscript.exe\" \"%VBS_FILE%\" \"%%1\"" /f >nul
reg add "HKCU\Software\AceVLC" /v "VlcPath" /d "%VLC_EXE%" /f >nul

echo.
echo Setup complete.
echo   VLC found:  %VLC_EXE%
echo   Launcher:   %VBS_FILE%
echo.
echo Back on the watch page, use the green "Launch VLC now" button:
echo it starts VLC with the stream in one click, no dialogs.
echo.
echo These two files should stay where they are - the launcher points
echo to them by path. If you delete or move them, run this setup again
echo from the new location.
echo.
pause
