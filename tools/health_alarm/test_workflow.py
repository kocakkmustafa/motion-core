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

    def test_the_remembered_step_runs_before_the_red_one(self):
        name = re.search(r'^OUTAGE_STEP = "(.*)"$',
                         (HERE / "watch.py").read_text(encoding="utf-8"),
                         re.M).group(1)
        steps = re.findall(r"^      - name: (.*)\n(?:        id: .*\n)?"
                           r"(?:        if: (.*)\n)?", TEXT, re.M)
        self.assertEqual(steps, [
            ("Ask the alarm", ""),
            (name, "steps.ask.outputs.outage == 'true'"),
            ("Nobody was told", "steps.ask.outputs.red == 'true'"),
        ])

    def test_address_and_key_are_secrets(self):
        for name in ("HEALTH_ALARM_URL", "HEALTH_ALARM_KEY"):
            self.assertIn("%s: ${{ secrets.%s }}" % (name, name), TEXT)
        self.assertNotIn("http", TEXT)


if __name__ == "__main__":
    unittest.main()
