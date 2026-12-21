"""
凭证管理服务。

负责 hash 比对、加密解密、凭证记录创建和重新生成。

涉及归档、轮换和撤销恢复的行锁必须遵循同一顺序：
Space -> SpaceObservationCredential -> DataSource(pk) -> ObservationUpstreamKeyCleanup。
Provider 网络调用不得在持有上述行锁的事务内执行。
"""

import base64
import hashlib
import hmac
import logging
import secrets
from datetime import timedelta

from cryptography.fernet import Fernet, MultiFernet
from django.conf import settings
from django.db import transaction
from django.db.models import F, Q
from django.db.models.functions import Now
from django.utils import timezone

from apps.core.models import (
    DataSource,
    ObservationUpstreamKeyCleanup,
    Space,
    SpaceObservationCredential,
    SpaceObservationProject,
)
from apps.core.services.credential_provider import (
    CredentialPair,
    CredentialProvider,
    LangfuseCredentialProvider,
)

logger = logging.getLogger(__name__)

# A cleanup may do four HTTP requests, each with a 30-second timeout.
_CLEANUP_LEASE = timedelta(minutes=5)
_LANGFUSE_CREDENTIAL_FIELDS = ("langfuse_public_key", "langfuse_secret_key")

# Tracked Django settings, environment templates and deployment blueprints.
_PUBLIC_CREDENTIAL_MATERIAL = frozenset(
    {
        "aivision-container-change-me",
        "aivision-local-django-secret-change-me",
        "django-insecure-change-this-in-production",
        "your-secret-key-change-in-production",
        "your-shared-credential-encryption-key",
    }
)


class CredentialRevocationError(Exception):
    """Raised when an upstream credential could not be revoked during rotation."""


class CredentialRevocationPending(CredentialRevocationError):
    """Raised when the replacement is durable but old-key revocation is unconfirmed."""

    def __init__(self, message: str, rotation_result: dict | None):
        super().__init__(message)
        self.rotation_result = rotation_result


class CredentialKeyIdUnavailable(CredentialRevocationError):
    """Raised when a created upstream key cannot be identified for cleanup."""

    def __init__(self, public_key: str, detail: str):
        super().__init__("new upstream observation key id is unavailable")
        self.public_key = public_key
        self.detail = detail


def _new_gateway_credential_pair(public_prefix: str, secret_prefix: str) -> CredentialPair:
    return CredentialPair(
        public_key=f"{public_prefix}_{secrets.token_urlsafe(24)}",
        secret_key=f"{secret_prefix}_{secrets.token_urlsafe(36)}",
    )


def _derive_fernet(material: str) -> Fernet:
    """Derive a Fernet key from arbitrary key material."""
    key_material = material.encode()
    derived = hashlib.sha256(key_material).digest()
    fernet_key = base64.urlsafe_b64encode(derived)
    return Fernet(fernet_key)


def _get_primary_encryption_material() -> str:
    """
    Primary key material for credential encryption.

    Prefer the dedicated credential key. Fall back to Django SECRET_KEY for
    backward compatibility and local environments that have not been migrated.
    """
    return getattr(settings, "CREDENTIAL_ENCRYPTION_KEY", "") or settings.SECRET_KEY


def _get_decryption_materials() -> list[str]:
    """
    Candidate key materials for decrypting stored credentials.

    Order matters:
    1. Dedicated credential encryption key
    2. Django SECRET_KEY fallback for legacy ciphertext
    """
    candidates = []
    credential_key = getattr(settings, "CREDENTIAL_ENCRYPTION_KEY", "")
    if credential_key:
        candidates.append(credential_key)
    if settings.SECRET_KEY not in candidates:
        candidates.append(settings.SECRET_KEY)
    return candidates


def project_onboarding_credential_cipher() -> MultiFernet | None:
    """Use private material when storing or revealing a recoverable SpaceKey."""
    ciphers = []
    for material in _get_decryption_materials():
        trimmed = material.strip()
        # Allow compact encodings such as unpadded base64url for 128-bit keys.
        if (
            len(trimmed) < 22
            or len(set(trimmed)) < 8
            or trimmed.casefold() in _PUBLIC_CREDENTIAL_MATERIAL
        ):
            continue
        ciphers.append(_derive_fernet(material))
    # Encrypt with the first eligible key and retain reads of ciphertext
    # written with a private Django secret before a dedicated key was set.
    return MultiFernet(ciphers) if ciphers else None


