"""Optional encrypted restart cache. Callers must supply a current manifest."""
import hmac
import os
import sqlite3
import struct
from contextlib import closing

from .vector_index import fingerprint

_LIMIT = 768 << 20
_HEADER = struct.Struct("<III")


def exchange_pages(directory, digests, write=None):
    path = os.getenv("MYMUSE_VECTOR_INDEX")
    secret = os.getenv("MYMUSE_VECTOR_KEY")
    if not path or not secret or os.getenv("MYMUSE_PERSIST_PAGES") != "true":
        return {}
    import numpy as np

    result = {}
    try:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        from cryptography.exceptions import InvalidTag
        key = bytes.fromhex(secret)
        if len(key) != 32:
            return {}
        model = fingerprint(directory)
        cipher = AESGCM(hmac.digest(key, b"mymuse/page/v1" + model, "sha256"))
        with closing(sqlite3.connect(path, timeout=0.3)) as db, db:
            db.execute("PRAGMA secure_delete=ON")
            db.execute("""CREATE TABLE IF NOT EXISTS vector_pages_v1(
                id BLOB UNIQUE, payload BLOB NOT NULL)""")
            used = 0
            for digest in digests:
                token = hmac.digest(key, b"page-id/v1" + model + bytes.fromhex(digest), "sha256")
                if write is not None:
                    matrix, offsets = write[digest]
                    plain = (_HEADER.pack(*matrix.shape, len(offsets))
                             + offsets.astype("<i4", copy=False).tobytes()
                             + matrix.astype("<f4", copy=False).tobytes())
                    nonce = os.urandom(12)
                    db.execute("INSERT OR REPLACE INTO vector_pages_v1 VALUES (?,?)",
                               (token, nonce + cipher.encrypt(nonce, plain, token)))
                    continue
                row = db.execute("SELECT payload FROM vector_pages_v1 WHERE id=? AND length(payload) BETWEEN 40 AND 8388608",
                                 (token,)).fetchone()
                if not row or not isinstance(row[0], bytes):
                    continue
                used += len(row[0])
                if used > _LIMIT:
                    break
                try:
                    plain = cipher.decrypt(row[0][:12], row[0][12:], token)
                except InvalidTag:
                    continue
                n, width, count = _HEADER.unpack_from(plain)
                if not (1 <= count <= 256 and count <= n <= count * 7 and width > 0
                        and len(plain) == 12 + 4 * (count + n * width)):
                    continue
                offsets = np.frombuffer(plain, "<i4", count, 12)
                if offsets[0] or offsets[-1] >= n or not np.all(offsets[1:] > offsets[:-1]):
                    continue
                matrix = np.frombuffer(plain, "<f4", offset=12+4*count).reshape(n, width)
                result[digest] = matrix, offsets
            if write is not None:
                total = 0
                for ident, size in db.execute("SELECT rowid,length(payload) FROM vector_pages_v1 ORDER BY rowid DESC"):
                    total += size
                    if total > _LIMIT:
                        db.execute("DELETE FROM vector_pages_v1 WHERE rowid<=?", (ident,))
                        break
    except (sqlite3.Error, OSError, ValueError, ImportError):
        return {}
    return result
