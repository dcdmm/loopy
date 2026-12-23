// Loopy's Windows PDF renderer. Only the verified library is shared across requests.
package main

import (
	"bufio"
	"crypto/sha256"
	"fmt"
	"image"
	"image/png"
	"io"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"unsafe"
)

// PDFium 161.0.8218.0, Windows x64, without V8 or XFA.
const dllHash = "11d98455fb929224ae006ee7ff4166acd8e251a76bd258938e8baf8a4458d710"
const maxBytes = 50 << 20
const maxThumbs = 6

// Native Windows only. Check a version or make a bounded, exclusive copy.
// Use the same UTC ticks as the editor's PowerShell file check.
func nativeSnapshot(args []string, metadata io.Writer) int {
	f, err := os.Open(args[0])
	if err != nil {
		if os.IsNotExist(err) {
			return 20
		}
		return 10
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return 10
	}
	if len(args) == 2 {
		if info.Size() > maxBytes {
			return 19
		}
		if filepath.Base(args[1]) != "file.pdf" {
			return 10
		}
		out, err := os.OpenFile(args[1], os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return 10
		}
		n, copyErr := io.Copy(out, io.LimitReader(f, info.Size()+1))
		closeErr := out.Close()
		after, err := os.Stat(args[0])
		if copyErr != nil || closeErr != nil || err != nil || n != info.Size() ||
			!os.SameFile(info, after) || after.Size() != n || !after.ModTime().Equal(info.ModTime()) {
			os.Remove(args[1])
			return 17
		}
	}
	t := info.ModTime()
	fmt.Fprintln(metadata, info.Size(), t.Unix()*10000000+int64(t.Nanosecond()/100)+621355968000000000)
	return 0
}

// Load only the DLL alongside this executable. Never search the open project.
func loadLibrary() (*syscall.DLL, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	path := filepath.Join(filepath.Dir(exe), "pdfium.dll")
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	h := sha256.New()
	// Read in larger blocks even when the profile is on a mounted volume.
	// Hide File.WriteTo, which otherwise bypasses CopyBuffer's buffer.
	reader := struct{ io.Reader }{f}
	if _, err = io.CopyBuffer(h, reader, make([]byte, 256<<10)); err != nil || fmt.Sprintf("%x", h.Sum(nil)) != dllHash {
		return nil, fmt.Errorf("PDFium integrity check failed")
	}
	return syscall.LoadDLL(path)
}