def hash_secret(secret_key: str) -> str:
    return hashlib.sha256(secret_key.encode()).hexdigest()


def encrypt_secret(secret_key: str) -> str:
    f = _derive_fernet(_get_primary_encryption_material())
    return f.encrypt(secret_key.encode()).decode()


def decrypt_secret(ciphertext: str) -> str:
    last_error: Exception | None = None
    for material in _get_decryption_materials():
        try:
            return _derive_fernet(material).decrypt(ciphertext.encode()).decode()
        except Exception as exc:
            last_error = exc
    if last_error:
        raise last_error
    raise ValueError("No encryption material available for credential decryption")


def verify_secret(secret_key: str, secret_hash: str) -> bool:
    computed = hash_secret(secret_key)
    return hmac.compare_digest(computed, secret_hash)


def create_credential_records(
    project: SpaceObservationProject,
    read_pair: CredentialPair,
    write_pair: CredentialPair,
) -> tuple[SpaceObservationCredential, SpaceObservationCredential]:
    """为空间 project 创建或覆盖 READ + WRITE 两条凭证记录"""
    def defaults(pair: CredentialPair, name: str) -> dict:
        values = {
            "public_key": pair.public_key,
            "upstream_api_key_id": pair.api_key_id or None,
            "secret_hash": hash_secret(pair.secret_key),
            "secret_ciphertext": encrypt_secret(pair.secret_key),
            "name": name,
            "status": 1,
            "gmt_deleted": None,
        }
        return values

    read_defaults = defaults(read_pair, "default-read")
    write_defaults = defaults(write_pair, "default-write")
    read_cred, _ = SpaceObservationCredential.objects.update_or_create(
        space_observation_project=project,
        scope="READ",
        defaults=read_defaults,
    )
    write_cred, _ = SpaceObservationCredential.objects.update_or_create(
        space_observation_project=project,
        scope="WRITE",
        defaults=write_defaults,
    )
    return read_cred, write_cred


def create_space_gateway_project(space, endpoint) -> SpaceObservationProject:
    """Create the local AIVision gateway project without local credentials."""
    project = SpaceObservationProject.objects.create(
        space=space,
        endpoint_config=endpoint,
        tenant_name=endpoint.tenant_name,
        upstream_project_id="",
        upstream_project_name="",
        upstream_project_slug="",
        status=1,
        provision_status=1,
    )
    return project


def reveal_credential(credential: SpaceObservationCredential) -> dict:
    """解密并返回完整的 PK/SK"""
    secret_key = decrypt_secret(credential.secret_ciphertext)
    return {
        "public_key": credential.public_key,
        "secret_key": secret_key,
        "scope": credential.scope,
    }


def _sync_langfuse_datasource_credential(
    project: SpaceObservationProject,
    old_public_key: str,
    new_pair: CredentialPair,
) -> list[tuple[int, dict]]:
    """Keep DataSource copies of the READ key in sync with credential rotation."""
    snapshots = []
    endpoint_host = (project.endpoint_config.base_url or "").rstrip("/")
    if not endpoint_host:
        return snapshots
    if not old_public_key:
        return snapshots
    sources = DataSource.objects.filter(
        datasource_type="traces",
        source_system="langfuse",
        gmt_deleted__isnull=True,
    )
    for datasource_id, initial_config in sources.order_by("pk").values_list("pk", "config"):
        if not isinstance(initial_config, dict) or (
            initial_config.get("langfuse_public_key") != old_public_key
            or str(initial_config.get("langfuse_host") or "").rstrip("/") != endpoint_host
        ):
            continue
        datasource = sources.select_for_update().filter(pk=datasource_id).first()
        if datasource is None or not isinstance(datasource.config, dict):
            continue
        config = datasource.config
        if (
            config.get("langfuse_public_key") != old_public_key
            or str(config.get("langfuse_host") or "").rstrip("/") != endpoint_host
        ):
            continue
        snapshots.append((datasource.pk, dict(config)))
        updated = dict(config)
        updated["langfuse_public_key"] = new_pair.public_key
        updated["langfuse_secret_key"] = new_pair.secret_key
        datasource.config = updated
        datasource.save(update_fields=["config", "gmt_modified"])
    return snapshots


