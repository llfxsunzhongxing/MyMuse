"""Bounded full-scan control for pgvector halfvec cosine, synthetic capacity data only."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import time

import numpy as np
import psycopg

from app.rank import encode
from pg_import import MODEL, TARGETS, digest, fingerprint, require

PREFIX = "为这个句子生成表示以用于检索相关文章："
K = 128


def normalize(matrix):
    norms = np.linalg.norm(matrix, axis=1, keepdims=True)
    require(np.all(np.isfinite(norms)) and np.all(np.abs(norms - 1) < .01), "Invalid norm")
    return matrix / norms


def nearest(scores, ids):
    # A stable fact-level tie break even when many documents share a chunk.
    if len(scores) > K:
        cut = np.partition(scores, -K)[-K]
        selected = np.flatnonzero(scores >= cut)
    else:
        selected = np.arange(len(scores))
    ranked = np.lexsort((-ids[selected], -scores[selected]))[:K]
    return selected[ranked]


def accumulate(query, rows, best):
    # Each fact's chunks arrive consecutively, in revision order.
    revisions = np.asarray([row[0] for row in rows], dtype=np.int32)
    matrix = np.frombuffer(b"".join(row[1][4:] for row in rows), dtype=">f2").reshape(len(rows), 512)
    vectors = normalize(matrix.astype(np.float32))
    offsets = np.r_[0, np.flatnonzero(np.diff(revisions)) + 1]
    ids = revisions[offsets]
    for start in range(0, len(query), 64):
        block = query[start:start + 64] @ vectors.T
        per_fact = np.maximum.reduceat(block, offsets, axis=1)
        for i, scores in enumerate(per_fact, start):
            old_ids, old_scores = best[i]
            union = np.concatenate((ids, old_ids))
            values = np.concatenate((scores, old_scores))
            order = nearest(values, union)
            best[i] = union[order], values[order]
    return len(offsets)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("--samples", type=int, default=1200)
    args = parser.parse_args()
    scale = os.environ["PGDATABASE"].removeprefix("mymuse_capacity")
    port = int(os.environ["PGPORT"])
    require(scale in TARGETS and os.environ["PGDATABASE"] == "mymuse_capacity"+scale and
            port in (25489, 55489) and not os.getenv("PGHOSTADDR") and not os.getenv("PGSERVICE"),
            "Invalid sandbox")
    expected = {"10k":10000, "100k":100000, "300k":300000, "1m":1000000}[scale]
    _, corpus, sha = TARGETS[scale]
    path = Path(os.getenv("MYMUSE_SCALE_ROOT", "D:/MyMuse-work/memory-scale-b")) / "corpus" / corpus.replace("corpus-", "queries-")
    spec = path.read_bytes()
    queries = [json.loads(line)["query"] for line in spec.splitlines()[:args.samples]]
    require(len(queries)==args.samples and 1<=len(queries)<=1200, "Sample mismatch")
    require(not args.output.exists(), "Output already exists")
    model = digest("mymuse-pg/labels-v2:"+fingerprint(str(MODEL)).hex())
    # Match live quantization and tokenizer padding (one query per request).
    require(all(0<len(q)<=192 for q in queries), "Use multi-chunk scorer for longer probes")
    started = time.monotonic()
    unique = list(dict.fromkeys(queries))
    encoded = np.vstack([encode(str(MODEL), [PREFIX+text])[0] for text in unique])
    vectors = normalize(encoded.astype(np.float16).astype(np.float32))
    print(json.dumps({"queries":len(queries),"unique":len(unique),"encode":time.monotonic()-started}),flush=True)
    best = [(np.empty(0,np.int32), np.empty(0,np.float32)) for _ in unique]
    facts = chunks = 0
    with closing(psycopg.connect(host="127.0.0.1", user="mymuse_scale_b", dbname="mymuse_capacity"+scale,
                                  port=port, connect_timeout=5, autocommit=True)) as db, db.cursor() as cur:
        with db.transaction():
            cur.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            cur.execute("SELECT count(*) FROM memory_projection WHERE owner='local-user' AND agent_id='default' AND usable AND vector_model=%s AND vector_revision=revision", (model,))
            require(cur.fetchone()[0]==expected, "Capacity data changed")
            sql = """COPY (
                SELECT c.revision,halfvec_send(c.embedding::halfvec(512))
                FROM memory_chunks c JOIN memory_projection p USING(owner,agent_id,fact_key,revision)
                WHERE c.owner='local-user' AND c.agent_id='default' AND c.generation=1
                  AND c.model_fingerprint=%s AND p.vector_model=c.model_fingerprint AND p.vector_revision=c.revision
                  AND p.usable AND NOT p.stale AND p.status='active' AND p.valid_from<=statement_timestamp()
                  AND (p.valid_until IS NULL OR p.valid_until>statement_timestamp())
                ORDER BY c.revision,c.chunk_no) TO STDOUT WITH (FORMAT BINARY)"""
            rows = []
            with cur.copy(sql,(model,)) as copy:
                copy.set_types(["int4","bytea"])
                for revision, raw in copy.rows():
                    require(raw is not None and len(raw)==1028 and raw[:4]==b"\x02\x00\x00\x00","Invalid halfvec")
                    if len(rows)>=8192 and rows[-1][0]!=revision:
                        facts+=accumulate(vectors,rows,best)
                        rows.clear()
                        print(json.dumps({"facts":facts,"chunks":chunks,"elapsed":round(time.monotonic()-started,2)}),flush=True)
                    rows.append((revision,raw))
                    chunks+=1
            if rows:
                facts+=accumulate(vectors,rows,best)
    require(facts==expected,"Incomplete scan")
    report={"scale":scale,"facts":facts,"chunks":chunks,"samples":len(queries),"unique":len(unique),
            "model":model,"corpus":sha,"probes":hashlib.sha256(spec).hexdigest(),
            "method":"halfvec-f32-cosine/fact-max/revision-desc","seconds":time.monotonic()-started}
    print(json.dumps(report),flush=True)
    report["results"]={digest(q):{"ids":ids.tolist(),"scores":scores.tolist(),
                                "vector":hashlib.sha256(v.astype("<f4").tobytes()).hexdigest()}
                       for q,(ids,scores),v in zip(unique,best,encoded,strict=True)}
    with args.output.open("x",encoding="utf8") as stream:
        json.dump(report,stream,separators=(",",":"),allow_nan=False)


if __name__=="__main__":
    main()
