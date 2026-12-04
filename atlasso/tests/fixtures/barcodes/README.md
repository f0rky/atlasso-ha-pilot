# Barcode selftest fixtures

Local-only static barcode fixtures for Atlasso automated selftests. These files are generated without network calls or third-party services by `scripts/generate_barcode_fixtures.py` and are safe to check in.

| Filename | Symbology | Expected text | Expected decode outcome | Notes |
| --- | --- | --- | --- | --- |
| `ean13_clean_5901234123457.png` | EAN_13 | 5901234123457 | success | clean valid barcode with high contrast and generous quiet zone |
| `ean13_low_contrast_4006381333931.png` | EAN_13 | 4006381333931 | success | lower-quality but decodable barcode: low contrast gray bars on off-white background |
| `invalid_non_barcode_noise.png` | - | - | failure | deterministic non-barcode checker/noise image |

Automated tests should assert that the two EAN-13 PNGs decode to the exact expected text, and that `invalid_non_barcode_noise.png` returns a handled decode failure rather than crashing the barcode pipeline.
