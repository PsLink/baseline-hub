"""Merge generated metadata into the exact catalog snapshot under review."""

import re
from copy import deepcopy

import yaml

from baseline_hub.publishing_errors import PublishingError


def _load(text):
    try:
        document = yaml.safe_load(text)
        node = yaml.compose(text)
    except yaml.YAMLError:
        raise PublishingError("Invalid catalog metadata YAML") from None
    if not isinstance(document, dict) or not isinstance(node, yaml.MappingNode):
        raise PublishingError("Invalid catalog metadata")
    keys = [key.value for key, _ in node.value]
    if len(keys) != len(set(keys)) or any(not isinstance(key, str) for key in document):
        raise PublishingError("Duplicate or invalid catalog metadata keys")
    return document, dict((key.value, value) for key, value in node.value)


def _tuning_key(item):
    if not isinstance(item, dict):
        raise PublishingError("Invalid tuning record")
    if item.get("version"):
        return ("version", str(item["version"]))
    if item.get("baseline") and item.get("optimized"):
        return ("variants", str(item["baseline"]), str(item["optimized"]))
    raise PublishingError("Tuning record has no identifiable version or variants")


def _remap(item, fields, versions):
    return item | {
        field: versions[item[field]] for field in fields
        if isinstance(item.get(field), str) and item[field] in versions
    }


def _replace_item(text, node, item):
    # Block mappings may end at the following item. Replace only their tokens
    # so comments between sequence entries stay in the document.
    start = node.start_mark.index
    tokens = [token for token in yaml.scan(text)
              if start <= token.start_mark.index < token.end_mark.index <= node.end_mark.index]
    end = tokens[-1].end_mark.index
    rendered = yaml.safe_dump(item, allow_unicode=True, default_flow_style=True,
                              sort_keys=False, width=100000).strip()
    if isinstance(tokens[0], yaml.AnchorToken):
        rendered = f"&{tokens[0].value} {rendered}"
    trailing_newline = re.search(r"(?:\r?\n)+$", text[start:end])
    if trailing_newline:
        rendered += trailing_newline.group()
    return start, end, rendered


def _apply_edits(text, edits):
    for start, end, replacement in sorted(set(edits), reverse=True):
        text = text[:start] + replacement + text[end:]
    return text


def link_reports(text, names, pairs):
    document, nodes = _load(text)
    selected = {}
    for index, item in enumerate(document.get("tuning", [])):
        if _tuning_key(item)[0] == "variants":
            pair = (item["baseline"], item["optimized"])
            if pair in pairs:
                # AutoTune appends this export's measurements after the history.
                selected[pair] = index
    edits = []
    rows = set()
    for index in selected.values():
        item = document["tuning"][index]
        if item.get("report") in names:
            updated = item | {"report": names[item["report"]]}
            document["tuning"][index] = updated
            edits.append(_replace_item(text, nodes["tuning"].value[index], updated))
            rows.add(index)
    result = _apply_edits(text, edits)
    if edits and _load(result)[0] != document:
        raise PublishingError("Cannot safely update Catalog report references")
    return result, rows


def _new_origins(old, new, versions, exported_references, available_references):
    published = {item["variant"] for item in old}
    added = {}
    for item in new:
        if item["variant"] not in exported_references:
            continue
        origin = _remap(item, ("variant", "from"), versions)
        ref = origin["variant"]
        if ref in published or ref not in available_references:
            continue
        if origin.get("from") == ref:
            origin.pop("from")
        if "from" in origin and origin["from"] not in available_references:
            continue
        if origin == item or ref not in added:
            added[ref] = origin
    return list(added.values())


