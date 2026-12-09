"""Read variant references without rewriting AutoTune's exported YAML."""

import re

from baseline_hub.publishing_errors import PublishingError


def variant_references(variants):
    """Include published, unchanged variants even when they have no exported file.

    AutoTune owns variant identities, versions and tuning references. The Hub
    must commit the returned files verbatim, rather than allocate new identities.
    """
    references = {}
    for variant in variants:
        if not isinstance(variant, dict):
            raise PublishingError("Export contains an invalid variant")
        ident = variant.get("id")
        version = variant.get("version")
        if not isinstance(ident, str) or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,62}", ident):
            raise PublishingError("Export contains an invalid variant ID")
        if ident in references:
            raise PublishingError("Export contains duplicate variant IDs")
        if not isinstance(version, str) or not version:
            raise PublishingError("Export contains an invalid variant version")
        references[ident] = (ident, version)
    return references
