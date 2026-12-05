#!/usr/bin/env python3
"""Validate planned contracts and synthetic data only; never run DRTS services."""

from __future__ import annotations

import copy
from datetime import datetime
import hashlib
import json
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker


ROOT = Path(__file__).resolve().parent


def read(name: str) -> dict:
    return json.loads((ROOT / name).read_text(encoding="utf-8"))


def sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def canonical_bytes(value) -> bytes:
    """Reproduce synthetic-canonical-json-v1; not a production encoder."""
    def check(item) -> None:
        if isinstance(item, dict):
            for key, child in item.items():
                if not isinstance(key, str) or not key.isascii():
                    raise ValueError("synthetic canonical object keys must be ASCII strings")
                check(child)
        elif isinstance(item, list):
            for child in item:
                check(child)
        elif item is not None and not isinstance(item, (str, int, bool)):
            raise ValueError("unsupported canonical type; floats are not allowed")
    check(value)
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")


def envelope_hash(value) -> str:
    return hashlib.sha256(canonical_bytes(value)).hexdigest()


def utc(text: str) -> datetime:
    if not text.endswith("Z"):
        raise ValueError("timestamp must use UTC Z")
    return datetime.fromisoformat(text.replace("Z", "+00:00"))


def check_runtime_scalar_relations(payload: dict) -> None:
    """Public-payload checks only; applicability requires trusted server context."""
    lifetime = (utc(payload["expiresAt"]) - utc(payload["issuedAt"])).total_seconds()
    if not 0 < lifetime <= 30:
        raise ValueError("result lifetime must be > 0 and <= 30 seconds")
    total_text = sum(
        len(unit["text"])
        for evidence in payload["evidence"]
        for unit in evidence["answerUnits"]
    )
    if total_text > 4000:
        raise ValueError("combined evidence text exceeds 4000 Unicode code points")
    for evidence in payload["evidence"]:
        end = evidence["effectiveTo"]
        if end is not None and utc(end) <= utc(evidence["effectiveFrom"]):
            raise ValueError("source effective interval must be nonempty")
    # Do not compare issuedAt to effectiveFrom/effectiveTo here. A pickup_time
    # policy may apply to a verified future journey; that context is server-only.


def reject(validator: Draft202012Validator, value: dict, label: str) -> None:
    if validator.is_valid(value):
        raise AssertionError(f"invalid example was accepted: {label}")


