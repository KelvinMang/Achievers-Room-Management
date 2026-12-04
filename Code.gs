/**
 * Achievers Room Finder — Google Apps Script backend
 *
 * Deploy as Web App (Execute as: Me, Who has access: Anyone).
 * Endpoints:
 *   ?mode=board&day=today|tomorrow&key=STAFF_KEY
 *   ?mode=availability&date=yyyy-MM-dd&start=HH:mm&end=HH:mm&key=STAFF_KEY&token=...
 *   POST { action:"loginAvailability", key, password } → { token }
 *   POST { action:"createAvailabilityEvent", key, token, roomId, date, start, end, title, calendars }
 *   ?mode=search&name=...&role=...&day=today|tomorrow&key=STAFF_KEY|TUTOR_KEY
 *
 * Public (no key): student role only, no lesson titles.
 * Tutor key: tutor search only (no floor board).
 * Staff key: student + tutor search + floor board.
 * Room availability: staff key + AVAILABILITY_PASSWORD (Script Property) + session token.
 * Availability merges Helios 13/F + Wan Chai (10/F) calendars for tracked rooms.
 * Student/tutor search also reads Helios, plus Wan Chai and Prince Edward.
 * Search hides events whose title/description/location contains Meeting or Consultation.
 * Creating events requires Make changes to events on Helios + Wan Chai calendars.
 *
 * Keep STAFF_KEY / TUTOR_KEY in sync with app.js.
 * Set Script Property AVAILABILITY_PASSWORD (do not commit the real password).
 */
var STAFF_KEY = "achievers-wc-staff-2026";
var TUTOR_KEY = "achievers-tutor";
var SCRIPT_TZ = "Asia/Hong_Kong";

var WAN_CHAI_CALENDAR_ID = "admin@achievershk.com";
var PRINCE_EDWARD_CALENDAR_ID =
  "c_28fff8f0d02e4c32dd8f2ddbdf058fd2218371f55f10e8c905e2f56b99d541f1@group.calendar.google.com";
var HELIOS_13F_CALENDAR_ID = "admissions@helios-edu.com";

var BOARD_FLOORS = ["13", "10", "8"];
// Tracked rooms for staff availability (Helios 13/F + WC 10/F cross-check)
var AVAIL_ROOMS = [
  "CEO",
  "1309A",
  "1309B",
  "1309C",
  "1309D",
  "1309E",
  "1309G",
  "1012B",
  "804D",
  "804F"
];
var AVAIL_GRID_START = "09:00";
var AVAIL_GRID_END = "21:00";
var AVAIL_DEFAULT_START = "09:00";
var AVAIL_DEFAULT_END = "18:00";
var AVAIL_SLOT_MINUTES = 30;
var AVAIL_TOKEN_TTL_SECONDS = 6 * 60 * 60;
var AVAIL_TOKEN_CACHE_PREFIX = "avail_tok_";
var SUBJECT_STOPWORDS = {
  igcse: true,
  alevel: true,
  as: true,
  a: true,
  level: true,
  gcse: true,
  gc: true,
  cie: true,
  ib: true,
  ibdp: true,
  dp: true,
  esat: true,
  tmat: true,
  pat: true,
  ucat: true,
  lnat: true,
  bmat: true,
  tsa: true,
  step: true,
  maths: true,
  math: true,
  mathematics: true,
  english: true,
  biology: true,
  chemistry: true,
  physics: true,
  econ: true,
  economics: true,
  psychology: true,
  history: true,
  geography: true,
  chinese: true,
  french: true,
  spanish: true,
  academic: true,
  tutorial: true,
  summer: true,
  higher: true,
  foundation: true,
  personal: true,
  statement: true,
  portfolio: true,
  class: true,
  classes: true,
  workshop: true,
  workshops: true,
  online: true,
  cancelled: true,
  student: true,
  students: true,
  tutor: true,
  teacher: true,
  wc: true,
  pe: true,
  y7: true,
  y8: true,
  y9: true,
  y10: true,
  y11: true,
  y12: true,
  y13: true,
  room: true,
  flat: true,
  meeting: true,
  meetings: true,
  consultation: true,
  consultations: true,
  ceo: true
};

var PAREN_NOISE = {
  online: true,
  cancelled: true,
  wc: true,
  pe: true
};

var JSONP_CALLBACK = "";
var FRAME_RID = "";

function doGet(e) {
  JSONP_CALLBACK = sanitizeJsonpCallback(e && e.parameter && e.parameter.callback);
  FRAME_RID = sanitizeFrameRid(e && e.parameter && e.parameter.rid);
  try {
    var params = (e && e.parameter) || {};
    var mode = String(params.mode || "search").toLowerCase().trim();
    var access = resolveAccess(params);

    if (mode === "board") {
      if (!access.staff) {
        return json({ error: "Staff access required", floors: null });
      }
      return json(buildBoard(params));
    }

    if (mode === "availability") {
      if (!access.staff) {
        return json({ error: "Staff access required", authRequired: true, rooms: null });
      }
      if (!isValidAvailToken(params && params.token)) {
        return json({ error: "Password required", authRequired: true, rooms: null });
      }
      return json(buildAvailability(params));
    }

    return json(runSearch(params, access));
  } catch (err) {
    return json({
      error: String((err && err.message) || err || "Calendar request failed"),
      results: [],
      choices: [],
      floors: null
    });
  }
}

function sanitizeJsonpCallback(value) {
  var cb = String(value || "");
  if (/^cb_\d+_\d+$/.test(cb)) return cb;
  return "";
}

function sanitizeFrameRid(value) {
  var rid = String(value || "");
  if (/^r\d+_\d+$/.test(rid)) return rid;
  return "";
}

function doPost(e) {
  JSONP_CALLBACK = "";
  FRAME_RID = "";
  var body = {};
  try {
    if (e && e.postData && e.postData.contents) {
      body = JSON.parse(e.postData.contents) || {};
    }
  } catch (err) {
    return json({ error: "Invalid request body" });
  }

  var action = String(body.action || "").trim();
  if (action === "loginAvailability") {
    return json(loginAvailability(body));
  }
  if (action === "createAvailabilityEvent") {
    return json(createAvailabilityEvent(body));
  }

  return json({ error: "Unknown action" });
}

function resolveAccess(params) {
  var key = String((params && params.key) || "").trim();
  var staff = !!STAFF_KEY && key === STAFF_KEY;
  var tutor = !!TUTOR_KEY && key === TUTOR_KEY;
  return {
    staff: staff,
    tutor: tutor,
    // Staff can search both roles; tutor key is tutor-only.
    canSearchTutor: staff || tutor,
    canSearchStudent: staff || (!staff && !tutor)
  };
}

function getAvailabilityPassword() {
  try {
    return String(PropertiesService.getScriptProperties().getProperty("AVAILABILITY_PASSWORD") || "").trim();
  } catch (err) {
    return "";
  }
}

