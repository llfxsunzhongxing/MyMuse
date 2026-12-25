"""Authenticated local COPY of an audited synthetic BGE build, resumable per page.

Requires psycopg[binary] 3.2.x. Never takes an arbitrary DSN or disables WAL.
"""
from contextlib import closing
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import struct
import time
import unicodedata

import numpy as np
import psycopg

from audit_index import audit, require
from build_index import chunk_text, file_sha256
from compact_index import validate
from app.vector_index import fingerprint

TARGETS = {
    "10k": ("cap10k", "corpus-capacity-10000-s20261219.jsonl",
            "c5af4acbdbaa4f69eeb8b0f4e221ab9c1c00f8fc7e05979f4ce2d6205947b3c8"),
    "100kv4": ("compact100kv4", "current542/corpus-capacity-100000-s20261225.jsonl",
               "0c46f52a75ade3c709669284a763483b3eec5f0286ee65a9efe0359c8c193633"),
    "100k": ("cap100k-302", "scale301/corpus-capacity-100000-s20261220.jsonl",
             "7df955f8d5feed96b77ecaf089c224fcbf93c917424323b23cc3999f5f14dca6"),
    "300k": ("cap300k-sorted", "corpus-capacity-300000-s20261219.jsonl",
             "7a57aecd39f0608d13de6d37ce6b7496bfc72e10a5de83815e9150e49ed5f5f1"),
    "1m": ("compact1m309", "scale301/corpus-capacity-1000000-s20261221.jsonl",
           "fe8bf29ddf0720f43276cab041425d16ea1e008a993c292aaabad4d2b166b7cf"),
}
MODEL = Path(os.environ["MYMUSE_BGE_DIR"])
ID = re.compile(r"\b[a-z]{2}-\d{4}-\d{5}\b|[a-z0-9.!#$%&'*+/=?^_{}|~-]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,}", re.ASCII)
PART = re.compile(r"[\u3400-\u9fff]+|[a-z0-9]+")
BASE = datetime(2026, 12, 1, tzinfo=timezone.utc)


def digest(text):
    return hashlib.sha256(text.encode()).hexdigest()


def terms(text, value, number):
    raw = unicodedata.normalize("NFKC", text).lower()
    result = {"#"+digest(value), "="+number.lower()}
    result.update("="+x for x in ID.findall(raw))
    raw = re.sub(r"([a-z])[-_ ]+(?=\d)", r"\1", raw)
    for src, dst in [("公共汽车|公交车|巴士", "公交"), ("芫荽", "香菜"), ("电邮|电子邮件地址", "邮箱"),
                     ("发货地点|邮寄地址", "收货地址"), ("计程车|的士", "出租车")]:
        raw = re.sub(src, dst, raw)
    for word in PART.findall(raw):
        if word.isascii():
            result.add(word)
        else:
            result.update(word[i-1:i+1] for i in range(1, len(word)))
    return sorted(result)


def pages(root, source, identity):
    if (root / "compact.json").exists():
        state = json.loads((root / "compact.json").read_text())
        spec = state["identity"]
        require(state["done"] and spec["source"] == identity == file_sha256(source)
                and spec["dimension"] == 512 and spec["chunk"] == "192/160-v1",
                "Wrong capacity set")
        for f in ["model_quantized.onnx", "tokenizer.json"]:
            require(file_sha256(MODEL / f) == spec["model"][f], "Model mismatch")
        with source.open("rb") as stream:
            for i, meta in enumerate(state["pages"]):
                path = root / f"{i:06d}.npz"
                validate(path, meta, 512)
                require(meta["start"] == stream.tell(), "Offset")
                with np.load(path, allow_pickle=False) as data:
                    offsets = data["offsets"]
                    vectors = data["vectors"].astype(np.float32)
                rows = [(json.loads(stream.readline()), vectors[a:b])
                        for a, b in zip(offsets, offsets[1:])]
                require(stream.tell() == meta["end"], "Page count")
                yield rows
            require(not stream.read(1), "Missing page")
    else:
        meta = audit(root, source, MODEL)
        require(meta["corpus"] == identity, "Corpus checksum")
        matrix = np.load(root / "vectors.npy", mmap_mode="r", allow_pickle=False)
        with source.open("rb") as stream, (root / "facts.jsonl").open("rb") as facts:
            batch = []
            for line, pair in zip(stream, facts, strict=True):
                row, info = json.loads(line), json.loads(pair)
                require(row["text"] == info["text"] and row["factKey"] == info["factKey"], "Page drift")
                batch.append((row, matrix[info["chunkIds"]]))
                if len(batch) >= 2048:
                    yield batch
                    batch = []
            if batch:
                yield batch


