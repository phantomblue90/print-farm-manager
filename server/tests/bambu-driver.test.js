// Unit tests for server/drivers/bambu.js
// mqtt and basic-ftp are mocked — no real network connections needed.
//
// Each test uses a unique printer ID to avoid sharing the module-level
// connection cache (Map of id → conn) between test cases.

jest.mock('mqtt');
jest.mock('basic-ftp');

const fs   = require('fs');
const mqtt = require('mqtt');
const ftp  = require('basic-ftp');
const bambu = require('../drivers/bambu');

// ─── Fake 3MF fixtures ──────────────────────────────────────────────────────
// findSlicedPlatePath() reads the real file at gcodeFullPath (3MF is a ZIP
// container), so uploadAndPrint tests need actual files on disk, not just
// path strings. Builds a minimal valid ZIP: local headers + central
// directory + EOCD, entries stored empty (that's enough for the
// central-directory scan, which never reads local file header data).
function buildFake3mf(entryNames) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const name of entryNames) {
    const nameBuf = Buffer.from(name, 'utf8');

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(0, 18);
    local.writeUInt32LE(0, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    localParts.push(local);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(0, 20);
    central.writeUInt32LE(0, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const localSection   = Buffer.concat(localParts);
  const centralSection = Buffer.concat(centralParts);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entryNames.length, 8);
  eocd.writeUInt16LE(entryNames.length, 10);
  eocd.writeUInt32LE(centralSection.length, 12);
  eocd.writeUInt32LE(localSection.length, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localSection, centralSection, eocd]);
}

// Writes a fake 3MF to an exact path (tests assert against hardcoded paths
// like '/tmp/1234_part.3mf', so the fixture path must match, not just exist).
function writeFake3mf(filePath, entryNames = ['Metadata/plate_1.gcode']) {
  fs.writeFileSync(filePath, buildFake3mf(entryNames));
  return filePath;
}

// ─── Mock setup ───────────────────────────────────────────────────────────────

let mockPublish;
let mockSubscribe;
let mockMqttClient;
let messageHandler; // captured from client.on('message', handler)
let mqttHandlers;   // all client.on(event) handlers, for close/error tests

let mockFtpClient;

