"""Create compact, normalized hand-and-pose sequences from Kaggle Parquet files."""

import argparse
import csv
import json
import math
from collections import defaultdict
from pathlib import Path

import pyarrow.parquet as parquet

LANDMARK_COUNTS = {"left_hand": 21, "right_hand": 21, "pose": 33}
SHOULDER_INDICES = (11, 12)


def read_rows(dataset_root: Path, signs: set[str]) -> list[dict[str, str]]:
    with (dataset_root / "train.csv").open(newline="") as handle:
        rows = [row for row in csv.DictReader(handle) if not signs or row["sign"] in signs]
    return rows


def choose_rows(rows: list[dict[str, str]], limit_per_participant: int) -> list[dict[str, str]]:
    counts: defaultdict[tuple[str, str], int] = defaultdict(int)
    selected = []
    for row in rows:
        key = (row["sign"], row["participant_id"])
        if counts[key] < limit_per_participant:
            selected.append(row)
            counts[key] += 1
    return selected


def distance(first: list[float], second: list[float]) -> float:
    return math.sqrt(sum((first[index] - second[index]) ** 2 for index in range(3)))


def normalize_frame(points: dict[str, dict[int, list[float]]]) -> dict[str, object]:
    pose = points["pose"]
    origin = pose.get(SHOULDER_INDICES[0])
    other_shoulder = pose.get(SHOULDER_INDICES[1])
    scale = distance(origin, other_shoulder) if origin and other_shoulder else 1.0
    if scale == 0:
        scale = 1.0

    normalized = {}
    for landmark_type, landmark_count in LANDMARK_COUNTS.items():
        values = []
        mask = []
        for index in range(landmark_count):
            point = points[landmark_type].get(index)
            if point is None:
                values.append(None)
                mask.append(False)
            else:
                values.append([round((value - origin[axis]) / scale, 6) for axis, value in enumerate(point)] if origin else point)
                mask.append(True)
        normalized[landmark_type] = values
        normalized[f"{landmark_type}Mask"] = mask
    normalized["normalizationValid"] = bool(origin and other_shoulder and scale != 1.0)
    return normalized


def convert_file(dataset_root: Path, row: dict[str, str]) -> dict[str, object]:
    table = parquet.read_table(dataset_root / row["path"], columns=["frame", "type", "landmark_index", "x", "y", "z"])
    columns = table.to_pydict()
    frames: defaultdict[int, dict[str, dict[int, list[float]]]] = defaultdict(lambda: defaultdict(dict))
    for frame, landmark_type, index, x, y, z in zip(columns["frame"], columns["type"], columns["landmark_index"], columns["x"], columns["y"], columns["z"]):
        if landmark_type in LANDMARK_COUNTS and x is not None and y is not None and z is not None:
            frames[frame][landmark_type][index] = [float(x), float(y), float(z)]

    return {
        "sign": row["sign"],
        "participantId": row["participant_id"],
        "sequenceId": row["sequence_id"],
        "sourcePath": row["path"],
        "frameCount": len(frames),
        "frames": [{"frame": frame, **normalize_frame(frames[frame])} for frame in sorted(frames)],
        "landmarkSchema": "kaggle-mediapipe-holistic-v1",
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("dataset_root", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--sign", action="append", dest="signs", required=True)
    parser.add_argument("--limit-per-participant", type=int, default=3)
    args = parser.parse_args()

    rows = choose_rows(read_rows(args.dataset_root, set(args.signs)), args.limit_per_participant)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w") as output:
        for row in rows:
            output.write(json.dumps(convert_file(args.dataset_root, row), separators=(",", ":")) + "\n")
    print(f"Wrote {len(rows)} sequences to {args.output}")


if __name__ == "__main__":
    main()