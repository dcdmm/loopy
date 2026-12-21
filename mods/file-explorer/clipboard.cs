// A single STA invocation, either compiled by install.py or loaded by PowerShell.
// Only file names cross stdout. Neither clipboard pixels nor PNG bytes leave
// this process until the Files panel authorizes the destination.
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32.SafeHandles;

public static class LoopyPaste
{
    static readonly Encoding Utf8 = new UTF8Encoding(false, true);

    // Begin clipboard access
    [DllImport("user32.dll", EntryPoint = "GetClipboardSequenceNumber")]
    static extern uint Revision();

    static DataObject Snapshot()
    {
        IDataObject source = Clipboard.GetDataObject();
        return source == null ? null : (source as DataObject ?? new DataObject(source));
    }
    // End clipboard access

    static int Reply(string json)
    {
        byte[] bytes = Utf8.GetBytes(json);
        Console.OpenStandardOutput().Write(bytes, 0, bytes.Length);
        return 0;
    }

    static int Files(string[] paths, bool cut, uint revision)
    {
        if (cut && (revision == 0 || paths.Length == 0)) return 1;
        var json = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };
        return Reply(cut
            ? json.Serialize(new { paths, cutToken = revision.ToString(CultureInfo.InvariantCulture) })
            : json.Serialize(paths));
    }

    static bool Absolute(string path)
    {
        if (String.IsNullOrEmpty(path)) return false;
        string p = path.Replace('/', '\\');
        return (p.Length >= 3 && Char.IsLetter(p[0]) && p[1] == ':' && p[2] == '\\')
            || p.StartsWith(@"\\wsl.localhost\", StringComparison.OrdinalIgnoreCase)
            || p.StartsWith(@"\\wsl$\", StringComparison.OrdinalIgnoreCase);
    }

    // Herdr's exec has no interactive stdin. Publish one complete request
    // in the panel's private data directory. Fail closed if the view goes away.
    static bool Authorized(string gate, string folder)
    {
        if (!Absolute(gate) || !Absolute(folder) || !Directory.Exists(gate)) return false;
        string pending = Path.Combine(gate, "ready.tmp");
        string stop = Path.Combine(gate, "stop"), go = Path.Combine(gate, "go");
        byte[] bytes = Utf8.GetBytes(folder);
        using (var stream = File.Open(pending, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            stream.Write(bytes, 0, bytes.Length);
        File.Move(pending, Path.Combine(gate, "ready"));
        var timer = Stopwatch.StartNew();
        while (timer.ElapsedMilliseconds < 4000 && Directory.Exists(gate) && !File.Exists(stop))
        {
            if (File.Exists(go)) return new FileInfo(go).Length == 0;
            Thread.Sleep(5);
        }
        return false;
    }

    const int NameLimit = 10000;

    // Framework File.Open/Move can hit MAX_PATH on the staging name before
    // image.png itself is too long. Use the same Unicode APIs from the EXE
    // and PowerShell without changing either host's global path settings.
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint share,
        IntPtr security, uint creation, uint flags, IntPtr template);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    static extern bool MoveFileW(string source, string target);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern uint GetFileAttributesW(string path);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    static extern bool DeleteFileW(string path);

    // The panel validates the ordinary drive or WSL path before authorizing.
    // Apply the extended prefix afterwards, never accept it from the caller.
    static string ExtendedFolder(string folder)
    {
        string path = folder.Replace('/', '\\').TrimEnd('\\') + "\\";
        return path.StartsWith(@"\\", StringComparison.Ordinal)
            ? @"\\?\UNC\" + path.Substring(2) : @"\\?\" + path;
    }

    // A failed move can take a full round trip to WSL per name. After a few
    // collisions, skip known suffixes in one scan. Keep memory bounded and
    // count only exact names (including directories) on case-sensitive shares.
    static bool[] Occupied(string folder)
    {
        var used = new bool[NameLimit];
        try
        {
            foreach (string entry in Directory.EnumerateFileSystemEntries(folder, "image-*.png"))
            {
                string name = Path.GetFileName(entry);
                int suffix;
                if (name.Length >= 11 && name.Length <= 14 && name[6] != '0'
                    && name.StartsWith("image-", StringComparison.Ordinal)
                    && name.EndsWith(".png", StringComparison.Ordinal)
                    && Int32.TryParse(name.Substring(6, name.Length - 10), NumberStyles.None,
                        CultureInfo.InvariantCulture, out suffix))
                    used[suffix] = true;
            }
        }
        catch (IOException) { } // Listing is optional. Always publish with MoveFileW.
        catch (UnauthorizedAccessException) { }
        return used;
    }

    static int Save(Image image, string folder)
    {
        const uint Write = 0x40000000, CreateNew = 1, Normal = 0x80;
        const int FileExists = 80, AlreadyExists = 183;
        string dir = ExtendedFolder(folder);
        string temp = dir + ".loopy-paste-" + Guid.NewGuid().ToString("N") + ".tmp";
        var handle = CreateFileW(temp, Write, 0, IntPtr.Zero, CreateNew, Normal, IntPtr.Zero);
        if (handle.IsInvalid) { handle.Dispose(); return 18; }
        try
        {
            using (handle)
            using (var stream = new FileStream(handle, FileAccess.Write))
                image.Save(stream, ImageFormat.Png);
            bool[] used = null;
            for (int i = 0; i < NameLimit; ++i)
            {
                if (i == 3) used = Occupied(folder);
                if (used != null && used[i]) continue;
                string name = i == 0 ? "image.png" : "image-" + i.ToString(CultureInfo.InvariantCulture) + ".png";
                string target = dir + name;
                // Atomic, same-directory, no replacement. Existing directories
                // can also make a rename fail with access denied.
                if (!MoveFileW(temp, target))
                {
                    int error = Marshal.GetLastWin32Error();
                    if (error == FileExists || error == AlreadyExists || GetFileAttributesW(target) != UInt32.MaxValue)
                        continue;
                    return 18;
                }
                temp = null;
                return Reply("{\"imageName\":\"" + name + "\"}");
            }
            return 17;
        }
        finally { if (temp != null) DeleteFileW(temp); }
    }

    [STAThread]
    public static int Main(string[] args)
    {
        if (args == null || args.Length != 2) return 20;
        int failure = 1;
        try
        {
            uint revision = Revision();
            DataObject data = Snapshot();
            if (data == null) return Reply("[]");
            // Query only the presence of the private marker, never its payload.
            bool cut = data.GetDataPresent("Loopy.Files.Cut", false);
            var files = data.GetFileDropList();
            if (cut || files.Count > 0)
            {
                var paths = new string[files.Count];
                files.CopyTo(paths, 0);
                if (revision != Revision()) return 19;
                return Files(paths, cut, revision);
            }
            if (!data.ContainsImage()) return Reply("[]");
            if (revision == 0) return 19;
            using (Image image = data.GetImage())
            {
                if (image == null) return 18;
                if (revision != Revision()) return 19;
                failure = 20;
                if (!Authorized(args[0], args[1])) return 20;
                if (revision != Revision()) return 19;
                failure = 18;
                return Save(image, args[1]);
            }
        }
        catch (Exception) { return failure; }
    }
}
