// Bambu Lab printer driver — MQTT over TLS + FTPS
// Connector family: Bambu MQTT
// Implements the shared driver interface: getStatus, uploadAndPrint, cancelJob, checkIfPrinting
//
// Prerequisites on the printer (both required):
//   Settings → Network → LAN Only Mode: ON
//   Settings → Network → Developer Mode: ON  ← appears after LAN Mode is on
//   Developer Mode eliminates the X.509 certificate signing requirement for commands.
//
// Credentials stored in DB:
//   printer.ip            — local IP address
//   printer.api_key       — access code (shown on printer screen under WiFi settings)
//   printer.serial_number — device serial number (used as MQTT topic path)
//
// Connection model (differs from Prusa/Elegoo):
//   Bambu pushes status to device/{serial}/report continuously — there is no
//   request/response polling. We subscribe once and cache the latest payload.
//   getStatus() returns from cache instantly. OFFLINE is returned until the
//   first status message arrives, and again if the cache is older than
//   STATUS_STALE_MS. A dropped socket may keep serving a fresh IDLE/PRINTING
//   cache so the poller does not flap; FINISHED is never served across a
//   drop (avoids double-credit). MQTT auto-reconnect is disabled; we back
//   off ourselves so a powered-off printer is not hammered every 5s.
//
// Bambu sends partial status updates, not full state each time.
// We merge each incoming update into conn.latestPrint so no fields are lost.
//
// Protocol reference: https://github.com/Doridian/OpenBambuAPI

const mqtt     = require('mqtt');
const ftp      = require('basic-ftp');
const path     = require('path');
const fs       = require('fs');

// Map of printer.id → { client, latestPrint, connected, lastMessageAt, … }
const connections = new Map();

// mqtt.js reconnectPeriod is a fixed interval (a function is treated as NaN).
// A 5s retry floods Loki and the printer when the X1C is off or kicking us.
const BACKOFF_MIN_MS     = 5_000;
const BACKOFF_MAX_MS     = 120_000;
const RECONNECT_LOG_MS   = 60_000;
const STATUS_STALE_MS    = 90_000;

function nextBackoffMs(attempts) {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * (2 ** Math.min(attempts, 5)));
}

function hasFreshStatus(conn) {
  return !!(conn.latestPrint && (Date.now() - conn.lastMessageAt) < STATUS_STALE_MS);
}

// ─── Connection management ────────────────────────────────────────────────────

