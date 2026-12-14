"""Client for a persistent FFS subprocess; no model imports in LeRobot Python."""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import select
import struct
import subprocess
import sys
import tempfile
import time

import numpy as np


class FfsDisparity:
    def __init__(self, python: str = sys.executable, repo: str = "", checkpoint: str = "",
                 iters: int = 4, max_disp: int = 96,
                 tile_height: int = 0, tile_overlap: int = 64):
        self.process = None
        self.log = None
        if not repo or not checkpoint:
            raise ValueError("FFS needs --ffs-repo and --ffs-checkpoint (or config/ffs.local.json)")
        if not (Path(repo) / "core/foundation_stereo.py").is_file():
            raise FileNotFoundError(f"Invalid FFS repository: {repo}")
        if not Path(checkpoint).is_file():
            raise FileNotFoundError(f"Missing FFS checkpoint: {checkpoint}")
        if iters <= 0 or max_disp < 32 or max_disp % 32:
            raise ValueError("FFS iters must be positive and max-disp must be a positive multiple of 32")
        if tile_height and (tile_height < 128 or tile_height % 32 or tile_overlap < 0 or tile_overlap * 2 >= tile_height):
            raise ValueError("Tiled FFS requires tile-height >=128 divisible by32 and 0<=2*overlap<tile-height")
        with Path(checkpoint).open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest() if hasattr(hashlib, "file_digest") else hashlib.sha256(stream.read()).hexdigest()
        self.metadata = {"backend": "ffs", "algorithm": "Fast FoundationStereo",
                         "checkpoint": str(Path(checkpoint).resolve()), "checkpoint_sha256": digest,
                         "valid_iters": iters, "max_disp": max_disp,
                         "inference_tiling": {"axis": "vertical", "tile_height": tile_height,
                                              "overlap": tile_overlap, "full_width": True},
                         "validity_filter": "finite disparity > 0.1 pixels and metric depth range, matching Orin preview"}
        fd, path = tempfile.mkstemp(prefix="lerobot_ffs_", suffix=".log")
        self.log_path = Path(path)
        self.log = os.fdopen(fd, "wb")
        try:
            self.process = subprocess.Popen(
                [python, "-u", str(Path(__file__).with_name("ffs_worker.py")),
                 "--repo", repo, "--checkpoint", checkpoint,
                 "--iters", str(iters), "--max-disp", str(max_disp),
                 "--tile-height", str(tile_height), "--tile-overlap", str(tile_overlap)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log, bufsize=0)
            if self._read_exact(6) != b"READY\n":
                raise RuntimeError("FFS worker did not acknowledge startup")
        except Exception:
            self.close()
            raise

    def _read_exact(self, size, timeout_s=120):
        data = bytearray()
        deadline = time.monotonic() + timeout_s
        while len(data) < size:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([self.process.stdout], [], [], max(0, remaining))[0]:
                raise TimeoutError(f"FFS worker timed out; diagnostics: {self.log_path}")
            chunk = os.read(self.process.stdout.fileno(), size - len(data))
            if not chunk:
                raise RuntimeError(f"FFS worker exited; diagnostics: {self.log_path}")
            data.extend(chunk)
        return bytes(data)

    def disparity(self, left, right):
        if left.shape != right.shape or left.ndim != 3 or left.shape[2] != 3:
            raise ValueError("FFS expects equally sized HWC RGB frames")
        height, width = left.shape[:2]
        # Raw FileIO.write may make short writes; use a loop for every payload.
        for payload in (struct.pack("<II", height, width),
                        np.ascontiguousarray(left, dtype=np.uint8).tobytes(),
                        np.ascontiguousarray(right, dtype=np.uint8).tobytes()):
            view = memoryview(payload)
            while view:
                sent = self.process.stdin.write(view)
                if not sent:
                    raise RuntimeError(f"FFS worker input closed: {self.log_path}")
                view = view[sent:]
        result = self._read_exact(height*width*4)
        return np.frombuffer(result, dtype="<f4").reshape(height, width).copy()

    def close(self):
        if self.process is not None:
            if self.process.poll() is None:
                try:
                    self.process.stdin.write(struct.pack("<II", 0, 0))
                    self.process.stdin.close()
                    self.process.wait(timeout=10)
                except (OSError, subprocess.TimeoutExpired):
                    self.process.kill()
                    self.process.wait()
            if self.process.stdout:
                self.process.stdout.close()
        if self.log is not None:
            self.log.close()
