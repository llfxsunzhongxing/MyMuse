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
    # Chunks of one authorized fact are contiguous in the primary-key scan.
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
    parser.add_argument("--assisted",action="store_true")
    parser.add_argument("--scoped",action="store_true")
    parser.add_argument("--paired", type=Path, help="Compute the distinct follow-up suite in the same read-only snapshot")
    args = parser.parse_args()
    if args.paired and (args.assisted or args.paired.resolve() == args.output.resolve()):
        parser.error("Paired scoring requires a separate destination and the primary suite")
    scale = os.environ["PGDATABASE"].removeprefix("mymuse_capacity")
    port = int(os.environ["PGPORT"])
    require(scale in TARGETS and os.environ["PGDATABASE"] == "mymuse_capacity"+scale and
            port in (25489, 55489) and not os.getenv("PGHOSTADDR") and not os.getenv("PGSERVICE"),
            "Invalid sandbox")
    expected = {"10k":10000, "100k":100000, "300k":300000, "1m":1000000}[scale]
    _, corpus, sha = TARGETS[scale]
    path = Path(os.getenv("MYMUSE_SCALE_ROOT", "D:/MyMuse-work/memory-scale-b")) / "corpus" / corpus.replace("corpus-", "queries-")
    if args.scoped:
        path = path.with_name("scoped-"+path.name)
    suites=[]
    queries=[]
    main=None
    for assisted, destination in [(args.assisted,args.output),(True,args.paired)]:
        if destination is None:
            continue
        source = path.with_name("followup-"+path.name) if assisted else path
        spec = source.read_bytes()
        selected = [json.loads(line) for line in spec.splitlines()[:args.samples]]
        require(all((r["owner"],r["agentId"]) == ("scale-user","default") for r in selected),
                "Foreign scope in probe list, audit the corpus and use --scoped")
        ordered = [record["query"] for record in selected]
        require(len(ordered)==args.samples and 1<=len(ordered)<=1200, "Sample mismatch")
        require(not destination.exists(), "Output already exists")
        labels=[{k:v for k,v in r.items() if k!="query"} for r in selected]
        if main is not None:
            require(main==labels, "Changed labels in follow-up suite")
        main=labels
        suites.append((assisted,destination,hashlib.sha256(spec).hexdigest(),ordered))
        queries.extend(ordered)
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
            # A global sort of all embeddings previously spilled 1.49 GB to disk.
            # Scope the planner changes to this independent read-only oracle.
            for setting in ("enable_nestloop","enable_hashjoin","enable_seqscan","enable_sort","jit"):
                cur.execute("SET LOCAL "+setting+"=off")
            cur.execute("SET LOCAL temp_file_limit='64MB'")
            sql = """COPY (
                SELECT c.revision,halfvec_send(c.embedding::halfvec(512))
                FROM memory_chunks c JOIN memory_projection p USING(owner,agent_id,fact_key,revision)
                WHERE c.owner='local-user' AND c.agent_id='default' AND c.generation=1
                  AND c.model_fingerprint=%s AND p.vector_model=c.model_fingerprint AND p.vector_revision=c.revision
                  AND p.usable AND NOT p.stale AND p.status='active' AND p.valid_from<=statement_timestamp()
                  AND (p.valid_until IS NULL OR p.valid_until>statement_timestamp())
                ORDER BY c.fact_key,c.revision,c.chunk_no) TO STDOUT WITH (FORMAT BINARY)"""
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
    results={q:{"ids":ids.tolist(),"scores":scores.tolist(),
                "vector":hashlib.sha256(v.astype("<f4").tobytes()).hexdigest()}
             for q,(ids,scores),v in zip(unique,best,encoded,strict=True)}
    elapsed=time.monotonic()-started
    for assisted,destination,probe_hash,ordered in suites:
        keys=list(dict.fromkeys(ordered))
        report={"scale":scale,"assisted":assisted,"scoped":args.scoped,"facts":facts,"chunks":chunks,
                "samples":len(ordered),"unique":len(keys),"scoredTogether":len(unique),
                "model":model,"corpus":sha,"probes":probe_hash,"pkStream":True,
                "method":"halfvec-f32-cosine/fact-max/revision-desc","seconds":elapsed}
        print(json.dumps(report),flush=True)
        report["results"]={digest(q):results[q] for q in keys}
        with destination.open("x",encoding="utf8") as stream:
            json.dump(report,stream,separators=(",",":"),allow_nan=False)


if __name__=="__main__":
    main()
