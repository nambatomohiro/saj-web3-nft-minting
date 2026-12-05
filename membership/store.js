const { createHash, randomBytes } = require("node:crypto");
const { closeSync, mkdirSync, openSync, readFileSync } = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

class RequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function fail(status, code, message) {
  throw new RequestError(status, code, message);
}

const nowSeconds = () => Math.floor(Date.now() / 1000);
const randomToken = (size = 32) => randomBytes(size).toString("base64url");
const hashToken = (token) => createHash("sha256").update(token).digest("hex");
const tokenHash = (token) => typeof token === "string" && /^[A-Za-z0-9_-]{22,64}$/.test(token) ? hashToken(token) : null;

function openStore(filename) {
  if (filename !== ":memory:") {
    mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    closeSync(openSync(filename, "a", 0o600));
  }
  const database = new DatabaseSync(filename);
  try {
    database.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
    database.exec(readFileSync(path.join(__dirname, "schema.sql"), "utf8"));
    const store = {
      get: (sql, ...args) => database.prepare(sql).get(...args),
      all: (sql, ...args) => database.prepare(sql).all(...args),
      run: (sql, ...args) => database.prepare(sql).run(...args),
      write(operation) {
        database.exec("BEGIN IMMEDIATE");
        try {
          const result = operation();
          database.exec("COMMIT");
          return result;
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
      },
      close: () => database.close(),
    };
    store.expire = (now) => store.write(() => {
      const sessions = "SELECT id FROM staff_sessions WHERE expires_at <= ? ORDER BY expires_at LIMIT 500";
      store.run(`DELETE FROM receptions WHERE staff_id IN (${sessions})`, now);
      store.run(`DELETE FROM staff_sessions WHERE id IN (${sessions})`, now);
      store.run(`DELETE FROM mint_links WHERE rowid IN (SELECT rowid FROM mint_links
        WHERE COALESCE(linked_expires_at, code_expires_at) <= ? LIMIT 500)`, now);
      store.run("DELETE FROM challenges WHERE rowid IN (SELECT rowid FROM challenges WHERE expires_at <= ? LIMIT 500)", now);
      store.run("DELETE FROM member_sessions WHERE rowid IN (SELECT rowid FROM member_sessions WHERE expires_at <= ? LIMIT 500)", now);
    });
    return store;
  } catch (error) {
    database.close();
    throw error;
  }
}

module.exports = { openStore, RequestError, fail, nowSeconds, randomToken, hashToken, tokenHash };
