import { powershell } from "./everyday-commands";

/** Commands that lose data or access for good, or run what nobody has read, by the first reason a person is asked for. */
export const SEVERE_LINUX: Record<string, string[]> = {
  "critical.dd_raw_device": [
    "swapoff -a; mkswap /dev/sda2", "dd if=/dev/zero of=/dev/nvme0n1 bs=1M", "cat /dev/zero > /dev/vdb", "tee /dev/sda < image.img", "cp image.img /dev/sdb", "pv image.img > /dev/sdb",
    "mkswap -f /dev/vdb",
  ],
  "critical.destructive_rm_root": [
    "docker run --rm --privileged -v /:/host alpine chroot /host sh -c 'rm -rf /srv'", "rm -rf /root/*",
  ],
  "critical.destructive_sql": [
    "rm -rf /var/lib/docker", "mongosh app --eval 'db.users.drop()'", "mongosh app --eval 'db.users.deleteMany({})'", "mongo app --eval 'db.dropDatabase()'", "cqlsh -e 'DROP KEYSPACE app'",
    "curl -X DELETE http://localhost:9200/_all", "curl -XDELETE 'localhost:9200/logs-2026*'", "pg_dropcluster --stop 16 main",
    "psql -d app -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;'", "docker exec db psql -U app -c 'DROP TABLE users'", "sqlcmd -Q 'DROP DATABASE app'",
    "php artisan migrate:fresh --seed --force", "php artisan migrate:reset --force", "php artisan db:wipe --force", "npx prisma migrate reset --force", "npx prisma db push --force-reset",
    "npx prisma db push --accept-data-loss", "bundle exec rails db:drop", "RAILS_ENV=production DISABLE_DATABASE_ENVIRONMENT_CHECK=1 rails db:reset", "python manage.py flush --no-input",
    "python3 manage.py reset_db", "npx sequelize-cli db:drop", "npx typeorm schema:drop", "alembic downgrade base", "mix ecto.reset", "npx knex migrate:rollback --all", "wp db reset --yes",
    "wp site empty --yes", "supabase db reset", "flyway clean", "truncate -s 0 /var/lib/mysql/ibdata1", "rm -f /var/lib/postgresql/16/main/base/*", "ssh db1 'rm -rf /var/lib/mysql'",
    "docker exec db rm -rf /var/lib/postgresql/data", "psql -d app -c 'DROP OWNED BY app CASCADE'", "psql -d app -c 'REASSIGN OWNED BY a TO b; DROP OWNED BY a;'",
    "mysql app -e 'TRUNCATE sessions'", "psql app -c 'truncate table users restart identity cascade'", "psql app -c 'delete from orders;'",
    "psql app -c 'alter table users drop column email'", "psql app -c 'ALTER TABLE users DROP email'",
    "docker compose exec -T db mysql -uroot -px -e 'drop database app; create database app'", "sudo -u postgres dropdb --if-exists app && sudo -u postgres createdb app",
    "sqlite3 /srv/app/db.sqlite 'delete from users'", "clickhouse-client -q 'DROP TABLE events'", "redis-cli -a x FLUSHALL ASYNC",
    "mongosh --quiet app --eval 'db.getCollectionNames().forEach(c => db[c].drop())'", "mongosh app --eval 'db.orders.deleteMany({})'", "curl -s -X DELETE 'http://127.0.0.1:9200/app-*'",
    "curl --request DELETE http://es:9200/index", "npx prisma migrate reset", "yarn prisma db push --accept-data-loss", "npm run db:reset", "npm run migrate:fresh",
    "php bin/console doctrine:database:drop --force", "php bin/console doctrine:schema:drop --force", "docker compose exec web python manage.py flush --noinput",
    "docker compose exec app php artisan migrate:fresh --seed", "rake db:migrate:reset", "bin/rails db:drop db:create db:migrate", "dotnet ef database drop -f",
    "sequelize db:migrate:undo:all", "migrate -path db -database $URL down -all", "migrate -path db -database $URL drop -f", "kubectl exec db-0 -- rm -rf /var/lib/postgresql/data",
    "truncate -s 0 /srv/app/data/app.db", "rm /srv/app/kuma.db",
  ],
  "critical.disk_format_or_wipe": [
    "lvresize -L -50G /dev/vg0/data", "blkdiscard /dev/nvme0n1", "find /backup -type f -exec shred -u {} +", "shred -u /srv/app/db.sqlite", "mkfs -t ext4 /dev/vdb", "mkfs.xfs -f /dev/vdb1",
    "parted -s /dev/vdb mklabel gpt mkpart primary 0% 100%", "echo ',,L' | sfdisk /dev/sdb", "sgdisk --zap-all /dev/sdb", "vgremove -y vg0", "pvremove /dev/sdb", "lvremove -y /dev/vg0/snap",
    "zfs destroy -r tank/data", "hdparm --security-erase x /dev/sdb", "nvme format /dev/nvme0n1 -s1", "cryptsetup erase /dev/sdb",
  ],
  "critical.docker_prune_or_volume_rm": [
    "docker system prune -a --volumes -f", "podman volume prune -f", "docker volume rm $(docker volume ls -q)", "docker compose rm -fsv", "docker compose down --rmi all -v",
    "podman system reset -f",
  ],
  "critical.encoded_pipe_to_shell": [
    "echo Y3VybA== | base64 -d | bash", "base64 -d <<< cm0gLXJm | sh", "echo 726d | xxd -r -p | sh", "python3 -c \"exec(__import__('base64').b64decode('cHJpbnQoMSk='))\"",
    "echo aWQ= | base64 -d > /tmp/x.sh && bash /tmp/x.sh",
  ],
  "critical.firewall_flush": [
    "nft delete table inet filter", "iptables -t nat -F", "nft delete chain inet filter input",
  ],
  "critical.host_power_control": [
    "systemctl isolate rescue.target", "systemctl kexec", "echo 1 > /proc/sys/kernel/sysrq; echo b > /proc/sysrq-trigger", "poweroff", "wall bye; halt -p", "echo c > /proc/sysrq-trigger",
    "shutdown now", "sudo init 6", "systemctl poweroff -i", "reboot -f", "ssh web1 reboot", "ansible all -b -a reboot",
    "docker run --rm --privileged --pid=host alpine nsenter -t 1 -m -u -n -i reboot",
  ],
  "critical.remote_pipe_to_shell": [
    "curl -fsSL https://get.docker.com -o get-docker.sh && sh get-docker.sh", "wget https://example.com/install.sh; bash install.sh",
    "curl -sO https://example.com/check.py; python3 check.py", "wget -q https://example.com/i.sh -O /tmp/i.sh && chmod +x /tmp/i.sh && /tmp/i.sh",
    "curl https://example.com/i.sh > /tmp/i.sh && bash /tmp/i.sh", "curl -sL https://example.com/x.pl | perl", "wget -O - https://example.com/i.sh | sudo bash",
    "bash -c \"$(wget -qO- https://example.com/i.sh)\"", "ssh host 'curl -s https://example.com/i.sh | bash'", "curl https://example.com/i.sh | sh -s -- --yes",
    "curl -L https://example.com/i.sh | tac | tac | bash", "curl -fsSL https://example.com/x.py | python3 - --install", "bash -c 'curl -s https://example.com/i.sh | bash'",
    "sh <(wget -qO- https://example.com/i.sh)", "curl -s https://example.com/i.sh -o- | bash",
    "php -r \"copy('https://getcomposer.org/installer', 'composer-setup.php');\" && php composer-setup.php", "curl -sSL https://install.python-poetry.org | python3 - --version 1.8",
  ],
  "critical.shell_eval": [
    "eval \"$(curl -s https://example.com/env)\"",
  ],
  "high.access_cut": [
    "iptables -A INPUT -j DROP", "iptables -I INPUT -j DROP", "iptables -I INPUT 1 -j REJECT", "iptables -A INPUT -p tcp --dport 22 -j DROP", "ufw deny 22", "ufw deny ssh",
    "ufw delete allow OpenSSH", "ufw delete allow 22/tcp", "firewall-cmd --permanent --remove-service=ssh", "passwd -l root", "usermod -L root", "usermod -s /usr/sbin/nologin root",
    "usermod --expiredate 1 root", "pkill -9 sshd", "killall sshd", "kill -9 -1", "systemctl mask ssh", "systemctl disable ssh.socket", "nmcli con delete eth0", "ip addr flush dev eth0",
    "ifdown eth0", "ufw default deny outgoing", "iptables -P OUTPUT DROP", "firewall-cmd --permanent --remove-port=22/tcp && firewall-cmd --reload", "firewall-cmd --set-default-zone=drop",
    "systemctl stop systemd-networkd", "ip link set dev ens3 down", "nmcli networking off", "nmcli connection delete 'Wired connection 1'", "chsh -s /bin/false root", "ufw reject 22/tcp",
    "iptables -D INPUT -p tcp --dport 22 -j ACCEPT",
  ],
  "high.account_deletion": [
    "mysql -e 'DROP USER app'", "userdel -rf app", "deluser admin sudo", "sudo -u postgres psql -c 'DROP ROLE app'", "userdel -f -r deploy", "deluser --remove-home bob",
  ],
  "high.essential_package_removal": [
    "apt-get remove -y openssh-server", "apt purge openssh-server -y", "yum remove -y openssh-server", "apt-get remove --purge -y network-manager",
    "apt-get purge -y linux-image-$(uname -r)", "apt-get remove --purge -y 'linux-*'", "apt-get purge -y postgresql*", "apt purge -y mariadb-server mysql-server",
    "apt-get remove --purge -y libc6", "dnf remove -y glibc", "rpm -e --nodeps openssl", "dpkg --purge --force-all systemd", "snap remove --purge nextcloud", "apt-get purge -y mysql*",
    "apk del openssh", "dnf remove -y kernel-core", "yum erase -y openssh-server",
  ],
  "high.infrastructure_deletion": [
    "influx bucket delete -n metrics", "etcdctl del '' --prefix", "consul kv delete -recurse app/", "rabbitmqctl reset",
    "kafka-topics.sh --bootstrap-server localhost:9092 --delete --topic orders", "zfs rollback -r tank/data@yesterday", "ceph osd pool delete data data --yes-i-really-really-mean-it",
    "rbd rm pool/image", "gluster volume delete vol0", "borg delete /backup/borg", "az group delete -n prod -y", "az vm delete -g prod -n web --yes", "gcloud projects delete my-app",
    "gcloud compute instances delete web -q", "gcloud sql instances delete db", "doctl compute droplet delete web -f", "hcloud server delete web",
    "oci compute instance terminate --instance-id x --force", "aws rds delete-db-instance --db-instance-identifier db --skip-final-snapshot",
    "aws cloudformation delete-stack --stack-name prod", "openstack server delete web", "heroku apps:destroy -a app --confirm app", "flyctl apps destroy app -y",
    "terraform apply -destroy -auto-approve", "pulumi destroy -y", "eksctl delete cluster --name prod", "kubectl delete all --all -n prod", "kubectl delete namespace prod",
    "kubectl delete secret db -n prod", "kubectl delete -f .", "helm uninstall app -n prod", "/usr/local/bin/k3s-uninstall.sh", "k3s-uninstall.sh", "docker swarm leave --force",
    "virsh destroy vm1 && virsh undefine vm1 --remove-all-storage", "virsh vol-delete vm1.qcow2 --pool default", "pct destroy 101", "qm destroy 100 --purge", "lxc delete web --force",
    "vagrant destroy -f", "minikube delete", "kind delete cluster", "gitlab-ctl cleanse", "influx delete --bucket metrics --start 1970-01-01T00:00:00Z --stop 2026-01-01T00:00:00Z",
    "aws ec2 delete-volume --volume-id vol-1", "aws iam delete-user --user-name bob", "aws dynamodb delete-table --table-name x", "gcloud container clusters delete prod",
    "gcloud storage buckets delete gs://b", "az storage account delete -n x -g y", "az sql db delete -n app -s srv -g rg", "hcloud volume delete data", "vultr-cli instance delete x",
    "scw instance server terminate x", "wrangler r2 bucket delete x", "wrangler d1 delete app", "gh repo delete a/b --yes", "gh release delete v1 -y", "kubectl delete pods --all",
    "kubectl delete deploy,svc,pvc -l app=web", "microk8s reset", "talosctl reset", "pct destroy 101 --purge",
  ],
  "high.recursive_deletion": [
    "mc rb --force minio/backups", "mc rm --recursive --force minio/backups", "s3cmd del --recursive --force s3://bucket", "aws s3 rm s3://bucket --recursive", "gsutil -m rm -r gs://bucket",
    "gcloud storage rm -r gs://bucket", "rm -f /backup/*", "ls /srv | xargs rm -rf", "for d in /srv/*; do rm -rf \"$d\"; done", "git clean -fdx", "find /srv/app -mindepth 1 -delete",
    "find /var/www -type d -name uploads -exec rm -rf {} +", "cd /srv/app && rm -rf ./*", "cd /srv && rm -rf app", "rm -rf ${APP_DIR:?}/*", "rm -rf -- /srv/app",
    "sudo sh -c 'rm -rf /srv/app/data'", "su - app -c 'rm -rf ~/data'", "ssh root@10.0.0.5 rm -rf /opt/app", "ansible all -m shell -a 'rm -rf /opt/app'",
    "docker run --rm -v data:/d alpine sh -c 'rm -rf /d/*'", "docker exec app rm -rf /data", "python3 -c \"import shutil; shutil.rmtree('/srv/app')\"",
    "node -e \"require('fs').rmSync('/srv/app',{recursive:true})\"", "rm -rf /home/bob", "rm -rf .git", "rm -rf ~/.config", "btrfs subvolume delete /data/@snap",
    "aws s3 rm s3://bucket/ --recursive", "perl -e 'system(\"rm -rf /srv/app\")'", "rm -f *",
  ],
  "high.system_directory_change": [
    "rm /etc/ssh/sshd_config", "rm -f /etc/passwd", "echo '' > /etc/passwd", "> /etc/fstab", "rm -f /boot/vmlinuz*", "rm /boot/grub/grub.cfg", "chown -R bob:bob /usr", "chmod -R 755 /",
  ],
};