def vector_row(owner, agent, model, key, revision, no, chunk, count, vector):
    # Binary COPY to avoid a 512-float decimal round trip for every chunk.
    data = struct.pack(">HH", 512, 0) + vector.astype(">f4", copy=False).tobytes()
    integer = lambda i: struct.pack(">i", i)
    values = (owner.encode(), agent.encode(), model.encode(), key.encode(), integer(revision),
              integer(no), chunk, chunk, data, integer(count))
    return struct.pack(">h", len(values)) + b"".join(integer(len(v))+v for v in values)


def load_page(cur, rows, seen, start, model, commit):
    docs, projection, deps = [], [], []
    vectors = bytearray()
    for revision, (r, block) in enumerate(rows, start+1):
        key, value, label = r["factKey"], r["value"], r["text"]
        owner = "local-user" if r["owner"] == "scale-user" else r["owner"]
        agent = r["agentId"]
        require(r["status"] == "active" and not r["suspends"] and not r["validUntil"],
                "Expected capacity snapshot")
        scope = (owner, agent)
        require(key not in seen.setdefault(scope, {}), "Duplicate capacity key")
        refs = [{"key": d["key"], "revision": seen[scope][d["key"]]} for d in r["depends"]]
        seen[scope][key] = revision
        if not commit:
            continue
        known = (BASE+timedelta(milliseconds=revision)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        fact = dict(key=key, revision=revision, source=r["source"], status="active",
                    value=value, layer=r["layer"], depends=refs, known=known,
                    businessId=r["businessId"])
        fact["from"] = r["validFrom"]
        canonical = f"{key} = {value}"
        if r.get("nextStep"):
            fact["nextStep"] = r["nextStep"]
            canonical += "；下一步 " + r["nextStep"]
        require(label == " ".join(x for x in (key, value, r.get("nextStep")) if x), "Label mismatch")
        docs.append((owner, agent, revision, key, "["+r["validFrom"]+",)", known,
                     json.dumps(fact, ensure_ascii=False, separators=(",", ":"))))
        projection.append((owner, agent, key, revision, "active", r["layer"], r["validFrom"],
                           known, r["source"], True, digest(canonical), model, revision,
                           terms(label, value, r["businessId"])))
        for dep in refs:
            deps.append((owner, agent, "depends", dep["key"], dep["revision"], key, revision))
        chunks = chunk_text(label)
        require(len(chunks) == len(block), "Chunk mapping")
        for i, (part, vec) in enumerate(zip(chunks, block)):
            vectors += vector_row(owner, agent, model, key, revision, i, digest(part).encode(), len(block), vec)
    if not commit:
        return
    for table, items in [
        ("personal_events(owner,agent_id,revision,fact_key,valid_time,known_at,data)", docs),
        ("memory_projection(owner,agent_id,fact_key,revision,status,layer,valid_from,known_at,source,"
         "usable,content_hash,vector_model,vector_revision,search_terms)", projection),
        ("memory_dependencies(owner,agent_id,relation,upstream_key,upstream_revision,downstream_key,"
         "downstream_revision)", deps)
    ]:
        if items:
            with cur.copy(f"COPY {table} FROM STDIN") as copy:
                for item in items:
                    copy.write_row(item)
    with cur.copy("COPY memory_chunks(owner,agent_id,model_fingerprint,fact_key,revision,chunk_no,"
                  "content_hash,index_id,embedding,expected_chunks) FROM STDIN (FORMAT BINARY)") as copy:
        copy.write(b"PGCOPY\n\xff\r\n\0"+bytes(8))
        copy.write(vectors)
        copy.write(b"\xff\xff")


def free_memory_mib():
    """Read host availability on Windows without spawning a second process."""
    if os.name != "nt":
        return None
    import ctypes
    # MEMORYSTATUSEX is two DWORDs followed by seven ULONGLONGs.
    class Status(ctypes.Structure):
        _fields_ = [("length", ctypes.c_uint32), ("load", ctypes.c_uint32),
                    ("total", ctypes.c_uint64), ("available", ctypes.c_uint64),
                    ("remaining", ctypes.c_uint64 * 5)]

    memory = Status()
    memory.length = ctypes.sizeof(memory)
    if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(memory)):
        raise ctypes.WinError()
    return memory.available // (1 << 20)


