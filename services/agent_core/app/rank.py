"""Optional CPU reranking for the personal state editor. No model downloads at runtime."""
import os
from functools import lru_cache
from pathlib import Path
from threading import Lock

from fastapi import HTTPException
from pydantic import BaseModel, Field, StringConstraints
from typing import Annotated

Text = Annotated[str, StringConstraints(min_length=1, max_length=800)]
_lock = Lock()


class RankRequest(BaseModel):
    query: Text
    candidates: list[Text] = Field(min_length=1, max_length=64)


@lru_cache(maxsize=1)
def load_model(directory: str):
    import onnxruntime as ort
    from tokenizers import Tokenizer

    root = Path(directory)
    tokenizer = Tokenizer.from_file(str(root / "tokenizer.json"))
    tokenizer.enable_padding()
    tokenizer.enable_truncation(max_length=256)
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    session = ort.InferenceSession(str(root / "model_quantized.onnx"), opts,
                                    providers=["CPUExecutionProvider"])
    return tokenizer, session


def rank(value: RankRequest):
    directory = os.getenv("MYMUSE_BGE_DIR")
    if not directory:
        raise HTTPException(503, "Embedding disabled")
    with _lock:
        import numpy as np

        tokenizer, session = load_model(directory)
        texts = ["为这个句子生成表示以用于检索相关文章：" + value.query, *value.candidates]
        vectors = []
        for start in range(0, len(texts), 8):
            batch = tokenizer.encode_batch(texts[start:start + 8])
            fields = {"input_ids": "ids", "attention_mask": "attention_mask",
                      "token_type_ids": "type_ids"}
            inputs = {i.name: np.asarray([getattr(x, fields[i.name]) for x in batch],
                                        dtype=np.int64) for i in session.get_inputs()}
            vectors.extend(session.run(None, inputs)[0][:, 0])
        matrix = np.stack(vectors)
        matrix /= np.maximum(np.linalg.norm(matrix, axis=1, keepdims=True), 1e-8)
        return {"scores": (matrix[1:] @ matrix[0]).tolist()}
