#!/usr/bin/env python3
"""Generate local-only EAN-13 barcode fixture PNGs for Atlasso selftests.

No network calls and no third-party Python packages are used. The generated
fixtures are deterministic static assets under tests/fixtures/barcodes/.
"""
from __future__ import annotations

import argparse
import json
import pathlib
import struct
import sys
import tempfile
import zlib
from typing import Iterable, List, Sequence, Tuple

LEFT_ODD = {
    "0": "0001101",
    "1": "0011001",
    "2": "0010011",
    "3": "0111101",
    "4": "0100011",
    "5": "0110001",
    "6": "0101111",
    "7": "0111011",
    "8": "0110111",
    "9": "0001011",
}
LEFT_EVEN = {
    "0": "0100111",
    "1": "0110011",
    "2": "0011011",
    "3": "0100001",
    "4": "0011101",
    "5": "0111001",
    "6": "0000101",
    "7": "0010001",
    "8": "0001001",
    "9": "0010111",
}
RIGHT = {
    "0": "1110010",
    "1": "1100110",
    "2": "1101100",
    "3": "1000010",
    "4": "1011100",
    "5": "1001110",
    "6": "1010000",
    "7": "1000100",
    "8": "1001000",
    "9": "1110100",
}
PARITY = {
    "0": "OOOOOO",
    "1": "OOEOEE",
    "2": "OOEEOE",
    "3": "OOEEEO",
    "4": "OEOOEE",
    "5": "OEEOOE",
    "6": "OEEEOO",
    "7": "OEOEOE",
    "8": "OEOEEO",
    "9": "OEEOEO",
}

EXPECTED = [
    {
        "filename": "ean13_clean_5901234123457.png",
        "symbology": "EAN_13",
        "expected_text": "5901234123457",
        "expected_decode": "success",
        "quality": "clean valid barcode with high contrast and generous quiet zone",
    },
    {
        "filename": "ean13_low_contrast_4006381333931.png",
        "symbology": "EAN_13",
        "expected_text": "4006381333931",
        "expected_decode": "success",
        "quality": "lower-quality but decodable barcode: low contrast gray bars on off-white background",
    },
    {
        "filename": "invalid_non_barcode_noise.png",
        "symbology": None,
        "expected_text": None,
        "expected_decode": "failure",
        "quality": "deterministic non-barcode checker/noise image",
    },
]


def ean13_check_digit(first12: str) -> str:
    if len(first12) != 12 or not first12.isdigit():
        raise ValueError("EAN-13 check digit input must be exactly 12 digits")
    total = sum(int(d) * (3 if idx % 2 else 1) for idx, d in enumerate(first12))
    return str((10 - (total % 10)) % 10)


def validate_ean13(code: str) -> None:
    if len(code) != 13 or not code.isdigit():
        raise ValueError(f"EAN-13 code must be 13 digits: {code!r}")
    expected = ean13_check_digit(code[:12])
    if code[-1] != expected:
        raise ValueError(f"Bad EAN-13 check digit for {code}: expected {expected}")


def ean13_modules(code: str) -> str:
    validate_ean13(code)
    pattern = ["101"]
    parity = PARITY[code[0]]
    for digit, side in zip(code[1:7], parity):
        pattern.append(LEFT_ODD[digit] if side == "O" else LEFT_EVEN[digit])
    pattern.append("01010")
    for digit in code[7:]:
        pattern.append(RIGHT[digit])
    pattern.append("101")
    modules = "".join(pattern)
    if len(modules) != 95:
        raise AssertionError(f"EAN-13 module length should be 95, got {len(modules)}")
    return modules


def png_chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def write_rgb_png(path: pathlib.Path, width: int, height: int, pixels: Sequence[Sequence[Tuple[int, int, int]]]) -> None:
    raw = bytearray()
    for row in pixels:
        if len(row) != width:
            raise ValueError("row width mismatch")
        raw.append(0)  # filter type 0
        for r, g, b in row:
            raw.extend((r, g, b))
    data = b"\x89PNG\r\n\x1a\n"
    data += png_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
    data += png_chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    data += png_chunk(b"IEND", b"")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def render_ean13(path: pathlib.Path, code: str, *, scale: int, height: int, quiet_modules: int, bar: Tuple[int, int, int], bg: Tuple[int, int, int]) -> None:
    modules = "0" * quiet_modules + ean13_modules(code) + "0" * quiet_modules
    width = len(modules) * scale
    pixels: List[List[Tuple[int, int, int]]] = []
    for _y in range(height):
        row: List[Tuple[int, int, int]] = []
        for bit in modules:
            row.extend([bar if bit == "1" else bg] * scale)
        pixels.append(row)
    write_rgb_png(path, width, height, pixels)


