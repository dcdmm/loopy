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

    [DllImport("user32.dll", EntryPoint = "GetClipboardOwner")]
    static extern IntPtr Owner();

    static DataObject Snapshot()
    {
        IDataObject source = Clipboard.GetDataObject();
        return source == null ? null : (source as DataObject ?? new DataObject(source));
    }

    // Read registered PNG formats as bounded bytes. Do not ask WinForms to
    // deserialize an object supplied by another application.
    [DllImport("user32.dll")]
    static extern bool OpenClipboard(IntPtr window);
    [DllImport("user32.dll")]
    static extern bool CloseClipboard();
    [DllImport("user32.dll")]
    static extern IntPtr GetClipboardData(uint format);
    [DllImport("kernel32.dll")]
    static extern UIntPtr GlobalSize(IntPtr memory);
    [DllImport("kernel32.dll")]
    static extern IntPtr GlobalLock(IntPtr memory);
    [DllImport("kernel32.dll")]
    static extern bool GlobalUnlock(IntPtr memory);

    static byte[] RawPng(string format)
    {
        uint id = (uint)DataFormats.GetFormat(format).Id;
        if (!OpenClipboard(IntPtr.Zero)) return null;
        try
        {
            IntPtr memory = GetClipboardData(id);
            if (memory == IntPtr.Zero) return null;
            ulong size = GlobalSize(memory).ToUInt64();
            if (size < 45 || size > 128 * 1024 * 1024) return null;
            IntPtr address = GlobalLock(memory);
            if (address == IntPtr.Zero) return null;
            try
            {
                var bytes = new byte[(int)size];
                Marshal.Copy(address, bytes, 0, bytes.Length);
                return bytes;
            }
            finally { GlobalUnlock(memory); }
        }
        finally { CloseClipboard(); }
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

    // Windows can advance the sequence when the source renders a format
    // for the first time. Only accept a second, stable, identical payload.
    // Cut tokens never migrate to another revision.
    static bool SameFiles(string[] paths)
    {
        DataObject next = Snapshot();
        if (next == null || next.GetDataPresent("Loopy.Files.Cut", false)) return false;
        var files = next.GetFileDropList();
        if (files.Count != paths.Length) return false;
        for (int i = 0; i < paths.Length; ++i)
            if (files[i] != paths[i]) return false;
        return true;
    }

    static bool SameImage(Image original)
    {
        DataObject next = Snapshot();
        if (next == null || next.GetDataPresent("Loopy.Files.Cut", false)
            || next.GetFileDropList().Count > 0 || !next.ContainsImage()) return false;
        using (Image other = next.GetImage())
        {
            if (other == null || original.Size != other.Size) return false;
            var first = original as Bitmap;
            var second = other as Bitmap;
            if (first == null || second == null) return false;
            var rect = new Rectangle(0, 0, first.Width, first.Height);
            var a = new int[first.Width];
            var b = new int[first.Width];
            var left = first.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            try
            {
                var right = second.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                try
                {
                    for (int y = 0; y < rect.Height; ++y)
                    {
                        Marshal.Copy(left.Scan0 + y * left.Stride, a, 0, a.Length);
                        Marshal.Copy(right.Scan0 + y * right.Stride, b, 0, b.Length);
                        for (int x = 0; x < a.Length; ++x) if (a[x] != b[x]) return false;
                    }
                    return true;
                }
                finally { second.UnlockBits(right); }
            }
            finally { first.UnlockBits(left); }
        }
    }

    static uint BigEndian(byte[] bytes, int i)
    {
        return (uint)(bytes[i] << 24 | bytes[i + 1] << 16 | bytes[i + 2] << 8 | bytes[i + 3]);
    }

    // HGLOBAL may be larger than the payload. Keep only a complete PNG,
    // cap the decoded dimensions before GDI+ sees it, and require it to load.
    static byte[] ReadPng(string format)
    {
        byte[] bytes = RawPng(format);
        if (bytes == null || bytes.Length < 45 || BigEndian(bytes, 0) != 0x89504e47
            || BigEndian(bytes, 4) != 0x0d0a1a0a || BigEndian(bytes, 8) != 13
            || BigEndian(bytes, 12) != 0x49484452) return null; // IHDR
        uint width = BigEndian(bytes, 16), height = BigEndian(bytes, 20);
        if (width == 0 || height == 0 || width > 65535 || height > 65535
            || (ulong)width * height > 64 * 1024 * 1024) return null;
        int pos = 33;
        while (pos <= bytes.Length - 12)
        {
            uint length = BigEndian(bytes, pos);
            if (length > bytes.Length - pos - 12) return null;
            uint type = BigEndian(bytes, pos + 4);
            pos += 12 + (int)length;
            if (type != 0x49454e44) continue; // IEND
            if (length != 0 || BigEndian(bytes, pos - 4) != 0xae426082) return null;
            if (pos != bytes.Length) Array.Resize(ref bytes, pos);
            try
            {
                using (var stream = new MemoryStream(bytes, false))
                using (var image = Image.FromStream(stream, false, true))
                    return image.RawFormat.Guid == ImageFormat.Png.Guid && image.Width == width
                        && image.Height == height ? bytes : null;
            }
            catch (ArgumentException) { return null; }
            catch (ExternalException) { return null; }
        }
        return null;
    }

    static bool SamePng(string format, byte[] original)
    {
        DataObject next = Snapshot();
        if (next == null || next.GetDataPresent("Loopy.Files.Cut", false)
            || next.GetFileDropList().Count > 0 || !next.GetDataPresent(format, false)) return false;
        byte[] other = ReadPng(format);
        if (other == null || original.Length != other.Length) return false;
        for (int i = 0; i < original.Length; ++i) if (original[i] != other[i]) return false;
        return true;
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

    static int Save(Image image, byte[] png, string folder)
    {
        const int Chunk = 256 * 1024;
        const uint Write = 0x40000000, CreateNew = 1, Normal = 0x80;
        const int FileExists = 80, AlreadyExists = 183;
        string dir = ExtendedFolder(folder);
        string temp = dir + ".loopy-paste-" + Guid.NewGuid().ToString("N") + ".tmp";
        var handle = CreateFileW(temp, Write, 0, IntPtr.Zero, CreateNew, Normal, IntPtr.Zero);
        if (handle.IsInvalid) { handle.Dispose(); return 18; }
        try
        {
            // Coalesce the encoder's small writes across the WSL share.
            using (handle)
            using (var stream = new FileStream(handle, FileAccess.Write, Chunk))
            {
                if (png == null) image.Save(stream, ImageFormat.Png);
                // A single multi-megabyte write also stalls on WSL shares.
                else for (int offset = 0; offset < png.Length; offset += Chunk)
                    stream.Write(png, offset, Math.Min(Chunk, png.Length - offset));
            }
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
            IntPtr owner = Owner();
            DataObject data = Snapshot();
            if (data == null) return Reply("[]");
            // Query only the presence of the private marker, never its payload.
            bool cut = data.GetDataPresent("Loopy.Files.Cut", false);
            var files = data.GetFileDropList();
            if (cut || files.Count > 0)
            {
                var paths = new string[files.Count];
                files.CopyTo(paths, 0);
                uint rendered = Revision();
                if (revision != rendered && (cut || revision == 0 || rendered == 0 || owner != Owner()
                    || !SameFiles(paths) || rendered != Revision()))
                    return 19;
                return Files(paths, cut, revision);
            }
            // Screenshots often offer both PNG and a bitmap. Keep the original
            // alpha channel and skip re-encoding when a valid PNG is available.
            failure = 18;
            string format = null;
            byte[] png = null;
            foreach (string candidate in new[] { "PNG", "image/png" })
            {
                if (!data.GetDataPresent(candidate, false)) continue;
                format = candidate;
                png = ReadPng(candidate);
                if (png != null) break;
            }
            if (png == null && !data.ContainsImage()) return format == null ? Reply("[]") : 18;
            if (revision == 0) return 19;
            using (Image image = png == null ? data.GetImage() : null)
            {
                if (image == null && png == null) return 18;
                uint rendered = Revision();
                if (revision != rendered)
                {
                    if (rendered == 0 || owner != Owner()
                        || !(png != null ? SamePng(format, png) : SameImage(image)) || rendered != Revision()) return 19;
                    revision = rendered;
                }
                failure = 20;
                if (!Authorized(args[0], args[1])) return 20;
                if (revision != Revision()) return 19;
                failure = 18;
                return Save(image, png, args[1]);
            }
        }
        catch (Exception) { return failure; }
    }
}