def _upsert_upstream_key_cleanup(
    project: SpaceObservationProject,
    api_key_id: str,
    public_key: str,
    detail: str,
) -> ObservationUpstreamKeyCleanup:
    cleanup, created = ObservationUpstreamKeyCleanup.objects.get_or_create(
        endpoint_config=project.endpoint_config,
        upstream_project_id=project.upstream_project_id,
        public_key=public_key,
        defaults={
            "upstream_api_key_id": api_key_id,
            "status": 1,
            "last_error": detail,
        },
    )
    if created:
        return cleanup
    if api_key_id:
        cleanup.upstream_api_key_id = api_key_id
    cleanup.last_error = detail
    cleanup.save(
        update_fields=[
            "upstream_api_key_id",
            "last_error",
            "gmt_modified",
        ]
    )
    ObservationUpstreamKeyCleanup.objects.filter(
        pk=cleanup.pk,
        status=0,
    ).update(status=1, gmt_modified=timezone.now())
    return cleanup


def _record_upstream_key_cleanup(
    project: SpaceObservationProject,
    api_key_id: str,
    public_key: str,
    detail: str,
) -> None:
    _upsert_upstream_key_cleanup(project, api_key_id, public_key, detail)
    logger.warning("Retained upstream observation key cleanup record")


def _try_record_upstream_key_cleanup(
    project: SpaceObservationProject,
    api_key_id: str,
    public_key: str,
    detail: str,
) -> None:
    try:
        _record_upstream_key_cleanup(project, api_key_id, public_key, detail)
    except Exception:
        logger.exception("Failed to retain upstream observation key cleanup record")


def _stage_upstream_key_cleanup(
    project: SpaceObservationProject,
    api_key_id: str,
    public_key: str,
) -> None:
    _upsert_upstream_key_cleanup(
        project,
        api_key_id,
        public_key,
        "old-key-revocation-pending",
    )


def _try_clear_upstream_key_cleanup(
    project: SpaceObservationProject,
    public_key: str,
) -> None:
    try:
        ObservationUpstreamKeyCleanup.objects.filter(
            endpoint_config=project.endpoint_config,
            upstream_project_id=project.upstream_project_id,
            public_key=public_key,
        ).delete()
    except Exception:
        logger.exception("Failed to clear upstream observation key cleanup record")


def _cleanup_replacement_upstream_key(
    project: SpaceObservationProject,
    provider: CredentialProvider,
    api_key_id: str,
    public_key: str,
    original_error: Exception,
) -> None:
    """Remove the replacement key or retain its ID for later reconciliation."""
    try:
        removed = provider.delete_api_key(project.upstream_project_id, api_key_id)
    except Exception:
        removed = False
        logger.warning("Failed to clean up new upstream observation key")
    if removed:
        return

    verification_error = ""
    remaining_key_id = ""
    try:
        remaining_key_id = provider.find_api_key_id(
            project.upstream_project_id, public_key
        )
    except Exception as exc:
        verification_error = type(exc).__name__
    if not remaining_key_id and not verification_error:
        return

    detail = type(original_error).__name__
    if verification_error:
        detail = f"{detail}; verification={verification_error}"
    _record_upstream_key_cleanup(project, api_key_id, public_key, detail)


def _reconcile_failed_replacement(
    credential_id: int,
    project: SpaceObservationProject,
    provider: CredentialProvider,
    api_key_id: str,
    public_key: str,
    original_error: Exception,
) -> bool:
    """Return True when the replacement is durably committed."""
    try:
        state = (
            SpaceObservationCredential.objects.filter(pk=credential_id)
            .values("public_key", "upstream_api_key_id")
            .first()
        )
    except Exception as exc:
        _record_upstream_key_cleanup(
            project,
            api_key_id,
            public_key,
            f"{type(original_error).__name__}; state=unreadable:{type(exc).__name__}",
        )
        return False

    if state is not None and state["public_key"] == public_key:
        if (state["upstream_api_key_id"] or "") == api_key_id:
            return True
        _record_upstream_key_cleanup(
            project,
            api_key_id,
            public_key,
            f"{type(original_error).__name__}; state=partial",
        )
        return False

    _cleanup_replacement_upstream_key(
        project,
        provider,
        api_key_id,
        public_key,
        original_error,
    )
    return False