function loginAvailability(body) {
  var key = String((body && body.key) || "").trim();
  var password = String((body && body.password) || "").trim();
  var expected = getAvailabilityPassword();

  if (!STAFF_KEY || key !== STAFF_KEY) {
    return { error: "Staff access required", authRequired: true };
  }
  if (!expected) {
    return {
      error: "AVAILABILITY_PASSWORD is not set in Script Properties",
      authRequired: true
    };
  }
  if (password !== expected) {
    return { error: "Incorrect password", authRequired: true };
  }

  var token =
    Utilities.getUuid().replace(/-/g, "") +
    Utilities.getUuid().replace(/-/g, "").slice(0, 16);
  CacheService.getScriptCache().put(AVAIL_TOKEN_CACHE_PREFIX + token, "1", AVAIL_TOKEN_TTL_SECONDS);

  return {
    ok: true,
    token: token,
    expiresInSeconds: AVAIL_TOKEN_TTL_SECONDS
  };
}

function isValidAvailToken(token) {
  var t = String(token || "").trim();
  if (!t) return false;
  try {
    return !!CacheService.getScriptCache().get(AVAIL_TOKEN_CACHE_PREFIX + t);
  } catch (err) {
    return false;
  }
}

function createAvailabilityEvent(body) {
  var key = String((body && body.key) || "").trim();
  if (!STAFF_KEY || key !== STAFF_KEY) {
    return { error: "Staff access required", authRequired: true };
  }
  if (!isValidAvailToken(body && body.token)) {
    return { error: "Password required", authRequired: true };
  }

  var roomId = String((body && body.roomId) || "").trim();
  if (/^ceo$/i.test(roomId)) {
    roomId = "CEO";
  } else {
    roomId = roomId.toUpperCase();
  }
  if (AVAIL_ROOMS.indexOf(roomId) < 0) {
    return { error: "Unknown room" };
  }

  var dateStr = requireAvailDate(body && body.date);
  if (!dateStr) {
    return { error: "Valid date is required (yyyy-MM-dd)" };
  }
  var startStr = normalizeAvailTime(body && body.start, "");
  var endStr = normalizeAvailTime(body && body.end, "");
  if (!startStr || !endStr) {
    return { error: "Start and end times are required" };
  }

  var startMin = timeToMinutes(startStr);
  var endMin = timeToMinutes(endStr);
  var gridStart = timeToMinutes(AVAIL_GRID_START);
  var gridEnd = timeToMinutes(AVAIL_GRID_END);
  if (endMin <= startMin) {
    return { error: "End time must be after start time" };
  }
  if (startMin < gridStart || endMin > gridEnd) {
    return { error: "Time must be within " + AVAIL_GRID_START + "–" + AVAIL_GRID_END };
  }

  var rawTitle = String((body && body.title) || "").replace(/\s+/g, " ").trim();
  if (!rawTitle) {
    return { error: "Event title is required" };
  }

  var calendars = normalizeCreateCalendars(body && body.calendars);
  if (!calendars.length) {
    return { error: "Select at least one calendar" };
  }

  var locationLabel = buildAvailCreateLocation(roomId);
  var savedTitle = buildAvailCreateTitle(roomId, rawTitle);
  var start;
  var end;
  try {
    start = parseDateTimeInTz(dateStr, startStr);
    end = parseDateTimeInTz(dateStr, endStr);
  } catch (err) {
    return { error: "Invalid date/time" };
  }
  if (!(start instanceof Date) || isNaN(start.getTime()) || !(end instanceof Date) || isNaN(end.getTime())) {
    return { error: "Invalid date/time" };
  }
  var created = [];
  var errors = [];

  calendars.forEach(function (calKey) {
    var calId =
      calKey === "helios" ? HELIOS_13F_CALENDAR_ID : WAN_CHAI_CALENDAR_ID;
    try {
      var cal = CalendarApp.getCalendarById(calId);
      if (!cal) {
        errors.push(calKey + ": calendar not found or not shared");
        return;
      }
      var ev = cal.createEvent(savedTitle, start, end, {
        location: locationLabel
      });
      // Ensure Location is set even if the calendar ignores options.
      try {
        ev.setLocation(locationLabel);
      } catch (locErr) {
        /* ignore */
      }
      created.push({
        calendar: calKey,
        id: ev.getId(),
        title: savedTitle,
        location: locationLabel
      });
    } catch (err) {
      errors.push(
        calKey +
          ": " +
          (err && err.message ? err.message : "could not create event")
      );
    }
  });

  if (!created.length) {
    return {
      error:
        errors.join("; ") ||
        "Could not create event — check calendar write access for the script owner"
    };
  }

  return {
    ok: true,
    title: savedTitle,
    location: locationLabel,
    date: dateStr,
    start: startStr,
    end: endStr,
    roomId: roomId,
    created: created,
    warnings: errors.length ? errors : undefined
  };
}

function normalizeCreateCalendars(raw) {
  var list = [];
  if (Object.prototype.toString.call(raw) !== "[object Array]") {
    return list;
  }
  var seen = {};
  raw.forEach(function (item) {
    var key = String(item || "")
      .toLowerCase()
      .trim();
    if (key !== "helios" && key !== "wc10") return;
    if (seen[key]) return;
    seen[key] = true;
    list.push(key);
  });
  return list;
}

