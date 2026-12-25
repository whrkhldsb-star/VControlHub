/**
 * Output of the list programs. The Windows rows are the list program's own output on a Windows Server 2025 (a
 * subset); the systemd blocks follow `systemctl show --property=…` of systemd 249 (Ubuntu 22.04), 252 (Debian 12,
 * Rocky 9) and 255 (Ubuntu 24.04), which print the same `Key=Value` blocks.
 */
const show = (units: string[]) => units.join("\n\n");

export const UBUNTU_2204 = show([
  "Result=success\nNRestarts=0\nExecMainStatus=0\nId=nginx.service\nDescription=A high performance web server and a reverse proxy server\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nActiveEnterTimestamp=Mon 2026-12-21 06:12:44 UTC",
  "Result=exit-code\nNRestarts=0\nExecMainStatus=78\nId=php8.1-fpm.service\nDescription=The PHP 8.1 FastCGI Process Manager\nLoadState=loaded\nActiveState=failed\nSubState=failed\nUnitFileState=enabled\nActiveEnterTimestamp=Mon 2026-12-21 06:12:40 UTC",
  "Result=success\nNRestarts=0\nExecMainStatus=0\nId=systemd-fsck@dev-disk-by\\x2duuid-5b8e3c2a\\x2d1f4d.service\nDescription=File System Check on /dev/disk/by-uuid/5b8e3c2a-1f4d\nLoadState=loaded\nActiveState=active\nSubState=exited\nUnitFileState=static\nActiveEnterTimestamp=Fri 2026-12-04 13:38:41 UTC",
  "Result=success\nNRestarts=0\nExecMainStatus=0\nId=getty@tty1.service\nDescription=Getty on tty1\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nActiveEnterTimestamp=Fri 2026-12-04 13:38:44 UTC",
  "Result=success\nNRestarts=0\nExecMainStatus=0\nId=systemd-timesyncd.service\nDescription=systemd-timesyncd.service\nLoadState=masked\nActiveState=inactive\nSubState=dead\nUnitFileState=masked\nActiveEnterTimestamp=",
  "Result=success\nNRestarts=0\nExecMainStatus=0\nId=plymouth-start.service\nDescription=plymouth-start.service\nLoadState=not-found\nActiveState=inactive\nSubState=dead\nUnitFileState=\nActiveEnterTimestamp=",
  "Result=exit-code\nNRestarts=7\nExecMainStatus=1\nId=app-worker.service\nDescription=App worker\nLoadState=loaded\nActiveState=activating\nSubState=auto-restart\nUnitFileState=enabled\nActiveEnterTimestamp=Tue 2026-12-22 08:01:02 UTC",
  "Result=success\nNRestarts=0\nExecMainStatus=0\nId=vch-agent.service\nDescription=VControlHub Agent\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nActiveEnterTimestamp=Tue 2026-12-22 07:00:00 UTC",
]) + "\n@@vch-unit-files@@\n" + [
  "nginx.service                              enabled         enabled",
  "php8.1-fpm.service                         enabled         enabled",
  "getty@.service                             enabled         enabled",
  "systemd-fsck@.service                      static          -",
  "systemd-timesyncd.service                  masked          enabled",
  "rsync.service                              disabled        enabled",
  "vch-agent.service                          enabled         enabled",
].join("\n") + "\n";

export const DEBIAN_12 = show([
  "Result=success\nNRestarts=0\nExecMainStatus=0\nId=ssh.service\nDescription=OpenBSD Secure Shell server\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nActiveEnterTimestamp=Sun 2026-12-20 22:41:09 UTC",
  "Result=success\nNRestarts=0\nExecMainStatus=0\nId=cron.service\nDescription=Regular background program processing daemon\nLoadState=loaded\nActiveState=inactive\nSubState=dead\nUnitFileState=disabled\nActiveEnterTimestamp=Sun 2026-12-20 22:41:08 UTC",
]) + "\n@@vch-unit-files@@\nssh.service enabled enabled\ncron.service disabled enabled\n";

