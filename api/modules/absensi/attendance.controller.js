import fs from 'fs';
import path from 'path';
import multer from 'multer';
import { aloraMobilePool } from '../../db/pool.js';
import { getBaseUploadDir } from '../../shared/upload.js';
import {
  computeLateInfoFromClockIn,
  getLateToleranceDateTime,
  getWorkScheduleTimes,
  todayDateStringJakarta,
  toDateOnlyJakarta,
  getWorkScheduleForDate,
  buildPeriodRange,
  getCutoffPeriodForToday,
  addDaysDateString,
  jakartaWeekday,
} from '../../shared/utils/workScheduleRules.js';
import { isAttendanceOffDay, isSundayOpenForEmployee } from '../../shared/utils/attendanceDayRules.js';
import { getOvertimeUsableBalance, getReplaceOffUsableBalance, appendOvertimeLedger } from '../perizinan/utils/ledgerService.js';
import { getEmployeeDayContext, getEmployeeMonthFinalStatuses } from './utils/attendanceStatusResolver.js';
import { canChooseLateOvertimeDeduct, lateHoursNeeded } from './utils/lateOvertimeRules.js';
import {
  assertModeAllowedForDay,
  assertModeReasonRequired,
  approvalStatusLabel,
  ATTENDANCE_MODES,
  durationHoursFromSeconds,
  derivePunchLocationContext,
  formatModeLocationLabel,
  OFF_DAY_MESSAGE,
  resolveSuggestedMode,
  validateTodoItems,
  isCheckoutWithoutCheckinDate,
} from './utils/attendanceModeRules.js';
import {
  applyWodLedgerFromAttendance,
  getApprovedRequestForDate,
} from './attendanceModeRequest.controller.js';
import {
  ABSEN_RADIUS_KM,
  HO_LOCATION_CODE,
  OUTSIDE_LOCATION_LABEL,
  OUTSIDE_NORMAL_LABEL,
  OUTSIDE_NOTE_MIN_LENGTH,
  findNearestLocation,
  getAbsenLocations,
} from './utils/absenLocations.js';

function getAttendanceBase() {
  return path.join(getBaseUploadDir(), 'attendance');
}

function ensureAttendanceBase() {
  const dir = getAttendanceBase();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

ensureAttendanceBase();

function resolveAttendanceFilePath(fileName) {
  const safe = path.basename(String(fileName || ''));
  if (!safe || safe === '.' || safe === '..') return null;

  const candidates = [
    path.join(getAttendanceBase(), safe),
    path.join(process.cwd(), 'uploads', 'attendance', safe),
  ];

  // Legacy: UPLOAD_BASE was .../storage without /assets
  const base = getBaseUploadDir();
  if (path.basename(base).toLowerCase() === 'assets') {
    candidates.push(path.join(path.dirname(base), 'attendance', safe));
  }

  for (const fullPath of candidates) {
    const resolved = path.resolve(fullPath);
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) return resolved;
  }
  return null;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (/^image\//.test(file.mimetype)) return cb(null, true);
    cb(new Error('File absensi harus berupa gambar'));
  },
});

export const fotoMasukUploadMiddleware = upload.single('foto_masuk');
export const fotoKeluarUploadMiddleware = upload.single('foto_keluar');

function todayDateString() {
  return todayDateStringJakarta();
}

const toDateOnly = toDateOnlyJakarta;

function parseCoordinate(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function serializeAttendance(row) {
  if (!row) return null;
  let todoItems = row.todo_items;
  if (typeof todoItems === 'string') {
    try { todoItems = JSON.parse(todoItems); } catch { todoItems = []; }
  }
  const punchInCtx = row.punch_location_context_in || null;
  return {
    ...row,
    attendance_date: toDateOnly(row.attendance_date),
    clock_in_inside_radius: row.clock_in_inside_radius != null ? Boolean(row.clock_in_inside_radius) : null,
    clock_out_inside_radius: row.clock_out_inside_radius != null ? Boolean(row.clock_out_inside_radius) : null,
    duration_hours: row.duration_hours != null ? Number(row.duration_hours) : null,
    todo_items: todoItems,
    mode_location_label: formatModeLocationLabel({
      attendanceMode: row.attendance_mode,
      punchLocationContextIn: punchInCtx,
    }),
    approval_status_label: approvalStatusLabel(row.approval_status),
    approval_pending: row.approval_status === 'Pending_Supervisor',
  };
}

async function assertNotLockedByApprovedFullDayLeave(employeeId) {
  const today = todayDateString();
  const [rows] = await aloraMobilePool.query(
    `SELECT id FROM tr_worker_leaves
     WHERE employee_id = ?
       AND status = 'disetujui'
       AND duration_type = 'full_day'
       AND start_date <= ?
       AND end_date >= ?
     LIMIT 1`,
    [employeeId, today, today]
  );
  if (rows.length > 0) {
    const error = new Error('Absensi dikunci karena cuti/izin seharian penuh yang sudah disetujui');
    error.statusCode = 403;
    throw error;
  }
}

async function resolvePunchLocation(latitude, longitude, { officeOnly = false } = {}) {
  const lat = parseCoordinate(latitude);
  const lng = parseCoordinate(longitude);
  if (lat === null || lng === null) {
    const error = new Error('Koordinat GPS absensi tidak valid');
    error.statusCode = 400;
    throw error;
  }

  const locations = await getAbsenLocations();
  if (locations.length === 0) {
    const error = new Error('Lokasi absensi belum tersedia');
    error.statusCode = 500;
    throw error;
  }

  const candidates = officeOnly ? locations.filter((l) => l.is_office) : locations;
  const match = findNearestLocation(lat, lng, candidates);
  return {
    office: match?.location || null,
    lat,
    lng,
    locationName: match
      ? match.location.display_name
      : (officeOnly ? OUTSIDE_NORMAL_LABEL : OUTSIDE_LOCATION_LABEL),
    insideRadius: Boolean(match),
  };
}

function parseOutsideNote(body, required) {
  const note = String(body.outside_note || '').trim().slice(0, 1000);
  if (!required) return null;
  if (note.length < OUTSIDE_NOTE_MIN_LENGTH) {
    const error = new Error('Absen di luar HO/IKM — catatan alasan wajib diisi minimal 5 karakter');
    error.statusCode = 422;
    throw error;
  }
  return note;
}

function parseLateFields(body) {
  const lateReason = String(body.late_reason || '').trim().slice(0, 1000);
  const rawCategory = String(body.late_category || '').trim().toLowerCase();
  const lateCategory = rawCategory === 'planned' || rawCategory === 'unexpected'
    ? rawCategory
    : '';
  return { lateReason, lateCategory };
}

async function validateAndBuildLateFields(today, lateReason, lateCategory) {
  const { startTime, toleranceTime } = await getWorkScheduleTimes(today);
  const now = new Date();
  const { isLate, lateMinutes } = computeLateInfoFromClockIn(now, today, toleranceTime, startTime);

  if (!isLate) {
    return { lateMinutes: null, lateCategory: null, lateReason: null, lateStatus: null };
  }

  if (lateCategory !== 'planned' && lateCategory !== 'unexpected') {
    const error = new Error('Clock in terlambat — pilih kategori Terlambat Terencana atau Tidak Terencana');
    error.statusCode = 422;
    throw error;
  }

  if (!lateReason || lateReason.length < 5) {
    const error = new Error('Clock in terlambat — alasan keterlambatan wajib diisi minimal 5 karakter');
    error.statusCode = 422;
    throw error;
  }

  return {
    lateMinutes,
    lateCategory,
    lateReason,
    lateStatus: null,
  };
}

function attendancePhotoFileName(employeeId, attendanceDate, fieldName) {
  return `${employeeId}_${attendanceDate}_${fieldName}.jpg`;
}

function unlinkAttendancePhoto(employeeId, attendanceDate, fieldName, storedPath) {
  const names = new Set([attendancePhotoFileName(employeeId, attendanceDate, fieldName)]);
  if (storedPath) {
    names.add(path.basename(String(storedPath)));
  }

  for (const name of names) {
    if (!name || name === '.' || name === '..') continue;
    const fullPath = resolveAttendanceFilePath(name);
    if (fullPath) fs.unlinkSync(fullPath);
  }
}

async function savePhoto(employeeId, attendanceDate, fieldName, file) {
  const fileName = attendancePhotoFileName(employeeId, attendanceDate, fieldName);
  const dir = ensureAttendanceBase();
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, file.buffer);
  return {
    file: fileName,
    path: `/api/attendance/file/${fileName}`,
  };
}

