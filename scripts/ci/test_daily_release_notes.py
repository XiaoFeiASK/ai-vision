"""Keep Daily classification scoped to the generated changelog."""

from pathlib import Path
import unittest
from unittest.mock import patch

import yaml

from daily_release_notes import CATEGORIES, classify_daily_notes
from product_registry import PUBLIC_REPOSITORY
from release_publish import generate_rolling_notes


def entry(number, title):
    return f"* {title} by @author in https://github.com/{PUBLIC_REPOSITORY}/pull/{number}"


class DailyReleaseNotesTests(unittest.TestCase):
    def test_classifier_recognizes_githubs_configured_label_groups(self):
        config = Path(__file__).resolve().parents[2] / ".github/release.yml"
        groups = yaml.safe_load(config.read_text())["changelog"]["categories"]
        self.assertEqual([group["title"] for group in groups], list(CATEGORIES.values()))
        self.assertEqual(groups[-1]["labels"], ["*"])
        refactor_group = next(group for group in groups if "refactor" in group["labels"])
        self.assertEqual(refactor_group["title"], CATEGORIES["engineering"])

    def test_daily_falls_back_to_title_after_github_labels_and_preserves_unknown_entries(self):
        labelled_fix = entry(1, "feat(cli): More detailed status")
        feature = entry(2, "feat(cli)!: Change the command syntax")
        docs = entry(3, "docs: Explain upgrades")
        ci = entry(4, "ci: Qualify both databases")
        other = entry(5, "Improve the parser")
        refactor = entry(6, "refactor(trace): Share the span reader")
        generated = "\n".join(["## What's Changed", "### " + CATEGORIES["fixes"], labelled_fix,
                               "### " + CATEGORIES["other"], feature, docs, ci, other, refactor])
        expected = "\n".join(["## What's Changed", "### " + CATEGORIES["features"], feature,
                              "### " + CATEGORIES["fixes"], labelled_fix,
                              "### " + CATEGORIES["documentation"], docs,
                              "### " + CATEGORIES["engineering"], ci, refactor, "### " + CATEGORIES["other"], other])
        with patch("release_publish.api", return_value={"body": generated}) as github:
            for channel, result in (("daily", expected), ("dev", generated)):
                plan = {"channel": channel, "source_sha": "a" * 40, "release_tag": "v0.1.0-test"}
                self.assertEqual(generate_rolling_notes(plan, PUBLIC_REPOSITORY, None), result)
        self.assertEqual(github.call_count, 2)
        self.assertEqual(classify_daily_notes(expected), expected)

    def test_backfill_preserves_every_byte_outside_categories_and_legacy_pr_credit(self):
        prefix = "[Versioned assets and exact image manifest](link).\r\n\r\n## What's Changed\r\n"
        suffix = ("\r\n\r\n## New Contributors\r\n* @author made their first contribution in "
                  "https://github.com/antgroup/ai-vision/pull/5\r\n\r\n**Full Changelog**: compare\r\n\r\n"
                  "## Deployment\r\n\r\nDeploy the approved manifest.  \r\n<!-- aivision-build: 123.1 -->\r\n")
        legacy = entry(5, "Improve issue and pull request templates")
        note = prefix + "### " + CATEGORIES["other"] + "\r\n" + legacy + suffix
        result = classify_daily_notes(note, historical_categories={5: "documentation"})
        self.assertEqual(result, prefix + "### " + CATEGORIES["documentation"] + "\r\n" + legacy + suffix)
        self.assertEqual(classify_daily_notes(result, historical_categories={5: "features"}), result)

    def test_migration_manual_and_empty_notes_are_preserved(self):
        for notes in ("## Daily history migration\n\nPrevious assets...", "**Full Changelog**: compare",
                      "## What's Changed\n### Other Changes / 其他更新\n" + entry(6, "fix: Correct checksums")
                      + "\n\nManually curated release guidance.",
                      "## What's Changed\n### Maintainer highlights\n" + entry(7, "feat: Add flags")):
            with self.subTest(notes=notes):
                self.assertEqual(classify_daily_notes(notes), notes)


if __name__ == "__main__":
    unittest.main()
