from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field


class Actor(BaseModel):
    spiffeId: str = Field(pattern=r"^spiffe://")
    origin: Literal["human", "agent", "scheduled"]
    humanRequestId: str = Field(min_length=1)


class RiskImpact(BaseModel):
    scope: Literal["single", "workspace", "external", "unknown"]
    affectedCount: int = Field(ge=0)
    reversible: bool


class RiskRequest(BaseModel):
    agentId: str = Field(min_length=1, max_length=200)
    action: str = Field(min_length=1, max_length=200)
    resource: str = Field(min_length=1, max_length=4096)
    readOnly: bool = False
    privateWrite: bool = False
    external: bool = False
    irreversible: bool = False
    contaminated: bool = False
    impact: RiskImpact | None = None
    actor: Actor
    traceId: str = Field(min_length=1, max_length=200)


class RiskDecision(BaseModel):
    id: str
    level: Literal["read", "private_write", "external_write", "irreversible"]
    decision: Literal["allow", "approve", "deny"]
    approvalTier: Literal["none", "audit_batch", "single", "double"]
    impact: RiskImpact
    reasons: list[str]
    policyVersion: str
    traceId: str


class ContentRequest(BaseModel):
    source: str = Field(min_length=1, max_length=2048)
    text: str = Field(max_length=500_000)


class ContentDecision(BaseModel):
    contaminated: bool
    signals: list[str]
    trust: Literal["untrusted"] = "untrusted"


class Handoff(BaseModel):
    lastProcessed: str = ""
    filesChanged: list[str] = []
    unfinished: list[str] = []
    openConclusions: list[str] = []


class ContextRequest(BaseModel):
    systemPrefix: str = Field(min_length=1, max_length=20_000)
    background: list[str] = []
    handoff: Handoff = Handoff()
    recent: list[dict[str, str]] = []
    references: list[dict[str, str]] = []
    backgroundBudget: int = Field(default=2400, ge=100, le=20_000)
    recentBudget: int = Field(default=1800, ge=100, le=20_000)
    historyBudget: int = Field(default=900, ge=0, le=20_000)


class ContextResponse(BaseModel):
    stablePrefix: str
    background: list[str]
    handoff: Handoff
    recent: list[dict[str, str]]
    references: list[dict[str, str]]
    estimatedTokens: int
    trimDecisions: list[str]


class MemoryRequest(BaseModel):
    taskTitle: str = Field(min_length=1, max_length=500)
    summary: str = Field(default="", max_length=20_000)
    filesChanged: list[str] = []
    unfinished: list[str] = []
    openConclusions: list[str] = []
    priorReminderKeys: list[str] = []


class MemoryDecision(BaseModel):
    handoff: Handoff
    reminder: Literal["remind", "silent"]
    key: str
    candidateMemories: list[dict[str, str]]