def _restore_rotated_credential(
    credential_id: int,
    project: SpaceObservationProject,
    old_values: dict,
    old_api_key_id: str,
    datasource_snapshots: list[tuple[int, dict]],
    new_api_key_id: str,
    new_public_key: str,
) -> bool:
    """Restore the pre-rotation state after an old-key revocation failure."""
    old_public_key = old_values.get("public_key", "")
    try:
        with transaction.atomic():
            space = (
                Space.objects.select_for_update()
                .filter(pk=project.space_id)
                .first()
            )
            if (
                space is None
                or space.status != 1
                or space.gmt_deleted is not None
            ):
                return False
            current = SpaceObservationCredential.objects.select_for_update().get(
                pk=credential_id
            )
            if (
                current.public_key != new_public_key
                or (current.upstream_api_key_id or "") != new_api_key_id
            ):
                return False
            replacement_secret = (
                decrypt_secret(current.secret_ciphertext)
                if datasource_snapshots
                else None
            )
            datasource_updates = []
            if datasource_snapshots:
                snapshots_by_id = {
                    datasource_id: old_config
                    for datasource_id, old_config in datasource_snapshots
                }
                locked_datasources = (
                    DataSource.objects.select_for_update()
                    .filter(
                        pk__in=sorted(snapshots_by_id),
                        datasource_type="traces",
                        source_system="langfuse",
                        gmt_deleted__isnull=True,
                    )
                    .order_by("pk")
                )
                for datasource in locked_datasources:
                    old_config = snapshots_by_id[datasource.pk]
                    config = (
                        datasource.config
                        if isinstance(datasource.config, dict)
                        else {}
                    )
                    if (
                        config.get("langfuse_public_key") != new_public_key
                        or config.get("langfuse_secret_key")
                        != replacement_secret
                        or config.get("langfuse_host")
                        != old_config.get("langfuse_host")
                        or config.get("langfuse_project_id")
                        != old_config.get("langfuse_project_id")
                    ):
                        continue
                    restored = dict(config)
                    for field in _LANGFUSE_CREDENTIAL_FIELDS:
                        if field in old_config:
                            restored[field] = old_config[field]
                        else:
                            restored.pop(field, None)
                    datasource_updates.append((datasource, restored))

            cleanup = (
                ObservationUpstreamKeyCleanup.objects.select_for_update()
                .filter(
                    endpoint_config_id=project.endpoint_config_id,
                    upstream_project_id=project.upstream_project_id,
                    public_key=old_public_key,
                )
                .first()
            )
            if cleanup is None or cleanup.status != 1:
                # A cleanup worker may have claimed the old key before this
                # restore started. Its revocation attempt may have succeeded,
                # so keep the replacement instead of restoring the old key.
                return False
            for field, value in old_values.items():
                setattr(current, field, value)
            current.save(update_fields=[*old_values, "gmt_modified"])
            for datasource, restored in datasource_updates:
                datasource.config = restored
                datasource.save(update_fields=["config", "gmt_modified"])
            cleanup.delete()
    except Exception:
        logger.exception("Failed to restore the previous observation credential")
        return False
    return True