function buildAvailCreateTitle(roomId, rawTitle) {
  var title = String(rawTitle || "").trim();
  var prefix =
    roomId === "CEO" ? "CEO Room" : String(roomId || "").toUpperCase();
  var re = new RegExp("^" + prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*:", "i");
  if (re.test(title)) {
    return title.replace(re, prefix + ":");
  }
  return prefix + ": " + title;
}

function buildAvailCreateLocation(roomId) {
  var id = String(roomId || "").trim();
  var label = availRoomLabel(id);
  if (id === "CEO" || /^1309/i.test(id)) {
    return label + ", 13/F";
  }
  if (/^1012/i.test(id)) {
    return label + ", 10/F";
  }
  if (/^804/i.test(id)) {
    return label + ", 8/F";
  }
  return label;
}

// ===== Board =====

function calendarGuestText(ev) {
  var parts = [];
  try {
    var guests = ev.getGuestList() || [];
    guests.forEach(function (guest) {
      parts.push(guest.getName() || "");
      parts.push(guest.getEmail() || "");
    });
  } catch (err) {
    return "";
  }
  return parts.join(" ");
}

function roomIdFromLabel(text) {
  var value = String(text || "").trim();
  if (!value) return null;
  var availId = matchAvailRoom("", "", value);
  if (availId) return availId;
  // Helios room resources are sometimes named just "A" or "Room A".
  if (/^[A-EGa-eg]$/i.test(value)) return "1309" + value.toUpperCase();
  var labeled = value.match(/^(?:room|rm)\s*([A-EGa-eg])$/i);
  if (labeled) return "1309" + String(labeled[1]).toUpperCase();
  return null;
}

function roomIdFromGuests(ev) {
  try {
    var guests = ev.getGuestList() || [];
    for (var i = 0; i < guests.length; i++) {
      var id = roomIdFromLabel(guests[i].getName()) || roomIdFromLabel(guests[i].getEmail());
      if (id) return id;
    }
  } catch (err) {
    return null;
  }
  return null;
}

function roomFromBoardEvent(title, desc, location, guestText, calendarId, ev) {
  var extra = [location || "", guestText || ""].join(" ");
  // Prefer a real room code such as 1309A anywhere in the event, including a booked room resource.
  var availId = matchAvailRoom(title, desc, extra) || roomIdFromLabel(location) || roomIdFromGuests(ev);
  if (availId) return formatSearchRoomFromAvailId(availId);

  var fromFields = extractRoomForSearch(title, desc, location, calendarId);
  if (fromFields && fromFields.raw && fromFields.raw !== "TBC") return fromFields;

  var fromGuest = extractRoom("", guestText || "", "");
  if (fromGuest && fromGuest.raw && fromGuest.raw !== "TBC") return fromGuest;
  return { raw: "TBC", formatted: "TBC" };
}

function buildBoard(params) {
  var day = normalizeDay(params && params.day);
  var range = dayRange(day);
  var floors = { "13": [], "10": [], "8": [] };
  // 13/F includes Helios rooms 1309A and 1309B, which are often only on the Helios calendar.
  var events = getEventsForCalendars(
    [WAN_CHAI_CALENDAR_ID, HELIOS_13F_CALENDAR_ID],
    range.start,
    range.end
  );
  var seen = {};

  events.forEach(function (item) {
    var ev = item.ev;
    var title = ev.getTitle() || "";
    if (isCancelled(title)) return;

    var desc = ev.getDescription() || "";
    var locationField = ev.getLocation() || "";
    var guestText = calendarGuestText(ev);
    var combinedLower = (title + " " + desc + " " + locationField + " " + guestText).toLowerCase();
    var roomData = roomFromBoardEvent(title, desc, locationField, guestText, item.id, ev);
    var hasRoom = roomData && roomData.raw && roomData.raw !== "TBC";
    // A booked room stays on the board even if the description also says Online or Zoom.
    if (!hasRoom && isOnline(combinedLower)) return;
    if (!hasRoom) return;

    var floor = floorFromRoom(roomData.raw);
    if (!floors.hasOwnProperty(floor)) return;

    var dedupeKey = [
      ev.getStartTime() ? ev.getStartTime().getTime() : "",
      ev.getEndTime() ? ev.getEndTime().getTime() : "",
      String(roomData.raw || "").toUpperCase(),
      String(title || "")
        .toLowerCase()
        .replace(/\s+/g, " ")
        .trim()
    ].join("|");
    if (seen[dedupeKey]) return;
    seen[dedupeKey] = true;

    floors[floor].push({
      title: title,
      student: extractStudentDisplayName(title, desc),
      start: ev.getStartTime(),
      end: ev.getEndTime(),
      room: roomData.raw,
      roomFormatted: roomData.formatted
    });
  });

  BOARD_FLOORS.forEach(function (f) {
    floors[f].sort(function (a, b) {
      return new Date(a.start) - new Date(b.start);
    });
  });

  return {
    day: day,
    date: Utilities.formatDate(range.start, SCRIPT_TZ, "yyyy-MM-dd"),
    floors: floors
  };
}

// ===== Room availability (Helios 13/F + Wan Chai 10/F cross-check) =====

function buildAvailability(params) {
  var dateStr = normalizeAvailDate(params && params.date);
  var queryStartStr = normalizeAvailTime(params && params.start, AVAIL_DEFAULT_START);
  var queryEndStr = normalizeAvailTime(params && params.end, AVAIL_DEFAULT_END);

  if (timeToMinutes(queryEndStr) <= timeToMinutes(queryStartStr)) {
    queryEndStr = AVAIL_DEFAULT_END;
    if (timeToMinutes(queryEndStr) <= timeToMinutes(queryStartStr)) {
      queryStartStr = AVAIL_DEFAULT_START;
    }
  }

  var queryStart = parseDateTimeInTz(dateStr, queryStartStr);
  var queryEnd = parseDateTimeInTz(dateStr, queryEndStr);

  var now = new Date();
  var todayStr = Utilities.formatDate(now, SCRIPT_TZ, "yyyy-MM-dd");
  var nowLabel = Utilities.formatDate(now, SCRIPT_TZ, "HH:mm");
  var isToday = dateStr === todayStr;

  var slots = buildTimeSlots(AVAIL_GRID_START, AVAIL_GRID_END, AVAIL_SLOT_MINUTES);
  var roomEvents = collectAvailRoomEvents(dateStr);
  var todayRoomEvents = isToday ? roomEvents : collectAvailRoomEvents(todayStr);

  var rooms = AVAIL_ROOMS.map(function (id) {
    var dayList = roomEvents[id] || [];
    var todayList = todayRoomEvents[id] || [];
    var overlapping = dayList.filter(function (ev) {
      return datesOverlap(ev.start, ev.end, queryStart, queryEnd);
    });
    var nowStatus = computeNowStatus(todayList, now);
    var dayConflict = roomEventsHaveConflict(dayList);
    var todayConflict = roomEventsHaveConflict(todayList);
    if (nowStatus) {
      nowStatus.hasConflict = countEventsAt(todayList, now) > 1;
    }

    return {
      id: id,
      label: availRoomLabel(id),
      status: overlapping.length ? "busy" : "available",
      hasConflict: dayConflict,
      todayHasConflict: todayConflict,
      events: overlapping.map(serializeAvailEvent),
      dayEvents: dayList.map(serializeAvailEvent),
      todayEvents: todayList.map(serializeAvailEvent),
      now: nowStatus
    };
  });

  var grid = {};
  var gridMeta = {};
  var gridConflict = {};
  AVAIL_ROOMS.forEach(function (id) {
    grid[id] = slots.map(function () {
      return false;
    });
    gridMeta[id] = slots.map(function () {
      return null;
    });
    gridConflict[id] = slots.map(function () {
      return false;
    });

    var dayList = roomEvents[id] || [];
    var daySpans = dayList.map(function (ev) {
      return {
        ev: ev,
        start: timeToMinutes(ev.startLabel),
        end: timeToMinutes(ev.endLabel)
      };
    });
    daySpans.forEach(function (span) {
      slots.forEach(function (slot, idx) {
        var slotStart = timeToMinutes(slot);
        var slotEnd = slotStart + AVAIL_SLOT_MINUTES;
        if (span.start < slotEnd && span.end > slotStart) {
          grid[id][idx] = true;
          if (!gridMeta[id][idx]) {
            gridMeta[id][idx] = serializeAvailEvent(span.ev);
          }
        }
      });
    });

    // Conflict only when two bookings truly overlap in time within the slot —
    // not when back-to-back lessons merely share the same 30-min bucket.
    slots.forEach(function (slot, idx) {
      var slotStart = timeToMinutes(slot);
      var slotEnd = slotStart + AVAIL_SLOT_MINUTES;
      var hits = [];
      daySpans.forEach(function (span) {
        if (span.start < slotEnd && span.end > slotStart) hits.push(span.ev);
      });
      for (var i = 0; i < hits.length; i++) {
        for (var j = i + 1; j < hits.length; j++) {
          if (availEventsOverlapByMinute(hits[i], hits[j])) {
            gridConflict[id][idx] = true;
            return;
          }
        }
      }
    });
  });

  return {
    date: dateStr,
    start: queryStartStr,
    end: queryEndStr,
    today: todayStr,
    now: nowLabel,
    isToday: isToday,
    gridStart: AVAIL_GRID_START,
    gridEnd: AVAIL_GRID_END,
    rooms: rooms,
    slots: slots,
    grid: grid,
    gridMeta: gridMeta,
    gridConflict: gridConflict
  };
}

function collectAvailRoomEvents(dateStr) {
  var dayStart = parseDateTimeInTz(dateStr, "00:00");
  var dayEnd = parseDateTimeInTz(dateStr, "23:59");
  dayEnd.setSeconds(59, 999);

  var roomEvents = {};
  AVAIL_ROOMS.forEach(function (id) {
    roomEvents[id] = [];
  });

  // Helios 13/F is primary; Wan Chai 10/F catches rooms booked only on that calendar.
  var events = getEventsForCalendars(
    [HELIOS_13F_CALENDAR_ID, WAN_CHAI_CALENDAR_ID],
    dayStart,
    dayEnd
  );
  var seen = {};

  events.forEach(function (item) {
    var ev = item.ev;
    var title = ev.getTitle() || "";
    if (isCancelled(title)) return;

    var desc = ev.getDescription() || "";
    var locationField = ev.getLocation() || "";
    var roomId = matchAvailRoom(title, desc, locationField);
    if (!roomId || !roomEvents.hasOwnProperty(roomId)) return;

    var evStart = ev.getStartTime();
    var evEnd = ev.getEndTime();
    var key = availEventDedupeKey(roomId, title, evStart, evEnd);
    if (seen[key]) return;
    seen[key] = true;

    var source =
      String(item.id || "") === HELIOS_13F_CALENDAR_ID ? "helios" : "wc10";

    roomEvents[roomId].push({
      title: title,
      start: evStart,
      end: evEnd,
      startLabel: Utilities.formatDate(evStart, SCRIPT_TZ, "HH:mm"),
      endLabel: Utilities.formatDate(evEnd, SCRIPT_TZ, "HH:mm"),
      source: source
    });
  });

  AVAIL_ROOMS.forEach(function (id) {
    roomEvents[id].sort(function (a, b) {
      return new Date(a.start) - new Date(b.start);
    });
  });

  return roomEvents;
}

function availEventDedupeKey(roomId, title, start, end) {
  var normTitle = String(title || "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  return [
    roomId,
    start.getTime(),
    end.getTime(),
    normTitle
  ].join("|");
}

function serializeAvailEvent(ev) {
  var row = {
    title: ev.title,
    start: ev.startLabel,
    end: ev.endLabel
  };
  if (ev.source) row.source = ev.source;
  return row;
}

function roomEventsHaveConflict(events) {
  var list = events || [];
  for (var i = 0; i < list.length; i++) {
    for (var j = i + 1; j < list.length; j++) {
      if (availEventsOverlapByMinute(list[i], list[j])) {
        return true;
      }
    }
  }
  return false;
}

function availEventsOverlapByMinute(a, b) {
  if (!a || !b) return false;

  var aStart = timeToMinutes(
    a.startLabel || Utilities.formatDate(a.start, SCRIPT_TZ, "HH:mm")
  );
  var aEnd = timeToMinutes(
    a.endLabel || Utilities.formatDate(a.end, SCRIPT_TZ, "HH:mm")
  );
  var bStart = timeToMinutes(
    b.startLabel || Utilities.formatDate(b.start, SCRIPT_TZ, "HH:mm")
  );
  var bEnd = timeToMinutes(
    b.endLabel || Utilities.formatDate(b.end, SCRIPT_TZ, "HH:mm")
  );

  // Strict comparison keeps adjacent bookings conflict-free:
  // 16:15–17:15 followed by 17:15–18:45 is not an overlap.
  return aStart < bEnd && aEnd > bStart;
}

function countEventsAt(events, instant) {
  var t = instant.getTime();
  var count = 0;
  (events || []).forEach(function (ev) {
    if (ev.start.getTime() <= t && t < ev.end.getTime()) count += 1;
  });
  return count;
}

function mergeBusyIntervals(events) {
  var intervals = (events || [])
    .map(function (ev) {
      return { start: new Date(ev.start).getTime(), end: new Date(ev.end).getTime(), title: ev.title };
    })
    .filter(function (iv) {
      return iv.end > iv.start;
    })
    .sort(function (a, b) {
      return a.start - b.start;
    });

  if (!intervals.length) return [];

  var merged = [intervals[0]];
  for (var i = 1; i < intervals.length; i++) {
    var cur = intervals[i];
    var last = merged[merged.length - 1];
    if (cur.start <= last.end) {
      if (cur.end > last.end) last.end = cur.end;
      if (!last.title && cur.title) last.title = cur.title;
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

function computeNowStatus(dayEvents, now) {
  var nowMs = now.getTime();
  var merged = mergeBusyIntervals(dayEvents);

  for (var i = 0; i < merged.length; i++) {
    var iv = merged[i];
    if (iv.start <= nowMs && nowMs < iv.end) {
      var active = null;
      for (var j = 0; j < dayEvents.length; j++) {
        var ev = dayEvents[j];
        if (ev.start.getTime() <= nowMs && nowMs < ev.end.getTime()) {
          active = ev;
          break;
        }
      }
      return {
        status: "busy",
        until: Utilities.formatDate(new Date(iv.end), SCRIPT_TZ, "HH:mm"),
        summary: "Busy until " + Utilities.formatDate(new Date(iv.end), SCRIPT_TZ, "HH:mm"),
        eventTitle: active ? active.title : iv.title || ""
      };
    }
    if (iv.start > nowMs) {
      return {
        status: "available",
        until: Utilities.formatDate(new Date(iv.start), SCRIPT_TZ, "HH:mm"),
        summary: "Free until " + Utilities.formatDate(new Date(iv.start), SCRIPT_TZ, "HH:mm"),
        eventTitle: ""
      };
    }
  }

  return {
    status: "available",
    until: null,
    summary: "Free for the rest of today",
    eventTitle: ""
  };
}

function availRoomLabel(id) {
  if (id === "CEO") return "CEO Room";
  return id;
}

function matchAvailRoom(title, desc, location) {
  var text = [title, location, desc].join(" ");
  if (!text) return null;

  // Explicit tracked room codes (order: longer / specific first)
  var codeMatch = String(text).match(/\b(1309)\s*(?:Room\s*)?([A-EGa-eg])\b/i);
  if (codeMatch) {
    return "1309" + String(codeMatch[2]).toUpperCase();
  }

  if (/\b1012\s*(?:Room\s*)?B\b/i.test(text) || /\b1012B\b/i.test(text)) {
    return "1012B";
  }

  if (/\b804\s*(?:Room\s*)?D\b/i.test(text) || /\b804D\b/i.test(text)) {
    return "804D";
  }

  if (/\b804\s*(?:Room\s*)?F\b/i.test(text) || /\b804F\b/i.test(text)) {
    return "804F";
  }

  // Helios titles often use "CEO Room: …"
  if (/\bCEO\s*Room\b/i.test(text) || /(^|[\s:])CEO\s*:/i.test(text)) {
    return "CEO";
  }

  // Short Helios form: "Room B: …" → 1309B (only when no other floor room code)
  if (/\b(?:1012|804|1309)\b/i.test(text)) {
    return null;
  }
  var shortRoom = String(text).match(/(?:^|[\s:])Room\s*([A-EGa-eg])\b/i);
  if (shortRoom) {
    return "1309" + String(shortRoom[1]).toUpperCase();
  }

  return null;
}

function normalizeAvailDate(raw) {
  var s = String(raw || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return Utilities.formatDate(new Date(), SCRIPT_TZ, "yyyy-MM-dd");
}

function requireAvailDate(raw) {
  var s = String(raw || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return null;
}

function normalizeAvailTime(raw, fallback) {
  var s = String(raw || "").trim();
  var m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  var h = parseInt(m[1], 10);
  var min = parseInt(m[2], 10);
  if (isNaN(h) || isNaN(min) || h < 0 || h > 23 || min < 0 || min > 59) return fallback;
  if (min < 15) {
    min = 0;
  } else if (min < 45) {
    min = 30;
  } else {
    min = 0;
    h = (h + 1) % 24;
  }
  return pad2(h) + ":" + pad2(min);
}

function pad2(n) {
  return (n < 10 ? "0" : "") + n;
}

function timeToMinutes(hhmm) {
  var parts = String(hhmm || "").split(":");
  return parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10);
}

function buildTimeSlots(startStr, endStr, stepMinutes) {
  var slots = [];
  var start = timeToMinutes(startStr);
  var end = timeToMinutes(endStr);
  for (var t = start; t < end; t += stepMinutes) {
    slots.push(pad2(Math.floor(t / 60)) + ":" + pad2(t % 60));
  }
  return slots;
}

function parseDateTimeInTz(dateStr, timeStr) {
  // Hong Kong has no DST (UTC+8). ISO with offset avoids Apps Script
  // project-timezone ambiguity that can shift events to the wrong day.
  var d = String(dateStr || "").trim();
  var t = String(timeStr || "00:00").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
    throw new Error("Invalid date");
  }
  if (!/^\d{1,2}:\d{2}$/.test(t)) {
    throw new Error("Invalid time");
  }
  var parts = t.split(":");
  var hh = pad2(parseInt(parts[0], 10));
  var mm = pad2(parseInt(parts[1], 10));
  return new Date(d + "T" + hh + ":" + mm + ":00+08:00");
}

function datesOverlap(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && aEnd > bStart;
}

// ===== Search =====

function runSearch(params, access) {
  var name = String(params.name || "").toLowerCase().trim();
  var role = String(params.role || "").toLowerCase().trim();
  var day = normalizeDay(params.day);
  var staff = !!(access && access.staff);
  var tutorOnly = !!(access && access.tutor) && !staff;

  if (!name) {
    return { error: "Missing name", results: [], choices: [] };
  }

  // Access rules
  if (tutorOnly) {
    role = "tutor";
  } else if (!staff) {
    // Public student link
    role = "student";
    if (name.replace(/\s+/g, "").length < 3) {
      return {
        error: "Enter at least 3 letters of your name.",
        results: [],
        choices: []
      };
    }
  }

  if (role !== "student" && role !== "tutor") {
    role = tutorOnly ? "tutor" : "student";
  }
  if (!staff && !tutorOnly && role === "tutor") {
    role = "student";
  }
  if (tutorOnly && role !== "tutor") {
    role = "tutor";
  }

  var calendars = [
    WAN_CHAI_CALENDAR_ID,
    PRINCE_EDWARD_CALENDAR_ID,
    HELIOS_13F_CALENDAR_ID
  ];
  var queryKeywords = tokenizeNameQuery(name);
  var keyword = queryKeywords.length === 1 ? queryKeywords[0] : "";
  var shouldAskChoice = !!(keyword && (role === "student" || role === "tutor"));

  var range = dayRange(day);
  var results = [];
  var choiceSet = {};
  var personNameSet = {};
  var seen = {};

  getEventsForCalendars(calendars, range.start, range.end).forEach(function (item) {
    var ev = item.ev;
    var id = item.id;
    var title = ev.getTitle() || "";
    if (isCancelled(title)) return;

    var desc = ev.getDescription() || "";
    var locationField = ev.getLocation() || "";
    var rawCombined = (title + " " + desc + " " + locationField).trim();
    if (isMeetingOrConsultation(rawCombined)) return;

    var combinedLower = rawCombined.toLowerCase();
    var titleForNames = stripLeadingRoomPrefix(title);
    var split = splitTitleByRole(titleForNames);

    var displayPerson =
      role === "tutor"
        ? extractTutorDisplayName(titleForNames, desc)
        : extractStudentDisplayName(titleForNames, desc);

    var targetSegment = "";
    if (role === "student") {
      targetSegment = (
        stripSearchNameNoise(split.student) +
        " " +
        extractStudentsFromDescription(desc) +
        " " +
        displayPerson
      ).toLowerCase();
    } else if (role === "tutor") {
      targetSegment = (
        stripSearchNameNoise(split.tutor) +
        " " +
        extractTutorFromDescription(desc) +
        " " +
        displayPerson
      ).toLowerCase();
    } else {
      targetSegment = combinedLower;
    }

    if (!matchName(targetSegment, name)) return;

    // Skip online for on-site room finder results? Keep online for search (student/tutor still want it).
    var online = isOnline(combinedLower) || isOnlineMode(desc);
    var roomData = extractRoomForSearch(title, desc, locationField, id);

    if (displayPerson && displayPerson !== "Group class" && displayPerson !== "Lesson") {
      personNameSet[displayPerson] = true;
    }

    var row = {
      student: role === "tutor" ? extractStudentDisplayName(titleForNames, desc) : displayPerson,
      tutor: role === "tutor" ? displayPerson : extractTutorDisplayName(titleForNames, desc),
      start: ev.getStartTime(),
      end: ev.getEndTime(),
      location: detectLocation(id),
      mode: online ? "Online" : "On-site",
      room: online ? "Online" : roomData.raw,
      roomFormatted: online ? "" : roomData.formatted
    };

    // Full calendar titles — staff/tutor links only (not public student).
    if (staff || tutorOnly) {
      row.title = title;
    }

    var dedupeKey = searchResultDedupeKey(row);
    if (seen[dedupeKey]) return;
    seen[dedupeKey] = true;

    results.push(row);

    if (shouldAskChoice || !staff) {
      var segmentRaw =
        role === "tutor"
          ? split.tutor + " " + extractTutorFromDescription(desc)
          : split.student + " " + extractStudentsFromDescription(desc);
      extractNameChoicesFromSegment(segmentRaw, keyword || name).forEach(function (c) {
        var cleanedChoice = cleanPersonChoice(c);
        if (cleanedChoice) choiceSet[cleanedChoice] = true;
      });
      var cleanedPerson = cleanPersonChoice(displayPerson);
      if (cleanedPerson) choiceSet[cleanedPerson] = true;
    }
  });

  // Prefer clean person display names when disambiguating.
  var choices = Object.keys(choiceSet).map(cleanPersonChoice).filter(Boolean);
  choices = uniqueStrings(choices);
  var fromPeople = Object.keys(personNameSet).map(cleanPersonChoice).filter(Boolean);
  fromPeople = uniqueStrings(fromPeople);
  if (fromPeople.length >= 1) {
    choices = fromPeople;
  }

  if (choices.length > 1 && (shouldAskChoice || !staff || tutorOnly)) {
    return { choices: choices, results: [], day: day, staff: staff, tutor: tutorOnly };
  }

  results.sort(function (a, b) {
    return new Date(a.start) - new Date(b.start);
  });

  return {
    results: results,
    choices: [],
    staff: staff,
    tutor: tutorOnly,
    day: day
  };
}

// ===== Calendar helpers =====

function normalizeDay(day) {
  var d = String(day || "today").toLowerCase().trim();
  if (d === "tomorrow" || d === "tmr" || d === "1") return "tomorrow";
  return "today";
}

function dayRange(day) {
  var offset = normalizeDay(day) === "tomorrow" ? 1 : 0;
  // Anchor to Hong Kong calendar day (not the script server's local TZ).
  var todayLocal = Utilities.formatDate(new Date(), SCRIPT_TZ, "yyyy-MM-dd");
  var parts = todayLocal.split("-");
  var base = new Date(
    Number(parts[0]),
    Number(parts[1]) - 1,
    Number(parts[2]) + offset,
    0,
    0,
    0,
    0
  );

  var start = new Date(base);
  start.setHours(0, 0, 0, 0);
  var end = new Date(base);
  end.setHours(23, 59, 59, 999);
  return { start: start, end: end, day: normalizeDay(day) };
}

function getEventsForCalendars(calendarIds, start, end) {
  var cacheKey = eventCacheKey(calendarIds, start, end);
  var cache = CacheService.getScriptCache();
  var hit = readEventCache(cache, cacheKey);
  if (hit) return hit;

  // One calendar scan at a time. Extra clicks wait for that result instead of
  // stacking more Calendar reads until every request hangs.
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    locked = lock.tryLock(15000);
  } catch (err) {
    locked = false;
  }
  if (!locked) {
    hit = readEventCache(cache, cacheKey);
    if (hit) return hit;
    throw new Error("Calendar is busy. Please try again.");
  }

  try {
    hit = readEventCache(cache, cacheKey);
    if (hit) return hit;

    var snaps = [];
    (calendarIds || []).forEach(function (id) {
      var cal = CalendarApp.getCalendarById(id);
      if (!cal) return;
      cal.getEvents(start, end).forEach(function (ev) {
        snaps.push(snapshotCalendarEvent(id, ev));
      });
    });
    writeEventCache(cache, cacheKey, snaps);
    return snaps.map(snapToEventItem);
  } finally {
    lock.releaseLock();
  }
}

function eventCacheKey(calendarIds, start, end) {
  return [
    "ev4",
    start && start.getTime ? start.getTime() : "",
    end && end.getTime ? end.getTime() : "",
    (calendarIds || []).join(",")
  ].join("|");
}

function snapshotCalendarEvent(id, ev) {
  var title = ev.getTitle() || "";
  var location = ev.getLocation() || "";
  var desc = "";
  // Description and guest lists are the slow Calendar calls. Read the description
  // only when the room is not already in the title or location.
  if (!matchAvailRoom(title, "", location)) {
    desc = String(ev.getDescription() || "");
    if (desc.length > 500) desc = desc.substring(0, 500);
  }
  var start = ev.getStartTime();
  var end = ev.getEndTime();
  return {
    id: id,
    title: title,
    desc: desc,
    location: location,
    startMs: start ? start.getTime() : 0,
    endMs: end ? end.getTime() : 0,
    guests: []
  };
}

function snapToEventItem(snap) {
  var guests = (snap.guests || []).map(function (guest) {
    return {
      getName: function () {
        return guest.name || "";
      },
      getEmail: function () {
        return guest.email || "";
      }
    };
  });
  return {
    id: snap.id,
    ev: {
      getTitle: function () {
        return snap.title || "";
      },
      getDescription: function () {
        return snap.desc || "";
      },
      getLocation: function () {
        return snap.location || "";
      },
      getStartTime: function () {
        return snap.startMs ? new Date(snap.startMs) : null;
      },
      getEndTime: function () {
        return snap.endMs ? new Date(snap.endMs) : null;
      },
      getGuestList: function () {
        return guests;
      }
    }
  };
}

function readEventCache(cache, key) {
  try {
    var raw = cache.get(key);
    if (!raw) return null;
    var snaps = JSON.parse(raw);
    if (!Array.isArray(snaps)) return null;
    return snaps.map(snapToEventItem);
  } catch (err) {
    return null;
  }
}

function writeEventCache(cache, key, snaps) {
  try {
    var raw = JSON.stringify(snaps || []);
    if (raw.length > 90000) {
      raw = JSON.stringify(
        (snaps || []).map(function (snap) {
          return {
            id: snap.id,
            title: snap.title,
            desc: String(snap.desc || "").substring(0, 180),
            location: snap.location,
            startMs: snap.startMs,
            endMs: snap.endMs,
            guests: snap.guests || []
          };
        })
      );
    }
    if (raw.length > 95000) return;
    cache.put(key, raw, 90);
  } catch (err) {
    return;
  }
}

function json(data) {
  var text = JSON.stringify(data);
  if (FRAME_RID) {
    var safe = text.replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    var html =
      "<!DOCTYPE html><html><head><meta charset=\"utf-8\"></head><body><script>" +
      "var msg={rid:" +
      JSON.stringify(FRAME_RID) +
      ",payload:" +
      safe +
      "};" +
      "try{window.top.postMessage(msg,\"*\");}catch(e){try{window.parent.postMessage(msg,\"*\");}catch(e2){}}" +
      "</script></body></html>";
    return HtmlService.createHtmlOutput(html).setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  }
  if (JSONP_CALLBACK) {
    return ContentService.createTextOutput(JSONP_CALLBACK + "(" + text + ");").setMimeType(
      ContentService.MimeType.JAVASCRIPT
    );
  }
  return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.JSON);
}

// ===== Matching =====

function matchName(text, name) {
  var keywords = tokenizeNameQuery(name);
  if (!keywords.length) return false;

  var hay = String(text || "").toLowerCase();
  return keywords.every(function (kw) {
    var re = new RegExp("(^|[^a-z0-9])" + escapeRegExp(kw) + "([^a-z0-9]|$)", "i");
    if (re.test(hay)) return true;
    return kw.length >= 3 && hay.indexOf(kw) !== -1;
  });
}

function tokenizeNameQuery(name) {
  return String(name || "")
    .toLowerCase()
    .split(/[\s,+/&]+/)
    .map(function (k) {
      return k.replace(/[^a-z0-9']/g, "");
    })
    .filter(Boolean)
    .filter(function (k) {
      return k !== "x";
    })
    .filter(function (k, idx, arr) {
      // Drop duplicate tokens ("dan, dan" → ["dan"])
      return arr.indexOf(k) === idx;
    });
}

function uniqueStrings(arr) {
  var out = [];
  var seen = {};
  (arr || []).forEach(function (s) {
    var key = String(s || "").toLowerCase();
    if (!key || seen[key]) return;
    seen[key] = true;
    out.push(s);
  });
  return out;
}

function cleanPersonChoice(raw) {
  var val = String(raw || "").trim();
  if (!val) return "";
  if (/^(group class|lesson)$/i.test(val)) return "";

  // "Dan, Dan" / "Dan Dan" → "Dan"
  var parts = val
    .split(/[\s,+/&]+/)
    .map(function (p) {
      return p.replace(/[^A-Za-z'\-]/g, "");
    })
    .filter(Boolean);

  if (!parts.length) return "";

  var uniq = [];
  parts.forEach(function (p) {
    if (!uniq.length || uniq[uniq.length - 1].toLowerCase() !== p.toLowerCase()) {
      // also skip if same token already appears earlier
      var exists = uniq.some(function (u) {
        return u.toLowerCase() === p.toLowerCase();
      });
      if (!exists) uniq.push(p);
    }
  });

  if (uniq.length > 3) uniq = uniq.slice(0, 3);
  return uniq.join(" ");
}

function isOnline(text) {
  return /\bonline\b/i.test(String(text || ""));
}

function isOnlineMode(desc) {
  return /mode\s*:\s*online/i.test(String(desc || ""));
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isCancelled(title) {
  return /\bcancel+ed\b/i.test(String(title || "")) || /^\(cancelled\)/i.test(String(title || ""));
}

function isMeetingOrConsultation(text) {
  return /\bmeetings?\b/i.test(String(text || "")) || /\bconsultations?\b/i.test(String(text || ""));
}

function stripSearchNameNoise(segment) {
  return stripNoiseFromSegment(segment)
    .replace(/\b(meetings?|consultations?)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripLeadingRoomPrefix(title) {
  return String(title || "")
    .replace(/^\s*(?:CEO\s*Room|CEO)\s*:\s*/i, "")
    .replace(/^\s*\d{3,4}\s*(?:Room\s*)?[A-Za-z]?\s*:\s*/i, "")
    .replace(/^\s*Room\s*[A-EGa-eg]\s*:\s*/i, "")
    .trim();
}

function detectLocation(id) {
  var calId = String(id || "");
  if (calId === HELIOS_13F_CALENDAR_ID) return "Wan Chai";
  if (calId === WAN_CHAI_CALENDAR_ID) return "Wan Chai";
  if (calId.indexOf("admin") !== -1) return "Wan Chai";
  return "Prince Edward";
}

function searchResultDedupeKey(row) {
  return [
    row.start instanceof Date ? row.start.getTime() : String(row.start || ""),
    row.end instanceof Date ? row.end.getTime() : String(row.end || ""),
    String(row.student || "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim(),
    String(row.tutor || "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim(),
    String(row.room || "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim()
  ].join("|");
}

// ===== Room extraction =====

function extractRoom(title, desc, location) {
  // Colleagues usually put the room in Description, not the title.
  var fromDescLine = extractExplicitRoomLine(desc);
  if (fromDescLine) return fromDescLine;

  var match = matchRoom(desc);
  if (match) return formatMatch(match);

  var ceo = matchCeoRoom(desc) || matchCeoRoom(location) || matchCeoRoom(title);
  if (ceo) return ceo;

  match = matchRoom(location);
  if (match) return formatMatch(match);

  match = matchRoom(title);
  if (match) return formatMatch(match);

  var shortId =
    matchShortHeliosRoom(desc) ||
    matchShortHeliosRoom(location) ||
    matchShortHeliosRoom(title);
  if (shortId) return formatSearchRoomFromAvailId(shortId);

  return { raw: "TBC", formatted: "TBC" };
}

function extractRoomForSearch(title, desc, location, calendarId) {
  var roomData = extractRoom(title, desc, location);
  if (roomData && roomData.raw && roomData.raw !== "TBC") return roomData;

  var availId = matchAvailRoom(title, desc, location);
  if (!availId) return roomData;
  return formatSearchRoomFromAvailId(availId);
}

function extractExplicitRoomLine(desc) {
  var text = String(desc || "");
  var m = text.match(/(?:^|\n)\s*rooms?\s*[:\-–]\s*([^\n]+)/i);
  if (!m) return null;
  var value = String(m[1] || "").trim();
  if (!value) return null;

  var ceo = matchCeoRoom(value);
  if (ceo) return ceo;

  var room = matchRoom(value);
  if (room) return formatMatch(room);

  var short = matchShortHeliosRoom(value) || matchShortHeliosRoom("Room " + value);
  if (short) return formatSearchRoomFromAvailId(short);
  return null;
}

function matchCeoRoom(text) {
  if (!text) return null;
  if (/\bCEO\s*Room\b/i.test(text) || /(^|[\s:])CEO\s*:/i.test(text) || /^CEO$/i.test(String(text).trim())) {
    return { raw: "CEO", formatted: "CEO Room, 13/F" };
  }
  return null;
}

function matchShortHeliosRoom(text) {
  if (!text) return null;
  if (/\b(?:1012|804|1309)\b/i.test(text)) return null;
  var value = String(text).trim();
  if (/^[A-EGa-eg]$/.test(value)) {
    return "1309" + value.toUpperCase();
  }
  var shortRoom = value.match(/(?:^|[\s:])Room\s*([A-EGa-eg])\b/i);
  if (shortRoom) return "1309" + String(shortRoom[1]).toUpperCase();
  return null;
}

function formatSearchRoomFromAvailId(roomId) {
  if (roomId === "CEO") {
    return { raw: "CEO", formatted: "CEO Room, 13/F" };
  }
  var m = String(roomId || "").match(/^(\d{3,4})([A-Za-z])?$/);
  if (m) return formatMatch(m);
  return { raw: roomId, formatted: availRoomLabel(roomId) };
}

function matchRoom(text) {
  if (!text) return null;
  // 1309G, 1012B, 804F, or "1309 Room C". Skip years such as 2028 in the description.
  var re = /\b(\d{3,4})\s*(?:Room\s*)?([A-Za-z])?\b/gi;
  var m;
  while ((m = re.exec(String(text)))) {
    if (looksLikeRoomNumber(m[1])) return m;
  }
  return null;
}

function looksLikeRoomNumber(number) {
  var n = String(number || "");
  if (n.length === 3) {
    var f3 = n.charAt(0);
    return f3 === "8" || f3 === "9";
  }
  if (n.length === 4) {
    var f2 = n.slice(0, 2);
    return f2 === "08" || f2 === "10" || f2 === "13" || f2 === "11" || f2 === "12";
  }
  return false;
}

function formatMatch(match) {
  var number = match[1];
  var letter = match[2] ? String(match[2]).toUpperCase() : "";
  return {
    raw: number + letter,
    formatted: formatRoom(number, letter)
  };
}

function formatRoom(number, letter) {
  var floorDigits = String(number).length === 3 ? String(number).charAt(0) : String(number).slice(0, 2);
  var floorText = parseInt(floorDigits, 10) + "/F";
  var flatText = "Flat " + number;
  var roomText = letter ? "Room " + letter : "";
  return [floorText, flatText, roomText].filter(Boolean).join(", ");
}

function floorFromRoom(raw) {
  var m = String(raw || "").match(/^(\d{3,4})/);
  if (!m) return "";
  var number = m[1];
  if (number.length === 3) return number.charAt(0);
  return number.slice(0, 2);
}

// ===== Name / title parsing =====

function splitTitleByRole(title) {
  var parts = String(title || "").split(/\s+x\s+/i);
  if (parts.length < 2) {
    return { student: String(title || ""), tutor: String(title || "") };
  }
  return {
    student: parts[0].trim(),
    tutor: parts.slice(1).join(" x ").trim()
  };
}

function getRoleSegmentRaw(rawCombined, role) {
  var parts = String(rawCombined || "").split(/\s+x\s+/i);
  if (parts.length < 2) return String(rawCombined || "");
  if (role === "tutor") return parts.slice(1).join(" x ").trim();
  if (role === "student") return parts[0].trim();
  return String(rawCombined || "");
}

function stripNoiseFromSegment(segment) {
  return String(segment || "")
    .replace(/^\((?:online|cancelled)\)\s*/i, "")
    .replace(/\((?:online|cancelled)\)/gi, " ")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b(student|students|tutor|teacher|subject|branch|mode)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeToken(t) {
  return String(t || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function isStopwordToken(t) {
  var lower = normalizeToken(t);
  return !lower || !!SUBJECT_STOPWORDS[lower];
}

function looksLikeNameToken(t) {
  var s = String(t || "");
  if (!/^[A-Za-z][A-Za-z'\-]*$/.test(s)) return false;
  if (isStopwordToken(s)) return false;
  // Reject ALL-CAPS subject codes (CIE, IGCSE already stopwords; catch others)
  if (/^[A-Z]{2,}$/.test(s) && s.length <= 5) return false;
  return true;
}

/** Pull person names from parentheses, e.g. "(Jacob Wong + Lucas Wang)". */
function extractParentheticalNames(text) {
  var matches = String(text || "").match(/\(([^)]+)\)/g) || [];
  for (var i = matches.length - 1; i >= 0; i--) {
    var inner = matches[i].replace(/^\(|\)$/g, "").trim();
    var lower = inner.toLowerCase();
    if (PAREN_NOISE[lower]) continue;
    if (/^\d{4}$/.test(inner)) continue; // years
    if (/^(wc|pe|online|cancelled)\b/i.test(inner)) continue;

    // Split group lists
    var people = inner.split(/\s*(?:\+|\/|&|,| and )\s*/i).map(function (p) {
      return p.trim();
    }).filter(Boolean);

    var nameParts = [];
    people.forEach(function (person) {
      var words = person.split(/\s+/).filter(looksLikeNameToken);
      if (words.length >= 1 && words.length <= 3) {
        nameParts.push(words.join(" "));
      }
    });

    if (nameParts.length === 1) return nameParts[0];
    if (nameParts.length > 1) {
      // Dedupe repeated names before joining
      return uniqueStrings(nameParts).slice(0, 3).join(", ");
    }
  }
  return "";
}

function collectLeadingNameTokens(tokens) {
  var nameTokens = [];
  for (var i = 0; i < tokens.length; i++) {
    var t = tokens[i];
    if (!looksLikeNameToken(t)) {
      if (nameTokens.length) break;
      continue;
    }
    nameTokens.push(t);
    if (nameTokens.length >= 3) break;
  }
  return nameTokens;
}

function extractStudentsFromDescription(desc) {
  var m = String(desc || "").match(/students?\s*:\s*([^\n]+)/i);
  return m ? m[1].replace(/^[\s\-–—]+/, "").trim() : "";
}

function extractTutorFromDescription(desc) {
  var m = String(desc || "").match(/tutor\s*:\s*([^\n]+)/i);
  return m ? m[1].trim() : "";
}

function extractStudentDisplayName(title, desc) {
  var split = splitTitleByRole(title);
  var studentSide = split.student || "";

  var fromDesc = extractStudentsFromDescription(desc || "");
  if (fromDesc) {
    var descClean = stripNoiseFromSegment(fromDesc);
    var descTokens = collectLeadingNameTokens(descClean.split(/\s+/).filter(Boolean));
    if (descTokens.length) return cleanPersonChoice(descTokens.join(" ")) || descTokens.join(" ");
  }

  var fromParen = extractParentheticalNames(studentSide) || extractParentheticalNames(title);
  if (fromParen) return cleanPersonChoice(fromParen) || fromParen;

  var cleaned = stripNoiseFromSegment(studentSide);
  if (!cleaned) return "Group class";

  var tokens = cleaned.split(/\s+/).filter(Boolean);
  var nameTokens = collectLeadingNameTokens(tokens);

  if (!nameTokens.length) {
    var i = 0;
    while (i < tokens.length && isStopwordToken(tokens[i])) i++;
    nameTokens = collectLeadingNameTokens(tokens.slice(i));
  }

  if (nameTokens.length) {
    return cleanPersonChoice(nameTokens.join(" ")) || nameTokens.join(" ");
  }

  return "Group class";
}

function extractTutorDisplayName(title, desc) {
  var fromDesc = extractTutorFromDescription(desc || "");
  if (fromDesc) {
    var cleanedDesc = stripNoiseFromSegment(fromDesc);
    var descTokens = collectLeadingNameTokens(cleanedDesc.split(/\s+/).filter(Boolean));
    if (descTokens.length) return cleanPersonChoice(descTokens.join(" ")) || descTokens.join(" ");
    if (cleanedDesc) return cleanPersonChoice(cleanedDesc) || cleanedDesc;
  }

  var split = splitTitleByRole(title);
  var tutorSide = split.tutor || "";
  var cleaned = stripNoiseFromSegment(tutorSide);
  if (!cleaned) return "";

  var tokens = cleaned.split(/\s+/).filter(Boolean);
  var nameTokens = collectLeadingNameTokens(tokens);
  if (nameTokens.length) return cleanPersonChoice(nameTokens.join(" ")) || nameTokens.join(" ");

  var first = tokens.filter(function (t) {
    return looksLikeNameToken(t) || (/^[A-Za-z]{2,}$/.test(t) && !isStopwordToken(t));
  })[0];
  return first || cleanPersonChoice(cleaned) || cleaned;
}

function extractNameChoicesFromSegment(segmentRaw, keyword) {
  if (!segmentRaw || !keyword) return [];

  var keywords = tokenizeNameQuery(keyword);
  var kw = keywords[0] || "";
  if (!kw) return [];

  var cleaned = stripNoiseFromSegment(segmentRaw);
  var parts = cleaned.split(/,|&|\band\b|\+/i).map(function (s) {
    return s.trim();
  });

  var results = {};

  parts.forEach(function (part) {
    if (!part) return;
    var lower = part.toLowerCase();
    if (lower.indexOf(kw) === -1) return;

    var tokens = part.split(/\s+/).filter(Boolean);
    var nameTokens = [];
    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i];
      var tl = normalizeToken(t);
      if (!tl) continue;
      if (SUBJECT_STOPWORDS[tl]) break;
      if (!looksLikeNameToken(t) && nameTokens.length) break;
      if (!looksLikeNameToken(t)) continue;
      nameTokens.push(t);
      if (nameTokens.length >= 3) break;
    }

    var candidate = cleanPersonChoice(nameTokens.join(" "));
    if (!candidate) return;
    if (candidate.toLowerCase().indexOf(kw) === -1) return;
    results[candidate] = true;
  });

  var allTokens = cleaned.match(/[A-Za-z]+/g) || [];
  for (var i = 0; i < allTokens.length; i++) {
    if (allTokens[i].toLowerCase() !== kw) continue;
    var prev = i > 0 ? allTokens[i - 1] : "";
    var next = i + 1 < allTokens.length ? allTokens[i + 1] : "";
    var prevLower = (prev || "").toLowerCase();
    var nextLower = (next || "").toLowerCase();

    if (prev && prevLower !== "x" && !SUBJECT_STOPWORDS[prevLower] && looksLikeNameToken(prev)) {
      var left = cleanPersonChoice(prev + " " + allTokens[i]);
      if (left) results[left] = true;
    }
    if (next && nextLower !== "x" && !SUBJECT_STOPWORDS[nextLower] && looksLikeNameToken(next)) {
      var right = cleanPersonChoice(allTokens[i] + " " + next);
      if (right) results[right] = true;
    }
    results[allTokens[i]] = true;
  }

  return Object.keys(results);
}
