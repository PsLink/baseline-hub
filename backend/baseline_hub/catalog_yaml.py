"""YAML 1.2 Core scalar resolution for Catalog Variant documents."""

import re

import yaml

_PREFIX = "tag:yaml.org,2002:"


class CatalogLoader(yaml.SafeLoader):
    yaml_implicit_resolvers = {}


for tag, pattern, starts in (
    ("null", r"(?:~|null|Null|NULL)?", "~nN\0"),
    ("bool", r"true|True|TRUE|false|False|FALSE", "tTfF"),
    ("int", r"[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+", "-+0123456789"),
    ("float", r"[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?"
              r"|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN)", "-+.0123456789"),
):
    CatalogLoader.add_implicit_resolver(
        _PREFIX + tag, re.compile(rf"^(?:{pattern})$"), ["" if c == "\0" else c for c in starts],
    )


def _construct_int(loader, node):
    value = loader.construct_scalar(node)
    return int(value, 0 if value.startswith(("0o", "0x")) else 10)


CatalogLoader.add_constructor(_PREFIX + "int", _construct_int)


def load_catalog_yaml(text):
    return yaml.load(text, Loader=CatalogLoader)


def needs_quotes(value):
    resolvers = CatalogLoader.yaml_implicit_resolvers.get(value[:1], ())
    return any(pattern.match(value) for _, pattern in resolvers)
