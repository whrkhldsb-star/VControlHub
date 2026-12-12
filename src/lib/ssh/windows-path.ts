/** Windows OpenSSH presents drive paths as /C:/folder; PowerShell needs C:\folder. */
export function windowsSftpPathToNative(path: string) {
  const segments = path.slice(4).split("/");
  if (!/^\/[A-Za-z]:\//.test(path) || !segments.some(Boolean) || segments.some((segment, index) => (!segment && index !== segments.length - 1) || segment === ".." || segment === "." || /[\\:*?"<>|\0]/.test(segment))) {
    throw new Error("Windows SFTP root must be an absolute drive path such as /C:/VControlHub/Files");
  }
  return `${path.slice(1, 3)}\\${path.slice(4).replaceAll("/", "\\")}`.replace(/\\+$/, "");
}

export const WINDOWS_FINAL_PATH_TYPE = String.raw`Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class VchFinalPath {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern uint GetFinalPathNameByHandle(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
}
'@`;