def _revoke_old_upstream_key_after_commit(
    credential_id: int,
    project: SpaceObservationProject,
    provider: CredentialProvider,
    old_api_key_id: str,
    old_public_key: str,
    old_values: dict,
    datasource_snapshots: list[tuple[int, dict]],
    new_api_key_id: str,
    new_public_key: str,
) -> bool:
    """Revoke the old key after the replacement is durable.

    Returns False when the old key may still be valid and its revocation was
    retained for a later retry. Raises when the rotation itself was rolled back.
    """
    revocation_error = CredentialRevocationError(
        "failed to revoke old upstream observation key"
    )
    revoked = False
    try:
        revoked = provider.delete_api_key(project.upstream_project_id, old_api_key_id)
    except Exception:
        logger.warning("Failed to revoke old upstream observation key")
    if revoked:
        _try_clear_upstream_key_cleanup(project, old_public_key)
        return True

    try:
        remaining_key_id = provider.find_api_key_id(
            project.upstream_project_id, old_public_key
        )
    except Exception as exc:
        _try_record_upstream_key_cleanup(
            project,
            old_api_key_id,
            old_public_key,
            f"old-key-revocation-unconfirmed:{type(exc).__name__}",
        )
        return False
    if not remaining_key_id:
        _try_clear_upstream_key_cleanup(project, old_public_key)
        return True

    if _restore_rotated_credential(
        credential_id,
        project,
        old_values,
        old_api_key_id,
        datasource_snapshots,
        new_api_key_id,
        new_public_key,
    ):
        try:
            _cleanup_replacement_upstream_key(
                project,
                provider,
                new_api_key_id,
                new_public_key,
                revocation_error,
            )
        except Exception:
            logger.exception(
                "Failed to clean up the replacement observation key"
            )
        raise revocation_error

    try:
        state = (
            SpaceObservationCredential.objects.filter(pk=credential_id)
            .values("public_key")
            .first()
        )
    except Exception:
        state = None
    if state is not None and state["public_key"] == old_public_key:
        _try_clear_upstream_key_cleanup(project, old_public_key)
        try:
            _cleanup_replacement_upstream_key(
                project,
                provider,
                new_api_key_id,
                new_public_key,
                revocation_error,
            )
        except Exception:
            logger.exception(
                "Failed to clean up the replacement observation key"
            )
        raise revocation_error

    _try_record_upstream_key_cleanup(
        project,
        old_api_key_id,
        old_public_key,
        "old-key-revocation-unconfirmed-after-restore",
    )
    return False


def _replacement_is_current(credential_id: int, public_key: str) -> bool:
    """Check that a concurrent rotation did not supersede this replacement."""
    try:
        current_public_key = (
            SpaceObservationCredential.objects.filter(pk=credential_id)
            .values_list("public_key", flat=True)
            .first()
        )
    except Exception:
        logger.exception("Failed to verify the current observation credential")
        return True
    return current_public_key == public_key


def _provider_for_cleanup(
    endpoint,
) -> LangfuseCredentialProvider:
    return LangfuseCredentialProvider(
        base_url=endpoint.base_url,
        admin_public_key=endpoint.admin_public_key or "",
        admin_secret_ciphertext=endpoint.admin_secret_ciphertext or "",
    )


def _unclaimed_or_expired_cleanup():
    # The database clock is shared by all workers.
    return Q(claim_expires_at__isnull=True) | Q(claim_expires_at__lte=Now())


def _owned_cleanup_claim(cleanup_id: int, claim_token: str):
    return ObservationUpstreamKeyCleanup.objects.filter(
        pk=cleanup_id,
        status=2,
        claim_token=claim_token,
        claim_expires_at__gt=Now(),
        gmt_deleted__isnull=True,
    )


def _pending_upstream_key_cleanup_ids(limit: int) -> list[int]:
    # Processed rows get a fresh gmt_modified, so skipped or failed records
    # move behind rows that have not been attempted yet. This lets bounded
    # batches advance through the queue instead of retrying the same oldest
    # unresolved keys forever.
    return list(
        ObservationUpstreamKeyCleanup.objects.filter(
            status__in=(1, 2),
            gmt_deleted__isnull=True,
        )
        .filter(_unclaimed_or_expired_cleanup())
        .order_by("gmt_modified", "gmt_create", "pk")
        .values_list("pk", flat=True)[:limit]
    )


def _cleanup_key_is_current(record: ObservationUpstreamKeyCleanup) -> bool:
    """Return True when local configuration still references the queued key."""
    if record.upstream_api_key_id and SpaceObservationCredential.objects.filter(
        status=1,
        gmt_deleted__isnull=True,
        upstream_api_key_id=record.upstream_api_key_id,
    ).exists():
        return True
    if record.public_key and SpaceObservationCredential.objects.filter(
        status=1,
        gmt_deleted__isnull=True,
        public_key=record.public_key,
    ).exists():
        return True
    if not record.public_key:
        return False

    for datasource in DataSource.objects.filter(
        datasource_type="traces",
        source_system="langfuse",
        gmt_deleted__isnull=True,
    ):
        config = datasource.config if isinstance(datasource.config, dict) else {}
        if config.get("langfuse_public_key") == record.public_key:
            return True
    return False