function requireTodayPhotoEdit(existing, today, clockField, missingMessage) {
  if (!existing || !existing[clockField]) {
    const error = new Error(missingMessage);
    error.statusCode = 409;
    throw error;
  }
  if (toDateOnly(existing.attendance_date) !== today) {
    const error = new Error('Foto hanya dapat diubah pada hari yang sama');
    error.statusCode = 403;
    throw error;
  }
}

async function getTodayRow(employeeId) {
  const today = todayDateString();
  const [[row]] = await aloraMobilePool.query(
    `SELECT * FROM tr_worker_attendance
     WHERE employee_id = ? AND attendance_date = ?
     LIMIT 1`,
    [employeeId, today]
  );
  return row || null;
}

export const getTodayAttendance = async (req, res) => {
  try {
    const row = await getTodayRow(req.employeeId);
    return res.json({ attendance: serializeAttendance(row) });
  } catch (error) {
    console.error('[attendance] getTodayAttendance', error);
    return res.status(500).json({ message: 'Gagal mengambil absensi hari ini' });
  }
};

export const getMonthAttendance = async (req, res) => {
  const year = parseInt(req.query.year || '0', 10);
  const month = parseInt(req.query.month || '0', 10);

  if (!(year >= 2000 && month >= 1 && month <= 12)) {
    return res.status(400).json({ message: 'year dan month tidak valid' });
  }

  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const endMonth = month === 12 ? 1 : month + 1;
  const endYear = month === 12 ? year + 1 : year;
  const end = `${endYear}-${String(endMonth).padStart(2, '0')}-01`;

  try {
    const [rows] = await aloraMobilePool.query(
      `SELECT attendance_date, clock_in, clock_out, foto_masuk_path, foto_keluar_path,
              clock_in_location_name, clock_out_location_name,
              clock_in_outside_note, clock_out_outside_note,
              late_category, late_reason, late_minutes, late_status,
              clock_in_inside_radius, clock_out_inside_radius,
              attendance_mode, punch_location_context_in, punch_location_context_out,
              mode_reason, duration_hours, approval_status
       FROM tr_worker_attendance
       WHERE employee_id = ?
         AND attendance_date >= ?
         AND attendance_date < ?
       ORDER BY attendance_date ASC`,
      [req.employeeId, start, end]
    );

    const finalStatuses = await getEmployeeMonthFinalStatuses(req.employeeId, start, end);

    return res.json({
      items: rows.map((row) => {
        const dateKey = toDateOnly(row.attendance_date);
        return {
          ...serializeAttendance(row),
          final_status: finalStatuses[dateKey] || null,
        };
      }),
    });
  } catch (error) {
    console.error('[attendance] getMonthAttendance', error);
    return res.status(500).json({ message: 'Gagal mengambil absensi bulan ini' });
  }
};

