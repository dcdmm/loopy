// Herdr's renderer reads assets under its Windows app directory. In WSL, do
// the bounded copy, version check and optional thumbnail in one guest call.
// Pass all paths as arguments, never as shell fragments.
const WSL_IMAGE = String.raw`
set -eu
[ -f "$1" ] || exit 2
key=$(file_stamp "$1")
[ -z "$4" ] || [ "$key" = "$4" ] || exit 17
size=$(stat -Lc %s -- "$1")
[ "$size" -le "$3" ] || exit 19
dir=$(wslpath -u "$2")
src="$dir/source"
head -c "$((size + 1))" -- "$1" > "$src"
[ "$(stat -c %s -- "$src")" = "$size" ] && [ "$(file_stamp "$1")" = "$key" ] || exit 17
printf '%s\n' "$key"

# Use installed FFmpeg tools when available. Read just one frame, never a
# playlist. TIFF directories need a seekable file instead of standard input.
command -v ffprobe >/dev/null || exit 0
case "$1" in
  *.[Pp][Nn][Gg]) ext=png ;;
  *.[Jj][Pp][Gg]|*.[Jj][Pp][Ee][Gg]) ext=jpg ;;
  *) ext= ;;
esac
[ "$5" = direct ] || ext=
case "$1" in
  *.[Tt][Ii][Ff]|*.[Tt][Ii][Ff][Ff]) set -- -protocol_whitelist file -f image2 -pattern_type none -i "$src" ;;
  *) set -- -protocol_whitelist pipe -f image2pipe -i pipe:0 ;;
esac
# One complete, small, static frame. Keep the exact bytes and let GPUI load
# them. Preserve the existing decoder for orientation and animation handling.
can_copy() {
  [ "$frames" = 1 ] && [ "$width" -le 2400 ] && [ "$height" -le 2400 ] || return 1
  case "$codec:$ext" in
    png:png)
      ! LC_ALL=C grep -aq 'acTL' "$src" &&
      [ "$(tail -c 12 "$src" | od -An -tx1 | tr -d ' ')" = 0000000049454e44ae426082 ] ;;
    mjpeg:jpg)
      ! LC_ALL=C grep -aq 'Exif' "$src" &&
      [ "$(tail -c 2 "$src" | od -An -tx1 | tr -d ' ')" = ffd9 ] ;;
    *) return 1 ;;
  esac
}
if [ -n "$ext" ] && [ "$size" -le 16777216 ]; then
  info=$(ffprobe -v error -max_pixels 40000000 -err_detect explode -count_frames -read_intervals '%+#1' \
    -show_entries stream=codec_name,width,height,nb_read_frames -of csv=p=0 "$@" < "$src" 2>&1) || exit 0
else
  info=$(ffprobe -v error -max_pixels 40000000 \
    -show_entries stream=codec_name,width,height -of csv=p=0 "$@" < "$src") || exit 0
fi
case "$info" in png,*|mjpeg,*|gif,*|webp,*|bmp,*|tiff,*) ;; *) exit 0 ;; esac
IFS=, read -r codec width height frames <<EOF
$info
EOF
if can_copy; then
  mv -- "$src" "$dir/image.$ext"
  printf 'direct,%s,%s,%s\n' "$ext" "$width" "$height"
  exit 0
fi
command -v ffmpeg >/dev/null || exit 0
ffmpeg -v error -xerror -nostdin -threads 1 -max_pixels 40000000 "$@" -frames:v 1 -filter_threads 1 \
  -vf "scale='min(2400,iw)':'min(2400,ih)':force_original_aspect_ratio=decrease" \
  -threads 1 -f image2pipe -c:v png pipe:1 < "$src" > "$dir/image.png" || exit 0
printf '%s,%s,%s ' "$codec" "$width" "$height"
od -An -tu4 --endian=big -j16 -N8 "$dir/image.png"`;

