@echo off
setlocal
set "SSH_USER=%~1"
if not defined SSH_USER set "SSH_USER=root"
set "SSH_TARGET=%SSH_USER%@45.205.27.41"
echo Opening private tunnel. Keep this window open while using the admin page.
echo After SSH login, open http://127.0.0.1:18457/admin in your browser.
ssh -N -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 127.0.0.1:18457:127.0.0.1:18457 "%SSH_TARGET%"
if errorlevel 1 pause
endlocal
