package bridge

import (
	"context"
	"encoding/json"
	"net/http"
	"sort"
	"strings"

	"github.com/PatrickFanella/super-productivity-mcp/internal/domain"
	"github.com/PatrickFanella/super-productivity-mcp/internal/localrest"
)

// Recurrence writes go through /task-repeat-cfgs or, without Local REST, the
// plugin API's official repeat methods (v20.1). Both accept
// only restRecurrenceWritableFields. Every request is validated in full
// before anything is sent: an unsupported field fails with UNSUPPORTED_FIELD
// and is never dropped silently.

var recurrenceKeyAliases = map[string]string{
	"repeat_cycle":                 "repeatCycle",
	"repeat_every":                 "repeatEvery",
	"quick_setting":                "quickSetting",
	"start_time":                   "startTime",
	"start_date":                   "startDate",
	"is_paused":                    "isPaused",
	"wait_for_completion":          "waitForCompletion",
	"skip_overdue":                 "skipOverdue",
	"repeat_from_completion_date":  "repeatFromCompletionDate",
	"repeat_until_day":             "repeatUntilDay",
	"default_estimate":             "defaultEstimate",
	"tag_ids":                      "tagIds",
	"project_id":                   "projectId",
	"should_inherit_subtasks":      "shouldInheritSubtasks",
	"disable_auto_update_subtasks": "disableAutoUpdateSubtasks",
	"sub_task_templates":           "subTaskTemplates",
}

var weekdays = []string{"monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"}

// presetCycles is the cycle each preset quickSetting implies.
var presetCycles = map[string]string{
	"DAILY":                  "DAILY",
	"MONDAY_TO_FRIDAY":       "WEEKLY",
	"WEEKLY_CURRENT_WEEKDAY": "WEEKLY",
	"MONTHLY_CURRENT_DATE":   "MONTHLY",
	"MONTHLY_FIRST_DAY":      "MONTHLY",
	"MONTHLY_LAST_DAY":       "MONTHLY",
	"MONTHLY_NTH_WEEKDAY":    "MONTHLY",
	"YEARLY_CURRENT_DATE":    "YEARLY",
}

func invalid(msg string) error {
	return domain.TypedError{Code: "INVALID_REQUEST", Message: msg}
}

// canonicalRecurrence maps snake_case aliases to camelCase and refuses a
// field given twice with different values.
func canonicalRecurrence(in map[string]any) (map[string]any, error) {
	out := map[string]any{}
	for key, value := range in {
		name := key
		if alias, ok := recurrenceKeyAliases[key]; ok {
			name = alias
		}
		if prev, dup := out[name]; dup {
			a, _ := json.Marshal(prev)
			b, _ := json.Marshal(value)
			if string(a) != string(b) {
				return nil, invalid("recurrence field " + name + " is given twice with different values")
			}
		}
		out[name] = value
	}
	return out, nil
}

func unsupportedFields(fields map[string]any) error {
	allowed := map[string]bool{}
	for _, f := range restRecurrenceWritableFields {
		allowed[f] = true
	}
	var bad []string
	for key := range fields {
		if !allowed[key] {
			bad = append(bad, key)
		}
	}
	if len(bad) == 0 {
		return nil
	}
	sort.Strings(bad)
	return domain.TypedError{
		Code:    "UNSUPPORTED_FIELD",
		Message: "Super Productivity cannot write " + strings.Join(bad, ", ") + " on a repeat config. Nothing was changed. Writable fields: " + strings.Join(restRecurrenceWritableFields, ", ") + ".",
		Details: map[string]any{"fields": anyStrings(bad)},
	}
}

func anyStrings(in []string) []any {
	out := make([]any, len(in))
	for i, s := range in {
		out[i] = s
	}
	return out
}

