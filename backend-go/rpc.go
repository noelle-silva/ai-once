package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	controlActionInvokeCapability       = "invokeCapability"
	controlActionQueryCapabilityOptions = "queryCapabilityOptions"
	forwardTimeoutHeader                = "X-FW-Timeout-Ms"
)

type rpcServer struct {
	svc   *service
	token string
}
type rpcRequest struct {
	ID     string          `json:"id"`
	Type   string          `json:"type"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}
type rpcResponse struct {
	ID     string    `json:"id"`
	Type   string    `json:"type"`
	OK     bool      `json:"ok"`
	Result any       `json:"result,omitempty"`
	Error  *rpcError `json:"error,omitempty"`
}
type rpcError struct {
	Message string `json:"message"`
}
type controlRequestBody struct {
	Action       string          `json:"action"`
	CapabilityID string          `json:"capabilityId"`
	Input        *string         `json:"input"`
	OptionSource string          `json:"optionSource"`
	Config       json.RawMessage `json:"config"`
}

func startRPC(svc *service) error {
	token := strings.TrimSpace(os.Getenv("FW_APP_SESSION_TOKEN"))
	if token == "" {
		token = "dev"
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	server := &rpcServer{svc: svc, token: token}
	mux := http.NewServeMux()
	mux.HandleFunc("/", server.handleWS)
	mux.HandleFunc("/control", server.handleControl)
	go func() { _ = http.Serve(ln, mux) }()
	fmt.Printf("{\"type\":\"ready\",\"ipc\":{\"url\":\"ws://%s\"}}\n", ln.Addr().String())
	select {}
}

func (s *rpcServer) handleWS(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Get("token") != s.token {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	c, err := (&websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}).Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer func() { _ = c.Close() }()
	connCtx, cancelConn := context.WithCancel(r.Context())
	defer cancelConn()
	var writeMu sync.Mutex
	var requestsMu sync.Mutex
	cancellations := map[string]context.CancelFunc{}
	defer func() {
		requestsMu.Lock()
		defer requestsMu.Unlock()
		for _, cancel := range cancellations {
			cancel()
		}
	}()
	writeResponse := func(res rpcResponse) bool {
		writeMu.Lock()
		defer writeMu.Unlock()
		return c.WriteJSON(res) == nil
	}
	cancelRequest := func(id string) {
		requestsMu.Lock()
		cancel := cancellations[id]
		requestsMu.Unlock()
		if cancel != nil {
			cancel()
		}
	}
	forgetRequest := func(id string) {
		requestsMu.Lock()
		delete(cancellations, id)
		requestsMu.Unlock()
	}
	for {
		var req rpcRequest
		if err := c.ReadJSON(&req); err != nil {
			return
		}
		if req.Type == "cancel" {
			cancelRequest(req.ID)
			continue
		}
		if req.Type != "request" || req.ID == "" {
			continue
		}
		reqCtx, cancel := context.WithCancel(connCtx)
		requestsMu.Lock()
		if _, exists := cancellations[req.ID]; exists {
			requestsMu.Unlock()
			cancel()
			continue
		}
		cancellations[req.ID] = cancel
		requestsMu.Unlock()
		go func(req rpcRequest) {
			defer forgetRequest(req.ID)
			defer cancel()
			result, err := s.dispatch(reqCtx, req.Method, req.Params)
			res := rpcResponse{ID: req.ID, Type: "response", OK: err == nil, Result: result}
			if err != nil {
				if errors.Is(err, context.Canceled) {
					err = errors.New("请求已取消")
				}
				res.Error = &rpcError{Message: err.Error()}
			}
			_ = writeResponse(res)
		}(req)
	}
}

func (s *rpcServer) dispatch(ctx context.Context, method string, params json.RawMessage) (any, error) {
	s.svc.mu.Lock()
	defer s.svc.mu.Unlock()
	if err := s.svc.ensureReady(); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	switch method {
	case "aiOnce.data.get":
		return s.svc.readData()
	case "aiOnce.data.save":
		var data AppData
		if err := json.Unmarshal(params, &data); err != nil {
			return nil, err
		}
		return s.svc.saveData(data)
	case "aiOnce.models.refresh":
		var p struct {
			ProviderID string `json:"providerId"`
		}
		_ = json.Unmarshal(params, &p)
		return s.svc.refreshModels(ctx, p.ProviderID)
	case "aiOnce.ask":
		var req AskRequest
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, err
		}
		return s.svc.ask(ctx, req)
	case "aiOnce.history.list":
		return s.svc.readHistory()
	case "aiOnce.history.entry":
		var p struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(params, &p); err != nil {
			return nil, err
		}
		return s.svc.readHistoryEntry(p.ID)
	case "aiOnce.health":
		return map[string]any{"ok": true, "dataDir": s.svc.dataDir, "version": dataVersion}, nil
	case "aiOnce.echo":
		var v any
		_ = json.Unmarshal(params, &v)
		return v, nil
	default:
		return nil, fmt.Errorf("未知 RPC: %s", method)
	}
}

func writeJSONResponse(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(v); err != nil {
		// 响应头与状态码已写出，无法再回写错误响应；记录到标准错误便于定位。
		fmt.Fprintf(os.Stderr, "写入 JSON 响应失败: %v\n", err)
	}
}

func writeJSONError(w http.ResponseWriter, status int, message string) {
	writeJSONResponse(w, status, map[string]any{"error": message})
}

func (s *rpcServer) authorizeControlRequest(w http.ResponseWriter, r *http.Request) bool {
	if r.Header.Get("X-FW-Control-Token") != s.token {
		writeJSONError(w, http.StatusForbidden, "控制令牌无效")
		return false
	}
	return true
}

func (s *rpcServer) handleControl(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "控制入口只接受 POST")
		return
	}
	if !s.authorizeControlRequest(w, r) {
		return
	}
	forwardTimeout, hasForwardTimeout, err := parseForwardTimeout(r)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}
	var body controlRequestBody
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeJSONError(w, http.StatusBadRequest, "控制请求不是有效 JSON")
		return
	}

	requestCtx := r.Context()
	if hasForwardTimeout {
		var cancel context.CancelFunc
		requestCtx, cancel = context.WithTimeout(requestCtx, forwardTimeout)
		defer cancel()
	}

	var result any
	switch strings.TrimSpace(body.Action) {
	case controlActionInvokeCapability:
		input, inputErr := requiredControlText(body.Input, "input")
		if inputErr != nil {
			writeJSONError(w, http.StatusBadRequest, inputErr.Error())
			return
		}
		result, err = invokeCapability(requestCtx, s.svc, capabilityInvokeRequest{
			CapabilityID: body.CapabilityID,
			Input:        input,
			Config:       body.Config,
		})
	case controlActionQueryCapabilityOptions:
		result, err = queryCapabilityOptions(s.svc, capabilityQueryOptionsRequest{
			CapabilityID: body.CapabilityID,
			OptionSource: body.OptionSource,
			Config:       body.Config,
		})
	default:
		writeJSONError(w, http.StatusBadRequest, fmt.Sprintf("不支持的控制动作: %s", body.Action))
		return
	}
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSONResponse(w, http.StatusOK, result)
}

// parseForwardTimeout 解析宿主透传的超时预算；缺省时返回 hasTimeout=false，
// 由 callChatCompletion 按用户配置的 ModelRequestTimeoutSeconds 权威裁决。
func parseForwardTimeout(r *http.Request) (timeout time.Duration, hasTimeout bool, err error) {
	raw := strings.TrimSpace(r.Header.Get(forwardTimeoutHeader))
	if raw == "" {
		return 0, false, nil
	}
	ms, parseErr := strconv.ParseInt(raw, 10, 64)
	if parseErr != nil || ms <= 0 || ms > math.MaxInt64/int64(time.Millisecond) {
		return 0, false, errors.New("X-FW-Timeout-Ms 必须是正整数毫秒")
	}
	return time.Duration(ms) * time.Millisecond, true, nil
}

func requiredControlText(value *string, field string) (string, error) {
	if value == nil || strings.TrimSpace(*value) == "" {
		return "", fmt.Errorf("%s 不能为空", field)
	}
	return strings.TrimSpace(*value), nil
}
