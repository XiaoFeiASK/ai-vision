"""List or delete versioned Daily Releases outside the 14-day Shanghai publication window."""

import argparse
from datetime import datetime, timedelta
import os
from zoneinfo import ZoneInfo

from product_registry import PUBLIC_REPOSITORY, require_product_repository
from release_plan import workflow_date
from release_publish import LAST_CI_DAILY_TAG, api, daily_version_order, read_published_daily, rolling_versioned_tag


def expired_daily(release, current_version, cutoff):
    tag = release["tag_name"]
    if (release["draft"] is not False or release["prerelease"] is not True
            or tag == LAST_CI_DAILY_TAG or not tag.startswith("v")):
        return False
    try:
        version = daily_version_order(tag[1:])
    except ValueError:
        return False  # Stable, RC, Dev and other tag formats have separate lifecycles.
    # A published successor can still be waiting for rolling metadata recovery.
    return version < current_version and workflow_date(release["published_at"]) < cutoff


def prune(repository, *, apply, today):
    root = f"repos/{require_product_repository(repository)}/releases"
    rolling = api(f"{root}/tags/daily")
    current, _ = read_published_daily(rolling, repository)
    current_version = daily_version_order(current[1:])
    cutoff = (today - timedelta(days=13)).strftime("%Y%m%d")

    # Deletion shifts later pages. Finish the inventory before changing any page.
    candidates = {}
    page = 1
    while True:
        releases = api(f"{root}?per_page=100&page={page}")
        for release in releases:
            if expired_daily(release, current_version, cutoff):
                release_id = release["id"]
                if type(release_id) is not int or release_id <= 0:
                    raise ValueError("expected a positive versioned Daily Release ID")
                candidates[release_id] = release
        if len(releases) < 100:
            break
        page += 1

    print(f"{len(candidates)} expired Daily Release(s) published before {cutoff} (Asia/Shanghai).")
    for release_id, release in candidates.items():
        print(f"{release['tag_name']} (Release {release_id}, published {release['published_at']})")
        if not apply:
            continue
        live = api(f"{root}/{release_id}", missing=True)
        if live is None:
            continue  # A previous cleanup already removed this Release.
        if (any(live[key] != release[key] for key in ("id", "tag_name", "published_at"))
                or not expired_daily(live, current_version, cutoff)):
            raise ValueError(f"Daily Release {release_id} changed during retention")
        if rolling_versioned_tag(api(f"{root}/tags/daily"), repository) != current:
            raise ValueError("rolling Daily changed during retention")
        # Deleting the Release by ID also deletes its attachments, keeping its Git tag.
        api(f"{root}/{release_id}", method="DELETE")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="delete the listed expired Daily Releases")
    args = parser.parse_args()
    prune(os.environ.get("GITHUB_REPOSITORY", PUBLIC_REPOSITORY), apply=args.apply,
          today=datetime.now(ZoneInfo("Asia/Shanghai")).date())
