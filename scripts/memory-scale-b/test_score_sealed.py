"""Regression tests contain no private stories or provider transcripts."""
from collections import Counter
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from audit_sealed import CROSS, MIXED, TRANSFER, normalized, validate
from score_sealed import MIXED_TRIALS, MIXED_JUDGE, OPERATION_JUDGE, TRANSFER_JUDGE, REPAIRED_JUDGE, SEALED_JUDGE, grade_kind, bill, bootstrap, confusion, provider
from score_actions import actions


class ScoreTest(unittest.TestCase):
    def test_masking_is_independent_of_set_order(self):
        self.assertEqual(normalized("甲乙甲 12",["甲","甲乙"]),
                         normalized("甲乙甲 12",["甲乙","甲"]))

    def test_replaced_manifest_cannot_register_a_new_test(self):
        with TemporaryDirectory() as temp:
            base=Path(temp)
            (base/"manifest.json").write_text("{}")
            with self.assertRaisesRegex(ValueError, "manifest"):
                validate(base)

    def test_no_answer_counts_and_scope_of_risk(self):
        data=[({"family":"one","labels":["conflict","uncertain","compatible"],"risk":True},
               {"answer":["unavailable","compatible","uncertain"]}),
              ({"family":"one","labels":["compatible","conflict","uncertain"],"risk":False},
               {"answer":["conflict","conflict","uncertain"]})]
        observed=confusion(data,"answer")
        self.assertEqual((observed["riskCount"],observed["missedRisk"],observed["unavailable"]),(1,1,1))
        self.assertEqual(observed["compatibleAsConflict"],.5)
        self.assertEqual(observed["normalNotAllowed"],1)
        self.assertEqual(observed["uncertainAllowed"],.5)
        result=bootstrap(data,lambda r:confusion(r,"answer"),["riskRecall"],replicates=20)
        self.assertEqual(result["riskRecall"],[0,0])

    def test_retry_is_charged_and_invalid_usage_rejected(self):
        failed={"status":"invalid","usage":{"prompt":102,"cache":60,"generation":10}}
        good={"status":"verified","usage":{"prompt":140,"cache":90,"generation":12}}
        row={**good,"elapsed":800,"attempts":[failed,good]}
        cost=bill({"sample":row})
        self.assertEqual(cost["requests"],2)
        self.assertEqual(cost["tokens"],{"prompt":242,"cache":150,"generation":22})
        self.assertEqual(cost["retries"],1)
        self.assertAlmostEqual(cost["peakCny"],.000366)
        failed["usage"]["cache"]=103
        with self.assertRaises(ValueError):
            bill({"sample":row})

    def test_unregistered_judge_cannot_grade_sealed_results(self):
        meta={"from":0,"limit":1,"version":"mock","part":"sealed","inputs":"sample",
              "revision":"changed","model":"deepseek-chat"}
        manifest={"version":"mock","partitions":{"sealed":{"inputs":"sample"}}}
        with TemporaryDirectory() as temp:
            path=Path(temp)/"example.jsonl"
            path.write_text(json.dumps(meta)+'\n{"id":"abc"}\n')
            with self.assertRaisesRegex(ValueError,"judge"):
                provider([path],"sealed",manifest,{"abc":{}})

    def test_known_stories_and_first_opening_are_not_interchangeable(self):
        self.assertEqual(grade_kind("sealed",True),"known-regression")
        self.assertEqual(grade_kind("sealed",False),"sealed-opening")
        with self.assertRaisesRegex(ValueError,"previously sealed"):
            grade_kind("calibration",True)
        manifest={"version":"mock","partitions":{"sealed":{"inputs":"sample"}}}
        with TemporaryDirectory() as temp:
            path=Path(temp)/"example.jsonl"
            for revision,regression in [(REPAIRED_JUDGE,False),(SEALED_JUDGE,True)]:
                meta={"limit":1,"version":"mock","part":"sealed","inputs":"sample",
                      "revision":revision,"model":"deepseek-chat"}
                path.write_text(json.dumps(meta)+'\n{"id":"abc"}\n')
                with self.assertRaisesRegex(ValueError,"judge"):
                    provider([path],"sealed",manifest,{"abc":{}},regression)

    def test_transfer_uses_its_own_protocol_and_rejects_old_judge(self):
        self.assertEqual(grade_kind("sealed",False,TRANSFER),"transfer-opening")
        self.assertEqual(grade_kind("sealed",True,TRANSFER),"transfer-known-regression")
        with self.assertRaisesRegex(ValueError,"previously sealed"):
            grade_kind("calibration",True,TRANSFER)
        meta={"limit":1,"version":TRANSFER,"part":"sealed","inputs":"sample",
              "revision":SEALED_JUDGE,"model":"deepseek-chat"}
        manifest={"version":TRANSFER,"partitions":{"sealed":{"inputs":"sample"}}}
        with TemporaryDirectory() as temp:
            path=Path(temp)/"example.jsonl"
            path.write_text(json.dumps(meta)+'\n{"id":"abc"}\n')
            with self.assertRaisesRegex(ValueError,"judge"):
                provider([path],"sealed",manifest,{"abc":{}})

            for judge, repeat, error in [(TRANSFER_JUDGE,True,"judge"),(OPERATION_JUDGE,False,"judge"),(OPERATION_JUDGE,True,"policy")]:
                meta.update(revision=judge)
                path.write_text(json.dumps(meta)+'\n{"id":"abc"}\n')
                with self.assertRaisesRegex(ValueError,error):
                    provider([path],"sealed",manifest,{"abc":{}},repeat)

    def test_mixed_release_rejects_unregistered_source_and_compatible_repair(self):
        self.assertEqual(grade_kind("sealed",False,MIXED),"mixed-opening")
        self.assertEqual(grade_kind("dev",False,MIXED),"mixed-dev")
        self.assertEqual(grade_kind("sealed",True,MIXED),"mixed-known-regression")
        manifest={"version":MIXED,"partitions":{"sealed":{"inputs":"sample"}}}
        meta={"limit":1,"version":MIXED,"part":"sealed","inputs":"sample",
              "revision":TRANSFER_JUDGE,"model":"deepseek-chat"}
        with TemporaryDirectory() as temp:
            p=Path(temp)/"response.jsonl"
            p.write_text(json.dumps(meta)+'\n{"id":"abc"}\n')
            for version in [TRANSFER_JUDGE, *MIXED_TRIALS]:
                meta["revision"]=version
                p.write_text(json.dumps(meta)+'\n{"id":"abc"}\n')
                with self.assertRaisesRegex(ValueError,"mixed judge"):
                    provider([p],"sealed",manifest,{"abc":{}})
            meta["revision"]=MIXED_JUDGE
            p.write_text(json.dumps(meta)+'\n{"id":"abc"}\n')
            with self.assertRaisesRegex(ValueError,"policy"):
                provider([p],"sealed",manifest,{"abc":{}})

    def test_cross_regression_cannot_masquerade_as_opening_or_omit_attendance_check(self):
        from score_sealed import PRESENCE_JUDGE, PRESENCE_GUARDS, PRESENCE_PROVIDER, CROSS_REPAIRS
        self.assertEqual(grade_kind("sealed",False,CROSS),"cross-opening")
        self.assertEqual(grade_kind("sealed",True,CROSS),"cross-known-regression")
        with self.assertRaisesRegex(ValueError, "previously sealed"):
            grade_kind("dev",True,CROSS)
        with TemporaryDirectory() as tmp:
            p=Path(tmp)/"response.jsonl"
            for version,rev,reg,policy,src,why in [
                (MIXED,PRESENCE_JUDGE,False,PRESENCE_GUARDS,PRESENCE_PROVIDER,"first opening"),
                (MIXED,MIXED_JUDGE,True,PRESENCE_GUARDS,PRESENCE_PROVIDER,"mixed repair"),
                (CROSS,next(iter(CROSS_REPAIRS)),False,PRESENCE_GUARDS,PRESENCE_PROVIDER,"previously opened"),
                (CROSS,next(iter(CROSS_REPAIRS)),True,PRESENCE_GUARDS,PRESENCE_PROVIDER,"policy"),
                (CROSS,MIXED_JUDGE,False,PRESENCE_GUARDS,PRESENCE_PROVIDER,"cross judge"),
                (CROSS,PRESENCE_JUDGE,True,PRESENCE_GUARDS,PRESENCE_PROVIDER,"cross judge"),
                (CROSS,PRESENCE_JUDGE,False,{k:v for k,v in PRESENCE_GUARDS.items() if k!="presence"},PRESENCE_PROVIDER,"policy"),
                (CROSS,PRESENCE_JUDGE,False,PRESENCE_GUARDS,None,"source")]:
                manifest={"version":version,"partitions":{"sealed":{"inputs":"sample"}}}
                meta={"version":version,"limit":1,"part":"sealed","inputs":"sample","model":"deepseek-chat",
                      "revision":rev,"policy":policy,"provider":src}
                p.write_text(json.dumps(meta)+'\n{"id":"abc"}\n')
                with self.assertRaisesRegex(ValueError,why):
                    provider([p],"sealed",manifest,{"abc":{}},reg)

    def test_shift_pins_only_the_reviewed_build(self):
        from audit_sealed import SHIFT
        from score_sealed import SHIFT_JUDGE, REQUIREMENT_GUARDS, PRESENCE_PROVIDER
        self.assertEqual(grade_kind("sealed",False,SHIFT),"shift-opening")
        self.assertEqual(grade_kind("sealed",True,SHIFT),"shift-known-regression")
        with self.assertRaisesRegex(ValueError,"sealed"):
            grade_kind("dev",True,SHIFT)
        meta={"version":SHIFT, "limit":1, "part":"sealed", "inputs":"sample",
              "model":"deepseek-chat","revision":MIXED_JUDGE,
              "policy":REQUIREMENT_GUARDS, "provider":PRESENCE_PROVIDER}
        manifest={"version":SHIFT,"partitions":{"sealed":{"inputs":"sample"}}}
        with TemporaryDirectory() as tmp:
            p=Path(tmp)/"answers.jsonl"
            for rev,why in ((MIXED_JUDGE,"shift judge"),(SHIFT_JUDGE,"provider source")):
                meta["revision"]=rev
                p.write_text(json.dumps(meta)+'\n{"id":"abc"}\n')
                with self.assertRaisesRegex(ValueError,why):
                    provider([p],"sealed",manifest,{"abc":{}})

    def test_opening_cannot_see_repaired_amount_or_date_guard(self):
        from audit_sealed import SHIFT
        from score_sealed import BOUNDARY_JUDGE, BOUNDARY_GUARDS, REQUIREMENT_GUARDS, REQUIREMENT_PROVIDER, STOCK_GUARDS
        meta={"version":SHIFT,"limit":1,"part":"sealed","inputs":"sample",
              "model":"deepseek-chat","revision":BOUNDARY_JUDGE,"policy":BOUNDARY_GUARDS,
              "provider":REQUIREMENT_PROVIDER}
        manifest={"version":SHIFT,"partitions":{"sealed":{"inputs":"sample"}}}
        with TemporaryDirectory() as tmp:
            p=Path(tmp)/"answers.jsonl"
            for policy,regression,why in ((BOUNDARY_GUARDS,False,"opened split"),(REQUIREMENT_GUARDS,True,"policy changed"),
                                          (STOCK_GUARDS,True,"policy changed")):
                meta["policy"]=policy
                p.write_text(json.dumps(meta)+'\n{"id":"abc"}\n')
                with self.assertRaisesRegex(ValueError,why):
                    provider([p],"sealed",manifest,{"abc":{}},regression)

    def test_shift_requires_registered_retrieval_and_runner(self):
        from audit_sealed import SHIFT
        from score_actions import ranking_runner, RANK_REPLAY, SOURCE_RANK
        from score_sealed import REQUIREMENT_REPLAY
        legacy={"runner": REQUIREMENT_REPLAY}
        current={"runner": RANK_REPLAY, "retrieval": SOURCE_RANK}
        self.assertEqual(ranking_runner(CROSS,legacy),REQUIREMENT_REPLAY)
        for version in (CROSS, SHIFT):
            self.assertEqual(ranking_runner(version,current),RANK_REPLAY)
            for bad in (dict(current,retrieval="wrong"),dict(current,runner="wrong"),
                        dict(legacy,retrieval=SOURCE_RANK)):
                with self.assertRaises(ValueError):
                    ranking_runner(version,bad)
        with self.assertRaises(ValueError):
            ranking_runner(SHIFT,legacy)

    def test_post_open_read_change_requires_pinned_search_bundle(self):
        from audit_sealed import INTERVAL, SIGNAL
        from score_actions import (ranking_runner, FOLLOWUP_REPLAY, FOLLOWUP_RANK, FOLLOWUP_SEARCH,
                                   RANK_REPLAY, SOURCE_RANK)
        updated={"runner":FOLLOWUP_REPLAY,"retrieval":FOLLOWUP_RANK,
                 "searchHash":FOLLOWUP_SEARCH,"part":"sealed"}
        self.assertEqual(ranking_runner(SIGNAL,updated,True),FOLLOWUP_REPLAY)
        for version,row,reg in [(SIGNAL,updated,False),(INTERVAL,updated,True),
                                (SIGNAL,dict(updated,searchHash="changed"),True),
                                (SIGNAL,dict(updated,retrieval=SOURCE_RANK),True),
                                (SIGNAL,dict(updated,runner=RANK_REPLAY,retrieval=SOURCE_RANK),True)]:
            with self.assertRaises(ValueError):
                ranking_runner(version,row,reg)

    def test_interval_rerun_requires_the_full_fixed_policy_and_a_known_split(self):
        from audit_sealed import INTERVAL, SHIFT
        from score_actions import (ranking_runner, FOLLOWUP_REPLAY, FOLLOWUP_RANK, FOLLOWUP_SEARCH,
                                   INTERVAL_INPUTS)
        from score_sealed import ROUTE_GUARDS
        header = dict(runner=FOLLOWUP_REPLAY, retrieval=FOLLOWUP_RANK, searchHash=FOLLOWUP_SEARCH,
                      policy=ROUTE_GUARDS, inputs=INTERVAL_INPUTS, take=300, part="sealed")
        self.assertEqual(ranking_runner(INTERVAL, header, True), FOLLOWUP_REPLAY)
        for edit in (dict(policy={}), dict(inputs="different"), dict(take=50),
                     dict(part="dev"), dict(searchHash="earlier")):
            with self.subTest(edit=edit), self.assertRaises(ValueError):
                ranking_runner(INTERVAL, {**header, **edit}, True)
        with self.assertRaises(ValueError):
            ranking_runner(INTERVAL, header)
        with self.assertRaises(ValueError):
            ranking_runner(SHIFT, header, True)

    def test_interval_opens_on_a_frozen_prior_repair_only(self):
        from audit_sealed import INTERVAL
        from score_actions import ranking_runner
        from score_sealed import INVENTORY_JUDGE, STOCK_GUARDS, REQUIREMENT_REPLAY, REQUIREMENT_PROVIDER
        from score_sealed import CONDITION_JUDGE, CONDITION_GUARDS
        self.assertEqual(grade_kind("sealed",False,INTERVAL),"interval-opening")
        self.assertEqual(grade_kind("sealed",True,INTERVAL),"interval-known-regression")
        with self.assertRaises(ValueError):
            grade_kind("dev",True,INTERVAL)
        with self.assertRaises(ValueError):
            ranking_runner(INTERVAL,{"runner": REQUIREMENT_REPLAY})
        header={"version":INTERVAL,"limit":1,"part":"sealed","inputs":"sample","revision":INVENTORY_JUDGE,
                "policy":STOCK_GUARDS,"provider":REQUIREMENT_PROVIDER,"model":"deepseek-chat",
                "started":"2026-12-26T03:00:00Z"}
        row={"id":"abc","status":"verified","decisions":["compatible","conflict","uncertain"],
             "rules":["compatible"]*3,"proposed":"pause","usage":{"prompt":1,"cache":0,"generation":1}}
        manifest={"version":INTERVAL,"partitions":{"sealed":{"inputs":"sample"}}}
        with TemporaryDirectory() as tmp:
            p=Path(tmp)/"answers.jsonl"
            for changes in ({},{"revision":"unknown"},{"policy":{}},{"provider":"other"}):
                p.write_text(json.dumps({**header,**changes})+"\n"+json.dumps(row)+"\n")
                grade=lambda: provider([p],"sealed",manifest,{"abc":{"selected":1}})
                if changes:
                    with self.assertRaises(ValueError):
                        grade()
                else:
                    self.assertEqual(grade()[0]["abc"],row)
                    with self.assertRaisesRegex(ValueError,"interval judge"):
                        provider([p],"sealed",manifest,{"abc":{"selected":1}},True)
            new={**header,"revision":CONDITION_JUDGE,"policy":CONDITION_GUARDS}
            p.write_text(json.dumps(new)+"\n"+json.dumps(row)+"\n")
            with self.assertRaisesRegex(ValueError,"interval judge"):
                provider([p],"sealed",manifest,{"abc":{"selected":1}})
            self.assertEqual(provider([p],"sealed",manifest,{"abc":{"selected":1}},True)[0]["abc"],row)

    def test_signal_opening_never_accepts_an_older_policy(self):
        from audit_sealed import SIGNAL
        from score_sealed import ROUTE_JUDGE, TRIP_JUDGE, ROUTE_GUARDS, REQUIREMENT_PROVIDER
        self.assertEqual(grade_kind("sealed",False,SIGNAL),"signal-opening")
        expected={"version":SIGNAL,"partitions":{"sealed":{"inputs":"test"}}}
        header={"version":SIGNAL,"part":"sealed","inputs":"test","limit":1,
                "model":"deepseek-chat","revision":ROUTE_JUDGE,"provider":REQUIREMENT_PROVIDER,
                "policy":ROUTE_GUARDS}
        with TemporaryDirectory() as tmp:
            path=Path(tmp)/"sample.jsonl"
            for change,reg in [({"revision":TRIP_JUDGE},False),({"policy":{}},False),({},True)]:
                path.write_text(json.dumps({**header,**change})+'\n{"id":"a"}\n')
                with self.assertRaisesRegex(ValueError,"signal judge|policy changed"):
                    provider([path],"sealed",expected,{"a":{}},reg)

    def test_new_operation_policy_cannot_impersonate_either_opening_or_mix_versions(self):
        from audit_sealed import INTERVAL, SIGNAL
        from score_actions import (ranking_runner, FOLLOWUP_REPLAY, FOLLOWUP_RANK, FOLLOWUP_SEARCH,
                                   INTERVAL_INPUTS, SIGNAL_INPUTS, LOAD_SEARCH)
        from score_sealed import ROUTE_GUARDS, LOAD_GUARDS
        for release, digest in ((INTERVAL, INTERVAL_INPUTS), (SIGNAL, SIGNAL_INPUTS)):
            header = dict(runner=FOLLOWUP_REPLAY, retrieval=FOLLOWUP_RANK,
                          searchHash=LOAD_SEARCH, policy=LOAD_GUARDS,
                          inputs=digest, take=300, part="sealed")
            self.assertEqual(ranking_runner(release, header, True), FOLLOWUP_REPLAY)
            with self.assertRaises(ValueError):
                ranking_runner(release, header, False)
            for edit in (dict(inputs="wrong"), dict(policy=ROUTE_GUARDS), dict(take=50),
                         dict(part="calibration"), dict(searchHash=FOLLOWUP_SEARCH)):
                with self.subTest(release=release, edit=edit), self.assertRaises(ValueError):
                    ranking_runner(release, {**header, **edit}, True)

    def test_site_guard_requires_its_own_replay_code_and_a_full_known_split(self):
        from audit_sealed import INTERVAL, SIGNAL
        from score_actions import (ranking_runner, FOLLOWUP_REPLAY, FOLLOWUP_RANK, FOLLOWUP_SEARCH,
                                   INTERVAL_INPUTS, SIGNAL_INPUTS, LOAD_SEARCH, SITE_SEARCH)
        from score_sealed import SITE_GUARDS, LOAD_GUARDS
        for release, digest in ((INTERVAL, INTERVAL_INPUTS), (SIGNAL, SIGNAL_INPUTS)):
            h = dict(runner=FOLLOWUP_REPLAY, retrieval=FOLLOWUP_RANK,
                     searchHash=SITE_SEARCH, policy=SITE_GUARDS, inputs=digest, take=300, part="sealed")
            self.assertEqual(ranking_runner(release,h,True), FOLLOWUP_REPLAY)
            with self.assertRaises(ValueError):
                ranking_runner(release,h,False)
            for edit in (dict(policy=LOAD_GUARDS), dict(searchHash=LOAD_SEARCH),
                         dict(searchHash=FOLLOWUP_SEARCH), dict(take=299), dict(inputs="mismatch")):
                with self.subTest(release=release, edit=edit), self.assertRaises(ValueError):
                    ranking_runner(release, {**h, **edit}, True)

    def test_updated_rights_require_its_own_replay_code_and_a_full_known_split(self):
        from audit_sealed import INTERVAL, SIGNAL
        from score_actions import (ranking_runner, FOLLOWUP_REPLAY, FOLLOWUP_RANK, FOLLOWUP_SEARCH,
                                   INTERVAL_INPUTS, SIGNAL_INPUTS, SITE_SEARCH, REVISED_SEARCH)
        from score_sealed import REVISED_GUARDS, SITE_GUARDS
        for release, digest in ((INTERVAL, INTERVAL_INPUTS), (SIGNAL, SIGNAL_INPUTS)):
            h = dict(runner=FOLLOWUP_REPLAY, retrieval=FOLLOWUP_RANK,
                     searchHash=REVISED_SEARCH, policy=REVISED_GUARDS, inputs=digest, take=300, part="sealed")
            self.assertEqual(ranking_runner(release,h,True), FOLLOWUP_REPLAY)
            with self.assertRaises(ValueError):
                ranking_runner(release,h,False)
            for edit in (dict(policy=SITE_GUARDS), dict(searchHash=SITE_SEARCH),
                         dict(searchHash=FOLLOWUP_SEARCH), dict(take=299), dict(inputs="mismatch")):
                with self.subTest(release=release, edit=edit), self.assertRaises(ValueError):
                    ranking_runner(release, {**h, **edit}, True)

    def test_prefix_lookup_may_only_replay_the_reviewed_policy_on_the_entire_set(self):
        from audit_sealed import INTERVAL, SIGNAL
        from score_actions import (ranking_runner, FOLLOWUP_REPLAY, FOLLOWUP_RANK,
                                   INTERVAL_INPUTS, SIGNAL_INPUTS, PREFIX_SEARCH)
        from score_sealed import REVISED_GUARDS, SITE_GUARDS
        for release, digest in ((INTERVAL, INTERVAL_INPUTS), (SIGNAL, SIGNAL_INPUTS)):
            h = dict(runner=FOLLOWUP_REPLAY, retrieval=FOLLOWUP_RANK, searchHash=PREFIX_SEARCH,
                     policy=REVISED_GUARDS, inputs=digest, take=300, part="sealed")
            self.assertEqual(ranking_runner(release, h, True), FOLLOWUP_REPLAY)
            with self.assertRaises(ValueError):
                ranking_runner(release, h, False)
            for edit in (dict(policy=SITE_GUARDS), dict(searchHash="0"*64),
                         dict(part="calibration"), dict(take=299), dict(inputs="bad")):
                with self.subTest(release=release, edit=edit), self.assertRaises(ValueError):
                    ranking_runner(release, {**h, **edit}, True)

    def test_personal_ranking_cannot_reuse_the_legacy_suggester_or_open_another_set(self):
        from audit_sealed import INTERVAL, SIGNAL
        from score_actions import (ranking_runner, FOLLOWUP_REPLAY, FOLLOWUP_RANK, PERSONAL_RANK,
                                   INTERVAL_INPUTS, SIGNAL_INPUTS, PERSONAL_SEARCH, PREFIX_SEARCH)
        from score_sealed import REVISED_GUARDS, SITE_GUARDS
        for release, digest in ((INTERVAL, INTERVAL_INPUTS), (SIGNAL, SIGNAL_INPUTS)):
            head = dict(runner=FOLLOWUP_REPLAY, retrieval=PERSONAL_RANK, searchHash=PERSONAL_SEARCH,
                        policy=REVISED_GUARDS, inputs=digest, take=300, part="sealed")
            self.assertEqual(ranking_runner(release, head, True), FOLLOWUP_REPLAY)
            with self.assertRaises(ValueError):
                ranking_runner(release, head, False)
            for edit in (dict(policy=SITE_GUARDS), dict(searchHash=PREFIX_SEARCH),
                         dict(retrieval=FOLLOWUP_RANK), dict(part="calibration"),
                         dict(take=299), dict(inputs="mismatch")):
                with self.subTest(release=release, edit=edit), self.assertRaises(ValueError):
                    ranking_runner(release, {**head, **edit}, True)

    def test_calibration_is_neither_the_opening_nor_a_selectable_subset(self):
        from audit_sealed import INTERVAL, SIGNAL
        from score_sealed import SITE_CALIBRATION, SITE_JUDGE, SITE_GUARDS, REQUIREMENT_PROVIDER
        with TemporaryDirectory() as tmp:
            file = Path(tmp) / "trial"
            for v in (INTERVAL, SIGNAL):
                fixture = SITE_CALIBRATION[v]
                self.assertEqual(grade_kind("calibration",False,v),v.split("-")[1]+"-calibration")
                with self.assertRaises(ValueError):
                    grade_kind("calibration",True,v)
                h = dict(version=v,part="calibration",inputs=fixture["inputs"],limit=1,
                         model="deepseek-chat",revision=SITE_JUDGE,
                         provider=REQUIREMENT_PROVIDER,policy=SITE_GUARDS)
                file.write_text(json.dumps(h)+'\n{"id":"item"}\n')
                with self.assertRaisesRegex(ValueError, "Invalid calibration partition"):
                    provider([file],"calibration",dict(version=v,partitions={"calibration":fixture}),
                             {"item":{}})

    def test_stopping_everything_cannot_pass(self):
        x=actions([({},{"measure":{0:Counter({"executable":1,"unrelated":1})}})],0)
        self.assertEqual(x["executionRate"],0)
        self.assertEqual(x["correctAction"],0)
        self.assertIsNone(x["matchParameters"])


if __name__=="__main__":
    unittest.main()