def render_invalid(path: pathlib.Path, width: int = 240, height: int = 120) -> None:
    pixels: List[List[Tuple[int, int, int]]] = []
    for y in range(height):
        row = []
        for x in range(width):
            # Deterministic non-1D-barcode pattern: checkerboard plus diagonal bands.
            v = 245 if ((x // 11 + y // 7) % 2) else 35
            if (x + 2 * y) % 37 < 8:
                v = 120
            row.append((v, 255 - v // 3, (x * 17 + y * 29) % 256))
        pixels.append(row)
    write_rgb_png(path, width, height, pixels)


def generate(outdir: pathlib.Path) -> None:
    render_ean13(outdir / EXPECTED[0]["filename"], "5901234123457", scale=4, height=160, quiet_modules=14, bar=(0, 0, 0), bg=(255, 255, 255))
    render_ean13(outdir / EXPECTED[1]["filename"], "4006381333931", scale=3, height=95, quiet_modules=11, bar=(92, 92, 92), bg=(235, 235, 225))
    render_invalid(outdir / EXPECTED[2]["filename"])
    (outdir / "manifest.json").write_text(json.dumps(EXPECTED, indent=2) + "\n", encoding="utf-8")
    (outdir / "README.md").write_text(readme(), encoding="utf-8")


def readme() -> str:
    rows = "\n".join(
        f"| `{item['filename']}` | {item['symbology'] or '-'} | {item['expected_text'] or '-'} | {item['expected_decode']} | {item['quality']} |"
        for item in EXPECTED
    )
    return f"""# Barcode selftest fixtures

Local-only static barcode fixtures for Atlasso automated selftests. These files are generated without network calls or third-party services by `scripts/generate_barcode_fixtures.py` and are safe to check in.

| Filename | Symbology | Expected text | Expected decode outcome | Notes |
| --- | --- | --- | --- | --- |
{rows}

Automated tests should assert that the two EAN-13 PNGs decode to the exact expected text, and that `invalid_non_barcode_noise.png` returns a handled decode failure rather than crashing the barcode pipeline.
"""


def verify_fixtures(outdir: pathlib.Path) -> None:
    """Verify checked-in fixtures match the deterministic generator exactly.

    This is deliberately byte-level verification, not a claim that a browser
    decoder was exercised. Browser decoder behavior is separately contract-tested
    by the JavaScript selftest, while this makes fixture drift visible offline.
    """
    expected_manifest = json.dumps(EXPECTED, indent=2) + "\n"
    manifest = outdir / "manifest.json"
    readme_path = outdir / "README.md"
    if not manifest.is_file() or manifest.read_text(encoding="utf-8") != expected_manifest:
        raise AssertionError("fixture manifest does not match deterministic expectations")
    if not readme_path.is_file() or readme_path.read_text(encoding="utf-8") != readme():
        raise AssertionError("fixture README does not match deterministic expectations")
    with tempfile.TemporaryDirectory() as tmp:
        generated = pathlib.Path(tmp)
        generate(generated)
        for item in EXPECTED:
            filename = item["filename"]
            checked_in = outdir / filename
            if not checked_in.is_file() or checked_in.read_bytes() != (generated / filename).read_bytes():
                raise AssertionError(f"fixture differs from deterministic generator: {filename}")
    print("FIXTURE VERIFY PASS barcode-fixtures")


def selftest() -> None:
    assert ean13_check_digit("590123412345") == "7"
    assert ean13_check_digit("400638133393") == "1"
    assert len(ean13_modules("5901234123457")) == 95
    for item in EXPECTED:
        assert item["filename"].endswith(".png")
        assert item["expected_decode"] in {"success", "failure"}
    print("SELFTEST PASS generate_barcode_fixtures")


def main(argv: Iterable[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--outdir", default="tests/fixtures/barcodes", help="fixture output directory")
    parser.add_argument("--selftest", action="store_true", help="run deterministic generator selftest")
    parser.add_argument("--verify-fixtures", action="store_true", help="verify checked-in fixtures exactly match the deterministic generator")
    args = parser.parse_args(list(argv) if argv is not None else None)
    if args.selftest:
        selftest()
        return 0
    if args.verify_fixtures:
        verify_fixtures(pathlib.Path(args.outdir))
        return 0
    generate(pathlib.Path(args.outdir))
    print(f"Wrote barcode fixtures to {args.outdir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