beforeEach(() => {
  messageHandler = null;
  mqttHandlers = {};

  mockPublish   = jest.fn();
  mockSubscribe = jest.fn();

  mockMqttClient = {
    // Fire 'connect' synchronously so conn.connected = true immediately.
    // Capture 'message' handler for AMS state injection in tests.
    on: jest.fn((event, handler) => {
      mqttHandlers[event] = handler;
      if (event === 'connect') handler();
      if (event === 'message') messageHandler = handler;
    }),
    publish:    mockPublish,
    subscribe:  mockSubscribe,
    end:        jest.fn(),
    reconnect:  jest.fn(),
  };
  mqtt.connect.mockReturnValue(mockMqttClient);

  mockFtpClient = {
    ftp:        { verbose: false },
    access:     jest.fn().mockResolvedValue(undefined),
    ensureDir:  jest.fn().mockResolvedValue(undefined),
    uploadFrom: jest.fn().mockResolvedValue(undefined),
    close:      jest.fn(),
  };
  ftp.Client.mockImplementation(() => mockFtpClient);

  // Standard single-plate fixtures shared by most uploadAndPrint tests.
  writeFake3mf('/tmp/1234_part.3mf');
  writeFake3mf('/tmp/1234_part.gcode.3mf');
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.clearAllMocks();
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

let idSeq = 300;
function nextPrinter() {
  const id = idSeq++;
  return { id, name: `Bambu_${id}`, ip: '192.168.1.50', api_key: 'TESTCODE',
           serial_number: `SN${id}`, model: 'x1c', type: 'bambu' };
}

// Establish a connection for the printer (populates the internal Map)
// then inject a status push to set conn.latestPrint.
function pushStatus(printer, printData) {
  bambu.getStatus(printer); // creates connection, registers message handler
  expect(messageHandler).not.toBeNull();
  messageHandler(null, Buffer.from(JSON.stringify({ print: printData })));
}

// Parse the MQTT payload from the first publish call that matches a command.
function findPayload(command) {
  const call = mockPublish.mock.calls.find(c => {
    try { return JSON.parse(c[1]).print?.command === command; } catch { return false; }
  });
  return call ? JSON.parse(call[1]).print : null;
}

// ─── getAmsSlots ──────────────────────────────────────────────────────────────

describe('getAmsSlots', () => {
  test('returns null when printer has no connection yet', () => {
    expect(bambu.getAmsSlots(nextPrinter())).toBeNull();
  });

  test('returns null when connected but no status received yet', () => {
    const printer = nextPrinter();
    bambu.getStatus(printer); // creates connection; latestPrint is still null
    expect(bambu.getAmsSlots(printer)).toBeNull();
  });

  test('returns loaded AMS trays, skipping empty slots', () => {
    const printer = nextPrinter();
    pushStatus(printer, {
      ams: {
        ams: [{
          id: '0',
          tray: [
            { id: '0' },                                             // empty — no tray_type
            { id: '1', tray_type: 'PLA', tray_color: 'FFFFFFFF' }, // loaded
          ],
        }],
      },
      vt_tray: { tray_type: 'PETG', tray_color: 'FF0000FF' },
    });

    const slots = bambu.getAmsSlots(printer);
    // AMS unit 0, tray 1 → compound slot (0*4)+1 = 1
    expect(slots).toContainEqual({ slot: 1, type: 'PLA', color: 'FFFFFFFF' });
    // Empty tray (id 0) must be excluded
    expect(slots.find(s => s.slot === 0 && s.type)).toBeUndefined();
  });

  test('always includes external spool as slot -1', () => {
    const printer = nextPrinter();
    pushStatus(printer, {
      ams:     { ams: [] },
      vt_tray: { tray_type: 'ABS', tray_color: '000000FF' },
    });
    expect(bambu.getAmsSlots(printer)).toContainEqual(
      { slot: -1, type: 'ABS', color: '000000FF' }
    );
  });

  test('includes external spool even when no filament is loaded', () => {
    const printer = nextPrinter();
    pushStatus(printer, { ams: { ams: [] }, vt_tray: {} });
    const ext = bambu.getAmsSlots(printer).find(s => s.slot === -1);
    expect(ext).toBeDefined();
    expect(ext.type).toBe('');
  });

  test('computes compound slot IDs for multi-unit AMS', () => {
    const printer = nextPrinter();
    pushStatus(printer, {
      ams: {
        ams: [
          { id: '0', tray: [{ id: '0', tray_type: 'PLA',  tray_color: 'FFFF00FF' }] },
          { id: '1', tray: [{ id: '2', tray_type: 'ABS',  tray_color: '000000FF' }] },
        ],
      },
      vt_tray: {},
    });
    const slots = bambu.getAmsSlots(printer);
    expect(slots).toContainEqual({ slot: 0, type: 'PLA', color: 'FFFF00FF' }); // (0*4)+0
    expect(slots).toContainEqual({ slot: 6, type: 'ABS', color: '000000FF' }); // (1*4)+2
  });
});

// ─── getStatus — FAILED disambiguation ───────────────────────────────────────
// Bambu reports user-cancelled prints as gcode_state FAILED, same as genuine
// failures. print_error tells them apart: 50348044 = cancelled by user (resets
// to 0 a few seconds later while gcode_state stays FAILED); any other nonzero
// value = real firmware-detected failure.

describe('getStatus — FAILED: user cancel vs real failure', () => {
  test('FAILED with cancel code 50348044 maps to STOPPED', async () => {
    const printer = nextPrinter();
    pushStatus(printer, { gcode_state: 'FAILED', print_error: 50348044 });
    expect((await bambu.getStatus(printer)).status).toBe('STOPPED');
  });

  test('FAILED with print_error 0 (settled cancel) maps to STOPPED', async () => {
    const printer = nextPrinter();
    pushStatus(printer, { gcode_state: 'FAILED', print_error: 0 });
    expect((await bambu.getStatus(printer)).status).toBe('STOPPED');
  });

  test('FAILED with no print_error field maps to STOPPED', async () => {
    const printer = nextPrinter();
    pushStatus(printer, { gcode_state: 'FAILED' });
    expect((await bambu.getStatus(printer)).status).toBe('STOPPED');
  });

  test('FAILED with a different nonzero print_error maps to ERROR', async () => {
    const printer = nextPrinter();
    pushStatus(printer, { gcode_state: 'FAILED', print_error: 117473285 });
    expect((await bambu.getStatus(printer)).status).toBe('ERROR');
  });

  test('RUNNING with a nonzero print_error stays PRINTING', async () => {
    const printer = nextPrinter();
    pushStatus(printer, { gcode_state: 'RUNNING', print_error: 50348044, mc_percent: 40 });
    expect((await bambu.getStatus(printer)).status).toBe('PRINTING');
  });
});

// ─── uploadAndPrint — .3mf ────────────────────────────────────────────────────

describe('uploadAndPrint — .3mf (project_file)', () => {
  test('X1 pre-sliced .gcode.3mf remains a project_file container', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    mockPublish.mockClear();

    await bambu.uploadAndPrint(
      printer,
      '/tmp/1234_part.gcode.3mf',
      'part.gcode.3mf',
      { amsSlot: -1 }
    );

    expect(mockFtpClient.ensureDir).not.toHaveBeenCalled();
    expect(mockFtpClient.uploadFrom).toHaveBeenCalledWith(
      '/tmp/1234_part.gcode.3mf',
      '1234_part.gcode.3mf'
    );
    const payload = findPayload('project_file');
    expect(payload).not.toBeNull();
    expect(payload.param).toBe('Metadata/plate_1.gcode');
    expect(payload.ams_mapping).toBe('');
    expect(findPayload('gcode_file')).toBeNull();
  });

  test('uses project_file MQTT command', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    mockPublish.mockClear();

    await bambu.uploadAndPrint(printer, '/tmp/1234_part.3mf', 'part.3mf', { amsSlot: 0 });

    expect(findPayload('project_file')).not.toBeNull();
  });

  test('URL is ftp:///filename (per OpenBambuAPI spec)', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    mockPublish.mockClear();

    await bambu.uploadAndPrint(printer, '/tmp/1234_part.3mf', 'part.3mf', { amsSlot: 0 });

    expect(findPayload('project_file').url).toBe('ftp:///1234_part.3mf');
  });

  test('X1C AMS slot 0: sends a single-entry project-length mapping', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    mockPublish.mockClear();

    await bambu.uploadAndPrint(printer, '/tmp/1234_part.3mf', 'part.3mf', { amsSlot: 0 });

    const p = findPayload('project_file');
    expect(p.use_ams).toBe(true);
    expect(p.ams_mapping).toEqual([0]);
    expect(p.ams_mapping2).toBeUndefined();
  });

  test('X1C AMS slot 3 sends a single-entry project-length mapping', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    mockPublish.mockClear();

    await bambu.uploadAndPrint(printer, '/tmp/1234_part.3mf', 'part.3mf', { amsSlot: 3 });

    expect(findPayload('project_file').ams_mapping).toEqual([3]);
  });

  test('multi-filament mapping is unpadded, one entry per filament', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    mockPublish.mockClear();

    await bambu.uploadAndPrint(
      printer,
      '/tmp/1234_part.3mf',
      'part.3mf',
      { amsSlot: '[0,3,6]' }
    );

    const p = findPayload('project_file');
    expect(p.use_ams).toBe(true);
    expect(p.ams_mapping).toEqual([0, 3, 6]);
    expect(p.ams_mapping2).toBeUndefined();
  });

  test('external spool (amsSlot: -1): no-AMS printers get the documented empty mapping', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    mockPublish.mockClear();

    await bambu.uploadAndPrint(printer, '/tmp/1234_part.3mf', 'part.3mf', { amsSlot: -1 });

    const p = findPayload('project_file');
    expect(p.use_ams).toBe(false);
    expect(p.ams_mapping).toBe('');
    expect(p.ams_mapping2).toBeUndefined();
  });

  test('H2D uses project-length mapping and structured mapping2', async () => {
    const printer = { ...nextPrinter(), model: 'h2d' };
    bambu.getStatus(printer);
    mockPublish.mockClear();

    await bambu.uploadAndPrint(
      printer,
      '/tmp/1234_part.gcode.3mf',
      'part.gcode.3mf',
      { amsSlot: '[-1,0,128]' }
    );

    const p = findPayload('project_file');
    expect(p.use_ams).toBe(true);
    expect(p.ams_mapping).toEqual([254, 0, 128]);
    expect(p.ams_mapping2).toEqual([
      { ams_id: 254, slot_id: 254 },
      { ams_id: 0, slot_id: 0 },
      { ams_id: 128, slot_id: 0 },
    ]);
    expect(p.file).toBe('1234_part.gcode.3mf');
  });

  test('null amsSlot defaults to use_ams false (external spool)', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    mockPublish.mockClear();

    await bambu.uploadAndPrint(printer, '/tmp/1234_part.3mf', 'part.3mf', { amsSlot: null });

    expect(findPayload('project_file').use_ams).toBe(false);
  });

  test('omitting options entirely defaults to use_ams false', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    mockPublish.mockClear();

    await bambu.uploadAndPrint(printer, '/tmp/1234_part.3mf', 'part.3mf');

    expect(findPayload('project_file').use_ams).toBe(false);
  });

  test('uploads to FTP root (no ensureDir for .3mf)', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);

    await bambu.uploadAndPrint(printer, '/tmp/1234_part.3mf', 'part.3mf', { amsSlot: 0 });

    expect(mockFtpClient.uploadFrom).toHaveBeenCalledWith('/tmp/1234_part.3mf', '1234_part.3mf');
  });

  test('throws when MQTT is not connected', async () => {
    const printer = nextPrinter();
    // Override: suppress 'connect' so conn.connected stays false
    mockMqttClient.on = jest.fn((event, handler) => {
      if (event === 'message') messageHandler = handler;
    });
    bambu.getStatus(printer);

    await expect(
      bambu.uploadAndPrint(printer, '/tmp/1234_part.3mf', 'part.3mf')
    ).rejects.toThrow(/MQTT not connected/);
  });

  test('throws when serial_number is missing', async () => {
    const printer = { ...nextPrinter(), serial_number: '' };
    await expect(
      bambu.uploadAndPrint(printer, '/tmp/1234_part.3mf', 'part.3mf')
    ).rejects.toThrow(/no serial number/);
  });
});

