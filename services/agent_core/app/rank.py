"""Optional local BGE retrieval over an already authorized snapshot."""
import os
from collections import OrderedDict
from functools import lru_cache
from hashlib import sha256
from pathlib import Path
from threading import Lock
from typing import Annotated

from fastapi import HTTPException
from pydantic import BaseModel, Field, StringConstraints

from .vector_index import exchange

Text = Annotated[str, StringConstraints(min_length=1, max_length=800)]
_lock = Lock()
_limit = 110000
# Only hashes and vectors. Never enumerate cache entries for retrieval.
_cache = OrderedDict()


class EmbedRequest(BaseModel):
    texts: list[Text] = Field(min_length=1, max_length=32)
    query: bool = False


def embed(value: EmbedRequest):
    from .vector_index import fingerprint

    directory = os.getenv("MYMUSE_BGE_DIR")
    if not directory:
        raise HTTPException(503, "Embedding disabled")
    prefix = "为这个句子生成表示以用于检索相关文章：" if value.query else ""
    with _lock:
        vectors = encode(directory, [prefix + text for text in value.texts])
    return {"model": fingerprint(directory).hex(), "vectors": vectors.tolist()}


class RankRequest(BaseModel):
    query: Text
    candidates: list[Text] = Field(min_length=1, max_length=64)


class SearchRequest(BaseModel):
    query: Text
    candidates: list[Text] = Field(min_length=1, max_length=100000)


@lru_cache(maxsize=1)
def load_model(directory: str):
    import onnxruntime as ort
    from tokenizers import Tokenizer

    root = Path(directory)
    tokenizer = Tokenizer.from_file(str(root / "tokenizer.json"))
    tokenizer.enable_padding()
    tokenizer.enable_truncation(max_length=256)
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = max(1, int(os.getenv("MYMUSE_BGE_THREADS", "2")))
    session = ort.InferenceSession(str(root / "model_quantized.onnx"), opts,
                                   providers=["CPUExecutionProvider"])
    return tokenizer, session


def encode(directory: str, texts: list[str]):
    import numpy as np

    tokenizer, session = load_model(directory)
    batch = tokenizer.encode_batch(texts)
    fields = {"input_ids": "ids", "attention_mask": "attention_mask", "token_type_ids": "type_ids"}
    inputs = {i.name: np.asarray([getattr(x, fields[i.name]) for x in batch], dtype=np.int64)
              for i in session.get_inputs()}
    matrix = session.run(None, inputs)[0][:, 0].copy()
    matrix /= np.maximum(np.linalg.norm(matrix, axis=1, keepdims=True), 1e-8)
    return matrix


@lru_cache(maxsize=2)
def _dimension(directory):
    return encode(directory, ["维度"]).shape[1]


def _vectors(value: SearchRequest | RankRequest, *, documents_only=False):
    directory = os.getenv("MYMUSE_BGE_DIR")
    if not directory:
        raise HTTPException(503, "Embedding disabled")
    keys = [(directory, sha256(t.encode()).digest()) for t in value.candidates]
    unique = dict(zip(keys, value.candidates))
    vectors = {}
    encoded = 0
    # Release the inference lock between batches, even during a cold start.
    with _lock:
        query = None if documents_only else encode(directory, ["为这个句子生成表示以用于检索相关文章：" + value.query])[0]
        dimension = _dimension(directory) if documents_only and os.getenv("MYMUSE_VECTOR_INDEX") else (
            query.size if query is not None else None
        )
        for key in unique:
            if key in _cache:
                vectors[key] = _cache[key]
                _cache.move_to_end(key)
    path = os.getenv("MYMUSE_VECTOR_INDEX")
    if path:
        absent = unique.keys() - vectors.keys()
        if absent:
            exchange(path, directory, absent, vectors, dimension)
            # Page publishing already keeps the matrix. Do not also pin up
            # to 110k disk hits in the per-document LRU.
            if not documents_only:
                with _lock:
                    for key in absent:
                        if key in vectors:
                            _cache[key] = vectors[key]
                    while len(_cache) > _limit:
                        _cache.popitem(last=False)
    added = []
    missing = sorted(unique.keys() - vectors.keys(), key=lambda k: (len(unique[k]), k))
    for start in range(0, len(missing), 16):
        with _lock:
            batch = missing[start:start + 16]
            fresh = [k for k in batch if k not in _cache]
            if fresh:
                matrix = encode(directory, [unique[k] for k in fresh])
                added.extend(fresh)
                encoded += len(fresh)
                for k, vec in zip(fresh, matrix):
                    _cache[k] = vec.copy()
            for k in batch:
                vectors[k] = _cache[k]
            while len(_cache) > _limit:
                _cache.popitem(last=False)
    if path and added:
        exchange(path, directory, added, vectors, dimension, write=True)
    return query, keys, vectors, encoded


def _score(value: SearchRequest | RankRequest):
    import numpy as np

    query, keys, vectors, encoded = _vectors(value)
    scores = []
    for start in range(0, len(keys), 4096):
        block = np.stack([vectors[k] for k in keys[start:start + 4096]])
        scores.extend((block @ query).tolist())
    return {"scores": scores, "encoded": encoded}


def search(value: SearchRequest):
    return {"scores": _score(value)["scores"]}


def rank(value: RankRequest):
    return {"scores": _score(value)["scores"]}
