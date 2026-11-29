@echo off
cd /d "%~dp0"
where py >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    py -3 santa.py
    goto finish
)
where python >nul 2>nul
if %ERRORLEVEL% EQU 0 (
    python santa.py
    goto finish
)
echo Install Python 3 from https://www.python.org/downloads/windows/ and try again.
:finish
pause