// Returns (or creates) the connection object for a printer.
// The MQTT connection is established in the background — callers should
// check conn.connected before sending commands.
function getOrCreateConnection(printer) {
  if (connections.has(printer.id)) {
    return connections.get(printer.id);
  }

  const serial = printer.serial_number;
  const conn   = {
    client: null,
    latestPrint: null,
    connected: false,
    lastMessageAt: 0,
    lastReconnectLogAt: 0,
    lastErrorLogAt: 0,
    reconnectAttempts: 0,
    reconnectTimer: null,
    stopping: false,
  };
  connections.set(printer.id, conn);

  const client = mqtt.connect(`mqtts://${printer.ip}:8883`, {
    username:           'bblp',
    password:           printer.api_key, // access code from printer WiFi settings
    clientId:           `pfm-${printer.id}`,
    rejectUnauthorized: false,          // Bambu uses a self-signed TLS certificate — intentional
    keepalive:          60,
    reconnectPeriod:    0,              // we back off on 'close' ourselves
    connectTimeout:     10000,
  });

  conn.client = client;

  function clearReconnectTimer() {
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
  }

  function scheduleReconnect() {
    if (conn.stopping || conn.reconnectTimer) return;
    const delay = nextBackoffMs(conn.reconnectAttempts);
    conn.reconnectAttempts += 1;
    const now = Date.now();
    if (now - conn.lastReconnectLogAt >= RECONNECT_LOG_MS) {
      conn.lastReconnectLogAt = now;
      console.log(`[bambu] ${printer.name} reconnecting in ${delay}ms…`);
    }
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null;
      try { client.reconnect(); } catch (_) {}
    }, delay);
  }

  client.on('connect', () => {
    conn.connected = true;
    conn.reconnectAttempts = 0;
    clearReconnectTimer();

    // Subscribe to the printer's status push topic
    client.subscribe(`device/${serial}/report`, (err) => {
      if (err) console.warn(`[bambu] ${printer.name} subscribe error:`, err.message);
    });

    // Request an immediate full status dump so the cache is populated right away
    // rather than waiting for the next natural push interval.
    // push_target: 1 is omitted: ha-bambulab / OpenBambuAPI send bare pushall,
    // and push_target has been observed to drop the LAN MQTT session on some
    // X1C firmware revisions (reconnect storm).
    client.publish(`device/${serial}/request`, JSON.stringify({
      pushing: { sequence_id: '0', command: 'pushall' },
    }));

    console.log(`[bambu] Connected to ${printer.name} (${printer.ip})`);
  });

  client.on('message', (_topic, message) => {
    try {
      const data = JSON.parse(message.toString());
      // All status fields arrive under data.print.
      // Merge — Bambu sends partial updates, not a full snapshot each time.
      if (data.print) {
        const update = data.print;
        const previous = conn.latestPrint || {};
        conn.latestPrint = { ...previous, ...update };
        conn.lastMessageAt = Date.now();

        // Surface command acknowledgements and meaningful state transitions.
        // Without this, the scheduler only sees FAILED/PAUSE and hides the
        // firmware's result/reason/error details that explain a rejected job.
        const has = key => Object.prototype.hasOwnProperty.call(update, key);
        const commandReply = has('command') && (has('result') || has('reason') || has('code'));
        const enteredFailure =
          ['FAILED', 'PAUSE'].includes(update.gcode_state) &&
          update.gcode_state !== previous.gcode_state;
        const printErrorChanged =
          has('print_error') &&
          Number(update.print_error) !== 0 &&
          update.print_error !== previous.print_error;
        const stageChanged =
          has('mc_print_stage') &&
          update.mc_print_stage !== previous.mc_print_stage;

        if (commandReply || enteredFailure || printErrorChanged || stageChanged) {
          const diagnostic = {};
          for (const key of [
            'sequence_id', 'command', 'result', 'reason', 'code', 'error_code',
            'print_error', 'gcode_state', 'mc_print_stage', 'mc_percent',
            'bed_temper', 'bed_target_temper', 'nozzle_temper',
            'nozzle_target_temper', 'subtask_name',
          ]) {
            if (has(key)) diagnostic[key] = update[key];
          }
          console.log(`[bambu] MQTT report ← ${printer.name}: ${JSON.stringify(diagnostic)}`);
        }
      }
    } catch (err) {
      if (process.env.DEBUG_BAMBU) {
        console.warn(`[bambu] ${printer.name} invalid MQTT report:`, err?.message || err);
      }
    }
  });
  client.on('close', () => {
    conn.connected = false;
    scheduleReconnect();
  });

  client.on('offline', () => {
    conn.connected = false;
  });

  client.on('error', (err) => {
    conn.connected = false;
    const now = Date.now();
    if (now - conn.lastErrorLogAt >= RECONNECT_LOG_MS) {
      conn.lastErrorLogAt = now;
      console.warn(`[bambu] ${printer.name} error:`, err?.message || err);
    }
  });

  return conn;
}

function dropConnection(printerId) {
  const conn = connections.get(printerId);
  if (conn) {
    conn.stopping = true;
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    try { conn.client?.end(true); } catch (_) {}
    connections.delete(printerId);
  }
}

// ─── Canonical state mapping ──────────────────────────────────────────────────

// Maps Bambu gcode_state strings to canonical status strings.
// Source: OpenBambuAPI — https://github.com/Doridian/OpenBambuAPI
//
// RUNNING  = Active print in progress
// PREPARE  = Bed leveling, heating, homing before first layer — treat as PRINTING
// IDLE     = Standby, no print loaded
// PAUSE    = Print paused by operator or firmware event
// FINISH   = Print complete — triggers operator confirmation in farm UI
// FAILED   = Print did not complete — covers BOTH firmware-detected failures and
//            user-cancelled prints. See the print_error disambiguation in getStatus.
function mapStatus(gcodeState) {
  switch (gcodeState) {
    case 'RUNNING':  return 'PRINTING';
    case 'PREPARE':  return 'PRINTING'; // calibration/homing before layers begin
    case 'IDLE':     return 'IDLE';
    case 'PAUSE':    return 'PAUSED';
    case 'FINISH':   return 'FINISHED';
    case 'FAILED':   return 'ERROR';
    default:         return 'UNKNOWN';
  }
}

