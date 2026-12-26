/**
 * i18n dictionary: `sshTerminalModal.*` + `sshTerminalManager.*` + `sshFileManager.*`.
 *
 * Used by:
 *   - src/components/ssh-terminal-modal.tsx (client component)
 *
 * Client-component pattern (ssh-terminal-modal.tsx):
 *   - `useI18n()` hook (React context) — `t("sshTerminalModal.statusConnected")` etc.
 *   - Tests use `renderWithI18n as render` from `@/lib/i18n/__tests__/test-helpers`.
 *
 * Template strings:
 *   - `title`: `SSH 终端 — {serverName}` (modal h3 + aria-labelledby)
 *   - `favoritesRemove`: `删除常用命令 {cmd}` (per-row aria-label)
 */
export const zh: Record<string, string> = {
  // Status badge (h3 sibling, role=status)
  "sshTerminalModal.statusConnected": "已连接",
  "sshTerminalModal.statusConnecting": "连接中",
  "sshTerminalModal.statusError": "连接失败",
  "sshTerminalModal.statusClosed": "已断开",
  "sshTerminalModal.panelToggle": "命令面板",
  "sshTerminalModal.ariaClose": "关闭 SSH 终端",
  "sshTerminalModal.reconnect": "重连",
  "sshTerminalModal.close": "关闭",
  "sshTerminalModal.fullscreen": "全屏",
  "sshTerminalModal.fullscreenExit": "退出全屏",

  // WebSocket connection errors (setErrorMsg fallbacks)
  "sshTerminalModal.errTokenFetchFailed": "无法获取 SSH 终端连接凭据，请检查网络或访问权限。",
  "sshTerminalModal.errInitialize": "终端加载失败。请点击“重连”重试，或刷新页面。",
  "sshTerminalModal.gatewayMissing": "SSH 网关尚未配置。请联系平台管理员配置 SSH_WS_SECRET，配置完成后点击“重连”。",
  "sshTerminalModal.sessionExpired": "登录已失效，请重新登录后再连接 SSH 终端。",
  "sshTerminalModal.errTokenEmpty": "SSH WebSocket 临时令牌为空，请检查服务配置",
  "sshTerminalModal.errUnknown": "未知错误",
  "sshTerminalModal.errClosed": "连接已关闭",
  "sshTerminalModal.errDisconnected": "WebSocket 连接已断开",
  "sshTerminalModal.errConnectionFailed": "WebSocket 连接失败，请确认 SSH 代理服务正在运行",
  "sshTerminalModal.errReplaced": "这个会话已在另一个窗口中继续。点“重连”可以在这里接回。",
  "sshTerminalModal.errInputTooLarge": "待发送内容超过 4 MiB，本次输入未发送。请分段粘贴或通过文件管理器上传。",

  // Terminal search
  "sshTerminalModal.errClipboardCopy": "复制失败：浏览器未允许写入剪贴板。选区已保留，请右键复制或检查浏览器权限后重试。",
  "sshTerminalModal.copyHint": "选中文字后按 Ctrl+C / Cmd+C 或 Ctrl+Shift+C 复制；程序接管鼠标时，按住 Shift 拖动选择。未选中文字时 Ctrl+C 仍为中断。",
  "sshTerminalModal.searchLabel": "搜索终端输出",
  "sshTerminalModal.searchPlaceholder": "搜索终端输出…",
  "sshTerminalModal.searchPrevious": "上一个",
  "sshTerminalModal.searchNext": "下一个",
  "sshTerminalModal.searchClear": "清除",
  // Touch key row and the text sheet
  "sshTerminalModal.keyRow": "终端按键",
  "sshTerminalModal.key.up": "上方向键",
  "sshTerminalModal.key.down": "下方向键",
  "sshTerminalModal.key.left": "左方向键",
  "sshTerminalModal.key.right": "右方向键",
  "sshTerminalModal.key.pipe": "竖线",
  "sshTerminalModal.key.slash": "斜杠",
  "sshTerminalModal.key.dash": "连字符",
  "sshTerminalModal.key.tilde": "波浪号",
  "sshTerminalModal.showText": "复制文本",
  "sshTerminalModal.textTitle": "终端文本",
  "sshTerminalModal.textDescription": "屏幕和回滚里的最后 {count} 行，可以直接选中复制。",
  "sshTerminalModal.copyAll": "复制全部",
  "sshTerminalModal.textCopied": "已复制",
  "sshTerminalModal.textCopyFailed": "浏览器没有允许写入剪贴板：请长按选中文字，再用手机的“复制”。",
  "sshTerminalModal.textEmpty": "终端里还没有文字。",
  "sshTerminalModal.copyHintTouch": "要复制终端里的文字，点按键行末尾的“复制文本”：在弹出的文本里可以选中一段，也可以复制全部。",

  // Side panel — favorites (⭐ 常用命令)
  "sshTerminalModal.favoritesTitle": "常用命令",
  "sshTerminalModal.favoritesLabel": "添加常用 SSH 命令",
  "sshTerminalModal.favoritesPlaceholder": "添加常用命令…",
  "sshTerminalModal.favoritesAdd": "添加常用命令",
  "sshTerminalModal.favoritesEmpty": "暂无常用命令",
  "sshTerminalModal.favoritesRemove": "删除常用命令 {cmd}",

  // Side panel — history (📜 命令历史)
  "sshTerminalModal.historyTitle": "命令历史",
  "sshTerminalModal.historyEmpty": "暂无历史命令",
  "sshTerminalModal.historyClear": "清空",

  // Side panel — quick commands (⚡ 快捷命令)
  "sshTerminalModal.quickCommandsTitle": "快捷命令",

  // Side panel — quick keys (⌨ 快捷按键：Ctrl+C、方向键等，原样发送不附加回车)
  "sshTerminalModal.quickKeysTitle": "快捷按键",

  // Side panel — custom quick key presets (⌨ 自定义组合键：Ctrl/Shift/Alt + 键)
  "sshTerminalModal.quickKeysCustomize": "自定义组合键",
  "sshTerminalModal.quickKeysClose": "关闭自定义组合键",
  "sshTerminalModal.quickKeysPickKey": "选择按键",
  "sshTerminalModal.quickKeysAdd": "添加",
  "sshTerminalModal.quickKeysResetHint": "已添加自定义按键。",
  "sshTerminalModal.quickKeysReset": "恢复默认",

  // Side panel — display (终端字号，保存在当前浏览器)
  "sshTerminalModal.fontSizeTitle": "终端字号",
  "sshTerminalModal.fontSizeDecrease": "缩小终端字号",
  "sshTerminalModal.fontSizeIncrease": "放大终端字号",

  // Side panel — connection (中断后保留会话，由代理在服务端保持 shell)
  "sshTerminalModal.keepAliveTitle": "连接",
  "sshTerminalModal.keepAliveLabel": "中断后保留会话",
  "sshTerminalModal.keepAliveHint": "网络中断、手机锁屏或刷新页面后，{minutes} 分钟内重连会接回原来的会话：远端程序继续运行，期间的输出不会丢失。点“关闭”会结束会话。",
  "sshTerminalModal.sessionResumed": "已接回中断前的会话。",
  "sshTerminalModal.sessionFresh": "已重新建立会话，之前的进程已结束。",
  "sshTerminalModal.sessionFreshLine": "—— 新会话 ——",
  "sshTerminalModal.sessionResumedPartial": "已接回中断前的会话；断开期间输出较多，只补发了最近的一部分。",
  "sshTerminalModal.strayMouseOff": "鼠标操作被远端当作文字输入（打开鼠标模式的程序可能已异常退出），已在本地关闭鼠标上报。",
  "sshTerminalModal.selectHint": "当前程序接管了鼠标：按住 Shift 拖动选中文字，再右键复制（Mac 上按住 Option）。",
  "sshTerminalModal.autoReconnectIn": "{seconds} 秒后自动重连",
  "sshTerminalModal.terminalStateTitle": "终端状态",
  "sshTerminalModal.resetTerminal": "重置终端状态",
  "sshTerminalModal.resetTerminalHint": "程序异常退出后，如果移动鼠标或滚动出现乱码、光标消失，点此恢复；只重置本页终端，不向服务器发送任何内容。",

  // Multi-tab manager
  "sshTerminalManager.title": "远程会话",
  "sshTerminalManager.tabCount": "{count} 个标签",
  "sshTerminalManager.closeTab": "关闭 {serverName} 标签",
  "sshTerminalManager.minimize": "最小化",
  "sshTerminalManager.resumeCount": "{count} 个会话可接回",
  "sshTerminalManager.resizeHandle": "拖动调整 SSH 终端高度",
  "sshTerminalManager.closeAllTitle": "关闭全部终端会话？",
  "sshTerminalManager.closeAllDescription": "即将断开 {count} 个 SSH 会话（包括正在运行的进程与回滚内容），且无法恢复。",
  "sshTerminalManager.closeAllConfirm": "全部关闭",
  "sshTerminalManager.sessionOrdinal": "第 {n} 个会话",
  "sshTerminalManager.closeConnectedTitle": "关闭 {serverName} 的会话？",
  "sshTerminalManager.closeConnectedDescription": "这个 SSH 会话仍在连接中：关闭后其中正在运行的程序（编辑器、长时间任务等）会被终止，且无法恢复。",
  "sshTerminalManager.closeConnectedConfirm": "关闭会话",

  // File manager (SFTP)
  "sshFileManager.toggle": "文件",

  "sshFileManager.title": "当前 SSH 连接上的文件",
  "sshFileManager.upload": "上传",
  "sshFileManager.download": "下载",
  "sshFileManager.delete": "删除",
  "sshFileManager.rename": "重命名",
  "sshFileManager.newFolder": "新建文件夹",
  "sshFileManager.createFolder": "创建文件夹",
  "sshFileManager.folderName": "文件夹名称…",
  "sshFileManager.dropHere": "拖放文件到此处上传",
  "sshFileManager.dragHint": "拖放文件到此处上传",
  "sshFileManager.loading": "加载中…",
  "sshFileManager.empty": "空目录",
  "sshFileManager.upLevel": "上一层",
  "sshFileManager.upLevelAria": "返回上一层目录",
  "sshFileManager.confirmDelete": "确定删除 {name}？",
  "sshFileManager.deleteFileTitle": "删除文件",
  "sshFileManager.deleteFolderTitle": "删除文件夹",
  "sshFileManager.uploadFailed": "上传失败（{status}）",
  "sshFileManager.uploadFailedReason": "上传失败（{status}）：{reason}",
  "sshFileManager.networkError": "上传时网络错误",
  "sshFileManager.listFailed": "无法列出目录",
  "sshFileManager.deleteFailed": "删除失败",
  "sshFileManager.mkdirFailed": "创建文件夹失败",
  "sshFileManager.renameFailed": "重命名失败",
};

