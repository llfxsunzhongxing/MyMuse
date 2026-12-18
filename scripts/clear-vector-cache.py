"""Called by the confirmed, offline maintenance CLI for a dedicated index."""
import os
import sqlite3
from pathlib import Path

path = Path(os.environ["MYMUSE_VECTOR_INDEX"]).resolve(strict=True)
with sqlite3.connect(path.as_uri() + "?mode=rw", uri=True) as db:
    tables = db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    if tables != [("embeddings",)] or [r[1] for r in db.execute("PRAGMA table_info(embeddings)")] != [
            "model", "digest", "data", "checksum"]:
        raise ValueError("Not a dedicated MyMuse vector index")
    db.execute("PRAGMA secure_delete=ON")
    db.execute("DELETE FROM embeddings")
db.execute("VACUUM")
db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
db.close()