// ─── Status ──────────────────────────────────────────────────────────────────

// Bambu reports a user-cancelled print (Stop pressed on the printer screen) as
// gcode_state FAILED — the same state as a genuine print failure — and keeps
// reporting FAILED until the next print starts or the printer power-cycles.
// The two cases are distinguished by print_error:
//   50348044 (0x0300400C) — print cancelled by the user; sent for a few seconds
//                           after the stop, then print_error resets to 0 while
//                           gcode_state stays FAILED
//   any other nonzero     — genuine firmware-detected failure
//   0                     — no active error; FAILED with no error code is a
//                           settled user cancel
// Ref: ha-bambulab pybambu/models.py (isCanceledPrint handling)
const BAMBU_USER_CANCELLED = 50348044;

// Returns { status, progress, timeRemaining, currentFile }
// status is a canonical string: IDLE | PRINTING | FINISHED | PAUSED | STOPPED | ERROR | OFFLINE | UNKNOWN
// progress (0–100), timeRemaining (seconds), and currentFile are null when not printing.
async function getStatus(printer) {
  if (!printer.serial_number) {
    // Misconfigured — serial number required for MQTT topics
    return { status: 'OFFLINE', progress: null, timeRemaining: null, currentFile: null };
  }

  const conn = getOrCreateConnection(printer);

  if (!hasFreshStatus(conn)) {
    // No status yet, or the last push is older than STATUS_STALE_MS.
    // Connection retries in the background with exponential backoff.
    return { status: 'OFFLINE', progress: null, timeRemaining: null, currentFile: null };
  }

  // Never echo a cached FINISH across a dropped socket; that is how
  // FINISHED → OFFLINE → FINISHED double-credits a job. Other states may
  // ride a short blip so the 15s poller does not flap.
  if (!conn.connected && mapStatus(conn.latestPrint.gcode_state) === 'FINISHED') {
    return { status: 'OFFLINE', progress: null, timeRemaining: null, currentFile: null };
  }

  const print = conn.latestPrint;
  let status  = mapStatus(print.gcode_state);

  // User-cancelled prints report FAILED — remap to STOPPED so the scheduler
  // cancels the job (rather than failing it) and the UI doesn't show a false
  // error. Real failures carry a persistent nonzero print_error.
  if (status === 'ERROR') {
    const printError = print.print_error ?? 0;
    if (printError === 0 || printError === BAMBU_USER_CANCELLED) {
      status = 'STOPPED';
    }
  }

  const progress = (status === 'PRINTING' || status === 'PAUSED')
    ? (print.mc_percent ?? null)
    : null;

  // Bambu reports mc_remaining_time in minutes — convert to seconds for UI consistency.
  const timeRemaining = (status === 'PRINTING' || status === 'PAUSED')
    ? (print.mc_remaining_time != null ? print.mc_remaining_time * 60 : null)
    : null;

  // subtask_name is the file or project currently printing.
  // Strip the multer-prepended timestamp prefix (e.g. "1712345678901_benchy.gcode").
  const rawFilename = (status === 'PRINTING' || status === 'PAUSED')
    ? (print.subtask_name ?? null)
    : null;
  const currentFile = rawFilename ? rawFilename.replace(/^\d+_/, '') : null;

  return { status, progress, timeRemaining, currentFile };
}

// ─── Upload & Print ───────────────────────────────────────────────────────────