// --- uploadAndPrint: sliced plate detection -----------------------------------
// A 3MF exported from a multi-plate Bambu Studio project carries thumbnails
// for every plate but only a plate_N.gcode entry for the plate actually
// sliced. Sending the wrong (or a nonexistent) plate path leaves the printer
// unable to parse the file (HMS 0500-4003), distinct from an upload failure.

describe('uploadAndPrint: sliced plate detection (project_file param)', () => {
  test('single-plate 3MF sliced as plate 1 sends Metadata/plate_1.gcode', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    mockPublish.mockClear();
    writeFake3mf('/tmp/1234_part.3mf', ['Metadata/plate_1.gcode']);

    await bambu.uploadAndPrint(printer, '/tmp/1234_part.3mf', 'part.3mf', { amsSlot: -1 });

    expect(findPayload('project_file').param).toBe('Metadata/plate_1.gcode');
  });

  test('multi-plate project sliced on plate 7 sends Metadata/plate_7.gcode', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    mockPublish.mockClear();
    writeFake3mf('/tmp/1234_part.3mf', ['Metadata/plate_7.gcode']);

    await bambu.uploadAndPrint(printer, '/tmp/1234_part.3mf', 'part.3mf', { amsSlot: -1 });

    expect(findPayload('project_file').param).toBe('Metadata/plate_7.gcode');
  });

  test('throws when the 3MF has no sliced plate gcode', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    writeFake3mf('/tmp/1234_part.3mf', ['Metadata/model_settings.config']);

    await expect(
      bambu.uploadAndPrint(printer, '/tmp/1234_part.3mf', 'part.3mf', { amsSlot: -1 })
    ).rejects.toThrow(/no sliced plate gcode/);
    expect(mockFtpClient.uploadFrom).not.toHaveBeenCalled();
  });

  test('throws when the 3MF has multiple sliced plates', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    writeFake3mf('/tmp/1234_part.3mf', ['Metadata/plate_1.gcode', 'Metadata/plate_2.gcode']);

    await expect(
      bambu.uploadAndPrint(printer, '/tmp/1234_part.3mf', 'part.3mf', { amsSlot: -1 })
    ).rejects.toThrow(/multiple sliced plates/);
    expect(mockFtpClient.uploadFrom).not.toHaveBeenCalled();
  });

  test('findSlicedPlatePath is exported for direct use', () => {
    const filePath = writeFake3mf('/tmp/plate-detect-direct.3mf', ['Metadata/plate_3.gcode']);
    expect(bambu.findSlicedPlatePath(filePath)).toBe('Metadata/plate_3.gcode');
  });
});