// scheduleBody turns tool fields into a REST body. creating selects the
// create defaults; on update, current is the config being edited and must be
// set when fields change the schedule without naming quickSetting. The app changes a schedule as a whole and
// needs quickSetting with any schedule field; repeatCycle, repeatEvery and
// weekdays are only accepted with quickSetting CUSTOM.
func scheduleBody(fields map[string]any, current map[string]any, creating bool) (map[string]any, error) {
	if err := unsupportedFields(fields); err != nil {
		return nil, err
	}
	body := map[string]any{}
	for k, v := range fields {
		body[k] = v
	}
	if until, ok := body["repeatUntilDay"]; ok && until != nil {
		if s, isStr := until.(string); !isStr || !validDate(s) {
			return nil, invalid("repeatUntilDay must be a valid YYYY-MM-DD date, or null to remove it")
		}
	}
	fromCompletion, hasFromCompletion := body["repeatFromCompletionDate"]
	if creating {
		// Defaults: leave them out, so v20.0 accepts the request too.
		if hasFromCompletion && fromCompletion != true {
			delete(body, "repeatFromCompletionDate")
			hasFromCompletion = false
		}
		if until, ok := body["repeatUntilDay"]; ok && until == nil {
			delete(body, "repeatUntilDay")
		}
	}
	customKeys := []string{}
	for _, k := range append([]string{"repeatCycle", "repeatEvery"}, weekdays...) {
		if _, ok := body[k]; ok {
			customKeys = append(customKeys, k)
		}
	}
	if fromCompletion == true {
		customKeys = append(customKeys, "repeatFromCompletionDate")
	}
	_, hasStart := body["startDate"]
	qs, hasQS := body["quickSetting"].(string)
	if !hasQS && (creating || len(customKeys) > 0 || hasStart || hasFromCompletion) {
		switch {
		case creating:
			// The suite's long-standing default: daily every day, otherwise custom.
			cycle, _ := body["repeatCycle"].(string)
			if (cycle == "" || cycle == "DAILY") && everyIsOne(body) && !hasWeekday(body) && fromCompletion != true {
				qs = "DAILY"
			} else {
				qs = "CUSTOM"
			}
		case current == nil:
			return nil, invalid("quickSetting is required when changing the schedule")
		case len(customKeys) > 0:
			if cur, _ := current["quickSetting"].(string); cur != "CUSTOM" {
				return nil, invalid("repeatCycle, repeatEvery, weekdays and repeatFromCompletionDate need quickSetting \"CUSTOM\"; the current schedule uses " + cur)
			}
			qs = "CUSTOM"
		default:
			// Only startDate changes, or repeating from completion is switched
			// off: re-apply the current preset.
			qs, _ = current["quickSetting"].(string)
			if qs == "" {
				return nil, invalid("quickSetting is required when changing the schedule")
			}
		}
		body["quickSetting"] = qs
	}
	if qs != "" && qs != "CUSTOM" && len(customKeys) > 0 {
		// Accept fields that only restate the preset, such as the required
		// repeatCycle "DAILY" with quickSetting "DAILY"; refuse anything else.
		cycle, _ := body["repeatCycle"].(string)
		if (cycle == "" || cycle == presetCycles[qs]) && everyIsOne(body) && !hasWeekday(body) && fromCompletion != true {
			delete(body, "repeatCycle")
			delete(body, "repeatEvery")
		} else {
			return nil, invalid(strings.Join(customKeys, ", ") + " can only be set with quickSetting \"CUSTOM\"")
		}
	}
	return body, nil
}

func everyIsOne(body map[string]any) bool {
	v, ok := body["repeatEvery"]
	if !ok {
		return true
	}
	n, isNum := v.(float64)
	return isNum && n == 1
}

func hasWeekday(body map[string]any) bool {
	for _, d := range weekdays {
		if _, ok := body[d]; ok {
			return true
		}
	}
	return false
}

func objectArg(payload map[string]any, keys ...string) (map[string]any, bool) {
	for _, k := range keys {
		if m, ok := payload[k].(map[string]any); ok {
			return m, true
		}
	}
	return nil, false
}

func decodeCfg(data json.RawMessage) (map[string]any, string, error) {
	var cfg map[string]any
	if err := json.Unmarshal(data, &cfg); err != nil || cfg == nil {
		return nil, "", nil
	}
	id, _ := cfg["id"].(string)
	return cfg, id, nil
}