def throttle(available=free_memory_mib, sleep=time.sleep):
    """Pause outside transactions. Leave the last committed page resumable."""
    delay = 0
    mib = available()
    while mib is not None and mib < 512:
        require(delay < 120, "Host memory reserve, retry after freeing RAM")
        sleep(5)
        delay += 5
        mib = available()
    if mib is not None and mib < 1280:
        pause = 1.5 if mib < 832 else 0.4
        sleep(pause)
        delay += pause
    return mib, delay


def main():
    scale = os.environ["PGDATABASE"].removeprefix("mymuse_capacity")
    require(scale in TARGETS and os.environ["PGDATABASE"] == "mymuse_capacity"+scale,
            "Unknown database")
    port = int(os.environ["PGPORT"])
    require(port in (25489, 55489) and not os.getenv("PGHOSTADDR") and not os.getenv("PGSERVICE"),
            "Unexpected PG target")
    base = Path(os.getenv("MYMUSE_SCALE_ROOT", "D:/MyMuse-work/memory-scale-b"))
    folder, corpus, identity = TARGETS[scale]
    label_model = digest("mymuse-pg/labels-v2:"+fingerprint(str(MODEL)).hex())
    started = time.monotonic()
    with closing(psycopg.connect(host="127.0.0.1", user="mymuse_scale_b", dbname="mymuse_capacity"+scale,
                                   port=port, connect_timeout=5, autocommit=True)) as db, db.cursor() as cur:
        cur.execute("SELECT pg_try_advisory_lock(250425)")
        require(cur.fetchone()[0], "Import already active")
        cur.execute("CREATE TABLE IF NOT EXISTS acceptance_build(id int PRIMARY KEY CHECK(id=1), "
                    "corpus text, model text, committed int, blocks int)")
        cur.execute("INSERT INTO acceptance_build VALUES(1,%s,%s,0,0) ON CONFLICT DO NOTHING",
                    (identity, label_model))
        cur.execute("SELECT corpus,model,committed,blocks FROM acceptance_build")
        source, model, completed, count = cur.fetchone()
        require(source == identity and model == label_model, "Changed build")
        cur.execute("SELECT count(*) FROM personal_events")
        require(cur.fetchone()[0] == completed, "Database is not a staging sandbox")
        print(json.dumps({"scale":scale, "corpus":identity, "model":label_model, "resume":completed}),flush=True)
        offset = 0
        seen = {}
        wait_seconds = 0
        low_water = None
        for page, rows in enumerate(pages(base/"index"/folder, base/"corpus"/corpus, identity)):
            end = offset+len(rows)
            require(end <= completed or offset == completed, "Page overlap")
            require(shutil.disk_usage(base).free > 16*(1<<30), "Disk reserve")
            mib, pause = throttle()
            if mib is not None:
                low_water = mib if low_water is None else min(low_water, mib)
            wait_seconds += pause
            commit = end > completed
            with db.transaction():
                load_page(cur, rows, seen, offset, label_model, commit)
                if commit:
                    count += sum(len(m) for _, m in rows)
                    cur.execute("UPDATE acceptance_build SET committed=%s,blocks=%s WHERE id=1", (end, count))
                    completed = end
            offset = end
            if page % 5 == 0:
                print(json.dumps({"page":page, "records":offset, "blocks":count,
                                  "elapsed":round(time.monotonic()-started,2),
                                  "freeMiB":mib, "lowMiB":low_water, "waitSeconds":round(wait_seconds,1),
                                  "freeGiB":round(shutil.disk_usage(base).free/(1<<30),2)}),flush=True)
        require(offset == completed, "Incomplete")
        for table in ("personal_events","memory_projection","memory_dependencies","memory_chunks"):
            cur.execute("ANALYZE "+table)
        cur.execute("SELECT count(*),count(embedding),pg_database_size(current_database()) FROM memory_chunks")
        n, encoded, db_bytes = cur.fetchone()
        require(n == encoded == count, "Missing chunk")
        print(json.dumps({"loaded":completed, "authorized":len(seen[("local-user","default")]),
                          "chunks":count, "scopeCounts":sorted(map(len,seen.values())),
                          "bytes":db_bytes, "lowMiB":low_water, "waitSeconds":round(wait_seconds,1),
                          "elapsed":round(time.monotonic()-started,2)}),flush=True)


if __name__ == "__main__":
    main()
