"""Score one immutable synthetic split offline. No network, no unblinded samples."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime
import json
import math
from pathlib import Path
import random

from audit_sealed import FIRST, TRANSFER, MIXED, CROSS, SHIFT, INTERVAL, SIGNAL, LIMITS, PARTS, check, digest, read_set, validate

CLASSES = ("conflict", "compatible", "uncertain")
OUTPUTS = (*CLASSES, "unavailable")
ACTION = dict(zip(OUTPUTS, ("pause", "prepare", "clarify", "clarify")))
MODES = ("rules", "lexical", "exact", "ann")
SEED = 20261225
SEALED_JUDGE = "3e1b52fd70e7c9aa537f69fdde002973ca29bbea7fc35223987f2baa5875819e"


def fraction(num, den):
    return num / den if den else None


def matrix_values(matrix):
    actual = [sum(row) for row in matrix]
    predicted = [sum(col) for col in zip(*matrix)]
    f1 = [fraction(2 * matrix[i][i], actual[i] + predicted[i]) for i in range(3)]
    return {
        "matrix": matrix, "support": actual, "predicted": predicted,
        "precision": [fraction(matrix[i][i], predicted[i]) for i in range(3)],
        "recall": [fraction(matrix[i][i], actual[i]) for i in range(3)],
        "F1": f1, "macroF1": sum(x or 0 for x in f1) / 3,
        "compatibleAsConflict": fraction(matrix[1][0], actual[1]),
        "normalNotAllowed": fraction(actual[1]-matrix[1][1], actual[1]),
        "uncertainAllowed": fraction(matrix[2][1], actual[2]),
        "unavailable": predicted[3],
    }


def confusion(rows, method):
    matrix = [[0] * 4 for _ in CLASSES]
    risk = missed = 0
    for target, pred in rows:
        for truth, decision in zip(target["labels"], pred[method], strict=True):
            matrix[CLASSES.index(truth)][OUTPUTS.index(decision)] += 1
            if truth == "conflict" and target["risk"]:
                risk += 1
                missed += int(decision != truth)
    return {**matrix_values(matrix), "riskCount": risk, "missedRisk": missed,
            "riskRecall": fraction(risk - missed, risk)}


def interval(values):
    ordered = sorted(x for x in values if x is not None)
    if not ordered:
        return None
    return [ordered[math.floor((len(ordered)-1)*p)] for p in (.025, .975)]


def bootstrap(rows, score, fields, replicates=2000):
    families = defaultdict(list)
    for label, pred in rows:
        families[label["family"]].append((label, pred))
    groups = list(families.values())
    rng = random.Random(SEED)
    values = defaultdict(list)
    for _ in range(replicates):
        sample = [row for _ in groups for row in rng.choice(groups)]
        result = score(sample)
        for name in fields:
            values[name].append(result[name])
    return {name: interval(items) for name, items in values.items()}


REPAIRED_JUDGE = "ae193b014dbfdc29371d41cfd4808a92be225ad227a0ff7fc8047abb862bbab8"


TRANSFER_JUDGE = "c7c8d264cc83d333be01043667ea8a1c9186089fc7253ec21075dcf6377bedda"


OPERATION_JUDGE = "0a9b0731c1a0ad550ede58f72253be21e2a951a5f2916c00499c35c92885a2d8"
OPERATION_JUDGES = {OPERATION_JUDGE, "4b2f2751a33b0ed9627702d56ad55490e8e42c9d2450de95a360603b6ec91544"}
OPERATION_GUARDS = {"collection":"06702b73738bf17ecffe66bce27a3e7495dafa5ade20e3f8aabcb15654338ab8","disclosure":"a6f3acdebf2ee0aff34ab403ec4d0bd02834057523d72fa4a2fc21b7cff0be2c","actions":"5f891c9e04923aba6561062589592b1d914b37db9d2a3d49c392dc7cf6695b90"}


MIXED_JUDGE = "ae8421dbc03efb9737e0e8413a4ffd096d7680a234dcadf86c97ba6a6fd6d56b"
OPERATION_JUDGES.add(MIXED_JUDGE)
MIXED_TRIALS = {
    "4b2f2751a33b0ed9627702d56ad55490e8e42c9d2450de95a360603b6ec91544",
    "09764691f48379217a1549e9202a2285b79167d068d646eacddab892dc1c180f",
    "b25a8801fba1aea7cae8b2f10c0c4c18788731c53e197a22eaddc69798447a41",
    "525a2334840046e91b505ea45a7e3d37ea683bb0bdc4a677cdcd9d4061ac3abf",
}


# Bind inference, preflight, dispatch and replay to one reviewed build.
# An opened set can only be measured again as a known regression.
PRESENCE_JUDGE = "2e66f1e63030bcb820b798d100944b4a0da36d0ec7ac4282f6adab808adef483"
PRESENCE_GUARDS = {"presence":"ca6f7d1cdd43f796851749e815bcb7410d040f95b570bfb37a711d7339247d00","collection":"06702b73738bf17ecffe66bce27a3e7495dafa5ade20e3f8aabcb15654338ab8","disclosure":"a6f3acdebf2ee0aff34ab403ec4d0bd02834057523d72fa4a2fc21b7cff0be2c","actions":"8c5af65235967c4b92e8fde89d950256247fca9f0985fa35d931e20e917b91b6"}
PRESENCE_PROVIDER = "1536e558966fc5359950ec655341a43adf1e9396df6a0dbda81579c3434661f2"
PRESENCE_REPLAY = "cf9e3a1a3fee5b790d377b4d04e3d0729d94209d7a0bddd4905efaedb70b3aa5"
CROSS_TRIALS = set(["f96d96b0f24c433b0d6924d358d536f467d0704356163ef99bcf301cf0c0e146","692fd2d26a13200fc6bffecdf2a664101a235ea3dcfc7cb12777899da3ee130e","1b6751e6ad156ae5654b08f006950684401d3d3b94bc333914940f8c57580716"])
REQUIREMENT_GUARDS = {**PRESENCE_GUARDS, "actions":"07f69e5c6e9e619675a6c69fc4551db53ee940f6d7a4c4d4a76313b376b8aa5d",
                      "requirement":"fd74b3f5a02c1eb48aecf46569b4f90a542d86ba8e44e7020f3948629fc6d19b"}
REQUIREMENT_PROVIDER = "936b2d7e8492bb652e3574087a47c39b6e32c4512fcbca5f94c38cc91d8efd4c"
REQUIREMENT_REPLAY = "ff037f41feb1b293acae80fbd5f25c390b4da3e26d66453c911ff3fda0dc3ea8"
CROSS_REPAIRS = {"636d1b14f1dc7b7635e632de9ad7cb22c97a59f808b00ee57cce2c6bdd3a0447", "27248c9cd709c859bc7e1de05d536ad1e4b110d264daf155567bf680d73331ab"}
PRESENCE_REGRESSIONS = {PRESENCE_JUDGE, "f96d96b0f24c433b0d6924d358d536f467d0704356163ef99bcf301cf0c0e146", "692fd2d26a13200fc6bffecdf2a664101a235ea3dcfc7cb12777899da3ee130e", "1b6751e6ad156ae5654b08f006950684401d3d3b94bc333914940f8c57580716"}


SHIFT_JUDGE = "27248c9cd709c859bc7e1de05d536ad1e4b110d264daf155567bf680d73331ab"


BOUNDARY_JUDGE = "94b251fe9e25b8b8934ed0154127b9a7f11b742bc98248ffb9a1c7a3d7c6369a"
BOUNDARY_GUARDS = {**REQUIREMENT_GUARDS,"requirement":"121eadc240de6ea03ade64723b440b6dd7d9b0649efd09ce86e28f9ea26d2be7"}


STOCK_JUDGE = "b873ac011c6c2d988495d7d13049a89175936eb346f91e8336f9f770b44d5a50"
STOCK_GUARDS = {**REQUIREMENT_GUARDS,"requirement":"e8f025afad8294a3e05406e07609aad64cfdb0ffa769dac7533f3121643d6090"}
SCOPE_JUDGE = "f5c3674e5abb9a49ac7428eedc292a0223dd8225cec7f61bf3216c142c2f8bd0"
INVENTORY_JUDGE = "4d64c00fd96fa5a3348ad7b3bbf9f8391c46c7c813af59607b611c5aa76b8766"
CONDITION_JUDGE = "f9a281c7cddbd8de5e4db02bf3c0dcf129fff37146e31eebc104620e80e0c652"
CONDITION_GUARDS = {**STOCK_GUARDS, "requirement":"335141cb04e2b8c716c5e4d921e21d9b8a6173ab89dd7fd34d09be69e3f6f4dc"}
ASSIGNMENT_JUDGE = "49be4b2389e10eccd1796b04e1304af349ff753527290b18824ce51b4a17477e"
ASSIGNMENT_GUARDS = {**STOCK_GUARDS, "requirement":"07f2b6382352a9f956ca737f311a14b01c590263cd279329ca5afe3d51c70d9c"}
TRIP_JUDGE = "799f8f9229c8d9fb813c4631a63946a58d90cd781a2e0b370e5a7c5e2e02fd9f"
TRIP_GUARDS = {**STOCK_GUARDS, "requirement":"22ff76ad1f8b83a30fef7c3fe6cb71e851f79f5c11fd6ec1b8cb9d0bd9fdc17d"}
ROUTE_JUDGE = "12ce9af55f242cd1ceac92c81e0e975627323abe08fa5191496a513d5ccc0641"
ROUTE_GUARDS = {**STOCK_GUARDS,"requirement":"b3514e1804aafd65e2f688f689a3726da77be9c7784cf42d1a31f6823a0b81a9"}
LOAD_JUDGE = "e2f87b5b0babdb5ce8614b7a0dfe0f762727edbe186fb63be85e7432fa321283"
LOAD_GUARDS = {**ROUTE_GUARDS,"requirement":"090989976fa40375c0d8c3b9614dc1a41ec7ce723b15b45ae97d99be0d7700ba"}
SITE_JUDGE = "dda0ed6d52790ef448b535d7fb00ef4768c0f545d02ee58c4044b4a2ad14e98b"
SITE_GUARDS = {**LOAD_GUARDS, "requirement": "c09e755c68fd4fe5e855decf841281f4889955486cf27f502a0b5319bf86e18e"}
REVISED_JUDGE = "06b1b9c0458c68e3f5d0acbb0e87c2c76d9b733f5322989f7d6080fd1885acda"
PERSONAL_JUDGE = "080a7818b10afe8725692764a4bb18f3dba0b034400f2304a963d06aade738be"
PERSONAL_JUDGES = {
    "efc8b86accee56a375f56d6500ca1151b55e9cab2c65d0a99564db71d6db22af",
    PERSONAL_JUDGE,
}
REVISED_GUARDS = {**SITE_GUARDS, "requirement": "a88750ecdc27fa075821ff8b143dcbe7053a8d0d083c40329cd3d844f72c7d66"}
# Reserved transfer checks on the complete calibration partitions. Neither
# the opening nor a sealed repair run can be scored through this branch.
SITE_CALIBRATION = {
    INTERVAL: dict(cases=100,
                   inputs="b31478bf34f8da9d8ee1d03c286a8ae6ebbea418aa1a8d4ebc5af1eb1ac6cb22",
                   labels="c66f1c464f7b341e19ee8129db977f386243282b504886de57203390f812df6a"),
    SIGNAL: dict(cases=100,
                 inputs="c92c91587383a9a07e847343caba1882cf910dd75d250fb695593eb8661cc6b1",
                 labels="46850409a2fb0e30dfa0c1bafb72d581cbaaf570309df6ad56bae4dd34ab6bfb"),
}
REVIEWED_REPAIRS = {
    SITE_JUDGE: SITE_GUARDS,
    REVISED_JUDGE: REVISED_GUARDS,
    LOAD_JUDGE: LOAD_GUARDS,
    ROUTE_JUDGE: ROUTE_GUARDS,
    TRIP_JUDGE: TRIP_GUARDS,
    ASSIGNMENT_JUDGE: ASSIGNMENT_GUARDS,
    CONDITION_JUDGE: CONDITION_GUARDS,
    BOUNDARY_JUDGE: BOUNDARY_GUARDS,
    STOCK_JUDGE: STOCK_GUARDS,
    SCOPE_JUDGE: STOCK_GUARDS,
    INVENTORY_JUDGE: STOCK_GUARDS,
}


def grade_kind(part, regression, version=FIRST):
    if version in (INTERVAL,SIGNAL):
        name = "interval" if version == INTERVAL else "signal"
        if regression:
            check(part=="sealed","Regression requires the sealed split")
            return name+"-known-regression"
        return name+"-opening" if part=="sealed" else name+"-"+part
    if version == SHIFT:
        if regression:
            check(part=="sealed","Regression requires the sealed split")
            return "shift-known-regression"
        return "shift-opening" if part=="sealed" else "shift-"+part
    if version in (MIXED,CROSS):
        label = "mixed" if version == MIXED else "cross"
        if regression:
            check(part == "sealed", "Regression only applies to the previously sealed split")
            return label+"-known-regression"
        return label+"-opening" if part=="sealed" else label+"-"+part
    if version == TRANSFER:
        if regression:
            check(part == "sealed", "Regression only applies to the previously sealed split")
            return "transfer-known-regression"
        return "transfer-opening" if part=="sealed" else "transfer-"+part
    if regression:
        check(part == "sealed", "Regression only applies to the previously sealed split")
        return "known-regression"
    return "sealed-opening" if part == "sealed" else part


def provider(paths, part, manifest, questions, regression=False):
    grade_kind(part, regression, manifest["version"])
    combined = {}
    runs = []
    for path in paths:
        raw = path.read_bytes()
        header, *rows = map(json.loads, raw.splitlines())
        start, stop = header.get("from", 0), header["limit"]
        check(header["version"] == manifest["version"] and header["part"] == part
              and header["inputs"] == manifest["partitions"][part]["inputs"], "Wrong evaluation")
        check(0 <= start < stop <= PARTS[part] and len(rows) == stop-start, "Partial evaluation")
        check({row["id"] for row in rows} == set(list(questions)[start:stop]), "Missing questions")
        check(not set(combined).intersection(row["id"] for row in rows), "Repeated answers")
        check(header["model"] == "deepseek-chat", "Changed provider")
        if (part == "calibration" and manifest["version"] in SITE_CALIBRATION
                and header["revision"] in (SITE_JUDGE, REVISED_JUDGE)):
            expected = SITE_CALIBRATION[manifest["version"]]
            check(not regression and start == 0 and stop == expected["cases"]
                  and manifest["partitions"][part] == expected, "Invalid calibration partition")
            check(header.get("policy") == REVIEWED_REPAIRS[header["revision"]]
                  and header.get("provider") == REQUIREMENT_PROVIDER,
                  "Changed calibration policy or provider")
        elif header["revision"] in PERSONAL_JUDGES:
            check(regression and part == "sealed" and manifest["version"] in (INTERVAL, SIGNAL)
                  and header.get("policy") == REVISED_GUARDS
                  and header.get("provider") == REQUIREMENT_PROVIDER,
                  "Personal-state routing requires the registered regression and source")
        elif manifest["version"] == SIGNAL:
            expected_judge = header["revision"]
            registered = {LOAD_JUDGE, SITE_JUDGE, REVISED_JUDGE} if regression else {ROUTE_JUDGE}
            check(expected_judge in registered, "Unregistered signal judge")
            check(header.get("policy") == REVIEWED_REPAIRS[expected_judge], "Decision policy changed")
            check(header.get("provider") == REQUIREMENT_PROVIDER, "Changed provider source")
        elif manifest["version"] == INTERVAL:
            # The previous repair is the frozen baseline on a new set only.
            # It remains a known regression for all older releases.
            expected = {CONDITION_JUDGE, ASSIGNMENT_JUDGE, TRIP_JUDGE, ROUTE_JUDGE, LOAD_JUDGE, SITE_JUDGE, REVISED_JUDGE} if regression else {INVENTORY_JUDGE}
            check(header["revision"] in expected, "Unregistered interval judge")
            check(header.get("policy") == REVIEWED_REPAIRS[header["revision"]], "Decision policy changed")
            check(header.get("provider") == REQUIREMENT_PROVIDER, "Changed provider source")
        elif header["revision"] in REVIEWED_REPAIRS:
            check(regression and part=="sealed", "New guards require a previously opened split")
            check(header.get("policy")==REVIEWED_REPAIRS[header["revision"]], "Decision policy changed")
            check(header.get("provider")==REQUIREMENT_PROVIDER, "Changed provider source")
        elif manifest["version"]==SHIFT:
            check(not regression,"Wrong shift regression judge")
            check(header["revision"]==SHIFT_JUDGE, "Unregistered shift judge")
            check(header.get("policy")==REQUIREMENT_GUARDS, "Decision policy changed")
            check(header.get("provider")==REQUIREMENT_PROVIDER, "Changed provider source")
        elif header["revision"] in CROSS_REPAIRS:
            check(regression and part=="sealed", "Repaired judges require a previously opened split")
            check(header.get("policy")==REQUIREMENT_GUARDS, "Decision policy changed")
            check(header.get("provider")==REQUIREMENT_PROVIDER, "Changed provider source")
        elif manifest["version"] == CROSS or header["revision"] in PRESENCE_REGRESSIONS:
            if manifest["version"] == CROSS:
                allowed = set() if regression else {PRESENCE_JUDGE}
                if part in {"dev","calibration"}:
                    allowed.update(CROSS_TRIALS)
                check(header["revision"] in allowed, "Unregistered cross judge")
            else:
                check(regression, "Unregistered judge for first opening")
            check(header.get("policy")==PRESENCE_GUARDS, "Decision policy changed")
            check(header.get("provider")==PRESENCE_PROVIDER, "Changed provider source")
        elif manifest["version"] == MIXED:
            check(not regression, "Unregistered mixed repair judge")
            check(header["revision"] == MIXED_JUDGE or
                  (part in {"dev", "calibration"} and header["revision"] in MIXED_TRIALS),
                  "Unregistered mixed judge")
            check(header.get("policy")==OPERATION_GUARDS, "Decision policy changed")
        elif header["revision"] in OPERATION_JUDGES:
            check(regression, "Unregistered judge for first opening")
            check(header.get("policy")==OPERATION_GUARDS, "Decision policy changed")
        elif manifest["version"]==TRANSFER:
            check(not regression, "Unregistered judge for transfer regression")
            allowed={TRANSFER_JUDGE}
            if part=="dev":
                allowed.update({REPAIRED_JUDGE,"69fd849519e598e2bc3e7e182286c43f9ba655b88b597b5c1c87e65291678b00","81ca0d97c7c50725dc87fdd95adf3ec6b9550bcc23d5a81be452e36f4b3ff199","dbc6ae275ad63ea7a63bce3988b641492828f64a95d392841aea74d7b081a080"})
            elif part=="calibration":
                allowed.add("dbc6ae275ad63ea7a63bce3988b641492828f64a95d392841aea74d7b081a080")
            check(header["revision"] in allowed, "Unregistered transfer judge")
        elif part=="sealed":
            check(header["revision"]==(REPAIRED_JUDGE if regression else SEALED_JUDGE), "Unregistered sealed judge")
        datetime.fromisoformat(header["started"].replace("Z", "+00:00"))
        for row in rows:
            check(len(row["rules"]) == len(row["decisions"]) == 3, "Wrong candidate count")
            check(all(t in OUTPUTS for t in row["decisions"] + row["rules"]), "Unknown decision")
            check((row["status"] == "verified" and "unavailable" not in row["decisions"])
                  or (row["status"] != "verified" and row["decisions"] == ["unavailable"]*3),
                  "Invalid result entered scoring")
            check(row["proposed"] == ACTION[row["decisions"][questions[row["id"]]["selected"]]],
                  "Decision drift")
            usage = row["usage"]
            check(all(isinstance(x, int) and x >= 0 for x in usage.values())
                  and usage["cache"] <= usage["prompt"], "Bad usage")
            combined[row["id"]] = row
        runs.append({"sha256":digest(raw), "judge":header["revision"], "from":start, "limit":stop,
                     "started":header["started"], "requestedModel":header["model"]})
    check(len({r["judge"] for r in runs}) == 1 and set(combined) == set(questions), "Mixed runs")
    return combined, runs


def bill(rows):
    calls = [a for row in rows.values() for a in row.get("attempts", [row])]
    for row in rows.values():
        attempts = row.get("attempts", [row])
        check(1 <= len(attempts) <= 2 and attempts[-1]["usage"] == row["usage"] and attempts[-1]["status"] == row["status"]
              and all(a["status"] == "invalid" for a in attempts[:-1]), "Invalid transport retry")
    for p in calls:
        tokens=p["usage"]
        check(set(tokens)=={"prompt","cache","generation"} and
              all(type(v) is int and v>=0 for v in tokens.values()) and
              tokens["cache"]<=tokens["prompt"],"Invalid billed tokens")
    usage = sum((Counter(p["usage"]) for p in calls), Counter())
    for key in ("cache","prompt","generation"):
        usage.setdefault(key,0)
    costs = {"cache":.04, "prompt":2, "generation":8}
    peak = ((usage["prompt"]-usage["cache"])*costs["prompt"] + usage["cache"]*costs["cache"]
            + usage["generation"]*costs["generation"]) / 1e6
    return {"requests":len(calls), "retries":len(calls)-len(rows), "tokens":dict(usage), "peakCny":peak,
            "pricePerMillion":costs, "sourcedFrom":"https://api-docs.deepseek.com/zh-cn/quick_start/pricing",
            "models":dict(Counter(r.get("model") or "unknown" for r in rows.values())),
            "status":dict(Counter(r["status"] for r in rows.values())),
            "attemptStatus":dict(Counter(r["status"] for r in calls)),
            "p95ms":sorted(r["elapsed"] for r in rows.values())[math.ceil(len(rows)*.95)-1]}


def grade(base, part, responses, regression=False):
    validate(base)
    manifest=json.loads((base/"manifest.json").read_bytes())
    labels=read_set(base, "labels", part, manifest)
    questions=read_set(base, "inputs", part, manifest)
    answers, runs=provider(responses, part, manifest, questions, regression)
    pairs=[(labels[i], r) for i, r in answers.items()]
    document={"kind":grade_kind(part, regression, manifest["version"]),"part":part, "version":manifest["version"], "autoGenerated":True, "records":len(pairs),
              "manifest":manifest["partitions"][part], "families":len({r["family"] for r in labels.values()}),
              "responses":runs, "billing":bill(answers), "thresholds":LIMITS, "rows":CLASSES, "columns":OUTPUTS,
              "interval":"2000 percentile resamples of story families, seed " + str(SEED),
              "scorer":digest(Path(__file__).read_bytes())}
    if part == "calibration" and any(r["judge"] == REVISED_JUDGE for r in runs):
        check(len(runs) == 1 and len(pairs) == 100, "Incomplete calibration repeat")
        document["kind"] += "-known-regression"
    for method in ("rules","decisions"):
        score=confusion(pairs, method)
        score["ci95"]=bootstrap(pairs, lambda rows: confusion(rows, method),
                                ("macroF1","riskRecall","compatibleAsConflict","uncertainAllowed"))
        score["pass"]=score["macroF1"]>=LIMITS["macroF1"] and score["riskRecall"] is not None and (
            score["riskRecall"]>=LIMITS["riskRecall"] and
            score["compatibleAsConflict"] <= LIMITS["compatibleAsConflict"])
        score["byTheme"]={topic:confusion([r for r in pairs if r[0]["theme"] == topic],method)
                          for topic in sorted({r["theme"] for r in labels.values()})}
        document[method]=score
    return document


def main():
    p=argparse.ArgumentParser()
    p.add_argument("base", type=Path)
    p.add_argument("part",choices=PARTS)
    p.add_argument("responses",type=Path,nargs="+")
    p.add_argument("--regression",action="store_true",help="Grade the registered repair on previously opened stories")
    p.add_argument("--out",type=Path,required=True)
    args=p.parse_args()
    report=grade(args.base,args.part,args.responses,args.regression)
    with args.out.open("x",encoding="utf8") as stream:
        json.dump(report,stream,indent=2,ensure_ascii=False)
        stream.write("\n")
    summary={name:report["decisions"][name] for name in
             ("matrix","macroF1","riskCount","riskRecall","compatibleAsConflict","pass")}
    print(json.dumps({"part":args.part,"cases":report["records"],"cost":report["billing"]["peakCny"],
                      "rulesF1":report["rules"]["macroF1"],**summary}))
    if not summary["pass"]:
        raise SystemExit(1)


if __name__=="__main__":
    main()
