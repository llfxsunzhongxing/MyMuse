"""IVFFlat permission selectivity, drift and maintenance cost on real frozen BGE chunks.

Only writes a session-local temporary table, never the source or the daily database.
All bucket predicates apply equally to control and approximate queries. Vector-only
measurement; the HTTP benchmark covers authorization and application behavior.
"""
import argparse
from contextlib import closing
import json
import math
import os
from pathlib import Path
import time

import numpy as np
import psycopg

from exact_facts import accumulate, normalize
from pg_oracle import MODEL, PREFIX, TARGETS, digest, encode, fingerprint, require

SIZES = (1000,100,10,1)
N = 100000
SCOPE = "local-user"
AGENT = "default"
DISTANCE = "(embedding <=> %s::halfvec(512))"


def port():
    n=int(os.environ["PGPORT"])
    require(n in (25489,55489) and os.environ["PGDATABASE"]=="mymuse_capacity100k" and
            not os.getenv("PGHOSTADDR") and not os.getenv("PGSERVICE"),"Not the capacity sandbox")
    return n


def connect(size):
    require(size in ("100k","300k"),"Invalid source")
    return psycopg.connect(host="127.0.0.1",user="mymuse_scale_b",port=port(),
                             dbname="mymuse_capacity"+size,autocommit=True)


def projection(limit):
    # Choose only genuine current facts, independent of any search result.
    return f"""WITH facts AS (
       SELECT row_number() OVER (ORDER BY revision)::int AS id, fact_key,revision
       FROM memory_projection WHERE owner=%s AND agent_id=%s AND usable
       AND vector_model=%s AND vector_revision=revision AND NOT stale AND status='active'
       AND valid_from<=statement_timestamp() AND (valid_until IS NULL OR valid_until>statement_timestamp())
       ORDER BY revision LIMIT {limit}
    )
    SELECT f.id,f.revision,c.chunk_no,c.embedding::halfvec(512) AS embedding
    FROM facts f JOIN memory_chunks c USING(fact_key,revision)
    WHERE c.owner=%s AND c.agent_id=%s AND c.model_fingerprint=%s AND c.generation=1
      AND c.embedding IS NOT NULL"""


def seed(cur,model):
    bindings=(SCOPE,AGENT,model)*2
    cur.execute("SET maintenance_work_mem='192MB'")
    cur.execute("SET max_parallel_maintenance_workers=0")
    cur.execute("SET work_mem='16MB'")
    cur.execute("SET statement_timeout='600s'")
    cur.execute("CREATE TEMP TABLE bank AS SELECT id,(id-1) %% 1000 AS bucket,revision,chunk_no,embedding FROM ("+
                projection(N)+") b",bindings)
    cur.execute("CREATE UNIQUE INDEX bank_chunk ON bank(id,chunk_no)")
    cur.execute("CREATE INDEX bank_acl ON bank(bucket)")
    # A disjoint pool from a larger corpus supplies genuine embeddings for
    # inserts and edits, without synthesizing random floats or query leakage.
    cur.execute("CREATE TEMP TABLE extra (id int, revision int,chunk_no int,embedding halfvec(512))")
    with closing(connect("300k")) as other,other.cursor() as src:
        src.execute("SET default_transaction_read_only=on")
        sql=projection(6000).replace("ORDER BY revision LIMIT 6000","ORDER BY revision DESC LIMIT 6000")
        sql=sql.replace("OVER (ORDER BY revision)","OVER (ORDER BY revision DESC)")
        with src.copy("COPY ("+sql+") TO STDOUT (FORMAT BINARY)",bindings) as incoming, \
             cur.copy("COPY extra FROM STDIN (FORMAT BINARY)") as out:
            for block in incoming:
                out.write(block)
    cur.execute("SELECT count(DISTINCT id), min(revision) FROM extra")
    fresh,low=cur.fetchone()
    cur.execute("SELECT count(DISTINCT id), max(revision) FROM bank")
    base,high=cur.fetchone()
    require((base,fresh)==(N,6000) and low>high,"Incorrect or overlapping revision pool")
    cur.execute("ANALYZE extra")


def stats(cur):
    cur.execute("""SELECT count(*)::int,count(DISTINCT id)::int,pg_relation_size('bank_ivf'),
                   pg_total_relation_size('bank') FROM bank""")
    chunks,facts,index,total=cur.fetchone()
    return dict(chunks=chunks,facts=facts,indexBytes=index,totalBytes=total)


