"""Regression for #301: compiling the remainder must not hide a deleted theorem."""
import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'skills/AI4Math-Lean-Agents/skills/lean-runtime/scripts'))
from validate_patch import review_patch

class DeclarationPreservation(unittest.TestCase):
    before = 'theorem first (n : Nat) : n + 0 = n := by simp\ntheorem second (n : Nat) : 0 + n = n := by simp\n'
    def test_deleted_theorem_is_reported(self):
        result = review_patch(self.before, self.before.splitlines()[0])
        self.assertFalse(result['ok'])
        self.assertEqual(result['statement_changes'][0]['declaration'], 'second')
        self.assertIsNone(result['statement_changes'][0]['after'])
    def test_rename_and_unchanged_body(self):
        self.assertFalse(review_patch(self.before, self.before.replace('second', 'renamed'))['ok'])
        self.assertTrue(review_patch(self.before, self.before)['ok'])
    def test_explicit_statement_change_override_still_reports_changes(self):
        result = review_patch(self.before, self.before.splitlines()[0], allow_statement_changes=True)
        self.assertTrue(result['ok'])
        self.assertEqual(len(result['statement_changes']), 1)

if __name__ == '__main__': unittest.main()