// Returns the current AMS slot list from the cached MQTT state, or null if not connected.
// Each slot: { slot, type, color }
//   slot  — compound id: (ams_unit * 4) + tray_id, or -1 for external spool
//   type  — filament type string e.g. 'PLA', or '' if unknown
//   color — RRGGBBAA hex string, or null
// Empty trays (no tray_type field) are omitted. External spool is always included.
function getAmsSlots(printer) {
  const conn = connections.get(printer.id);
  if (!conn?.latestPrint) return null;

  const slots = [];

  const amsUnits = conn.latestPrint.ams?.ams || [];
  for (const unit of amsUnits) {
    const amsId = parseInt(unit.id, 10);
    for (const tray of unit.tray || []) {
      if (!tray.tray_type) continue; // empty slot — no filament loaded
      slots.push({
        slot:  amsId * 4 + parseInt(tray.id, 10),
        type:  tray.tray_type,
        color: tray.tray_color || null,
      });
    }
  }

  // External spool is always an option regardless of whether filament is loaded
  const vt = conn.latestPrint.vt_tray;
  slots.push({
    slot:  -1,
    type:  vt?.tray_type || '',
    color: vt?.tray_color || null,
  });

  return slots;
}

// Normalize legacy single-slot values and new per-filament arrays into the
// flat absolute-tray-ID array expected by Bambu's project_file command.
function normalizeAmsMapping(value) {
  let raw = value;

  if (raw == null || raw === '') return [-1];

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [-1];

    try {
      raw = trimmed.startsWith('[') ? JSON.parse(trimmed) : trimmed.split(',');
    } catch (_) {
      throw new Error(
        'Invalid Bambu AMS mapping — expected a JSON array or comma-separated slot list'
      );
    }
  }

  if (!Array.isArray(raw)) raw = [raw];
  if (raw.length === 0) return [-1];

  const mapping = raw.map(item => Number(item));
  if (mapping.some(item => !Number.isInteger(item) || item < -1)) {
    throw new Error(
      'Invalid Bambu AMS mapping — slots must be integers greater than or equal to -1'
    );
  }

  return mapping;
}

function normalizedModelName(printer) {
  return String(printer.model || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

function isH2Family(printer) {
  return new Set(['h2', 'h2c', 'h2d', 'h2dpro', 'h2s', 'x2d'])
    .has(normalizedModelName(printer));
}

function buildAmsPayload(printer, requestedMapping) {
  if (!isH2Family(printer)) {
    const usesAms = requestedMapping.some(slot => slot >= 0 && slot < 254);

    // Plain external-spool print, no AMS slot requested. Per OpenBambuAPI's
    // documented project_file base case, ams_mapping is the empty string and
    // use_ams is false: sending a padded array of -1 here (even a correctly
    // sized one) makes the firmware attempt and fail an AMS mapping-table
    // lookup, pausing at the heatbed stage with HMS 07FF-8012 / 0700-8012
    // ("failed to get AMS mapping table").
    if (!usesAms) {
      return { use_ams: false, ams_mapping: '' };
    }

    // X1/P1/A1 firmware wants a project-length table: one entry per filament
    // used in the sliced file (array position = filament index in the
    // project), value = destination AMS tray id. Confirmed against Bambu
    // Studio's own SelectMachine.cpp, which builds this array sized to
    // filament_presets.size(), not a fixed length. A five-element array
    // padded with leading -1 (as an earlier version of this function sent,
    // based on a community wiki page whose own "Key Rules" table contradicts
    // its own "How AMS Mapping Works" explanation on this point) reproduced
    // the exact original symptom on real X1C hardware: bed and nozzle both
    // reach target temperature but the printer hangs reporting
    // waiting_for_heatbed_temperature (stg_cur 54) instead of proceeding.
    return { use_ams: true, ams_mapping: requestedMapping };
  }

  // H2-family firmware uses a project-length table plus a parallel structured
  // table. The upload UI's -1 means "use the external spool" for a used
  // filament, which H2 represents as virtual tray 254.
  const amsMapping = requestedMapping.map(slot =>
    slot === -1 || slot === 255 ? 254 : slot
  );

  const amsMapping2 = amsMapping.map(slot => {
    if (slot === 254) return { ams_id: 254, slot_id: 254 };
    if (slot < 0 || slot === 255) return { ams_id: 255, slot_id: 255 };
    if (slot >= 128) return { ams_id: 128, slot_id: slot - 128 };

    return {
      ams_id: Math.floor(slot / 4),
      slot_id: slot % 4,
    };
  });

  return {
    // Current H2 firmware still performs mapping lookup for external-feed jobs.
    use_ams: true,
    ams_mapping: amsMapping,
    ams_mapping2: amsMapping2,
  };
}

// Returns the Metadata/plate_N.gcode path that project_file's "param" field
// must reference. A 3MF exported from a multi-plate Bambu Studio project
// carries thumbnails/configs for every plate but only contains a plate_N.gcode
// entry for the plate that was actually sliced (that N is not necessarily 1).
// Hardcoding "Metadata/plate_1.gcode" sends the firmware a path that doesn't
// exist in the archive whenever the sliced plate isn't plate 1, which the
// printer reports as HMS 0500-4003 "unable to parse the file", not an upload
// or AMS-mapping error. Reads the ZIP central directory directly (3MF is a
// ZIP container) rather than adding a new dependency for this one lookup.
function findSlicedPlatePath(threeMfPath) {
  const buffer = fs.readFileSync(threeMfPath);

  // End Of Central Directory record: signature 0x06054b50, minimum 22 bytes,
  // optionally preceded by a comment of up to 65535 bytes.
  const EOCD_SIGNATURE = 0x06054b50;
  const minSearchOffset = Math.max(0, buffer.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minSearchOffset; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIGNATURE) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error(`Could not read 3MF archive structure in ${path.basename(threeMfPath)}`);
  }

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset    = buffer.readUInt32LE(eocdOffset + 16);

  const CD_SIGNATURE = 0x02014b50;
  const plateGcodePattern = /^Metadata\/plate_\d+\.gcode$/;
  const matches = [];

  let offset = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (buffer.readUInt32LE(offset) !== CD_SIGNATURE) break;
    const nameLength    = buffer.readUInt16LE(offset + 28);
    const extraLength   = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);

    if (plateGcodePattern.test(name)) matches.push(name);

    offset += 46 + nameLength + extraLength + commentLength;
  }

  if (matches.length === 0) {
    throw new Error(
      `3MF file ${path.basename(threeMfPath)} has no sliced plate gcode (no Metadata/plate_N.gcode entry)`
    );
  }
  if (matches.length > 1) {
    throw new Error(
      `3MF file ${path.basename(threeMfPath)} has multiple sliced plates (${matches.join(', ')}), ` +
      `export a single plate for farm printing`
    );
  }

  return matches[0];
}