export const ROCKY_9 = show([
  "Result=success\nNRestarts=0\nExecMainStatus=0\nId=sshd.service\nDescription=OpenSSH server daemon\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nActiveEnterTimestamp=Sat 2026-12-19 03:05:59 UTC",
  "Result=timeout\nNRestarts=0\nExecMainStatus=0\nId=firewalld.service\nDescription=firewalld - dynamic firewall daemon\nLoadState=loaded\nActiveState=failed\nSubState=failed\nUnitFileState=enabled\nActiveEnterTimestamp=",
  "Result=success\nNRestarts=0\nExecMainStatus=0\nId=NetworkManager.service\nDescription=Network Manager\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\nActiveEnterTimestamp=Sat 2026-12-19 03:05:51 UTC",
]) + "\n@@vch-unit-files@@\nsshd.service enabled disabled\nfirewalld.service enabled enabled\nNetworkManager.service enabled enabled\n";

export const UBUNTU_2404 = show([
  "Result=success\nNRestarts=0\nExecMainStatus=0\nId=ssh.service\nDescription=OpenBSD Secure Shell server\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=disabled\nActiveEnterTimestamp=Tue 2026-12-22 09:30:00 UTC",
]) + "\n@@vch-unit-files@@\nssh.service disabled enabled\nsshd.service alias -\nssh.socket enabled enabled\n";

export const WINDOWS_SERVER_2025 = String.raw`[{"Name":"ALG","DisplayName":"Application Layer Gateway Service","State":"Stopped","StartMode":"Manual","Delayed":false,"ExitCode":1077,"SpecificExitCode":0,"Since":null},{"Name":"Appinfo","DisplayName":"Application Information","State":"Running","StartMode":"Manual","Delayed":false,"ExitCode":0,"SpecificExitCode":0,"Since":"2026-12-04T13:39:57.7335280Z"},{"Name":"AppVClient","DisplayName":"Microsoft App-V Client","State":"Stopped","StartMode":"Disabled","Delayed":false,"ExitCode":1077,"SpecificExitCode":0,"Since":null},{"Name":"ArcProxy","DisplayName":"Azure Arc Proxy","State":"Running","StartMode":"Auto","Delayed":true,"ExitCode":0,"SpecificExitCode":0,"Since":"2026-12-04T13:40:53.0409070Z"},{"Name":"RemoteRegistry","DisplayName":"Remote Registry","State":"Stopped","StartMode":"Auto","Delayed":false,"ExitCode":0,"SpecificExitCode":0,"Since":null},{"Name":"sshd","DisplayName":"OpenSSH SSH Server","State":"Running","StartMode":"Auto","Delayed":false,"ExitCode":0,"SpecificExitCode":0,"Since":"2026-12-04T13:38:50.9285990Z"},{"Name":"TermService","DisplayName":"Remote Desktop Services","State":"Running","StartMode":"Auto","Delayed":false,"ExitCode":0,"SpecificExitCode":0,"Since":"2026-12-04T13:38:49.9650230Z"},{"Name":"LSM","DisplayName":"LSM","State":"Running","StartMode":"Unknown","Delayed":null,"ExitCode":0,"SpecificExitCode":0,"Since":"2026-12-04T13:38:49.6686970Z"}]`;

/** A Chinese Windows: the program escapes everything outside ASCII. Plus a crashed service and one without an exit code. */
export const WINDOWS_CHINESE = String.raw`[{"Name":"MSSQL$SQLEXPRESS","DisplayName":"SQL Server (SQLEXPRESS)","State":"Stopped","StartMode":"Auto","Delayed":false,"ExitCode":1067,"SpecificExitCode":0,"Since":null},{"Name":"Spooler","DisplayName":"打印后台处理程序","State":"Running","StartMode":"Auto","Delayed":false,"ExitCode":0,"SpecificExitCode":0,"Since":"2026-12-22T01:02:03.0000000Z"},{"Name":"LegacyAgent","DisplayName":"Legacy agent","State":"Stopped","StartMode":"Auto","Delayed":false,"ExitCode":null,"SpecificExitCode":null,"Since":null},{"Name":"VControlHubAgent","DisplayName":"VControlHub Agent","State":"Running","StartMode":"Auto","Delayed":false,"ExitCode":0,"SpecificExitCode":0,"Since":"2026-12-22T00:00:00.0000000Z"}]`;

/** PowerShell writes one object, not an array, when there is a single service. */
export const WINDOWS_ONE = String.raw`{"Name":"W3SVC","DisplayName":"World Wide Web Publishing Service","State":"Running","StartMode":"Auto","Delayed":false,"ExitCode":0,"SpecificExitCode":0,"Since":"2026-12-22T02:00:00.0000000Z"}`;
