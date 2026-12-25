from __future__ import annotations

import os
import ssl
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

from .context import assemble, compact_memory
from .models import (
    ContentDecision,
    ContentRequest,
    ContextRequest,
    ContextResponse,
    MemoryDecision,
    MemoryRequest,
    RiskDecision,
    RiskRequest,
)
from .rank import embed, rank, search
from .ann_service import ann_search
from .vector_index import index_lifetime
from .vector_pages import lookup, publish
from .policy import classify_content, evaluate_risk


def _configure_telemetry() -> None:
    provider = TracerProvider(resource=Resource.create({"service.name": "mymuse-agent-core"}))
    endpoint = os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT")
    if endpoint:
        provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=endpoint)))
    trace.set_tracer_provider(provider)


_configure_telemetry()


@asynccontextmanager
async def lifespan(_: FastAPI):
    with index_lifetime():
        yield


app = FastAPI(title="MyMuse Agent Core", version="0.1.0", lifespan=lifespan)
app.post("/v1/memory/embed")(embed)
app.post("/v1/memory/rank")(rank)
app.post("/v1/memory/search")(search)
app.post("/v1/memory/ann/search")(ann_search)
app.post("/v1/memory/pages")(publish)
app.post("/v1/memory/lookup")(lookup)
FastAPIInstrumentor.instrument_app(app)


@app.middleware("http")
async def workload_identity(request: Request, call_next):
    if request.url.path == "/health":
        return await call_next(request)
    spiffe = request.headers.get("x-mymuse-spiffe-id", "")
    if os.getenv("MYMUSE_REQUIRE_SPIFFE", "false") == "true" and not spiffe.startswith(
        "spiffe://mymuse.local/"
    ):
        raise HTTPException(status_code=403, detail="MyMuse SPIFFE workload identity is required")
    return await call_next(request)


@app.get("/health")
def health():
    return {"ok": True, "service": "mymuse-agent-core"}


@app.post("/v1/risk/evaluate", response_model=RiskDecision)
def risk(value: RiskRequest):
    return evaluate_risk(value)


@app.post("/v1/content/classify", response_model=ContentDecision)
def content(value: ContentRequest):
    return classify_content(value)


@app.post("/v1/context/assemble", response_model=ContextResponse)
def context(value: ContextRequest):
    return assemble(value)


@app.post("/v1/memory/compact", response_model=MemoryDecision)
def memory(value: MemoryRequest):
    return compact_memory(value)


def run() -> None:
    import uvicorn

    cert = os.getenv("SERVICE_TLS_CERT_PATH")
    key = os.getenv("SERVICE_TLS_KEY_PATH")
    ca = os.getenv("SERVICE_CA_CERT_PATH")
    options: dict = {
        "host": os.getenv("HOST", "127.0.0.1"),
        "port": int(os.getenv("PORT", "8792")),
        "log_level": os.getenv("LOG_LEVEL", "info"),
    }
    if cert and key:
        options.update(
            {
                "ssl_certfile": cert,
                "ssl_keyfile": key,
                "ssl_ca_certs": ca,
                "ssl_cert_reqs": ssl.CERT_REQUIRED if ca else ssl.CERT_OPTIONAL,
            }
        )
    uvicorn.run("app.main:app", **options)
