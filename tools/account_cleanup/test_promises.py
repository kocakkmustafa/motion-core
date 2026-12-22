"""O2-054: the texts about deleting unapproved accounts say what really happens.

    python3 -I -m unittest discover -s tools/account_cleanup -p 'test_*.py' -v
"""
from __future__ import annotations

import json
import re
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
REGISTER = json.loads((HERE / "promises.v1.json").read_text())
MIGRATIONS = ROOT / "supabase" / "migrations"


def problems(register: dict, read) -> list[str]:
    """What is wrong. `read(path)` gives the text of a file."""
    found = []
    for place in register["places"]:
        name, job = place["file"], register["jobs"][place["job"]]
        n = sum(bool(re.search(place["lines_matching"], x)) for x in read(name).splitlines())
        if n != place["count"]:
            found.append(f"{name}: {n} lines, the register says {place['count']}")
        differs = place["says_it_runs"] != job["runs"]
        if differs and not place.get("open"):
            found.append(f"{name}: text and reality differ ({place['job']})")
        if not differs and "open" in place:
            found.append(f"{name}: 'open' is no longer true")
    return found


def read(name: str) -> str:
    return (ROOT / name).read_text()


class Promises(unittest.TestCase):
    def test_register_matches_the_texts(self):
        self.assertEqual(problems(REGISTER, read), [])

    def test_no_promise_outside_the_register(self):
        words = [re.compile(w, re.IGNORECASE) for w in REGISTER["promise_words"]]
        known = {p["file"] for p in REGISTER["places"] if p["says_it_runs"]}
        found, seen = set(), 0
        for folder in REGISTER["searched"]:
            for path in (ROOT / folder).rglob("*"):
                if path.suffix not in (".ts", ".md", ".dart", ".arb", ".json") or \
                        any(x in path.parts for x in ("build", ".dart_tool", "tests", "test")):
                    continue
                seen += 1
                text = path.read_text()
                if any(w.search(text) for w in words):
                    found.add(str(path.relative_to(ROOT)))
        self.assertGreater(seen, 50)
        self.assertEqual(found - known, set())
        # the search does recognise the sentence
        for text in ("an unapproved account is deleted after 30 days",
                     "onaylanmayan hesap 30 gün sonra silinir"):
            self.assertTrue(any(w.search(text) for w in words), text)

    def test_a_switched_job_turns_the_register_red(self):
        for job in REGISTER["jobs"]:
            changed = json.loads(json.dumps(REGISTER))
            changed["jobs"][job]["runs"] = not changed["jobs"][job]["runs"]
            self.assertNotEqual(problems(changed, read), [], job)

    def test_a_changed_text_turns_the_register_red(self):
        for place in REGISTER["places"]:
            if place["count"] == 0:  # a sentence that must not come back
                continue

            def without(name, gone=place):
                text = read(name)
                return re.sub(gone["lines_matching"], "", text) if name == gone["file"] else text
            self.assertNotEqual(problems(REGISTER, without), [], place["file"])

    def test_the_state_is_true_in_the_migrations(self):
        """The newest text of the old purge name deletes nobody, and no
        migration switches a job on."""
        bodies = [m for path in sorted(MIGRATIONS.glob("*.sql")) for m in re.findall(
            r"function public\.motion_purge_unconsented_accounts\(.*?\$\$(.*?)\$\$",
            path.read_text(), re.DOTALL)]
        self.assertGreaterEqual(len(bodies), 4)
        self.assertEqual("auth.users" in bodies[-1], REGISTER["jobs"]["account_deletion"]["runs"])
        self.assertIn("motion_consent_housekeeping()", bodies[-1])
        self.assertIn("auth.users", bodies[-2])  # the search can see a deletion

    def test_no_migration_registers_a_job(self):
        """Outside the functions that wait to be called by hand."""
        def outside(text):
            text = re.sub(r"--[^\n]*", "", text)
            text = re.sub(r"\bas (\$\w*\$).*?\1", "", text, flags=re.DOTALL)
            return re.findall(r"cron\.\w+\s*\(|(?:select|perform)\s+public\.motion_schedule_\w+",
                              text)
        self.assertEqual({p.name: outside(p.read_text()) for p in MIGRATIONS.glob("*.sql")
                          if outside(p.read_text())}, {})
        self.assertEqual(len(outside("select cron.schedule('a', 'b', 'c'); do $$ begin"
                                     " perform public.motion_schedule_x(); end $$;")), 2)


if __name__ == "__main__":
    unittest.main()