// resolveRepeatCfgID reads the task fresh and returns its repeatCfgId.
func resolveRepeatCfgID(ctx context.Context, rest *localrest.Client, taskID string) (string, error) {
	path, err := localrest.SegmentPath("tasks", taskID)
	if err != nil {
		return "", err
	}
	data, err := rest.Do(ctx, localrest.Request{Method: http.MethodGet, Path: path})
	if err != nil {
		return "", err
	}
	var task struct {
		RepeatCfgID string `json:"repeatCfgId"`
	}
	if err := json.Unmarshal(data, &task); err != nil {
		return "", malformedRead("task")
	}
	if task.RepeatCfgID == "" {
		return "", domain.TypedError{Code: "TASK_NOT_RECURRING", Message: "Task " + taskID + " has no repeatCfgId"}
	}
	return task.RepeatCfgID, nil
}

func unconfirmed(what string) error {
	return domain.TypedError{
		Code:    localrest.CodeOutcomeUnknown,
		Message: "Super Productivity answered the " + what + " without returning the repeat config. Check it with get_task_recurrence before retrying.",
	}
}

// newRecurrence validates a set_task_recurrence call and returns its task and
// schedule, without sending anything.
func newRecurrence(payload map[string]any) (taskID string, body map[string]any, err error) {
	taskID = stringArg(payload, "taskId", "task_id")
	if taskID == "" {
		return "", nil, invalid("taskId is required")
	}
	raw, ok := objectArg(payload, "recurrence")
	if !ok {
		return "", nil, invalid("recurrence is required")
	}
	fields, err := canonicalRecurrence(raw)
	if err != nil {
		return "", nil, err
	}
	_, hasCycle := fields["repeatCycle"]
	_, hasPreset := fields["quickSetting"]
	if !hasCycle && !hasPreset {
		return "", nil, invalid("recurrence needs quickSetting, repeatCycle or both")
	}
	body, err = scheduleBody(fields, nil, true)
	return taskID, body, err
}

func setRecurrence(ctx context.Context, rest *localrest.Client, payload map[string]any) (map[string]any, error) {
	taskID, body, err := newRecurrence(payload)
	if err != nil {
		return nil, err
	}
	body["taskId"] = taskID
	data, err := rest.Do(ctx, localrest.Request{Method: http.MethodPost, Path: "/task-repeat-cfgs", Body: body, Mutation: true})
	if err != nil {
		return nil, err
	}
	cfg, id, _ := decodeCfg(data)
	if id == "" {
		return nil, unconfirmed("create request")
	}
	return map[string]any{"repeatCfgId": id, "created": true, "repeatCfg": cfg, "via": "localRest"}, nil
}

// recurrenceChanges validates an update_task_recurrence call and returns its
// task and changed fields, without sending anything.
func recurrenceChanges(payload map[string]any) (taskID string, fields map[string]any, err error) {
	taskID = stringArg(payload, "taskId", "task_id")
	if taskID == "" {
		return "", nil, invalid("taskId is required")
	}
	for _, k := range []string{"isAskToUpdateAllTaskInstances", "is_ask_to_update_all_task_instances"} {
		if payload[k] == true {
			return "", nil, domain.TypedError{Code: "UNSUPPORTED_FIELD", Message: "isAskToUpdateAllTaskInstances needs the legacy plugin route; the supported routes update the newest unfinished instance only. Nothing was changed."}
		}
	}
	raw, ok := objectArg(payload, "changes")
	if !ok {
		return "", nil, invalid("changes is required")
	}
	fields, err = canonicalRecurrence(raw)
	if err != nil {
		return "", nil, err
	}
	if len(fields) == 0 {
		return "", nil, domain.TypedError{Code: "NO_UPDATE_FIELDS", Message: "No recurrence changes provided"}
	}
	return taskID, fields, unsupportedFields(fields)
}

// needsCurrentSchedule says whether scheduleBody needs the stored config.
func needsCurrentSchedule(fields map[string]any) bool {
	_, hasQS := fields["quickSetting"]
	return !hasQS && touchesSchedule(fields)
}