export const getPunchContext = async (req, res) => {
  const today = todayDateString();
  try {
    const offDay = await isAttendanceOffDay(req.employeeId, today);
    const { holiday } = await getWorkScheduleForDate(today);
    const approvedRequest = await getApprovedRequestForDate(req.employeeId, today);
    const officeOnly = !offDay && !approvedRequest;

    let insideRadius = null;
    let detectedLocationName = null;
    const lat = parseCoordinate(req.query.latitude);
    const lng = parseCoordinate(req.query.longitude);
    if (lat != null && lng != null) {
      try {
        const resolved = await resolvePunchLocation(lat, lng, { officeOnly });
        insideRadius = resolved.insideRadius;
        detectedLocationName = resolved.locationName;
      } catch {
        insideRadius = false;
        detectedLocationName = null;
      }
    }

    const suggestedMode = insideRadius != null
      ? resolveSuggestedMode({ isOffDay: offDay, insideRadius })
      : (offDay ? ATTENDANCE_MODES.WOD : ATTENDANCE_MODES.REGULAR);

    const approvedModeRequest = approvedRequest
      ? {
          id: approvedRequest.id,
          request_type: approvedRequest.request_type,
          reason: approvedRequest.reason,
          work_date: toDateOnly(approvedRequest.work_date),
        }
      : null;

    let allowedModes;
    if (approvedModeRequest) {
      allowedModes = [approvedModeRequest.request_type];
    } else if (offDay) {
      allowedModes = [];
    } else {
      allowedModes = [ATTENDANCE_MODES.REGULAR];
    }

    const { startTime, toleranceTime } = await getWorkScheduleTimes(today);
    const lateInfo = offDay || approvedModeRequest || isSundayOpenForEmployee(req.employeeId, today)
      ? { isLate: false, lateMinutes: 0 }
      : computeLateInfoFromClockIn(new Date(), today, toleranceTime, startTime);

    const lateMinutes = lateInfo.isLate ? Math.max(0, Number(lateInfo.lateMinutes) || 0) : 0;
    const hoursNeeded = lateHoursNeeded(lateMinutes);
    const overtimeUsable = await getOvertimeUsableBalance(req.employeeId, today);
    const canCompensateOvertime = overtimeUsable >= hoursNeeded && hoursNeeded > 0;

    return res.json({
      date: today,
      is_off_day: offDay,
      holiday_name: holiday?.name || null,
      inside_radius: insideRadius,
      location_name: detectedLocationName,
      punch_location_context: insideRadius != null ? derivePunchLocationContext(insideRadius) : null,
      outside_note_required: officeOnly && insideRadius === false,
      suggested_mode: approvedModeRequest
        ? approvedModeRequest.request_type
        : (offDay ? ATTENDANCE_MODES.WOD : suggestedMode === ATTENDANCE_MODES.WFA ? ATTENDANCE_MODES.REGULAR : suggestedMode),
      allowed_modes: allowedModes,
      approved_mode_request: approvedModeRequest,
      off_day_message: offDay && !approvedModeRequest
        ? 'Hari ini libur. Ajukan WOD dulu di tab WOD; setelah disetujui baru bisa absen.'
        : (offDay ? OFF_DAY_MESSAGE : null),
      is_late: lateInfo.isLate,
      late_minutes: lateMinutes,
      hours_needed: hoursNeeded,
      overtime_usable_hours: overtimeUsable,
      can_compensate_overtime: canCompensateOvertime,
      can_choose_overtime_deduct: canChooseLateOvertimeDeduct({
        lateMinutes,
        usableOvertimeHours: overtimeUsable,
      }),
      late_tolerance_iso: toleranceTime.toISOString(),
    });
  } catch (error) {
    console.error('[attendance] getPunchContext', error);
    return res.status(500).json({ message: 'Gagal mengambil konteks absensi' });
  }
};

export const getAttendanceBalances = async (req, res) => {
  try {
    const overtimeHours = await getOvertimeUsableBalance(req.employeeId);
    const replaceOffHours = await getReplaceOffUsableBalance(req.employeeId);
    return res.json({
      overtime_hours: overtimeHours,
      replace_off_hours: replaceOffHours,
    });
  } catch (error) {
    console.error('[attendance] getAttendanceBalances', error);
    return res.status(500).json({ message: 'Gagal mengambil saldo' });
  }
};

export const getDayContext = async (req, res) => {
  const today = todayDateString();
  try {
    const ctx = await getEmployeeDayContext(req.employeeId, today);
    const approvedRequest = await getApprovedRequestForDate(req.employeeId, today);
    const [[activeSession]] = await aloraMobilePool.query(
      `SELECT id, session_type, status, clock_in, work_date
       FROM tr_attendance_sessions
       WHERE employee_id = ? AND work_date = ? AND status = 'in_progress'
       LIMIT 1`,
      [req.employeeId, today]
    );
    const tolerance = await getLateToleranceDateTime(today);
    return res.json({
      date: today,
      attendance: serializeAttendance(ctx.attendance),
      is_off_day: ctx.is_off_day,
      allow_checkout_without_checkin: isCheckoutWithoutCheckinDate(today) && (!ctx.is_off_day || Boolean(approvedRequest)),
      final_status: ctx.final_status,
      active_session: activeSession || null,
      approved_mode_request: approvedRequest
        ? {
            id: approvedRequest.id,
            request_type: approvedRequest.request_type,
            reason: approvedRequest.reason,
            work_date: toDateOnly(approvedRequest.work_date),
          }
        : null,
      late_tolerance_iso: tolerance.toISOString(),
    });
  } catch (error) {
    console.error('[attendance] getDayContext', error);
    return res.status(500).json({ message: 'Gagal mengambil konteks hari ini' });
  }
};

export const getAbsenLocation = async (req, res) => {
  try {
    const locations = await getAbsenLocations();
    if (locations.length === 0) {
      return res.status(500).json({ message: 'Lokasi absensi belum tersedia' });
    }
    const ho = locations.find((l) => l.location_id === HO_LOCATION_CODE) || locations[0];
    return res.json({
      location_id: ho.location_id,
      location_name: ho.location_name,
      latitude: ho.latitude,
      longitude: ho.longitude,
      radius_km: ABSEN_RADIUS_KM,
      locations: locations.map(({ id, location_id, display_name, latitude, longitude, is_office }) => ({
        id,
        location_id,
        location_name: display_name,
        latitude,
        longitude,
        is_office,
      })),
    });
  } catch (error) {
    console.error('[attendance] getAbsenLocation', error);
    return res.status(500).json({ message: 'Gagal mengambil lokasi absensi' });
  }
};

export const serveAttendanceFile = (req, res) => {
  const safeFileName = path.basename(req.params.filename);
  const fullPath = resolveAttendanceFilePath(safeFileName);

  if (!fullPath) {
    return res.status(404).json({ message: 'File absensi tidak ditemukan' });
  }

  return res.sendFile(fullPath);
};