func render(dll *syscall.DLL, doc, index uintptr, edge int, output string, out io.Writer) error {
	var size struct{ width, height float32 } // FS_SIZEF in fpdfview.h
	ok, _, _ := dll.MustFindProc("FPDF_GetPageSizeByIndexF").Call(doc, index, uintptr(unsafe.Pointer(&size)))
	w, h := float64(size.width), float64(size.height)
	if ok == 0 || !(w > 0 && h > 0) || math.IsInf(w+h, 0) {
		return fmt.Errorf("invalid page size")
	}
	scale := float64(edge) / math.Max(w, h)
	width, height := max(1, int(math.Round(w*scale))), max(1, int(math.Round(h*scale)))
	page, _, _ := dll.MustFindProc("FPDF_LoadPage").Call(doc, index)
	if page == 0 {
		return fmt.Errorf("cannot load page")
	}
	defer dll.MustFindProc("FPDF_ClosePage").Call(page)

	// Render directly into the PNG encoder's input in RGBA order.
	frame := image.NewRGBA(image.Rect(0, 0, width, height))
	var pin runtime.Pinner
	pin.Pin(&frame.Pix[0])
	defer pin.Unpin()
	const bgra = 4
	bitmap, _, _ := dll.MustFindProc("FPDFBitmap_CreateEx").Call(uintptr(width), uintptr(height),
		bgra, uintptr(unsafe.Pointer(&frame.Pix[0])), uintptr(frame.Stride))
	if bitmap == 0 {
		return fmt.Errorf("cannot create bitmap")
	}
	defer dll.MustFindProc("FPDFBitmap_Destroy").Call(bitmap)
	ok, _, _ = dll.MustFindProc("FPDFBitmap_FillRect").Call(bitmap, 0, 0, uintptr(width), uintptr(height), 0xffffffff)
	if ok == 0 {
		return fmt.Errorf("cannot fill bitmap")
	}
	const annotations, reverseByteOrder, limitImageCache = 1, 0x10, 0x200
	dll.MustFindProc("FPDF_RenderPageBitmap").Call(bitmap, page, 0, 0, uintptr(width), uintptr(height),
		0, annotations|reverseByteOrder|limitImageCache)

	f, err := os.OpenFile(output, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	encoder := png.Encoder{CompressionLevel: png.BestSpeed}
	// Coalesce PNG chunk headers, payloads and checksums into fewer writes.
	buffer := bufio.NewWriterSize(f, 64<<10)
	if err = encoder.Encode(buffer, frame); err == nil {
		err = buffer.Flush()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(output)
		return err
	}
	fmt.Fprintln(out, width, height)
	return nil
}

func validOutput(source, output string) bool {
	return filepath.Dir(source) == filepath.Dir(output) && filepath.Ext(output) == ".png"
}

type engine struct {
	dll   *syscall.DLL
	guest *bufio.Reader
}

// loopy-pdf.exe --snapshot input.pdf [file.pdf]
// loopy-pdf.exe --open file.pdf requested-page output.png [input.pdf]
// loopy-pdf.exe --thumbs file.pdf page output.png [page output.png ...]
// loopy-pdf.exe staged.pdf [one-based-page long-edge output.png]
// Stdout carries only metadata, never image bytes.
func (e *engine) run(args []string, out io.Writer) int {
	if (len(args) == 2 || len(args) == 3) && args[0] == "--snapshot" {
		return e.snapshot(args[1:], out)
	}
	if len(args) == 0 {
		return 2
	}
	mode := args[0]
	var page int
	var err error
	switch mode {
	case "--open":
		if (len(args) != 4 && len(args) != 5) || !validOutput(args[1], args[3]) {
			return 2
		}
		page, err = strconv.Atoi(args[2])
		if err != nil || page < 1 {
			return 2
		}
		if len(args) == 5 {
			if code := e.snapshot([]string{args[4], args[1]}, out); code != 0 {
				return code
			}
		}
		args = args[1:4]
	case "--thumbs":
		if len(args) < 4 || len(args) > 2+2*maxThumbs || len(args)%2 != 0 {
			return 2
		}
		args = args[1:]
	default:
		if len(args) != 1 && len(args) != 4 {
			return 2
		}
	}
	info, err := os.Stat(args[0])
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxBytes {
		return 10
	}
	if e.dll == nil {
		e.dll, err = loadLibrary()
		if err != nil {
			return 11
		}
		e.dll.MustFindProc("FPDF_InitLibrary").Call()
	}
	dll := e.dll
	path, err := syscall.BytePtrFromString(args[0])
	if err != nil {
		return 10
	}
	doc, _, _ := dll.MustFindProc("FPDF_LoadDocument").Call(uintptr(unsafe.Pointer(path)), 0)
	if doc == 0 {
		code, _, _ := dll.MustFindProc("FPDF_GetLastError").Call()
		if code == 4 || code == 5 { // FPDF_ERR_PASSWORD or FPDF_ERR_SECURITY
			return 12
		}
		return 13
	}
	defer dll.MustFindProc("FPDF_CloseDocument").Call(doc)
	count, _, _ := dll.MustFindProc("FPDF_GetPageCount").Call(doc)
	if count == 0 || count > math.MaxInt32 {
		return 13
	}
	if len(args) == 1 {
		fmt.Fprintln(out, count)
		return 0
	}
	if mode == "--thumbs" {
		pages := make([]int, 0, maxThumbs)
		for i := 1; i < len(args); i += 2 {
			page, err := strconv.Atoi(args[i])
			if err != nil || page < 1 || page > int(count) || !validOutput(args[0], args[i+1]) {
				return 2
			}
			pages = append(pages, page)
		}
		for i, page := range pages {
			// Keep each result in its slot, even if an individual page is damaged.
			if err := render(dll, doc, uintptr(page-1), 160, args[2*i+2], out); err != nil {
				fmt.Fprintln(out, 0, 0)
			}
		}
		return 0
	}
	edge, output := 1800, args[2]
	if mode == "--open" {
		page = min(page, int(count))
		fmt.Fprint(out, count, " ", page, " ")
	} else {
		page, err = strconv.Atoi(args[1])
		if err != nil || page < 1 || page > int(count) {
			return 2
		}
		edge, err = strconv.Atoi(args[2])
		output = args[3]
		if err != nil || edge < 1 || edge > 1800 || !validOutput(args[0], output) {
			return 2
		}
	}
	if err := render(dll, doc, uintptr(page-1), edge, output, out); err != nil {
		return 14
	}
	return 0
}

func main() {
	runtime.LockOSThread() // All calls into PDFium run on the same OS thread.
	var e engine
	args := os.Args[1:]
	var code int
	if len(args) > 0 && args[0] == "--serve" {
		code = e.serve(args[1:])
	} else {
		code = e.run(args, os.Stdout)
	}
	if e.dll != nil {
		e.dll.MustFindProc("FPDF_DestroyLibrary").Call()
		e.dll.Release()
	}
	os.Exit(code)
}
