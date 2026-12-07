@echo off
setlocal
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "SCRIPTS=%~dp0scripts"
:menu
echo ====================================
echo        SamSUCKS Installer
echo ====================================
echo.
echo 1. First-Time Setup
echo 2. Install SamSUCKS
echo 3. Update SamSUCKS
echo 4. Uninstall SamSUCKS
echo 5. Connect to Samsung TV
echo 6. Run Diagnostics
echo 7. Exit
echo.
choice /c 1234567 /n /m "Select an option: "
if errorlevel 255 exit /b 1
if errorlevel 7 exit /b 0
if errorlevel 6 goto diagnose
if errorlevel 5 goto connect
if errorlevel 4 goto uninstall
if errorlevel 3 goto update
if errorlevel 2 goto install
if errorlevel 1 goto setup
exit /b 0
:setup
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%SCRIPTS%\setup.ps1"
goto result
:install
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%SCRIPTS%\deploy.ps1" -Action Install
goto result
:update
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%SCRIPTS%\deploy.ps1" -Action Update
goto result
:uninstall
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%SCRIPTS%\deploy.ps1" -Action Uninstall
goto result
:connect
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%SCRIPTS%\setup.ps1" -ConnectOnly
goto result
:diagnose
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%SCRIPTS%\diagnose.ps1"
:result
if errorlevel 1 echo Operation did not complete. See the message above.
echo.
pause
goto menu
