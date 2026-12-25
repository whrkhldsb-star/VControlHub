/** Refusals of stored secrets that are not sealed with this installation's ENCRYPTION_KEY (src/lib/crypto/service.ts). */
export const zh: Record<string, string> = {
  "backend.crypto.storedSecretUnreadable": "无法读取已保存的密钥：它不是用本安装的 ENCRYPTION_KEY 加密保存的（明文、旧格式、其他密钥加密或记录已损坏）。请重新填写后再试。",
  "backend.server.storedPasswordUnreadable": "无法读取该服务器保存的登录密码：它不是用本安装的 ENCRYPTION_KEY 加密保存的（加密密钥已更换或记录已损坏）。请在服务器编辑页重新填写密码。",
  "backend.ssh.storedKeyUnreadable": "无法读取保存的 SSH 私钥或其口令：它不是用本安装的 ENCRYPTION_KEY 加密保存的（加密密钥已更换或记录已损坏）。请重新导入该密钥。",
  "backend.auth.twoFactorSeedUnreadable": "无法读取此账户保存的两步验证密钥（加密密钥已更换或记录已损坏）。请用恢复码登录，或由管理员在服务器上运行 npm run admin:reset-2fa -- <用户名> 重置两步验证。",
  "backend.itsm.configHoldsSecrets": "此连接的配置里仍有明文保存的 Webhook 地址或私密请求头（由旧版本写入）。请运行本版本的发布迁移（node scripts/release-migrate.mjs），它会把这些值移入加密凭证。",
};

export const en: Record<string, string> = {
  "backend.crypto.storedSecretUnreadable": "A saved secret cannot be read: it is not sealed with this installation's ENCRYPTION_KEY (plain text, an older format, another key, or a damaged record). Enter it again.",
  "backend.server.storedPasswordUnreadable": "The login password saved for this server cannot be read: it is not sealed with this installation's ENCRYPTION_KEY (the key changed or the record is damaged). Enter the password again on the server's edit page.",
  "backend.ssh.storedKeyUnreadable": "The saved SSH private key or its passphrase cannot be read: it is not sealed with this installation's ENCRYPTION_KEY (the key changed or the record is damaged). Import the key again.",
  "backend.auth.twoFactorSeedUnreadable": "The two-factor seed saved for this account cannot be read (the encryption key changed or the record is damaged). Sign in with a recovery code, or have an administrator reset two-factor authentication on the server with npm run admin:reset-2fa -- <username>.",
  "backend.itsm.configHoldsSecrets": "This connection's settings still hold its webhook URL or a private header in plain text (written by an older release). Run this release's database migration (node scripts/release-migrate.mjs); it moves them into the encrypted credentials.",
};