def query_vectors(samples):
    _,corpus,_=TARGETS["100k"]
    path=Path(os.getenv("MYMUSE_SCALE_ROOT","D:/MyMuse-work/memory-scale-b"))/"corpus"/corpus.replace("corpus-","scoped-queries-")
    probes=[json.loads(row) for row in path.read_bytes().splitlines()]
    require(all((q["owner"],q["agentId"])==("scale-user","default") for q in probes),"Invalid probe owner")
    questions=list(dict.fromkeys(q["query"] for q in probes))[:samples]
    require(len(questions)==samples,"Not enough distinct queries")
    encoded=np.vstack([encode(str(MODEL),[PREFIX+q])[0] for q in questions])
    return normalize(encoded.astype(np.float16).astype(np.float64)), [json.dumps(v.tolist()) for v in encoded]


def exact(cur, matrix, threshold):
    best=[(np.empty(0,np.int32),np.empty(0,np.float64)) for _ in matrix]
    data=[]
    n=0
    with cur.copy("""COPY (SELECT id,halfvec_send(embedding) FROM bank
                   WHERE bucket<%s ORDER BY id,chunk_no) TO STDOUT (FORMAT BINARY)""",(threshold,)) as copied:
        copied.set_types(["int4","bytea"])
        for i,v in copied.rows():
            if len(data)>=4096 and i!=data[-1][0]:
                n+=accumulate(matrix,data,best)
                data.clear()
            data.append((i,v))
    if data:
        n+=accumulate(matrix,data,best)
    require(n>=10,"Insufficient visible facts")
    return n,[set(map(int,ids[:10])) for ids,_ in best]


def vector_sql(exhaustive):
    if exhaustive:
        # Group by fact before LIMIT. A long record must not consume
        # multiple top-k slots, including in the filtered fallback.
        return f"""SELECT id,max(revision),min({DISTANCE}) AS d FROM bank
          WHERE bucket<%s GROUP BY id ORDER BY d,id DESC LIMIT 10"""
    ordering=DISTANCE
    return f"""WITH candidates AS MATERIALIZED (
        SELECT id,revision,{DISTANCE} AS d FROM bank
        WHERE bucket+0<%s ORDER BY {ordering} LIMIT 256
    ) SELECT id,max(revision),min(d) FROM candidates
      GROUP BY id ORDER BY min(d),id DESC LIMIT 10"""


def measure(cur,vectors,oracle,threshold,probes,mode,expected):
    full=mode=="filtered-scan"
    cur.execute(f"SET ivfflat.probes={probes}")
    cur.execute(f"SET ivfflat.max_probes={max(probes,192)}")
    cur.execute("SET ivfflat.iterative_scan=" + ("off" if mode=="single" else "'relaxed_order'"))
    sql=vector_sql(full)
    # Force a true ANN baseline for sparse-filter comparison. The small
    # authorized subset control still uses the planner's normal choices.
    cur.execute("SET enable_seqscan="+("on" if full else "off"))
    cur.execute("SET enable_bitmapscan="+("on" if full else "off"))
    cur.execute("SET plan_cache_mode=force_custom_plan")
    def args(vector):
        return (vector,threshold) if full else (vector,threshold,vector)
    cur.execute("EXPLAIN (ANALYZE,FORMAT JSON) "+sql,args(vectors[0]))
    plan=json.dumps(cur.fetchone()[0])
    via_ivf="bank_ivf" in plan
    require(via_ivf!=full,"Unexpected vector access plan")
    ms=[]
    hits=short=forbidden=stale=0
    for vector,wanted in zip(vectors,oracle,strict=True):
        t=time.perf_counter()
        cur.execute(sql,args(vector))
        result=cur.fetchall()
        ms.append((time.perf_counter()-t)*1000)
        ids={i for i,_,_ in result}
        hits+=len(ids & wanted)
        short+=int(len(ids)<10)
        forbidden+=sum((i-1)%1000>=threshold for i in ids)
        stale+=sum(expected.get(i)!=rev for i,rev,_ in result)
    cur.execute("RESET enable_seqscan")
    cur.execute("RESET enable_bitmapscan")
    return dict(mode=mode,probes=None if full else probes,usedIvf=via_ivf,usedAcl="bank_acl" in plan,
                hits=hits,slots=len(vectors)*10,recall=hits/(len(vectors)*10),
                p95Ms=round(sorted(ms)[math.ceil(.95*len(ms))-1],3),short=short,
                stale=stale,forbidden=forbidden)

