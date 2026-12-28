from django.test import TestCase
from rest_framework.test import APIClient

from apps.core.models import Space, SpaceOperationLog
from apps.core.tests.helpers import create_local_user, create_test_space_member


class OperationLogRoleSearchTests(TestCase):
    def setUp(self):
        self.admin = create_local_user("alice")
        self.space = Space.objects.create(
            name="Team", type=2, scope=1, creator=self.admin, owner=self.admin, status=1
        )
        create_test_space_member(space=self.space, user=self.admin, role=1)
        self.client = APIClient()
        self.client.force_authenticate(user=self.admin)
        self.url = f"/api/v1/spaces/{self.space.uuid}/operation-logs"

    def log(self, detail, target="Bob", action="change_role"):
        return self.space.operation_logs.create(
            operator=self.admin,
            category=SpaceOperationLog.CATEGORY_MEMBER_CHANGE,
            action=action,
            target_display=target,
            detail=detail,
        ).pk

    def search(self, keyword, **params):
        response = self.client.get(self.url, {"keyword": keyword, **params})
        self.assertEqual(response.status_code, 200, response.data)
        return response.data["data"]

    def test_localized_roles_on_both_sides_of_historical_changes(self):
        promoted = self.log("成员 -> 开发者")
        elevated = self.log("开发者 -> 管理员")
        for labels, expected in [
            (("Developer", "開発者", "开发者"), [elevated, promoted]),
            (("Administrator", "管理者", "管理员"), [elevated]),
            (("Member", "メンバー", "成员"), [promoted]),
        ]:
            for keyword in labels:
                with self.subTest(keyword=keyword):
                    items = self.search(keyword)["items"]
                    self.assertEqual([item["id"] for item in items], expected)

    def test_aliases_only_expand_role_labels_and_preserve_literal_matches(self):
        self.log("成员 -> 管理员", target="开发者")
        self.log("开发者 -> 成员", action="remove_member")
        self.log("高级开发者 -> 成员")
        target = self.log("", target="Developer Team", action="remove_member")
        detail = self.log("Developer account", action="remove_member")
        role = self.log("成员 -> 开发者")
        for keyword, expected in [
            (" dEvElOpEr ", [role, detail, target]),
            ("Dev", [detail, target]),
        ]:
            with self.subTest(keyword=keyword):
                items = self.search(keyword)["items"]
                self.assertEqual([item["id"] for item in items], expected)

    def test_initial_roles_and_later_changes_share_localized_results(self):
        admin = self.log("Admin", action="member_join", target="江帆")
        developer = self.log("Developer", action="member_join")
        member = self.log("Member", action="member_join", target="Carol")
        changed = self.log("开发者 -> 成员")
        self.log("Admin", action="remove_member")
        for labels, expected in [
            (("Administrator", "管理员", "管理者"), [admin]),
            (("Developer", "开发者", "開発者"), [changed, developer]),
            (("Member", "成员", "メンバー"), [changed, member]),
        ]:
            for label in labels:
                with self.subTest(label=label):
                    for page, event_id in enumerate(expected, start=1):
                        data = self.search(label, category="member_change", page=page, pageSize=1)
                        self.assertEqual(data["pagination"]["total"], len(expected))
                        self.assertEqual([row["id"] for row in data["items"]], [event_id])

    def test_inviter_name_only_matches_join_events(self):
        self.admin.name = "周宁"
        self.admin.save(update_fields=["name"])
        joined = self.log("Admin", action="member_join", target="江帆")
        self.log("管理员 -> 成员")
        for keyword in ("周宁", "宁", "江", "Adm"):
            with self.subTest(keyword=keyword):
                data = self.search(keyword)
                self.assertEqual([row["id"] for row in data["items"]], [joined])

    def test_filter_precedes_count_and_pagination(self):
        older = self.log("成员 -> 开发者")
        self.log("开发者 -> 成员")
        self.log("成员 -> 管理员")
        data = self.search("開発者", page=2, pageSize=1)
        self.assertEqual(data["pagination"]["total"], 2)
        self.assertEqual(data["pagination"]["totalPages"], 2)
        self.assertEqual([item["id"] for item in data["items"]], [older])
        excluded = self.search("開発者", category="space_info_change")
        self.assertEqual(excluded["pagination"]["total"], 0)
