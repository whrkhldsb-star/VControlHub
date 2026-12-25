import { describe, expect, it } from "vitest";
import { commandStops, servicesStoppedBy } from "../typed-stops";

describe("a command that only stops a service", () => {
  it("is read on Linux, with sudo, several units, a disable or a look at the result", () => {
    for (const command of [
      "systemctl stop nginx", "sudo systemctl stop nginx.service", "sudo -n systemctl stop -- nginx.service", "/usr/bin/systemctl stop --quiet nginx",
      "sudo -u root systemctl stop nginx", "service nginx stop", "systemctl disable --now nginx", "systemctl stop nginx 2>/dev/null",
      "systemctl stop nginx && systemctl status nginx --no-pager", "systemctl stop nginx; sleep 2; systemctl is-active nginx",
    ]) expect(commandStops(command, "systemd", "nginx.service"), command).toBe(true);
    expect(servicesStoppedBy("systemctl stop web db.service 'app@1.service'", "systemd")).toEqual(["web.service", "db.service", "app@1.service"]);
  });

  it("is none when anything else is done, or when it only names the service", () => {
    for (const command of [
      "systemctl stop nginx && ./deploy.sh", "systemctl stop nginx; systemctl start nginx", "systemctl stop nginx && rm -rf /srv/old", "systemctl restart nginx",
      "systemctl disable nginx", "systemctl status nginx", "systemctl --user stop nginx", "echo systemctl stop nginx", "systemctl stop $(cat units)",
      "systemctl stop nginx &", "ssh web systemctl stop nginx", "systemctl stop nginx | tee /tmp/log", "", "systemctl stop 'nginx",
    ]) expect(commandStops(command, "systemd", "nginx.service"), command).toBe(false);
    expect(commandStops("systemctl stop nginx", "systemd", "nginx-exporter.service")).toBe(false);
  });

  it("is read on Windows, in any case and through PowerShell", () => {
    for (const command of [
      "Stop-Service W3SVC", "stop-service -Name 'w3svc' -Force", "Stop-Service -Force -Name W3SVC", "net stop W3SVC", "net stop \"W3SVC\" /y", "sc.exe stop W3SVC",
      "powershell -NoProfile -Command \"Stop-Service -Name 'W3SVC'\"", "powershell.exe Stop-Service W3SVC",
    ]) expect(commandStops(command, "windows", "W3SVC"), command).toBe(true);
    for (const command of ["Restart-Service W3SVC", "Stop-Service W3SVC; Start-Service W3SVC", "net stop W3SVC && deploy.cmd", "Get-Service W3SVC", "Stop-Service W3SVC,MSSQLSERVER"]) {
      expect(commandStops(command, "windows", "W3SVC"), command).toBe(false);
    }
    expect(commandStops("Stop-Service 'MSSQL$SQLEXPRESS'", "windows", "MSSQL$SQLEXPRESS")).toBe(true);
  });
});
