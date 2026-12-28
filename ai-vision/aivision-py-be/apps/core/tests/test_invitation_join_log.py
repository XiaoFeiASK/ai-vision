from unittest.mock import patch

from django.test import TestCase
from rest_framework.test import APIClient

from apps.core.models import Space, SpaceInvitation, SpaceMember, SpaceOperationLog, User
from apps.core.services.invitation_service import (
    InvitationServiceError,
    accept_invitation,
    create_invitations,
    revoke_invitation,
)
from apps.core.tests.helpers import create_local_user, create_test_space_member


class InvitationJoinLogTests(TestCase):
    def setUp(self):
        self.owner = create_local_user("Owner")
        self.space = Space.objects.create(
            name="Team", type=2, creator=self.owner, owner=self.owner
        )
        create_test_space_member(space=self.space, user=self.owner, role=1)
        self.client = APIClient()
        self.client.force_authenticate(self.owner)
        self.base = f"/api/v1/spaces/{self.space.uuid}"
        self.joins = SpaceOperationLog.objects.filter(action="member_join")

    def invite(self):
        return create_invitations(
            space=self.space, invited_by=self.owner, emails=["lin@example.test"], role=2
        )[0]

    def test_pending_edit_and_replay_show_one_join_in_both_histories(self):
        invitation, token = self.invite()
        pending = User.objects.get(normalized_email=invitation.normalized_email)
        edited = self.client.patch(
            f"{self.base}/members/{pending.uuid}", {"role": 3}, format="json"
        )
        self.assertEqual(edited.status_code, 200, edited.data)
        self.assertFalse(self.joins.exists())
        client = APIClient()
        payload = {
            "token": token,
            "name": "林墨",
            "password": "Correct-Horse-456!",
            "password_confirm": "Correct-Horse-456!",
        }
        url = "/api/v1/invitations/accept"
        accepted = client.post(url, payload, format="json")
        self.assertEqual(accepted.status_code, 200, accepted.data)
        self.assertEqual(accepted.data["data"]["role"], 3)
        self.assertEqual(client.post(url, payload, format="json").status_code, 400)
        invitation.refresh_from_db()
        joined = self.joins.get()
        self.assertEqual(joined.space, self.space)
        self.assertEqual(joined.gmt_create, invitation.accepted_at)
        self.assertIsNone(joined.extra)
        for params in ({}, {"category": "member_change"}):
            response = self.client.get(f"{self.base}/operation-logs", params)
            rows = response.data["data"]["items"]
            (row,) = [item for item in rows if item["action"] == "member_join"]
            self.assertEqual(row["operator_uuid"], self.owner.uuid)
            self.assertEqual(row["target_display"], "林墨")
            self.assertEqual(row["detail"], "Member")
            for private in (token, invitation.token_hash, invitation.normalized_email):
                self.assertNotIn(private, str(row))

    def test_failed_and_revoked_acceptance_leave_no_join(self):
        invitation, token = self.invite()
        url = "/api/v1/invitations/accept"
        response = self.client.post(url, {"token": token}, format="json")
        self.assertEqual(response.status_code, 403)
        revoke_invitation(invitation, self.owner)
        response = self.client.post(url, {"token": token}, format="json")
        self.assertEqual(response.status_code, 400)
        self.assertFalse(self.joins.exists())

    def test_log_insert_failure_still_grants_membership_and_consumes_token(self):
        user = create_local_user("Lin", email="lin@example.test")
        invitation, token = self.invite()
        create_log = SpaceOperationLog.objects.create

        def fail_insert(**fields):
            # Trigger an actual NOT NULL violation to exercise savepoint rollback.
            fields["action"] = None
            return create_log(**fields)

        with self.assertLogs("apps.core.services.operation_log_service", level="WARNING"):
            with patch.object(
                SpaceOperationLog.objects, "create", side_effect=fail_insert
            ):
                accept_invitation(raw_token=token, authenticated_user=user)

        invitation.refresh_from_db()
        self.assertEqual(invitation.status, SpaceInvitation.STATUS_ACCEPTED)
        self.assertIsNotNone(invitation.accepted_at)
        self.assertEqual(invitation.accepted_by, user)
        membership = SpaceMember.objects.get(space=self.space, user=user)
        self.assertEqual(membership.role, 2)
        self.assertIsNone(membership.gmt_deleted)
        with self.assertRaisesMessage(InvitationServiceError, "INVITATION_INVALID"):
            accept_invitation(raw_token=token, authenticated_user=user)
        self.assertFalse(self.joins.exists())

    def test_existing_account_retry_after_rollback_logs_original_role_once(self):
        user = create_local_user("Lin", email="lin@example.test")
        invitation, token = self.invite()
        with patch.object(SpaceInvitation, "save", side_effect=RuntimeError):
            with self.assertRaises(RuntimeError):
                accept_invitation(raw_token=token, authenticated_user=user)
        self.assertFalse(self.joins.exists())
        invitation.refresh_from_db()
        self.assertEqual(invitation.status, SpaceInvitation.STATUS_PENDING)
        accept_invitation(raw_token=token, authenticated_user=user)
        self.assertEqual(self.joins.get().detail, "Developer")