def run(output,n):
    model=digest("mymuse-pg/labels-v2:"+fingerprint(str(MODEL)).hex())
    started=time.perf_counter()
    matrix,vectors=query_vectors(n)
    with closing(connect("100k")) as conn, conn.cursor() as cur, output.open("x",encoding="utf-8") as stream:
        def emit(stage,**data):
            data.update(stage=stage,second=round(time.perf_counter()-started,3))
            print(json.dumps(data),file=stream,flush=True)
            print(json.dumps(data),flush=True)
        seed(cur,model)
        cur.execute("SELECT id,max(revision) FROM extra GROUP BY id")
        extra=dict(cur.fetchall())
        cur.execute("SELECT id,max(revision) FROM bank GROUP BY id")
        expected=dict(cur.fetchall())
        emit("seed",queries=n,model=model,initial=len(expected),heldOut=len(extra),lists=256)
        passed=True
        for phase in ("initial","add1pct","replace5pct","retract5pct","rebuild"):
            start=time.perf_counter()
            if phase=="initial":
                cur.execute("CREATE INDEX bank_ivf ON bank USING ivfflat(embedding halfvec_cosine_ops) WITH(lists=256)")
            elif phase=="add1pct":
                cur.execute("""INSERT INTO bank SELECT id+100000,(id-1)%1000,revision,chunk_no,embedding
                             FROM extra WHERE id<=1000""")
                for i in range(1,1001):
                    expected[i+N]=extra[i]
            elif phase=="replace5pct":
                with conn.transaction():
                    cur.execute("DELETE FROM bank WHERE id<=5000")
                    cur.execute("""INSERT INTO bank SELECT id-1000,(id-1)%1000,revision,chunk_no,embedding
                                 FROM extra WHERE id>1000""")
                for i in range(1,5001):
                    expected[i]=extra[i+1000]
            elif phase=="retract5pct":
                cur.execute("DELETE FROM bank WHERE id BETWEEN 5001 AND 10000")
                for i in range(5001,10001):
                    del expected[i]
            elif phase=="rebuild":
                cur.execute("REINDEX INDEX bank_ivf")
            elapsed=round(time.perf_counter()-start,4)
            cur.execute("ANALYZE bank")
            inventory=stats(cur)
            require(inventory["facts"]==len(expected),"Fact drift")
            cur.execute("SELECT id,revision FROM bank GROUP BY id,revision")
            actual=cur.fetchall()
            require(len(actual)==len(expected) and dict(actual)==expected,"Stale or missing revision")
            emit("mutation",phase=phase,seconds=elapsed,**inventory)
            for threshold in (SIZES if phase=="initial" else SIZES[:1]):
                t=time.perf_counter()
                count,oracle=exact(cur,matrix,threshold)
                require(count==sum((i-1)%1000<threshold for i in expected),"ACL count drift")
                scan=round(time.perf_counter()-t,4)
                # Keep the inexpensive baseline and the actual chosen mode
                # in the same session, on the very same index generation.
                modes=([("iterative",48),("iterative",96)] if threshold>=100 else
                       [("single",48),("iterative",48),("filtered-scan",0)])
                accepted=False
                for mode,width in modes:
                    trial=measure(cur,vectors,oracle,threshold,width or 48,mode,expected)
                    used=trial["usedIvf"] if mode!="filtered-scan" else not trial["usedIvf"]
                    ok=used and trial["recall"]>=.97 and not trial["short"]
                    forbidden=trial["forbidden"]+trial["stale"]
                    emit("result",phase=phase,permille=threshold,visible=count,
                         oracleSeconds=scan,selected=(mode,width)==modes[-1],ok=ok and not forbidden,**trial)
                    require(not forbidden,"Scope or revision mismatch")
                    if (mode,width)==modes[-1]:
                        accepted=ok
                passed=passed and accepted
        emit("end",passed=passed)
        return passed


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("output",type=Path)
    parser.add_argument("--samples",type=int,default=96)
    args=parser.parse_args()
    require(not args.output.exists() and 8<=args.samples<=256,"Invalid report or sample count")
    raise SystemExit(0 if run(args.output,args.samples) else 1)