// Windows Imaging Component is part of Windows. Keep the read handle open
// while decoding, and release it and the output even when a codec rejects it.
const WIC = `
Add-Type -AssemblyName PresentationCore
$stream = [IO.File]::OpenRead($source)
try {
  if ($stream.Length -gt $limit) { exit 19 }
  if ($guest) {
    if ($stream.Length -ne $length) { exit 17 }
  } else {
    $item = Get-Item -LiteralPath $source -Force
    $key = "$($item.Length) $($item.LastWriteTimeUtc.Ticks)"
    if ($version -and $key -ne $version) { exit 17 }
    Write-Output $key
  }
  $decoder = [Windows.Media.Imaging.BitmapDecoder]::Create($stream,
    [Windows.Media.Imaging.BitmapCreateOptions]::IgnoreColorProfile, [Windows.Media.Imaging.BitmapCacheOption]::OnDemand)
  $frame = $decoder.Frames[0]
  $w = $frame.PixelWidth
  $h = $frame.PixelHeight
  if ([long]$w * $h -gt 40000000) { exit 18 }
  $scale = 2400.0 / [Math]::Max($w, $h)
  if ($scale -lt 1) {
    $frame = [Windows.Media.Imaging.TransformedBitmap]::new($frame,[Windows.Media.ScaleTransform]::new($scale,$scale))
  }
  $encoder = [Windows.Media.Imaging.PngBitmapEncoder]::new()
  $encoder.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($frame))
  $out = [IO.File]::Create($target)
  try { $encoder.Save($out) } finally { $out.Dispose() }
  Write-Output "$w $h $($frame.PixelWidth) $($frame.PixelHeight)"
} finally { $stream.Dispose() }`;

export const hostPath = path => path.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "").replace(/\//g, "\\");
const quote = path => "'" + path.replace(/['‘’‚‛]/g, "$&$&") + "'";

function dimensions(info, width, height, displayWidth, displayHeight) {
  if (![width, height, displayWidth, displayHeight].every(n => Number.isSafeInteger(n) && n > 0) ||
      width * height > 40000000 || Math.max(displayWidth, displayHeight) > 2400)
    throw new Error("Invalid or oversized image preview");
  return { info, width, height, displayWidth, displayHeight };
}

function metadata(key, limit) {
  const size = Number(key.split(" ")[0]);
  if (!key || !Number.isSafeInteger(size) || size < 0 || size > limit) throw new Error("Invalid image size");
  return { key, size };
}

function check(code) {
  if (code === 17) throw new Error("The image changed while reading. Try again.");
  if (code === 18) throw new Error("Image exceeds the 40 megapixel preview limit");
  if (code === 19) throw new Error("This file exceeds the 50 MiB preview limit");
}

// Use an existing Windows Python launcher. A missing launcher must not
// make every file check pay the cost of another failed process launch.
let retryAt = 0;
export async function nativeSnapshot(helper, path, dir, info, run, limit) {
  if (Date.now() < retryAt) return null;
  let result;
  try {
    result = await run("py", ["-3", "-I", "-B", "-S", hostPath(helper), hostPath(path),
      dir ? hostPath(dir) : "", info?.key ?? "", String(limit)], { timeout: 5000 });
  } catch { /* Hosts without the Python launcher still have WIC. */ }
  if (result?.code === 20) return { info: null };
  check(result?.code);
  if (result?.code !== 0) { retryAt = Date.now() + 60000; return null; }
  const frame = JSON.parse(result.stdout);
  if (!frame || !dir) return frame;
  const { width, height, ext } = frame;
  return { ...dimensions(frame.info, width, height, width, height), ext };
}

export async function windowsImage(path, dir, info, fileStamp, run, limit, force = false) {
  const guest = path.startsWith("/");
  let source = path;
  if (guest) {
    const copy = await run("sh", ["-c", fileStamp + WSL_IMAGE, "loopy-image", path, hostPath(dir),
      String(limit), info?.key ?? "", force ? "decode" : "direct"], { timeout: 10000 });
    check(copy.code);
    if (copy.code !== 0) throw new Error("Could not copy the image to the preview cache");
    source = dir + "/source";
    const [key, pixels] = copy.stdout.trim().split(/\r?\n/);
    info = metadata(key, limit);
    if (pixels) {
      if (pixels.startsWith("direct,")) {
        const [, ext, w, h] = pixels.split(",");
        return { ...dimensions(info, +w, +h, +w, +h), ext };
      }
      const [, width, height, displayWidth, displayHeight] = pixels.split(/[,\s]+/);
      return dimensions(info, +width, +height, +displayWidth, +displayHeight);
    }
  }
  const script = "$ErrorActionPreference='Stop'; $source=" + quote(hostPath(source)) +
    "; $target=" + quote(hostPath(dir + "/image.png")) + "; $length=" + (info?.size ?? 0) +
    "; $guest=$" + guest + "; $limit=" + limit + "; $version=" + quote(info?.key ?? "") + ";" + WIC;
  const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 10000 });
  check(result.code);
  if (result.code !== 0) return null; // Let an existing ImageMagick installation try other formats.
  const lines = result.stdout.trim().split(/\r?\n/);
  if (!guest) info = metadata(lines.shift(), limit);
  return dimensions(info, ...lines[0].split(/\s+/).map(Number));
}
