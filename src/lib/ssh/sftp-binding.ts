/** Both Windows OpenSSH lookups and the storage registry use this server binding. */
export const sftpStorageBinding = { driver: "SFTP", serverBinding: "ssh" } as const;