export const checkInAttendance = async (req, res) => {
  const employeeId = req.employeeId;
  const today = todayDateString();

  try {
    await assertNotLockedByApprovedFullDayLeave(employeeId);

    if (!req.file) {
      return res.status(422).json({ message: 'Foto masuk wajib dilampirkan' });
    }

    const attendanceModeRaw = String(req.body.attendance_mode || '').trim();
    const modeReasonRaw = String(req.body.mode_reason || '').trim();
    const offDay = await isAttendanceOffDay(employeeId, today);
    const approvedRequest = await getApprovedRequestForDate(employeeId, today);

    let attendanceMode = attendanceModeRaw;
    let modeReason = modeReasonRaw;
    let modeRequestId = null;

    if (approvedRequest) {
      attendanceMode = approvedRequest.request_type;
      modeReason = String(approvedRequest.reason || '').trim();
      modeRequestId = approvedRequest.id;
      if (
        attendanceModeRaw
        && attendanceModeRaw !== approvedRequest.request_type
      ) {
        return res.status(422).json({
          message: `Mode absensi terkunci ke ${String(approvedRequest.request_type).toUpperCase()} sesuai pengajuan yang disetujui`,
        });
      }
    } else if (offDay) {
      return res.status(422).json({
        message: 'Hari ini libur. Ajukan WOD di tab WOD dan tunggu persetujuan sebelum absen.',
      });
    } else {
      if (!attendanceMode) attendanceMode = ATTENDANCE_MODES.REGULAR;
      if (attendanceMode !== ATTENDANCE_MODES.REGULAR) {
        return res.status(422).json({
          message: 'WFA/WOD hanya tersedia setelah pengajuan disetujui. Ajukan dulu di tab WFA atau WOD.',
        });
      }
    }

    assertModeAllowedForDay({ isOffDay: offDay, attendanceMode });
    if (attendanceMode === ATTENDANCE_MODES.WFA || attendanceMode === ATTENDANCE_MODES.WOD) {
      assertModeReasonRequired(attendanceMode, modeReason);
    }

    const { lateReason, lateCategory } = parseLateFields(req.body);
    let lateFields = { lateMinutes: null, lateCategory: null, lateReason: null, lateStatus: null };
    if (attendanceMode === ATTENDANCE_MODES.REGULAR && !isSundayOpenForEmployee(employeeId, today)) {
      lateFields = await validateAndBuildLateFields(today, lateReason, lateCategory);
    }

    const isRegularPunch = attendanceMode === ATTENDANCE_MODES.REGULAR;
    const { office, lat, lng, locationName, insideRadius } = await resolvePunchLocation(
      req.body.latitude,
      req.body.longitude,
      { officeOnly: isRegularPunch }
    );
    const outsideNote = parseOutsideNote(req.body, isRegularPunch && !insideRadius);
    const locationAbsenId = insideRadius ? office.id : null;
    const punchContextIn = derivePunchLocationContext(insideRadius);
    const existing = await getTodayRow(employeeId);

    if (existing?.clock_in) {
      return res.status(409).json({ message: 'Anda sudah melakukan absen masuk hari ini' });
    }
    // Mencegah jam masuk lebih lambat dari jam keluar.
    if (existing?.clock_out) {
      return res.status(409).json({ message: 'Absen keluar hari ini sudah tercatat. Jam masuk diisi oleh HR.' });
    }

    const saved = await savePhoto(employeeId, today, 'foto_masuk', req.file);

    const insertCols = `employee_id, attendance_date, attendance_mode, mode_request_id, clock_in, foto_masuk_path,
            clock_in_latitude, clock_in_longitude, clock_in_location_name, clock_in_outside_note, location_absen_id,
            clock_in_inside_radius, punch_location_context_in, mode_reason,
            late_category, late_reason, late_minutes, late_status, approval_status`;
    const insertVals = `?, ?, ?, ?, NOW(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL`;
    const params = [
      employeeId, today, attendanceMode, modeRequestId, saved.path, lat, lng, locationName, outsideNote, locationAbsenId,
      insideRadius ? 1 : 0, punchContextIn,
      (attendanceMode === ATTENDANCE_MODES.WFA || attendanceMode === ATTENDANCE_MODES.WOD) ? modeReason : null,
      lateFields.lateCategory, lateFields.lateReason, lateFields.lateMinutes, lateFields.lateStatus,
    ];

    let attendanceId;
    if (!existing) {
      const [result] = await aloraMobilePool.query(
        `INSERT INTO tr_worker_attendance (${insertCols}) VALUES (${insertVals})`,
        params
      );
      attendanceId = result.insertId;
    } else {
      await aloraMobilePool.query(
        `UPDATE tr_worker_attendance
         SET attendance_mode = ?,
             mode_request_id = ?,
             clock_in = NOW(),
             foto_masuk_path = ?,
             clock_in_latitude = ?,
             clock_in_longitude = ?,
             clock_in_location_name = ?,
             clock_in_outside_note = ?,
             location_absen_id = ?,
             clock_in_inside_radius = ?,
             punch_location_context_in = ?,
             mode_reason = ?,
             late_category = ?,
             late_reason = ?,
             late_minutes = ?,
             late_status = ?,
             approval_status = NULL,
             updated_at = NOW()
         WHERE id = ?`,
        [
          attendanceMode, modeRequestId, saved.path, lat, lng, locationName, outsideNote, locationAbsenId, insideRadius ? 1 : 0,
          punchContextIn,
          (attendanceMode === ATTENDANCE_MODES.WFA || attendanceMode === ATTENDANCE_MODES.WOD) ? modeReason : null,
          lateFields.lateCategory, lateFields.lateReason, lateFields.lateMinutes, lateFields.lateStatus,
          existing.id,
        ]
      );
      attendanceId = existing.id;
    }

    if (modeRequestId) {
      await aloraMobilePool.query(
        `UPDATE tr_attendance_mode_requests
         SET attendance_id = ?, updated_at = NOW()
         WHERE id = ? AND employee_id = ?`,
        [attendanceId, modeRequestId, employeeId]
      );
    }

    let overtimeDeducted = false;
    if (lateFields.lateMinutes && Number(lateFields.lateMinutes) > 0) {
      const lateM = Number(lateFields.lateMinutes);
      const hoursNeeded = lateHoursNeeded(lateM);
      const rawDeduct = req.body?.deduct_overtime;
      const deductOvertime = rawDeduct === true || rawDeduct === 'true' || rawDeduct === '1';

      // Opt-in: hanya dipotong bila karyawan memilih dan aturan (telat >= 60 menit, saldo cukup) terpenuhi.
      const usableOvertime = deductOvertime ? await getOvertimeUsableBalance(employeeId, today) : 0;

      if (deductOvertime && canChooseLateOvertimeDeduct({ lateMinutes: lateM, usableOvertimeHours: usableOvertime })) {
        await appendOvertimeLedger({
          employeeId,
          attendanceId,
          mutationType: 'used',
          hours: hoursNeeded,
          note: `Potong keterlambatan ${lateM}m (${hoursNeeded}j) tgl ${today}`,
        });

        await aloraMobilePool.query(
          `UPDATE tr_worker_attendance
           SET is_late_waived = 1,
               late_compensation_type = 'overtime',
               late_compensation_hours = ?,
               late_waived_at = NOW(),
               updated_at = NOW()
           WHERE id = ?`,
          [hoursNeeded, attendanceId]
        );
        overtimeDeducted = true;
      }
    }

    const [[inserted]] = await aloraMobilePool.query(
      'SELECT * FROM tr_worker_attendance WHERE id = ?',
      [attendanceId]
    );
    return res.status(201).json({
      message: 'Absen masuk berhasil',
      attendance: serializeAttendance(inserted),
      overtime_deducted: overtimeDeducted,
    });
  } catch (error) {
    const status = error.statusCode || 500;
    if (status === 500) console.error('[attendance] checkInAttendance', error);
    return res.status(status).json({ message: error.message || 'Gagal absen masuk' });
  }
};