func updateRecurrence(ctx context.Context, rest *localrest.Client, payload map[string]any) (map[string]any, error) {
	taskID, fields, err := recurrenceChanges(payload)
	if err != nil {
		return nil, err
	}
	cfgID, err := resolveRepeatCfgID(ctx, rest, taskID)
	if err != nil {
		return nil, err
	}
	cfgPath, err := localrest.SegmentPath("task-repeat-cfgs", cfgID)
	if err != nil {
		return nil, err
	}
	var current map[string]any
	if needsCurrentSchedule(fields) {
		data, err := rest.Do(ctx, localrest.Request{Method: http.MethodGet, Path: cfgPath})
		if err != nil {
			return nil, err
		}
		if current, _, _ = decodeCfg(data); current == nil {
			return nil, malformedRead("repeat config")
		}
	}
	body, err := scheduleBody(fields, current, false)
	if err != nil {
		return nil, err
	}
	data, err := rest.Do(ctx, localrest.Request{Method: http.MethodPatch, Path: cfgPath, Body: body, Mutation: true})
	if err != nil {
		return nil, err
	}
	cfg, id, _ := decodeCfg(data)
	if id != cfgID {
		return nil, unconfirmed("update request")
	}
	return map[string]any{"repeatCfgId": id, "updated": true, "repeatCfg": cfg, "via": "localRest"}, nil
}

func touchesSchedule(fields map[string]any) bool {
	for _, k := range append([]string{"startDate", "repeatCycle", "repeatEvery", "repeatFromCompletionDate"}, weekdays...) {
		if _, ok := fields[k]; ok {
			return true
		}
	}
	return false
}

func deleteRecurrence(ctx context.Context, rest *localrest.Client, payload map[string]any) (map[string]any, error) {
	taskID := stringArg(payload, "taskId", "task_id")
	if taskID == "" {
		return nil, invalid("taskId is required")
	}
	cfgID, err := resolveRepeatCfgID(ctx, rest, taskID)
	if err != nil {
		return nil, err
	}
	path, err := localrest.SegmentPath("task-repeat-cfgs", cfgID)
	if err != nil {
		return nil, err
	}
	data, err := rest.Do(ctx, localrest.Request{Method: http.MethodDelete, Path: path, Mutation: true})
	if err != nil {
		return nil, err
	}
	var out struct {
		Deleted bool   `json:"deleted"`
		ID      string `json:"id"`
	}
	if json.Unmarshal(data, &out) != nil || !out.Deleted || out.ID != cfgID {
		return nil, unconfirmed("delete request")
	}
	// The app keeps the config's tasks; they stop repeating.
	return map[string]any{"repeatCfgId": cfgID, "deleted": true, "via": "localRest"}, nil
}

// pluginRecurrence creates or edits a repeat config without Local REST,
// through PluginAPI.addTaskRepeatCfg and updateTaskRepeatCfg (v20.1). The
// schedule is validated and built here, as for REST, and sent as "schedule";
// the plugin refuses it, before writing, on an app without those methods.
func (r *Router) pluginRecurrence(ctx context.Context, req domain.Request) (domain.Response, error) {
	var taskID string
	var body map[string]any
	var err error
	if req.Action == "task.setRecurrence" {
		if taskID, body, err = newRecurrence(req.Payload); err != nil {
			return domain.Response{}, err
		}
	} else {
		var fields, current map[string]any
		if taskID, fields, err = recurrenceChanges(req.Payload); err != nil {
			return domain.Response{}, err
		}
		if needsCurrentSchedule(fields) {
			plugin, err := r.pluginBridge()
			if err != nil {
				return domain.Response{}, err
			}
			resp, err := plugin.Call(ctx, domain.Request{Action: "task.getRecurrence", Payload: map[string]any{"taskId": taskID}})
			if err != nil {
				return domain.Response{}, err
			}
			if current, _ = resp.Result["repeatCfg"].(map[string]any); current == nil {
				return domain.Response{}, malformedRead("repeat config")
			}
		}
		if body, err = scheduleBody(fields, current, false); err != nil {
			return domain.Response{}, err
		}
	}
	plugin, err := r.pluginBridge()
	if err != nil {
		return domain.Response{}, err
	}
	return plugin.Call(ctx, domain.Request{Action: req.Action, Payload: map[string]any{"taskId": taskID, "schedule": body}})
}
