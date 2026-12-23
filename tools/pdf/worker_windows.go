// The editor has no streaming stdin. Exchange numbered requests in a private
// directory under its existing preview root. Do not listen on a network port.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime/debug"
	"strconv"
	"strings"
	"time"
)

const idleTimeout = 30 * time.Second
const maxRequest = 64 << 10

var workerName = regexp.MustCompile("^worker\\.[0-9]{13}-[a-z0-9]+$")
var previewName = regexp.MustCompile("^preview\\.[0-9]{13}-[a-z0-9]+$")
var imageName = regexp.MustCompile("^page--?[0-9]+-[0-9]+\\.png$")

func validOriginal(path string, guest bool) bool {
	if strings.HasPrefix(path, "/") {
		return guest && !strings.ContainsRune(path, 0) && strings.HasSuffix(strings.ToLower(path), ".pdf")
	}
	return filepath.IsAbs(path) && strings.EqualFold(filepath.Ext(path), ".pdf")
}

// Only version checks and staging accept an original. PDFium always opens the
// fixed filename in a sibling preview directory. Never accept arbitrary CLI
// commands, output directories, or links in place of a staged file.
func validRequest(root string, args []string, guest bool) bool {
	if len(args) < 2 || len(args) > 2+2*maxThumbs {
		return false
	}
	var source string
	switch args[0] {
	case "--snapshot":
		if len(args) > 3 || !validOriginal(args[1], guest) {
			return false
		}
		if len(args) == 2 {
			return true
		}
		source = args[2]
	case "--open":
		if (len(args) != 4 && len(args) != 5) || args[3] != args[1]+".png" {
			return false
		}
		source = args[1]
		if len(args) == 5 && !validOriginal(args[4], guest) {
			return false
		}
	case "--thumbs":
		if len(args) < 4 || len(args)%2 != 0 {
			return false
		}
		source = args[1]
		for i := 3; i < len(args); i += 2 {
			if !imageName.MatchString(filepath.Base(args[i])) || !validOutput(source, args[i]) {
				return false
			}
		}
	default:
		if len(args) != 4 || !imageName.MatchString(filepath.Base(args[3])) || !validOutput(args[0], args[3]) {
			return false
		}
		source = args[0]
	}
	dir := filepath.Dir(source)
	if filepath.Dir(dir) != root || !previewName.MatchString(filepath.Base(dir)) ||
		source != filepath.Join(dir, "file.pdf") {
		return false
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return false
	}
	if args[0] == "--snapshot" || (args[0] == "--open" && len(args) == 5) {
		return true
	}
	info, err = os.Lstat(source)
	return err == nil && info.Mode().IsRegular()
}

type reply struct {
	Code   int    `json:"code"`
	Stdout string `json:"stdout"`
	Tool   string `json:"tool,omitempty"`
	Guest  bool   `json:"guest,omitempty"`
}

// The launching WSL shell owns the Linux names and runs the same stat/copy
// checks as on first open. Send two NUL-terminated paths, never shell text.
func (e *engine) snapshot(args []string, out io.Writer) int {
	if e.guest == nil || !strings.HasPrefix(args[0], "/") {
		return nativeSnapshot(args, out)
	}
	dest := ""
	if len(args) == 2 {
		dest = args[1]
	}
	if _, err := fmt.Fprintf(os.Stdout, "%s\x00%s\x00", args[0], dest); err != nil {
		return 10
	}
	line, err := e.guest.ReadString('\n')
	if err != nil {
		return 10
	}
	status, key, ok := strings.Cut(strings.TrimSpace(line), " ")
	switch status {
	case "0":
		if ok {
			fmt.Fprintln(out, key)
			return 0
		}
	case "17", "19", "20":
		code, _ := strconv.Atoi(status)
		return code
	}
	return 10
}

func readRequest(root *os.Root, name string) ([]byte, error) {
	f, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, maxRequest+1))
}

// --serve channel [initial-wsl-stamp verified-wsl-path [--wsl]]
// The first WSL request can stage and verify in the same launch. The caller
// sends another request only after consuming the previous reply.
func (e *engine) serve(args []string) int {
	if len(args) == 4 && args[3] == "--wsl" {
		e.guest = bufio.NewReader(os.Stdin)
	} else if len(args) != 1 && len(args) != 3 {
		return 2
	}
	dir := filepath.Clean(args[0])
	parent := filepath.Dir(dir)
	if !filepath.IsAbs(dir) || filepath.Base(parent) != "file-editor-preview" || !workerName.MatchString(filepath.Base(dir)) {
		return 2
	}
	channel, err := os.OpenRoot(dir)
	if err != nil {
		return 10
	}
	defer channel.Close()
	for id := 1; ; id++ {
		name := strconv.Itoa(id)
		start := time.Now()
		var data []byte
		for {
			if time.Since(start) >= idleTimeout {
				return 0
			}
			if _, err := channel.Stat("stop"); err == nil {
				return 0
			}
			data, err = readRequest(channel, name+".req")
			if err != nil && !os.IsNotExist(err) {
				return 10
			}
			if len(data) > maxRequest {
				return 2
			}
			if len(data) > 0 && data[len(data)-1] == '\n' {
				break
			}
			// Back off between bursts without delaying the next visible tile.
			delay := 5 * time.Millisecond
			if time.Since(start) > 250*time.Millisecond {
				delay = 50 * time.Millisecond
			}
			time.Sleep(delay)
		}
		var request []string
		result := reply{Code: 2}
		if json.Unmarshal(data, &request) == nil && validRequest(parent, request, e.guest != nil) {
			// Never keep a document handle, page bitmap or PDFium document
			// cache alive across calls. A stuck native render is bounded too.
			timer := time.AfterFunc(18*time.Second, func() { os.Exit(14) })
			var out bytes.Buffer
			result.Code = e.run(request, &out)
			timer.Stop()
			result.Stdout = out.String()
			if request[0] != "--snapshot" {
				debug.FreeOSMemory()
			}
		}
		if id == 1 && len(args) >= 3 {
			result.Stdout = args[1] + "\n" + result.Stdout
			result.Tool = args[2]
			result.Guest = e.guest != nil
		}
		packet, err := json.Marshal(result)
		if err != nil || channel.WriteFile(name+".tmp", packet, 0600) != nil ||
			channel.Rename(name+".tmp", name+".json") != nil {
			return 10
		}
	}
}
