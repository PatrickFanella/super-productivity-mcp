// Browser-safe Super Productivity MCP bridge entrypoint.
// This file intentionally avoids runtime module loading in the plugin iframe.
(function () {
  const PROTOCOL_VERSION = "2.0";
  const POLL_INTERVAL_MS = 1500;
  const MAX_RETRIES = 10;
  const INITIAL_DELAY_MS = 1000;
  const STALE_THRESHOLD_MS = 5 * 60 * 1000;

  let dirs = null;
  let pollTimer = null;

  function typedError(code, message, retryable, details) {
    return { code, message, retryable: !!retryable, details };
  }

  function unwrapNodeResult(result) {
    if (result && result.success === false) {
      throw new Error(result.error || "Node script execution failed");
    }
    return result && result.result !== undefined ? result.result : result;
  }

  async function execScript(script, args, timeout) {
    const result = await PluginAPI.executeNodeScript({ script, args: args || [], timeout: timeout || 5000 });
    return unwrapNodeResult(result);
  }

  async function setupDirectories() {
    return execScript(
      `
        const fs = require('fs');
        const path = require('path');
        const app = 'super-productivity-mcp';
        const tmpRoot = '/tmp';
        // The running user's home comes first: macOS keeps homes under /Users,
        // so scanning /home alone falls through to /tmp there.
        const userHome = require('os').homedir();
        const homeCandidates = userHome ? [userHome] : [];
        if (fs.existsSync('/home')) {
          for (const u of fs.readdirSync('/home')) {
            const home = path.join('/home', u);
            if (homeCandidates.indexOf(home) === -1) homeCandidates.push(home);
          }
        }
        const candidates = [];
        for (const home of homeCandidates) {
          candidates.push(path.join(home, '.local', 'share', app));
          candidates.push(path.join(home, '.var', 'app', 'com.super_productivity.SuperProductivity', 'data', app));
          candidates.push(path.join(home, '.var', 'app', 'com.super_productivity.SuperProductivity', 'config', app));
          candidates.push(path.join(home, 'snap', 'superproductivity', 'common', '.local', 'share', app));
          candidates.push(path.join(home, 'snap', 'superproductivity', 'current', '.local', 'share', app));
        }
        candidates.push(path.join(tmpRoot, app));

        function isTmpDataDir(dir) { return dir === tmpRoot || dir.indexOf(tmpRoot + '/') === 0; }
        function ensureWritableDir(dir) {
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
          const testPath = path.join(dir, '.write-test-' + Date.now() + '-' + Math.random().toString(36).slice(2));
          fs.writeFileSync(testPath, 'ok', { mode: 0o600 });
          fs.unlinkSync(testPath);
        }
        function ensureIpcDirs(baseDir) {
          ensureWritableDir(baseDir);
          const out = { base: baseDir };
          for (const d of ['inbox', 'processing', 'outbox', 'events', 'deadletter']) {
            const p = path.join(baseDir, d);
            ensureWritableDir(p);
            out[d] = p;
          }
          return out;
        }

        const errors = [];
        for (const p of candidates.filter((p) => !isTmpDataDir(p))) {
          try {
            const cfg = path.join(p, 'mcp_config.json');
            if (fs.existsSync(cfg)) {
              const c = JSON.parse(fs.readFileSync(cfg, 'utf8'));
              if (c.dataDir && fs.existsSync(c.dataDir) && !isTmpDataDir(c.dataDir)) return ensureIpcDirs(c.dataDir);
            }
          } catch (e) { errors.push(p + ' config: ' + (e.message || e)); }
        }
        for (const p of candidates) {
          try { return ensureIpcDirs(p); }
          catch (e) { errors.push(p + ': ' + (e.message || e)); }
        }
        throw new Error('No writable MCP data directory found. Tried: ' + errors.join('; '));
      `,
      [],
      10000,
    );
  }

  async function listRequestFiles(inboxDir) {
    const result = await execScript(
      `
        const fs = require('fs');
        const path = require('path');
        const dir = args[0];
        if (!fs.existsSync(dir)) return [];
        return fs.readdirSync(dir)
          .filter((f) => f.endsWith('.json'))
          .map((f) => {
            const p = path.join(dir, f);
            return { path: p, mtime: fs.statSync(p).mtimeMs };
          })
          .sort((a, b) => a.mtime - b.mtime)
          .map((x) => x.path);
      `,
      [inboxDir],
      10000,
    );
    return Array.isArray(result) ? result : [];
  }

  async function moveToProcessing(filePath) {
    return execScript(
      `
        const fs = require('fs');
        const path = require('path');
        const src = args[0];
        const dst = path.join(args[1], path.basename(src));
        fs.renameSync(src, dst);
        return dst;
      `,
      [filePath, dirs.processing],
    );
  }

  async function readEnvelope(filePath) {
    return execScript(
      `const fs = require('fs'); return JSON.parse(fs.readFileSync(args[0], 'utf8'));`,
      [filePath],
      5000,
    );
  }

  async function writeEnvelopeAtomic(dir, id, envelope) {
    return execScript(
      `
        const fs = require('fs');
        const path = require('path');
        const finalPath = path.join(args[0], args[1] + '.json');
        const tmpPath = finalPath + '.tmp.' + Date.now();
        fs.writeFileSync(tmpPath, JSON.stringify(args[2], null, 2), { mode: 0o600 });
        try { fs.unlinkSync(finalPath); } catch (e) {}
        fs.renameSync(tmpPath, finalPath);
        return finalPath;
      `,
      [dir, id, envelope],
      5000,
    );
  }

  async function removeFile(filePath) {
    return execScript(
      `const fs = require('fs'); if (fs.existsSync(args[0])) fs.unlinkSync(args[0]); return true;`,
      [filePath],
      2000,
    );
  }

  async function cleanStaleFiles() {
    return execScript(
      `
        const fs = require('fs');
        const path = require('path');
        const now = Date.now();
        for (const dir of args[0]) {
          try {
            for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
              const p = path.join(dir, f);
              if (now - fs.statSync(p).mtimeMs > args[1]) fs.unlinkSync(p);
            }
          } catch (e) {}
        }
        return true;
      `,
      [[dirs.inbox, dirs.processing, dirs.outbox, dirs.deadletter], STALE_THRESHOLD_MS],
      5000,
    );
  }

  function makeOkResponse(id, result) {
    return { protocolVersion: PROTOCOL_VERSION, id, type: 'response', status: 'ok', result: result || {}, error: null, meta: { handledAt: new Date().toISOString() } };
  }

  function makeErrResponse(id, error) {
    return { protocolVersion: PROTOCOL_VERSION, id, type: 'response', status: 'error', result: {}, error, meta: { handledAt: new Date().toISOString() } };
  }

  function validateEnvelope(env) {
    if (!env || typeof env !== 'object') return typedError('INVALID_ENVELOPE', 'Envelope must be an object', false);
    if (env.protocolVersion !== PROTOCOL_VERSION) return typedError('INCOMPATIBLE_PROTOCOL', 'Expected protocol ' + PROTOCOL_VERSION, false, { got: env.protocolVersion });
    if (env.type !== 'request') return typedError('INVALID_TYPE', 'Envelope type must be request', false, { got: env.type });
    if (!env.id || !env.action) return typedError('INVALID_REQUEST', 'Request must include id and action', false);
    return null;
  }

  function localDateStr(date) {
    return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
  }

  async function findTask(taskId) {
    const tasks = await PluginAPI.getTasks();
    return tasks.find((t) => t.id === taskId) || null;
  }

  async function taskCreate(payload) {
    const built = await buildTaskData(payload);
    if (payload.repeatSchedule) {
      requireRepeatMethod('addTaskRepeatCfg');
      const created = await createTask(built);
      try {
        const schedule = await withStartWeekday(payload.repeatSchedule, built);
        return { ...created, repeatCfgId: await addRepeatSchedule(created.taskId, schedule) };
      } catch (error) {
        return { ...created, recurrenceError: { code: (error && error.code) || 'RECURRENCE_FAILED', message: (error && error.message) || String(error) } };
      }
    }
    // Validate recurrence before the task exists, so a bad repeat argument
    // never leaves a half-made task behind.
    const recurrence = payload.repeat
      ? buildRepeatRecurrence(payload.repeat, {
          startDate: valueOf(payload, 'dueDate', 'due_date') || localDateStr(new Date()),
          startTime: valueOf(payload, 'dueTime', 'due_time'),
        })
      : null;
    const created = await createTask(built);
    const taskId = created.taskId;
    if (!recurrence) return created;
    // The task exists now. Report a recurrence failure next to the id instead
    // of throwing, so the caller does not retry and create a duplicate.
    try {
      const result = await taskSetRecurrence({ taskId, recurrence });
      return Object.assign({}, created, { repeatCfgId: result.repeatCfgId });
    } catch (error) {
      return Object.assign({}, created, {
        recurrenceError: { code: (error && error.code) || 'RECURRENCE_FAILED', message: (error && error.message) || String(error) },
      });
    }
  }

  const DUE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const DUE_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

  function isCalendarDay(day) {
    if (typeof day !== 'string' || !DUE_DATE_RE.test(day)) return false;
    const [year, month, date] = day.split('-').map(Number);
    const utc = new Date(Date.UTC(year, month - 1, date));
    return year >= 1000 && utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === date;
  }

  function explicitDue(payload) {
    const dueDate = valueOf(payload, 'dueDate', 'due_date');
    const dueTime = valueOf(payload, 'dueTime', 'due_time');
    if (dueDate === undefined) {
      if (dueTime !== undefined) throw typedError('INVALID_REQUEST', 'dueTime requires dueDate', false);
      return {};
    }
    if (!isCalendarDay(dueDate)) throw typedError('INVALID_REQUEST', 'dueDate must be a calendar day as YYYY-MM-DD', false);
    if (dueTime === undefined) return { dueDay: dueDate };
    if (typeof dueTime !== 'string' || !DUE_TIME_RE.test(dueTime)) throw typedError('INVALID_REQUEST', 'dueTime must be a 24-hour time as HH:MM', false);
    // A time the clocks skip or repeat is refused rather than guessed.
    return { dueDay: dueDate, dueWithTime: resolveZonedWallTime(dueDate, dueTime, hostTimeZone()).ms };
  }

  // Mirrors task-create.js: parse once, keep the app from parsing again, set a
  // time after addTask (which has no dueWithTime), and let subtasks inherit.
  async function buildTaskData(payload) {
    const literal = payload.literal === true;
    const parentId = valueOf(payload, 'parentId', 'parent_id');
    const title = payload.title || '';
    let parsed;
    if (literal) parsed = { title, tagIds: [] };
    else if (parentId) parsed = Object.assign(parseDueAndEstimate(title), { tagIds: [] });
    else parsed = await parseTaskShortSyntax(title);
    const data = {
      title: parsed.title,
      notes: payload.notes || '',
      timeEstimate: valueOf(payload, 'timeEstimate', 'time_estimate') ?? parsed.timeEstimate ?? 0,
      isIgnoreShortSyntax: true,
    };
    if (parentId) {
      data.parentId = parentId;
    } else {
      data.projectId = valueOf(payload, 'projectId', 'project_id') || parsed.projectId;
      data.tagIds = mergeUnique(valueOf(payload, 'tagIds', 'tag_ids') || [], parsed.tagIds);
    }
    if (parsed.timeSpent != null) data.timeSpent = parsed.timeSpent;
    let dueWithTime = parsed.dueWithTime;
    if (parsed.dueDay != null) data.dueDay = parsed.dueDay;
    const due = explicitDue(payload);
    if (due.dueDay != null) {
      data.dueDay = due.dueDay;
      dueWithTime = due.dueWithTime;
    }
    if (dueWithTime != null) delete data.dueDay;
    const priority = payload.priority === undefined ? null : priorityInput(payload.priority);
    return { data, dueWithTime: dueWithTime == null ? null : dueWithTime, priority };
  }

  async function createTask(built) {
    const taskId = await PluginAPI.addTask(built.data);
    const out = { taskId };
    if (built.dueWithTime != null) {
      try {
        await PluginAPI.updateTask(taskId, { dueWithTime: built.dueWithTime, dueDay: null });
      } catch (error) {
        out.scheduleError = { code: (error && error.code) || 'SCHEDULE_FAILED', message: (error && error.message) || String(error) };
      }
    }
    // PluginAPI.addTask has no priority either.
    if (built.priority != null) {
      try {
        await PluginAPI.updateTask(taskId, { priority: built.priority });
      } catch (error) {
        out.priorityError = { code: (error && error.code) || 'PRIORITY_FAILED', message: (error && error.message) || String(error) };
      }
    }
    return out;
  }

  async function taskCreateWithSubtasks(payload) {
    if (!Array.isArray(payload && payload.subtasks)) throw typedError('INVALID_REQUEST', 'subtasks must be an array', false);
    if (payload.subtasks.some((subtask) => (valueOf(subtask || {}, 'tagIds', 'tag_ids') || []).length > 0)) throw typedError('INVALID_REQUEST', 'Subtasks cannot have their own tags; tag the parent task instead', false);
    for (const subtask of payload.subtasks) {
      if (subtask && subtask.priority !== undefined) priorityInput(subtask.priority);
    }
    const parent = await createTask(await buildTaskData(payload));
    const parentId = parent.taskId;
    const subtaskIds = [];
    const scheduleErrors = [];
    const priorityErrors = [];
    if (parent.priorityError) priorityErrors.push(Object.assign({ taskId: parentId }, parent.priorityError));
    for (const subtask of payload.subtasks) {
      const child = await createTask(await buildTaskData(Object.assign({}, subtask, { parentId })));
      subtaskIds.push(child.taskId);
      if (child.priorityError) priorityErrors.push(Object.assign({ taskId: child.taskId }, child.priorityError));
      if (child.scheduleError) scheduleErrors.push(Object.assign({ taskId: child.taskId }, child.scheduleError));
    }
    const out = { parentId, subtaskIds };
    if (parent.scheduleError) scheduleErrors.unshift(Object.assign({ taskId: parentId }, parent.scheduleError));
    if (scheduleErrors.length) out.scheduleErrors = scheduleErrors;
    if (priorityErrors.length) out.priorityErrors = priorityErrors;
    return out;
  }

  async function parseTaskShortSyntax(title) {
    const parsed = { title: title || '', tagIds: [] };
    const remove = [];
    for (const match of title.matchAll(/#([\p{L}\p{N}_-]+)/gu)) {
      const tag = await findTagByTitle(match[1]);
      if (tag && tag.id) parsed.tagIds.push(tag.id);
      remove.push(match[0]);
    }
    for (const match of title.matchAll(/\+([\p{L}\p{N}_-]{3,})/gu)) {
      const project = await findProjectByPrefix(match[1]);
      if (project && project.id && !parsed.projectId) parsed.projectId = project.id;
      remove.push(match[0]);
    }
    const due = parseDueSyntax(title);
    if (due) {
      parsed.dueDay = due.dueDay;
      if (due.dueWithTime != null) parsed.dueWithTime = due.dueWithTime;
      remove.push(due.token);
      if (due.timeToken) remove.push(due.timeToken);
    }
    const estimate = parseTimeSyntax(title);
    if (estimate) {
      if (estimate.timeSpent != null) parsed.timeSpent = estimate.timeSpent;
      if (estimate.timeEstimate != null) parsed.timeEstimate = estimate.timeEstimate;
      remove.push(estimate.token);
    }
    parsed.title = stripTokens(title, remove) || title;
    return parsed;
  }

  function parseDueAndEstimate(title) {
    const parsed = { title: title || '' };
    const remove = [];
    const due = parseDueSyntax(parsed.title);
    if (due) {
      parsed.dueDay = due.dueDay;
      if (due.dueWithTime != null) parsed.dueWithTime = due.dueWithTime;
      remove.push(due.token);
      if (due.timeToken) remove.push(due.timeToken);
    }
    const estimate = parseTimeSyntax(parsed.title);
    if (estimate) {
      if (estimate.timeSpent != null) parsed.timeSpent = estimate.timeSpent;
      if (estimate.timeEstimate != null) parsed.timeEstimate = estimate.timeEstimate;
      remove.push(estimate.token);
    }
    parsed.title = stripTokens(parsed.title, remove) || parsed.title;
    return parsed;
  }

  async function findTagByTitle(title) {
    if (typeof PluginAPI.getAllTags !== 'function') return null;
    const tags = await PluginAPI.getAllTags();
    const needle = title.toLowerCase();
    return tags.find((tag) => String(tag.title || tag.name || '').toLowerCase() === needle) || null;
  }

  async function findProjectByPrefix(prefix) {
    if (typeof PluginAPI.getAllProjects !== 'function') return null;
    const projects = await PluginAPI.getAllProjects();
    const needle = prefix.toLowerCase();
    return projects.find((project) => String(project.title || project.name || '').toLowerCase().startsWith(needle)) || null;
  }

  function parseDueSyntax(title) {
    const match = title.match(/@(today|tomorrow|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)(?:\s+((?:[01]?\d|2[0-3]):[0-5]\d\s*(?:am|pm)?|(?:1[0-2]|0?\d)\s*(?:am|pm)))?/i);
    if (!match) return null;
    const date = resolveDueDate(match[1]);
    const out = { token: match[0], dueDay: localDateStr(date), timeToken: match[2] };
    const time = parseClockTime(match[2]);
    if (time) out.dueWithTime = new Date(date.getFullYear(), date.getMonth(), date.getDate(), time.hour, time.minute).getTime();
    return out;
  }

  function resolveDueDate(word) {
    const normalized = word.toLowerCase().slice(0, 3);
    const date = new Date();
    if (normalized === 'tom') { date.setDate(date.getDate() + 1); return date; }
    if (normalized === 'tod') return date;
    const weekdays = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
    if (weekdays[normalized] !== undefined) {
      let diff = weekdays[normalized] - date.getDay();
      if (diff <= 0) diff += 7;
      date.setDate(date.getDate() + diff);
    }
    return date;
  }

  function parseClockTime(raw) {
    if (!raw) return null;
    const match = String(raw).trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
    if (!match) return null;
    let hour = Number(match[1]);
    const minute = Number(match[2] || 0);
    const meridian = match[3] && match[3].toLowerCase();
    if (meridian === 'pm' && hour < 12) hour += 12;
    if (meridian === 'am' && hour === 12) hour = 0;
    return { hour, minute };
  }

  function parseTimeSyntax(title) {
    const match = title.match(/\b(\d+(?:\.\d+)?)([hm])(?:\/(\d+(?:\.\d+)?)([hm]))?\b/i);
    if (!match) return null;
    const first = durationMs(match[1], match[2]);
    const second = match[3] ? durationMs(match[3], match[4]) : null;
    return second == null ? { token: match[0], timeEstimate: first } : { token: match[0], timeSpent: first, timeEstimate: second };
  }

  function durationMs(amount, unit) {
    const multiplier = unit.toLowerCase() === 'h' ? 60 * 60 * 1000 : 60 * 1000;
    return Math.round(Number(amount) * multiplier);
  }

  function stripTokens(title, tokens) {
    let out = title;
    for (const token of tokens.filter(Boolean).sort((a, b) => b.length - a.length)) out = out.replace(token, ' ');
    return out.replace(/\s+/g, ' ').trim();
  }

  async function taskList(payload) {
    payload = payload || {};
    let tasks = await getTasksBySource(payload.source || 'active');
    if (payload.includeDone === false) tasks = tasks.filter((t) => !t.isDone);
    const projectId = valueOf(payload, 'projectId', 'project_id');
    if (projectId) tasks = tasks.filter((t) => t.projectId === projectId);
    const tagId = valueOf(payload, 'tagId', 'tag_id');
    // TODAY, overdue and plannedForToday are relative to the app's logical day.
    const usesToday = tagId === 'TODAY' || payload.overdue || payload.plannedForToday;
    const day = usesToday ? await getDayContext() : null;
    const logicalDay = (t) => scheduleDayIn(taskSchedule(t), day.startOfNextDayDiffMs);
    // The app's Today rule: dueWithTime on the logical day, else dueDay; a stored
    // TODAY tag id and legacy plannedAt do not count.
    if (tagId === 'TODAY') tasks = tasks.filter((t) => appTodayDay(t, day.startOfNextDayDiffMs) === day.todayStr);
    else if (tagId) tasks = tasks.filter((t) => Array.isArray(t.tagIds) && t.tagIds.includes(tagId));
    const isDone = valueOf(payload, 'isDone', 'is_done');
    if (typeof isDone === 'boolean') tasks = tasks.filter((t) => !!t.isDone === isDone);
    const isArchived = valueOf(payload, 'isArchived', 'is_archived');
    if (typeof isArchived === 'boolean') tasks = tasks.filter((t) => !!t.isArchived === isArchived);
    const search = String(payload.search || payload.query || '').trim().toLowerCase();
    if (search) {
      // searchNotes:false is set by the server when the connection may not
      // read notes, so a search cannot reveal note contents.
      const searchNotes = payload.searchNotes !== false;
      tasks = tasks.filter((t) => ((t.title || '') + (searchNotes ? '\n' + (t.notes || '') : '')).toLowerCase().includes(search));
    }
    if (valueOf(payload, 'parentsOnly', 'parents_only')) tasks = tasks.filter((t) => !t.parentId);
    if (payload.overdue) tasks = tasks.filter((t) => { const taskDay = logicalDay(t); return taskDay != null && taskDay < day.todayStr; });
    if (payload.unscheduled) tasks = tasks.filter((t) => taskSchedule(t).kind === 'none');
    if (payload.plannedForToday) tasks = tasks.filter((t) => logicalDay(t) === day.todayStr);
    if (valueOf(payload, 'recurringOnly', 'recurring_only')) tasks = tasks.filter((t) => !!(t.repeatCfgId || t.recurrenceRule || t.repeatCycle));
    if (valueOf(payload, 'includeSynthetic', 'include_synthetic')) tasks = await withSyntheticTaskFields(tasks);
    const matched = tasks.length;
    tasks = sortAndPageTasks(tasks, payload);
    const offset = Math.max(0, Number(payload.offset || 0));
    const fields = Array.isArray(payload.fields) ? payload.fields : [];
    if (fields.length > 0) tasks = tasks.map((task) => pickFields(task, fields));
    // truncated: more tasks matched than were returned after offset/limit.
    const out = { tasks, truncated: offset + tasks.length < matched };
    if (day) out.dayContext = day;
    return out;
  }

  async function taskArchivedList(payload) {
    if (typeof PluginAPI.getArchivedTasks !== 'function') throw typedError('UNSUPPORTED_ACTION', 'PluginAPI.getArchivedTasks is not available in this Super Productivity runtime', false);
    return taskList(Object.assign({}, payload || {}, { source: 'archived' }));
  }

  async function taskCurrentContextList(payload) {
    if (typeof PluginAPI.getCurrentContextTasks !== 'function') throw typedError('UNSUPPORTED_ACTION', 'PluginAPI.getCurrentContextTasks is not available in this Super Productivity runtime', false);
    payload = payload || {};
    let tasks = (await PluginAPI.getCurrentContextTasks()).map((task) => Object.assign({ isArchived: false }, task, { isArchived: task.isArchived == null ? false : task.isArchived }));
    if (payload.includeDone === false) tasks = tasks.filter((task) => !task.isDone);
    if (valueOf(payload, 'includeSynthetic', 'include_synthetic')) tasks = await withSyntheticTaskFields(tasks);
    tasks = sortAndPageTasks(tasks, payload);
    const fields = Array.isArray(payload.fields) ? payload.fields : [];
    if (fields.length > 0) tasks = tasks.map((task) => pickFields(task, fields));
    return { tasks };
  }

  async function getTasksBySource(source) {
    const normalized = ['active', 'archived', 'all'].includes(source) ? source : 'active';
    const active = (await PluginAPI.getTasks()).map((task) => Object.assign({ isArchived: false }, task, { isArchived: task.isArchived == null ? false : task.isArchived }));
    if (normalized === 'active') return active;
    if (typeof PluginAPI.getArchivedTasks !== 'function') return normalized === 'archived' ? [] : active;
    const archived = (await PluginAPI.getArchivedTasks()).map((task) => Object.assign({}, task, { isArchived: true }));
    return normalized === 'archived' ? archived : active.concat(archived);
  }

  async function withSyntheticTaskFields(tasks) {
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const projects = typeof PluginAPI.getAllProjects === 'function' ? await PluginAPI.getAllProjects() : [];
    const projectById = new Map(projects.map((project) => [project.id, project]));
    return tasks.map((task) => Object.assign({}, task, {
      noteLength: String(task.notes || '').length,
      subtaskCount: Array.isArray(task.subTaskIds) ? task.subTaskIds.length : tasks.filter((candidate) => candidate.parentId === task.id).length,
      isRecurring: !!(task.repeatCfgId || task.recurrenceRule || task.repeatCycle),
    }, scheduleFields(task), {
      parentTitle: task.parentId ? (byId.get(task.parentId) || {}).title : undefined,
      projectTitle: task.projectId ? (projectById.get(task.projectId) || {}).title || (projectById.get(task.projectId) || {}).name : undefined,
    }));
  }

  function sortAndPageTasks(tasks, payload) {
    const sortBy = valueOf(payload || {}, 'sortBy', 'sort_by');
    let out = tasks.slice();
    if (['title', 'created', 'updated', 'dueDay', 'plannedAt', 'timeEstimate'].includes(sortBy)) {
      const direction = valueOf(payload || {}, 'sortDirection', 'sort_direction') === 'desc' ? -1 : 1;
      out.sort((a, b) => compareTaskField(a, b, sortBy) * direction);
    }
    const offset = Math.max(0, Number(valueOf(payload || {}, 'offset', 'offset') || 0));
    const limitValue = valueOf(payload || {}, 'limit', 'limit');
    if (offset > 0) out = out.slice(offset);
    if (limitValue != null) out = out.slice(0, Math.max(0, Number(limitValue)));
    return out;
  }

  function compareTaskField(a, b, field) {
    // plannedAt sorts by the normalized time, so v20 dueWithTime tasks sort too.
    const av = field === 'plannedAt' ? taskSchedule(a).at : a[field];
    const bv = field === 'plannedAt' ? taskSchedule(b).at : b[field];
    if (av == null && bv == null) return String(a.title || '').localeCompare(String(b.title || ''));
    if (av == null) return 1;
    if (bv == null) return -1;
    if (typeof av === 'number' || typeof bv === 'number') return Number(av) - Number(bv);
    return String(av).localeCompare(String(bv)) || String(a.title || '').localeCompare(String(b.title || ''));
  }

  function valueOf(obj, camelName, snakeName) {
    if (obj[camelName] !== undefined) return obj[camelName];
    return obj[snakeName];
  }

  function pickFields(task, fields) {
    const out = {};
    for (const field of fields) {
      if (Object.prototype.hasOwnProperty.call(task, field)) out[field] = task[field];
    }
    return out;
  }

  function mergeUnique(first, second) {
    return Array.from(new Set([...(first || []), ...(second || [])]));
  }

  async function taskGet(payload) {
    const taskId = valueOf(payload || {}, 'taskId', 'task_id') || (payload && payload.id);
    if (!taskId) throw typedError('INVALID_REQUEST', 'taskId is required', false);
    const task = await findTask(taskId);
    if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + taskId + ' not found', false);
    return { task };
  }

  async function taskUpdate(payload) {
    if (!payload.taskId) throw typedError('INVALID_REQUEST', 'taskId is required', false);
    if (['deadlineDay', 'deadlineWithTime', 'deadlineRemindAt', 'isBacklog'].some((key) => key in payload)) throw typedError('UNSUPPORTED_ACTION', 'Deadlines and isBacklog need Local REST (SP_LOCAL_REST_URL and SP_LOCAL_REST_TOKEN). Nothing was changed.', false);
    const updates = Object.assign({}, payload);
    delete updates.taskId;
    if (updates.priority !== undefined) updates.priority = priorityInput(updates.priority);
    const input = {};
    for (const key of ['dueDay', 'dueWithTime', 'plannedAt']) {
      if (Object.prototype.hasOwnProperty.call(updates, key)) { input[key] = updates[key]; delete updates[key]; }
    }
    if (hasScheduleInput(input)) {
      const task = await findTask(payload.taskId);
      if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + payload.taskId + ' not found', false);
      Object.assign(updates, scheduleWrite(input, task));
    }
    if (Object.keys(updates).length === 0) throw typedError('NO_UPDATE_FIELDS', 'No update fields provided', false);
    await PluginAPI.updateTask(payload.taskId, updates, { isIgnoreShortSyntax: true });
    return { updated: true };
  }

  // Mirrors task-schedule-write.js: canonical v20 schedule writes.
  function hasOwnKey(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }
  function hasScheduleInput(input) { return ['dueDay', 'dueWithTime', 'plannedAt'].some((key) => hasOwnKey(input, key)); }
  function timestampInput(value, name) {
    if (value === null) return null;
    if (!Number.isInteger(value) || value <= 0) throw typedError('INVALID_REQUEST', name + ' must be a positive millisecond timestamp or null', false);
    return value;
  }
  function scheduleWrite(input, task) {
    if (!hasScheduleInput(input)) return {};
    const current = taskSchedule(task || {});
    let time;
    let hasTime = false;
    if (hasOwnKey(input, 'dueWithTime')) { time = timestampInput(input.dueWithTime, 'dueWithTime'); hasTime = true; }
    if (hasOwnKey(input, 'plannedAt')) {
      const alias = timestampInput(input.plannedAt, 'plannedAt');
      if (hasTime && alias !== time) throw typedError('INVALID_REQUEST', 'plannedAt is an alias of dueWithTime; pass one of them, or the same value in both', false);
      time = alias;
      hasTime = true;
    }
    let day;
    const hasDay = hasOwnKey(input, 'dueDay');
    if (hasDay) {
      day = input.dueDay === '' ? null : input.dueDay;
      if (day !== null && !isLocalDateString(day)) throw typedError('INVALID_REQUEST', 'dueDay must be a valid YYYY-MM-DD date or null', false);
    }
    const patch = {};
    if (hasTime && time !== null) {
      if (hasDay && day !== null && day !== localDateStr(new Date(time))) throw typedError('INVALID_REQUEST', 'dueDay ' + day + ' does not match the day of dueWithTime (' + localDateStr(new Date(time)) + '); a timed task is filed by its time', false);
      patch.dueWithTime = time;
      patch.dueDay = null;
      const remindAt = Number(task && task.remindAt);
      if (current.kind === 'timed' && Number.isFinite(remindAt) && remindAt > 0) patch.remindAt = remindAt + (time - current.at);
    } else if (hasTime) {
      patch.dueWithTime = null;
      patch.remindAt = null;
      if (hasDay) patch.dueDay = day;
    } else if (day !== null) {
      if (current.kind === 'timed') throw typedError('INVALID_REQUEST', 'This task has a time. To make it day-only, pass dueWithTime:null together with dueDay; to move it, pass a new dueWithTime.', false);
      patch.dueDay = day;
    } else {
      patch.dueDay = null;
    }
    if (task && task.plannedAt != null && hasTime) patch.plannedAt = null;
    return patch;
  }
  function dayOnlyPatch(task, day) {
    const patch = { dueDay: day, dueWithTime: null, remindAt: null };
    if (task && task.plannedAt != null) patch.plannedAt = null;
    return patch;
  }
  function clearPatch(task) {
    const patch = { dueDay: null, dueWithTime: null, remindAt: null };
    if (task && task.plannedAt != null) patch.plannedAt = null;
    return patch;
  }
  async function applyPatches(entries, tasksById, dryRun) {
    const results = [];
    for (const entry of entries) {
      const task = tasksById.get(entry.taskId) || null;
      try {
        if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + entry.taskId + ' not found', false);
        const result = { id: entry.taskId, success: true };
        if (entry.note) result.note = entry.note;
        const changes = diffTaskPatch(task, entry.patch).filter((change) => (change.before == null ? null : change.before) !== change.after);
        if (changes.length) result.changes = changes;
        if (!dryRun && changes.length) await PluginAPI.updateTask(entry.taskId, Object.fromEntries(changes.map((change) => [change.field, change.after])));
        results.push(result);
      } catch (err) { results.push({ id: entry.taskId, success: false, error: err.message || String(err) }); }
    }
    return { dryRun, results };
  }

  const ADD_REPEAT_CFG_TO_TASK = '[TaskRepeatCfg][Task] Add TaskRepeatCfg to Task';
  const UPDATE_REPEAT_CFG = '[TaskRepeatCfg] Update TaskRepeatCfg';
  const DELETE_REPEAT_CFG = '[Task Shared] deleteTaskRepeatCfg';
  const REPEAT_CYCLES = new Set(['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY']);
  const QUICK_SETTINGS = new Set([
    'DAILY',
    'WEEKLY_CURRENT_WEEKDAY',
    'MONTHLY_CURRENT_DATE',
    'MONTHLY_FIRST_DAY',
    'MONTHLY_LAST_DAY',
    'MONTHLY_NTH_WEEKDAY',
    'MONDAY_TO_FRIDAY',
    'YEARLY_CURRENT_DATE',
    'CUSTOM',
  ]);
  const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

  function newRepeatCfgId() {
    return 'mcp_repeat_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
  }

  function persistenceMeta(entityId, opType) {
    return { isPersistent: true, entityType: 'TASK_REPEAT_CFG', entityId, opType };
  }

  function assertDispatchActionAvailable() {
    if (typeof PluginAPI.dispatchAction !== 'function') {
      throw typedError('UNSUPPORTED_ACTION', 'PluginAPI.dispatchAction is required for recurrence tools', false);
    }
  }

  function normalizeRepeatCycle(value) {
    if (!REPEAT_CYCLES.has(value)) {
      throw typedError('INVALID_REQUEST', 'repeatCycle must be one of ' + Array.from(REPEAT_CYCLES).join(', '), false);
    }
    return value;
  }

  function normalizeQuickSetting(value, repeatCycle) {
    if (value == null) return repeatCycle === 'DAILY' ? 'DAILY' : 'CUSTOM';
    if (!QUICK_SETTINGS.has(value)) {
      throw typedError('INVALID_REQUEST', 'quickSetting must be one of ' + Array.from(QUICK_SETTINGS).join(', '), false);
    }
    return value;
  }

  function normalizeRepeatEvery(value) {
    const n = Number(value == null ? 1 : value);
    if (!Number.isInteger(n) || n < 1) {
      throw typedError('INVALID_REQUEST', 'repeatEvery must be an integer >= 1', false);
    }
    return n;
  }

  function normalizeTime(value) {
    if (value == null || value === '') return undefined;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
      throw typedError('INVALID_REQUEST', 'startTime must be HH:MM', false);
    }
    return value;
  }

  function normalizeDate(value) {
    if (value == null || value === '') return undefined;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw typedError('INVALID_REQUEST', 'startDate must be YYYY-MM-DD', false);
    }
    return value;
  }

  function normalizeSubTaskTemplates(value) {
    if (value == null) return undefined;
    if (!Array.isArray(value)) throw typedError('INVALID_REQUEST', 'subTaskTemplates must be an array', false);
    return value.map((item) => {
      if (!item || typeof item.title !== 'string' || item.title.trim() === '') {
        throw typedError('INVALID_REQUEST', 'each subTaskTemplate requires title', false);
      }
      const out = { title: item.title };
      const estimate = valueOf(item, 'timeEstimate', 'time_estimate');
      if (estimate != null) out.timeEstimate = Number(estimate);
      if (item.notes != null) out.notes = item.notes;
      return out;
    });
  }

  function setIfPresent(out, input, camelName, snakeName, normalize) {
    const value = valueOf(input, camelName, snakeName);
    if (value !== undefined) out[camelName] = normalize ? normalize(value) : value;
  }

  function normalizeRepeatCfgForCreate(input, task) {
    const repeatCycle = normalizeRepeatCycle(valueOf(input, 'repeatCycle', 'repeat_cycle'));
    const quickSetting = normalizeQuickSetting(valueOf(input, 'quickSetting', 'quick_setting'), repeatCycle);
    const repeatEvery = normalizeRepeatEvery(valueOf(input, 'repeatEvery', 'repeat_every'));
    const today = localDateStr(new Date());
    const cfg = {
      id: newRepeatCfgId(),
      projectId: valueOf(input, 'projectId', 'project_id') ?? task.projectId ?? null,
      lastTaskCreation: Date.now(),
      lastTaskCreationDay: today,
      title: input.title ?? task.title ?? null,
      tagIds: valueOf(input, 'tagIds', 'tag_ids') ?? task.tagIds ?? [],
      order: 0,
      defaultEstimate: valueOf(input, 'defaultEstimate', 'default_estimate'),
      startTime: normalizeTime(valueOf(input, 'startTime', 'start_time')),
      startDate: normalizeDate(valueOf(input, 'startDate', 'start_date')),
      repeatEvery,
      isPaused: valueOf(input, 'isPaused', 'is_paused') === true,
      quickSetting,
      repeatCycle,
      repeatFromCompletionDate: valueOf(input, 'repeatFromCompletionDate', 'repeat_from_completion_date') === true,
      waitForCompletion: valueOf(input, 'waitForCompletion', 'wait_for_completion') === true,
      monday: false,
      tuesday: false,
      wednesday: false,
      thursday: false,
      friday: false,
      saturday: false,
      sunday: false,
      notes: input.notes ?? task.notes,
      shouldInheritSubtasks: valueOf(input, 'shouldInheritSubtasks', 'should_inherit_subtasks') === true,
      disableAutoUpdateSubtasks: valueOf(input, 'disableAutoUpdateSubtasks', 'disable_auto_update_subtasks') === true,
      skipOverdue: valueOf(input, 'skipOverdue', 'skip_overdue') === true,
    };
    for (const day of WEEKDAYS) cfg[day] = input[day] === true;
    if (repeatCycle === 'DAILY') cfg.monday = cfg.tuesday = cfg.wednesday = cfg.thursday = cfg.friday = cfg.saturday = cfg.sunday = true;
    if (quickSetting === 'MONDAY_TO_FRIDAY') cfg.monday = cfg.tuesday = cfg.wednesday = cfg.thursday = cfg.friday = true;
    const templates = normalizeSubTaskTemplates(input.subTaskTemplates || input.sub_task_templates);
    if (templates) cfg.subTaskTemplates = templates;
    return cfg;
  }

  function normalizeRepeatCfgChanges(input) {
    const changes = {};
    setIfPresent(changes, input, 'repeatCycle', 'repeat_cycle', normalizeRepeatCycle);
    setIfPresent(changes, input, 'quickSetting', 'quick_setting', (value) => normalizeQuickSetting(value, changes.repeatCycle || 'WEEKLY'));
    setIfPresent(changes, input, 'repeatEvery', 'repeat_every', normalizeRepeatEvery);
    setIfPresent(changes, input, 'startTime', 'start_time', normalizeTime);
    setIfPresent(changes, input, 'startDate', 'start_date', normalizeDate);
    setIfPresent(changes, input, 'isPaused', 'is_paused');
    setIfPresent(changes, input, 'waitForCompletion', 'wait_for_completion');
    setIfPresent(changes, input, 'skipOverdue', 'skip_overdue');
    setIfPresent(changes, input, 'repeatFromCompletionDate', 'repeat_from_completion_date');
    setIfPresent(changes, input, 'defaultEstimate', 'default_estimate');
    setIfPresent(changes, input, 'title', 'title');
    setIfPresent(changes, input, 'notes', 'notes');
    setIfPresent(changes, input, 'tagIds', 'tag_ids');
    setIfPresent(changes, input, 'projectId', 'project_id');
    for (const day of WEEKDAYS) setIfPresent(changes, input, day, day);
    if (Object.keys(changes).length === 0) throw typedError('NO_UPDATE_FIELDS', 'No recurrence changes provided', false);
    return changes;
  }

  const REPEAT_ARG_CYCLES = ['daily', 'weekly', 'monthly', 'yearly'];
  const REPEAT_ARG_WEEKDAYS = { mon: 'monday', tue: 'tuesday', wed: 'wednesday', thu: 'thursday', fri: 'friday', sat: 'saturday', sun: 'sunday' };
  const REPEAT_EVERY_MAX = 99;

  // Turns the compact create_task repeat argument ({ cycle, every?, weekdays? })
  // into the recurrence object taskSetRecurrence accepts.
  function buildRepeatRecurrence(repeat, opts) {
    if (typeof PluginAPI.dispatchAction !== 'function') {
      throw typedError('UNSUPPORTED_ACTION', 'PluginAPI.dispatchAction is required for recurrence tools', false);
    }
    if (!repeat || typeof repeat !== 'object' || Array.isArray(repeat)) throw typedError('INVALID_REQUEST', 'repeat must be an object', false);
    const unknown = Object.keys(repeat).find((key) => !['cycle', 'every', 'weekdays'].includes(key));
    if (unknown) throw typedError('INVALID_REQUEST', 'Unknown argument: repeat.' + unknown, false);
    if (!REPEAT_ARG_CYCLES.includes(repeat.cycle)) throw typedError('INVALID_REQUEST', 'repeat.cycle must be one of ' + REPEAT_ARG_CYCLES.join(', '), false);
    const every = repeat.every == null ? 1 : repeat.every;
    if (!Number.isInteger(every) || every < 1 || every > REPEAT_EVERY_MAX) {
      throw typedError('INVALID_REQUEST', 'repeat.every must be a whole number from 1 to ' + REPEAT_EVERY_MAX, false);
    }
    const repeatCycle = repeat.cycle.toUpperCase();
    const recurrence = {
      repeatCycle,
      repeatEvery: every,
      quickSetting: repeatCycle === 'DAILY' && every === 1 ? 'DAILY' : 'CUSTOM',
      startDate: opts.startDate,
    };
    if (opts.startTime) recurrence.startTime = opts.startTime;
    if (repeat.weekdays !== undefined) {
      if (repeat.cycle !== 'weekly') throw typedError('INVALID_REQUEST', 'repeat.weekdays needs cycle weekly', false);
      const days = repeat.weekdays;
      if (!Array.isArray(days) || days.length === 0 || new Set(days).size !== days.length || !days.every((day) => REPEAT_ARG_WEEKDAYS[day])) {
        throw typedError('INVALID_REQUEST', 'repeat.weekdays must be distinct days out of ' + Object.keys(REPEAT_ARG_WEEKDAYS).join(', '), false);
      }
      for (const day of days) recurrence[REPEAT_ARG_WEEKDAYS[day]] = true;
    } else if (repeatCycle === 'WEEKLY') {
      const [year, month, date] = opts.startDate.split('-').map(Number);
      recurrence[WEEKDAYS[(new Date(year, month - 1, date).getDay() + 6) % 7]] = true;
    }
    return recurrence;
  }

  // Repeat writes through the plugin API (v20.1). The MCP server validates and
  // builds `schedule`; it uses this path only without Local REST.
  function requireRepeatMethod(name) {
    if (typeof PluginAPI[name] !== 'function') {
      throw typedError('UNSUPPORTED_ACTION', 'Writing recurrences without Local REST needs Super Productivity v20.1 or newer. Update the app, or set SP_LOCAL_REST_URL and SP_LOCAL_REST_TOKEN. Nothing was changed.', false);
    }
  }

  // The app rejects with 'CODE: message' for a refused write. Anything else may
  // have been applied.
  function repeatWriteError(error) {
    const message = (error && error.message) || String(error);
    const match = /^([A-Z][A-Z_]+): ([\s\S]*)$/.exec(message);
    if (!match) return typedError('OUTCOME_UNKNOWN', 'The app did not confirm the repeat config (' + message + '). Check it with get_task_recurrence before retrying.', false);
    return typedError(match[1] === 'INVALID_INPUT' ? 'INVALID_REQUEST' : match[1], match[2], false);
  }

  async function addRepeatSchedule(taskId, schedule) {
    requireRepeatMethod('addTaskRepeatCfg');
    try {
      return await PluginAPI.addTaskRepeatCfg(taskId, schedule);
    } catch (error) {
      throw repeatWriteError(error);
    }
  }

  async function updateRepeatSchedule(taskId, schedule) {
    requireRepeatMethod('updateTaskRepeatCfg');
    const task = await findTask(taskId);
    if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + taskId + ' not found', false);
    if (!task.repeatCfgId) throw typedError('TASK_NOT_RECURRING', 'Task ' + taskId + ' has no repeatCfgId', false);
    try {
      await PluginAPI.updateTaskRepeatCfg(task.repeatCfgId, schedule);
    } catch (error) {
      throw repeatWriteError(error);
    }
    return task.repeatCfgId;
  }

  // A weekly repeat every N weeks needs a weekday. The MCP server leaves it out
  // when only the created task shows the day.
  async function withStartWeekday(schedule, built) {
    if (schedule.repeatCycle !== 'WEEKLY' || WEEKDAYS.some((day) => day in schedule)) return schedule;
    const day = built.dueWithTime != null ? localDateStr(new Date(built.dueWithTime)) : built.data.dueDay || (await getDayContext()).todayStr;
    const [year, month, date] = day.split('-').map(Number);
    return { ...schedule, [WEEKDAYS[(new Date(year, month - 1, date).getDay() + 6) % 7]]: true };
  }

  async function taskSetRecurrence(payload) {
    if (payload && payload.schedule) {
      return { repeatCfgId: await addRepeatSchedule(payload.taskId, payload.schedule), created: true, via: 'plugin' };
    }
    assertDispatchActionAvailable();
    const taskId = valueOf(payload || {}, 'taskId', 'task_id');
    if (!taskId) throw typedError('INVALID_REQUEST', 'taskId is required', false);
    const task = await findTask(taskId);
    if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + taskId + ' not found', false);
    if (task.repeatCfgId) throw typedError('TASK_ALREADY_RECURRING', 'Task ' + taskId + ' already has repeatCfgId ' + task.repeatCfgId, false);
    const recurrence = payload.recurrence || {};
    const taskRepeatCfg = normalizeRepeatCfgForCreate(recurrence, task);
    await PluginAPI.dispatchAction({
      type: ADD_REPEAT_CFG_TO_TASK,
      taskId,
      taskRepeatCfg,
      startTime: taskRepeatCfg.startTime,
      remindAt: taskRepeatCfg.remindAt,
      meta: persistenceMeta(taskRepeatCfg.id, 'CRT'),
    });
    return { repeatCfgId: taskRepeatCfg.id, created: true };
  }

  async function taskUpdateRecurrence(payload) {
    if (payload && payload.schedule) {
      return { repeatCfgId: await updateRepeatSchedule(payload.taskId, payload.schedule), updated: true, via: 'plugin' };
    }
    assertDispatchActionAvailable();
    const taskId = valueOf(payload || {}, 'taskId', 'task_id');
    if (!taskId) throw typedError('INVALID_REQUEST', 'taskId is required', false);
    const task = await findTask(taskId);
    if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + taskId + ' not found', false);
    if (!task.repeatCfgId) throw typedError('TASK_NOT_RECURRING', 'Task ' + taskId + ' has no repeatCfgId', false);
    const changes = normalizeRepeatCfgChanges(payload.changes || {});
    await PluginAPI.dispatchAction({
      type: UPDATE_REPEAT_CFG,
      taskRepeatCfg: { id: task.repeatCfgId, changes },
      isAskToUpdateAllTaskInstances: valueOf(payload || {}, 'isAskToUpdateAllTaskInstances', 'is_ask_to_update_all_task_instances') === true,
      meta: persistenceMeta(task.repeatCfgId, 'UPD'),
    });
    return { repeatCfgId: task.repeatCfgId, updated: true };
  }

  async function taskDeleteRecurrence(payload) {
    assertDispatchActionAvailable();
    const taskId = valueOf(payload || {}, 'taskId', 'task_id');
    if (!taskId) throw typedError('INVALID_REQUEST', 'taskId is required', false);
    const task = await findTask(taskId);
    if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + taskId + ' not found', false);
    if (!task.repeatCfgId) throw typedError('TASK_NOT_RECURRING', 'Task ' + taskId + ' has no repeatCfgId', false);
    await PluginAPI.dispatchAction({
      type: DELETE_REPEAT_CFG,
      taskRepeatCfgId: task.repeatCfgId,
      meta: persistenceMeta(task.repeatCfgId, 'DEL'),
    });
    return { repeatCfgId: task.repeatCfgId, deleted: true };
  }

  // Plugin path for get_task_recurrences / get_task_recurrence; the MCP
  // server reads /task-repeat-cfgs itself when Local REST is configured.
  // Mirrors plugin/bridge/actions/task-recurrence.js.
  const REST_WRITABLE_FIELDS = ['quickSetting', 'startDate', 'repeatCycle', 'repeatEvery', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'repeatFromCompletionDate', 'isPaused', 'skipOverdue', 'repeatUntilDay'];
  function recurrenceWritableFields() {
    const canWrite = typeof PluginAPI.updateTaskRepeatCfg === 'function';
    return { localRest: REST_WRITABLE_FIELDS.slice(), plugin: canWrite ? REST_WRITABLE_FIELDS.slice() : [] };
  }
  async function readRepeatCfgs() {
    if (typeof PluginAPI.getAppState !== 'function') throw typedError('UNSUPPORTED_ACTION', 'Reading recurrences needs Local REST or PluginAPI.getAppState, which this Super Productivity runtime lacks', false);
    const state = await PluginAPI.getAppState();
    return (state && state.taskRepeatCfgs) || {};
  }
  function projectCfg(cfg, fields) {
    if (!Array.isArray(fields) || fields.length === 0) return cfg;
    const out = { id: cfg.id };
    for (const field of fields) if (Object.prototype.hasOwnProperty.call(cfg, field)) out[field] = cfg[field];
    return out;
  }
  async function taskListRecurrences(payload) {
    payload = payload || {};
    const projectId = valueOf(payload, 'projectId', 'project_id');
    const cfgs = Object.values(await readRepeatCfgs()).filter((cfg) => cfg && (!projectId || cfg.projectId === projectId));
    return { repeatCfgs: cfgs.map((cfg) => projectCfg(cfg, payload.fields)), via: 'plugin', writableFields: recurrenceWritableFields() };
  }
  async function taskGetRecurrence(payload) {
    payload = payload || {};
    let repeatCfgId = valueOf(payload, 'repeatCfgId', 'repeat_cfg_id');
    const taskId = valueOf(payload, 'taskId', 'task_id');
    if (!repeatCfgId && !taskId) throw typedError('INVALID_REQUEST', 'repeatCfgId or taskId is required', false);
    const result = { via: 'plugin', writableFields: recurrenceWritableFields() };
    if (!repeatCfgId) {
      const task = await findTask(taskId);
      if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + taskId + ' not found', false);
      if (!task.repeatCfgId) throw typedError('TASK_NOT_RECURRING', 'Task ' + taskId + ' has no repeatCfgId', false);
      repeatCfgId = task.repeatCfgId;
      result.taskId = taskId;
    }
    const cfg = (await readRepeatCfgs())[repeatCfgId];
    if (!cfg) throw typedError('REPEAT_CFG_NOT_FOUND', 'Repeat config ' + repeatCfgId + ' not found', false);
    result.repeatCfg = projectCfg(cfg, payload.fields);
    return result;
  }

  async function taskComplete(payload) { await PluginAPI.updateTask(payload.taskId, { isDone: true, doneOn: Date.now() }); return { completed: true }; }
  async function taskUncomplete(payload) { await PluginAPI.updateTask(payload.taskId, { isDone: false, doneOn: null }); return { uncompleted: true }; }
  async function taskArchive(payload) {
    const taskId = valueOf(payload || {}, 'taskId', 'task_id');
    if (!taskId) throw typedError('INVALID_REQUEST', 'taskId is required', false);
    const task = await findTask(taskId);
    if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + taskId + ' not found', false);
    // The MCP server sends true archive to Local REST itself when it is
    // configured; a request reaching the plugin means REST is not configured.
    if (valueOf(payload || {}, 'allowDoneFallback', 'allow_done_fallback') === true) {
      await PluginAPI.updateTask(taskId, { isDone: true, doneOn: Date.now() });
      return { archived: false, note: 'Local REST is not configured; explicit allowDoneFallback marked the task done instead of archiving it' };
    }
    throw typedError('UNSUPPORTED_ACTION', 'True archive needs Local REST: set SP_LOCAL_REST_URL (stock v20: http://127.0.0.1:3876) and SP_LOCAL_REST_TOKEN for the MCP server. Pass allowDoneFallback:true only if marking the task done is acceptable.', false);
  }
  // Time logging goes through Local REST, which the MCP server calls; the
  // plugin API cannot update a day's record. Mirrors task-mutate.js.
  const TIME_LOGGING_UNAVAILABLE = 'Logging time needs Local REST (SP_LOCAL_REST_URL and SP_LOCAL_REST_TOKEN): the plugin API cannot update a day\'s time record. Nothing was changed.';
  async function taskAddTime() { throw typedError('UNSUPPORTED_ACTION', TIME_LOGGING_UNAVAILABLE, false); }
  async function taskSetTimeForDay() { throw typedError('UNSUPPORTED_ACTION', TIME_LOGGING_UNAVAILABLE, false); }
  async function taskDelete(payload) {
    const taskId = valueOf(payload || {}, 'taskId', 'task_id');
    if (!taskId) throw typedError('INVALID_REQUEST', 'taskId is required', false);
    const task = await findTask(taskId);
    if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + taskId + ' not found', false);
    if (typeof PluginAPI.deleteTask !== 'function') throw typedError('UNSUPPORTED_ACTION', 'deleteTask not supported by this plugin runtime', false);
    await PluginAPI.deleteTask(taskId);
    return { deleted: true };
  }
  async function taskRestore(payload) {
    const taskId = valueOf(payload || {}, 'taskId', 'task_id');
    if (!taskId) throw typedError('INVALID_REQUEST', 'taskId is required', false);
    // The MCP server restores through Local REST itself when it is configured.
    throw typedError('UNSUPPORTED_ACTION', 'Restore needs Local REST: set SP_LOCAL_REST_URL (stock v20: http://127.0.0.1:3876) and SP_LOCAL_REST_TOKEN for the MCP server. There is no plugin fallback.', false);
  }
  async function taskReorder(payload) {
    if (typeof PluginAPI.reorderTasks !== 'function') return { reordered: false, note: 'reorderTasks not supported by this plugin runtime' };
    const taskIds = valueOf(payload || {}, 'taskIds', 'task_ids') || [];
    const contextId = valueOf(payload || {}, 'contextId', 'context_id');
    const contextType = valueOf(payload || {}, 'contextType', 'context_type') || 'project';
    await validateReorderContext(taskIds, contextId, contextType);
    const apiContextType = contextType === 'parent' ? 'task' : contextType;
    await PluginAPI.reorderTasks(taskIds, contextId, apiContextType);
    return { reordered: true };
  }

  async function validateReorderContext(taskIds, contextId, contextType) {
    if (!contextId || taskIds.length === 0) return;
    const tasks = await PluginAPI.getTasks();
    for (const taskId of taskIds) {
      const task = tasks.find((t) => t.id === taskId);
      if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + taskId + ' not found', false);
      let belongs = false;
      if (contextType === 'parent') belongs = task.parentId === contextId;
      else if (contextType === 'tag') belongs = Array.isArray(task.tagIds) && task.tagIds.includes(contextId);
      else belongs = task.projectId === contextId;
      if (!belongs) throw typedError('TASK_CONTEXT_MISMATCH', 'Task ' + taskId + ' does not belong to context ' + contextId, false, { taskId, contextId, contextType });
    }
  }

  // Mirrors plugin/bridge/actions/task-mutate.js: PluginAPI.startTracking and
  // stopTracking, never currentTimestamp writes, which v20 ignores.
  const TRACKING_UNAVAILABLE = 'this Super Productivity runtime lacks PluginAPI.startTracking/stopTracking; configure Local REST (SP_LOCAL_REST_URL and SP_LOCAL_REST_TOKEN) instead';
  async function taskStart(payload) {
    const taskId = valueOf(payload || {}, 'taskId', 'task_id');
    if (!taskId) throw typedError('INVALID_REQUEST', 'taskId is required', false);
    if (typeof PluginAPI.startTracking !== 'function') throw typedError('UNSUPPORTED_ACTION', 'Starting a task: ' + TRACKING_UNAVAILABLE, false);
    const task = await findTask(taskId);
    if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + taskId + ' not found', false);
    if (task.isDone) throw typedError('TASK_DONE', 'Cannot start completed task ' + taskId + '; mark it not done first', false);
    await PluginAPI.startTracking(taskId);
    return { started: true, via: 'plugin' };
  }

  async function taskStop() {
    if (typeof PluginAPI.stopTracking !== 'function') throw typedError('UNSUPPORTED_ACTION', 'Stopping tracking: ' + TRACKING_UNAVAILABLE, false);
    await PluginAPI.stopTracking();
    return { stopped: true, via: 'plugin' };
  }

  async function taskCurrent() {
    throw typedError('UNSUPPORTED_ACTION', 'Reading the tracked task needs Local REST (SP_LOCAL_REST_URL and SP_LOCAL_REST_TOKEN); the plugin API has no current-task read', false);
  }

  async function taskBulkComplete(payload) {
    const taskIds = valueOf(payload || {}, 'taskIds', 'task_ids') || [];
    const tasks = await PluginAPI.getTasks();
    const results = [];
    for (const id of taskIds) {
      if (!tasks.find((t) => t.id === id)) { results.push({ id, success: false, error: 'Task not found: ' + id }); continue; }
      try { await PluginAPI.updateTask(id, { isDone: true, doneOn: Date.now() }); results.push({ id, success: true }); }
      catch (err) { results.push({ id, success: false, error: err.message || String(err) }); }
    }
    return { results };
  }

  async function taskBulkUpdate(payload) {
    return taskBulkUpdateCore(payload || {}, null);
  }

  async function taskBulkUpdateCore(payload, allowedFields) {
    const updates = (payload && payload.updates) || [];
    const dryRun = valueOf(payload || {}, 'dryRun', 'dry_run') === true;
    const needsTasks = dryRun || allowedFields || updates.some((item) => hasScheduleInput(mapTaskUpdate(item)));
    const existingTasks = needsTasks ? await getTasksBySource('all') : [];
    const results = [];
    for (const item of updates) {
      const taskId = valueOf(item, 'taskId', 'task_id');
      try {
        if (!taskId) throw typedError('INVALID_REQUEST', 'taskId is required', false);
        const fullPatch = mapTaskUpdate(item);
        const picked = pickAllowedPatch(fullPatch, allowedFields);
        if (Object.keys(picked).length === 0) throw typedError('NO_UPDATE_FIELDS', allowedFields ? 'No allowed fields provided: ' + allowedFields.join(', ') : 'No update fields provided', false);
        const task = existingTasks.find((t) => t.id === taskId) || null;
        if ((needsTasks || allowedFields) && !task) throw typedError('TASK_NOT_FOUND', 'Task ' + taskId + ' not found', false);
        const patch = Object.assign({}, picked);
        const scheduleInput = {};
        for (const key of ['dueDay', 'dueWithTime', 'plannedAt']) {
          if (hasOwnKey(patch, key)) { scheduleInput[key] = patch[key]; delete patch[key]; }
        }
        Object.assign(patch, scheduleWrite(scheduleInput, task));
        const result = { id: taskId, success: true };
        const changes = diffTaskPatch(task, patch);
        if (changes.length) result.changes = changes;
        const ignoredFields = ignoredPatchFields(fullPatch, picked);
        if (ignoredFields.length) result.ignoredFields = ignoredFields;
        if (!dryRun) await PluginAPI.updateTask(taskId, patch, { isIgnoreShortSyntax: true });
        results.push(result);
      }
      catch (err) { results.push({ id: taskId, success: false, error: err.message || String(err) }); }
    }
    return { dryRun, results };
  }

  function pickAllowedPatch(patch, allowedFields) {
    if (!allowedFields) return patch;
    const allowed = new Set(allowedFields);
    return Object.fromEntries(Object.entries(patch).filter((pair) => allowed.has(pair[0])));
  }
  function ignoredPatchFields(fullPatch, patch) {
    const included = new Set(Object.keys(patch));
    return Object.keys(fullPatch).filter((field) => !included.has(field));
  }
  function diffTaskPatch(task, patch) {
    return Object.entries(patch).map((pair) => ({ field: pair[0], before: task ? task[pair[0]] : undefined, after: pair[1] }));
  }
  async function taskBulkReschedule(payload) { return taskBulkUpdateCore(payload || {}, ['dueWithTime', 'plannedAt', 'dueDay', 'timeEstimate']); }

  // Mirrors task-schedule.js: clear times (and reminders) on a calendar day.
  async function taskClearScheduleForDay(payload) {
    payload = payload || {};
    const date = payload.date;
    if (!isLocalDateString(date)) throw typedError('INVALID_REQUEST', 'date must be a valid YYYY-MM-DD date', false);
    const includeDone = valueOf(payload, 'includeDone', 'include_done') === true;
    const includeArchived = valueOf(payload, 'includeArchived', 'include_archived') === true;
    const clearDueDay = valueOf(payload, 'clearDueDay', 'clear_due_day') === true;
    const dryRun = valueOf(payload, 'dryRun', 'dry_run') === true;
    const tasks = await getTasksBySource(includeArchived ? 'all' : 'active');
    const entries = [];
    for (const task of tasks) {
      if (!includeDone && task.isDone) continue;
      if (!includeArchived && task.isArchived) continue;
      const schedule = taskSchedule(task);
      let patch = {};
      if (schedule.kind === 'timed' && schedule.day === date) patch = scheduleWrite({ dueWithTime: null, dueDay: clearDueDay ? null : date }, task);
      if (clearDueDay && task.dueDay === date) patch.dueDay = null;
      if (Object.keys(patch).length > 0) entries.push({ taskId: task.id, patch });
    }
    const out = await applyPatches(entries, new Map(tasks.map((task) => [task.id, task])), dryRun);
    return Object.assign({}, out, { date, changedCount: out.results.filter((result) => result.success).length });
  }

  async function taskScheduleHealth(payload) {
    payload = payload || {};
    // No date: the app's logical Today. An explicit date is a calendar day.
    const day = payload.date == null ? await getDayContext() : null;
    const date = day ? day.todayStr : payload.date;
    const offset = day ? day.startOfNextDayDiffMs : 0;
    if (!isLocalDateString(date)) throw typedError('INVALID_REQUEST', 'date must be a valid YYYY-MM-DD date', false);
    const staleBeforeDate = valueOf(payload, 'staleBeforeDate', 'stale_before_date') || date;
    if (!isLocalDateString(staleBeforeDate)) throw typedError('INVALID_REQUEST', 'staleBeforeDate must be a valid YYYY-MM-DD date', false);
    const includeDone = valueOf(payload, 'includeDone', 'include_done') === true;
    const includeArchived = valueOf(payload, 'includeArchived', 'include_archived') === true;
    const oversizedNotesThreshold = Number(valueOf(payload, 'oversizedNotesThreshold', 'oversized_notes_threshold') == null ? 4000 : valueOf(payload, 'oversizedNotesThreshold', 'oversized_notes_threshold'));
    const tasks = (await getTasksBySource(includeArchived ? 'all' : 'active')).filter((task) => (includeDone || !task.isDone) && (includeArchived || !task.isArchived));
    const scheduled = tasks.map((task) => {
      const schedule = taskSchedule(task);
      return { task, schedule: Object.assign({}, schedule, { day: scheduleDayIn(schedule, offset) }) };
    });
    const where = (test) => scheduled.filter((e) => test(e.schedule, e.task)).map((e) => e.task);
    const lists = {
      plannedToday: where((s) => s.day === date),
      overdue: where((s) => s.day != null && s.day < date),
      unscheduledActiveTopLevel: where((s, task) => !task.parentId && s.kind === 'none'),
      stalePlanned: where((s) => s.kind === 'timed' && s.day < staleBeforeDate),
      // staleDue keeps its meaning: any valid dueDay before the cutoff.
    staleDue: where((s, task) => isLocalDateString(task.dueDay) && task.dueDay < staleBeforeDate),
      missingEstimate: tasks.filter((task) => !Number.isFinite(Number(task.timeEstimate)) || Number(task.timeEstimate) <= 0),
      oversizedNotes: tasks.filter((task) => String(task.notes || '').length > oversizedNotesThreshold),
      recurringGenerated: tasks.filter((task) => !!(task.repeatCfgId || task.recurrenceRule || task.repeatCycle)),
      suspiciousDatesOrEstimates: tasks.filter(hasSuspiciousDatesOrEstimates),
    };
    const compactLists = Object.fromEntries(Object.entries(lists).map((pair) => [pair[0], pair[1].map(compactTaskSummary)]));
    const counts = Object.fromEntries(Object.entries(compactLists).map((pair) => [pair[0], pair[1].length]));
    const basis = day ? { dayBasis: 'logical', dayContext: day } : { dayBasis: 'calendar' };
    return Object.assign({ date, staleBeforeDate }, basis, { timeZone: hostTimeZone(), counts, tasks: compactLists });
  }

  async function taskScheduleRange(payload) {
    payload = payload || {};
    const startDate = valueOf(payload, 'startDate', 'start_date');
    const endDate = valueOf(payload, 'endDate', 'end_date') || startDate;
    if (!isLocalDateString(startDate)) throw typedError('INVALID_REQUEST', 'startDate must be a valid YYYY-MM-DD date', false);
    if (!isLocalDateString(endDate)) throw typedError('INVALID_REQUEST', 'endDate must be a valid YYYY-MM-DD date', false);
    if (endDate < startDate) throw typedError('INVALID_REQUEST', 'endDate must not be before startDate', false);
    const includeDone = valueOf(payload, 'includeDone', 'include_done') === true;
    const includeArchived = valueOf(payload, 'includeArchived', 'include_archived') === true;
    const entries = (await getTasksBySource(includeArchived ? 'all' : 'active'))
      .filter((task) => (includeDone || !task.isDone) && (includeArchived || !task.isArchived))
      .map((task) => ({ task, schedule: taskSchedule(task) }))
      .filter((e) => e.schedule.day != null && e.schedule.day >= startDate && e.schedule.day <= endDate)
      .sort(compareScheduled);
    const byDate = new Map(localDateRange(startDate, endDate).map((date) => [date, []]));
    for (const e of entries) {
      if (byDate.has(e.schedule.day)) byDate.get(e.schedule.day).push(compactTaskSummary(e.task));
    }
    return { startDate, endDate, dayBasis: 'calendar', timeZone: hostTimeZone(), days: Array.from(byDate.entries()).map((pair) => ({ date: pair[0], tasks: pair[1] })) };
  }

  // Each day lists timed work by time, then day-only work by title.
  function compareScheduled(a, b) {
    const timedFirst = (a.schedule.at == null) - (b.schedule.at == null);
    return timedFirst || Number(a.schedule.at || 0) - Number(b.schedule.at || 0) || String(a.task.title || '').localeCompare(String(b.task.title || ''));
  }

  async function taskFindStaleSchedule(payload) {
    payload = payload || {};
    const beforeDate = valueOf(payload, 'beforeDate', 'before_date');
    if (!isLocalDateString(beforeDate)) throw typedError('INVALID_REQUEST', 'beforeDate must be YYYY-MM-DD', false);
    const includeDueDay = valueOf(payload, 'includeDueDay', 'include_due_day') !== false;
    const includePlannedAt = valueOf(payload, 'includePlannedAt', 'include_planned_at') !== false;
    const includeCompleted = valueOf(payload, 'includeCompleted', 'include_completed') === true;
    const includeArchived = valueOf(payload, 'includeArchived', 'include_archived') === true;
    const tasks = (await getTasksBySource(includeArchived ? 'all' : 'active'))
      .filter((task) => (includeCompleted || !task.isDone) && (includeArchived || !task.isArchived))
      .map((task) => {
        const schedule = taskSchedule(task);
        const stale = schedule.day != null && schedule.day < beforeDate;
        return { task, staleDueDay: includeDueDay && isLocalDateString(task.dueDay) && task.dueDay < beforeDate, stalePlannedAt: includePlannedAt && stale && schedule.kind === 'timed' };
      })
      .filter((entry) => entry.staleDueDay || entry.stalePlannedAt)
      .map((entry) => Object.assign(compactTaskSummary(entry.task), { staleDueDay: entry.staleDueDay, stalePlannedAt: entry.stalePlannedAt }));
    return { beforeDate, tasks };
  }

  async function taskFindUnscheduledActive(payload) {
    payload = payload || {};
    const topLevelOnly = valueOf(payload, 'topLevelOnly', 'top_level_only') !== false;
    const missingEstimateOnly = valueOf(payload, 'missingEstimateOnly', 'missing_estimate_only') === true;
    const missingDueDateOnly = valueOf(payload, 'missingDueDateOnly', 'missing_due_date_only') === true;
    const includeProjectIds = valueOf(payload, 'includeProjectIds', 'include_project_ids') || [];
    const excludeProjectIds = valueOf(payload, 'excludeProjectIds', 'exclude_project_ids') || [];
    const includeTagIds = valueOf(payload, 'includeTagIds', 'include_tag_ids') || [];
    const excludeTagIds = valueOf(payload, 'excludeTagIds', 'exclude_tag_ids') || [];
    const tasks = (await getTasksBySource('active'))
      .filter((task) => !task.isDone && !task.isArchived)
      .filter((task) => taskSchedule(task).kind === 'none')
      .filter((task) => !topLevelOnly || !task.parentId)
      .filter((task) => !missingEstimateOnly || !Number.isFinite(Number(task.timeEstimate)) || Number(task.timeEstimate) <= 0)
      .filter((task) => !missingDueDateOnly || !task.dueDay)
      .filter((task) => includeProjectIds.length === 0 || includeProjectIds.includes(task.projectId))
      .filter((task) => excludeProjectIds.length === 0 || !excludeProjectIds.includes(task.projectId))
      .filter((task) => includeTagIds.length === 0 || includeTagIds.some((tagId) => (task.tagIds || []).includes(tagId)))
      .filter((task) => excludeTagIds.length === 0 || !excludeTagIds.some((tagId) => (task.tagIds || []).includes(tagId)))
      .map(compactTaskSummary);
    return { tasks };
  }

  async function taskMakePlannedAt(payload) {
    payload = payload || {};
    const date = payload.date;
    const time = payload.time || '09:00';
    const timezone = payload.timezone && payload.timezone !== 'local' ? payload.timezone : hostTimeZone();
    if (!isLocalDateString(date)) throw typedError('INVALID_REQUEST', 'date must be a valid YYYY-MM-DD date', false);
    if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(time)) throw typedError('INVALID_REQUEST', 'time must be HH:MM from 00:00 to 23:59', false);
    const resolved = resolveZonedWallTime(date, time, timezone, payload.disambiguation);
    const out = { plannedAt: resolved.ms, iso: new Date(resolved.ms).toISOString(), timezone };
    if (resolved.ambiguous) out.ambiguous = resolved.ambiguous;
    return out;
  }

  // Mirrors task-schedule.js taskAutoSchedule.
  const WEEKDAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  function freeSlot(day, estimateMs) {
    let start = day.nextMs;
    for (let moved = true; moved; ) {
      moved = false;
      for (const busy of day.busy) {
        if (start < busy[1] && start + estimateMs > busy[0]) { start = busy[1]; moved = true; }
      }
    }
    return start;
  }
  function nextDayStartMs(date, timezone) {
    const parts = date.split('-').map(Number);
    const next = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + 1));
    const nextDate = next.getUTCFullYear() + '-' + String(next.getUTCMonth() + 1).padStart(2, '0') + '-' + String(next.getUTCDate()).padStart(2, '0');
    for (const time of ['00:00', '01:00', '02:00']) {
      try { return resolveZonedWallTime(nextDate, time, timezone, 'earlier').ms; } catch (e) { /* try the next hour */ }
    }
    throw typedError('INVALID_REQUEST', 'cannot find the start of ' + nextDate + ' in ' + timezone, false);
  }
  function weekdayOf(dateStr) {
    const parts = dateStr.split('-').map(Number);
    return WEEKDAY_KEYS[new Date(parts[0], parts[1] - 1, parts[2]).getDay()];
  }
  async function taskAutoSchedule(payload) {
    payload = payload || {};
    const startDate = payload.startDate || payload.start_date;
    const endDate = payload.endDate || payload.end_date || startDate;
    if (!isLocalDateString(startDate)) throw typedError('INVALID_REQUEST', 'startDate must be a valid YYYY-MM-DD date', false);
    if (!isLocalDateString(endDate)) throw typedError('INVALID_REQUEST', 'endDate must be a valid YYYY-MM-DD date', false);
    if (endDate < startDate) throw typedError('INVALID_REQUEST', 'endDate must not be before startDate', false);
    const timezone = payload.timezone && payload.timezone !== 'local' ? payload.timezone : hostTimeZone();
    const capacityMs = Math.max(1, Number(valueOf(payload, 'capacityPerDayMinutes', 'capacity_per_day_minutes') || 240)) * 60000;
    const defaultEstimateMs = Math.max(1, Number(valueOf(payload, 'defaultEstimateMinutes', 'default_estimate_minutes') || 30)) * 60000;
    const workStart = payload.workStart || payload.work_start || (payload.workHours && payload.workHours[0] && payload.workHours[0].start) || '09:00';
    if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(workStart)) throw typedError('INVALID_REQUEST', 'workStart must be HH:MM', false);
    const workingDays = valueOf(payload, 'workingDays', 'working_days') || WEEKDAY_KEYS.slice(1).concat('sun');
    if (!Array.isArray(workingDays) || workingDays.some((day) => WEEKDAY_KEYS.indexOf(day) === -1)) throw typedError('INVALID_REQUEST', 'workingDays must list days out of ' + WEEKDAY_KEYS.join(', '), false);
    const dryRun = valueOf(payload, 'dryRun', 'dry_run') !== false || valueOf(payload, 'confirmApply', 'confirm_apply') !== true;

    const tasks = (await getTasksBySource('active')).filter((task) => !task.isDone && !task.isArchived);
    const parentIds = new Set(tasks.filter((task) => task.parentId).map((task) => task.parentId));
    const isLeaf = (task) => !parentIds.has(task.id) && !(Array.isArray(task.subTaskIds) && task.subTaskIds.length > 0);
    const estimateOf = (task) => (Number(task.timeEstimate) > 0 ? Number(task.timeEstimate) : defaultEstimateMs);
    const days = [];
    const skippedDays = [];
    for (const date of localDateRange(startDate, endDate).filter((d) => workingDays.indexOf(weekdayOf(d)) !== -1)) {
      let startMs;
      try {
        startMs = resolveZonedWallTime(date, workStart, timezone, 'earlier').ms;
      } catch (err) {
        if (err.code !== 'INVALID_REQUEST' || /time zone/.test(err.message)) throw err;
        skippedDays.push({ date, reason: 'workStart does not exist on this day (daylight saving change)' });
        continue;
      }
      days.push({ date, existingMs: 0, plannedMs: 0, busy: [], nextMs: startMs, endMs: nextDayStartMs(date, timezone) });
    }
    const dayByDate = new Map(days.map((day) => [day.date, day]));
    for (const task of tasks) {
      const schedule = taskSchedule(task);
      const day = schedule.day && dayByDate.get(schedule.day);
      if (!day || !isLeaf(task)) continue;
      day.existingMs += estimateOf(task);
      if (schedule.kind === 'timed') day.busy.push([schedule.at, schedule.at + estimateOf(task)]);
    }
    const topLevelOnly = !!(payload.rules && payload.rules.topLevelOnly);
    const candidates = tasks
      .filter((task) => taskSchedule(task).kind === 'none')
      .filter((task) => !topLevelOnly || !task.parentId)
      .filter((task) => !(payload.includeProjectIds && payload.includeProjectIds.length) || payload.includeProjectIds.includes(task.projectId))
      .filter((task) => !(payload.excludeProjectIds && payload.excludeProjectIds.length) || !payload.excludeProjectIds.includes(task.projectId))
      .sort((a, b) => String(a.title || '').localeCompare(String(b.title || '')));
    const candidateIds = new Set(candidates.map((task) => task.id));
    const updates = [];
    const skipped = [];
    for (const task of candidates) {
      if (!isLeaf(task)) {
        const children = tasks.filter((child) => child.parentId === task.id);
        if (!topLevelOnly || children.some((child) => taskSchedule(child).kind !== 'none')) {
          const reason = children.some((child) => candidateIds.has(child.id)) && !topLevelOnly ? 'subtasks_scheduled_instead' : 'has_scheduled_subtasks';
          skipped.push(Object.assign(compactTaskSummary(task), { reason }));
          continue;
        }
      }
      const estimateMs = estimateOf(task);
      let placed = null;
      for (const day of days) {
        if (day.existingMs + day.plannedMs + estimateMs > capacityMs) continue;
        const start = freeSlot(day, estimateMs);
        if (start + estimateMs > day.endMs) continue;
        placed = { day, start };
        break;
      }
      if (!placed) { skipped.push(Object.assign(compactTaskSummary(task), { reason: 'capacity_exhausted' })); continue; }
      const day = placed.day;
      const start = placed.start;
      day.busy.push([start, start + estimateMs]);
      day.nextMs = start + estimateMs;
      day.plannedMs += estimateMs;
      const patch = scheduleWrite({ dueWithTime: start }, task);
      updates.push({ taskId: task.id, dueWithTime: start, plannedAt: start, date: day.date, changes: Object.entries(patch).map((pair) => ({ field: pair[0], before: task[pair[0]] == null ? null : task[pair[0]], after: pair[1] })) });
    }
    const result = {
      dryRun, startDate, endDate, timezone, workingDays,
      capacity: days.map((day) => ({ date: day.date, existingMs: day.existingMs, plannedMs: day.plannedMs, capacityMs })),
      skippedDays,
      updates, scheduledCount: updates.length, skipped,
    };
    if (!dryRun) {
      const byId = new Map(tasks.map((task) => [task.id, task]));
      const entries = updates.map((update) => ({ taskId: update.taskId, patch: scheduleWrite({ dueWithTime: update.dueWithTime }, byId.get(update.taskId)) }));
      result.results = (await applyPatches(entries, byId, false)).results;
    }
    return result;
  }

  async function taskCompactNotes(payload) {
    payload = payload || {};
    const taskId = valueOf(payload, 'taskId', 'task_id');
    const replacementNotes = valueOf(payload, 'replacementNotes', 'replacement_notes');
    if (!taskId) throw typedError('INVALID_REQUEST', 'taskId is required', false);
    if (typeof replacementNotes !== 'string') throw typedError('INVALID_REQUEST', 'replacementNotes is required', false);
    const task = await findTask(taskId);
    if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + taskId + ' not found', false);
    const dryRun = valueOf(payload, 'dryRun', 'dry_run') !== false || valueOf(payload, 'confirmApply', 'confirm_apply') !== true;
    const oldLength = String(task.notes || '').length;
    const result = { dryRun, taskId, title: task.title, oldLength, newLength: replacementNotes.length, delta: replacementNotes.length - oldLength };
    if (!dryRun) {
      await PluginAPI.updateTask(taskId, { notes: replacementNotes });
      result.updated = true;
    }
    return result;
  }

  // Mirrors taskSchedule in plugin/bridge/actions/task-shape.js: dueWithTime,
  // then legacy plannedAt, then dueDay. A day-only task never gets a time.
  function validTimestamp(value) {
    if (value == null || value === '' || typeof value === 'boolean') return null;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  function taskSchedule(task) {
    const dueWithTime = validTimestamp(task.dueWithTime);
    if (dueWithTime != null) return { kind: 'timed', at: dueWithTime, day: localDateStr(new Date(dueWithTime)), source: 'dueWithTime' };
    const plannedAt = validTimestamp(task.plannedAt);
    if (plannedAt != null) return { kind: 'timed', at: plannedAt, day: localDateStr(new Date(plannedAt)), source: 'plannedAt' };
    if (isLocalDateString(task.dueDay)) return { kind: 'day', at: null, day: task.dueDay, source: 'dueDay' };
    return { kind: 'none', at: null, day: null, source: null };
  }
  function scheduleFields(task) {
    const schedule = taskSchedule(task);
    return { scheduleKind: schedule.kind, scheduledDay: schedule.day, scheduledAt: schedule.at };
  }
  // plannedAt stays as a compatibility field: the normalized time of a timed
  // task, null for day-only and unscheduled tasks.
  // Priorities are low, medium and high to callers and 1, 2 and 3 in the app,
  // as its own priority menu stores them. Older tasks can hold the names.
  const PRIORITY_NAMES = ['low', 'medium', 'high'];

  function priorityInput(value) {
    if (value === null) return null;
    const level = PRIORITY_NAMES.indexOf(value) + 1;
    if (level === 0) throw typedError('INVALID_REQUEST', 'priority must be low, medium, high or null', false);
    return level;
  }

  function priorityName(value) {
    if (PRIORITY_NAMES.includes(value)) return value;
    return PRIORITY_NAMES[value - 1] || null;
  }

  function compactTaskSummary(task) {
    const schedule = taskSchedule(task);
    return { id: task.id, title: task.title, projectId: task.projectId, parentId: task.parentId, dueDay: task.dueDay, dueWithTime: task.dueWithTime == null ? null : task.dueWithTime, plannedAt: schedule.at, scheduleKind: schedule.kind, scheduledDay: schedule.day, deadlineDay: task.deadlineDay == null ? null : task.deadlineDay, deadlineWithTime: task.deadlineWithTime == null ? null : task.deadlineWithTime, priority: priorityName(task.priority), timeEstimate: task.timeEstimate, isDone: !!task.isDone, isArchived: !!task.isArchived, notesLength: String(task.notes || '').length };
  }
  function hasSuspiciousDatesOrEstimates(task) {
    const tenYears = Date.now() + 10 * 365 * 86400000;
    const oneYearMs = 365 * 86400000;
    if (task.dueDay != null && !isLocalDateString(task.dueDay)) return true;
    for (const field of ['plannedAt', 'dueWithTime']) {
      const value = task[field];
      if (value != null && (!Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > tenYears)) return true;
    }
    if (task.timeEstimate != null && (!Number.isFinite(Number(task.timeEstimate)) || Number(task.timeEstimate) < 0 || Number(task.timeEstimate) > oneYearMs)) return true;
    return false;
  }
  // Mirrors task-shape.js: a real calendar date, and calendar-arithmetic days
  // (23 or 25 hours on DST changes).
  function isLocalDateString(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parts = value.split('-').map(Number);
    if (parts[0] < 1000) return false;
    const date = new Date(0);
    date.setUTCFullYear(parts[0], parts[1] - 1, parts[2]);
    return date.getUTCFullYear() === parts[0] && date.getUTCMonth() === parts[1] - 1 && date.getUTCDate() === parts[2];
  }
  function dayRangeMs(dateStr) {
    const parts = dateStr.split('-').map(Number);
    return [new Date(parts[0], parts[1] - 1, parts[2]).getTime(), new Date(parts[0], parts[1] - 1, parts[2] + 1).getTime()];
  }
  function appTodayDay(task, startOfNextDayDiffMs) {
    const dueWithTime = validTimestamp(task.dueWithTime);
    if (dueWithTime != null) return localDateStr(new Date(dueWithTime - (Number(startOfNextDayDiffMs) || 0)));
    return isLocalDateString(task.dueDay) ? task.dueDay : null;
  }
  function scheduleDayIn(schedule, startOfNextDayDiffMs) {
    if (schedule.kind !== 'timed') return schedule.day;
    return localDateStr(new Date(schedule.at - (Number(startOfNextDayDiffMs) || 0)));
  }
  // The app's logical day, read on every call; host clock without getDayContext.
  async function getDayContext() {
    if (typeof PluginAPI.getDayContext === 'function') {
      const ctx = await PluginAPI.getDayContext();
      if (ctx && isLocalDateString(ctx.todayStr)) return { todayStr: ctx.todayStr, startOfNextDayDiffMs: Number(ctx.startOfNextDayDiffMs) || 0, source: 'app' };
    }
    return { todayStr: localDateStr(new Date()), startOfNextDayDiffMs: 0, source: 'host-clock' };
  }
  async function taskDayContext() { return getDayContext(); }
  function hostTimeZone() { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'local'; }

  function localDateRange(startDate, endDate) {
    const dates = [];
    const parts = startDate.split('-').map(Number);
    const endMs = dayRangeMs(endDate)[0];
    for (let cursor = new Date(parts[0], parts[1] - 1, parts[2]); cursor.getTime() <= endMs; cursor.setDate(cursor.getDate() + 1)) {
      dates.push(localDateStr(cursor));
      if (localDateStr(cursor) === endDate) break;
    }
    return dates;
  }

  function zonedWallTimeToMs(dateStr, timeStr, timezone) {
    const dateParts = dateStr.split('-').map(Number);
    const timeParts = timeStr.split(':').map(Number);
    if (!timezone || timezone === 'local' || timezone === Intl.DateTimeFormat().resolvedOptions().timeZone) return new Date(dateParts[0], dateParts[1] - 1, dateParts[2], timeParts[0], timeParts[1]).getTime();
    const targetWall = Date.UTC(dateParts[0], dateParts[1] - 1, dateParts[2], timeParts[0], timeParts[1]);
    let guess = targetWall;
    for (let i = 0; i < 4; i++) {
      const parts = zonedDateParts(new Date(guess), timezone);
      const actualWall = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
      const delta = targetWall - actualWall;
      if (delta === 0) break;
      guess += delta;
    }
    return guess;
  }

  // Mirrors task-schedule.js: refuse a skipped wall time, and require
  // disambiguation for a repeated one.
  function zonedOffsetMs(ms, timezone) {
    const p = zonedDateParts(new Date(ms), timezone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - Math.floor(ms / 60000) * 60000;
  }
  function resolveZonedWallTime(dateStr, timeStr, timezone, disambiguation) {
    const d = dateStr.split('-').map(Number);
    const t = timeStr.split(':').map(Number);
    const wall = Date.UTC(d[0], d[1] - 1, d[2], t[0], t[1]);
    let candidates;
    try {
      const offsets = new Set([-86400000, 0, 86400000].map((shift) => zonedOffsetMs(wall + shift, timezone)));
      candidates = Array.from(new Set(Array.from(offsets).map((offset) => wall - offset)))
        .filter((ms) => { const p = zonedDateParts(new Date(ms), timezone); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) === wall; })
        .sort((a, b) => a - b);
    } catch (e) {
      throw typedError('INVALID_REQUEST', 'timezone ' + timezone + ' is not a known IANA time zone', false);
    }
    if (candidates.length === 0) throw typedError('INVALID_REQUEST', dateStr + ' ' + timeStr + ' does not exist in ' + timezone + ': the clocks skip it', false, { date: dateStr, time: timeStr, timezone });
    if (candidates.length === 1) return { ms: candidates[0], ambiguous: null };
    const earlier = candidates[0];
    const later = candidates[candidates.length - 1];
    if (disambiguation === 'earlier' || disambiguation === 'later') return { ms: disambiguation === 'earlier' ? earlier : later, ambiguous: { earlier, later, chosen: disambiguation } };
    throw typedError('INVALID_REQUEST', dateStr + ' ' + timeStr + ' happens twice in ' + timezone + '; pass disambiguation "earlier" or "later"', false, { earlier, later, timezone });
  }

  function zonedDateParts(date, timezone) {
    const formatter = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    const parts = Object.fromEntries(formatter.formatToParts(date).filter((part) => part.type !== 'literal').map((part) => [part.type, Number(part.value)]));
    return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute };
  }

  // Mirrors task-mutate.js: day-only on the logical Today, never an invented time.
  async function taskPlanToday(payload) {
    const taskIds = valueOf(payload || {}, 'taskIds', 'task_ids') || [];
    const tasksById = new Map((await getTasksBySource('active')).map((task) => [task.id, task]));
    const day = payload && payload.unplan ? null : await getDayContext();
    const entries = taskIds.map((taskId) => {
      const task = tasksById.get(taskId);
      if (!day) return { taskId, patch: clearPatch(task) };
      const schedule = task ? taskSchedule(task) : null;
      if (schedule && schedule.kind === 'timed' && scheduleDayIn(schedule, day.startOfNextDayDiffMs) === day.todayStr) return { taskId, patch: {}, note: 'already scheduled with a time today' };
      return { taskId, patch: dayOnlyPatch(task, day.todayStr) };
    });
    const out = await applyPatches(entries, tasksById, false);
    if (day) out.dayContext = day;
    return out;
  }

  async function taskAddTag(payload) {
    const taskId = valueOf(payload || {}, 'taskId', 'task_id');
    const tagId = valueOf(payload || {}, 'tagId', 'tag_id');
    if (!taskId || !tagId) throw typedError('INVALID_REQUEST', 'taskId and tagId are required', false);
    const task = await findTask(taskId);
    if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + taskId + ' not found', false);
    const tagIds = task.tagIds || [];
    if (tagIds.includes(tagId)) return { added: false };
    await PluginAPI.updateTask(taskId, { tagIds: tagIds.concat([tagId]) });
    return { added: true };
  }

  async function taskRemoveTag(payload) {
    const taskId = valueOf(payload || {}, 'taskId', 'task_id');
    const tagId = valueOf(payload || {}, 'tagId', 'tag_id');
    if (!taskId || !tagId) throw typedError('INVALID_REQUEST', 'taskId and tagId are required', false);
    const task = await findTask(taskId);
    if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + taskId + ' not found', false);
    const tagIds = task.tagIds || [];
    if (!tagIds.includes(tagId)) throw typedError('TAG_NOT_ON_TASK', 'Tag ' + tagId + ' not on task ' + taskId, false);
    await PluginAPI.updateTask(taskId, { tagIds: tagIds.filter((id) => id !== tagId) });
    return { removed: true };
  }

  async function taskMoveToProject(payload) {
    const taskId = valueOf(payload || {}, 'taskId', 'task_id');
    const projectId = valueOf(payload || {}, 'projectId', 'project_id');
    if (!taskId || !projectId) throw typedError('INVALID_REQUEST', 'taskId and projectId are required', false);
    const task = await findTask(taskId);
    if (!task) throw typedError('TASK_NOT_FOUND', 'Task ' + taskId + ' not found', false);
    if (task.parentId) throw typedError('TASK_IS_SUBTASK', 'Cannot move subtask ' + taskId, false, { parentId: task.parentId });
    if (typeof PluginAPI.getAllProjects === 'function') {
      const projects = await PluginAPI.getAllProjects();
      if (!projects.find((project) => project.id === projectId)) throw typedError('PROJECT_NOT_FOUND', 'Project ' + projectId + ' not found', false);
    }
    await PluginAPI.updateTask(taskId, { projectId });
    return { moved: true };
  }

  // Counts leaf tasks only: subtask time is rolled up into the parent's
  // timeSpentOnDay. Mirrors plugin/bridge/actions/task-mutate.js.
  async function taskWorklog(payload) {
    payload = payload || {};
    const startDate = valueOf(payload, 'startDate', 'start_date');
    const endDate = valueOf(payload, 'endDate', 'end_date') || startDate;
    for (const [name, value] of [['startDate', startDate], ['endDate', endDate]]) {
      if (value != null && !isLocalDateString(value)) throw typedError('INVALID_REQUEST', name + ' must be YYYY-MM-DD', false);
    }
    if (startDate && endDate && endDate < startDate) throw typedError('INVALID_REQUEST', 'endDate must not be before startDate', false);
    const projectId = valueOf(payload, 'projectId', 'project_id');
    const includeArchived = valueOf(payload, 'includeArchived', 'include_archived') === true;

    const tasks = (await PluginAPI.getTasks()).map((t) => Object.assign({}, t, { isArchived: false }));
    const coverage = { activeIncluded: true, archivedIncluded: false, complete: false, reason: 'archived tasks not requested; pass includeArchived:true' };
    if (includeArchived) {
      if (typeof PluginAPI.getArchivedTasks === 'function') {
        for (const t of await PluginAPI.getArchivedTasks()) tasks.push(Object.assign({}, t, { isArchived: true }));
        coverage.archivedIncluded = true;
        coverage.complete = true;
        delete coverage.reason;
      } else {
        coverage.reason = 'this Super Productivity runtime cannot read archived tasks';
      }
    }

    const parentIds = new Set(tasks.filter((t) => t.parentId).map((t) => t.parentId));
    const entries = [];
    for (const task of tasks) {
      if (parentIds.has(task.id) || (Array.isArray(task.subTaskIds) && task.subTaskIds.length > 0)) continue;
      if (projectId && task.projectId !== projectId) continue;
      for (const entry of normalizeWorklogEntries(task)) {
        if (startDate && entry.date < startDate) continue;
        if (endDate && entry.date > endDate) continue;
        entries.push({ date: entry.date, taskId: task.id, title: task.title, projectId: task.projectId, parentId: task.parentId || null, tagIds: task.tagIds || [], isArchived: task.isArchived, timeMs: entry.timeMs });
      }
    }
    entries.sort((a, b) => a.date.localeCompare(b.date) || String(a.title || '').localeCompare(String(b.title || '')) || a.taskId.localeCompare(b.taskId));
    return { entries, totalMs: entries.reduce((sum, entry) => sum + entry.timeMs, 0), coverage };
  }

  function normalizeWorklogEntries(task) {
    const raw = task.timeSpentOnDay || task.timeSpentByDay || task.timeSpentOnDayMap;
    if (!raw) return [];
    if (Array.isArray(raw)) {
      return raw
        .map((entry) => ({ date: entry.date || entry.day, timeMs: Number(entry.timeMs != null ? entry.timeMs : entry.timeSpent != null ? entry.timeSpent : entry.duration || 0) }))
        .filter((entry) => entry.date && entry.timeMs > 0);
    }
    return Object.entries(raw)
      .map((pair) => ({ date: pair[0], timeMs: Number(pair[1] || 0) }))
      .filter((entry) => entry.date && entry.timeMs > 0);
  }

  function mapTaskUpdate(item) {
    const data = {};
    const mappings = [
      ['title', 'title'], ['notes', 'notes'], ['isDone', 'is_done'], ['dueDay', 'due_day'], ['dueWithTime', 'due_with_time'], ['plannedAt', 'planned_at'],
      ['timeEstimate', 'time_estimate'], ['timeSpent', 'time_spent'], ['tagIds', 'tag_ids'], ['projectId', 'project_id'], ['priority', 'priority']
    ];
    for (const pair of mappings) {
      const value = valueOf(item, pair[0], pair[1]);
      if (value !== undefined) data[pair[0]] = pair[0] === 'dueDay' && value === '' ? null : value;
    }
    if (data.priority !== undefined) data.priority = priorityInput(data.priority);
    if (typeof data.isDone === 'boolean') data.doneOn = data.isDone ? Date.now() : null;
    return data;
  }

  function startOfTodayMs() {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  }


