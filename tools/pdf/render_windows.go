// Loopy's short-lived Windows PDF renderer. Use a separate process for each
// operation so closing a document never leaves a PDFium instance running.
package main

import (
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

// Native Windows only. Check a version or make a bounded, exclusive copy.
// Use the same UTC ticks as the editor's PowerShell file check.
func snapshot(args []string) int {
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
		if info.Size() > maxBytes || filepath.Base(args[1]) != "file.pdf" {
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
	fmt.Println(info.Size(), t.Unix()*10000000+int64(t.Nanosecond()/100)+621355968000000000)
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
	if _, err = io.Copy(h, f); err != nil || fmt.Sprintf("%x", h.Sum(nil)) != dllHash {
		return nil, fmt.Errorf("PDFium integrity check failed")
	}
	return syscall.LoadDLL(path)
}

func render(dll *syscall.DLL, doc, index uintptr, edge int, output string) error {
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
	err = encoder.Encode(f, frame)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		os.Remove(output)
		return err
	}
	fmt.Println(width, height)
	return nil
}

// loopy-pdf.exe --snapshot input.pdf [staged.pdf]
// loopy-pdf.exe staged.pdf [one-based-page long-edge output.png]
// Stdout carries only metadata, never image bytes.
func run(args []string) int {
	if (len(args) == 2 || len(args) == 3) && args[0] == "--snapshot" {
		return snapshot(args[1:])
	}
	if len(args) != 1 && len(args) != 4 {
		return 2
	}
	info, err := os.Stat(args[0])
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxBytes {
		return 10
	}
	dll, err := loadLibrary()
	if err != nil {
		return 11
	}
	defer dll.Release()
	dll.MustFindProc("FPDF_InitLibrary").Call()
	defer dll.MustFindProc("FPDF_DestroyLibrary").Call()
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
		fmt.Println(count)
		return 0
	}
	page, err := strconv.Atoi(args[1])
	edge, sizeErr := strconv.Atoi(args[2])
	if err != nil || page < 1 || page > int(count) || sizeErr != nil || edge < 1 || edge > 1800 ||
		filepath.Dir(args[0]) != filepath.Dir(args[3]) || filepath.Ext(args[3]) != ".png" {
		return 2
	}
	if err := render(dll, doc, uintptr(page-1), edge, args[3]); err != nil {
		return 14
	}
	return 0
}

func main() {
	runtime.LockOSThread() // All calls into PDFium run on the same OS thread.
	os.Exit(run(os.Args[1:]))
}