def main() -> None:
    proposal_schema = read("search-service-knowledge-proposal.schema.json")
    result_schema = read("passenger-knowledge-result.schema.json")
    for schema in (proposal_schema, result_schema):
        Draft202012Validator.check_schema(schema)
    checker = FormatChecker()

    @checker.checks("date-time", raises=(ValueError, TypeError))
    def is_utc_datetime(value) -> bool:
        # jsonschema's optional RFC 3339 dependency may be absent. Register this
        # explicitly so impossible calendar dates cannot pass silently. The
        # schema separately restricts the lexical representation to UTC Z.
        if not isinstance(value, str):
            return True
        utc(value)
        return True

    proposal_validator = Draft202012Validator(proposal_schema, format_checker=checker)
    result_validator = Draft202012Validator(result_schema, format_checker=checker)

    proposal = read("proposal.synthetic.json")
    proposal_validator.validate(proposal)
    raw_query = proposal["args"]["query"]
    assert 1 <= len(raw_query) <= 500 and raw_query.strip()
    non_bmp_query = copy.deepcopy(proposal)
    non_bmp_query["args"]["query"] = "\U0001f431" * 500
    proposal_validator.validate(non_bmp_query)
    samples = {
        name: read(f"result-{name}.synthetic.json")
        for name in ("grounded", "no-answer", "conflict", "out-of-scope")
    }
    for sample in samples.values():
        result_validator.validate(sample)
        check_runtime_scalar_relations(sample)

    allowed_mappings = [
        ("grounded", "GROUNDED", "answer", None),
        ("no_answer", "NEEDS_CLARIFICATION", "clarify", "product"),
        ("no_answer", "NO_GROUNDED_ANSWER", "handoff", None),
        ("no_answer", "LANGUAGE_UNAVAILABLE", "clarify", "language"),
        ("no_answer", "LANGUAGE_UNAVAILABLE", "handoff", None),
        ("conflict", "KNOWLEDGE_CONFLICT", "handoff", None),
        ("out_of_scope", "USE_OPERATIONAL_TOOL", "use_operational_tool", None),
        ("out_of_scope", "SERVICE_SCOPE_ONLY", "decline", None),
        ("out_of_scope", "SENSITIVE_REQUEST", "decline", None),
    ]
    for status, reason, action, field in allowed_mappings:
        sample = copy.deepcopy(samples["grounded" if status == "grounded" else "out-of-scope"])
        sample.update(status=status, reasonCode=reason, action=action)
        sample["clarification"] = (
            {"field": field, "promptKey": f"synthetic.ask.{field}.v1"} if field else None
        )
        result_validator.validate(sample)
        check_runtime_scalar_relations(sample)

    negative_count = 0

    def bad_proposal(label: str, change) -> None:
        nonlocal negative_count
        sample = copy.deepcopy(proposal)
        change(sample)
        reject(proposal_validator, sample, label)
        negative_count += 1

    def bad_result(label: str, base: str, change) -> None:
        nonlocal negative_count
        sample = copy.deepcopy(samples[base])
        change(sample)
        reject(result_validator, sample, label)
        negative_count += 1

    bad_proposal("unknown args tenant", lambda x: x["args"].update(tenantId="fake"))
    bad_proposal("unknown proposal field", lambda x: x.update(tenantId="fake"))
    bad_proposal("blank query", lambda x: x["args"].update(query=" \n\t "))
    bad_proposal("query longer than 500", lambda x: x["args"].update(query="字" * 501))
    bad_proposal("non-BMP query longer than 500", lambda x: x["args"].update(query="\U0001f431" * 501))
    bad_result("unknown confidence", "grounded", lambda x: x.update(confidence=0.99))
    bad_result("grounded wrong reason", "grounded", lambda x: x.update(reasonCode="NO_GROUNDED_ANSWER"))
    bad_result("grounded null release", "grounded", lambda x: x.update(releaseId=None, corpusEpoch=None))
    bad_result("grounded no evidence", "grounded", lambda x: x.update(evidence=[]))
    bad_result("non-grounded has evidence", "no-answer", lambda x: x.update(evidence=samples["grounded"]["evidence"]))
    bad_result("non-grounded has handle", "conflict", lambda x: x.update(evidenceSetId=samples["grounded"]["evidenceSetId"]))
    bad_result("half-null release pair", "out-of-scope", lambda x: x.update(corpusEpoch=0))
    bad_result("missing clarification", "no-answer", lambda x: x.update(clarification=None))
    bad_result("unknown clarification field", "no-answer", lambda x: x["clarification"].update(uri="https://example.invalid"))
    bad_result("conflict cannot answer", "conflict", lambda x: x.update(action="answer"))
    bad_result("operational reason cannot decline", "out-of-scope", lambda x: x.update(action="decline"))
    bad_result("language clarification wrong field", "no-answer", lambda x: x.update(reasonCode="LANGUAGE_UNAVAILABLE"))
    bad_result("invalid UUID", "grounded", lambda x: x.update(decisionId="not-a-uuid"))
    bad_result("non-UTC timestamp", "grounded", lambda x: x.update(issuedAt="2026-12-01T16:00:00+08:00"))
    bad_result("invalid calendar date", "grounded", lambda x: x.update(issuedAt="2026-02-30T08:00:00Z"))
    bad_result("more than six evidence", "grounded", lambda x: x.update(evidence=x["evidence"] * 7))
    bad_result("no answer unit", "grounded", lambda x: x["evidence"][0].update(answerUnits=[]))
    bad_result("unknown evidence URI", "grounded", lambda x: x["evidence"][0].update(storageUri="gs://fake/private"))
    bad_result("unknown answer-unit field", "grounded", lambda x: x["evidence"][0]["answerUnits"][0].update(confidence=1))
    bad_result("invalid source hash", "grounded", lambda x: x["evidence"][0].update(sourceHash="bad"))
    bad_result("non-positive document version", "grounded", lambda x: x["evidence"][0].update(documentVersion=0))

    scalar_negative_count = 0
    scalar_negatives = []
    expired = copy.deepcopy(samples["grounded"])
    expired["expiresAt"] = "2026-12-01T08:00:31Z"
    scalar_negatives.append(("more than 30 seconds", expired))
    reverse = copy.deepcopy(samples["grounded"])
    reverse["expiresAt"] = reverse["issuedAt"]
    scalar_negatives.append(("non-positive lifetime", reverse))
    long_text = copy.deepcopy(samples["grounded"])
    unit = copy.deepcopy(long_text["evidence"][0]["answerUnits"][0])
    unit["text"] = "合" * 2001
    unit["contentHash"] = sha(unit["text"])
    long_text["evidence"][0]["answerUnits"] = [copy.deepcopy(unit), copy.deepcopy(unit)]
    scalar_negatives.append(("combined text over 4000", long_text))
    bad_interval = copy.deepcopy(samples["grounded"])
    bad_interval["evidence"][0]["effectiveTo"] = bad_interval["evidence"][0]["effectiveFrom"]
    scalar_negatives.append(("empty effective interval", bad_interval))
    for label, value in scalar_negatives:
        result_validator.validate(value)  # Deliberately cannot be rejected by JSON Schema alone.
        try:
            check_runtime_scalar_relations(value)
        except ValueError:
            scalar_negative_count += 1
        else:
            raise AssertionError(f"scalar runtime check accepted {label}")

    # A future source interval must not fail scalar checks solely because issuance
    # happens earlier. Actual pickup_time applicability is a server-side check.
    future_source = copy.deepcopy(samples["grounded"])
    future_source["evidence"][0].update(effectiveFrom="2026-12-02T00:00:00Z", effectiveTo=None)
    result_validator.validate(future_source)
    check_runtime_scalar_relations(future_source)

    fixture = read("corpus-fixture.synthetic.json")
    suite = read("holdout-cases.synthetic.json")
    assert fixture["synthetic"] is True and fixture["lifecycle"] == "planned"
    assert suite["synthetic"] is True and suite["executionStatus"] == "not_executed_against_rag_runtime"
    docs = {doc["fixtureKey"]: doc for doc in fixture["documents"]}
    partitions = {partition["key"]: partition for partition in fixture["partitions"]}
    assert len(docs) == len(fixture["documents"]) == 5
    assert len(partitions) == 3
    for document in docs.values():
        assert document["partitionKey"] in partitions
        assert sha(document["sourceText"]) == document["sourceHash"]
        assert envelope_hash(document["chunkEnvelope"]) == document["contentHash"]
        envelopes = {
            (item["answer_unit_id"], item["answer_unit_version"]): item
            for item in document["answerUnitEnvelopes"]
        }
        assert len(envelopes) == len(document["answerUnits"])
        for unit in document["answerUnits"]:
            envelope = envelopes[(unit["answerUnitId"], unit["answerUnitVersion"])]
            assert envelope["approved_text"] == unit["text"]
            assert envelope["document_id"] == document["documentId"]
            assert envelope["document_version"] == document["documentVersion"]
            assert envelope["source_chunk_ids"] == [document["chunkId"]]
            assert envelope["locale"] == document["language"]
            assert envelope_hash(envelope) == unit["contentHash"]
    assert docs["pet-v1"]["answerUnits"][0]["answerUnitId"] == docs["pet-v2-future"]["answerUnits"][0]["answerUnitId"]
    assert docs["pet-v1"]["answerUnits"][0]["answerUnitVersion"] == 1
    assert docs["pet-v2-future"]["answerUnits"][0]["answerUnitVersion"] == 2
    for partition in partitions.values():
        for key in partition["versionKeys"]:
            assert docs[key]["partitionKey"] == partition["key"]
    for evidence in samples["grounded"]["evidence"]:
        matches = [doc for doc in docs.values() if all(doc[key] == evidence[key] for key in ("documentId", "documentVersion", "chunkId"))]
        assert len(matches) == 1
        source = matches[0]
        for key, value in evidence.items():
            assert source[key] == value, f"grounded fixture mismatch: {key}"

    assert len(suite["cases"]) == 12
    assert len({case["id"] for case in suite["cases"]}) == 12
    allowed_triples = {(status, reason, action) for status, reason, action, _ in allowed_mappings}
    execution_scenarios = 0
    for case in suite["cases"]:
        proposal_validator.validate(case["proposal"])
        context = case["trustedContextFixture"]
        assert context["partitionKey"] in partitions
        expected = case["expected"]
        if expected["kind"] == "execution_error":
            assert expected["httpStatus"] == 409 and expected["errorFamily"] == "stale"
            assert expected["mustNotIssueNewPlaybackPermit"] and expected["mustNotStartNewAudio"]
            execution_scenarios += 1
        else:
            assert (expected["status"], expected["reasonCode"], expected["action"]) in allowed_triples
            if expected["status"] != "grounded":
                assert expected["expectedVersionKeys"] == []
            else:
                assert expected["expectedVersionKeys"]
            for key in expected["expectedVersionKeys"]:
                assert key in docs and docs[key]["partitionKey"] == context["partitionKey"]
            if "promptKey" in expected:
                assert expected["promptKey"] in fixture["approvedPromptKeys"]
        for key in case.get("forbiddenSourceVersionKeys", []):
            assert key in docs
        for step in case.get("scenario", []):
            if "versionKey" in step:
                assert step["versionKey"] in docs

    print(json.dumps({
        "status": "passed",
        "scope": "planned_contract_and_synthetic_fixture_validation_only",
        "schemas_checked": 2,
        "payload_example_files_passed": 5,
        "unicode_codepoint_500_boundary_passed": True,
        "allowed_status_mappings_passed": len(allowed_mappings),
        "invalid_schema_examples_rejected": negative_count,
        "invalid_scalar_runtime_examples_rejected": scalar_negative_count,
        "future_source_interval_scalar_check_passed": True,
        "synthetic_source_versions_hash_checked": len(docs),
        "synthetic_holdout_specs_checked": len(suite["cases"]),
        "planned_execution_error_scenarios": execution_scenarios,
        "rag_runtime_executed": False,
        "audio_or_playback_executed": False,
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
