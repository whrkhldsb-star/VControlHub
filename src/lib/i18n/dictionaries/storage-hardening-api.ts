/**
 * i18n dictionary: server-side hardening copy for the storage/files domain
 * (snapshot limits, WebDAV batch operations, copy/move paths).
 *
 * Domain-owned by the storage area — only storage-area changes add keys here,
 * which keeps parallel edits off the shared service-translations.ts barrel.
 */
export const zh: Record<string, string> = {
	// Refusals of a storage path or name (src/lib/storage/path-utils.ts), shown to the user as they are.
	"backend.storagePath.empty": "路径不能为空",
	"backend.storagePath.segmentWhitespace": "路径中的名称首尾不能有空白字符",
	"backend.storagePath.absolute": "路径必须是相对路径",
	"backend.storagePath.tooLong": "路径过长",
	"backend.storagePath.dotSegments": "路径不能包含 . 或 ..",
	"backend.storagePath.segmentTooLong": "路径中有名称超过 255 字节",
	"backend.storagePath.illegalChars": "路径包含不允许的字符",
	"backend.storagePath.windowsChars": "Windows 不允许名称中出现 : * ? \" < > |",
	"backend.storagePath.outOfBounds": "路径超出允许的范围",
	"backend.storagePath.nameEmpty": "名称不能为空",
	"backend.storagePath.nameHasSeparator": "名称不能包含路径分隔符",
	"backend.storagePath.unresolvable": "无法安全地解析该路径",
	"backend.storagePath.symlink": "路径经过了符号链接",
	"backend.storage.uploadOutcomeUnknown": "上传结果未确认，请由管理员核对目标及保留的上传数据后再重传。",
	"backend.storage.sftpNeedsServer": "SFTP 存储节点必须绑定一台服务器：存储节点使用该服务器的 SSH 密钥或密码登录。请先在“服务器”页面（/servers）添加这台服务器，再回来绑定。",
	"backend.storage.sftpNotBound": "此 SFTP 存储节点没有绑定服务器，因而没有可用的 SSH 凭据。请先在“服务器”页面（/servers）添加这台服务器，再编辑该存储节点并绑定它。",
	"backend.storage.nodeHasActiveShares": "该存储节点还有 {count} 个有效的分享链接（{names}）。请先在“分享”页面撤销这些链接，或等它们过期，再移除该存储节点。",
	"backend.storage.syncEmptyRootKept": "存储根目录当前显示为空，但索引中仍有 {count} 个条目，因此已保留索引、未作清理。请确认磁盘或远程目录已正常挂载。如果文件确实已全部移除，请在根目录放入任意一个文件后再刷新。",
	// Access-denial copy for assertStorageAccess decision codes (see
	// src/lib/storage/access-denied.ts for the code → key mapping).
	"backend.storageHardening.access.noPermission":
		"缺少执行该操作所需的存储权限",
	"backend.storageHardening.access.noAccess":
		"没有此存储节点或路径的访问授权",
	"backend.storageHardening.access.pathNotAllowed":
		"请求路径无效或超出授权范围",
	"backend.storageHardening.access.fileTooLarge":
		"上传文件超出此授权的单文件大小限制",
	"backend.storageHardening.access.unmeteredTreeWrite": "目录同步无法核算此路径的文件大小或配额限制。",
	"backend.storageHardening.access.quotaExceeded":
		"本次写入将超出此授权的容量配额",

	// File-manager operations (delete / move / copy).
	"backend.storageHardening.files.childDeleteDenied":
		"目录中存在无删除权限的子项，无法删除该目录",
	"backend.storageHardening.files.tooManyChildren":
		"目录子项超过 10000 个，请分批操作",
	"backend.storageHardening.files.tooManyShares":
		"移动的条目关联了超过 10000 个有效分享链接",

	// Download / archive transport errors.
	"backend.storageHardening.sftp.targetNotFile": "目标不是可下载的文件",
	"backend.storageHardening.storage.missingConnectionCredentials":
		"缺少远程主机地址或连接凭据，无法建立连接",

	// Archive extraction safety.
	"backend.storageHardening.extract.gzOutputTooLarge":
		"解压后的内容超出大小上限，已中止解压并清理半成品文件",

	// WebDAV transport.
	"backend.storageHardening.webdav.payloadTooLarge":
		"请求体过大（上限 {max}）",
	"backend.storageHardening.upload.targetExists": "{path} 已有同名文件，未替换。",
	"backend.storageHardening.archive.remoteListingUnsupported": "只有本地存储节点支持在线查看压缩包内容。请下载该压缩包后在设备上打开。",
	"backend.storageHardening.sync.notRunning": "该同步任务当前没有可以停止的运行。",
};

