"""Remove selected chart values while preserving the rest of the exported YAML."""

import yaml

from baseline_hub.catalog_yaml import CatalogLoader, load_catalog_yaml, needs_quotes
from baseline_hub.publishing_errors import PublishingError


def is_variant_yaml(kind, path):
    return kind == "variant" and path.endswith((".yaml", ".yml"))


def require_filtered_variants(files):
    for file in files:
        if is_variant_yaml(file.get("kind"), file["path"]):
            try:
                if filter_variant_values(file["text"]) == file["text"]:
                    continue
            except PublishingError:
                pass
            raise PublishingError("Variant YAML 已更新，请重新预览", "needs_review")


class _VariantDumper(yaml.SafeDumper):
    def represent_str(self, value):
        style = "|" if "\n" in value else "'" if needs_quotes(value) else None
        return self.represent_scalar("tag:yaml.org,2002:str", value,
                                     style=style)


_VariantDumper.add_representer(str, _VariantDumper.represent_str)


def filter_variant_values(text: str) -> str:
    try:
        document = load_catalog_yaml(text)
        values = document.get("values") if isinstance(document, dict) else None
        if not isinstance(values, dict):
            return text

        remove = set()
        if values.get("dnsPolicy") == "ClusterFirstWithHostNet":
            remove.add("dnsPolicy")
        if values.get("hostNetwork") is True:
            remove.add("hostNetwork")
        watcher = values.get("hangWatcher")
        if isinstance(watcher, dict) and len(watcher) == 1 and watcher.get("enabled") is False:
            remove.add("hangWatcher")
        if not remove:
            return text

        kept = {key: value for key, value in values.items() if key not in remove}
        expected = document | {"values": kept}
        tokens = list(yaml.scan(text))
        root = yaml.compose(text, Loader=CatalogLoader)
        node = next(value for key, value in root.value if key.value == "values")
        if not isinstance(node, yaml.MappingNode):
            raise PublishingError("Cannot safely filter Catalog Variant values")

        edits = []
        if node.flow_style:
            commas = {token.start_mark.index for token in tokens
                      if isinstance(token, yaml.FlowEntryToken)}
        for index, (key, value) in enumerate(node.value):
            if not isinstance(key, yaml.ScalarNode) or key.value not in remove:
                continue
            start = key.start_mark.index
            if node.flow_style:
                end = value.end_mark.index
                next_key = (node.value[index + 1][0].start_mark if index + 1 < len(node.value)
                            else node.end_mark)
                edits.extend((comma, comma + 1, "") for comma in commas
                             if end <= comma < next_key.index)
                edits.append((start, end, ""))
            else:
                # A block mapping ends at the next key. Use its last value's
                # mark so comments and blank lines before that key are preserved.
                tail = value
                if isinstance(value, yaml.MappingNode) and not value.flow_style:
                    tail = value.value[-1][1]
                end = tail.end_mark.index
                if tail.end_mark.column:
                    newline = text.find("\n", end)
                    end = len(text) if newline < 0 else newline + 1
                line_start = start - key.start_mark.column
                replacement = ""
                if not kept and index == 0:
                    line_break = text[end - 2:end] if text[end - 2:end] == "\r\n" else (
                        "\n" if text[end - 1:end] == "\n" else ""
                    )
                    replacement = text[line_start:start] + "{}" + line_break
                edits.append((line_start, end, replacement))

        result = text
        for start, end, replacement in sorted(edits, reverse=True):
            result = result[:start] + replacement + result[end:]
        try:
            if load_catalog_yaml(result) == expected:
                return result
        except yaml.YAMLError:
            pass
        if any(isinstance(token, yaml.AliasToken) for token in tokens):
            # Re-emit only if source edits could not preserve the resolved alias graph.
            return yaml.dump(expected, Dumper=_VariantDumper, sort_keys=False, allow_unicode=True)
    except (yaml.YAMLError, StopIteration, ValueError):
        pass
    raise PublishingError("Cannot safely filter Catalog Variant values")
