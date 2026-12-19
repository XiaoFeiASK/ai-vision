ONBOARDING_SOURCE_METADATA_KEY = "onboarding_source"
PILOT_APP_ID_METADATA_KEY = "pilot_app_id"
ONBOARDING_SOURCE_NATIVE = "native"
ONBOARDING_SOURCE_PILOT = "pilot"


def reconcile_agent_onboarding_metadata(
    existing_metadata,
    incoming_metadata=None,
    *,
    source=None,
):
    """Merge metadata while keeping the latest confirmed source coherent."""
    metadata = dict(existing_metadata) if isinstance(existing_metadata, dict) else {}
    if isinstance(incoming_metadata, dict):
        metadata.update(incoming_metadata)

    resolved_source = (
        source if source is not None else metadata.get(ONBOARDING_SOURCE_METADATA_KEY)
    )
    if resolved_source == ONBOARDING_SOURCE_NATIVE:
        metadata[ONBOARDING_SOURCE_METADATA_KEY] = ONBOARDING_SOURCE_NATIVE
        metadata.pop(PILOT_APP_ID_METADATA_KEY, None)
    elif resolved_source == ONBOARDING_SOURCE_PILOT:
        metadata[ONBOARDING_SOURCE_METADATA_KEY] = ONBOARDING_SOURCE_PILOT
        pilot_app_id = metadata.get(PILOT_APP_ID_METADATA_KEY)
        if not isinstance(pilot_app_id, str) or not pilot_app_id:
            metadata.pop(PILOT_APP_ID_METADATA_KEY, None)
    return metadata