def merge_metadata(
    old_text, new_text, source, variants, *, reused_versions=None, report_rows=(),
    exported_references=(), available_references=(),
):
    if not old_text:
        raise PublishingError("Existing catalog metadata cannot be read safely")
    old, nodes = _load(old_text)
    new, _ = _load(new_text)
    for key in ("apiVersion", "name"):
        if old.get(key) != new.get(key):
            raise PublishingError(f"Catalog metadata {key} conflicts with export")
    old_source, new_source = old.get("source"), new.get("source")
    if not isinstance(old_source, dict) or not isinstance(new_source, dict) or (
        str(old_source.get("hf", "")).lower() != str(new_source.get("hf", "")).lower()
    ):
        raise PublishingError("Catalog metadata source conflicts with export")

    versions = reused_versions or {}
    expected = deepcopy(old)
    edits = []
    additions = {}
    for key in ("tags", "tuning", "origins"):
        old_items, new_items = old.get(key, []), new.get(key, [])
        if not isinstance(old_items, list) or not isinstance(new_items, list):
            raise PublishingError(f"Invalid catalog metadata {key}")
        if key == "tags":
            if any(not isinstance(item, str) for item in old_items + new_items):
                raise PublishingError("Invalid catalog metadata tags")
            extra = [item for item in dict.fromkeys(new_items) if item not in old_items]
        elif key == "origins":
            extra = _new_origins(
                old_items, new_items, versions, exported_references, available_references,
            )
        else:
            records = {}
            for item in old_items:
                ident = _tuning_key(item)
                if ident in records and records[ident] != item:
                    raise PublishingError("Conflicting existing tuning records")
                records[ident] = item
            published_keys = set(records)
            extra = []
            replacements = {}
            incoming = []
            refreshed_keys = set()
            for index, item in enumerate(new_items):
                original_key = _tuning_key(item)
                report_updated = index in report_rows
                normalized = (item if records.get(original_key) == item and not report_updated else
                              _remap(item, ("baseline", "optimized"), versions))
                ident = _tuning_key(normalized)
                refreshed = normalized != item or report_updated
                if refreshed:
                    refreshed_keys.add(ident)
                incoming.append((ident, normalized, refreshed))
            for ident, normalized, refreshed in incoming:
                if ident in refreshed_keys and not refreshed:
                    # The upstream export can include a stale copy of the old record.
                    continue
                if ident in records:
                    previous = records[ident]
                    if previous == normalized or replacements.get(ident) == normalized:
                        continue
                    if (not refreshed or ident in replacements or ident[0] != "variants"
                            or ident not in published_keys):
                        raise PublishingError(
                            "Conflicting tuning record; resolve it before publishing"
                        )
                    replacements[ident] = normalized
                else:
                    records[ident] = normalized
                    extra.append(normalized)
            if replacements:
                for index, item in enumerate(old_items):
                    replacement = replacements.get(_tuning_key(item))
                    if replacement is not None:
                        expected[key][index] = replacement
                        edits.append(_replace_item(old_text, nodes[key].value[index], replacement))
        if not extra:
            continue
        expected.setdefault(key, []).extend(extra)
        if key not in old:
            additions[key] = extra
        else:
            node = nodes[key]
            if not isinstance(node, yaml.SequenceNode):
                raise PublishingError(f"Cannot safely merge catalog metadata {key}")
            if node.flow_style:
                rendered = yaml.safe_dump(
                    extra, allow_unicode=True, default_flow_style=True,
                    sort_keys=False, width=100000
                ).strip()
                if not rendered.startswith("[") or not rendered.endswith("]"):
                    raise PublishingError(f"Cannot safely merge catalog metadata {key}")
                end = node.end_mark.index - 1
                last = next((token for token in reversed(list(yaml.scan(old_text)))
                             if node.start_mark.index <= token.start_mark.index < end), None)
                separator = ", " if old_items and not isinstance(last, yaml.FlowEntryToken) else ""
                edits.append((end, end, separator + rendered[1:-1]))
                continue
            # Insert at the end of the block without rewriting existing items.
            if not node.value:
                raise PublishingError(f"Cannot safely merge empty metadata {key}")
            end = node.end_mark.index
            if node.end_mark.column:
                newline = old_text.find("\n", end)
                end = len(old_text) if newline < 0 else newline + 1
            rendered = yaml.safe_dump(extra, allow_unicode=True, sort_keys=False, width=1000)
            indent = node.value[0].start_mark.column - 2
            if indent < 0:
                raise PublishingError(f"Cannot safely merge catalog metadata {key}")
            rendered = "".join(" " * indent + line for line in rendered.splitlines(keepends=True))
            if end and old_text[end - 1] != "\n":
                rendered = "\n" + rendered
            edits.append((end, end, rendered))

    requested_default = source.get("default_variant")
    if requested_default:
        if requested_default not in variants:
            raise PublishingError("Requested default variant does not exist")
        if old.get("defaultVariant") != requested_default:
            expected["defaultVariant"] = requested_default
            if "defaultVariant" in nodes:
                node = nodes["defaultVariant"]
                if not isinstance(node, yaml.ScalarNode):
                    raise PublishingError("Invalid catalog default variant")
                rendered = yaml.safe_dump(requested_default, default_flow_style=True).strip()
                rendered = re.sub(r"\n\.\.\.$", "", rendered)
                edits.append((node.start_mark.index, node.end_mark.index, rendered))
            else:
                additions["defaultVariant"] = requested_default
    for key, value in new.items():
        if key not in old and key not in {"tags", "tuning", "origins", "defaultVariant"}:
            additions[key] = value
            expected[key] = value
    result = _apply_edits(old_text, edits)
    if additions:
        rendered = yaml.safe_dump(additions, allow_unicode=True, sort_keys=False, width=1000)
        result += ("" if result.endswith("\n") else "\n") + rendered
    merged, _ = _load(result)
    if merged != expected or merged.get("apiVersion") != "catalog.swiss/v2":
        raise PublishingError("Invalid merged catalog metadata")
    return result
