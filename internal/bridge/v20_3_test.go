package bridge

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/PatrickFanella/super-productivity-mcp/internal/domain"
)

// placementServer answers PATCH /tasks/:id as v20.3.2 does, or, with old set,
// as earlier versions do: they ignore isBacklog and priority and answer 200.
type placementServer struct {
	mu     sync.Mutex
	old    bool
	refuse string // error message for a backlog move
	bodies []map[string]any
}

func (s *placementServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	task := map[string]any{"id": "fx-created-1"}
	fail := func(status int, msg string) {
		w.WriteHeader(status)
		_, _ = io.WriteString(w, `{"ok":false,"error":{"code":"INVALID_INPUT","message":"`+msg+`"}}`)
	}
	if r.Method == http.MethodPatch {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		s.bodies = append(s.bodies, body)
		if v, ok := body["isBacklog"]; ok && !s.old {
			if _, isBool := v.(bool); !isBool {
				fail(400, "isBacklog must be a boolean")
				return
			}
			if s.refuse != "" {
				fail(400, s.refuse)
				return
			}
		}
	}
	b, _ := json.Marshal(map[string]any{"ok": true, "data": task})
	_, _ = w.Write(b)
}

func newPlacementRouter(t *testing.T, s *placementServer) (*createPlugin, *Router) {
	t.Helper()
	srv := httptest.NewServer(s)
	t.Cleanup(srv.Close)
	p := &createPlugin{today: "2026-11-10"}
	return p, NewWith(restClient(t, srv.URL), func() (domain.Bridge, error) { return p, nil })
}

var probe = map[string]any{"isBacklog": "probe"}

func TestBacklogAndPriorityUpdateThroughREST(t *testing.T) {
	s := &placementServer{}
	_, r := newPlacementRouter(t, s)
	resp, err := call(r, "task.update", map[string]any{"taskId": "fx-created-1", "isBacklog": false, "priority": "high"})
	if err != nil {
		t.Fatal(err)
	}
	want := []map[string]any{probe, {"isBacklog": false, "priority": float64(3)}}
	if !reflect.DeepEqual(s.bodies, want) || resp.Result["isBacklog"] != false {
		t.Fatalf("bodies %#v result %#v", s.bodies, resp.Result)
	}
}

func TestOlderAppsAreNotToldToPlaceTasks(t *testing.T) {
	for _, payload := range []map[string]any{
		{"isBacklog": true, "title": "Changed"},
		{"deadlineDay": "2026-11-12", "priority": "low"},
	} {
		s := &placementServer{old: true}
		_, r := newPlacementRouter(t, s)
		payload["taskId"] = "fx-created-1"
		_, err := call(r, "task.update", payload)
		if got := code(t, err); got != "UNSUPPORTED_FIELD" {
			t.Errorf("%v: code = %s", payload, got)
		}
		if !reflect.DeepEqual(s.bodies, []map[string]any{probe}) {
			t.Errorf("%v: a real update was sent: %#v", payload, s.bodies)
		}
	}
}

func TestPriorityAloneStaysOnThePluginAndBadValuesSendNothing(t *testing.T) {
	if needsRESTUpdate(map[string]any{"taskId": "x", "priority": "low"}) {
		t.Fatal("a priority-only update must not need REST")
	}
	for _, payload := range []map[string]any{
		{"taskId": "x", "isBacklog": "yes"},
		{"taskId": "x", "isBacklog": true, "priority": "urgent"},
		{"taskId": "x", "isBacklog": true, "priority": float64(2)},
	} {
		s := &placementServer{}
		_, r := newPlacementRouter(t, s)
		_, err := call(r, "task.update", payload)
		if got := code(t, err); got != "INVALID_REQUEST" || len(s.bodies) != 0 {
			t.Errorf("%v: code = %s, sent %#v", payload, got, s.bodies)
		}
	}
}

