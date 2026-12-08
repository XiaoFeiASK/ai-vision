"""
凭证管理服务。

负责 hash 比对、加密解密、凭证记录创建和重新生成。
"""

import base64
import hashlib
import hmac
import logging
import secrets

from cryptography.fernet import Fernet, MultiFernet
from django.conf import settings
from django.db import transaction
from django.utils import timezone

from apps.core.models import (
    ObservationUpstreamKeyCleanup,
    SpaceObservationCredential,
    SpaceObservationProject,
)
from apps.core.services.credential_provider import (
    CredentialPair,
    CredentialProvider,
    LangfuseCredentialProvider,
)

logger = logging.getLogger(__name__)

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
            "secret_hash": hash_secret(pair.secret_key),
            "secret_ciphertext": encrypt_secret(pair.secret_key),
            "name": name,
            "status": 1,
            "gmt_deleted": None,
        }
        if pair.api_key_id:
            values["upstream_api_key_id"] = pair.api_key_id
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
    from apps.core.models import DataSource

    snapshots = []
    endpoint_host = (project.endpoint_config.base_url or "").rstrip("/")
    if not endpoint_host:
        return snapshots
    for datasource in DataSource.objects.filter(
        datasource_type="traces",
        source_system="langfuse",
        gmt_deleted__isnull=True,
    ):
        config = datasource.config if isinstance(datasource.config, dict) else {}
        datasource_host = str(config.get("langfuse_host") or "").rstrip("/")
        if datasource_host != endpoint_host:
            continue
        if not old_public_key or config.get("langfuse_public_key") != old_public_key:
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
    old_public_key: str,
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

    if state is not None and state["public_key"] == old_public_key:
        _cleanup_replacement_upstream_key(
            project,
            provider,
            api_key_id,
            public_key,
            original_error,
        )
        return False

    _record_upstream_key_cleanup(
        project,
        api_key_id,
        public_key,
        f"{type(original_error).__name__}; state=unknown",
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
    from apps.core.models import DataSource

    old_public_key = old_values.get("public_key", "")
    try:
        with transaction.atomic():
            cleanup = (
                ObservationUpstreamKeyCleanup.objects.select_for_update()
                .filter(
                    endpoint_config=project.endpoint_config,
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
            current = SpaceObservationCredential.objects.select_for_update().get(
                pk=credential_id
            )
            if (
                current.public_key != new_public_key
                or (current.upstream_api_key_id or "") != new_api_key_id
            ):
                return False
            for field, value in old_values.items():
                setattr(current, field, value)
            current.save(update_fields=[*old_values, "gmt_modified"])
            for datasource_id, old_config in datasource_snapshots:
                try:
                    datasource = DataSource.objects.select_for_update().get(
                        pk=datasource_id
                    )
                except DataSource.DoesNotExist:
                    continue
                config = (
                    datasource.config
                    if isinstance(datasource.config, dict)
                    else {}
                )
                if config.get("langfuse_public_key") != new_public_key:
                    continue
                datasource.config = old_config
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

    from apps.core.models import DataSource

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
    rollback from restoring a key whose deletion may have succeeded. A record
    is cleared only after the upstream key listing confirms that the public key
    is gone, and a key still referenced by local configuration is never
    deleted. Unresolved records remain pending with an updated attempt count
    and last error so operators can investigate.
    """
    summary = {"attempted": 0, "resolved": 0, "pending": 0}
    for cleanup_id in _pending_upstream_key_cleanup_ids(limit):
        claimed = None
        with transaction.atomic():
            record = (
                ObservationUpstreamKeyCleanup.objects.select_for_update()
                .select_related("endpoint_config")
                .filter(
                    pk=cleanup_id,
                    status__in=(1, 2),
                    gmt_deleted__isnull=True,
                )
                .first()
            )
            if record is None:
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

            endpoint = record.endpoint_config
            provider = (
                provider_factory(endpoint)
                if provider_factory
                else _provider_for_cleanup(endpoint)
            )
            record.status = 2
            record.last_error = "revocation-claimed"
            record.save(
                update_fields=["status", "attempts", "last_error", "gmt_modified"]
            )
            claimed = (
                record.upstream_project_id,
                record.upstream_api_key_id,
                record.public_key,
                provider,
            )

        if claimed is None:
            continue
        upstream_project_id, upstream_api_key_id, public_key, provider = claimed
        errors: list[str] = []
        resolved_api_key_id = upstream_api_key_id
        if not resolved_api_key_id:
            try:
                resolved_api_key_id = provider.find_api_key_id(
                    upstream_project_id,
                    public_key,
                )
            except Exception as exc:
                errors.append(f"id-lookup={type(exc).__name__}")
            else:
                if not resolved_api_key_id:
                    errors.append("id-not-found")

        if resolved_api_key_id and resolved_api_key_id != upstream_api_key_id:
            # Persist the resolved ID before deletion so a later retry can
            # verify the key is gone even if this process stops mid-cleanup.
            ObservationUpstreamKeyCleanup.objects.filter(
                pk=cleanup_id,
                status=2,
            ).update(
                upstream_api_key_id=resolved_api_key_id,
                gmt_modified=timezone.now(),
            )

        removed = False
        remaining_key_id = None
        lookup_succeeded = False
        if resolved_api_key_id:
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
            current = (
                ObservationUpstreamKeyCleanup.objects.select_for_update()
                .filter(pk=cleanup_id, status=2, gmt_deleted__isnull=True)
                .first()
            )
            if current is None:
                summary["resolved"] += 1
                continue
            if (
                resolved_api_key_id
                and public_key
                and lookup_succeeded
                and not remaining_key_id
            ):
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
                "attempts",
                "last_error",
                "gmt_modified",
            ]
            if resolved_api_key_id and (
                resolved_api_key_id != current.upstream_api_key_id
            ):
                current.upstream_api_key_id = resolved_api_key_id
                update_fields.append("upstream_api_key_id")
            current.attempts = (current.attempts or 0) + 1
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
    rotation_result: dict | None = None
    replacement: tuple[str, str] | None = None
    old_values: dict = {}
    datasource_snapshots: list[tuple[int, dict]] = []
    try:
        with transaction.atomic():
            locked = (
                SpaceObservationCredential.objects.select_for_update()
                .select_related(
                    "space_observation_project__endpoint_config",
                )
                .get(
                    pk=credential.pk,
                    status=1,
                    gmt_deleted__isnull=True,
                )
            )
            project = locked.space_observation_project
            old_public_key = locked.public_key
            old_api_key_id = locked.upstream_api_key_id or ""
            old_values = {
                "public_key": locked.public_key,
                "secret_hash": locked.secret_hash,
                "secret_ciphertext": locked.secret_ciphertext,
                "upstream_api_key_id": locked.upstream_api_key_id,
                "rotated_at": locked.rotated_at,
            }

            if project.upstream_project_id:
                if not provider:
                    raise ValueError("upstream 模式需要提供 CredentialProvider")
                if not old_api_key_id:
                    old_api_key_id = provider.find_api_key_id(
                        project.upstream_project_id, old_public_key
                    )
                new_pair = provider.create_api_key(project.upstream_project_id)
                if not new_pair.api_key_id:
                    try:
                        new_pair.api_key_id = provider.find_api_key_id(
                            project.upstream_project_id,
                            new_pair.public_key,
                        )
                    except Exception as exc:
                        raise CredentialKeyIdUnavailable(
                            new_pair.public_key,
                            f"id-lookup={type(exc).__name__}",
                        ) from exc
                if new_pair.api_key_id:
                    replacement = (new_pair.api_key_id, new_pair.public_key)
                else:
                    raise CredentialKeyIdUnavailable(
                        new_pair.public_key,
                        "id-not-found",
                    )
            else:
                scope = locked.scope.upper()
                if scope == "READ":
                    new_pair = _new_gateway_credential_pair(
                        "pk_aiv_read", "sk_aiv_read"
                    )
                else:
                    new_pair = _new_gateway_credential_pair(
                        "pk_aiv_write", "sk_aiv_write"
                    )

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
            if locked.scope.upper() == "READ":
                datasource_snapshots = _sync_langfuse_datasource_credential(
                    project, old_public_key, new_pair
                )
            if project.upstream_project_id and old_api_key_id:
                _stage_upstream_key_cleanup(
                    project, old_api_key_id, old_public_key
                )
    except CredentialKeyIdUnavailable as exc:
        _try_record_upstream_key_cleanup(
            project,
            "",
            exc.public_key,
            f"new-key-id-unresolved:{exc.detail}",
        )
        raise
    except Exception as exc:
        if not replacement:
            raise
        try:
            committed = _reconcile_failed_replacement(
                credential.pk,
                project,
                provider,
                *replacement,
                old_public_key,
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
