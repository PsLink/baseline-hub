import pytest

from baseline_hub.publication_variants import variant_references
from baseline_hub.publishing_errors import PublishingError


def test_references_include_unchanged_variants_without_files():
    assert variant_references([
        {"id": "base", "version": "1.4.0", "status": "unchanged"},
        {"id": "fast", "version": "1.1.0", "status": "updated"},
    ]) == {"base": ("base", "1.4.0"), "fast": ("fast", "1.1.0")}


@pytest.mark.parametrize("variants", [
    [{"id": "../unsafe", "version": "1.0.0"}],
    [{"id": 42, "version": "1.0.0"}],
    [{"id": "base"}],
    [{"id": "base", "version": "1.0.0"}] * 2,
])
def test_invalid_or_duplicate_references_are_rejected(variants):
    with pytest.raises(PublishingError):
        variant_references(variants)
