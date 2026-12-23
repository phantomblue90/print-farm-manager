// Printer API keys must never leave the server in an API response, except in
// the backup export (needed for restore) and the CSV import echo.
// In-memory SQLite, no real printers or network calls.

jest.mock('../events', () => ({ insert: jest.fn() }));

const request  = require('supertest');
const express  = require('express');
const Database = require('better-sqlite3');
const { redactApiKeys, redactApiKeysMiddleware } = require('../redact-secrets');

const SECRET = 'test-key-123';

let db;
let app;

beforeAll(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE printers (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      name              TEXT NOT NULL UNIQUE,
      ip                TEXT NOT NULL,
      api_key           TEXT NOT NULL DEFAULT '',
      group_name        TEXT,
      type              TEXT DEFAULT 'prusa',
      model             TEXT NOT NULL,
      status            TEXT DEFAULT 'UNKNOWN',
      is_held           INTEGER DEFAULT 1,
      is_active         INTEGER DEFAULT 1,
      decommissioned_at INTEGER,
      decommission_note TEXT,
      serial_number     TEXT DEFAULT '',
      loaded_material   TEXT,
      loaded_color      TEXT,
      created_at        INTEGER NOT NULL
    );
    CREATE TABLE gcodes (id INTEGER PRIMARY KEY, filename TEXT);
    CREATE TABLE jobs (
      id INTEGER PRIMARY KEY, printer_id INTEGER, gcode_id INTEGER,
      parts_per_plate INTEGER, status TEXT, started_at INTEGER,
      finished_at INTEGER, created_at INTEGER
    );
    CREATE TABLE printer_models (model_id TEXT PRIMARY KEY, label TEXT NOT NULL, connector TEXT NOT NULL);
    CREATE TABLE printer_groups (name TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
    INSERT INTO printer_models VALUES ('mk4s', 'MK4S', 'prusa');
  `);

  app = express();
  app.use(express.json());
  app.use(redactApiKeysMiddleware);
  app.use('/api/printers', require('../routes/printers')(db));
  app.get('/api/backup', (_req, res) => res.json({ printers: db.prepare('SELECT * FROM printers').all() }));
  app.get('/api/other', (_req, res) => res.json({ nested: { list: [{ id: 1, api_key: SECRET }] } }));
});

beforeEach(() => db.exec('DELETE FROM printers'));

function seedPrinter(apiKey = SECRET) {
  return db.prepare(
    "INSERT INTO printers (name, ip, api_key, model, created_at) VALUES ('P1', '10.0.0.1', ?, 'mk4s', ?)"
  ).run(apiKey, Date.now()).lastInsertRowid;
}

describe('redactApiKeys', () => {
  test('drops api_key at any depth and reports has_api_key', () => {
    const out = redactApiKeys({ a: [{ api_key: 'x' }, { api_key: '' }], b: { c: { api_key: 'y' } } });
    expect(out).toEqual({
      a: [{ has_api_key: true }, { has_api_key: false }],
      b: { c: { has_api_key: true } },
    });
  });

  test('leaves objects without api_key and non-plain values unchanged', () => {
    const when = new Date(0);
    expect(redactApiKeys({ id: 1, when, list: [1, 'a', null] })).toEqual({ id: 1, when, list: [1, 'a', null] });
  });
});

describe('API responses', () => {
  test('GET /api/printers hides the key', async () => {
    seedPrinter();
    const res = await request(app).get('/api/printers');
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(SECRET);
    expect(res.body[0].api_key).toBeUndefined();
    expect(res.body[0].has_api_key).toBe(true);
  });

  test('GET /api/printers/:id hides the key', async () => {
    const id = seedPrinter();
    const res = await request(app).get(`/api/printers/${id}`);
    expect(res.text).not.toContain(SECRET);
    expect(res.body.has_api_key).toBe(true);
  });

  test('has_api_key is false when no key is stored', async () => {
    const id = seedPrinter('');
    const res = await request(app).get(`/api/printers/${id}`);
    expect(res.body.has_api_key).toBe(false);
  });

  test('POST /api/printers response hides the new key', async () => {
    const res = await request(app).post('/api/printers')
      .send({ name: 'P2', ip: '10.0.0.2', api_key: SECRET, model: 'mk4s' });
    expect(res.status).toBe(201);
    expect(res.text).not.toContain(SECRET);
    expect(res.body.has_api_key).toBe(true);
  });

  test('routes outside /api/printers are covered too', async () => {
    const res = await request(app).get('/api/other');
    expect(res.text).not.toContain(SECRET);
  });

  test('GET /api/backup still exports the key for restore', async () => {
    seedPrinter();
    const res = await request(app).get('/api/backup');
    expect(res.body.printers[0].api_key).toBe(SECRET);
  });
});

describe('PUT /api/printers/:id api_key handling', () => {
  const storedKey = id => db.prepare('SELECT api_key FROM printers WHERE id = ?').get(id).api_key;

  test('a blank api_key keeps the stored key', async () => {
    const id = seedPrinter();
    const res = await request(app).put(`/api/printers/${id}`).send({ ip: '10.0.0.9', api_key: '   ' });
    expect(res.status).toBe(200);
    expect(storedKey(id)).toBe(SECRET);
    expect(res.body.ip).toBe('10.0.0.9');
  });

  test('an omitted api_key keeps the stored key', async () => {
    const id = seedPrinter();
    await request(app).put(`/api/printers/${id}`).send({ ip: '10.0.0.8' });
    expect(storedKey(id)).toBe(SECRET);
  });

  test('a new api_key replaces the stored key and is not echoed', async () => {
    const id = seedPrinter();
    const res = await request(app).put(`/api/printers/${id}`).send({ api_key: ' new-key-456 ' });
    expect(storedKey(id)).toBe('new-key-456');
    expect(res.text).not.toContain('new-key-456');
  });
});