// ─── uploadAndPrint — non-.3mf rejection ─────────────────────────────────────
// Bambu printers only accept .3mf files (project_file command). Plain .gcode
// and .bgcode uploads are rejected before any FTP/MQTT activity.

describe('uploadAndPrint — non-.3mf rejection', () => {
  test('throws for .gcode with descriptive message', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);

    await expect(
      bambu.uploadAndPrint(printer, '/tmp/1234_part.gcode', 'part.gcode')
    ).rejects.toThrow(/requires a \.3mf file/);
  });

  test('throws for .bgcode with descriptive message', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);

    await expect(
      bambu.uploadAndPrint(printer, '/tmp/1234_part.bgcode', 'part.bgcode')
    ).rejects.toThrow(/requires a \.3mf file/);
  });

  test('does not attempt FTP upload when file is rejected', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);

    await expect(
      bambu.uploadAndPrint(printer, '/tmp/1234_part.gcode', 'part.gcode')
    ).rejects.toThrow();

    expect(mockFtpClient.uploadFrom).not.toHaveBeenCalled();
  });

  test('does not publish MQTT when file is rejected', async () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    mockPublish.mockClear();

    await expect(
      bambu.uploadAndPrint(printer, '/tmp/1234_part.gcode', 'part.gcode')
    ).rejects.toThrow();

    expect(mockPublish).not.toHaveBeenCalled();
  });
});

