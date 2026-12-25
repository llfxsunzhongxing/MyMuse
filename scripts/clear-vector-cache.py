"""Confirmed offline maintenance only. Reject non-MyMuse stores before modifying any row."""
from contextlib import closing
import os
from pathlib import Path
import sqlite3


SCHEMAS = {
    "embeddings": [("model", "BLOB"), ("digest", "BLOB"), ("data", "BLOB"), ("checksum", "BLOB")],
    "vector_pages_v1": [("id", "BLOB"), ("payload", "BLOB")],
}


def clear(path):
    with closing(sqlite3.connect(path.resolve(strict=True).as_uri() + "?mode=rw",
                                 uri=True, timeout=1)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA secure_delete=ON")
        db.execute("BEGIN EXCLUSIVE")
        tables = {name for (name,) in db.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        if not tables or tables - SCHEMAS.keys() or db.execute(
                "SELECT 1 FROM sqlite_master WHERE type IN ('view','trigger')").fetchone():
            raise ValueError("Not a dedicated MyMuse vector index")
        for name in tables:
            columns = [(r[1], r[2].upper()) for r in db.execute(f"PRAGMA table_xinfo({name})")]
            if columns != SCHEMAS[name]:
                raise ValueError("Unexpected vector cache schema")
        for name in tables:
            db.execute(f"DELETE FROM {name}")
        db.commit()
        db.execute("VACUUM")
        if db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] != 0:
            raise RuntimeError("Close active vector clients and repeat offline maintenance")
        if any(db.execute(f"SELECT 1 FROM {name} LIMIT 1").fetchone() for name in tables):
            raise RuntimeError("Invalidated cache was repopulated")


if __name__ == "__main__":
    clear(Path(os.environ["MYMUSE_VECTOR_INDEX"]))
