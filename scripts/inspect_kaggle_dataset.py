"""Inspect the Kaggle ASL landmark corpus without copying or modifying it."""

import argparse
import csv
import json
from collections import Counter
from pathlib import Path

import pyarrow.parquet as parquet


def read_rows(dataset_root: Path) -> list[dict[str, str]]:
    with (dataset_root / "train.csv").open(newline="") as handle:
        return list(csv.DictReader(handle))


def inspect_sample(dataset_root: Path, row: dict[str, str]) -> dict[str, object]:
    parquet_path = dataset_root / row["path"]
    table = parquet.read_table(parquet_path)
    frame_values = table.column("frame").to_pylist()
    type_values = table.column("type").to_pylist()
    return {
        "path": row["path"],
        "sign": row["sign"],
        "participantId": row["participant_id"],
        "sequenceId": row["sequence_id"],
        "rows": table.num_rows,
        "frames": len(set(frame_values)),
        "landmarksPerType": dict(Counter(type_values)),
        "columns": table.column_names,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("dataset_root", type=Path)
    parser.add_argument("--sign", action="append", dest="signs")
    parser.add_argument("--limit", type=int, default=3)
    args = parser.parse_args()

    rows = read_rows(args.dataset_root)
    selected = rows if not args.signs else [row for row in rows if row["sign"] in args.signs]
    if not selected:
        raise SystemExit("No matching signs found")

    print(json.dumps({
        "examples": len(rows),
        "participants": len({row["participant_id"] for row in rows}),
        "signs": len({row["sign"] for row in rows}),
        "selectedSigns": sorted({row["sign"] for row in selected}),
        "sampleFiles": [inspect_sample(args.dataset_root, row) for row in selected[:args.limit]],
    }, indent=2))


if __name__ == "__main__":
    main()