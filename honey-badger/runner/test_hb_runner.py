r"""Unit tests for hb_runner.py pure logic (gate counting, scope, secret scrub, key parsing, guard state).

Stdlib only, CPU only, no network, no aider/ollama, never touches the live runner, C:\HB\runner.key or
C:\HB\jobs (temp dirs + monkeypatched paths). Run:
    python -I fus76\test_hb_runner.py            # tests the live hb_runner.py next to this file
    set HB_RUNNER_UNDER_TEST=<path>  (optional)   # test a candidate copy instead, e.g. proposed\hb_runner.py

Tests marked KNOWN DEFECT are expectedFailure against the live file (documenting a real bug without making
the suite red); against a candidate that fixes them they report "unexpected success" -> drop the marker.
"""
import importlib.util, json, os, sys, tempfile, time, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
TARGET = os.environ.get("HB_RUNNER_UNDER_TEST") or os.path.join(HERE, "hb_runner.py")
FIXED = os.environ.get("HB_RUNNER_EXPECT_FIXED") == "1"   # set when testing a candidate that fixes the defects

spec = importlib.util.spec_from_file_location("hb_runner_ut", TARGET)
hb = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hb)          # import only: main() is not called, so no bind / lock / worker


def _w(path, text, enc=None):
    with open(path, "w", encoding=enc) as f:
        f.write(text)


def known_defect(f):
    return f if FIXED else unittest.expectedFailure(f)


class ParseCounts(unittest.TestCase):
    def test_unittest_ok(self):
        self.assertEqual(hb.parse_counts("....\nRan 4 tests in 0.1s\n\nOK\n"), {"pass": 4, "fail": 0, "run": 4})

    def test_unittest_failed(self):
        out = "Ran 5 tests in 0.2s\n\nFAILED (failures=1, errors=1)\n"
        self.assertEqual(hb.parse_counts(out), {"pass": 3, "fail": 2, "run": 5})

    def test_unittest_zero_run_is_not_a_pass(self):
        c = hb.parse_counts("\nRan 0 tests in 0.000s\n\nOK\n")
        self.assertEqual(c["run"], 0)

    def test_pytest_mixed(self):
        self.assertEqual(hb.parse_counts("1 failed, 274 passed in 9.1s"), {"pass": 274, "fail": 1, "run": 275})

    def test_pytest_all_pass(self):
        self.assertEqual(hb.parse_counts("===== 12 passed in 0.5s ====="), {"pass": 12, "fail": 0, "run": 12})

    @known_defect
    def test_pytest_errors_count_as_failures(self):
        # collection/fixture errors must fail the gate; today "5 passed, 2 errors" reads as fail 0 -> DONE
        c = hb.parse_counts("===== 5 passed, 2 errors in 1.2s =====")
        self.assertGreater(c["fail"], 0)

    def test_node_tap(self):
        out = "# tests 3\n# suites 0\n# pass 2\n# fail 1\n# cancelled 0\n"
        self.assertEqual(hb.parse_counts(out), {"pass": 2, "fail": 1, "run": 3})

    def test_node_spec_mojibake_prefix(self):
        out = "\u00e2\u201e\u00b9 tests 2\n\u00e2\u201e\u00b9 pass 2\n\u00e2\u201e\u00b9 fail 0\n"
        self.assertEqual(hb.parse_counts(out), {"pass": 2, "fail": 0, "run": 2})

    def test_node_zero_files(self):
        self.assertEqual(hb.parse_counts("# tests 0\n# pass 0\n# fail 0\n")["run"], 0)

    def test_unparseable(self):
        self.assertEqual(hb.parse_counts("boom"), {"pass": None, "fail": None, "run": None})
        self.assertEqual(hb.parse_counts(None)["run"], None)


class Scope(unittest.TestCase):
    def test_out_of_scope_wins(self):
        self.assertFalse(hb.in_scope("tests/a.py", ["**", "tests/*"], ["tests/*"]))

    def test_in_scope_glob(self):
        self.assertTrue(hb.in_scope("lib/engine/turn.mjs", ["lib/engine/*.mjs"], []))
        self.assertFalse(hb.in_scope("lib/other.mjs", ["lib/engine/*.mjs"], []))

    def test_fnmatch_star_crosses_slash(self):
        # documents fnmatch semantics: '*' matches '/', so 'lib/*' covers nested paths too
        self.assertTrue(hb.in_scope("lib/a/b/c.mjs", ["lib/*"], []))

    @known_defect
    def test_string_scope_is_one_glob(self):
        # a JOB with "files": "lib/*.mjs" (string, not list) is iterated per character today
        self.assertFalse(hb.in_scope("x", "lib/*.mjs", []))