export const checkOutAttendance = async (req, res) => {
  const employeeId = req.employeeId;
  const today = todayDateString();

  try {
    await assertNotLockedByApprovedFullDayLeave(employeeId);

    if (!req.file) {
      return res.status(422).json({ message: 'Foto keluar wajib dilampirkan' });
    }

    let existing = await getTodayRow(employeeId);
    const hasClockIn = Boolean(existing?.clock_in);

    if (existing?.clock_out) {
      return res.status(409).json({ message: 'Anda sudah melakukan absen keluar hari ini' });
    }
    if (!hasClockIn && !isCheckoutWithoutCheckinDate(today)) {
      return res.status(409).json({ message: 'Anda belum absen masuk hari ini' });
    }

    let approvedRequest = null;
    if (!hasClockIn) {
      approvedRequest = await getApprovedRequestForDate(employeeId, today);
      if (!approvedRequest && await isAttendanceOffDay(employeeId, today)) {
        return res.status(422).json({
          message: 'Hari ini libur. Ajukan WOD di tab WOD dan tunggu persetujuan sebelum absen.',
        });
      }
    }

    const mode = existing?.attendance_mode || approvedRequest?.request_type || ATTENDANCE_MODES.REGULAR;
    const isRegularPunch = mode === ATTENDANCE_MODES.REGULAR;
    const { lat, lng, locationName, insideRadius } = await resolvePunchLocation(
      req.body.latitude,
      req.body.longitude,
      { officeOnly: isRegularPunch }
    );
    const outsideNote = parseOutsideNote(req.body, isRegularPunch && !insideRadius);

    const saved = await savePhoto(employeeId, today, 'foto_keluar', req.file);

    const punchContextOut = derivePunchLocationContext(insideRadius);
    let durationHours = null;
    if (hasClockIn) {
      const [[durationRow]] = await aloraMobilePool.query(
        `SELECT TIMESTAMPDIFF(SECOND, clock_in, NOW()) AS duration_sec
         FROM tr_worker_attendance WHERE id = ? LIMIT 1`,
        [existing.id]
      );
      const duration = durationHoursFromSeconds(durationRow?.duration_sec);
      if (duration.error) {
        return res.status(400).json({ message: duration.error });
      }
      durationHours = duration.durationHours;
    }

    let todoJson = null;
    if (mode === ATTENDANCE_MODES.WOD) {
      const todoValidated = validateTodoItems(req.body.todo_items);
      if (todoValidated.error) {
        return res.status(422).json({ message: todoValidated.error });
      }
      todoJson = JSON.stringify(todoValidated.items);
    }

    if (!existing) {
      const modeRequestId = approvedRequest?.id ?? null;
      const [result] = await aloraMobilePool.query(
        `INSERT INTO tr_worker_attendance (employee_id, attendance_date, attendance_mode, mode_request_id, mode_reason)
         VALUES (?, ?, ?, ?, ?)`,
        [employeeId, today, mode, modeRequestId, String(approvedRequest?.reason || '').trim() || null]
      );
      existing = { id: result.insertId, mode_request_id: modeRequestId };
      if (modeRequestId) {
        await aloraMobilePool.query(
          `UPDATE tr_attendance_mode_requests
           SET attendance_id = ?, updated_at = NOW()
           WHERE id = ? AND employee_id = ?`,
          [result.insertId, modeRequestId, employeeId]
        );
      }
    }

    // Gated WFA/WOD (via approved mode request): no second Pending after clock out
    const isGatedMode = Boolean(existing.mode_request_id)
      && (mode === ATTENDANCE_MODES.WFA || mode === ATTENDANCE_MODES.WOD);
    const needsApproval = !isGatedMode
      && (mode === ATTENDANCE_MODES.WFA || mode === ATTENDANCE_MODES.WOD);
    const approvalStatus = needsApproval ? 'Pending_Supervisor' : null;

    await aloraMobilePool.query(
      `UPDATE tr_worker_attendance
       SET clock_out = NOW(),
           attendance_mode = ?,
           foto_keluar_path = ?,
           clock_out_latitude = ?,
           clock_out_longitude = ?,
           clock_out_location_name = ?,
           clock_out_outside_note = ?,
           clock_out_inside_radius = ?,
           punch_location_context_out = ?,
           duration_hours = ?,
           todo_items = COALESCE(?, todo_items),
           approval_status = ?,
           supervisor_id = NULL,
           supervisor_approved_at = NULL,
           supervisor_rejection_reason = NULL,
           approved_by = NULL,
           approved_by_name = NULL,
           approved_at = NULL,
           updated_at = NOW()
       WHERE id = ?`,
      [
        mode, saved.path, lat, lng, locationName, outsideNote, insideRadius ? 1 : 0, punchContextOut,
        durationHours, todoJson, approvalStatus, existing.id,
      ]
    );
    const [[updated]] = await aloraMobilePool.query(
      'SELECT * FROM tr_worker_attendance WHERE id = ?',
      [existing.id]
    );

    if (isGatedMode && mode === ATTENDANCE_MODES.WOD) {
      try {
        await applyWodLedgerFromAttendance(updated);
      } catch (ledgerErr) {
        console.error('[attendance] applyWodLedgerFromAttendance', ledgerErr);
      }
    }

    return res.status(200).json({
      message: 'Absen keluar berhasil',
      attendance: serializeAttendance(updated),
    });
  } catch (error) {
    const status = error.statusCode || 500;
    if (status === 500) console.error('[attendance] checkOutAttendance', error);
    return res.status(status).json({ message: error.message || 'Gagal absen keluar' });
  }
};

