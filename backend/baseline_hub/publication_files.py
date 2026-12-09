"""Prepare server-generated exports against the GitHub review commit."""

import re

import yaml
from fastapi import HTTPException

from baseline_hub.catalog import CatalogFile
from baseline_hub.catalog_exports import preview_export
from baseline_hub.catalog_yaml import load_catalog_yaml
from baseline_hub.export_files import export_files
from baseline_hub.publication_metadata import merge_metadata
from baseline_hub.publication_reports import name_reports
from baseline_hub.publication_variants import variant_references
from baseline_hub.publication_yaml import filter_variant_values, is_variant_yaml
from baseline_hub.publishing import PublishingError, changes


def _same_yaml_value(left, right):
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        keys = {(type(key), key) for key in left}
        return keys == {(type(key), key) for key in right} and all(
            _same_yaml_value(left[key], right[key]) for key in left
        )
    if isinstance(left, list):
        return len(left) == len(right) and all(
            _same_yaml_value(a, b) for a, b in zip(left, right, strict=True)
        )
    return left == right


def _published_equivalent_version(github, snapshot, path, candidate):
    if path not in snapshot["paths"]:
        return None
    try:
        published = load_catalog_yaml(github.blob(snapshot["paths"][path]))
    except (yaml.YAMLError, ValueError):
        return None
    if not isinstance(published, dict) or not isinstance(published.get("version"), str):
        return None
    version = published["version"]
    if _same_yaml_value(candidate | {"version": version}, published):
        return version
    return None


def prepare_files(github, snapshot, exported, source, http):
    name = exported.get("name", "")
    if not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,127}", name):
        raise PublishingError("Invalid exported model name")
    existing = github.model(snapshot, name, source.get("hf", "").strip())
    if existing:
        if existing.metadata.get("apiVersion") != "catalog.swiss/v2":
            raise PublishingError("Target model must be migrated to catalog.swiss/v2 first")
        name = existing.name
        # Generate against the canonical identity before merging with the snapshot.
        rebuilt = preview_export(
            http,
            source | {
                "name": name,
                "hf": existing.metadata.get("source", {}).get("hf", ""),
            },
        ).json()
        exported.update(rebuilt)
    if not exported.get("valid"):
        raise HTTPException(422, "; ".join(exported.get("errors") or ["Catalog export is invalid"]))
    references = variant_references(exported.get("variants") or [])
    if source.get("baseline_only") and len(references) != 1:
        raise PublishingError("Baseline-only export must contain exactly one variant")
    files = [CatalogFile(**file) for file in export_files(exported["files"])]
    metadata_path = f"models/{name}/metadata.yaml"
    report_rows = name_reports(files, exported.get("variants") or [], metadata_path)
    if len({file.path for file in files}) != len(files):
        raise PublishingError("Export contains duplicate paths")
    variants = {variant["id"]: variant for variant in exported.get("variants") or []}
    available_references = set()
    reused_versions = {}
    unchanged_paths = set()
    for file in files:
        if not is_variant_yaml(file.kind, file.path):
            continue
        file.text = filter_variant_values(file.text)
        if not existing:
            continue
        candidate = load_catalog_yaml(file.text)
        ident = candidate.get("id") if isinstance(candidate, dict) else None
        variant = variants.get(ident) if isinstance(ident, str) else None
        if variant is None or variant["version"] != candidate.get("version"):
            continue
        version = _published_equivalent_version(github, snapshot, file.path, candidate)
        if version is not None:
            reused_versions[f"{ident}@{variant['version']}"] = f"{ident}@{version}"
            variant.update(version=version, status="unchanged")
            unchanged_paths.add(file.path)
        available_references.add(f"{ident}@{variant['version']}")
    files = [file for file in files if file.path not in unchanged_paths]
    if existing:
        metadata_files = [file for file in files if file.path == metadata_path]
        if len(metadata_files) != 1 or metadata_path not in snapshot["paths"]:
            raise PublishingError("Existing catalog metadata cannot be read safely")
        available_references.update(
            f"{ident}@{variant['version']}" for ident, variant in existing.variants.items()
            if variant.get("version")
        )
        old_text = github.blob(snapshot["paths"][metadata_path])
        metadata_files[0].text = merge_metadata(
            old_text, metadata_files[0].text, source,
            set(existing.variants) | set(references),
            reused_versions=reused_versions, report_rows=report_rows,
            exported_references={f"{ident}@{version}" for ident, version in references.values()},
            available_references=available_references,
        )
    return changes(github, snapshot, files, name), name, exported.get("provenance", [])
