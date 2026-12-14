"""Persistent FFS GPU worker; RGB uint8 input and float32-pixel disparity output.

Runs under the model's Python environment so LeRobot dependencies stay isolated.
Stdout is reserved for the binary protocol; model diagnostics go to stderr.
"""
from __future__ import annotations

import argparse
from pathlib import Path
import struct
import sys


def read_exact(stream, size):
    chunks = bytearray()
    while len(chunks) < size:
        chunk = stream.read(size - len(chunks))
        if not chunk:
            raise EOFError("Incomplete FFS input frame")
        chunks.extend(chunk)
    return bytes(chunks)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, required=True)
    parser.add_argument("--checkpoint", type=Path, required=True)
    parser.add_argument("--iters", type=int, default=4)
    parser.add_argument("--max-disp", type=int, default=96)
    parser.add_argument("--tile-height", type=int, default=0)
    parser.add_argument("--tile-overlap", type=int, default=64)
    args = parser.parse_args()
    output = sys.stdout.buffer
    sys.stdout = sys.stderr
    sys.path.insert(0, str(args.repo.resolve()))

    import numpy as np
    import torch
    from core.foundation_stereo import FoundationStereo  # registers serialized-model aliases
    from core.utils.utils import InputPadder
    from Utils import AMP_DTYPE, set_seed

    if not torch.cuda.is_available():
        raise RuntimeError("FFS requires a working CUDA GPU in --ffs-python")
    if not (args.checkpoint.parent / "cfg.yaml").is_file():
        raise FileNotFoundError("FFS checkpoint directory must include cfg.yaml")
    set_seed(0)
    model = torch.load(str(args.checkpoint), map_location="cpu", weights_only=False)
    model.args.valid_iters = args.iters
    model.args.max_disp = args.max_disp
    if "normalize" not in model.args:
        model.args.normalize = True
    # 4K uses up to 72 disparity-attention tokens (max_disp 1152); the
    # released checkpoint config initializes a shorter positional embedding.
    for module in model.modules():
        if hasattr(module, "resize_embed"):
            module.resize_embed = True
    model.cuda().eval()
    output.write(b"READY\n")
    output.flush()
    while True:
        height, width = struct.unpack("<II", read_exact(sys.stdin.buffer, 8))
        if height == width == 0:
            break
        if not 0 < height <= 8192 or not 0 < width <= 8192:
            raise ValueError("Invalid FFS input dimensions")
        tensors = []
        for _ in range(2):
            image = np.frombuffer(read_exact(sys.stdin.buffer, height*width*3), dtype=np.uint8)
            image = image.reshape(height, width, 3).copy()
            tensors.append(torch.from_numpy(image).cuda().float()[None].permute(0, 3, 1, 2))
        if args.tile_height and height > args.tile_height:
            step = args.tile_height - 2 * args.tile_overlap
            starts = list(range(0, height - args.tile_height + 1, step))
            last = ((height - args.tile_height) // 32) * 32
            if starts[-1] != last:
                starts.append(last)
            disparity_sum = np.zeros((height, width), dtype=np.float32)
            weight_sum = np.zeros((height, 1), dtype=np.float32)
            for index, start in enumerate(starts):
                end = min(height, start + args.tile_height + (height - args.tile_height if start == last and start + args.tile_height < height else 0))
                # Keep model inputs divisible by 32 while covering the final rows.
                end = min(height, start + ((end - start + 31) // 32) * 32)
                tensors_tile = [tensor[:, :, start:end, :] for tensor in tensors]
                padder = InputPadder(tensors_tile[0].shape, divis_by=32, force_square=False)
                left, right = padder.pad(*tensors_tile)
                with torch.inference_mode(), torch.amp.autocast("cuda", enabled=True, dtype=AMP_DTYPE):
                    tile_disp = model.forward(left, right, iters=args.iters, test_mode=True,
                                              low_memory=True, optimize_build_volume="pytorch1")
                tile_disp = padder.unpad(tile_disp.float()).cpu().numpy().reshape(end-start, width)
                tile_len = end-start
                overlap = args.tile_height-step
                weight = np.ones(tile_len, dtype=np.float32)
                ramp_len = min(overlap, tile_len)
                ramp = np.sin(np.linspace(0, np.pi/2, ramp_len, dtype=np.float32))**2
                if index > 0:
                    weight[:ramp_len] = ramp
                if index < len(starts)-1:
                    weight[-ramp_len:] = ramp[::-1]
                disparity_sum[start:end] += tile_disp * weight[:, None]
                weight_sum[start:end] += weight[:, None]
                del tile_disp, left, right, tensors_tile
                torch.cuda.empty_cache()
            disparity = disparity_sum / np.maximum(weight_sum, 1e-6)
        else:
            padder = InputPadder(tensors[0].shape, divis_by=32, force_square=False)
            left, right = padder.pad(*tensors)
            with torch.inference_mode(), torch.amp.autocast("cuda", enabled=True, dtype=AMP_DTYPE):
                disparity = model.forward(left, right, iters=args.iters, test_mode=True,
                                          low_memory=True, optimize_build_volume="pytorch1")
            disparity = padder.unpad(disparity.float()).cpu().numpy().reshape(height, width)
        output.write(np.ascontiguousarray(disparity, dtype="<f4").tobytes())
        output.flush()


if __name__ == "__main__":
    main()
