# Explorer can keep an older taskbar bitmap when an .ico is replaced in place.
# Invalidate only Loopy's image index and the current user's Herdr shortcuts.
$ErrorActionPreference = 'Stop'
$icon = Join-Path $env:USERPROFILE '.config\herdr-app\mods\loopy-projects\loopy.ico'
if (!(Test-Path -LiteralPath $icon -PathType Leaf)) { throw 'Missing Loopy icon' }

Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class LoopyIcons {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct FileInfo {
        public IntPtr icon;
        public int index;
        public uint attributes;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=80)] public string type;
    }
    [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr SHGetFileInfo(string path, uint attrs, out FileInfo info, uint size, uint flags);
    [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
    static extern void SHUpdateImage(string path, int index, uint flags, int imageIndex);
    [DllImport("shell32.dll", CharSet=CharSet.Unicode)]
    static extern void SHChangeNotify(uint change, uint flags, string path, IntPtr data);

    public static void RefreshIcon(string link, string icon) {
        FileInfo info;
        // SHGFI_SYSICONINDEX for the old shortcut, before saving it.
        if (SHGetFileInfo(link, 0, out info, (uint)Marshal.SizeOf(typeof(FileInfo)), 0x4000) != IntPtr.Zero)
            SHUpdateImage(icon, 0, 0, info.index);
    }
    public static void Changed(string path) {
        SHChangeNotify(0x2000, 0x1005, path, IntPtr.Zero); // UPDATEITEM, PATHW | FLUSH
    }
}
'@

$shell = New-Object -ComObject WScript.Shell
$folders = @(
    [Environment]::GetFolderPath('Programs')
    [Environment]::GetFolderPath('DesktopDirectory')
    (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar')
)
$updated = 0
foreach ($folder in $folders) {
    if (!$folder) { continue }
    $path = Join-Path $folder 'Herdr.lnk'
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { continue }
    $link = $shell.CreateShortcut($path)
    if ([IO.Path]::GetFileName($link.TargetPath) -ne 'herdr-app.exe') { continue }
    if ($link.IconLocation -eq "$icon,0") {
        [LoopyIcons]::RefreshIcon($path, $icon)
    }
    [LoopyIcons]::Changed($icon)
    $link.IconLocation = "$icon,0"
    $link.Save()
    [LoopyIcons]::Changed($path)
    $updated++
}
if (!$updated) { exit 1 }