export const deleteCheckInPhoto = async (req, res) => {
  const employeeId = req.employeeId;
  const today = todayDateString();

  try {
    const existing = await getTodayRow(employeeId);
    requireTodayPhotoEdit(existing, today, 'clock_in', 'Absen masuk belum tercatat');

    if (existing.clock_out) {
      const error = new Error('Tidak dapat menghapus absen masuk setelah absen keluar');
      error.statusCode = 409;
      throw error;
    }

    unlinkAttendancePhoto(employeeId, today, 'foto_masuk', existing.foto_masuk_path);
    await aloraMobilePool.query(
      `UPDATE tr_worker_attendance
       SET clock_in = NULL,
           attendance_mode = NULL,
           foto_masuk_path = NULL,
           clock_in_latitude = NULL,
           clock_in_longitude = NULL,
           clock_in_location_name = NULL,
           clock_in_outside_note = NULL,
           location_absen_id = NULL,
           clock_in_inside_radius = NULL,
           punch_location_context_in = NULL,
           mode_reason = NULL,
           todo_items = NULL,
           duration_hours = NULL,
           approval_status = NULL,
           supervisor_id = NULL,
           supervisor_approved_at = NULL,
           supervisor_rejection_reason = NULL,
           approved_by = NULL,
           approved_by_name = NULL,
           approved_at = NULL,
           late_category = NULL,
           late_reason = NULL,
           late_minutes = NULL,
           late_status = NULL,
           updated_at = NOW()
       WHERE id = ?`,
      [existing.id]
    );
    const [[updated]] = await aloraMobilePool.query(
      'SELECT * FROM tr_worker_attendance WHERE id = ?',
      [existing.id]
    );
    return res.status(200).json({
      message: 'Absensi masuk dihapus. Silakan absen ulang.',
      attendance: serializeAttendance(updated),
    });
  } catch (error) {
    const status = error.statusCode || 500;
    if (status === 500) console.error('[attendance] deleteCheckInPhoto', error);
    return res.status(status).json({ message: error.message || 'Gagal menghapus foto masuk' });
  }
};

export const deleteCheckOutPhoto = async (req, res) => {
  const employeeId = req.employeeId;
  const today = todayDateString();

  try {
    const existing = await getTodayRow(employeeId);
    requireTodayPhotoEdit(existing, today, 'clock_out', 'Absen keluar belum tercatat');

    unlinkAttendancePhoto(employeeId, today, 'foto_keluar', existing.foto_keluar_path);
    await aloraMobilePool.query(
      `UPDATE tr_worker_attendance
       SET clock_out = NULL,
           foto_keluar_path = NULL,
           clock_out_latitude = NULL,
           clock_out_longitude = NULL,
           clock_out_location_name = NULL,
           clock_out_outside_note = NULL,
           clock_out_inside_radius = NULL,
           updated_at = NOW()
       WHERE id = ?`,
      [existing.id]
    );
    const [[updated]] = await aloraMobilePool.query(
      'SELECT * FROM tr_worker_attendance WHERE id = ?',
      [existing.id]
    );
    return res.status(200).json({
      message: 'Absensi keluar dihapus. Silakan absen ulang.',
      attendance: serializeAttendance(updated),
    });
  } catch (error) {
    const status = error.statusCode || 500;
    if (status === 500) console.error('[attendance] deleteCheckOutPhoto', error);
    return res.status(status).json({ message: error.message || 'Gagal menghapus foto keluar' });
  }
};

export const replaceCheckInPhoto = async (req, res) => {
  const employeeId = req.employeeId;
  const today = todayDateString();

  try {
    if (!req.file) {
      return res.status(422).json({ message: 'Foto masuk wajib dilampirkan' });
    }

    const existing = await getTodayRow(employeeId);
    requireTodayPhotoEdit(existing, today, 'clock_in', 'Absen masuk belum tercatat');

    const saved = await savePhoto(employeeId, today, 'foto_masuk', req.file);
    await aloraMobilePool.query(
      `UPDATE tr_worker_attendance
       SET foto_masuk_path = ?, updated_at = NOW()
       WHERE id = ?`,
      [saved.path, existing.id]
    );
    const [[updated]] = await aloraMobilePool.query(
      'SELECT * FROM tr_worker_attendance WHERE id = ?',
      [existing.id]
    );
    return res.status(200).json({
      message: 'Foto masuk diperbarui',
      attendance: serializeAttendance(updated),
    });
  } catch (error) {
    const status = error.statusCode || 500;
    if (status === 500) console.error('[attendance] replaceCheckInPhoto', error);
    return res.status(status).json({ message: error.message || 'Gagal memperbarui foto masuk' });
  }
};

export const replaceCheckOutPhoto = async (req, res) => {
  const employeeId = req.employeeId;
  const today = todayDateString();

  try {
    if (!req.file) {
      return res.status(422).json({ message: 'Foto keluar wajib dilampirkan' });
    }

    const existing = await getTodayRow(employeeId);
    requireTodayPhotoEdit(existing, today, 'clock_out', 'Absen keluar belum tercatat');

    const saved = await savePhoto(employeeId, today, 'foto_keluar', req.file);
    await aloraMobilePool.query(
      `UPDATE tr_worker_attendance
       SET foto_keluar_path = ?, updated_at = NOW()
       WHERE id = ?`,
      [saved.path, existing.id]
    );
    const [[updated]] = await aloraMobilePool.query(
      'SELECT * FROM tr_worker_attendance WHERE id = ?',
      [existing.id]
    );
    return res.status(200).json({
      message: 'Foto keluar diperbarui',
      attendance: serializeAttendance(updated),
    });
  } catch (error) {
    const status = error.statusCode || 500;
    if (status === 500) console.error('[attendance] replaceCheckOutPhoto', error);
    return res.status(status).json({ message: error.message || 'Gagal memperbarui foto keluar' });
  }
};

function formatHM(minutesVal) {
  const totalM = Math.max(0, Math.round(Number(minutesVal) || 0));
  const h = Math.floor(totalM / 60);
  const m = totalM % 60;
  return {
    hours: h,
    minutes: m,
    label: `${h}j ${String(m).padStart(2, '0')}m`,
  };
}