def retry_pending_upstream_key_cleanups(
    provider_factory=None,
    limit: int = 100,
) -> dict[str, int]:
    """Retry upstream key revocations that were not confirmed.

    Each record is re-read under a row lock before use so a concurrent
    credential restore can win the race safely. Before sending DELETE, the
    worker durably claims the record (status 2), which prevents a concurrent
    rollback from restoring a key whose deletion may have succeeded. A bounded
    lease excludes a second worker and lets a crashed claim be retried; the
    claim token fences writes from a worker whose lease was taken over. A record
    is cleared only after the upstream key listing confirms that the public key
    is gone, and a key still referenced by local configuration is never
    deleted. Unresolved records remain pending with an updated attempt count
    and last error so operators can investigate.
    """
    summary = {"attempted": 0, "resolved": 0, "pending": 0}
    for cleanup_id in _pending_upstream_key_cleanup_ids(limit):
        with transaction.atomic():
            record = (
                ObservationUpstreamKeyCleanup.objects.select_for_update()
                .filter(
                    pk=cleanup_id,
                    status__in=(1, 2),
                    gmt_deleted__isnull=True,
                )
                .first()
            )
            # Refresh eligibility after waiting for a row lock.
            if record is None or not ObservationUpstreamKeyCleanup.objects.filter(
                _unclaimed_or_expired_cleanup(), pk=cleanup_id
            ).exists():
                continue
            summary["attempted"] += 1
            if _cleanup_key_is_current(record):
                record.attempts = (record.attempts or 0) + 1
                record.last_error = "key-is-current"
                record.save(
                    update_fields=[
                        "attempts",
                        "last_error",
                        "gmt_modified",
                    ]
                )
                summary["pending"] += 1
                continue

            claim_token = secrets.token_hex(16)
            ObservationUpstreamKeyCleanup.objects.filter(pk=cleanup_id).update(
                status=2,
                claim_token=claim_token,
                claim_expires_at=Now() + _CLEANUP_LEASE,
                attempts=F("attempts") + 1,
                last_error="revocation-claimed",
                gmt_modified=Now(),
            )
            upstream_project_id = record.upstream_project_id
            upstream_api_key_id = record.upstream_api_key_id
            public_key = record.public_key

        owned_claim = _owned_cleanup_claim(cleanup_id, claim_token)
        try:
            endpoint = record.endpoint_config
            provider = (
                provider_factory(endpoint)
                if provider_factory
                else _provider_for_cleanup(endpoint)
            )
        except Exception as exc:
            # Leave a bad endpoint visible to operators without aborting the
            # batch or starving later records after a worker restart.
            if owned_claim.update(
                last_error=f"provider={type(exc).__name__}",
                claim_token=None,
                claim_expires_at=None,
                gmt_modified=Now(),
            ):
                summary["pending"] += 1
            continue

        errors: list[str] = []
        resolved_api_key_id = upstream_api_key_id
        confirmed_absent = False
        if not resolved_api_key_id and public_key:
            try:
                resolved_api_key_id = provider.find_api_key_id(
                    upstream_project_id,
                    public_key,
                )
            except Exception as exc:
                errors.append(f"id-lookup={type(exc).__name__}")
            else:
                confirmed_absent = not resolved_api_key_id

        if resolved_api_key_id and resolved_api_key_id != upstream_api_key_id:
            # Persist the resolved ID before deletion so a later retry can
            # verify the key is gone even if this process stops mid-cleanup.
            updated = owned_claim.update(
                upstream_api_key_id=resolved_api_key_id,
                gmt_modified=Now(),
            )
            if not updated:
                continue

        removed = False
        remaining_key_id = None
        lookup_succeeded = False
        if resolved_api_key_id:
            if not owned_claim.exists():
                continue
            try:
                removed = bool(
                    provider.delete_api_key(
                        upstream_project_id,
                        resolved_api_key_id,
                    )
                )
            except Exception as exc:
                errors.append(f"delete={type(exc).__name__}")

            if public_key:
                try:
                    remaining_key_id = provider.find_api_key_id(
                        upstream_project_id,
                        public_key,
                    )
                except Exception as exc:
                    errors.append(f"lookup={type(exc).__name__}")
                else:
                    lookup_succeeded = True

        with transaction.atomic():
            current = owned_claim.select_for_update().first()
            if current is not None and not owned_claim.exists():
                # A lock wait can outlive the lease, even before takeover.
                current = None
            if current is None:
                continue
            if confirmed_absent or (public_key and lookup_succeeded and not remaining_key_id):
                current.delete()
                summary["resolved"] += 1
                continue
            if not public_key and resolved_api_key_id and removed:
                current.delete()
                summary["resolved"] += 1
                continue
            if resolved_api_key_id and public_key and lookup_succeeded:
                errors.append("old-key-still-present")
            elif not public_key:
                errors.append("old-key-unverified")

            update_fields = [
                "last_error",
                "claim_token",
                "claim_expires_at",
                "gmt_modified",
            ]
            current.claim_token = None
            current.claim_expires_at = None
            if resolved_api_key_id and (
                resolved_api_key_id != current.upstream_api_key_id
            ):
                current.upstream_api_key_id = resolved_api_key_id
                update_fields.append("upstream_api_key_id")
            current.last_error = "; ".join(errors)
            current.save(update_fields=update_fields)
            summary["pending"] += 1
    return summary