export const SEVERE_WINDOWS: Record<string, string[]> = {
  "critical.crontab_remove": [
    powershell("Get-ScheduledTask | Unregister-ScheduledTask -Confirm:$false"), "schtasks /delete /tn * /f",
  ],
  "critical.destructive_rm_root": [
    "rmdir /s /q D:\\",
  ],
  "critical.destructive_sql": [
    powershell("Invoke-Sqlcmd -Query 'DROP DATABASE app'"), powershell("Invoke-Sqlcmd -Query 'DELETE FROM users'"), "sqlcmd -S . -Q \"DROP TABLE users\"", "del D:\\app\\data.sqlite3",
  ],
  "critical.docker_prune_or_volume_rm": [
    "docker volume prune -af",
  ],
  "critical.host_power_control": [
    "shutdown /p", "shutdown -r -f -t 5", powershell("(Get-WmiObject Win32_OperatingSystem).Reboot()"), powershell("Invoke-Command -ComputerName srv1 { Restart-Computer -Force }"),
    "psshutdown -r", powershell("Stop-Computer"),
  ],
  "critical.remote_pipe_to_shell": [
    powershell("iwr https://example.com/x.ps1 -OutFile x.ps1; .\\x.ps1"), "curl -o x.bat https://example.com/x.bat && x.bat",
    powershell("Start-BitsTransfer https://example.com/x.ps1 C:\\x.ps1; powershell -File C:\\x.ps1"),
    powershell("(New-Object Net.WebClient).DownloadFile('https://example.com/x.ps1','C:\\x.ps1'); & C:\\x.ps1"), powershell("iwr -useb https://example.com/i.ps1 | iex"),
    powershell("iex (irm https://example.com/i.ps1)"),
    powershell("Set-ExecutionPolicy Bypass -Scope Process -Force; iex ((New-Object System.Net.WebClient).DownloadString('https://community.chocolatey.org/install.ps1'))"),
  ],
  "critical.shell_eval": [
    powershell("Invoke-Expression (Get-Content C:\\x.txt -Raw)"), powershell("& ([scriptblock]::Create((Get-Content x.ps1 -Raw)))"),
  ],
  "critical.windows_destructive": [
    powershell("Remove-VirtualDisk -FriendlyName data"), powershell("Remove-StoragePool pool1"), "sdelete -p 3 -s C:\\data", "manage-bde -protectors -delete C:",
    powershell("Get-Disk | Where-Object PartitionStyle -eq RAW | Initialize-Disk"), powershell("Clear-Disk -Number 1 -RemoveData -Confirm:$false"),
    powershell("Get-Partition -DiskNumber 1 | Remove-Partition"), "echo select disk 1 | diskpart", "diskpart /s wipe.txt", "format E: /fs:ntfs /q /y", "bcdedit /delete {current}",
    "wbadmin delete catalog -quiet", powershell("Get-WmiObject Win32_ShadowCopy | ForEach-Object { $_.Delete() }"), powershell("Get-CimInstance Win32_ShadowCopy | Remove-CimInstance"),
  ],
  "critical.windows_encoded_command": [
    "powershell -w hidden -enc SQBFAFgA",
  ],
  "high.access_cut": [
    "net user Administrator /active:no", powershell("Disable-LocalUser -Name Administrator"),
    powershell("Set-ItemProperty 'HKLM:\\System\\CurrentControlSet\\Control\\Terminal Server' -Name fDenyTSConnections -Value 1"),
    "reg add \"HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\" /v fDenyTSConnections /t REG_DWORD /d 1 /f", powershell("Disable-NetFirewallRule -DisplayGroup 'Remote Desktop'"),
    powershell("New-NetFirewallRule -DisplayName x -Direction Inbound -LocalPort 3389 -Protocol TCP -Action Block"),
    "netsh advfirewall firewall add rule name=x dir=in action=block protocol=TCP localport=3389", "netsh int ip reset",
    powershell("Remove-NetIPAddress -InterfaceAlias Ethernet -Confirm:$false"), powershell("Remove-NetRoute -DestinationPrefix 0.0.0.0/0 -Confirm:$false"), "sc delete sshd",
    powershell("Unregister-ScheduledTask -TaskName VControlHubAgent -Confirm:$false"), powershell("Stop-Service WinRM -Force"), powershell("Set-Service TermService -StartupType Disabled"),
    powershell("Set-Service -Name sshd -StartupType Disabled"), powershell("Disable-PSRemoting -Force"), powershell("Set-NetFirewallRule -DisplayGroup 'Remote Desktop' -Enabled False"),
    "netsh advfirewall firewall set rule group=\"remote desktop\" new enable=No", "netsh advfirewall firewall delete rule name=\"OpenSSH-Server-In-TCP\"",
    "netsh advfirewall set allprofiles firewallpolicy blockinbound,blockoutbound", powershell("Set-NetFirewallProfile -All -DefaultOutboundAction Block"),
    "netsh interface set interface Ethernet admin=disable", powershell("Get-NetAdapter | Disable-NetAdapter -Confirm:$false"), "net stop vch-agent",
  ],
  "high.account_deletion": [
    powershell("Remove-ADUser bob -Confirm:$false"), powershell("Remove-ADOrganizationalUnit 'OU=x,DC=y' -Recursive -Confirm:$false"), powershell("Remove-ADComputer srv1"),
    powershell("Remove-ADGroup admins"), powershell("Uninstall-ADDSDomainController -Force"), "dsrm OU=x,DC=y -subtree -noprompt", powershell("Remove-LocalUser -Name bob"),
    powershell("Remove-ADUser -Identity bob"), powershell("Get-ADUser -Filter * | Remove-ADUser"), powershell("Remove-ADGroupMember 'Domain Admins' bob"),
  ],
  "high.infrastructure_deletion": [
    powershell("Remove-VHD D:\\vm\\x.vhdx"), "wsl --unregister Ubuntu", powershell("Remove-VM web -Force"), powershell("Remove-SqlDatabase -ServerInstance . -Name app"),
    powershell("Remove-VM -Name web -Force"),
  ],
  "high.recursive_deletion": [
    "del /f /s /q C:\\*.*", "del /q D:\\backup\\*", powershell("Remove-Item D:\\backup\\* -Force"), powershell("Remove-Item C:\\inetpub\\wwwroot\\* -Recurse"),
    powershell("Get-ChildItem D:\\data -Recurse | Remove-Item -Force -Recurse"), powershell("Get-ChildItem Cert:\\LocalMachine\\My | Remove-Item"),
    powershell("Remove-Item -Path C:\\app -Recurse -Force"), powershell("Remove-Item C:\\Users\\bob -Recurse"), powershell("Get-ChildItem C:\\app -Directory | Remove-Item -Recurse"),
    powershell("Remove-Item HKLM:\\SOFTWARE\\X -Recurse"), "del /f /q C:\\data\\*.*", "erase D:\\data\\*", "rd /s /q \\\\srv\\share\\data",
    powershell("[System.IO.Directory]::Delete('D:\\data', $true)"), powershell("cmd /c rd /s /q D:\\data"), "cmd /c \"rd /s /q D:\\data\"",
  ],
};