// Uploads the G-code file to the printer via FTPS, then triggers printing via MQTT.
// gcodeFullPath must be a resolved absolute path that already exists on disk.
// options.amsSlot accepts a legacy single slot, JSON-array string, or array.
// options.amsMapping is the preferred direct per-filament array.
async function uploadAndPrint(printer, gcodeFullPath, _filename, options = {}) {
  const { amsSlot = null, amsMapping = null } = options;
  if (!printer.serial_number) {
    throw new Error(`Bambu printer ${printer.name} has no serial number configured`);
  }

  const onPrinterFilename = path.basename(gcodeFullPath);
  const ext = path.extname(onPrinterFilename).toLowerCase();
  const normalizedAmsMapping = normalizeAmsMapping(amsMapping ?? amsSlot);
  const isH2 = isH2Family(printer);

  // Bambu printers only support .3mf files via the project_file MQTT command.
  // The gcode_file command is non-functional on A-series (A1, A2, A2L) and
  // wrapping a plain gcode in a minimal .3mf does not satisfy firmware validation.
  // Operators must export .3mf from Bambu Studio or Orca Slicer.
  if (ext !== '.3mf') {
    throw new Error(
      `Bambu printer ${printer.name} requires a .3mf file. ` +
      `Export from Bambu Studio or Orca Slicer instead of uploading a plain .gcode.`
    );
  }

  const platePath = findSlicedPlatePath(gcodeFullPath);

  // ── FTPS upload ──────────────────────────────────────────────────────────
  // .3mf files go to the SD card root.
  console.log(`[bambu] Uploading ${onPrinterFilename} to ${printer.name} via FTPS…`);

  const ftpClient = new ftp.Client();
  ftpClient.ftp.verbose = !!process.env.DEBUG_BAMBU;

  try {
    await ftpClient.access({
      host:    printer.ip,
      port:    990,
      user:    'bblp',
      password: printer.api_key,
      secure:  'implicit',
      secureOptions: {
	rejectUnauthorized: false,
	host: printer.ip,
      },
    });

    await ftpClient.uploadFrom(gcodeFullPath, onPrinterFilename);
    console.log(`[bambu] Upload complete on ${printer.name}`);
  } finally {
    ftpClient.close();
  }

  // ── MQTT print trigger ───────────────────────────────────────────────────
  const conn = getOrCreateConnection(printer);

  if (!conn.connected) {
    throw new Error(`Bambu printer ${printer.name} MQTT not connected — cannot trigger print`);
  }

  // X1/P1/A1 and H2 firmware families require different mapping shapes.
  const subtaskName = path.basename(_filename || onPrinterFilename, '.3mf');
  const amsPayload = buildAmsPayload(printer, normalizedAmsMapping);
  const printPayload = {
    sequence_id:     '0',
    command:         'project_file',
    param:           platePath,
    subtask_name:    subtaskName,
    url:             `ftp:///${onPrinterFilename}`,
    md5:             '',
    bed_type:        'auto',
    timelapse:       false,
    bed_leveling:    true,
    flow_cali:       false,
    vibration_cali:  true,
    layer_inspect:   false,
    ...amsPayload,
    profile_id:      '0',
    project_id:      '0',
    subtask_id:      '0',
    task_id:         '0',
  };

  // H2 firmware expects the remote file field; X1/P1/A1 uses the legacy
  // project_file shape and should not receive H2-only fields.
  if (isH2) printPayload.file = onPrinterFilename;

  const mqttPayload = JSON.stringify({ print: printPayload });
  console.log(`[bambu] MQTT payload → ${printer.name}: ${mqttPayload}`);
  conn.client.publish(`device/${printer.serial_number}/request`, mqttPayload, (err) => {
    if (err) console.error(`[bambu] MQTT publish failed for ${printer.name}:`, err.message);
    else console.log(`[bambu] MQTT publish confirmed for ${printer.name}`);
  });
}