export const en: Record<string, string> = {
	// Refusals of a storage path or name (src/lib/storage/path-utils.ts), shown to the user as they are.
	"backend.storagePath.empty": "Path cannot be empty",
	"backend.storagePath.segmentWhitespace": "Path segments cannot start or end with whitespace",
	"backend.storagePath.absolute": "Path must be a relative path",
	"backend.storagePath.tooLong": "Path is too long",
	"backend.storagePath.dotSegments": "Path must not contain . or ..",
	"backend.storagePath.segmentTooLong": "Path segment is too long",
	"backend.storagePath.illegalChars": "Path contains illegal characters",
	"backend.storagePath.windowsChars": "Windows does not allow : * ? \" < > | in names",
	"backend.storagePath.outOfBounds": "Path is out of allowed bounds",
	"backend.storagePath.nameEmpty": "Name cannot be empty",
	"backend.storagePath.nameHasSeparator": "Name must not contain path separators",
	"backend.storagePath.unresolvable": "Path cannot be safely resolved",
	"backend.storagePath.symlink": "Path goes through a symbolic link",
	"backend.storage.uploadOutcomeUnknown": "Upload result is unconfirmed. Ask an administrator to inspect the target and retained upload data before retrying.",
	"backend.storage.sftpNeedsServer": "An SFTP storage node must be bound to a server: it signs in with that server's SSH key or password. Add the server under Servers (/servers) first, then bind it here.",
	"backend.storage.sftpNotBound": "This SFTP storage node is not bound to a server, so it has no SSH credentials to sign in with. Add the server under Servers (/servers) first, then edit this storage node and bind it.",
	"backend.storage.nodeHasActiveShares": "This storage node still has {count} active share {count|link|links} ({names}). Revoke {count|it|them} on the Shares page, or wait until {count|it expires|they expire}, before removing the storage node.",
	"backend.storage.syncEmptyRootKept": "The storage root is listed as empty while the index still has {count} {count|entry|entries} in it, so the index was kept and nothing was removed. Check that the disk or remote directory is mounted. If the files really were all removed, put any file into the root and refresh.",
	"backend.storageHardening.access.noPermission":
		"Missing the storage permission required for this operation",
	"backend.storageHardening.access.noAccess":
		"No access authorization for this storage node or path",
	"backend.storageHardening.access.pathNotAllowed":
		"The requested path is invalid or outside the granted scope",
	"backend.storageHardening.access.fileTooLarge":
		"The uploaded file exceeds the single-file size limit of this authorization",
	"backend.storageHardening.access.unmeteredTreeWrite": "Directory sync cannot enforce the size or quota limit on this path.",
	"backend.storageHardening.access.quotaExceeded":
		"This write would exceed the capacity quota of this authorization",

	"backend.storageHardening.files.childDeleteDenied":
		"The directory contains a sub-entry you may not delete; it cannot be deleted",
	"backend.storageHardening.files.tooManyChildren":
		"Directory has more than 10000 children; split the operation",
	"backend.storageHardening.files.tooManyShares":
		"The moved entry has more than 10000 active share links",

	"backend.storageHardening.sftp.targetNotFile":
		"Target is not a downloadable file",
	"backend.storageHardening.storage.missingConnectionCredentials":
		"Missing remote host address or connection credentials",

	"backend.storageHardening.extract.gzOutputTooLarge":
		"Decompressed content exceeds the size limit; extraction was aborted and the partial file removed",

	"backend.storageHardening.webdav.payloadTooLarge":
		"Payload too large (max {max})",
	"backend.storageHardening.upload.targetExists": "{path} already has a file of this name; it was not replaced.",
	"backend.storageHardening.archive.remoteListingUnsupported": "Only local storage nodes can list what an archive holds. Download the archive and open it on your device.",
	"backend.storageHardening.sync.notRunning": "This sync job has no run that can be stopped.",
};