// ─── MQTT reliability (reconnect storm / status flap) ─────────────────────────
// Live farm: Bambu_X1C_01 logged "[bambu] … reconnecting…" every ~8s for days
// while mqtt.js retried with a fixed 5s period and getStatus() flipped OFFLINE
// on every reconnect. We own backoff, rate-limit logs, and keep a fresh
// non-FINISHED cache across a short drop.

describe('MQTT connect options', () => {
  test('disables mqtt auto-reconnect and sets a stable clientId', () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    const opts = mqtt.connect.mock.calls[0][1];
    expect(opts.reconnectPeriod).toBe(0);
    expect(opts.clientId).toBe(`pfm-${printer.id}`);
    expect(opts.keepalive).toBe(60);
  });

  test('requests pushall without push_target on connect', () => {
    const printer = nextPrinter();
    bambu.getStatus(printer);
    const pushall = mockPublish.mock.calls.find(c => {
      try { return JSON.parse(c[1]).pushing?.command === 'pushall'; } catch { return false; }
    });
    expect(pushall).toBeTruthy();
    expect(JSON.parse(pushall[1]).pushing.push_target).toBeUndefined();
  });
});

describe('getStatus across a dropped MQTT socket', () => {
  beforeEach(() => jest.useFakeTimers());

  test('keeps a fresh IDLE cache during a short reconnect', async () => {
    const printer = nextPrinter();
    pushStatus(printer, { gcode_state: 'IDLE' });
    mqttHandlers.close();
    expect((await bambu.getStatus(printer)).status).toBe('IDLE');
  });

  test('does not serve a cached FINISH across a drop', async () => {
    const printer = nextPrinter();
    pushStatus(printer, { gcode_state: 'FINISH' });
    mqttHandlers.close();
    expect((await bambu.getStatus(printer)).status).toBe('OFFLINE');
  });

  test('reports OFFLINE when the last push is older than 90s', async () => {
    jest.useFakeTimers();
    const printer = nextPrinter();
    pushStatus(printer, { gcode_state: 'IDLE' });
    jest.advanceTimersByTime(90_001);
    expect((await bambu.getStatus(printer)).status).toBe('OFFLINE');
  });
});

describe('MQTT reconnect backoff', () => {
  test('calls client.reconnect after 5s on the first close', () => {
    jest.useFakeTimers();
    mockMqttClient.on = jest.fn((event, handler) => {
      mqttHandlers[event] = handler;
      if (event === 'message') messageHandler = handler;
    });
    const printer = nextPrinter();
    bambu.getStatus(printer);
    expect(mockMqttClient.reconnect).not.toHaveBeenCalled();
    mqttHandlers.close();
    jest.advanceTimersByTime(4999);
    expect(mockMqttClient.reconnect).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(mockMqttClient.reconnect).toHaveBeenCalledTimes(1);
  });

  test('logs MQTT errors without requiring DEBUG_BAMBU', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const printer = nextPrinter();
    bambu.getStatus(printer);
    mqttHandlers.error(new Error('connack timeout'));
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(printer.name),
      'connack timeout',
    );
    warn.mockRestore();
  });
});