class ScrubSecrets(unittest.TestCase):
    def _tree(self, root, rels):
        for r in rels:
            p = os.path.join(root, *r.split("/"))
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p, "w") as f:
                f.write("x")

    def test_removes_secret_shaped_keeps_code(self):
        with tempfile.TemporaryDirectory() as t:
            root = os.path.join(t, "work")
            self._tree(root, ["app.py", ".env", "conf/prod.env", "k/server.pem", "k/id_rsa.pub", "README.md"])
            removed = sorted(hb.scrub_secrets(root))
            self.assertEqual(removed, [".env", "conf/prod.env", "k/id_rsa.pub", "k/server.pem"])
            self.assertTrue(os.path.exists(os.path.join(root, "app.py")))

    def test_skips_dot_git(self):
        with tempfile.TemporaryDirectory() as t:
            root = os.path.join(t, "work")
            self._tree(root, [".git/hooks/x.key", "a.py"])
            self.assertEqual(hb.scrub_secrets(root), [])

    @known_defect
    def test_job_dir_name_does_not_wipe_worktree(self):
        # the regex runs on the ABSOLUTE path, so a job id containing 'token'/'secret'/'credential'
        # (e.g. hb-FUS-200-token-refresh) deletes EVERY file in the worktree
        with tempfile.TemporaryDirectory() as t:
            root = os.path.join(t, "hb-FUS-200-token-refresh", "work")
            self._tree(root, ["app.py", "lib/util.py"])
            self.assertEqual(hb.scrub_secrets(root), [])

    @known_defect
    def test_source_named_like_token_kept(self):
        # ordinary code such as tokenizer.py / tokens/lexer.py is deleted today
        with tempfile.TemporaryDirectory() as t:
            root = os.path.join(t, "work")
            self._tree(root, ["src/tokenizer.py", "tokens/lexer.py"])
            self.assertEqual(hb.scrub_secrets(root), [])


class KeyAndGuard(unittest.TestCase):
    def setUp(self):
        self.t = tempfile.TemporaryDirectory()
        self._kf, self._gs = hb.KEY_FILE, hb.GUARD_STATE
        hb.KEY_FILE = os.path.join(self.t.name, "runner.key")
        hb.GUARD_STATE = os.path.join(self.t.name, "guard-state.json")

    def tearDown(self):
        hb.KEY_FILE, hb.GUARD_STATE = self._kf, self._gs
        self.t.cleanup()

    def test_key_forms(self):
        self.assertIsNone(hb._key())                                    # missing file
        _w(hb.KEY_FILE, 'HB_RUNNER_KEY="abc"\n'); self.assertEqual(hb._key(), "abc")
        _w(hb.KEY_FILE, "bare-value\n"); self.assertEqual(hb._key(), "bare-value")
        _w(hb.KEY_FILE, "   \n"); self.assertIsNone(hb._key())

    def test_guard_fresh_stale_missing(self):
        self.assertIsNone(hb.guard_state())
        _w(hb.GUARD_STATE, json.dumps({"gaming": True, "remote_block": False}), "utf-8-sig")
        self.assertEqual(hb.guard_state()["gaming"], True)               # BOM tolerated (PowerShell writes one)
        old = time.time() - 120
        os.utime(hb.GUARD_STATE, (old, old))
        self.assertIsNone(hb.guard_state())                             # stale -> fallback path

    def test_guard_corrupt_is_none(self):
        _w(hb.GUARD_STATE, "{not json")
        self.assertIsNone(hb.guard_state())


class Choices(unittest.TestCase):
    def setUp(self):
        self._m, self._t = hb.installed_models, hb.ready_tools
        hb.installed_models = lambda: ["qwen3-coder:30b", "gpt-oss:20b", "not-listed:1b"]
        hb.ready_tools = lambda: {"aider": True, "hermes": False}

    def tearDown(self):
        hb.installed_models, hb.ready_tools = self._m, self._t

    def test_a_job_that_names_none_is_never_held_up(self):
        hb.installed_models = lambda: None
        hb.ready_tools = lambda: {}
        self.assertIsNone(hb.choice_problem({"goal": "x"}))

    def test_listed_and_there(self):
        self.assertIsNone(hb.choice_problem({"model": "gpt-oss:20b", "tool": "aider"}))

    def test_refusals(self):
        self.assertIn("not on the list", hb.choice_problem({"model": "not-listed:1b"}))      # installed, not listed
        self.assertIn("not installed", hb.choice_problem({"model": "qwen3:14b"}))            # listed, not installed
        self.assertIn("not on the list", hb.choice_problem({"tool": "bash"}))
        self.assertIn("not ready", hb.choice_problem({"tool": "hermes"}))
        self.assertIn("not on the list", hb.choice_problem({"model": ""}))
        hb.installed_models = lambda: None
        self.assertIn("not installed", hb.choice_problem({"model": "gpt-oss:20b"}))          # can't tell: no


class HandedBack(unittest.TestCase):
    def test_only_plain_files_inside_the_copy(self):
        for good in ("a.mjs", "lib/b c.mjs", ".github/x.yml", ".gitignore", "lib/console.mjs"):
            self.assertTrue(hb.safe_name(good), good)
        for bad in ("/etc/x", "../x", "a/../../x", "a//b", "./a", ".git/hooks/x", "lib/.GIT/config", "git~1/config", "C:x", "a\\b", "a.txt:s",
                    "nul", "lib/CON.txt", "x.", ".git ", "a\x00b"):
            self.assertFalse(hb.safe_name(bad), bad)


class Misc(unittest.TestCase):
    def test_get_aliases(self):
        self.assertEqual(hb._get({"bundle_url": "u"}, "source", "bundle_url"), "u")
        self.assertEqual(hb._get({}, "x", default=7), 7)
        self.assertEqual(hb._get({"x": 0}, "x", default=7), 0)          # falsy-but-set is kept

    def test_clean_env_has_no_cloud_keys(self):
        os.environ["ANTHROPIC_API_KEY"] = "should-not-leak"
        try:
            env = hb.clean_env()
        finally:
            del os.environ["ANTHROPIC_API_KEY"]
        self.assertNotIn("ANTHROPIC_API_KEY", env)
        self.assertEqual(env["OLLAMA_API_BASE"], hb.OLLAMA)
        self.assertTrue(all("KEY" not in k and "TOKEN" not in k for k in env))


if __name__ == "__main__":
    print(f"testing {TARGET}  (expect_fixed={FIXED})")
    unittest.main(verbosity=2)
