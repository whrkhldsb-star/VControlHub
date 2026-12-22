import { anyOf, anyStatement, inOrder, inStatement, program, word, type PatternRule } from "./command-text";

const TOP = program("top");
const topOnce = inOrder(TOP, /\s-\w*b/, /n\s*\d/);

/** What kind of ordinary change a POSIX command makes, for the person who reads the request. They never decide the level. */
export const CHANGE_RULES: readonly PatternRule[] = [
  {
    reason: "medium.package_management",
    test: inStatement(
      program("apt|apt-get|aptitude|yum|dnf|apk|zypper|pacman|brew|snap|pip[\\d.]*|npm|pnpm|yarn|gem|cargo|dpkg|rpm|choco|winget"),
      word("install|add|remove|purge|uninstall|del|update|upgrade|dist-upgrade|full-upgrade|autoremove|-[iUeSR]\\w*"),
    ),
  },
  {
    reason: "medium.service_mutation",
    test: inStatement(program("systemctl|service|rc-service|supervisorctl"), word("start|stop|restart|try-restart|enable|disable|mask|unmask|kill|daemon-reload")),
  },
  { reason: "medium.service_reload", test: inStatement(program("systemctl|service"), word("reload")) },
  { reason: "medium.config_validate", test: inStatement(program("nginx|caddy|haproxy|apachectl|apache2ctl"), word("-[tTc]|validate|configtest")) },
  { reason: "medium.docker_mutation", test: inStatement(program("(?:docker|podman|nerdctl)(?:-compose)?")) },
  { reason: "medium.file_write_utility", test: anyOf(inStatement(program("tee|truncate|uniq")), inStatement(program("sed|perl"), /\s-[a-z]*i/)) },
  { reason: "medium.etc_modification", test: inStatement(program("cp|mv|ln|install"), /\/etc\//) },
  { reason: "medium.recursive_permission_change", test: inStatement(program("chmod|chown|chgrp"), word("-[a-zA-Z]*R[a-zA-Z]*|--recursive")) },
  { reason: "medium.system_or_file_mutation", test: inStatement(program("kill|killall|pkill|rm|rmdir|unlink|mount|umount|sysctl|useradd|usermod|passwd|visudo")) },
  { reason: "medium.network_tool", test: inStatement(program("curl|wget|nc|ncat|netcat|socat|scp|sftp|rsync|ssh|ftp|telnet")) },
  {
    reason: "medium.shell_or_interpreter_wrapper",
    test: anyOf(
      inStatement(program("(?:ba|da|z|k|a)?sh|python[\\d.]*|node|ruby|perl|php|env|xargs")),
      inStatement(program("find"), /\s-(?:exec|execdir|ok|okdir|delete|fls|fprint0?|fprintf)\b/),
      inStatement(program("[gm]?awk"), /\bsystem\s*\(/),
    ),
  },
  { reason: "medium.redis_mutation", test: inStatement(program("(?:redis|valkey|keydb)-cli")) },
  { reason: "medium.mysql_mutation", test: inStatement(program("(?:mysql|mariadb)(?:-?admin|-?dump)?")) },
  {
    // An option that runs another program or names the file to write.
    reason: "medium.utility_code_exec_or_write_flag",
    test: anyOf(
      inStatement(program("tar"), /--(?:to-command|checkpoint-action|use-compress-program|rsh-command)|\s-I/),
      inStatement(program("zip"), /\s-TT|--unzip-command/),
      inStatement(program("sort"), /--(?:compress-program|output|files0-from)|\s-[a-zA-Z]*o/),
      inStatement(program("certbot"), /--[a-z-]*hook/),
      inStatement(program("rg"), /--pre/),
      inStatement(program("git"), /\s(?:-c|--config-env|--exec-path|--upload-pack|--receive-pack|--output|--ext-diff|--textconv)/),
    ),
  },
  {
    reason: "medium.interactive_or_follow",
    test: anyOf(
      inStatement(program("watch|htop|vim?|nano|less|more")),
      inStatement(program("tail|journalctl"), word("-[a-zA-Z]*[fF]\\w*|--follow\\S*")),
      inStatement(program("docker"), word("logs"), word("-[a-z]*f[a-z]*|--follow")),
      inStatement(program("dmesg"), word("-[a-zA-Z]*[wW][a-zA-Z]*|--follow\\S*")),
      anyStatement((statement) => TOP.test(statement) && !topOnce(statement)),
    ),
  },
];
