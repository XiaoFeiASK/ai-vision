from datetime import date
from pathlib import Path
import unittest
from unittest.mock import call, patch

import yaml

import daily_retention as retention


REPO = retention.PUBLIC_REPOSITORY
ROOT = f"repos/{REPO}/releases"
CURRENT = "v0.6.1-daily.20261201"
TODAY = date(2026, 12, 1)
VERSION = retention.daily_version_order(CURRENT[1:])
ROLLING = {"body": f"[Versioned assets and exact image manifest](https://github.com/{REPO}/releases/tag/{CURRENT})"}


def release(tag, published="2026-11-01T00:00:00Z", **fields):
    return {"id": 1, "tag_name": tag, "published_at": published, "draft": False, "prerelease": True, **fields}


class DailyRetentionTests(unittest.TestCase):
    def test_shanghai_publication_dates_and_protected_releases(self):
        # Dec 1 retains Nov 18 onwards. Reruns use the actual publication time.
        for tag, published, fields, expired in (
            ("v0.6.1-daily.20261117.2", "2026-11-17T15:59:59Z", {}, True),
            ("v0.6.1-daily.20261117.2", "2026-11-17T16:00:00Z", {}, False),
            ("v0.6.1-daily.20261010", "2026-11-29T00:00:00Z", {}, False),
            (CURRENT, "2026-11-01T00:00:00Z", {}, False),
            ("v0.6.1-daily.20261201.2", "2026-11-01T00:00:00Z", {}, False),
            (retention.LAST_CI_DAILY_TAG, "2026-11-01T00:00:00Z", {}, False),
            ("v0.6.0-daily.20261109", None, {"draft": True}, False),
            ("v0.6.0-daily.20261109", None, {"prerelease": False}, False),
        ):
            with self.subTest(tag=tag, published=published):
                item = release(tag, published, **fields)
                self.assertEqual(retention.expired_daily(item, VERSION, "20261118"), expired)
        for tag in ("daily", "dev", "v0.6.0", "v0.6.0-rc.1", "v0.6.0-dev.20261101", "v0.6.0-daily.20261131",
                    "v0.6.0-daily.20261101.backup"):
            with self.subTest(tag=tag):
                self.assertFalse(retention.expired_daily(release(tag), VERSION, "20261118"))

    def test_snapshot_all_pages_then_recheck_and_delete_only_release_ids(self):
        old = release("v0.6.1-daily.20261101")
        retry = release("v0.6.1-daily.20261102", id=2)
        inventory = [[old] + [release("dev")] * 99, [retry, release(CURRENT), release(retention.LAST_CI_DAILY_TAG)]]
        pages = [call(f"{ROOT}?per_page=100&page={n}") for n in (1, 2)]
        with patch.object(retention, "read_published_daily", return_value=(CURRENT, {})):
            with patch.object(retention, "api", side_effect=[ROLLING, *inventory]) as api:
                retention.prune(REPO, apply=False, today=TODAY)
                self.assertEqual(api.call_args_list, [call(f"{ROOT}/tags/daily"), *pages])
            with patch.object(retention, "api", side_effect=[ROLLING, *inventory, old, ROLLING, None, None]) as api:
                retention.prune(REPO, apply=True, today=TODAY)
                self.assertEqual(api.call_args_list, [
                    call(f"{ROOT}/tags/daily"), *pages, call(f"{ROOT}/1", missing=True),
                    call(f"{ROOT}/tags/daily"), call(f"{ROOT}/1", method="DELETE"), call(f"{ROOT}/2", missing=True),
                ])

    def test_changed_release_or_rolling_pointer_stops_before_delete(self):
        old = release("v0.6.1-daily.20261101")
        changed_rolling = {"body": ROLLING["body"].replace(CURRENT, old["tag_name"])}
        for rereads in ([dict(old, tag_name="v0.6.1")], [dict(old, draft=True)], [old, changed_rolling]):
            with (self.subTest(rereads=rereads),
                  patch.object(retention, "read_published_daily", return_value=(CURRENT, {})),
                  patch.object(retention, "api", side_effect=[ROLLING, [old], *rereads]) as api,
                  self.assertRaisesRegex(ValueError, "changed")):
                retention.prune(REPO, apply=True, today=TODAY)
            self.assertFalse(any(args.kwargs.get("method") == "DELETE" for args in api.call_args_list))

    def test_cleanup_follows_verified_daily_and_shares_its_publication_queue(self):
        workflows = Path(__file__).resolve().parents[2] / ".github/workflows"
        reusable = "./.github/workflows/daily-retention.yml"
        jobs = yaml.safe_load((workflows / "release-images.yml").read_text())["jobs"]
        inline = jobs["daily-retention"]
        self.assertIn("publish-development", inline["needs"])
        self.assertIn("needs.publish-development.result == 'success'", inline["if"])
        self.assertIn("needs.prepare.outputs.channel == 'daily'", inline["if"])
        self.assertIn("check-scheduled-daily", inline["needs"])
        self.assertIn("github.event_name == 'schedule' && needs.check-scheduled-daily.result == 'success'", inline["if"])
        self.assertIn("needs.check-scheduled-daily.outputs.skip_candidate == 'true'", inline["if"])
        self.assertEqual(inline["uses"], reusable)
        promote = yaml.safe_load((workflows / "promote-release.yml").read_text())["jobs"]
        resumed = promote["daily-retention"]
        self.assertEqual(resumed["needs"], "promote")
        self.assertEqual(resumed["if"], "needs.promote.outputs.alias == 'daily'")
        self.assertEqual(resumed["uses"], reusable)
        cleanup = yaml.safe_load((workflows / "daily-retention.yml").read_text())["jobs"]["cleanup"]
        self.assertEqual(cleanup["concurrency"], jobs["publish-development"]["concurrency"])
        self.assertEqual(cleanup["concurrency"], promote["promote"]["concurrency"])


if __name__ == "__main__":
    unittest.main()
