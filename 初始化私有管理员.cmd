@echo off
setlocal
set "SSH_USER=%~1"
if not defined SSH_USER set "SSH_USER=root"
echo This creates the administrator account "zhoushu".
echo It only works the FIRST time; later runs report that the account already exists.
echo After SSH login, type the new web password when asked, then press Enter.
ssh -t -o StrictHostKeyChecking=yes "%SSH_USER%@45.205.27.41" "cd /opt/soutui-account && echo 'Enter the web password for zhoushu (at least 8 characters), then press Enter:' && (trap 'stty echo' EXIT; stty -echo && docker compose -p soutui-account -f compose.private.yaml exec -T account node create-user.mjs zhoushu --admin)"
pause
endlocal