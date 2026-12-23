"""Immutable, content-addressed pages. No labels, identities or mutable current set retained."""
import base64
import os
import re
from collections import OrderedDict
from hashlib import sha256
from threading import Lock, BoundedSemaphore
from typing import Annotated

from fastapi import HTTPException
from pydantic import BaseModel, Field, StringConstraints, TypeAdapter

from . import rank
from .page_store import exchange_pages

Digest = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")]
Label = Annotated[str, StringConstraints(min_length=1, max_length=1024)]
_labels = TypeAdapter(Annotated[list[Label], Field(min_length=1, max_length=256)])
_pages = OrderedDict()
# A restart changes Node's random page prefixes. Intern only already
# validated, identically ordered content. The reverse index contains no
# labels or array references and cannot authorize a lookup by itself.
_salt = os.urandom(32)
_by_content = OrderedDict()
_guard = Lock()
_writer = Lock()
_readers = BoundedSemaphore(4)
_max_bytes = 640 * 1024**2
_used = 0


class Page(BaseModel):
    digest: Digest
    # Random namespace followed by canonical JSON. Hash the exact bytes sent by Node.
    payload: str = Field(min_length=36, max_length=400000)


class Publish(BaseModel):
    pages: list[Page] = Field(min_length=1, max_length=8)


class Lookup(BaseModel):
    query: rank.Text
    pages: list[Digest] = Field(min_length=1, max_length=2048)


def _parts(text):
    # 192 code points fit the Chinese model's 256-token window. Retain the last clause.
    for start in range(0, len(text), 160):
        yield text[start:start+192]
        if start + 192 >= len(text):
            break


def _query_parts(text):
    yield from _parts(text)
    # Keep the complete question. A relative date can dominate a short lookup
    # for a service/contact whose stored description contains no date.
    if len(text) <= 48 and re.search(r"谁|哪里|哪儿|怎么|如何", text):
        topic = re.sub(r"^(?:今[天晚]|明[天晚]|后天|[这本下上](?:周|星期|个?月)|周末)[，, ]*", "", text)
        if topic != text and len(topic) >= 4:
            yield topic


def _directory():
    directory = os.getenv("MYMUSE_BGE_DIR")
    if not directory:
        raise HTTPException(503, "Embedding disabled")
    return directory


def _install(key, content, block):
    # Called under _guard. Charge logical bytes even when arrays are shared,
    # so aliases cannot extend the previous LRU capacity.
    global _used
    _pages[key] = block
    _by_content[content] = key
    _by_content.move_to_end(content)
    while len(_by_content) > 4096:
        _by_content.popitem(last=False)
    _used += block[0].nbytes + block[1].nbytes
    while _used > _max_bytes or len(_pages) > 4096:
        _, (old, indices) = _pages.popitem(last=False)
        _used -= old.nbytes + indices.nbytes


def publish(value: Publish):
    import numpy as np

    directory = _directory()
    # Validate the whole request before publishing any page.
    checked = {}
    content = {}
    for page in value.pages:
        if sha256(page.payload.encode()).hexdigest() != page.digest:
            raise HTTPException(400, "Page checksum mismatch")
        try:
            key = directory, page.digest
            body = page.payload[32:]
            checked[key] = _labels.validate_json(body)
            content[key] = directory, sha256(_salt + body.encode()).digest()
        except ValueError:
            raise HTTPException(422, "Invalid page") from None
    with _writer:
        with _guard:
            for key in list(checked):
                if key in _pages:
                    _pages.move_to_end(key)
                    del checked[key]
                else:
                    cached = _pages.get(_by_content.get(content[key]))
                    if cached is not None:
                        _install(key, content[key], cached)
                        del checked[key]
        if not checked:
            return {"encoded": 0}
        # Deduplicate across pages and amortize encrypted SQLite transactions.
        parts, spans = [], {}
        for key, labels in checked.items():
            first, starts = len(parts), []
            for label in labels:
                starts.append(len(parts) - first)
                parts.extend(_parts(label))
            spans[key] = (first, len(parts), np.asarray(starts, dtype=np.int32))
        _, keys, vectors, encoded = rank._vectors(
            rank.SearchRequest(query="索引", candidates=parts), documents_only=True
        )
        durable = {}
        for key, (first, end, offsets) in spans.items():
            matrix = np.stack([vectors[k] for k in keys[first:end]]).astype(np.float32, copy=False)
            with _guard:
                _install(key, content[key], (matrix, offsets))
            durable[key[1]] = matrix, offsets
        exchange_pages(directory, durable, durable)
    return {"encoded": encoded}


def lookup(value: Lookup):
    import numpy as np

    directory = _directory()
    if len(set(value.pages)) != len(value.pages):
        raise HTTPException(400, "Duplicate page")
    if not _readers.acquire(blocking=False):
        raise HTTPException(503, "Search busy")
    try:
        if os.getenv("MYMUSE_PERSIST_PAGES") == "true":
            with _guard:
                need = any((directory, p) not in _pages for p in value.pages)
            if need:
                # One loader for concurrent cold readers. Never hold _guard over I/O.
                with _writer:
                    with _guard:
                        absent = [p for p in value.pages if (directory, p) not in _pages]
                    if absent:
                        saved = exchange_pages(directory, absent)
                        with _guard:
                            for p, block in saved.items():
                                _install((directory,p), (directory,p), block)
        # Pin one immutable snapshot across concurrent page updates and LRU eviction.
        with _guard:
            missing = [p for p in value.pages if (directory, p) not in _pages]
            if missing:
                return {"missing": missing}
            blocks = [_pages[(directory, p)] for p in value.pages]
            for digest in value.pages:
                _pages.move_to_end((directory, digest))
        if sum(len(starts) for _, starts in blocks) > 100000:
            raise HTTPException(413, "Too many candidates")
        with rank._lock:
            queries = rank.encode(directory, ["为这个句子生成表示以用于检索相关文章：" + q
                                              for q in _query_parts(value.query)])
        # Avoid launching a BLAS thread pool for every small page.
        scores = np.concatenate([
            np.maximum.reduceat(
                np.einsum("ij,j->i", matrix, queries[0]) if len(queries) == 1
                else np.einsum("ij,kj->ik", matrix, queries).max(axis=1), starts)
            for matrix, starts in blocks
        ])
        return {"scores": base64.b64encode(scores.astype("<f4", copy=False).tobytes()).decode()}
    finally:
        _readers.release()
