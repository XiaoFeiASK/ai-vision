from importlib import import_module
from types import SimpleNamespace
from unittest.mock import patch

from django.apps import apps
from django.db import connection
from django.test import TestCase
from rest_framework.test import APIClient

from apps.core.models import Space, SpaceInvitation, SpaceMember, User
from apps.core.permissions.space import SpaceAuthorizationError
from apps.core.services.invitation_service import (
    InvitationServiceError,
    accept_invitation,
    create_invitations,
    resend_invitation,
    revoke_invitation,
)
from apps.core.tests.helpers import create_local_user


class SpaceOwnerTests(TestCase):
    def setUp(self):
        self.owner = create_local_user("owner")
        self.admin = create_local_user("admin")
        self.member = create_local_user("member")
        self.space = Space.objects.create(
            name="Team", type=2, creator=self.owner, owner=self.owner
        )
        for user, role in [(self.owner, 1), (self.admin, 1), (self.member, 3)]:
            SpaceMember.objects.create(space=self.space, user=user, role=role)
        self.client = APIClient()
        self.base = f"/api/v1/spaces/{self.space.uuid}"

    def role(self, actor, target, role):
        self.client.force_authenticate(actor)
        return self.client.patch(
            f"{self.base}/members/{target.uuid}", {"role": role}, format="json"
        )

    def transfer(self, actor, target):
        self.client.force_authenticate(actor)
        return self.client.post(
            f"{self.base}/owner/transfer",
            {"target_user_uuid": target.uuid},
            format="json",
        )

    def invite(self, actor, role=1, email="new@example.test"):
        return create_invitations(
            space=self.space, invited_by=actor, emails=[email], role=role
        )[0]

    def test_only_owner_can_grant_admin(self):
        self.assertEqual(self.role(self.admin, self.member, 1).status_code, 403)
        self.assertEqual(self.role(self.owner, self.member, 1).status_code, 200)

    def test_admin_cannot_change_or_remove_peer(self):
        peer = create_local_user("peer")
        SpaceMember.objects.create(space=self.space, user=peer, role=1)
        self.assertEqual(self.role(self.admin, peer, 3).status_code, 403)
        self.assertEqual(
            self.client.delete(f"{self.base}/members/{peer.uuid}").status_code, 403
        )
        self.assertEqual(SpaceMember.objects.get(space=self.space, user=peer).role, 1)

    def test_owner_can_demote_and_remove_other_admin(self):
        self.assertEqual(self.role(self.owner, self.admin, 2).status_code, 200)
        self.assertEqual(
            self.client.delete(f"{self.base}/members/{self.admin.uuid}").status_code,
            200,
        )

    def test_admin_can_manage_lower_roles(self):
        self.assertEqual(self.role(self.admin, self.member, 2).status_code, 200)
        self.assertEqual(self.role(self.admin, self.member, 3).status_code, 200)
        self.assertEqual(
            self.client.delete(f"{self.base}/members/{self.member.uuid}").status_code,
            200,
        )

    def test_owner_cannot_be_changed_removed_or_leave(self):
        for actor in [self.owner, self.admin]:
            self.assertEqual(self.role(actor, self.owner, 3).status_code, 403)
            self.assertEqual(
                self.client.delete(
                    f"{self.base}/members/{self.owner.uuid}"
                ).status_code,
                403,
            )
        self.client.force_authenticate(self.owner)
        from rest_framework.test import APIRequestFactory, force_authenticate

        from apps.core.views.space import SpaceMemberExitView

        req = APIRequestFactory().post("/exit")
        force_authenticate(req, self.owner)
        response = SpaceMemberExitView.as_view()(req, space_id=self.space.uuid)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(
            response.data["data"]["error_key"], "SPACE_OWNER_TRANSFER_REQUIRED"
        )

    def test_transfer_changes_owner_without_changing_creator(self):
        self.assertEqual(self.transfer(self.owner, self.member).status_code, 200)
        self.space.refresh_from_db()
        self.assertEqual(self.space.owner_id, self.member.pk)
        self.assertEqual(self.space.creator_id, self.owner.pk)
        for user in [self.owner, self.member]:
            self.assertEqual(
                SpaceMember.objects.get(space=self.space, user=user).role, 1
            )
        self.assertEqual(self.transfer(self.owner, self.admin).status_code, 403)
        self.assertEqual(self.role(self.owner, self.admin, 3).status_code, 403)

    def test_transfer_rejects_invalid_targets_and_nonowners(self):
        self.assertEqual(self.transfer(self.admin, self.member).status_code, 403)
        self.assertEqual(self.transfer(self.owner, self.owner).status_code, 422)
        outsider = create_local_user("outsider")
        self.assertEqual(self.transfer(self.owner, outsider).status_code, 404)
        self.member.status = 0
        self.member.save()
        self.assertEqual(self.transfer(self.owner, self.member).status_code, 404)

    def test_owner_flags_and_new_space(self):
        self.client.force_authenticate(self.owner)
        data = self.client.get(self.base).data["data"]
        self.assertTrue(data["is_owner"])
        self.assertEqual(data["owner_uuid"], self.owner.uuid)
        rows = self.client.get(self.base + "/members").data["data"]["items"]
        self.assertEqual(sum(row["is_owner"] for row in rows), 1)
        response = self.client.post("/api/v1/spaces", {"name": "New"}, format="json")
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.data["data"]["owner_uuid"], self.owner.uuid)

    def test_missing_owner_fails_closed(self):
        self.space.owner = None
        self.space.save()
        response = self.role(self.admin, self.member, 2)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.data["data"]["error_key"], "SPACE_OWNER_UNRESOLVED")

    def test_invitation_roles(self):
        with self.assertRaises(SpaceAuthorizationError):
            self.invite(self.admin)
        self.invite(self.owner)
        self.invite(self.admin, 2, "dev@example.test")
        self.invite(self.admin, 3, "reader@example.test")

    def test_pending_role_edit_keeps_original_link_and_is_scoped_to_space(self) -> None:
        invitation, token = self.invite(self.owner, 2)
        pending = User.objects.get(normalized_email=invitation.normalized_email)
        other = Space.objects.create(
            name="Other", type=2, creator=self.owner, owner=self.owner
        )
        SpaceMember.objects.create(space=other, user=self.owner, role=1)
        other_invite, _ = create_invitations(
            space=other,
            invited_by=self.owner,
            emails=[pending.normalized_email],
            role=2,
        )[0]

        response = self.role(self.owner, pending, 3)
        self.assertEqual(response.status_code, 200, response.data)
        self.assertEqual(response.data["data"]["role"], 3)
        invitation.refresh_from_db()
        other_invite.refresh_from_db()
        self.assertEqual(invitation.role, 3)
        self.assertEqual(other_invite.role, 2)
        self.assertEqual(SpaceMember.objects.get(space=other, user=pending).role, 2)
        self.assert_original_link_role(token, pending, 3)

    def assert_original_link_role(
        self, token: str, pending: User, role: int
    ) -> None:
        client = APIClient()
        checked = client.post(
            "/api/v1/invitations/check", {"token": token}, format="json"
        )
        self.assertEqual(checked.status_code, 200, checked.data)
        self.assertEqual(checked.data["data"]["role"], role)
        accepted = client.post(
            "/api/v1/invitations/accept",
            {
                "token": token,
                "name": "Pending",
                "password": "Correct-Horse-123!",
                "password_confirm": "Correct-Horse-123!",
            },
            format="json",
        )
        self.assertEqual(accepted.status_code, 200, accepted.data)
        self.assertEqual(accepted.data["data"]["role"], role)
        self.assertEqual(
            SpaceMember.objects.get(space=self.space, user=pending).role, role
        )
        self.assertEqual(SpaceInvitation.objects.get(space=self.space).role, role)

    def test_legacy_pending_edit_wins_over_original_invitation(self) -> None:
        invitation, token = self.invite(self.owner, 2)
        pending = User.objects.get(normalized_email=invitation.normalized_email)
        SpaceMember.objects.filter(space=self.space, user=pending).update(role=3)
        self.client.force_authenticate(self.owner)
        response = self.client.get(f"{self.base}/invitations")
        self.assertEqual(response.data["data"]["items"][0]["role"], 3)
        self.assert_original_link_role(token, pending, 3)

    def test_pending_role_update_rolls_back_on_membership_failure(self) -> None:
        invitation, _ = self.invite(self.owner, 2)
        pending = User.objects.get(normalized_email=invitation.normalized_email)
        with patch.object(SpaceMember, "save", side_effect=RuntimeError("save failed")):
            with self.assertRaisesRegex(RuntimeError, "save failed"):
                self.role(self.owner, pending, 3)
        invitation.refresh_from_db()
        self.assertEqual(invitation.role, 2)

    def test_sole_active_admin_can_downgrade_pending_admin(self) -> None:
        self.assertEqual(self.role(self.owner, self.admin, 3).status_code, 200)
        invitation, _ = self.invite(self.owner, 1)
        pending = User.objects.get(normalized_email=invitation.normalized_email)
        self.assertEqual(self.role(self.owner, pending, 3).status_code, 200)
        invitation.refresh_from_db()
        self.assertEqual(invitation.role, 3)

    def test_invitation_actions_recheck_role_after_pending_promotion(self) -> None:
        invitation, _ = self.invite(self.owner, 2)
        pending = User.objects.get(normalized_email=invitation.normalized_email)
        self.assertEqual(self.role(self.owner, pending, 1).status_code, 200)
        with self.assertRaises(SpaceAuthorizationError):
            resend_invitation(invitation, self.admin)
        with self.assertRaises(SpaceAuthorizationError):
            revoke_invitation(invitation, self.admin)
        updated, _ = resend_invitation(invitation, self.owner)
        self.assertEqual(updated.role, 1)

    def test_pending_edit_requires_matching_live_invitation(self) -> None:
        invitation, _ = self.invite(self.owner, 2)
        pending = User.objects.get(normalized_email=invitation.normalized_email)
        invitation.pending_marker = None
        invitation.save(update_fields=["pending_marker"])
        response = self.role(self.owner, pending, 3)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.data["data"]["error_key"], "INVITATION_INVALID")
        self.assertEqual(
            SpaceMember.objects.get(space=self.space, user=pending).role, 2
        )

    def test_pending_edit_requires_original_inviter_authority(self) -> None:
        invitation, _ = self.invite(self.admin, 2)
        pending = User.objects.get(normalized_email=invitation.normalized_email)
        self.assertEqual(self.role(self.owner, pending, 1).status_code, 403)
        self.assertEqual(self.role(self.owner, self.admin, 3).status_code, 200)
        response = self.role(self.owner, pending, 3)
        self.assertEqual(response.status_code, 403)
        self.assertEqual(
            response.data["data"]["error_key"], "INVITATION_AUTHORITY_LOST"
        )
        invitation.refresh_from_db()
        self.assertEqual(invitation.role, 2)
        self.assertEqual(
            SpaceMember.objects.get(space=self.space, user=pending).role, 2
        )

    def test_admin_cannot_edit_mismatched_owner_only_invitation(self) -> None:
        invitation, _ = self.invite(self.owner, 1)
        pending = User.objects.get(normalized_email=invitation.normalized_email)
        SpaceMember.objects.filter(space=self.space, user=pending).update(role=2)
        self.assertEqual(self.role(self.admin, pending, 3).status_code, 403)
        invitation.refresh_from_db()
        self.assertEqual(invitation.role, 1)
        self.assertEqual(
            SpaceMember.objects.get(space=self.space, user=pending).role, 2
        )

    def test_active_member_edit_leaves_outstanding_invitation_alone(self) -> None:
        target = create_local_user("invited")
        invitation, _ = self.invite(self.owner, 2, target.normalized_email)
        SpaceMember.objects.create(space=self.space, user=target, role=2)
        self.assertEqual(self.role(self.owner, target, 3).status_code, 200)
        invitation.refresh_from_db()
        self.assertEqual(invitation.role, 2)

    def test_invitation_cannot_overwrite_protected_member(self):
        with self.assertRaises(SpaceAuthorizationError):
            self.invite(self.admin, 3, self.owner.normalized_email)
        self.assertEqual(SpaceInvitation.objects.count(), 0)

    def test_batch_invitation_rolls_back(self):
        with self.assertRaises(SpaceAuthorizationError):
            create_invitations(
                space=self.space,
                invited_by=self.admin,
                emails=["first@example.test", self.owner.normalized_email],
                role=3,
            )
        self.assertFalse(
            User.objects.filter(normalized_email="first@example.test").exists()
        )
        self.assertEqual(SpaceInvitation.objects.count(), 0)

    def test_admin_invitation_actions_are_owner_only(self):
        invitation, _ = self.invite(self.owner)
        with self.assertRaises(SpaceAuthorizationError):
            resend_invitation(invitation, self.admin)
        with self.assertRaises(SpaceAuthorizationError):
            revoke_invitation(invitation, self.admin)
        resend_invitation(invitation, self.owner)
        revoke_invitation(invitation, self.owner)

    def test_old_owner_invitation_loses_authority_after_transfer(self):
        invitation, token = self.invite(self.owner)
        self.transfer(self.owner, self.admin)
        with self.assertRaises(InvitationServiceError) as error:
            accept_invitation(
                raw_token=token, name="New", password="Correct-Horse-123!"
            )
        self.assertEqual(error.exception.error_key, "INVITATION_AUTHORITY_LOST")
        with self.assertRaises(InvitationServiceError):
            resend_invitation(invitation, self.admin)
        revoke_invitation(invitation, self.admin)

    def test_demoted_inviter_cannot_authorize_acceptance(self):
        _, token = self.invite(self.admin, 2)
        self.role(self.owner, self.admin, 3)
        with self.assertRaises(InvitationServiceError) as error:
            accept_invitation(raw_token=token)
        self.assertEqual(error.exception.error_key, "INVITATION_AUTHORITY_LOST")

    def test_existing_membership_not_overwritten_by_old_invite(self):
        target = create_local_user("invited")
        _, token = self.invite(self.owner, 3, target.normalized_email)
        SpaceMember.objects.create(space=self.space, user=target, role=1)
        with self.assertRaises(InvitationServiceError) as error:
            accept_invitation(raw_token=token, authenticated_user=target)
        self.assertEqual(error.exception.error_key, "ALREADY_MEMBER")
        self.assertEqual(SpaceMember.objects.get(space=self.space, user=target).role, 1)

    def test_migration_only_backfills_valid_creator_admin(self):
        self.space.owner = None
        self.space.save()
        other = Space.objects.create(name="Unresolved", type=2, creator=self.member)
        SpaceMember.objects.create(space=other, user=self.member, role=3)
        backfill = import_module(
            "apps.core.migrations.0026_space_owner"
        ).backfill_owners
        backfill(apps, SimpleNamespace(connection=connection))
        backfill(apps, SimpleNamespace(connection=connection))
        self.space.refresh_from_db()
        other.refresh_from_db()
        self.assertEqual(self.space.owner_id, self.owner.pk)
        self.assertIsNone(other.owner_id)

    def test_explicit_owner_assignment_requires_existing_admin(self):
        from io import StringIO

        from django.core.management import CommandError, call_command

        self.space.owner = None
        self.space.save()
        out = StringIO()
        call_command("assign_space_owner", stdout=out)
        self.assertIn(self.space.uuid, out.getvalue())
        with self.assertRaises(CommandError):
            call_command(
                "assign_space_owner",
                space=self.space.uuid,
                user=self.member.uuid,
                stdout=out,
            )
        call_command(
            "assign_space_owner",
            space=self.space.uuid,
            user=self.admin.uuid,
            stdout=out,
        )
        call_command(
            "assign_space_owner",
            space=self.space.uuid,
            user=self.admin.uuid,
            stdout=out,
        )
        self.space.refresh_from_db()
        self.assertEqual(self.space.owner_id, self.admin.pk)
        with self.assertRaises(CommandError):
            call_command(
                "assign_space_owner",
                space=self.space.uuid,
                user=self.owner.uuid,
                stdout=out,
            )

    def test_lower_role_invite_cannot_remove_or_demote_promoted_pending_admin(self):
        invitation, token = self.invite(self.admin, 3)
        pending = User.objects.get(normalized_email=invitation.normalized_email)
        SpaceMember.objects.filter(space=self.space, user=pending).update(role=1)
        with self.assertRaises(SpaceAuthorizationError):
            revoke_invitation(invitation, self.admin)
        with self.assertRaises(InvitationServiceError):
            resend_invitation(invitation, self.admin)
        with self.assertRaises(InvitationServiceError):
            accept_invitation(
                raw_token=token, name="Pending", password="Correct-Horse-123!"
            )
        invitation.refresh_from_db()
        self.assertEqual(invitation.status, SpaceInvitation.STATUS_PENDING)
        self.assertEqual(
            SpaceMember.objects.get(space=self.space, user=pending).role, 1
        )
