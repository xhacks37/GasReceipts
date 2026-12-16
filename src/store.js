const fs = require('fs');
const path = require('path');

const DATA_FILE = path.join(__dirname, '..', 'data', 'records.json');

function readAll() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function writeAll(records) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(records, null, 2));
}

module.exports = {
  list() {
    return readAll().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  },
  get(id) {
    return readAll().find(r => r.id === id) || null;
  },
  add(record) {
    const records = readAll();
    records.push(record);
    writeAll(records);
    return record;
  },
  remove(id) {
    const records = readAll();
    const next = records.filter(r => r.id !== id);
    if (next.length === records.length) return false;
    writeAll(next);
    return true;
  },
};
