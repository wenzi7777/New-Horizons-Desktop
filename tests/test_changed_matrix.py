"""A device whose matrix was changed behind the server's back (NH Studio, a
script on the LAN): its frames keep coming, and the server learns the layout."""
import csv
import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
BACKEND_ROOT = ROOT / "backend"
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from newhorizons_backend.packet_parser import parse_binary_packet  # noqa: E402
from newhorizons_backend.service import NewHorizonsService  # noqa: E402

UID = "3CDC7545CCD0"
RANGE_TLV = bytes([0x02, 8]) + struct.pack("<BBHI", 1, 1, 2000, 0)
IMU = struct.pack("<7f", *[0.5] * 7)


def frame(values, frame_id=1):
    body = struct.pack(f"<{len(values)}f", *values) + IMU + RANGE_TLV
    head = struct.pack("<HBB", 0xA55A, 5, 0x20 | 0x01) + bytes.fromhex(UID) + struct.pack("<IQH", frame_id, 1000 + frame_id, len(body))
    return head + body


class ChangedMatrixTests(unittest.TestCase):
    def test_the_packet_decides_when_the_remembered_count_does_not_fit(self):
        # All zero is the case that used to pass as 140 cells and a row of
        # empty TLVs; smaller matrices than remembered are refused no more.
        for values in ([0.0] * 154, [float(i) for i in range(154)], [1.0] * 70):
            parsed = parse_binary_packet(frame(values), sensor_count=140)
            self.assertEqual(parsed["p"], values)
            self.assertEqual(parsed["range"]["vref_mv"], 2000)
            self.assertEqual(parsed["acc"], [0.5, 0.5, 0.5])

    def test_frames_go_on_and_one_status_is_asked_for(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict("os.environ", {"NEWHORIZONS_DATA_ROOT": tmp}):
            service = NewHorizonsService(mock_mode=False)
            self.addCleanup(service.stop)
            service._record_status(UID, {"device_uid": UID, "matrix_shape": {"rows": 14, "cols": 10}})
            service.set_recording_enabled(UID, True)
            with patch.object(service, "publish_command") as publish, patch(
                "newhorizons_backend.datagram_ingest.threading.Thread",
                side_effect=lambda target, args, **_: type("T", (), {"start": lambda self: target(*args)})(),
            ):
                service._handle_udp_datagram(frame([1.0] * 140, 1), ("gateway", 0))
                publish.assert_not_called()
                for index in range(2, 5):
                    service._handle_udp_datagram(frame([2.0] * 154, index), ("gateway", 0))
                self.assertEqual(len(service._latest_visualization[UID]["p"]), 154)
                self.assertEqual([call.args[1]["command"] for call in publish.call_args_list], ["status"])
            service.set_recording_enabled(UID, False)
            # One file, one width: the change starts a new recording.
            files = sorted(Path(tmp, UID).glob("*/*/*.data.csv"), key=lambda path: path.stat().st_mtime_ns)
            tables = [list(csv.reader(path.read_text(encoding="utf-8").splitlines())) for path in files]
            self.assertEqual(sorted((len(table) - 1, sum(name.startswith("P") for name in table[0])) for table in tables), [(1, 140), (3, 154)])
            self.assertTrue(all(len(row) == len(table[0]) for table in tables for row in table))
            reasons = [json.loads(path.read_text(encoding="utf-8"))["recording"]["stop_reason"] for path in Path(tmp, UID).glob("*/*/*.meta.json")]
            self.assertEqual(sorted(reasons), ["matrix_changed", "user"])


if __name__ == "__main__":
    unittest.main()
