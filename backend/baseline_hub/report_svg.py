"""Read static chart SVGs and serialize only the drawing primitives we accept."""

import re
import xml.etree.ElementTree as ET

_NAMESPACE = "{http://www.w3.org/2000/svg}"
_ELEMENTS = {
    _NAMESPACE + tag for tag in (
        "svg", "g", "title", "desc", "line", "polyline", "polygon", "rect", "circle",
        "ellipse", "path", "text", "tspan",
    )
}
_ATTRIBUTES = {
    "viewBox", "width", "height", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r",
    "rx", "ry", "d", "points", "fill", "stroke", "stroke-width", "stroke-dasharray",
    "stroke-linecap", "stroke-linejoin", "opacity", "font-family", "font-size",
    "font-weight", "text-anchor", "id", "role", "aria-labelledby", "pointer-events",
}
# Literal coordinates, path data, colors and font names. Excludes CSS functions and escapes.
_LITERAL = re.compile(r"[a-zA-Z0-9_.,#%+ \t\r\n-]*")


class _ChartTree(ET.TreeBuilder):
    depth = 0

    def start(self, tag, attrs):
        if self.depth == 0 and tag != _NAMESPACE + "svg":
            raise ValueError("Expected an SVG document")
        if self.depth >= 64 or tag not in _ELEMENTS:
            raise ValueError("Unsupported chart structure")
        if any(k not in _ATTRIBUTES or not _LITERAL.fullmatch(v) for k, v in attrs.items()):
            raise ValueError("Unsupported chart attribute")
        self.depth += 1
        return super().start(tag, attrs)

    def end(self, tag):
        self.depth -= 1
        return super().end(tag)

    def doctype(self, name, pubid, system):
        raise ValueError("Document types are unsupported")

    def pi(self, target, text):
        raise ValueError("Processing instructions are unsupported")


def static_chart_svg(content: bytes) -> bytes:
    if len(content) > 4 * 1024 * 1024:
        raise ValueError("Chart too large")
    root = ET.fromstring(content.decode("utf-8"), parser=ET.XMLParser(target=_ChartTree()))
    return ET.tostring(root, encoding="utf-8")
