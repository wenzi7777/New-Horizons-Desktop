"""recording_started_at_ms: when a recording in progress started (server
epoch ms), for the UI's elapsed-time counter."""

import os
import struct
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
BACKEND_ROOT = ROOT / "backend"
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from newhorizons_backend.service import NewHorizonsService  # noqa: E402

UID = "3CDC7545CCD0"


def frame(frame_id: int) -> bytes:
    packet = bytearray(24)
    struct.pack_into("<HBB", packet, 0, 0xA55A, 3, 0)
    packet[4:10] = bytes.fromhex(UID)
    struct.pack_into("<IIH", packet, 10, frame_id, 123456 + frame_id, 4)
    struct.pack_into("<f", packet, 20, 300.0)
    return bytes(packet)


class RecordingStartedAtTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        env = patch.dict(os.environ, {"NEWHORIZONS_DATA_ROOT": self.tmp.name})
        env.start()
        self.addCleanup(env.stop)
        self.service = NewHorizonsService(mock_mode=False)
        self.addCleanup(self.service.stop)

    def device(self):
        return next(d for d in self.service.list_devices() if d.get("device_uid") == UID)

    def test_start_sets_it_and_a_repeated_start_keeps_it(self):
        self.service.record_gateway_packet(frame(1))
        before = int(time.time() * 1000)
        result = self.service.set_recording_enabled(UID, True)
        started = result["started_at_ms"]
        self.assertGreaterEqual(started, before)
        self.assertEqual(self.device()["recording_started_at_ms"], started)
        self.service.record_gateway_packet(frame(2))
        self.assertEqual(self.device()["recording_started_at_ms"], started)

        with patch("newhorizons_backend.service.time.time", return_value=started / 1000 + 60):
            again = self.service.set_recording_enabled(UID, True)
        self.assertEqual(again["started_at_ms"], started)

    def test_stop_clears_it(self):
        self.service.record_gateway_packet(frame(1))
        self.service.set_recording_enabled(UID, True)
        result = self.service.set_recording_enabled(UID, False)
        self.assertIsNone(result["started_at_ms"])
        self.assertIsNone(self.device()["recording_started_at_ms"])
        self.service.record_gateway_packet(frame(2))
        self.assertIsNone(self.device()["recording_started_at_ms"])

    def test_starting_again_after_a_stop_is_a_new_time(self):
        self.service.record_gateway_packet(frame(1))
        first = self.service.set_recording_enabled(UID, True)["started_at_ms"]
        self.service.set_recording_enabled(UID, False)
        with patch("newhorizons_backend.service.time.time", return_value=first / 1000 + 30):
            second = self.service.set_recording_enabled(UID, True)["started_at_ms"]
        self.assertEqual(second, first + 30_000)


if __name__ == "__main__":
    unittest.main()
