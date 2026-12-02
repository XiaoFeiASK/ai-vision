"""Group GitHub-generated Daily changelog entries using the repository's PR title convention."""

import re

from pr_evidence import PR_TITLE
from product_registry import PUBLIC_REPOSITORY


CATEGORIES = {
    "features": "Features / 新增功能",
    "fixes": "Fixes / 问题修复",
    "documentation": "Documentation / 文档更新",
    "engineering": "Engineering / 工程与构建",
    "other": "Other Changes / 其他更新",
}
CHANGES = re.compile(r"^## What's Changed\r?\n(.*?)(?=^#{1,2} |^\*\*Full Changelog\*\*:|\Z)", re.M | re.S)
PR_ENTRY = re.compile(r"\* (.+) by @\S+ in https://github\.com/" + re.escape(PUBLIC_REPOSITORY) + r"/pull/([1-9][0-9]*)")
TITLE_CATEGORIES = {"feat": "features", "fix": "fixes", "docs": "documentation"}


def classify_daily_notes(body, *, historical_categories=None):
    """Preserve GitHub's label-based groups and infer categories only for its catch-all entries.

    An operator repairing old notes can supply reviewed PR number/category pairs
    for PRs merged before the title convention. Publication needs no PR lookups.
    """
    section = CHANGES.search(body)
    if not section:
        return body
    # Keep surrounding bytes, including blank lines before contributor and deployment notes.
    entries = section[1].rstrip("\r\n")
    groups = {heading: [] for heading in CATEGORIES.values()}
    heading = None
    moved = False
    for line in entries.splitlines():
        if line.startswith("### "):
            heading = line[4:]
            if heading not in groups:
                return body  # Preserve a manually edited or unfamiliar layout.
        elif not line.strip():
            continue
        elif heading is None or not line.startswith("* "):
            return body
        else:
            destination = heading
            entry = PR_ENTRY.fullmatch(line)
            if heading == CATEGORIES["other"] and entry:
                number = int(entry[2])
                if historical_categories and number in historical_categories:
                    destination = CATEGORIES[historical_categories[number]]
                elif title := PR_TITLE.fullmatch(entry[1]):
                    destination = CATEGORIES[TITLE_CATEGORIES.get(title[1], "engineering")]
            groups[destination].append(line)
            if destination != heading:
                moved = True
    if not moved:
        return body
    newline = "\r\n" if body[:section.start(1)].endswith("\r\n") else "\n"
    updated = []
    for name, items in groups.items():
        if items:
            updated.append(f"### {name}")
            updated.extend(items)
    return body[:section.start(1)] + newline.join(updated) + body[section.start(1) + len(entries):]
