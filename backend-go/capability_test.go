package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

const testControlToken = "test-control-token"

type capabilityTestEnv struct {
	svc *service
}

func newCapabilityTestEnv(t *testing.T) *capabilityTestEnv {
	t.Helper()
	t.Setenv("FW_APP_DATA_DIR", t.TempDir())
	svc, err := newService()
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.ensureReady(); err != nil {
		t.Fatal(err)
	}
	return &capabilityTestEnv{svc: svc}
}

func (e *capabilityTestEnv) configureAI(t *testing.T, baseURL string, timeoutSeconds int) {
	t.Helper()
	data, err := e.svc.readData()
	if err != nil {
		t.Fatal(err)
	}
	data.Settings.Providers[0].BaseURL = baseURL + "/v1"
	data.Settings.Providers[0].APIKey = "key"
	data.Settings.Timeouts = TimeoutSettings{ModelRequestTimeoutSeconds: timeoutSeconds}
	data.Spaces[0].DefaultModelByProvider[data.Settings.Providers[0].ID] = "m"
	if _, err := e.svc.saveData(data); err != nil {
		t.Fatal(err)
	}
}

func (e *capabilityTestEnv) invokePayload(t *testing.T) map[string]any {
	t.Helper()
	data, err := e.svc.readData()
	if err != nil {
		t.Fatal(err)
	}
	return map[string]any{
		"action":       controlActionInvokeCapability,
		"capabilityId": capabilityAskOnce,
		"input":        "hello",
		"config": map[string]any{
			"spaceId":    data.Spaces[0].ID,
			"templateId": data.Spaces[0].Templates[0].ID,
		},
	}
}

func postControl(
	t *testing.T,
	svc *service,
	ctx context.Context,
	payload map[string]any,
	headers map[string]string,
) (*httptest.ResponseRecorder, time.Duration) {
	t.Helper()
	body, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/control", bytes.NewReader(body)).WithContext(ctx)
	request.Header.Set("X-FW-Control-Token", testControlToken)
	for key, value := range headers {
		request.Header.Set(key, value)
	}
	recorder := httptest.NewRecorder()
	server := &rpcServer{svc: svc, token: testControlToken}
	started := time.Now()
	server.handleControl(recorder, request)
	return recorder, time.Since(started)
}

func controlErrorMessage(t *testing.T, recorder *httptest.ResponseRecorder) string {
	t.Helper()
	var body struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatalf("control response is not JSON: %v (%s)", err, recorder.Body.String())
	}
	return body.Error
}

func TestInvokeCapabilityHonorsForwardTimeoutBudget(t *testing.T) {
	env := newCapabilityTestEnv(t)
	requestSeen := make(chan struct{}, 1)
	aiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 读空请求体后 net/http 才会启动后台读，从而及时感知客户端断连/取消。
		_, _ = io.Copy(io.Discard, r.Body)
		select {
		case requestSeen <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
		case <-time.After(3 * time.Second):
		}
	}))
	defer aiServer.Close()
	env.configureAI(t, aiServer.URL, 30)

	recorder, elapsed := postControl(
		t,
		env.svc,
		context.Background(),
		env.invokePayload(t),
		map[string]string{forwardTimeoutHeader: "200"},
	)

	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d: %s", recorder.Code, recorder.Body.String())
	}
	if message := controlErrorMessage(t, recorder); !strings.Contains(message, "上游超时预算") {
		t.Fatalf("expected upstream budget error, got %q", message)
	}
	if elapsed < 150*time.Millisecond || elapsed > time.Second {
		t.Fatalf("forward timeout budget was not applied promptly: %v", elapsed)
	}
	select {
	case <-requestSeen:
	default:
		t.Fatal("expected mock AI service to receive the request")
	}
}

func TestHandleControlRejectsInvalidForwardTimeout(t *testing.T) {
	env := newCapabilityTestEnv(t)
	for _, value := range []string{"0", "abc", "-5", "999999999999999999999"} {
		recorder, _ := postControl(
			t,
			env.svc,
			context.Background(),
			env.invokePayload(t),
			map[string]string{forwardTimeoutHeader: value},
		)
		if recorder.Code != http.StatusBadRequest {
			t.Fatalf("X-FW-Timeout-Ms=%q: expected 400, got %d: %s", value, recorder.Code, recorder.Body.String())
		}
		if message := controlErrorMessage(t, recorder); !strings.Contains(message, "必须是正整数毫秒") {
			t.Fatalf("X-FW-Timeout-Ms=%q: unexpected error %q", value, message)
		}
	}
}

func TestClientDisconnectCancelsInvokeWithoutHistory(t *testing.T) {
	env := newCapabilityTestEnv(t)
	requestStarted := make(chan struct{})
	observedCancellation := make(chan time.Time, 1)
	var startedOnce sync.Once
	aiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 读空请求体后 net/http 才会启动后台读，从而及时感知客户端断连/取消。
		_, _ = io.Copy(io.Discard, r.Body)
		startedOnce.Do(func() { close(requestStarted) })
		select {
		case <-r.Context().Done():
			observedCancellation <- time.Now()
		case <-time.After(3 * time.Second):
		}
	}))
	defer aiServer.Close()
	env.configureAI(t, aiServer.URL, 30)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	cancelIssued := make(chan time.Time, 1)
	go func() {
		select {
		case <-requestStarted:
			time.Sleep(150 * time.Millisecond)
			cancelIssued <- time.Now()
			cancel()
		case <-time.After(2 * time.Second):
		}
	}()

	recorder, _ := postControl(t, env.svc, ctx, env.invokePayload(t), nil)
	_ = recorder

	var issuedAt time.Time
	select {
	case issuedAt = <-cancelIssued:
	case <-time.After(time.Second):
		t.Fatal("test cancellation was not issued")
	}
	select {
	case observedAt := <-observedCancellation:
		if elapsed := observedAt.Sub(issuedAt); elapsed > 500*time.Millisecond {
			t.Fatalf("mock AI service observed cancellation too late: %v", elapsed)
		}
	case <-time.After(500 * time.Millisecond):
		t.Fatal("mock AI service did not observe cancellation within 500ms")
	}

	history, err := env.svc.readHistoryRaw()
	if err != nil {
		t.Fatal(err)
	}
	if len(history.Items) != 0 {
		t.Fatalf("canceled invocation must not be recorded in history: %#v", history.Items)
	}
}