function hoursToMinutes(hoursVal) {
  return Math.round((Number(hoursVal) || 0) * 60);
}

export const getCutoffSummary = async (req, res) => {
  const employeeId = req.employeeId;
  const nowPeriod = getCutoffPeriodForToday() || { month: new Date().getMonth() + 1, year: new Date().getFullYear() };
  const cutoffMonth = Number(req.query.cutoffMonth || nowPeriod.month);
  const cutoffYear = Number(req.query.cutoffYear || nowPeriod.year);

  const range = buildPeriodRange(cutoffMonth, cutoffYear);
  if (!range) {
    return res.status(400).json({ message: 'Periode cutoff tidak valid' });
  }

  const { periodStart, periodEnd } = range;

  try {
    // 1. Fetch attendance rows in period
    const [attendanceRows] = await aloraMobilePool.query(
      `SELECT * FROM tr_worker_attendance
       WHERE employee_id = ? AND attendance_date >= ? AND attendance_date <= ?
       ORDER BY attendance_date ASC`,
      [employeeId, periodStart, periodEnd]
    );

    // 2. Fetch approved leaves overlapping period
    const [leaveRows] = await aloraMobilePool.query(
      `SELECT id, leave_type, duration_type, start_date, end_date, doctor_note_path,
              funding_ro_hours, funding_overtime_hours, funding_unpaid_hours,
              leave_duration_hours
       FROM tr_worker_leaves
       WHERE employee_id = ? AND status = 'disetujui'
         AND start_date <= ? AND end_date >= ?`,
      [employeeId, periodEnd, periodStart]
    );

    // 3. Fetch approved sessions
    const [sessionRows] = await aloraMobilePool.query(
      `SELECT id, session_type, work_date, status, duration_hours
       FROM tr_attendance_sessions
       WHERE employee_id = ? AND status = 'disetujui'
         AND work_date >= ? AND work_date <= ?`,
      [employeeId, periodStart, periodEnd]
    );

    // 4. Overtime ledger & lembur form
    const [[otEarnedLedger]] = await aloraMobilePool.query(
      `SELECT COALESCE(SUM(l.hours), 0) AS total
       FROM tr_overtime_ledger l
       LEFT JOIN tr_attendance_sessions s ON s.id = l.session_id
       LEFT JOIN tr_worker_lembur_ro r ON r.id = l.lembur_ro_id
       WHERE l.employee_id = ?
         AND l.mutation_type = 'earned'
         AND COALESCE(DATE(s.work_date), DATE(r.work_date), DATE(l.created_at)) >= ?
         AND COALESCE(DATE(s.work_date), DATE(r.work_date), DATE(l.created_at)) <= ?`,
      [employeeId, periodStart, periodEnd]
    );

    const [[otUsedLedger]] = await aloraMobilePool.query(
      `SELECT COALESCE(SUM(l.hours), 0) AS total
       FROM tr_overtime_ledger l
       LEFT JOIN tr_worker_leaves lv ON lv.id = l.leave_id
       WHERE l.employee_id = ?
         AND l.mutation_type = 'used'
         AND COALESCE(DATE(lv.start_date), DATE(l.created_at)) >= ?
         AND COALESCE(DATE(lv.start_date), DATE(l.created_at)) <= ?`,
      [employeeId, periodStart, periodEnd]
    );

    const [[lemburFormRow]] = await aloraMobilePool.query(
      `SELECT COALESCE(SUM(duration_hours), 0) AS total
       FROM tr_worker_lembur_ro
       WHERE employee_id = ? AND status = 'disetujui'
         AND work_date >= ? AND work_date <= ?`,
      [employeeId, periodStart, periodEnd]
    );

    const otEarnedHours = Math.max(Number(otEarnedLedger?.total || 0), Number(lemburFormRow?.total || 0));
    const otUsedHours = Number(otUsedLedger?.total || 0);
    const otPaidHours = Math.max(0, otEarnedHours - otUsedHours);

    // 5. Aggregate day by day
    const attendanceByDate = new Map();
    for (const row of attendanceRows) {
      attendanceByDate.set(toDateOnlyJakarta(row.attendance_date), row);
    }

    // Fetch cut-off additional holidays
    const [[cutoffHolidayRow]] = await aloraMobilePool.query(
      `SELECT additional_holiday_days, notes
       FROM mst_cutoff_holiday
       WHERE cutoff_month = ? AND cutoff_year = ? LIMIT 1`,
      [cutoffMonth, cutoffYear]
    );
    const additionalHolidayDays = Math.max(0, Number(cutoffHolidayRow?.additional_holiday_days || 0));

    let totalDays = 0;
    let sundayDays = 0;
    let workDays = 0;

    let hadirHarian = 0;
    let wfa = 0;
    let sakitSkd = 0;
    let replaceOff = 0;
    let cuti = 0;
    let izinPakaiLembur = 0;
    let halfDay = 0;

    let tidakHadirHarian = 0;
    let wod = 0;
    let sakitNonSkd = 0;
    let izinUnpaidLeave = 0;

    let unpaidHourIzinLemburM = 0;
    let unpaidHourHalfDayM = 0;

    const processedLeaveUnpaidIds = new Set();

    let curr = periodStart;
    const todayStr = todayDateStringJakarta();

    while (curr <= periodEnd) {
      totalDays += 1;
      const isSunday = jakartaWeekday(curr) === 0;
      if (isSunday) {
        sundayDays += 1;
      }
      const isOff = await isAttendanceOffDay(employeeId, curr);
      if (!isOff) {
        workDays += 1;
      }

      const att = attendanceByDate.get(curr);
      const dayLeaves = leaveRows.filter((l) => {
        const s = toDateOnlyJakarta(l.start_date);
        const e = toDateOnlyJakarta(l.end_date);
        return curr >= s && curr <= e;
      });
      const daySessions = sessionRows.filter((s) => toDateOnlyJakarta(s.work_date) === curr);

      const hasClockIn = Boolean(att?.clock_in);
      const isWodMode = att?.attendance_mode === 'wod' || daySessions.some((s) => s.session_type === 'earned_replace_off');
      const isWfaMode = att?.attendance_mode === 'wfa';

      let matchedDay = false;

      // Check leaves first
      if (dayLeaves.length > 0) {
        for (const l of dayLeaves) {
          const ltype = String(l.leave_type || '').toLowerCase();
          const dtype = String(l.duration_type || '').toLowerCase();
          const isPartial = dtype === 'partial' || dtype === 'half_day_morning' || dtype === 'half_day_afternoon';

          if (isPartial) {
            halfDay += 1;
            matchedDay = true;
            if (!processedLeaveUnpaidIds.has(l.id)) {
              processedLeaveUnpaidIds.add(l.id);
              const totalHours = Number(l.leave_duration_hours) || 4;
              const roCovered = Number(l.funding_ro_hours || 0);
              const otCovered = Number(l.funding_overtime_hours || 0);
              const coveredHours = roCovered + otCovered;

              const unpaidHours = l.funding_unpaid_hours != null
                ? Math.max(0, Number(l.funding_unpaid_hours))
                : Math.max(0, totalHours - coveredHours);

              if (unpaidHours > 0) {
                unpaidHourHalfDayM += hoursToMinutes(unpaidHours);
              }
            }
          } else if (ltype === 'cuti') {
            cuti += 1;
            matchedDay = true;
          } else if (ltype === 'sakit') {
            if (l.doctor_note_path) {
              sakitSkd += 1;
            } else {
              sakitNonSkd += 1;
            }
            matchedDay = true;
          } else if (ltype === 'wfa') {
            wfa += 1;
            matchedDay = true;
          } else if (ltype === 'izin') {
            const ro = Number(l.funding_ro_hours || 0);
            const ot = Number(l.funding_overtime_hours || 0);
            const unpaid = Number(l.funding_unpaid_hours || 0);

            if (ot > 0) {
              izinPakaiLembur += 1;
              if (unpaid > 0 && !processedLeaveUnpaidIds.has(l.id)) {
                processedLeaveUnpaidIds.add(l.id);
                unpaidHourIzinLemburM += hoursToMinutes(unpaid);
              }
            } else if (ro > 0) {
              replaceOff += 1;
            } else {
              izinUnpaidLeave += 1;
            }
            matchedDay = true;
          }
        }
      }

      // Check WOD
      if (isWodMode) {
        wod += 1;
        matchedDay = true;
      } else if (isWfaMode && !matchedDay) {
        if (hasClockIn) {
          wfa += 1;
          matchedDay = true;
        }
      } else if (hasClockIn && !matchedDay) {
        hadirHarian += 1;
        matchedDay = true;
      }

      // If not matched and it's a scheduled work day in the past, count as Alpa (Tidak Hadir Harian)
      if (!matchedDay && !isOff && curr <= todayStr) {
        tidakHadirHarian += 1;
      }

      curr = addDaysDateString(curr, 1);
    }

    // 6. Terlambat
    let terlambatTerencanaCount = 0;
    let terlambatTerencanaM = 0;
    let terlambatTidakTerencanaCount = 0;
    let terlambatTidakTerencanaM = 0;

    for (const att of attendanceRows) {
      const lateM = Math.max(0, Number(att.late_minutes) || 0);
      const isLate = lateM > 0 || att.late_category != null || att.late_reason != null;
      if (isLate) {
        if (att.late_category === 'planned') {
          terlambatTerencanaCount += 1;
          terlambatTerencanaM += lateM;
        } else {
          terlambatTidakTerencanaCount += 1;
          terlambatTidakTerencanaM += lateM;
        }
      }
    }

    const totalHolidayDays = sundayDays + additionalHolidayDays;
    const finalWorkDays = Math.max(0, totalDays - totalHolidayDays);

    const totalPaidDays = hadirHarian + wfa + sakitSkd + replaceOff + cuti + izinPakaiLembur + halfDay;

    // Menyesuaikan Tidak Hadir Harian dengan Hari Kerja Seharusnya dikurangi Total Paid Days
    const otherOff = wod + sakitNonSkd + izinUnpaidLeave;
    const expectedOff = Math.max(0, finalWorkDays - totalPaidDays);
    const finalTidakHadirHarian = Math.max(0, expectedOff - otherOff);
    const finalTotalOff = finalTidakHadirHarian + otherOff;

    const totalUnpaidM = unpaidHourIzinLemburM + unpaidHourHalfDayM;
    const totalTerlambatCount = terlambatTerencanaCount + terlambatTidakTerencanaCount;
    const totalTerlambatM = terlambatTerencanaM + terlambatTidakTerencanaM;

    return res.json({
      success: true,
      data: {
        period: {
          cutoffMonth,
          cutoffYear,
          periodStart,
          periodEnd,
        },
        stats: {
          total_days: totalDays,
          sunday_days: sundayDays,
          additional_holiday_days: additionalHolidayDays,
          holiday_days: totalHolidayDays,
          work_days: finalWorkDays,
        },
        paid_days: {
          hadir_harian: hadirHarian,
          wfa,
          sakit_skd: sakitSkd,
          replace_off: replaceOff,
          cuti,
          izin_pakai_lembur: izinPakaiLembur,
          half_day: halfDay,
          total: totalPaidDays,
        },
        off_days: {
          tidak_hadir_harian: finalTidakHadirHarian,
          wod,
          sakit_non_skd: sakitNonSkd,
          izin_unpaid_leave: izinUnpaidLeave,
          total: finalTotalOff,
        },
        unpaid_hours: {
          izin_pakai_lembur: formatHM(unpaidHourIzinLemburM),
          half_day: formatHM(unpaidHourHalfDayM),
          total: formatHM(totalUnpaidM),
        },
        terlambat: {
          terencana: {
            count: terlambatTerencanaCount,
            duration: formatHM(terlambatTerencanaM),
          },
          tidak_terencana: {
            count: terlambatTidakTerencanaCount,
            duration: formatHM(terlambatTidakTerencanaM),
          },
          total: {
            count: totalTerlambatCount,
            duration: formatHM(totalTerlambatM),
          },
        },
        lembur: {
          saldo_lembur: formatHM(hoursToMinutes(otEarnedHours)),
          lembur_terpakai: formatHM(hoursToMinutes(otUsedHours)),
          lembur_dibayar: formatHM(hoursToMinutes(otPaidHours)),
        },
      },
    });
  } catch (error) {
    console.error('[attendance] getCutoffSummary error', error);
    return res.status(500).json({ message: 'Gagal mengambil rekap ringkasan cutoff' });
  }
};

