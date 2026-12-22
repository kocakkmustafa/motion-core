"""The workflow of the outside watch says what watch.py relies on (O2-099)."""
import re
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
TEXT = (HERE.parents[1] / ".github/workflows/health-alarm.yml").read_text(
    encoding="utf-8")


class WorkflowTest(unittest.TestCase):
    def test_it_is_off_until_the_variable_says_on(self):
        self.assertEqual(re.findall(r"^    if: (.*)$", TEXT, re.M),
                         ["vars.HEALTH_ALARM_WATCH == 'on'"])

    def test_it_can_only_read(self):
        block = re.search(r"^permissions:\n((?:  .*\n)+)", TEXT, re.M).group(1)
        self.assertEqual(re.findall(r"^  (\w+: \w+)$", block, re.M),
                         ["contents: read", "actions: read"])

    def test_the_remembered_steps_run_before_the_red_one(self):
        script = (HERE / "watch.py").read_text(encoding="utf-8")
        ask, untold, mailed = (
            re.search(rf'^{name}_STEP = "(.*)"$', script, re.M).group(1)
            for name in ("ASK", "UNTOLD", "MAILED"))
        steps = re.findall(r"^      - name: (.*)\n(?:        id: .*\n)?"
                           r"(?:        if: (.*)\n)?", TEXT, re.M)
        self.assertEqual(steps, [
            (ask, ""),
            (mailed, "steps.ask.outputs.mailed == 'true'"),
            (untold, "steps.ask.outputs.untold == 'true'"),
            ("Red once per outage", "steps.ask.outputs.red == 'true'"),
        ])

    def test_the_branch_is_known_on_a_schedule(self):
        # A scheduled run has no documented event payload: github.event.* may
        # be empty there, and then no earlier run would count.
        self.assertIn("          BRANCH: ${{ github.ref_name }}\n", TEXT)
        self.assertNotIn("github.event", TEXT)

    def test_address_and_key_are_secrets(self):
        for name in ("HEALTH_ALARM_URL", "HEALTH_ALARM_KEY"):
            self.assertIn("%s: ${{ secrets.%s }}" % (name, name), TEXT)
        self.assertNotIn("http", TEXT)


if __name__ == "__main__":
    unittest.main()