export const en: Record<string, string> = {
  // Status badge (h3 sibling, role=status)
  "sshTerminalModal.statusConnected": "Connected",
  "sshTerminalModal.statusConnecting": "Connecting",
  "sshTerminalModal.statusError": "Connection failed",
  "sshTerminalModal.statusClosed": "Disconnected",
  "sshTerminalModal.panelToggle": "Command panel",
  "sshTerminalModal.ariaClose": "Close SSH terminal",
  "sshTerminalModal.reconnect": "Reconnect",
  "sshTerminalModal.close": "Close",
  "sshTerminalModal.fullscreen": "Fullscreen",
  "sshTerminalModal.fullscreenExit": "Exit fullscreen",

  // WebSocket connection errors (setErrorMsg fallbacks)
  "sshTerminalModal.errTokenFetchFailed": "Could not get a terminal connection token. Check your network or access permissions.",
  "sshTerminalModal.errInitialize": "The terminal could not load. Select Reconnect to try again or refresh the page.",
  "sshTerminalModal.gatewayMissing": "The SSH gateway is not configured. Ask the platform administrator to set SSH_WS_SECRET, then select Reconnect.",
  "sshTerminalModal.sessionExpired": "Your session expired. Sign in again to connect to the SSH terminal.",
  "sshTerminalModal.errTokenEmpty": "SSH WebSocket token is empty. Please check the service configuration.",
  "sshTerminalModal.errUnknown": "Unknown error",
  "sshTerminalModal.errClosed": "Connection closed",
  "sshTerminalModal.errDisconnected": "WebSocket connection disconnected",
  "sshTerminalModal.errConnectionFailed": "WebSocket connection failed. Please confirm the SSH proxy service is running.",
  "sshTerminalModal.errReplaced": "This session continued in another window. Reconnect to take it back here.",
  "sshTerminalModal.errInputTooLarge": "Pending input exceeds 4 MiB. This input was not sent. Paste smaller sections or upload through the file manager.",

  // Terminal search
  "sshTerminalModal.errClipboardCopy": "Copy failed: the browser did not allow clipboard access. Your selection is preserved. Try right-click Copy or check browser permissions and retry.",
  "sshTerminalModal.copyHint": "Select text, then Ctrl+C / Cmd+C or Ctrl+Shift+C to copy. Hold Shift while dragging if a program captures the mouse. With no selection, Ctrl+C still interrupts.",
  "sshTerminalModal.searchLabel": "Search terminal output",
  "sshTerminalModal.searchPlaceholder": "Search terminal output…",
  "sshTerminalModal.searchPrevious": "Previous",
  "sshTerminalModal.searchNext": "Next",
  "sshTerminalModal.searchClear": "Clear",
  // Touch key row and the text sheet
  "sshTerminalModal.keyRow": "Terminal keys",
  "sshTerminalModal.key.up": "Up arrow",
  "sshTerminalModal.key.down": "Down arrow",
  "sshTerminalModal.key.left": "Left arrow",
  "sshTerminalModal.key.right": "Right arrow",
  "sshTerminalModal.key.pipe": "Vertical bar",
  "sshTerminalModal.key.slash": "Slash",
  "sshTerminalModal.key.dash": "Hyphen",
  "sshTerminalModal.key.tilde": "Tilde",
  "sshTerminalModal.showText": "Copy text",
  "sshTerminalModal.textTitle": "Terminal text",
  "sshTerminalModal.textDescription": "The last {count} {count|line|lines} of the screen and its scrollback, ready to select and copy.",
  "sshTerminalModal.copyAll": "Copy everything",
  "sshTerminalModal.textCopied": "Copied",
  "sshTerminalModal.textCopyFailed": "The browser did not allow writing to the clipboard: select the text with a long press and use your phone’s Copy.",
  "sshTerminalModal.textEmpty": "The terminal has no text yet.",
  "sshTerminalModal.copyHintTouch": "To copy text from the terminal, tap “Copy text” at the end of the key row: in the text that opens you can select a part or copy everything.",

  // Side panel — favorites (⭐ Favorite commands)
  "sshTerminalModal.favoritesTitle": "Favorite commands",
  "sshTerminalModal.favoritesLabel": "Add favorite SSH command",
  "sshTerminalModal.favoritesPlaceholder": "Add a favorite command…",
  "sshTerminalModal.favoritesAdd": "Add favorite command",
  "sshTerminalModal.favoritesEmpty": "No favorite commands yet",
  "sshTerminalModal.favoritesRemove": "Remove favorite command {cmd}",

  // Side panel — history (📜 Command history)
  "sshTerminalModal.historyTitle": "Command history",
  "sshTerminalModal.historyEmpty": "No history commands yet",
  "sshTerminalModal.historyClear": "Clear",

  // Side panel — quick commands (⚡ Quick commands)
  "sshTerminalModal.quickCommandsTitle": "Quick commands",

  // Side panel — quick keys (⌨ sent raw without appending Enter)
  "sshTerminalModal.quickKeysTitle": "Quick keys",

  // Side panel — custom quick key presets (⌨ composable Ctrl/Shift/Alt + key)
  "sshTerminalModal.quickKeysCustomize": "Custom key",
  "sshTerminalModal.quickKeysClose": "Close custom key builder",
  "sshTerminalModal.quickKeysPickKey": "Pick a key",
  "sshTerminalModal.quickKeysAdd": "Add",
  "sshTerminalModal.quickKeysResetHint": "Custom keys added.",
  "sshTerminalModal.quickKeysReset": "Reset to defaults",

  // Side panel — display (terminal font size, kept in this browser)
  "sshTerminalModal.fontSizeTitle": "Terminal font size",
  "sshTerminalModal.fontSizeDecrease": "Smaller terminal font",
  "sshTerminalModal.fontSizeIncrease": "Larger terminal font",

  // Side panel — connection (keep the shell on the proxy across a dropped socket)
  "sshTerminalModal.keepAliveTitle": "Connection",
  "sshTerminalModal.keepAliveLabel": "Keep the session after a disconnect",
  "sshTerminalModal.keepAliveHint": "After a network drop, a locked phone screen or a page reload, reconnecting within {minutes} {minutes|minute|minutes} picks the same session up: the remote program keeps running and nothing it printed is lost. Close ends the session.",
  "sshTerminalModal.sessionResumed": "Resumed the session from before the disconnect.",
  "sshTerminalModal.sessionFresh": "Started a new session; the previous shell has ended.",
  "sshTerminalModal.sessionFreshLine": "—— new session ——",
  "sshTerminalModal.sessionResumedPartial": "Resumed the session. It printed a lot while disconnected, so only the latest output was replayed.",
  "sshTerminalModal.strayMouseOff": "The remote side took mouse actions as typed text (the program that turned mouse reporting on may have died), so mouse reporting was turned off here.",
  "sshTerminalModal.selectHint": "This program captures the mouse: hold Shift while dragging to select text, then right-click to copy (Option on a Mac).",
  "sshTerminalModal.autoReconnectIn": "Reconnecting in {seconds} s",
  "sshTerminalModal.terminalStateTitle": "Terminal state",
  "sshTerminalModal.resetTerminal": "Reset terminal state",
  "sshTerminalModal.resetTerminalHint": "If a program quit abnormally and mouse moves or scrolling print garbage, or the cursor is gone, use this. Only this page's terminal is reset; nothing is sent to the server.",

  // Multi-tab manager
  "sshTerminalManager.title": "Remote sessions",
  "sshTerminalManager.tabCount": "{count} {count|tab|tabs}",
  "sshTerminalManager.closeTab": "Close {serverName} tab",
  "sshTerminalManager.minimize": "Minimize",
  "sshTerminalManager.resumeCount": "Resume {count} {count|session|sessions}",
  "sshTerminalManager.resizeHandle": "Drag to resize the SSH terminal",
  "sshTerminalManager.closeAllTitle": "Close all terminal sessions?",
  "sshTerminalManager.closeAllDescription": "This disconnects {count} SSH {count|session|sessions} (including running processes and scrollback) and cannot be undone.",
  "sshTerminalManager.closeAllConfirm": "Close all",
  "sshTerminalManager.sessionOrdinal": "Session {n}",
  "sshTerminalManager.closeConnectedTitle": "Close the session on {serverName}?",
  "sshTerminalManager.closeConnectedDescription": "This SSH session is still connected. Closing it stops the programs running in it (an editor, a long job) and cannot be undone.",
  "sshTerminalManager.closeConnectedConfirm": "Close session",

  // File manager (SFTP)
  "sshFileManager.toggle": "Files",

  "sshFileManager.title": "Files on this SSH connection",
  "sshFileManager.upload": "Upload",
  "sshFileManager.download": "Download",
  "sshFileManager.delete": "Delete",
  "sshFileManager.rename": "Rename",
  "sshFileManager.newFolder": "New folder",
  "sshFileManager.createFolder": "Create folder",
  "sshFileManager.folderName": "Folder name…",
  "sshFileManager.dropHere": "Drop files here to upload",
  "sshFileManager.dragHint": "Drop files here to upload",
  "sshFileManager.loading": "Loading…",
  "sshFileManager.empty": "Empty directory",
  "sshFileManager.upLevel": "Up",
  "sshFileManager.upLevelAria": "Go to parent directory",
  "sshFileManager.confirmDelete": "Delete {name}?",
  "sshFileManager.deleteFileTitle": "Delete file",
  "sshFileManager.deleteFolderTitle": "Delete folder",
  "sshFileManager.uploadFailed": "Upload failed ({status})",
  "sshFileManager.uploadFailedReason": "Upload failed ({status}): {reason}",
  "sshFileManager.networkError": "Network error during upload",
  "sshFileManager.listFailed": "Failed to list directory",
  "sshFileManager.deleteFailed": "Delete failed",
  "sshFileManager.mkdirFailed": "Failed to create folder",
  "sshFileManager.renameFailed": "Rename failed",
};