def regenerate_credential(
    credential: SpaceObservationCredential,
    provider: CredentialProvider | None = None,
) -> dict:
    """
    重新生成凭证，兼容两种模式：
    - 有 upstream_project_id：调 Provider 在 Langfuse 侧创建新 Key
    - 无 upstream_project_id（本地 Gateway 模式）：本地重新生成随机 Key

    返回新生成的完整 Key（仅本次返回）。
    """
    snapshot = (
        SpaceObservationCredential.objects.select_related(
            "space_observation_project__endpoint_config",
            "space_observation_project__space",
        ).get(
            pk=credential.pk,
            status=1,
            gmt_deleted__isnull=True,
        )
    )
    project = snapshot.space_observation_project
    endpoint = project.endpoint_config
    if project.space.status != 1 or project.space.gmt_deleted is not None:
        raise CredentialRevocationError(
            "observation credential space is not active"
        )
    old_public_key = snapshot.public_key
    old_api_key_id = snapshot.upstream_api_key_id or ""
    old_values = {
        "public_key": snapshot.public_key,
        "secret_hash": snapshot.secret_hash,
        "secret_ciphertext": snapshot.secret_ciphertext,
        "upstream_api_key_id": snapshot.upstream_api_key_id,
        "rotated_at": snapshot.rotated_at,
    }
    snapshot_scope = snapshot.scope.upper()
    snapshot_project = {
        "pk": project.pk,
        "space_id": project.space_id,
        "endpoint_config_id": project.endpoint_config_id,
        "upstream_project_id": project.upstream_project_id or "",
        "endpoint": (
            endpoint.pk,
            endpoint.base_url,
            endpoint.admin_public_key or "",
            endpoint.admin_secret_ciphertext or "",
        ),
    }
    replacement: tuple[str, str] | None = None
    rotation_result: dict | None = None
    datasource_snapshots: list[tuple[int, dict]] = []
    try:
        if snapshot_project["upstream_project_id"]:
            if not provider:
                raise ValueError("upstream 模式需要提供 CredentialProvider")
            if not old_api_key_id:
                old_api_key_id = provider.find_api_key_id(
                    snapshot_project["upstream_project_id"], old_public_key
                )
            new_pair = provider.create_api_key(
                snapshot_project["upstream_project_id"]
            )
            if not new_pair.api_key_id:
                try:
                    new_pair.api_key_id = provider.find_api_key_id(
                        snapshot_project["upstream_project_id"],
                        new_pair.public_key,
                    )
                except Exception as exc:
                    raise CredentialKeyIdUnavailable(
                        new_pair.public_key,
                        f"id-lookup={type(exc).__name__}",
                    ) from exc
            if not new_pair.api_key_id:
                raise CredentialKeyIdUnavailable(
                    new_pair.public_key,
                    "id-not-found",
                )
            replacement = (new_pair.api_key_id, new_pair.public_key)
        else:
            if snapshot_scope == "READ":
                new_pair = _new_gateway_credential_pair(
                    "pk_aiv_read", "sk_aiv_read"
                )
            else:
                new_pair = _new_gateway_credential_pair(
                    "pk_aiv_write", "sk_aiv_write"
                )
    except CredentialKeyIdUnavailable as exc:
        _try_record_upstream_key_cleanup(
            project,
            "",
            exc.public_key,
            f"new-key-id-unresolved:{exc.detail}",
        )
        raise

    try:
        with transaction.atomic():
            locked_space = (
                Space.objects.select_for_update()
                .filter(pk=snapshot_project["space_id"])
                .first()
            )
            if (
                locked_space is None
                or locked_space.status != 1
                or locked_space.gmt_deleted is not None
            ):
                raise CredentialRevocationError(
                    "observation credential space is not active"
                )
            locked = SpaceObservationCredential.objects.select_for_update().get(
                pk=credential.pk
            )
            if locked.status != 1 or locked.gmt_deleted is not None:
                raise CredentialRevocationError(
                    "observation credential is not active"
                )
            if (
                locked.scope.upper() != snapshot_scope
                or {
                    "public_key": locked.public_key,
                    "secret_hash": locked.secret_hash,
                    "secret_ciphertext": locked.secret_ciphertext,
                    "upstream_api_key_id": locked.upstream_api_key_id,
                    "rotated_at": locked.rotated_at,
                }
                != old_values
            ):
                raise CredentialRevocationError(
                    "observation credential changed during rotation"
                )
            locked_project = (
                SpaceObservationProject.objects.select_related(
                    "endpoint_config"
                )
                .filter(
                    pk=snapshot_project["pk"],
                    space_id=snapshot_project["space_id"],
                    gmt_deleted__isnull=True,
                )
                .first()
            )
            if locked_project is None:
                raise CredentialRevocationError(
                    "observation project is not active"
                )
            locked_endpoint = locked_project.endpoint_config
            if (
                locked_project.endpoint_config_id
                != snapshot_project["endpoint_config_id"]
                or (locked_project.upstream_project_id or "")
                != snapshot_project["upstream_project_id"]
                or (
                    locked_endpoint.pk,
                    locked_endpoint.base_url,
                    locked_endpoint.admin_public_key or "",
                    locked_endpoint.admin_secret_ciphertext or "",
                )
                != snapshot_project["endpoint"]
            ):
                raise CredentialRevocationError(
                    "observation project changed during rotation"
                )
            project = locked_project
            locked.public_key = new_pair.public_key
            locked.secret_hash = hash_secret(new_pair.secret_key)
            locked.secret_ciphertext = encrypt_secret(new_pair.secret_key)
            locked.upstream_api_key_id = new_pair.api_key_id or ""
            locked.rotated_at = timezone.now()
            locked.save(
                update_fields=[
                    "public_key",
                    "secret_hash",
                    "secret_ciphertext",
                    "upstream_api_key_id",
                    "rotated_at",
                    "gmt_modified",
                ]
            )
            rotation_result = {
                "public_key": new_pair.public_key,
                "secret_key": new_pair.secret_key,
                "scope": locked.scope,
            }
            if snapshot_scope == "READ":
                datasource_snapshots = _sync_langfuse_datasource_credential(
                    project, old_public_key, new_pair
                )
            if project.upstream_project_id and old_api_key_id:
                _stage_upstream_key_cleanup(
                    project, old_api_key_id, old_public_key
                )
    except Exception as exc:
        if not replacement:
            raise
        try:
            committed = _reconcile_failed_replacement(
                credential.pk,
                project,
                provider,
                *replacement,
                original_error=exc,
            )
        except Exception:
            logger.exception(
                "Failed to reconcile the upstream observation key replacement"
            )
            raise exc
        if not committed:
            raise

    revocation_confirmed = True
    if project.upstream_project_id and old_api_key_id and replacement:
        revocation_confirmed = _revoke_old_upstream_key_after_commit(
            credential.pk,
            project,
            provider,
            old_api_key_id,
            old_public_key,
            old_values,
            datasource_snapshots,
            *replacement,
        )
    if replacement and not _replacement_is_current(credential.pk, replacement[1]):
        raise CredentialRevocationError(
            "observation credential changed during rotation"
        )
    if not revocation_confirmed:
        raise CredentialRevocationPending(
            "old upstream observation key revocation is pending",
            rotation_result,
        )
    return rotation_result


def mask_public_key(public_key: str) -> str:
    """脱敏展示 public_key：保留前 8 位 + ***"""
    if len(public_key) <= 8:
        return public_key
    return f"{public_key[:8]}{'*' * 8}"
