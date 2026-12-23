"""The smallest files whose headers read as a PNG or a JPEG of a given size."""

from __future__ import annotations

import struct


def png_bytes(width: int, height: int) -> bytes:
    """A PNG signature and its IHDR chunk."""
    return b"\x89PNG\r\n\x1a\n" + struct.pack(">I4sII", 13, b"IHDR", width, height) + b"\x08\x06"


def jpeg_bytes(width: int, height: int) -> bytes:
    """A JPEG whose frame header follows an APP0 segment, as real ones do."""
    app0 = b"\xff\xe0" + struct.pack(">H", 16) + b"JFIF\x00" + b"\x00" * 9
    frame = b"\xff\xc0" + struct.pack(">HBHH", 11, 8, height, width) + b"\x01\x11\x00\x00"
    return b"\xff\xd8" + app0 + frame