func TestCreateInBacklog(t *testing.T) {
	create := map[string]any{"title": "Fixture", "isBacklog": true}
	s := &placementServer{}
	p, r := newPlacementRouter(t, s)
	resp, err := call(r, "task.create", create)
	if err != nil || resp.Result["isBacklog"] != true || resp.Result["taskId"] != "fx-created-1" {
		t.Fatalf("result %#v %v", resp.Result, err)
	}
	if len(p.creates()) != 1 || p.creates()[0].Payload["isBacklog"] != nil {
		t.Fatalf("creates %#v", p.creates())
	}

	// The task exists, so a refused move keeps its id and is not an error.
	for _, s := range []*placementServer{{refuse: "The project backlog is disabled"}, {old: true}} {
		p, r := newPlacementRouter(t, s)
		resp, err := call(r, "task.create", create)
		if err != nil || resp.Result["taskId"] != "fx-created-1" || len(p.creates()) != 1 {
			t.Fatalf("result %#v %v", resp.Result, err)
		}
		if be, _ := resp.Result["backlogError"].(map[string]any); be["code"] == nil || resp.Result["isBacklog"] != nil {
			t.Fatalf("result %#v", resp.Result)
		}
	}

	// Nothing is created without REST, for a subtask, or with a bad value.
	p = &createPlugin{}
	noREST := NewWith(nil, func() (domain.Bridge, error) { return p, nil })
	for payloadCode, payload := range map[string]map[string]any{
		"UNSUPPORTED_ACTION": create,
		"INVALID_REQUEST":    {"title": "Fixture", "isBacklog": true, "parentId": "x"},
	} {
		if _, err := call(noREST, "task.create", payload); code(t, err) != payloadCode {
			t.Errorf("%v: %v", payload, err)
		}
	}
	if len(p.calls) != 0 {
		t.Fatalf("plugin called: %#v", p.calls)
	}
	// isBacklog:false is the default and needs nothing.
	if _, err := call(noREST, "task.create", map[string]any{"title": "Fixture", "isBacklog": false}); err != nil || p.calls[0].Payload["isBacklog"] != nil {
		t.Fatalf("%v %#v", err, p.calls)
	}
}

func TestRecurrenceWithoutRESTUsesOfficialPluginMethods(t *testing.T) {
	plugin := &fakePlugin{result: map[string]any{"repeatCfg": map[string]any{"quickSetting": "WEEKLY_CURRENT_WEEKDAY"}}}
	r := NewWith(nil, func() (domain.Bridge, error) { return plugin, nil })
	if _, err := call(r, "task.setRecurrence", map[string]any{"task_id": "x", "recurrence": map[string]any{"repeatCycle": "DAILY", "repeatUntilDay": "2026-12-31"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := call(r, "task.updateRecurrence", map[string]any{"taskId": "x", "changes": map[string]any{"startDate": "2026-12-20"}}); err != nil {
		t.Fatal(err)
	}
	want := []domain.Request{
		{Action: "task.setRecurrence", Payload: map[string]any{"taskId": "x", "schedule": map[string]any{"quickSetting": "DAILY", "repeatUntilDay": "2026-12-31"}}},
		{Action: "task.getRecurrence", Payload: map[string]any{"taskId": "x"}},
		{Action: "task.updateRecurrence", Payload: map[string]any{"taskId": "x", "schedule": map[string]any{"quickSetting": "WEEKLY_CURRENT_WEEKDAY", "startDate": "2026-12-20"}}},
	}
	if !reflect.DeepEqual(plugin.calls, want) {
		t.Fatalf("calls %#v", plugin.calls)
	}
}

func TestSwitchingCompletionRepeatsOff(t *testing.T) {
	s, r := newRepeatServer(t)
	for task, preset := range map[string]string{"fx-recurring": "CUSTOM", "fx-daily": "DAILY"} {
		if _, err := call(r, "task.updateRecurrence", map[string]any{"taskId": task, "changes": map[string]any{"repeatFromCompletionDate": false}}); err != nil {
			t.Fatal(err)
		}
		if want := map[string]any{"repeatFromCompletionDate": false, "quickSetting": preset}; !reflect.DeepEqual(lastBody(s), want) {
			t.Fatalf("%s: body %#v", task, lastBody(s))
		}
	}
	// Ending a repeat does not touch its schedule, so no preset is needed.
	if _, err := call(r, "task.updateRecurrence", map[string]any{"taskId": "fx-daily", "changes": map[string]any{"repeatUntilDay": nil}}); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(lastBody(s), map[string]any{"repeatUntilDay": nil}) {
		t.Fatalf("body %#v", lastBody(s))
	}
}

func TestStartExplainsAnIdlePauseElsewhere(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/status" {
			_, _ = io.WriteString(w, `{"ok":true,"data":{"currentTask":null,"trackingOnOtherDevice":{"taskId":"t","isPausedForIdle":true}}}`)
			return
		}
		_, _ = io.WriteString(w, `{"ok":true,"data":{"id":"x"}}`)
	}))
	t.Cleanup(srv.Close)
	_, err := call(NewWith(restClient(t, srv.URL), unavailablePlugin(t)), "task.start", map[string]any{"taskId": "x"})
	if code(t, err) != "TRACKING_ON_OTHER_DEVICE" || !strings.Contains(err.Error(), "idle") {
		t.Fatalf("err %v", err)
	}
}
