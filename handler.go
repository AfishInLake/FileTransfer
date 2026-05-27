package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

type FileInfo struct {
	Name    string    `json:"name"`
	Size    int64     `json:"size"`
	ModTime time.Time `json:"modTime"`
	From    string    `json:"from,omitempty"`
}

// ---- Device Registry ----

type Device struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	ch       chan any
	lastSeen time.Time
}

type InboxItem struct {
	ID       string
	Name     string
	Size     int64
	From     string
	FromName string
	Data     []byte
	Expires  time.Time
}

type Handler struct {
	mu          sync.RWMutex
	uploadDir   string
	devices     map[string]*Device
	inbox       map[string]*InboxItem
	inboxExpire time.Duration
}

func NewHandler(uploadDir string) *Handler {
	h := &Handler{
		uploadDir:   uploadDir,
		devices:     make(map[string]*Device),
		inbox:       make(map[string]*InboxItem),
		inboxExpire: 5 * time.Minute,
	}
	go h.reapInbox()
	return h
}

func (h *Handler) reapInbox() {
	for {
		time.Sleep(30 * time.Second)
		h.mu.Lock()
		now := time.Now()
		for id, item := range h.inbox {
			if now.After(item.Expires) {
				delete(h.inbox, id)
			}
		}
		h.mu.Unlock()
	}
}

func genID() string {
	b := make([]byte, 4)
	rand.Read(b)
	return hex.EncodeToString(b)
}

func deviceName(ip string) string {
	if ip == "" {
		return "未知设备"
	}
	return ip
}

// ---- SSE ----

func (h *Handler) sseEvents(w http.ResponseWriter, r *http.Request) {
	deviceID := r.URL.Query().Get("device")
	name := r.URL.Query().Get("name")
	clientIP := r.RemoteAddr
	if fwd := r.Header.Get("X-Forwarded-For"); fwd != "" {
		clientIP = strings.Split(fwd, ",")[0]
	}
	if i := strings.LastIndex(clientIP, ":"); i != -1 {
		clientIP = clientIP[:i]
	}

	if deviceID == "" {
		http.Error(w, "missing device id", http.StatusBadRequest)
		return
	}
	if name == "" {
		name = deviceName(clientIP)
	}

	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming not supported", http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")

	ch := make(chan any, 16)
	d := &Device{ID: deviceID, Name: name, ch: ch, lastSeen: time.Now()}

	h.mu.Lock()
	if old, exists := h.devices[deviceID]; exists {
		close(old.ch)
	}
	h.devices[deviceID] = d
	h.broadcastDeviceListLocked()
	h.mu.Unlock()

	defer func() {
		h.mu.Lock()
		if h.devices[deviceID] == d {
			delete(h.devices, deviceID)
			h.broadcastDeviceListLocked()
		}
		h.mu.Unlock()
	}()

	fmt.Fprintf(w, "event: connected\ndata: {\"deviceId\":\"%s\"}\n\n", deviceID)
	flusher.Flush()

	notify := r.Context().Done()
	for {
		select {
		case <-notify:
			return
		case msg := <-ch:
			data, _ := json.Marshal(msg)
			fmt.Fprintf(w, "data: %s\n\n", data)
			flusher.Flush()
		}
	}
}

func (h *Handler) broadcastDeviceListLocked() {
	devices := make([]map[string]string, 0)
	for _, d := range h.devices {
		devices = append(devices, map[string]string{"id": d.ID, "name": d.Name})
	}
	for _, d := range h.devices {
		select {
		case d.ch <- map[string]any{"type": "devices", "devices": devices}:
		default:
		}
	}
}

// ---- Device API ----

