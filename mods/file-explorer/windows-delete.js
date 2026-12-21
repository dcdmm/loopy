// Shift+Delete on a local Windows drive. Do not send these paths through
// MSYS: its view of a directory junction need not match File Explorer's.
const invalidPart = name => !name || /[\x00-\x1f\\:*?"<>|\ud800-\udfff\ufffd]|[. ]$/u.test(name) ||
  /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(name);

function localPaths(root, paths) {
  if (typeof root !== "string" || !Array.isArray(paths) || !paths.length) return;
  const normalized = root.replace(/\\/g, "/").replace(/^\/\/\?\//, "");
  if (!/^[a-z]:\//i.test(normalized)) return;
  const folder = normalized.replace(/\/$/, "");
  const targets = [];
  for (const path of paths) {
    if (typeof path !== "string") return;
    const full = folder + "/" + path, parts = full.slice(3).split("/");
    if (parts.some(invalidPart) || parts[0].toLowerCase() === "$recycle.bin") return;
    targets.push(full.replace(/\//g, "\\"));
  }
  return targets;
}

// Pin each parent against renames. Open the final entry without following
// reparse points and delete by that same handle, never by a second path lookup.
// Preflight every selection before doing the first removal, then verify again
// at the point of use. No recursive shell or wildcard deletion.
const CHECKED_DELETE = `Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class LoopyDelete {
  [StructLayout(LayoutKind.Sequential, Pack = 4)]
  struct Info {
    public FileAttributes Attr;
    public long Created, Accessed, Written;
    public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    public string Stamp() {
      return String.Join(":", (Attr & FileAttributes.Directory) != 0 ? "directory" : "file",
        Volume, ((ulong)IndexHigh << 32) | IndexLow, ((ulong)SizeHigh << 32) | SizeLow, Written, Created);
    }
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr sa, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll")]
  static extern bool GetFileInformationByHandle(SafeFileHandle file, out Info info);
  [DllImport("kernel32.dll")]
  static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, ref byte data, uint length);

  static SafeFileHandle Open(string path, bool needDelete, out Info info) {
    // READ_ATTRIBUTES and optionally DELETE, no FILE_SHARE_DELETE.
    // OPEN_EXISTING with BACKUP_SEMANTICS and OPEN_REPARSE_POINT.
    var h = CreateFile(path, needDelete ? 0x10080u : 0x80u, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
    if (!h.IsInvalid && GetFileInformationByHandle(h, out info) &&
        (info.Attr & FileAttributes.ReparsePoint) == 0) return h;
    h.Dispose();
    throw new IOException();
  }

  static string Visit(string path, string expected, bool erase, bool recursive) {
    if (Path.GetFullPath(path) != path) throw new IOException();
    Info info;
    using (var h = Open(path, recursive, out info)) {
      string stamp = info.Stamp();
      if (!String.IsNullOrEmpty(expected) && expected != stamp) throw new IOException();
      if (recursive && (info.Attr & (FileAttributes.ReadOnly | FileAttributes.Directory)) == FileAttributes.ReadOnly)
        throw new IOException();
      if (recursive && (info.Attr & FileAttributes.Directory) != 0)
        foreach (var child in Directory.EnumerateFileSystemEntries(path)) Visit(child, null, erase, true);
      byte remove = 1; // FileDispositionInfo
      if (erase && !SetFileInformationByHandle(h, 4, ref remove, 1)) throw new IOException();
      return stamp;
    }
  }

  public static string Check(string path, string expected, bool erase) {
    if (new DriveInfo(Path.GetPathRoot(path)).DriveType != DriveType.Fixed) throw new IOException();
    var parents = new System.Collections.Generic.Stack<SafeFileHandle>();
    try {
      if (erase && String.IsNullOrEmpty(expected)) throw new IOException();
      for (int i = 3; i < path.Length; i++) {
        if (path[i] != Path.DirectorySeparatorChar) continue;
        Info info;
        parents.Push(Open(path.Substring(0, i), false, out info));
      }
      return Visit(path, expected, erase, !String.IsNullOrEmpty(expected));
    } finally { foreach (var h in parents) h.Dispose(); }
  }
}
'@
`;

export function windowsDelete(request, erase, quote) {
  const targets = localPaths(request.root, request.paths);
  if (!targets) throw Error("Choose files on a local Windows drive.");
  const stamps = erase ? request.stamps : targets.map(() => "");
  const check = `$paths = @(${targets.map(quote).join(",")})
$stamps = @(${stamps.map(quote).join(",")})
for ($i=0; $i -lt $paths.Length; $i++) {
  [LoopyDelete]::Check($paths[$i], ${erase ? "$stamps[$i]" : "$null"}, $false)
}`;
  return CHECKED_DELETE + check + (erase ? `
for ($i=0; $i -lt $paths.Length; $i++) {
  [void][LoopyDelete]::Check($paths[$i], $stamps[$i], $true)
}` : "");
}
