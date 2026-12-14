"""C7 runtime bridge: private SQLite database, fixed operations only."""
import json
import os
import sqlite3
import stat
import sys

class Failure(Exception):
    def __init__(self, message, status=400):
        self.status = status
        super().__init__(message)

SCHEMA = """
CREATE TABLE contacts(id TEXT PRIMARY KEY, revision INTEGER NOT NULL,
 data TEXT NOT NULL CHECK(json_valid(data))) STRICT;
CREATE TABLE history(seq INTEGER PRIMARY KEY, event_id TEXT UNIQUE NOT NULL,
 prospect_id TEXT NOT NULL REFERENCES contacts(id), at TEXT NOT NULL,
 actor TEXT NOT NULL, action TEXT NOT NULL, channel TEXT NOT NULL,
 note TEXT NOT NULL, details TEXT NOT NULL CHECK(json_valid(details))) STRICT;
CREATE INDEX history_contact ON history(prospect_id,seq DESC);
CREATE TABLE meta(id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL) STRICT;
INSERT INTO meta VALUES(1,0);
"""
def private_file(file):
    for name, kind in ((os.path.dirname(file), stat.S_ISDIR), (file, stat.S_ISREG)):
        st = os.lstat(name)
        if not kind(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
            raise Failure("Penyimpanan WA tidak aman.", 503)

def dump(v):
    return json.dumps(v, ensure_ascii=False, separators=(",", ":"))

def get_all(db):
    return [json.loads(r["data"]) for r in db.execute("SELECT data FROM contacts ORDER BY id")]

def get_one(db, id):
    r = db.execute("SELECT data FROM contacts WHERE id=?", (id,)).fetchone()
    if r is None:
        raise Failure("Prospect tidak ditemukan.", 404)
    return json.loads(r["data"])

def run(db, op, p):
    if op == "init":
        db.executescript(SCHEMA)
        db.execute("BEGIN IMMEDIATE")
        db.executemany("INSERT INTO contacts VALUES(?,?,?)",
                       [(r["id"], 1, dump(r)) for r in p["rows"]])
        db.commit()
        return len(p["rows"])
    if op == "rows":
        return get_all(db)
    if op == "one":
        return get_one(db, p["id"])
    if op == "history":
        get_one(db, p["id"])
        result = []
        for r in db.execute("SELECT seq,event_id,at,actor,action,channel,note,details FROM history WHERE prospect_id=? ORDER BY seq DESC LIMIT 50 OFFSET ?", (p["id"], p["offset"])):
            result.append(dict(r, details=json.loads(r["details"])))
        return result
    if op == "snapshot":
        db.execute("BEGIN")
        row = get_one(db, p["id"])
        existing = db.execute("SELECT 1 FROM history WHERE event_id=?", (p["eventId"],)).fetchone()
        sent = db.execute("SELECT 1 FROM history WHERE prospect_id=? AND action='chat_requested' AND json_extract(details,'$.number')=?", (p["id"], row["wa"])).fetchone()
        result = {"row":row,"all":get_all(db),"generation":db.execute("SELECT generation FROM meta WHERE id=1").fetchone()[0],
                  "existing":bool(existing),"hasChat":bool(sent)}
        db.commit()
        return result
    if op == "commit":
        db.execute("BEGIN IMMEDIATE")
        ev = p["event"]
        if db.execute("SELECT 1 FROM history WHERE event_id=?", (ev["eventId"],)).fetchone():
            raise Failure("Aktivitas sudah tercatat. Refresh data.",409)
        generation = db.execute("SELECT generation FROM meta WHERE id=1").fetchone()[0]
        if generation != p["generation"]:
            raise Failure("Data berubah. Refresh dahulu.",409)
        row = p["row"]
        if row["revision"] != p["previousRevision"] + 1 or row["id"] != ev["id"]:
            raise Failure("Referensi transaksi tidak valid.")
        count = db.execute("UPDATE contacts SET revision=?,data=? WHERE id=? AND revision=?",
                           (row["revision"],dump(row),row["id"],p["previousRevision"])).rowcount
        if count != 1:
            raise Failure("Data berubah. Refresh dahulu.",409)
        db.execute("INSERT INTO history(event_id,prospect_id,at,actor,action,channel,note,details) VALUES(?,?,?,?,?,?,?,?)",
                   (ev["eventId"],ev["id"],ev["at"],ev["actor"],ev["action"],ev["channel"],ev["note"],dump(ev["details"])))
        db.execute("UPDATE meta SET generation=generation+1 WHERE id=1")
        db.commit()
        return True
    if op == "integrity":
        return {"integrity":db.execute("PRAGMA integrity_check").fetchone()[0],
                "contacts":db.execute("SELECT count(*) FROM contacts").fetchone()[0],
                "history":db.execute("SELECT count(*) FROM history").fetchone()[0]}
    raise Failure("Operasi penyimpanan tidak valid.")

def main():
    op, file = sys.argv[1:3]
    if op not in ("init","rows","one","history","snapshot","commit","integrity"):
        raise Failure("Operasi penyimpanan tidak valid.")
    private_file(file)
    p = json.load(sys.stdin)
    db = sqlite3.connect(file, timeout=5, isolation_level=None)
    db.row_factory = sqlite3.Row
    try:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=5000")
        value = run(db,op,p)
        print(dump({"ok":True,"value":value}))
    finally:
        if db.in_transaction:
            db.rollback()
        db.close()

if __name__ == "__main__":
    try:
        main()
    except Failure as e:
        print(dump({"ok":False,"error":str(e),"status":e.status}))
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error):
        print(dump({"ok":False,"error":"Penyimpanan WA tidak tersedia; refresh sebelum mencoba lagi.","status":503}))