func (h *Handler) listDevices(w http.ResponseWriter, r *http.Request) {
	h.mu.RLock()
	defer h.mu.RUnlock()

	devices := make([]map[string]string, 0)
	for _, d := range h.devices {
		devices = append(devices, map[string]string{"id": d.ID, "name": d.Name})
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	json.NewEncoder(w).Encode(devices)
}

func (h *Handler) setName(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Device string `json:"device"`
		Name   string `json:"name"`
	}
	if json.NewDecoder(r.Body).Decode(&body) != nil || body.Device == "" || body.Name == "" {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}

	h.mu.Lock()
	defer h.mu.Unlock()

	if d, ok := h.devices[body.Device]; ok {
		d.Name = body.Name
		h.broadcastDeviceListLocked()
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	json.NewEncoder(w).Encode(map[string]bool{"ok": true})
}

// ---- Direct Send ----

func (h *Handler) sendFile(w http.ResponseWriter, r *http.Request) {
	targetID := r.URL.Query().Get("target")
	if targetID == "" {
		http.Error(w, "missing target", http.StatusBadRequest)
		return
	}
	fromID := r.URL.Query().Get("from")
	fromName := r.URL.Query().Get("fromName")

	r.Body = http.MaxBytesReader(w, r.Body, 500<<20)
	if err := r.ParseMultipartForm(64 << 20); err != nil {
		http.Error(w, "文件过大", http.StatusRequestEntityTooLarge)
		return
	}

	fileHeaders := r.MultipartForm.File["files"]
	if len(fileHeaders) == 0 {
		fileHeaders = r.MultipartForm.File["file"]
	}
	if len(fileHeaders) == 0 {
		http.Error(w, "未选择文件", http.StatusBadRequest)
		return
	}

	h.mu.RLock()
	target, ok := h.devices[targetID]
	h.mu.RUnlock()

	if !ok {
		http.Error(w, "目标设备不在线", http.StatusNotFound)
		return
	}

	type result struct {
		ID   string `json:"id"`
		Name string `json:"name"`
		Size int64  `json:"size"`
	}

	results := make([]result, 0)

	for _, fh := range fileHeaders {
		name := filepath.Base(fh.Filename)
		if name == "." || name == ".." || name == "" || strings.Contains(name, "/") || strings.Contains(name, "\\") {
			continue
		}

		src, err := fh.Open()
		if err != nil {
			continue
		}

		data, err := io.ReadAll(src)
		src.Close()
		if err != nil {
			continue
		}

		inboxID := genID()
		h.mu.Lock()
		h.inbox[inboxID] = &InboxItem{
			ID:       inboxID,
			Name:     name,
			Size:     int64(len(data)),
			From:     fromID,
			FromName: fromName,
			Data:     data,
			Expires:  time.Now().Add(h.inboxExpire),
		}
		h.mu.Unlock()

		select {
		case target.ch <- map[string]any{
			"type":     "incoming",
			"id":       inboxID,
			"name":     name,
			"size":     len(data),
			"from":     fromID,
			"fromName": fromName,
		}:
			results = append(results, result{ID: inboxID, Name: name, Size: int64(len(data))})
		default:
		}
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"ok":      true,
		"results": results,
	})
}

func (h *Handler) serveInbox(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimPrefix(r.URL.Path, "/api/inbox/")
	if id == "" {
		http.Error(w, "missing id", http.StatusBadRequest)
		return
	}

	h.mu.Lock()
	item, ok := h.inbox[id]
	if ok {
		delete(h.inbox, id)
	}
	h.mu.Unlock()

	if !ok {
		http.Error(w, "文件已过期或不存在", http.StatusNotFound)
		return
	}

	w.Header().Set("Content-Disposition", "attachment; filename=\""+item.Name+"\"")
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", fmt.Sprintf("%d", len(item.Data)))
	w.Write(item.Data)
}

// ---- Shared Upload / Download ----

func (h *Handler) listFiles(w http.ResponseWriter, r *http.Request) {
	h.mu.RLock()
	defer h.mu.RUnlock()

	entries, err := os.ReadDir(h.uploadDir)
	if err != nil {
		http.Error(w, "read dir error", http.StatusInternalServerError)
		return
	}

	files := make([]FileInfo, 0)
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		files = append(files, FileInfo{
			Name:    info.Name(),
			Size:    info.Size(),
			ModTime: info.ModTime(),
		})
	}

	sort.Slice(files, func(i, j int) bool {
		return files[i].ModTime.After(files[j].ModTime)
	})

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	json.NewEncoder(w).Encode(files)
}

func (h *Handler) uploadFile(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	defer h.mu.Unlock()

	r.Body = http.MaxBytesReader(w, r.Body, 500<<20)
	if err := r.ParseMultipartForm(64 << 20); err != nil {
		http.Error(w, "文件过大", http.StatusRequestEntityTooLarge)
		return
	}

	fileHeaders := r.MultipartForm.File["files"]
	if len(fileHeaders) == 0 {
		fileHeaders = r.MultipartForm.File["file"]
	}
	if len(fileHeaders) == 0 {
		http.Error(w, "未选择文件", http.StatusBadRequest)
		return
	}

	uploaded := make([]string, 0)
	for _, fh := range fileHeaders {
		name := filepath.Base(fh.Filename)
		if name == "." || name == ".." || name == "" || strings.Contains(name, "/") || strings.Contains(name, "\\") {
			continue
		}

		src, err := fh.Open()
		if err != nil {
			continue
		}

		dst, err := os.Create(filepath.Join(h.uploadDir, name))
		if err != nil {
			src.Close()
			continue
		}

		io.Copy(dst, src)
		dst.Close()
		src.Close()

		uploaded = append(uploaded, name)
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"ok":    true,
		"files": uploaded,
	})
}

func (h *Handler) downloadFile(w http.ResponseWriter, r *http.Request) {
	h.mu.RLock()
	defer h.mu.RUnlock()

	prefix := "/api/download/"
	name := r.URL.Path[len(prefix):]
	name = filepath.Base(name)
	if name == "." || name == ".." || name == "" {
		http.Error(w, "无效的文件名", http.StatusBadRequest)
		return
	}

	filePath := filepath.Join(h.uploadDir, name)
	if _, err := os.Stat(filePath); os.IsNotExist(err) {
		http.Error(w, "文件不存在", http.StatusNotFound)
		return
	}

	w.Header().Set("Content-Disposition", "attachment; filename=\""+name+"\"")
	http.ServeFile(w, r, filePath)
}