const UPDATE_ISSUE_PROVIDER = "[IssueProvider/API] Update IssueProvider";
const ADD_ISSUE_PROVIDER = "[IssueProvider/API] Add IssueProvider";
const GITEA_SCOPES = new Set(["all", "created-by-me", "assigned-to-me"]);

function assertDispatchActionAvailable() {
  if (typeof PluginAPI.dispatchAction !== "function") {
    throw typedError("UNSUPPORTED_ACTION", "PluginAPI.dispatchAction is required for issue provider tools", false);
  }
}

// Deterministic id: one Gitea provider per project. Re-running the call is a
// no-op because the reducer's addOne ignores an id that already exists.
function giteaProviderId(projectId) {
  return `mcp_gitea_${projectId}`;
}

function normalizeHost(value) {
  if (typeof value !== "string" || !/^https?:\/\/[^\s/@?#]+(?::[0-9]+)?\/?$/.test(value)) {
    throw typedError("INVALID_REQUEST", "host must be an http(s) URL", false);
  }
  return value.replace(/\/+$/, "");
}

function normalizeRepoFullname(value) {
  if (typeof value !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(value)) {
    throw typedError("INVALID_REQUEST", "repoFullname must look like owner/repo", false);
  }
  return value;
}

function normalizeScope(value) {
  if (value == null) return "all";
  if (!GITEA_SCOPES.has(value)) {
    throw typedError("INVALID_REQUEST", `scope must be one of ${[...GITEA_SCOPES].join(", ")}`, false);
  }
  return value;
}

// The token is read inside Super Productivity from a local file so it never
// travels through IPC request files, responses, or logs.
async function readTokenFile(tokenFile) {
  if (typeof tokenFile !== "string" || !tokenFile.startsWith("/")) {
    throw typedError("INVALID_REQUEST", "tokenFile must be an absolute path", false);
  }
  const result = await PluginAPI.executeNodeScript({
    script: `
      const fs = require('fs');
      const st = fs.statSync(args[0]);
      if ((st.mode & 0o077) !== 0) return { error: 'TOKEN_FILE_PERMISSIONS' };
      const token = fs.readFileSync(args[0], 'utf8').trim();
      if (!token) return { error: 'TOKEN_FILE_EMPTY' };
      return { token };
    `,
    args: [tokenFile],
    timeout: 5000,
  });
  if (result?.success === false) {
    throw typedError("TOKEN_FILE_UNREADABLE", "Could not read tokenFile", false);
  }
  const out = result?.result ?? result;
  if (out?.error === "TOKEN_FILE_PERMISSIONS") {
    throw typedError("TOKEN_FILE_PERMISSIONS", "tokenFile must not be readable by group or others (chmod 600)", false);
  }
  if (out?.error === "TOKEN_FILE_EMPTY" || !out?.token) {
    throw typedError("TOKEN_FILE_EMPTY", "tokenFile is empty", false);
  }
  return out.token;
}

function connection(provider) {
  const cfg = provider.host ? provider : (provider.pluginConfig || provider);
  return {
    id: provider.id, projectId: provider.defaultProjectId ?? provider.projectId,
    issueProviderKey: provider.issueProviderKey, isEnabled: provider.isEnabled,
    configFormat: provider.configFormat || (provider.pluginConfig ? "plugin" : "native"),
    pluginId: provider.pluginId,
    host: cfg.host, repoFullname: cfg.repoFullname, scope: cfg.scope,
    filterLabels: cfg.filterLabels || "", excludeLabels: cfg.excludeLabels || "",
    isAutoPoll: provider.isAutoPoll, isAutoAddToBacklog: provider.isAutoAddToBacklog,
    pollingMode: provider.pollingMode,
  };
}

async function readConnections() {
  if (typeof PluginAPI.getIssueProviderConnections !== "function") {
    throw typedError("UNSUPPORTED_ACTION", "Repository attachment requires an app build exposing PluginAPI.getIssueProviderConnections and allowing IssueProvider add/update actions", false);
  }
  return (await PluginAPI.getIssueProviderConnections()).filter(p => p.issueProviderKey === "GITEA").map(connection);
}

async function listConnections(payload = {}) {
  const all = await readConnections();
  return { connections: all.filter(p => !payload.projectId || p.projectId === payload.projectId) };
}

async function attachGitea(payload = {}) {
  assertDispatchActionAvailable();
  const projectId = payload.projectId;
  if (!projectId) throw typedError("INVALID_REQUEST", "projectId is required", false);
  if (!(await PluginAPI.getAllProjects()).some(p => p.id === projectId)) {
    throw typedError("PROJECT_NOT_FOUND", "Project does not exist", false);
  }
  const host = normalizeHost(payload.host);
  const repoFullname = normalizeRepoFullname(payload.repoFullname);
  const all = await readConnections();
  const candidates = all.filter(p => p.projectId === projectId);
  let existing;
  if (payload.providerId) {
    existing = candidates.find(p => p.id === payload.providerId);
    if (!existing) throw typedError("PROVIDER_NOT_FOUND", "providerId must identify a Gitea provider belonging to this project", false);
  } else {
    if (candidates.length > 1) throw typedError("AMBIGUOUS_PROVIDER", "Project has multiple Gitea providers; list connections and explicitly select providerId", false);
    existing = candidates[0];
    if (existing && (existing.host !== host || existing.repoFullname.toLowerCase() !== repoFullname.toLowerCase())) {
      throw typedError("REPOSITORY_CONFLICT", "Project is connected to another repository; select providerId explicitly to retarget it", false);
    }
  }
  const id = existing ? existing.id : giteaProviderId(projectId);
  if (!existing && all.some(p => p.id === id)) throw typedError("PROVIDER_ID_CONFLICT", "Generated provider id belongs to another project", false);
  const cfg = {
    host, repoFullname, scope: normalizeScope(payload.scope ?? existing?.scope),
    filterLabels: payload.filterLabels ?? existing?.filterLabels ?? "",
    excludeLabels: payload.excludeLabels ?? existing?.excludeLabels ?? "",
  };
  const settings = {
    isEnabled: true, defaultProjectId: projectId,
    isAutoPoll: payload.isAutoPoll ?? existing?.isAutoPoll ?? true,
    isAutoAddToBacklog: payload.isAutoAddToBacklog ?? existing?.isAutoAddToBacklog ?? false,
    pollingMode: payload.pollingMode ?? existing?.pollingMode ?? "whenProjectOpen",
  };
  if (!["whenProjectOpen", "always"].includes(settings.pollingMode)) throw typedError("INVALID_REQUEST", "Invalid pollingMode", false);
  const result = { issueProviderId: id, projectId, ...cfg, ...settings, operation: existing ? "update" : "create" };
  if (payload.dryRun !== false) return { ...result, dryRun: true };
  const token = await readTokenFile(payload.tokenFile);
  const changes = existing?.configFormat === "native"
    ? { ...settings, ...cfg, token }
    : { ...settings, pluginConfig: { ...cfg, token } };
  const action = existing ? {
    type: UPDATE_ISSUE_PROVIDER, issueProvider: { id, changes },
  } : {
    type: ADD_ISSUE_PROVIDER, issueProvider: {
      id, issueProviderKey: "GITEA", pluginId: "gitea-issue-provider",
      pinnedSearch: null, defaultTagIds: [], defaultNote: null,
      isIntegratedAddTaskBar: false, ...changes,
    },
  };
  action.meta = { isPersistent: true, entityType: "ISSUE_PROVIDER", entityId: id, opType: existing ? "UPD" : "CRT" };
  await PluginAPI.dispatchAction(action);
  const verified = (await readConnections()).find(p => p.id === id);
  if (!verified || verified.host !== host || verified.repoFullname !== repoFullname || Object.entries({ ...cfg, ...settings }).some(([k,v]) => (k === "defaultProjectId" ? verified.projectId : verified[k]) !== v)) {
    throw typedError("ATTACHMENT_NOT_VERIFIED", "Provider action was dispatched but the requested connection was not confirmed; reread connections before retrying", false);
  }
  return { ...result, dryRun: false, verified: true };
}


  const SYNC_WAIT_MS = 20000;
  const SYNC_NOTE = 'The app does not report whether the sync succeeded; check its sync icon. Nothing happens when no sync provider is set up.';

  function habitHistory(counters, payload) {
    const counterId = payload && (payload.counterId || payload.counter_id || payload.id);
    const startDate = payload && (payload.startDate || payload.start_date);
    const endDate = payload && (payload.endDate || payload.end_date);
    for (const pair of [['startDate', startDate], ['endDate', endDate]]) {
      if (pair[1] != null && !isLocalDateString(pair[1])) throw typedError('INVALID_REQUEST', pair[0] + ' must be a valid YYYY-MM-DD date', false);
    }
    if (startDate && endDate && endDate < startDate) throw typedError('INVALID_REQUEST', 'endDate must not be before startDate', false);
    let list = Array.isArray(counters) ? counters : [];
    if (counterId) {
      list = list.filter((counter) => counter && counter.id === counterId);
      if (list.length === 0) throw typedError('SIMPLE_COUNTER_NOT_FOUND', 'Simple counter ' + counterId + ' not found', false);
    }
    return list.map((counter) => ({
      id: counter.id, title: counter.title, type: counter.type,
      unit: counter.type === 'StopWatch' ? 'ms' : 'count',
      isEnabled: !!counter.isEnabled, isOn: !!counter.isOn,
      days: Object.entries(counter.countOnDay || {})
        .filter((pair) => (!startDate || pair[0] >= startDate) && (!endDate || pair[0] <= endDate))
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map((pair) => ({ date: pair[0], value: Number(pair[1]) })),
    }));
  }
  function noteView(note) {
    const out = { id: note.id, content: note.content, projectId: note.projectId == null ? null : note.projectId, isPinnedToToday: note.isPinnedToToday === true };
    if (note.created !== undefined) out.created = note.created;
    if (note.modified !== undefined) out.modified = note.modified;
    return out;
  }
  async function readNotes() {
    if (typeof PluginAPI.getAppState !== 'function') throw typedError('UNSUPPORTED_ACTION', 'Reading notes needs Local REST or PluginAPI.getAppState, which this Super Productivity runtime lacks', false);
    const state = await PluginAPI.getAppState();
    return Object.values((state && state.notes) || {}).filter(Boolean);
  }

  const handlers = {
    'task.create': taskCreate,
    'task.createWithSubtasks': taskCreateWithSubtasks,
    'task.list': taskList,
    'task.listArchived': taskArchivedList,
    'task.listCurrentContext': taskCurrentContextList,
    'task.get': taskGet,
    'task.update': taskUpdate,
    'task.setRecurrence': taskSetRecurrence,
    'task.updateRecurrence': taskUpdateRecurrence,
    'task.deleteRecurrence': taskDeleteRecurrence,
    'task.listRecurrences': taskListRecurrences,
    'task.getRecurrence': taskGetRecurrence,
    'task.complete': taskComplete,
    'task.uncomplete': taskUncomplete,
    'task.archive': taskArchive,
    'task.restore': taskRestore,
    'task.delete': taskDelete,
    'task.addTime': taskAddTime,
    'task.setTimeForDay': taskSetTimeForDay,
    'task.reorder': taskReorder,
    'task.reorderTasks': taskReorder,
    'task.start': taskStart,
    'task.stop': taskStop,
    'task.current': taskCurrent,
    'task.bulkComplete': taskBulkComplete,
    'task.bulkUpdate': taskBulkUpdate,
    'task.bulkReschedule': taskBulkReschedule,
    'task.clearScheduleForDay': taskClearScheduleForDay,
    'task.scheduleHealth': taskScheduleHealth,
    'task.scheduleRange': taskScheduleRange,
    'task.findStaleSchedule': taskFindStaleSchedule,
    'task.findUnscheduledActive': taskFindUnscheduledActive,
    'task.makePlannedAt': taskMakePlannedAt,
    'task.autoSchedule': taskAutoSchedule,
    'task.compactNotes': taskCompactNotes,
    'task.planToday': taskPlanToday,
    'task.addTag': taskAddTag,
    'task.removeTag': taskRemoveTag,
    'task.moveToProject': taskMoveToProject,
    'task.worklog': taskWorklog,
    'task.dayContext': taskDayContext,
    'project.list': async () => ({ projects: await PluginAPI.getAllProjects() }),
    'project.create': async (payload) => ({ projectId: await PluginAPI.addProject(payload || {}) }),
    'project.update': async (payload) => { await PluginAPI.updateProject(payload.projectId, payload.data || payload); return { updated: true }; },
    'issueProvider.listConnections': listConnections,
    'issueProvider.attachGitea': attachGitea,
    'tag.list': async () => ({ tags: await PluginAPI.getAllTags() }),
    'tag.create': async (payload) => ({ tagId: await PluginAPI.addTag(payload || {}) }),
    'tag.update': async (payload) => { await PluginAPI.updateTag(payload.tagId, payload.data || payload); return { updated: true }; },
    // Mirrors actions/note.js: notes from the plugin's app state.
    'note.list': async (payload) => {
      const projectId = payload && (payload.projectId || payload.project_id);
      const notes = (await readNotes())
        .filter((note) => !projectId || note.projectId === projectId)
        .filter((note) => !(payload && payload.pinnedToToday === true) || note.isPinnedToToday === true);
      return { notes: notes.map(noteView), via: 'plugin' };
    },
    'note.get': async (payload) => {
      const id = payload && (payload.noteId || payload.note_id || payload.id);
      if (!id) throw typedError('INVALID_REQUEST', 'noteId is required', false);
      const note = (await readNotes()).find((candidate) => candidate.id === id);
      if (!note) throw typedError('NOTE_NOT_FOUND', 'Note ' + id + ' not found', false);
      return { note: noteView(note), via: 'plugin' };
    },
    'note.create': async () => { throw typedError('UNSUPPORTED_ACTION', 'Changing notes needs Local REST (SP_LOCAL_REST_URL and SP_LOCAL_REST_TOKEN). Nothing was changed.', false); },
    'note.update': async () => { throw typedError('UNSUPPORTED_ACTION', 'Changing notes needs Local REST (SP_LOCAL_REST_URL and SP_LOCAL_REST_TOKEN). Nothing was changed.', false); },
    'note.delete': async () => { throw typedError('UNSUPPORTED_ACTION', 'Changing notes needs Local REST (SP_LOCAL_REST_URL and SP_LOCAL_REST_TOKEN). Nothing was changed.', false); },
    'notification.show': async (payload) => {
      const message = (payload && payload.message) || '';
      const rawType = String((payload && payload.type) || 'INFO').toUpperCase();
      const type = ['SUCCESS', 'INFO', 'WARNING', 'ERROR'].indexOf(rawType) === -1 ? 'INFO' : rawType;
      if (typeof PluginAPI.showSnack === 'function') await PluginAPI.showSnack({ msg: message, message, type });
      else console.log('[notification:' + type + '] ' + message);
      return { shown: true, type };
    },
    'notification.notify': async (payload) => {
      if (typeof PluginAPI.notify !== 'function') throw typedError('UNSUPPORTED_ACTION', 'PluginAPI.notify is not available in this Super Productivity runtime', false);
      await PluginAPI.notify({ title: (payload && payload.title) || 'Super Productivity MCP', message: (payload && payload.message) || '' });
      return { notified: true };
    },
    'counter.list': async () => {
      if (typeof PluginAPI.getAllCounters !== 'function') throw typedError('UNSUPPORTED_ACTION', 'PluginAPI.getAllCounters is not available in this Super Productivity runtime', false);
      return { counters: await PluginAPI.getAllCounters() };
    },
    'counter.get': async (payload) => {
      const id = (payload && (payload.id || payload.counterId || payload.counter_id));
      if (!id) throw typedError('INVALID_REQUEST', 'counter id is required', false);
      if (typeof PluginAPI.getCounter !== 'function') throw typedError('UNSUPPORTED_ACTION', 'PluginAPI.getCounter is not available in this Super Productivity runtime', false);
      return { id, value: await PluginAPI.getCounter(id) };
    },
    'counter.set': async (payload) => {
      const id = (payload && (payload.id || payload.counterId || payload.counter_id));
      if (!id) throw typedError('INVALID_REQUEST', 'counter id is required', false);
      const value = Number((payload && payload.value) || 0);
      if (typeof PluginAPI.setCounter !== 'function') throw typedError('UNSUPPORTED_ACTION', 'PluginAPI.setCounter is not available in this Super Productivity runtime', false);
      await PluginAPI.setCounter(id, value);
      return { id, value };
    },
    'counter.increment': async (payload) => {
      const id = (payload && (payload.id || payload.counterId || payload.counter_id));
      if (!id) throw typedError('INVALID_REQUEST', 'counter id is required', false);
      if (typeof PluginAPI.incrementCounter !== 'function') throw typedError('UNSUPPORTED_ACTION', 'PluginAPI.incrementCounter is not available in this Super Productivity runtime', false);
      return { id, value: await PluginAPI.incrementCounter(id, Number(payload && payload.delta != null ? payload.delta : 1)) };
    },
    'counter.decrement': async (payload) => {
      const id = (payload && (payload.id || payload.counterId || payload.counter_id));
      if (!id) throw typedError('INVALID_REQUEST', 'counter id is required', false);
      if (typeof PluginAPI.decrementCounter !== 'function') throw typedError('UNSUPPORTED_ACTION', 'PluginAPI.decrementCounter is not available in this Super Productivity runtime', false);
      return { id, value: await PluginAPI.decrementCounter(id, Number(payload && payload.delta != null ? payload.delta : 1)) };
    },
    'counter.delete': async (payload) => {
      const id = (payload && (payload.id || payload.counterId || payload.counter_id));
      if (!id) throw typedError('INVALID_REQUEST', 'counter id is required', false);
      if (typeof PluginAPI.deleteCounter !== 'function') throw typedError('UNSUPPORTED_ACTION', 'PluginAPI.deleteCounter is not available in this Super Productivity runtime', false);
      await PluginAPI.deleteCounter(id);
      return { id, deleted: true };
    },
    // Mirrors system.js: full simple-counter models per day; day writes need REST.
    'counter.history': async (payload) => {
      if (typeof PluginAPI.getAllSimpleCounters !== 'function') throw typedError('UNSUPPORTED_ACTION', 'PluginAPI.getAllSimpleCounters is not available in this Super Productivity runtime', false);
      return { counters: habitHistory(await PluginAPI.getAllSimpleCounters(), payload), via: 'plugin' };
    },
    'counter.setDay': async () => { throw typedError('UNSUPPORTED_ACTION', 'Setting a habit\'s value for a day needs Local REST (SP_LOCAL_REST_URL and SP_LOCAL_REST_TOKEN). Nothing was changed.', false); },
    'bridge.health': async () => ({ ok: true, message: 'bridge alive', dirs }),
    'bridge.checkConnection': async () => ({ ok: true, message: 'bridge alive', dirs }),
    'bridge.status': async () => ({ isReady: true, pluginVersion: '0.2.0', protocolVersion: PROTOCOL_VERSION }),
    'bridge.debugDirectories': async () => ({ ok: true, dirs }),
    'bridge.capabilities': async () => ({ supportedActions, pluginVersion: '0.2.0', protocolVersion: PROTOCOL_VERSION }),
    // Focus state comes from Local REST GET /focus, read by the MCP server.
    // The app resolves this for skipped and failed syncs too, so it only confirms
    // the request. Waiting is capped below the MCP server's default timeout.
    'bridge.triggerSync': async () => {
      if (typeof PluginAPI.triggerSync !== 'function') throw typedError('UNSUPPORTED_ACTION', 'PluginAPI.triggerSync is not available in this Super Productivity runtime', false);
      const sync = PluginAPI.triggerSync();
      let timer;
      const waited = new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), SYNC_WAIT_MS);
      });
      const finished = await Promise.race([sync.then(() => true), waited]);
      clearTimeout(timer);
      sync.catch(() => {});
      return { requested: true, finished, note: SYNC_NOTE };
    },
    'focus.state': async () => { throw typedError('UNSUPPORTED_ACTION', 'Reading focus state needs Local REST (SP_LOCAL_REST_URL and SP_LOCAL_REST_TOKEN)', false); },
  };

  const supportedActions = Object.freeze(Object.keys(handlers).sort());

  async function handleRequestFile(filePath) {
    let processingPath = null;
    let envelope = null;
    let responseId = 'err_' + Date.now();
    try {
      processingPath = await moveToProcessing(filePath);
      envelope = await readEnvelope(processingPath);
      responseId = envelope && envelope.id ? envelope.id : responseId;
      const invalid = validateEnvelope(envelope);
      if (invalid) {
        await writeEnvelopeAtomic(dirs.deadletter, responseId, envelope || {});
        await writeEnvelopeAtomic(dirs.outbox, responseId, makeErrResponse(responseId, invalid));
        return;
      }
      const fn = handlers[envelope.action];
      if (!fn) {
        await writeEnvelopeAtomic(dirs.outbox, envelope.id, makeErrResponse(envelope.id, typedError('UNSUPPORTED_ACTION', 'Unsupported action ' + envelope.action, false)));
        return;
      }
      const result = await fn(envelope.payload || {});
      await writeEnvelopeAtomic(dirs.outbox, envelope.id, makeOkResponse(envelope.id, result));
    } catch (error) {
      const e = error && error.code ? error : typedError('INTERNAL', (error && error.message) || 'Unknown bridge error', false);
      await writeEnvelopeAtomic(dirs.outbox, responseId, makeErrResponse(responseId, e));
    } finally {
      if (processingPath) {
        try { await removeFile(processingPath); } catch (e) {}
      }
    }
  }

  async function tick() {
    if (!dirs) return;
    const files = await listRequestFiles(dirs.inbox);
    for (const file of files) await handleRequestFile(file);
  }

  async function init() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    let delay = INITIAL_DELAY_MS;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        dirs = await setupDirectories();
        await cleanStaleFiles();
        pollTimer = setInterval(() => tick().catch((e) => console.error('MCP bridge tick error', e)), POLL_INTERVAL_MS);
        if (typeof window !== 'undefined') window.mcpBridge = { dirs, tick };
        console.log('MCP Bridge v2 ready', dirs);
        return;
      } catch (e) {
        console.error('MCP Bridge init attempt ' + attempt + '/' + MAX_RETRIES + ' failed:', e);
        if (attempt < MAX_RETRIES) {
          await new Promise((resolve) => setTimeout(resolve, delay));
          delay = Math.min(delay * 2, 10000);
        }
      }
    }
    console.error('MCP Bridge init failed after all retries');
  }

  setTimeout(init, 500);
})();