// ─── File cleanup ─────────────────────────────────────────────────────────────

// Deletes a file from the printer's SD card via FTPS.
// Called by the scheduler after a job finishes to prevent accumulation of files.
async function deleteFile(printer, filename) {
  if (!filename) return;

  // All 3MF project containers are uploaded to the SD-card root.
  const remotePath = filename;

  const ftpClient = new ftp.Client();
  ftpClient.ftp.verbose = !!process.env.DEBUG_BAMBU;

  try {
    await ftpClient.access({
      host:    printer.ip,
      port:    990,
      user:    'bblp',
      password: printer.api_key,
      secure:  'implicit',
      secureOptions: { rejectUnauthorized: false },
    });

    await ftpClient.remove(remotePath);
    console.log(`[bambu] Deleted ${remotePath} from ${printer.name}`);
  } catch (err) {
    // Non-fatal — file may have already been deleted or never uploaded
    console.warn(`[bambu] Could not delete ${filename} from ${printer.name}: ${err.message}`);
  } finally {
    ftpClient.close();
  }
}

// ─── Cancel ──────────────────────────────────────────────────────────────────

async function cancelJob(printer) {
  if (!printer.serial_number) return;

  const conn = connections.get(printer.id);
  if (!conn?.connected) {
    console.warn(`[bambu] ${printer.name} not connected — cannot cancel`);
    return;
  }

  conn.client.publish(`device/${printer.serial_number}/request`, JSON.stringify({
    print: { sequence_id: '0', command: 'stop' },
  }));

  console.log(`[bambu] Job cancelled on ${printer.name}`);
}

// ─── Check if printing ────────────────────────────────────────────────────────

// Returns true if the printer is currently PRINTING or PAUSED.
async function checkIfPrinting(printer) {
  const { status } = await getStatus(printer);
  return status === 'PRINTING' || status === 'PAUSED';
}

module.exports = {
  getStatus, uploadAndPrint, cancelJob, checkIfPrinting, getAmsSlots, deleteFile,
  findSlicedPlatePath,
};
